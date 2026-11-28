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
        reject(err);
      };

      ws.once('open', onOpen);
      ws.once('error', onInitialError);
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
    this.sendEvent({
      type: 'conversation.item.create',
      item: {
        type: 'function_call_output',
        call_id: callId,
        output: typeof result === 'string' ? result : JSON.stringify(result),
      },
    });
    this.sendEvent({ type: 'response.create' });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      await new Promise<void>((resolve) => {
        const ws = this.ws!;
        ws.once('close', () => resolve());
        ws.close();
      });
    } else {
      this.emit('close');
    }
    this.ws = null;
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
