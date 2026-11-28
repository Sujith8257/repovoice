import WebSocket from 'ws';
import type { OpenAIRealtimeConfig, ToolDefinition } from '@voice-infra-mcp/core';
import { BaseVoiceAdapter } from '../adapter.js';

export interface OpenAIRealtimeAdapterOptions extends OpenAIRealtimeConfig {
  url?: string;
}

interface RealtimeServerEvent {
  type: string;
  delta?: string;
  transcript?: string;
  text?: string;
  call_id?: string;
  name?: string;
  arguments?: string | Record<string, unknown>;
  error?: { message?: string };
}

function safeParseArguments(raw: string | Record<string, unknown> | undefined): Record<string, unknown> {
  if (!raw) {
    return {};
  }
  if (typeof raw === 'object') {
    return raw;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

/**
 * VoiceAdapter implementation backed by the OpenAI Realtime WebSocket API.
 */
export class OpenAIRealtimeAdapter extends BaseVoiceAdapter {
  private readonly options: OpenAIRealtimeAdapterOptions;
  private ws: WebSocket | null = null;
  private closed = false;
  private readonly pendingToolCalls = new Set<string>();

  constructor(options: OpenAIRealtimeAdapterOptions) {
    super();
    this.options = options;
  }

  async connect(tools: ToolDefinition[]): Promise<void> {
    this.closed = false;
    const model = this.options.model ?? 'gpt-4o-realtime-preview';
    const url =
      this.options.url ??
      `wss://api.openai.com/v1/realtime?model=${encodeURIComponent(model)}`;
    const apiKey = this.options.apiKey ?? process.env.OPENAI_API_KEY;

    const headers: Record<string, string> = {
      'OpenAI-Beta': 'realtime=v1',
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    await new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(url, { headers });
      this.ws = ws;

      const onOpen = () => {
        ws.off('error', onInitialError);
        ws.off('close', onInitialClose);
        if (this.closed) {
          ws.close();
          reject(new Error('OpenAIRealtimeAdapter closed during connect'));
          return;
        }
        this.attachListeners(ws);
        this.sendEvent({
          type: 'session.update',
          session: {
            modalities: ['audio', 'text'],
            voice: this.options.voice ?? 'alloy',
            ...(this.options.instructions ? { instructions: this.options.instructions } : {}),
            tools: tools.map((tool) => ({
              type: 'function',
              name: tool.name,
              description: tool.description,
              parameters: tool.inputSchema,
            })),
            tool_choice: 'auto',
          },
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
        reject(new Error('OpenAIRealtimeAdapter WebSocket closed before opening'));
      };

      ws.once('open', onOpen);
      ws.once('error', onInitialError);
      ws.once('close', onInitialClose);
    });
  }

  async sendAudio(chunk: Buffer): Promise<void> {
    this.ensureOpen();
    this.sendEvent({
      type: 'input_audio_buffer.append',
      audio: chunk.toString('base64'),
    });
  }

  async sendText(text: string): Promise<void> {
    this.ensureOpen();
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'message',
        role: 'user',
        content: [
          {
            type: 'input_text',
            text,
          },
        ],
      },
    });
    this.sendEvent({ type: 'response.create' });
  }

  async submitToolResult(callId: string, result: unknown): Promise<void> {
    this.ensureOpen();
    this.pendingToolCalls.delete(callId);
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: typeof result === 'string' ? result : JSON.stringify(result),
      },
    });
    if (this.pendingToolCalls.size === 0) {
      this.sendEvent({ type: 'response.create' });
    }
  }

  async interrupt(): Promise<void> {
    this.ensureOpen();
    this.sendEvent({ type: 'response.cancel' });
  }

  async commitAudio(): Promise<void> {
    this.ensureOpen();
    this.sendEvent({ type: 'input_audio_buffer.commit' });
    this.sendEvent({ type: 'response.create' });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.pendingToolCalls.clear();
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
    } else {
      this.emit('close');
    }
  }

  private attachListeners(ws: WebSocket): void {
    ws.on('message', (data) => {
      try {
        const raw = typeof data === 'string' ? data : data.toString('utf8');
        const event = JSON.parse(raw) as RealtimeServerEvent;
        this.handleServerEvent(event);
      } catch (err) {
        this.emit('error', err instanceof Error ? err : new Error(String(err)));
      }
    });

    ws.on('error', (err) => {
      this.emit('error', err instanceof Error ? err : new Error(String(err)));
    });

    ws.on('close', () => {
      this.closed = true;
      this.emit('close');
    });
  }

  private handleServerEvent(event: RealtimeServerEvent): void {
    switch (event.type) {
      case 'response.audio.delta':
      case 'response.output_audio.delta': {
        if (typeof event.delta === 'string' && event.delta.length > 0) {
          this.emit('audio', {
            audio: Buffer.from(event.delta, 'base64'),
            format: 'pcm16',
            sampleRate: 24000,
          });
        }
        break;
      }
      case 'response.audio_transcript.delta':
      case 'response.output_audio_transcript.delta': {
        if (typeof event.delta === 'string') {
          this.emit('transcript', {
            role: 'assistant',
            text: event.delta,
            isFinal: false,
          });
        }
        break;
      }
      case 'response.audio_transcript.done':
      case 'response.output_audio_transcript.done': {
        if (typeof event.transcript === 'string') {
          this.emit('transcript', {
            role: 'assistant',
            text: event.transcript,
            isFinal: true,
          });
        }
        break;
      }
      case 'response.text.done': {
        if (typeof event.text === 'string') {
          this.emit('transcript', {
            role: 'assistant',
            text: event.text,
            isFinal: true,
          });
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        if (typeof event.transcript === 'string') {
          this.emit('transcript', {
            role: 'user',
            text: event.transcript,
            isFinal: true,
          });
        }
        break;
      }
      case 'response.function_call_arguments.done': {
        if (event.call_id && event.name) {
          this.pendingToolCalls.add(event.call_id);
          this.emit('tool_call', {
            callId: event.call_id,
            name: event.name,
            arguments: safeParseArguments(event.arguments),
          });
        }
        break;
      }
      case 'error': {
        this.emit('error', new Error(event.error?.message ?? 'OpenAI Realtime error'));
        break;
      }
      default:
        break;
    }
  }

  private sendEvent(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('OpenAIRealtimeAdapter WebSocket is not open');
    }
    this.ws.send(JSON.stringify(payload));
  }

  private ensureOpen(): void {
    if (this.closed || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('OpenAIRealtimeAdapter is not connected');
    }
  }
}
