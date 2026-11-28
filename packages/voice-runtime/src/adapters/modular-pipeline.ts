import type {
  LlmConfig,
  ModularVoiceConfig,
  SttConfig,
  ToolDefinition,
  TtsConfig,
} from '@voice-infra-mcp/core';
import { BaseVoiceAdapter } from '../adapter.js';

export interface ModularEndpointOptions {
  baseUrl?: string;
}

export interface ModularPipelineOptions
  extends Omit<ModularVoiceConfig, 'stt' | 'llm' | 'tts'> {
  stt: SttConfig & ModularEndpointOptions;
  llm: LlmConfig & ModularEndpointOptions;
  tts: TtsConfig & ModularEndpointOptions;
  systemPrompt?: string;
  fetch?: typeof globalThis.fetch;
}

interface ChatToolCall {
  id: string;
  type: 'function';
  function: {
    name: string;
    arguments: string;
  };
}

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: ChatToolCall[];
  tool_call_id?: string;
}

interface ChatCompletionResponse {
  choices?: Array<{
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: ChatToolCall[];
    };
  }>;
}

function normalizeBaseUrl(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}

function resolveSttBaseUrl(stt: SttConfig & ModularEndpointOptions): string {
  if (stt.baseUrl) {
    return normalizeBaseUrl(stt.baseUrl);
  }
  if (stt.provider === 'groq') {
    return 'https://api.groq.com/openai';
  }
  return 'https://api.openai.com';
}

function resolveLlmBaseUrl(llm: LlmConfig & ModularEndpointOptions): string {
  if (llm.baseUrl) {
    return normalizeBaseUrl(llm.baseUrl);
  }
  if (llm.provider === 'ollama') {
    return 'http://localhost:11434';
  }
  if (llm.provider === 'groq') {
    return 'https://api.groq.com/openai';
  }
  return 'https://api.openai.com';
}

function resolveTtsBaseUrl(tts: TtsConfig & ModularEndpointOptions): string {
  if (tts.baseUrl) {
    return normalizeBaseUrl(tts.baseUrl);
  }
  if (tts.provider === 'elevenlabs') {
    return 'https://api.elevenlabs.io';
  }
  return 'https://api.openai.com';
}

function resolveSttApiKey(stt: SttConfig): string | undefined {
  if (stt.apiKey) return stt.apiKey;
  if (process.env.STT_API_KEY) return process.env.STT_API_KEY;
  if (stt.provider === 'groq') return process.env.GROQ_API_KEY;
  if (stt.provider === 'openai') return process.env.OPENAI_API_KEY;
  return undefined;
}

function resolveLlmApiKey(llm: LlmConfig): string | undefined {
  if (llm.apiKey) return llm.apiKey;
  if (process.env.LLM_API_KEY) return process.env.LLM_API_KEY;
  if (llm.provider === 'groq') return process.env.GROQ_API_KEY;
  if (llm.provider === 'openai') return process.env.OPENAI_API_KEY;
  return undefined;
}

function resolveTtsApiKey(tts: TtsConfig): string | undefined {
  if (tts.apiKey) return tts.apiKey;
  if (process.env.TTS_API_KEY) return process.env.TTS_API_KEY;
  if (tts.provider === 'elevenlabs') return process.env.ELEVENLABS_API_KEY;
  if (tts.provider === 'openai') return process.env.OPENAI_API_KEY;
  return undefined;
}

