import type {
  VoiceAgentClientOptions,
  VoiceClientEventMap,
  VoiceClientEventName,
  VoiceEventHandler,
} from './types.js';

interface MinimalWebSocket {
  readonly readyState: number;
  binaryType?: string;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
}

const WS_OPEN = 1;

function decodeBase64(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    return new Uint8Array(Buffer.from(b64, 'base64'));
  }
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function encodeBase64(chunk: ArrayBuffer | ArrayBufferView): string {
  const view =
    chunk instanceof ArrayBuffer
      ? new Uint8Array(chunk)
      : new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);

  if (typeof Buffer !== 'undefined') {
    return Buffer.from(view).toString('base64');
  }
  let binary = '';
  for (let i = 0; i < view.length; i++) {
    binary += String.fromCharCode(view[i]);
  }
  return btoa(binary);
}

function appendApiKeyQuery(rawUrl: string, apiKey: string): string {
  const url = new URL(rawUrl);
  if (!url.searchParams.has('apiKey')) {
    url.searchParams.set('apiKey', apiKey);
  }
  return url.toString();
}

async function createIsomorphicWebSocket(
  url: string,
  apiKey?: string,
): Promise<MinimalWebSocket> {
  const isBrowser =
    typeof window !== 'undefined' && typeof globalThis.WebSocket === 'function';

  if (isBrowser) {
    const targetUrl = apiKey ? appendApiKeyQuery(url, apiKey) : url;
    return new globalThis.WebSocket(targetUrl) as unknown as MinimalWebSocket;
  }

  // In Node.js, prefer `ws` so Authorization headers can be sent cleanly.
  try {
    const wsModule = await import('ws');
    const WsCtor = (wsModule.default ?? wsModule.WebSocket ?? wsModule) as unknown as {
      new (address: string, options?: { headers?: Record<string, string> }): MinimalWebSocket;
    };
    const options = apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : undefined;
    return new WsCtor(url, options);
  } catch {
    if (typeof globalThis.WebSocket === 'function') {
      const targetUrl = apiKey ? appendApiKeyQuery(url, apiKey) : url;
      return new globalThis.WebSocket(targetUrl) as unknown as MinimalWebSocket;
    }
    throw new Error('No WebSocket implementation available in this environment.');
  }
}

/**
 * Isomorphic TypeScript client for Voice Infra MCP WebSocket sessions.
 */
export class VoiceAgentClient {
  private readonly url: string;
  private readonly apiKey?: string;
  private ws: MinimalWebSocket | null = null;
  private connectPromise: Promise<void> | null = null;
  private readonly listeners = new Map<
    VoiceClientEventName,
    Set<VoiceEventHandler<VoiceClientEventName>>
  >();

  constructor(options: VoiceAgentClientOptions) {
    this.url = options.url;
    this.apiKey = options.apiKey;
  }

  /** Whether the underlying WebSocket is currently open. */
  get connected(): boolean {
    return this.ws !== null && this.ws.readyState === WS_OPEN;
  }

  /** Connect to the voice session WebSocket server. */
  async connect(): Promise<void> {
    if (this.connected) {
      return;
    }
    if (this.connectPromise) {
      return this.connectPromise;
    }

    this.connectPromise = (async () => {
      const ws = await createIsomorphicWebSocket(this.url, this.apiKey);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      await new Promise<void>((resolve, reject) => {
        let settled = false;

        ws.onopen = () => {
          if (!settled) {
            settled = true;
            resolve();
          }
          this.emit('open', undefined);
        };

        ws.onerror = (err) => {
          const message =
            err && typeof err === 'object' && 'message' in err
              ? String((err as { message: unknown }).message)
              : 'WebSocket error';
          if (!settled) {
            settled = true;
            reject(new Error(message));
          }
          this.emit('error', { type: 'error', message });
        };

        ws.onmessage = (ev) => {
          this.handleRawMessage(ev.data);
        };

        ws.onclose = (ev) => {
          if (this.ws === ws) {
            this.ws = null;
          }
          if (!settled) {
            settled = true;
            reject(new Error(`WebSocket closed before opening (code ${ev?.code ?? 1006})`));
          }
          this.emit('close', {
            type: 'close',
            code: ev?.code,
            reason: ev?.reason,
          });
        };
      });
    })().finally(() => {
      this.connectPromise = null;
    });

    return this.connectPromise;
  }

  /** Send a text turn to the voice agent. */
  sendText(text: string): void {
    const ws = this.requireConnected();
    ws.send(JSON.stringify({ type: 'text', text }));
  }

  /** Send an audio chunk (Buffer, Uint8Array, or ArrayBuffer) to the voice agent. */
  sendAudio(chunk: ArrayBuffer | ArrayBufferView): void {
    const ws = this.requireConnected();
    const audio = encodeBase64(chunk);
    ws.send(JSON.stringify({ type: 'audio', audio }));
  }

