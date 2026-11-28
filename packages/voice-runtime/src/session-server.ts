import crypto from 'node:crypto';
import http from 'node:http';
import { WebSocketServer, WebSocket } from 'ws';
import type { ToolDefinition, VoiceProviderConfig } from '@voice-infra-mcp/core';
import type { VoiceAdapter, VoiceToolCallEvent } from './adapter.js';
import { OpenAIRealtimeAdapter } from './adapters/openai-realtime.js';
import { ElevenLabsAdapter } from './adapters/elevenlabs.js';
import { ModularPipelineAdapter, type ModularPipelineOptions } from './adapters/modular-pipeline.js';

export interface VoiceSessionServerOptions {
  provider: VoiceProviderConfig | ModularPipelineOptions;
  gatewayUrl: string;
  port?: number;
  host?: string;
  apiKey?: string;
  createAdapter?: (provider: VoiceProviderConfig | ModularPipelineOptions) => VoiceAdapter;
}

export interface VoiceSessionServer {
  server: http.Server;
  wss: WebSocketServer;
  port: number;
  url: string;
  close: () => Promise<void>;
}

interface PendingConfirmation {
  resolve: (approved: boolean) => void;
}

interface GatewayToolCallResponse {
  status?: string;
  confirmationToken?: string;
  tool?: string;
  riskLevel?: string;
  result?: unknown;
  error?: string;
  reason?: string;
}

function defaultCreateAdapter(
  provider: VoiceProviderConfig | ModularPipelineOptions,
): VoiceAdapter {
  if (provider.provider === 'openai-realtime') {
    return new OpenAIRealtimeAdapter(provider);
  }
  if (provider.provider === 'elevenlabs') {
    return new ElevenLabsAdapter(provider);
  }
  if (provider.provider === 'modular') {
    return new ModularPipelineAdapter(provider as ModularPipelineOptions);
  }
  throw new Error(`Unsupported voice provider: ${provider.provider}`);
}

async function fetchGatewayTools(gatewayUrl: string): Promise<ToolDefinition[]> {
  const baseUrl = gatewayUrl.replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}/tools`);
  if (!response.ok) {
    throw new Error(`Failed to fetch tools from gateway (${response.status})`);
  }
  const data = (await response.json()) as ToolDefinition[] | { tools?: ToolDefinition[] };
  if (Array.isArray(data)) {
    return data;
  }
  return Array.isArray(data.tools) ? data.tools : [];
}

async function callGatewayTool(
  gatewayUrl: string,
  name: string,
  args: Record<string, unknown>,
  confirmationToken?: string,
): Promise<{ status: number; body: GatewayToolCallResponse }> {
  const baseUrl = gatewayUrl.replace(/\/+$/, '');
  const response = await fetch(`${baseUrl}/tools/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      name,
      arguments: args,
      ...(confirmationToken ? { confirmationToken } : {}),
    }),
  });
  const body = (await response.json().catch(() => ({}))) as GatewayToolCallResponse;
  return { status: response.status, body };
}

function sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
  if (ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function constantTimeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return crypto.timingSafeEqual(bufA, bufB);
}

function safeParseUrl(rawUrl: string | undefined): URL | null {
  try {
    return new URL(rawUrl ?? '/', 'http://localhost');
  } catch {
    return null;
  }
}

function isAuthorized(req: http.IncomingMessage, apiKey?: string): boolean {
  if (!apiKey) {
    return true;
  }
  const authHeader = req.headers.authorization;
  if (authHeader && constantTimeEqual(authHeader, `Bearer ${apiKey}`)) {
    return true;
  }
  const url = safeParseUrl(req.url);
  const queryKey = url?.searchParams.get('apiKey');
  return queryKey !== null && queryKey !== undefined && constantTimeEqual(queryKey, apiKey);
}

/**
 * Creates and starts a WebSocket server at /v1/voice/session that bridges
 * clients, VoiceAdapter instances, and the MCP policy gateway.
 */
