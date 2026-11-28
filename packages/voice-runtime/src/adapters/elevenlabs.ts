import WebSocket from 'ws';
import type { ElevenLabsConfig, ToolDefinition } from '@voice-infra-mcp/core';
import { BaseVoiceAdapter } from '../adapter.js';

export interface ElevenLabsAdapterOptions extends ElevenLabsConfig {
  url?: string;
  fetch?: typeof globalThis.fetch;
}

function normalizeToolParameters(inputSchema: Record<string, unknown>): Record<string, unknown> {
  const props =
    inputSchema.properties &&
    typeof inputSchema.properties === 'object' &&
    !Array.isArray(inputSchema.properties)
      ? inputSchema.properties
      : {};
  const required = Array.isArray(inputSchema.required) ? inputSchema.required : undefined;
  return {
    type: 'object',
    properties: props,
    ...(required && required.length > 0 ? { required } : {}),
  };
}

async function provisionElevenLabsAgent(
  apiKey: string,
  tools: ToolDefinition[],
  options: ElevenLabsAdapterOptions,
  fetchImpl: typeof globalThis.fetch,
): Promise<string> {
  const headers = {
    'xi-api-key': apiKey,
    'Content-Type': 'application/json',
  };

  const toolIds: string[] = [];
  for (const tool of tools) {
    const res = await fetchImpl('https://api.elevenlabs.io/v1/convai/tools', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        tool_config: {
          type: 'client',
          name: tool.name,
          description: tool.description || tool.name,
          expects_response: true,
          parameters: normalizeToolParameters(tool.inputSchema),
        },
      }),
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Failed to create ElevenLabs tool '${tool.name}' (${res.status}): ${text}`);
    }
    const data = (await res.json()) as { id?: string; tool_id?: string };
    const id = data.id ?? data.tool_id;
    if (id) {
      toolIds.push(id);
    }
  }

  const agentRes = await fetchImpl('https://api.elevenlabs.io/v1/convai/agents/create', {
    method: 'POST',
    headers,
    body: JSON.stringify({
      name: 'repovoice-agent',
      conversation_config: {
        agent: {
          first_message: 'Hi! I am connected to your app. How can I help?',
          language: 'en',
          prompt: {
            prompt:
              options.instructions ??
              'You are a helpful voice assistant connected to the user application. Use the available client tools to answer questions and perform actions.',
            ...(toolIds.length > 0 ? { tool_ids: toolIds } : {}),
          },
        },
        ...(options.voice ? { tts: { voice_id: options.voice } } : {}),
      },
    }),
  });

  if (!agentRes.ok) {
    const text = await agentRes.text();
    throw new Error(`Failed to create ElevenLabs agent (${agentRes.status}): ${text}`);
  }

  const agentData = (await agentRes.json()) as { agent_id?: string };
  if (!agentData.agent_id) {
    throw new Error('ElevenLabs agents/create response did not include agent_id');
  }
  return agentData.agent_id;
}

interface ElevenLabsServerEvent {
  type?: string;
  ping_event?: { event_id?: number };
  audio_event?: { audio_base_64?: string };
  user_transcription_event?: { user_transcript?: string };
  agent_response_event?: { agent_response?: string };
  client_tool_call?: {
    tool_call_id?: string;
    tool_name?: string;
    parameters?: Record<string, unknown>;
  };
  error?: { message?: string };
  message?: string;
}

/**
 * VoiceAdapter implementation backed by the ElevenLabs Conversational AI WebSocket API.
 */
export class ElevenLabsAdapter extends BaseVoiceAdapter {
  private readonly options: ElevenLabsAdapterOptions;
  private readonly fetchImpl: typeof globalThis.fetch;
  private ws: WebSocket | null = null;
  private closed = false;
  private provisionedAgentId: string | null = null;

  constructor(options: ElevenLabsAdapterOptions) {
    super();
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async connect(tools: ToolDefinition[]): Promise<void> {
    this.closed = false;
    const apiKey = this.options.apiKey ?? process.env.ELEVENLABS_API_KEY;
    let agentId =
      this.options.agentId ??
      process.env.ELEVENLABS_AGENT_ID ??
      this.provisionedAgentId ??
      undefined;

    if (!this.options.url && !agentId) {
      if (!apiKey) {
        throw new Error(
          'ELEVENLABS_API_KEY is required (set it in your environment or voice-mcp.config.yaml)',
        );
      }
      agentId = await provisionElevenLabsAgent(apiKey, tools, this.options, this.fetchImpl);
      this.provisionedAgentId = agentId;
      process.stderr.write(`Auto-provisioned ElevenLabs agent: ${agentId} (${tools.length} tools)\n`);
    }

    const url =
      this.options.url ??
      `wss://api.elevenlabs.io/v1/convai/conversation?agent_id=${encodeURIComponent(agentId!)}`;
    const headers: Record<string, string> = {};
    if (apiKey) {
      headers['xi-api-key'] = apiKey;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      this.ws = ws;

      const onOpen = () => {
        ws.off('error', onInitialError);
        ws.off('close', onInitialClose);
        if (this.closed) {
          ws.close();
          reject(new Error('ElevenLabsAdapter closed during connect'));
          return;
        }
        this.attachListeners(ws);

        const override: Record<string, unknown> = {};
        if (this.options.instructions) {
          override.agent = { prompt: { prompt: this.options.instructions } };
        }
        if (this.options.voice) {
          override.tts = { voice_id: this.options.voice };
        }
        this.sendEvent({
          type: 'conversation_initiation_client_data',
          ...(Object.keys(override).length > 0
            ? { conversation_config_override: override }
            : {}),
        });
        resolve();
      };

      const onInitialError = (err: Error) => {
        ws.off('open', onOpen);
        ws.off('close', onInitialClose);
        reject(err);
      };

      const onInitialClose = () => {
        ws.off('open', onOpen);
        ws.off('error', onInitialError);
        reject(new Error('ElevenLabsAdapter WebSocket closed before opening'));
      };

      ws.once('open', onOpen);
      ws.once('error', onInitialError);
      ws.once('close', onInitialClose);
    });
  }

  async sendAudio(chunk: Buffer): Promise<void> {
    this.ensureOpen();
    this.sendEvent({
      user_audio_chunk: chunk.toString('base64'),
    });
  }

  async sendText(text: string): Promise<void> {
    this.ensureOpen();
    this.emit('transcript', { role: 'user', text, isFinal: true });
    this.sendEvent({
      type: 'user_message',
      text,
    });
  }

  async submitToolResult(callId: string, result: unknown): Promise<void> {
    this.ensureOpen();
    const isError = Boolean(result && typeof result === 'object' && 'error' in result);
    this.sendEvent({
      type: 'client_tool_result',
      tool_call_id: callId,
      result: typeof result === 'string' ? result : JSON.stringify(result),
      is_error: isError,
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    const ws = this.ws;
    this.ws = null;
    if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        ws.once('close', () => resolve());
        if (ws.readyState === WebSocket.CONNECTING) {
          ws.terminate();
        } else {
          ws.close();
        }
      });
    }
    this.emit('close');
  }

  private attachListeners(ws: WebSocket): void {
    ws.on('message', (rawData) => {
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        const event = JSON.parse(text) as ElevenLabsServerEvent;
        this.handleServerEvent(event);
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.on('error', (err) => {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    });

    ws.on('close', () => {
      if (!this.closed) {
        this.closed = true;
        this.ws = null;
        this.emit('close');
      }
    });
  }

  private handleServerEvent(event: ElevenLabsServerEvent): void {
    switch (event.type) {
      case 'ping': {
        if (event.ping_event?.event_id !== undefined) {
          this.sendEvent({
            type: 'pong',
            event_id: event.ping_event.event_id,
          });
        }
        break;
      }
      case 'audio': {
        const base64 = event.audio_event?.audio_base_64;
        if (base64) {
          this.emit('audio', {
            audio: Buffer.from(base64, 'base64'),
            format: 'pcm16',
            sampleRate: 16000,
          });
        }
        break;
      }
      case 'user_transcript': {
        const transcript = event.user_transcription_event?.user_transcript;
        if (transcript) {
          this.emit('transcript', {
            role: 'user',
            text: transcript,
            isFinal: true,
          });
        }
        break;
      }
      case 'agent_response': {
        const responseText = event.agent_response_event?.agent_response;
        if (responseText) {
          this.emit('transcript', {
            role: 'assistant',
            text: responseText,
            isFinal: true,
          });
        }
        break;
      }
      case 'client_tool_call': {
        const call = event.client_tool_call;
        if (call?.tool_call_id && call?.tool_name) {
          this.emit('tool_call', {
            callId: call.tool_call_id,
            name: call.tool_name,
            arguments: call.parameters ?? {},
          });
        }
        break;
      }
      case 'error': {
        this.emit(
          'error',
          new Error(event.error?.message ?? event.message ?? 'ElevenLabs error'),
        );
        break;
      }
      default:
        break;
    }
  }

  private sendEvent(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('ElevenLabs WebSocket is not open');
    }
    this.ws.send(JSON.stringify(payload));
  }

  private ensureOpen(): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('ElevenLabsAdapter is not connected');
    }
  }
}