  /** Respond to a `confirmation_required` event from the server. */
  confirmToolCall(
    callId: string,
    confirmationToken: string,
    approved: boolean,
  ): void {
    const ws = this.requireConnected();
    ws.send(
      JSON.stringify({
        type: 'confirm_tool_call',
        callId,
        confirmationToken,
        approved,
      }),
    );
  }

  /** Register an event listener for session events. */
  on<K extends VoiceClientEventName>(
    event: K,
    handler: VoiceEventHandler<K>,
  ): this {
    let set = this.listeners.get(event);
    if (!set) {
      set = new Set();
      this.listeners.set(event, set);
    }
    set.add(handler as VoiceEventHandler<VoiceClientEventName>);
    return this;
  }

  /** Remove an event listener. */
  off<K extends VoiceClientEventName>(
    event: K,
    handler: VoiceEventHandler<K>,
  ): this {
    this.listeners
      .get(event)
      ?.delete(handler as VoiceEventHandler<VoiceClientEventName>);
    return this;
  }

  /** Close the WebSocket connection. */
  async close(code = 1000, reason = 'Client closed'): Promise<void> {
    const ws = this.ws;
    if (!ws) {
      return;
    }
    if (ws.readyState === 2 || ws.readyState === 3) {
      this.ws = null;
      return;
    }

    await new Promise<void>((resolve) => {
      const prevOnClose = ws.onclose;
      ws.onclose = (ev) => {
        prevOnClose?.(ev);
        resolve();
      };
      ws.close(code, reason);
    });
  }

  private requireConnected(): MinimalWebSocket {
    if (!this.ws || this.ws.readyState !== WS_OPEN) {
      throw new Error('VoiceAgentClient is not connected. Call connect() first.');
    }
    return this.ws;
  }

  private emit<K extends VoiceClientEventName>(
    event: K,
    payload: VoiceClientEventMap[K],
  ): void {
    const set = this.listeners.get(event);
    if (!set) return;
    for (const handler of set) {
      handler(payload);
    }
  }

  private handleRawMessage(raw: unknown): void {
    if (raw instanceof ArrayBuffer || ArrayBuffer.isView(raw)) {
      const audio =
        raw instanceof ArrayBuffer
          ? new Uint8Array(raw)
          : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
      this.emit('audio', { type: 'audio', audio });
      return;
    }

    const text = typeof raw === 'string' ? raw : String(raw);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      this.emit('error', {
        type: 'error',
        message: 'Received invalid JSON message from server',
      });
      return;
    }

    switch (parsed.type) {
      case 'transcript':
        this.emit('transcript', {
          type: 'transcript',
          text: String(parsed.text ?? ''),
          role: parsed.role ? String(parsed.role) : undefined,
          isFinal:
            typeof parsed.isFinal === 'boolean'
              ? parsed.isFinal
              : typeof parsed.is_final === 'boolean'
                ? parsed.is_final
                : undefined,
        });
        break;
      case 'audio': {
        const b64 =
          typeof parsed.audio === 'string'
            ? parsed.audio
            : typeof parsed.data === 'string'
              ? parsed.data
              : '';
        let audioBytes: Uint8Array;
        try {
          audioBytes = b64 ? decodeBase64(b64) : new Uint8Array(0);
        } catch {
          this.emit('error', {
            type: 'error',
            message: 'Received invalid base64 audio from server',
          });
          break;
        }
        const format = typeof parsed.format === 'string' ? parsed.format : undefined;
        const sampleRate =
          typeof parsed.sampleRate === 'number'
            ? parsed.sampleRate
            : typeof parsed.sample_rate === 'number'
              ? parsed.sample_rate
              : undefined;
        this.emit('audio', {
          type: 'audio',
          audio: audioBytes,
          data: b64 || undefined,
          format,
          sampleRate,
        });
        break;
      }
      case 'tool_call':
        this.emit('tool_call', {
          type: 'tool_call',
          callId: String(parsed.callId ?? parsed.call_id ?? ''),
          tool: String(parsed.tool ?? parsed.name ?? ''),
          arguments:
            (parsed.arguments as Record<string, unknown> | undefined) ?? {},
          result: parsed.result,
        });
        break;
      case 'confirmation_required':
        this.emit('confirmation_required', {
          type: 'confirmation_required',
          callId: String(parsed.callId ?? parsed.call_id ?? ''),
          confirmationToken: String(
            parsed.confirmationToken ?? parsed.confirmation_token ?? '',
          ),
          tool: String(parsed.tool ?? parsed.name ?? ''),
          riskLevel: (parsed.riskLevel ?? parsed.risk_level ?? 'write') as
            | 'read'
            | 'write'
            | 'destructive',
          arguments:
            (parsed.arguments as Record<string, unknown> | undefined) ?? {},
        });
        break;
      case 'error':
        this.emit('error', {
          type: 'error',
          message: String(parsed.message ?? parsed.error ?? 'Unknown error'),
          code: parsed.code ? String(parsed.code) : undefined,
        });
        break;
      default:
        break;
    }
  }
}