function wrapPcm16AsWav(pcm: Buffer, sampleRate = 16000, channels = 1, bitsPerSample = 16): Buffer {
  if (pcm.length >= 4 && pcm.subarray(0, 4).toString('ascii') === 'RIFF') {
    return pcm;
  }
  const byteRate = sampleRate * channels * (bitsPerSample / 8);
  const blockAlign = channels * (bitsPerSample / 8);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bitsPerSample, 34);
  header.write('data', 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

function inferAudioFormat(contentType: string | null): string {
  if (!contentType) return 'mp3';
  const lower = contentType.toLowerCase();
  if (lower.includes('wav')) return 'wav';
  if (lower.includes('ogg')) return 'ogg';
  if (lower.includes('pcm')) return 'pcm16';
  if (lower.includes('flac')) return 'flac';
  return 'mp3';
}

function safeParseJson(raw: string): Record<string, unknown> {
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
 * BYO modular voice pipeline (OpenAI-compatible STT -> LLM -> TTS) with tool calling.
 */
export class ModularPipelineAdapter extends BaseVoiceAdapter {
  private readonly options: ModularPipelineOptions;
  private readonly fetchImpl: typeof globalThis.fetch;
  private tools: ToolDefinition[] = [];
  private messages: ChatMessage[] = [];
  private pendingToolCallIds = new Set<string>();
  private audioChunks: Buffer[] = [];
  private turnChain: Promise<void> = Promise.resolve();
  private connected = false;
  private closed = false;

  constructor(options: ModularPipelineOptions) {
    super();
    this.options = options;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
  }

  async connect(tools: ToolDefinition[]): Promise<void> {
    this.tools = tools;
    this.messages = [];
    this.pendingToolCallIds.clear();
    if (this.options.systemPrompt) {
      this.messages.push({ role: 'system', content: this.options.systemPrompt });
    }
    this.connected = true;
    this.closed = false;
  }

  async sendAudio(chunk: Buffer): Promise<void> {
    this.ensureConnected();
    if (chunk.length > 0) {
      this.audioChunks.push(chunk);
    }
  }

  async commitAudio(): Promise<void> {
    this.ensureConnected();
    if (this.audioChunks.length === 0) {
      return;
    }
    const raw = Buffer.concat(this.audioChunks);
    this.audioChunks = [];
    const wav = wrapPcm16AsWav(raw);

    const sttBaseUrl = resolveSttBaseUrl(this.options.stt);
    const formData = new FormData();
    formData.append(
      'file',
      new Blob([new Uint8Array(wav)], { type: 'audio/wav' }),
      'audio.wav',
    );
    formData.append('model', this.options.stt.model ?? 'whisper-1');
    if (this.options.stt.language) {
      formData.append('language', this.options.stt.language);
    }

    const headers: Record<string, string> = {};
    const sttApiKey = resolveSttApiKey(this.options.stt);
    if (sttApiKey) {
      headers.Authorization = `Bearer ${sttApiKey}`;
    }

    const response = await this.fetchWithTimeout(`${sttBaseUrl}/v1/audio/transcriptions`, {
      method: 'POST',
      headers,
      body: formData,
    });

    if (!response.ok) {
      const body = await response.text();
      const err = new Error(`STT request failed (${response.status}): ${body}`);
      this.emit('error', err);
      throw err;
    }

    const data = (await response.json()) as { text?: string };
    const text = (data.text ?? '').trim();
    if (!text) {
      return;
    }

    await this.sendText(text);
  }

  async sendText(text: string): Promise<void> {
    this.ensureConnected();
    const run = this.turnChain.then(async () => {
      this.ensureConnected();
      this.emit('transcript', {
        role: 'user',
        text,
        isFinal: true,
      });
      this.messages.push({ role: 'user', content: text });
      await this.runLlmTurn();
    });
    this.turnChain = run.catch(() => undefined);
    await run;
  }

  async submitToolResult(callId: string, result: unknown): Promise<void> {
    this.ensureConnected();
    this.messages.push({
      role: 'tool',
      tool_call_id: callId,
      content: typeof result === 'string' ? result : JSON.stringify(result),
    });
    this.pendingToolCallIds.delete(callId);

    if (this.pendingToolCallIds.size === 0) {
      await this.runLlmTurn();
    }
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.connected = false;
    this.pendingToolCallIds.clear();
    this.emit('close');
  }

  private async runLlmTurn(): Promise<void> {
    const llmBaseUrl = resolveLlmBaseUrl(this.options.llm);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    const llmApiKey = resolveLlmApiKey(this.options.llm);
    if (llmApiKey) {
      headers.Authorization = `Bearer ${llmApiKey}`;
    }

    const payload: Record<string, unknown> = {
      model: this.options.llm.model,
      messages: this.messages,
    };
    if (this.options.llm.temperature !== undefined) {
      payload.temperature = this.options.llm.temperature;
    }
    if (this.tools.length > 0) {
      payload.tools = this.tools.map((tool) => ({
        type: 'function',
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.inputSchema,
        },
      }));
    }

    const response = await this.fetchWithTimeout(`${llmBaseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });

    if (!response.ok) {
      const body = await response.text();
      const err = new Error(`LLM request failed (${response.status}): ${body}`);
      this.emit('error', err);
      throw err;
    }

    const data = (await response.json()) as ChatCompletionResponse;
    const message = data.choices?.[0]?.message;
    if (!message) {
      return;
    }

    if (message.tool_calls && message.tool_calls.length > 0) {
      this.messages.push({
        role: 'assistant',
        content: message.content ?? null,
        tool_calls: message.tool_calls,
      });

      for (const toolCall of message.tool_calls) {
        this.pendingToolCallIds.add(toolCall.id);
      }
      for (const toolCall of message.tool_calls) {
        this.emit('tool_call', {
          callId: toolCall.id,
          name: toolCall.function.name,
          arguments: safeParseJson(toolCall.function.arguments),
        });
      }
      return;
    }

    const replyText = message.content ?? '';
    if (replyText) {
      this.messages.push({ role: 'assistant', content: replyText });
      this.emit('transcript', {
        role: 'assistant',
        text: replyText,
        isFinal: true,
      });
      await this.synthesizeSpeech(replyText);
    }
  }

  private async synthesizeSpeech(text: string): Promise<void> {
    const ttsBaseUrl = resolveTtsBaseUrl(this.options.tts);
    const ttsApiKey = resolveTtsApiKey(this.options.tts);

    let response: Response;
    if (this.options.tts.provider === 'elevenlabs') {
      const voiceId = this.options.tts.voice ?? 'JBFqnCBsd6RMkjVDRZzb';
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Accept: 'audio/mpeg',
      };
      if (ttsApiKey) {
        headers['xi-api-key'] = ttsApiKey;
      }

      response = await this.fetchWithTimeout(
        `${ttsBaseUrl}/v1/text-to-speech/${encodeURIComponent(voiceId)}`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            text,
            model_id: this.options.tts.model ?? 'eleven_multilingual_v2',
          }),
        },
      );
    } else {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      if (ttsApiKey) {
        headers.Authorization = `Bearer ${ttsApiKey}`;
      }

      response = await this.fetchWithTimeout(`${ttsBaseUrl}/v1/audio/speech`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: this.options.tts.model ?? 'tts-1',
          input: text,
          voice: this.options.tts.voice ?? 'alloy',
        }),
      });
    }

    if (!response.ok) {
      const body = await response.text();
      const err = new Error(`TTS request failed (${response.status}): ${body}`);
      this.emit('error', err);
      throw err;
    }

    const arrayBuffer = await response.arrayBuffer();
    this.emit('audio', {
      audio: Buffer.from(arrayBuffer),
      format: inferAudioFormat(response.headers.get('content-type')),
    });
  }

  private async fetchWithTimeout(
    url: string,
    init: RequestInit,
    timeoutMs = 30_000,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      return await this.fetchImpl(url, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  private ensureConnected(): void {
    if (!this.connected || this.closed) {
      throw new Error('ModularPipelineAdapter is not connected');
    }
  }
}