export async function createVoiceSessionServer(
  options: VoiceSessionServerOptions,
): Promise<VoiceSessionServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4100;
  const adapterFactory = options.createAdapter ?? defaultCreateAdapter;

  const server = http.createServer((req, res) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const pathname = safeParseUrl(req.url)?.pathname;
    if (pathname === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok' }));
      return;
    }
    res.writeHead(404);
    res.end('Not found');
  });

  const wss = new WebSocketServer({ noServer: true });

  const heartbeatInterval = setInterval(() => {
    for (const client of wss.clients) {
      const tracked = client as WebSocket & { isAlive?: boolean };
      if (tracked.isAlive === false) {
        client.terminate();
        continue;
      }
      tracked.isAlive = false;
      if (client.readyState === WebSocket.OPEN) {
        client.ping();
      }
    }
  }, 30_000);
  heartbeatInterval.unref?.();

  server.on('upgrade', (req, socket, head) => {
    const pathname = safeParseUrl(req.url)?.pathname;
    if (pathname !== '/v1/voice/session') {
      socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
      socket.destroy();
      return;
    }
    if (!isAuthorized(req, options.apiKey)) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
  });

  wss.on('connection', (ws) => {
    const tracked = ws as WebSocket & { isAlive?: boolean };
    tracked.isAlive = true;
    ws.on('pong', () => {
      tracked.isAlive = true;
    });
    void handleSessionConnection(ws, options, adapterFactory);
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(requestedPort, host, () => {
      server.off('error', reject);
      resolve();
    });
  });

  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : requestedPort;
  const url = `ws://${host}:${port}/v1/voice/session`;

  return {
    server,
    wss,
    port,
    url,
    close: async () => {
      clearInterval(heartbeatInterval);
      for (const client of wss.clients) {
        client.close();
      }
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function handleSessionConnection(
  ws: WebSocket,
  options: VoiceSessionServerOptions,
  adapterFactory: (provider: VoiceProviderConfig | ModularPipelineOptions) => VoiceAdapter,
): Promise<void> {
  const pendingConfirmations = new Map<string, PendingConfirmation>();
  let adapter: VoiceAdapter | null = null;
  let closed = false;
  let messageChain: Promise<void> = Promise.resolve();

  const cleanup = async () => {
    if (closed) {
      return;
    }
    closed = true;
    for (const pending of pendingConfirmations.values()) {
      pending.resolve(false);
    }
    pendingConfirmations.clear();
    if (adapter) {
      await adapter.close().catch(() => undefined);
    }
  };

  ws.on('close', () => {
    void cleanup();
  });

  ws.on('error', () => {
    void cleanup();
  });

  const handleToolCall = async (event: VoiceToolCallEvent) => {
    if (!adapter || closed) {
      return;
    }

    sendJson(ws, {
      type: 'tool_call',
      callId: event.callId,
      tool: event.name,
      name: event.name,
      arguments: event.arguments,
    });

    let resultSubmitted = false;
    try {
      const initial = await callGatewayTool(options.gatewayUrl, event.name, event.arguments);

      if (initial.status === 202 || initial.body.status === 'confirmation_required') {
        const confirmationToken = initial.body.confirmationToken ?? '';
        const key = `${event.callId}:${confirmationToken}`;

        const approved = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => {
            if (pendingConfirmations.delete(key)) {
              resolve(false);
            }
          }, 300_000);
          timer.unref?.();

          pendingConfirmations.set(key, {
            resolve: (val: boolean) => {
              clearTimeout(timer);
              resolve(val);
            },
          });
          sendJson(ws, {
            type: 'confirmation_required',
            callId: event.callId,
            confirmationToken,
            tool: initial.body.tool ?? event.name,
            riskLevel: initial.body.riskLevel ?? 'destructive',
            arguments: event.arguments,
          });
        });

        pendingConfirmations.delete(key);

        if (closed) {
          return;
        }

        if (!approved) {
          resultSubmitted = true;
          await adapter.submitToolResult(event.callId, {
            cancelled: true,
            reason: 'Tool call cancelled by user',
          });
          return;
        }

        const confirmed = await callGatewayTool(
          options.gatewayUrl,
          event.name,
          event.arguments,
          confirmationToken,
        );

        resultSubmitted = true;
        if (confirmed.status >= 200 && confirmed.status < 300) {
          await adapter.submitToolResult(event.callId, confirmed.body.result ?? confirmed.body);
        } else {
          await adapter.submitToolResult(event.callId, {
            error: confirmed.body.error ?? confirmed.body.reason ?? 'Tool call failed',
            status: confirmed.status,
          });
        }
        return;
      }

      resultSubmitted = true;
      if (initial.status >= 200 && initial.status < 300) {
        await adapter.submitToolResult(event.callId, initial.body.result ?? initial.body);
      } else {
        await adapter.submitToolResult(event.callId, {
          error: initial.body.error ?? initial.body.reason ?? 'Tool call denied',
          status: initial.status,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      sendJson(ws, { type: 'error', message });
      if (!resultSubmitted) {
        await adapter.submitToolResult(event.callId, { error: message }).catch(() => undefined);
      }
    }
  };

  const readyPromise = (async () => {
    const tools = await fetchGatewayTools(options.gatewayUrl);
    if (closed) {
      return;
    }
    const created = adapterFactory(options.provider);
    adapter = created;

    created.on('audio', (payload) => {
      sendJson(ws, {
        type: 'audio',
        audio: payload.audio.toString('base64'),
        format: payload.format ?? 'pcm16',
        ...(payload.sampleRate ? { sampleRate: payload.sampleRate } : {}),
      });
    });

    created.on('transcript', (payload) => {
      sendJson(ws, {
        type: 'transcript',
        role: payload.role,
        text: payload.text,
        isFinal: payload.isFinal ?? true,
      });
    });

    created.on('tool_call', (event) => {
      void handleToolCall(event);
    });

    created.on('error', (err) => {
      sendJson(ws, { type: 'error', message: err.message });
    });

    created.on('close', () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.close();
      }
    });

    await created.connect(tools);
    if (closed) {
      await created.close().catch(() => undefined);
    }
  })().catch((err) => {
    sendJson(ws, {
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
    ws.close();
  });

  ws.on('message', (data, isBinary) => {
    messageChain = messageChain.then(async () => {
      try {
        if (isBinary) {
          await readyPromise;
          if (adapter && !closed) {
            const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer);
            await adapter.sendAudio(buf);
          }
          return;
        }

        const raw = typeof data === 'string' ? data : data.toString('utf8');
        const msg = JSON.parse(raw) as Record<string, unknown>;

        if (msg.type === 'confirm_tool_call') {
          const callId = String(msg.callId ?? '');
          const token = String(msg.confirmationToken ?? '');
          const approved = Boolean(msg.approved);
          const exactKey = `${callId}:${token}`;
          const pending = token
            ? pendingConfirmations.get(exactKey)
            : (pendingConfirmations.get(exactKey) ??
              Array.from(pendingConfirmations.entries()).find(([k]) =>
                k.startsWith(`${callId}:`),
              )?.[1]);
          if (pending) {
            pending.resolve(approved);
          }
          return;
        }

        await readyPromise;
        if (!adapter || closed) {
          return;
        }

        if (msg.type === 'text' && typeof msg.text === 'string') {
          await adapter.sendText(msg.text);
        } else if (msg.type === 'audio') {
          const b64 = typeof msg.audio === 'string' ? msg.audio : typeof msg.data === 'string' ? msg.data : null;
          if (b64 !== null) {
            await adapter.sendAudio(Buffer.from(b64, 'base64'));
          }
        } else if (msg.type === 'interrupt') {
          await adapter.interrupt?.();
        } else if (msg.type === 'audio_end') {
          await adapter.commitAudio?.();
        }
      } catch (err) {
        sendJson(ws, {
          type: 'error',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    });
  });
}
