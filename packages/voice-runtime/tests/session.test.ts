import http from 'node:http';
import WebSocket from 'ws';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@voice-infra-mcp/core';
import { createVoiceSessionServer, type VoiceSessionServer } from '../src/session-server.js';

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function connectWs(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
  });
}

function collectMessages(
  ws: WebSocket,
  predicate: (messages: Array<Record<string, unknown>>) => boolean,
  timeoutMs = 5000,
): Promise<Array<Record<string, unknown>>> {
  return new Promise((resolve, reject) => {
    const collected: Array<Record<string, unknown>> = [];
    const timer = setTimeout(() => {
      ws.off('message', onMessage);
      reject(new Error(`Timed out waiting for WS messages. Received: ${JSON.stringify(collected)}`));
    }, timeoutMs);

    const onMessage = (data: WebSocket.RawData) => {
      const parsed = JSON.parse(data.toString()) as Record<string, unknown>;
      collected.push(parsed);
      if (predicate(collected)) {
        clearTimeout(timer);
        ws.off('message', onMessage);
        resolve(collected);
      }
    };

    ws.on('message', onMessage);
  });
}

describe('createVoiceSessionServer', () => {
  let modelServer: http.Server;
  let modelUrl: string;
  let gatewayServer: http.Server;
  let gatewayUrl: string;
  let sessionServer: VoiceSessionServer;
  let confirmedGatewayCalls = 0;

  const tools: ToolDefinition[] = [
    {
      name: 'delete_user',
      description: 'Delete a user by id',
      riskLevel: 'destructive',
      inputSchema: {
        type: 'object',
        properties: { id: { type: 'number' } },
        required: ['id'],
      },
      source: { type: 'custom' },
    },
  ];

  beforeAll(async () => {
    modelServer = http.createServer(async (req, res) => {
      const body = await readBody(req);

      if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'Delete user 42' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body.toString('utf8')) as {
          messages: Array<{ role: string; content: string | null }>;
        };
        const toolMsg = [...parsed.messages].reverse().find((m) => m.role === 'tool');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!toolMsg) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_del_1',
                        type: 'function',
                        function: {
                          name: 'delete_user',
                          arguments: JSON.stringify({ id: 42 }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        const toolResult = JSON.parse(toolMsg.content ?? '{}') as {
          deleted?: boolean;
          cancelled?: boolean;
        };
        const text = toolResult.cancelled
          ? 'User deletion was cancelled.'
          : 'User 42 was deleted.';

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: text,
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('SESSION_AUDIO'));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => modelServer.listen(0, '127.0.0.1', () => resolve()));
    const modelAddr = modelServer.address();
    if (!modelAddr || typeof modelAddr === 'string') {
      throw new Error('Failed to bind model server');
    }
    modelUrl = `http://127.0.0.1:${modelAddr.port}`;

    gatewayServer = http.createServer(async (req, res) => {
      const body = await readBody(req);

      if (req.method === 'GET' && req.url === '/tools') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ tools }));
        return;
      }

      if (req.method === 'POST' && req.url === '/tools/call') {
        const parsed = JSON.parse(body.toString('utf8')) as {
          name: string;
          arguments: Record<string, unknown>;
          confirmationToken?: string;
        };

        if (!parsed.confirmationToken) {
          res.writeHead(202, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'confirmation_required',
              confirmationToken: 'confirm-tok-42',
              tool: parsed.name,
              riskLevel: 'destructive',
            }),
          );
          return;
        }

        if (parsed.confirmationToken === 'confirm-tok-42') {
          confirmedGatewayCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ result: { deleted: true, id: parsed.arguments.id } }));
          return;
        }

        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid confirmation token' }));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', () => resolve()));
    const gwAddr = gatewayServer.address();
    if (!gwAddr || typeof gwAddr === 'string') {
      throw new Error('Failed to bind gateway server');
    }
    gatewayUrl = `http://127.0.0.1:${gwAddr.port}`;

    sessionServer = await createVoiceSessionServer({
      provider: {
        provider: 'modular',
        stt: { provider: 'openai', baseUrl: modelUrl },
        llm: { provider: 'openai', model: 'gpt-4o-mini', baseUrl: modelUrl },
        tts: { provider: 'openai', model: 'tts-1', voice: 'alloy', baseUrl: modelUrl },
      },
      gatewayUrl,
      port: 0,
      apiKey: 'secret-key',
    });
  });

  afterAll(async () => {
    await sessionServer.close();
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
    await new Promise<void>((resolve) => modelServer.close(() => resolve()));
  });

  it('rejects unauthorized WebSocket connections when apiKey is configured', async () => {
    await expect(connectWs(sessionServer.url)).rejects.toThrow();
  });

  it('runs text -> tool_call -> confirmation_required -> confirm -> response flow', async () => {
    const ws = await connectWs(`${sessionServer.url}?apiKey=secret-key`);

    const waitConfirm = collectMessages(ws, (msgs) =>
      msgs.some((m) => m.type === 'confirmation_required'),
    );

    ws.send(JSON.stringify({ type: 'text', text: 'Delete user 42' }));

    const preConfirmMsgs = await waitConfirm;
    const confirmReq = preConfirmMsgs.find((m) => m.type === 'confirmation_required');
    expect(confirmReq).toMatchObject({
      type: 'confirmation_required',
      callId: 'call_del_1',
      confirmationToken: 'confirm-tok-42',
      tool: 'delete_user',
      riskLevel: 'destructive',
      arguments: { id: 42 },
    });

    const waitFinal = collectMessages(ws, (msgs) => msgs.some((m) => m.type === 'audio'));

    ws.send(
      JSON.stringify({
        type: 'confirm_tool_call',
        callId: 'call_del_1',
        confirmationToken: 'confirm-tok-42',
        approved: true,
      }),
    );

    const postConfirmMsgs = await waitFinal;
    const assistantTranscript = postConfirmMsgs.find(
      (m) => m.type === 'transcript' && m.role === 'assistant',
    );
    const audioMsg = postConfirmMsgs.find((m) => m.type === 'audio');

    expect(confirmedGatewayCalls).toBe(1);
    expect(assistantTranscript).toMatchObject({
      type: 'transcript',
      role: 'assistant',
      text: 'User 42 was deleted.',
    });
    expect(Buffer.from(String(audioMsg?.audio), 'base64').toString('utf8')).toBe('SESSION_AUDIO');

    ws.close();
  });

  it('runs audio -> tool_call -> confirmation_required -> reject -> cancelled response flow', async () => {
    const beforeCalls = confirmedGatewayCalls;
    const ws = await connectWs(`${sessionServer.url}?apiKey=secret-key`);

    const waitConfirm = collectMessages(ws, (msgs) =>
      msgs.some((m) => m.type === 'confirmation_required'),
    );

    ws.send(
      JSON.stringify({
        type: 'audio',
        audio: Buffer.from('FAKE_AUDIO').toString('base64'),
      }),
    );
    ws.send(JSON.stringify({ type: 'audio_end' }));

    await waitConfirm;

    const waitFinal = collectMessages(ws, (msgs) => msgs.some((m) => m.type === 'audio'));

    ws.send(
      JSON.stringify({
        type: 'confirm_tool_call',
        callId: 'call_del_1',
        confirmationToken: 'confirm-tok-42',
        approved: false,
      }),
    );

    const postRejectMsgs = await waitFinal;
    const assistantTranscript = postRejectMsgs.find(
      (m) => m.type === 'transcript' && m.role === 'assistant',
    );

    expect(confirmedGatewayCalls).toBe(beforeCalls);
    expect(assistantTranscript).toMatchObject({
      type: 'transcript',
      role: 'assistant',
      text: 'User deletion was cancelled.',
    });

    ws.close();
  });
});
