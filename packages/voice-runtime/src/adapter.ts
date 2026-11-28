import { EventEmitter } from 'node:events';
import type { ToolDefinition } from '@voice-infra-mcp/core';

export interface VoiceAudioEvent {
  audio: Buffer;
  format?: string;
  sampleRate?: number;
}

export interface VoiceTranscriptEvent {
  role: 'user' | 'assistant';
  text: string;
  isFinal?: boolean;
}

export interface VoiceToolCallEvent {
  callId: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface VoiceAdapterEvents {
  audio: [payload: VoiceAudioEvent];
  transcript: [payload: VoiceTranscriptEvent];
  tool_call: [payload: VoiceToolCallEvent];
  error: [error: Error];
  close: [];
}

/**
 * Common interface for real-time and modular voice runtime adapters.
 */
export interface VoiceAdapter {
  connect(tools: ToolDefinition[]): Promise<void>;
  sendAudio(chunk: Buffer): Promise<void>;
  sendText(text: string): Promise<void>;
  submitToolResult(callId: string, result: unknown): Promise<void>;
  interrupt?(): Promise<void>;
  commitAudio?(): Promise<void>;
  close(): Promise<void>;

  on<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this;
  once<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this;
  off<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this;
  emit<K extends keyof VoiceAdapterEvents>(
    event: K,
    ...args: VoiceAdapterEvents[K]
  ): boolean;
}

/**
 * Typed EventEmitter base class for VoiceAdapter implementations.
 */
export abstract class BaseVoiceAdapter extends EventEmitter implements VoiceAdapter {
  abstract connect(tools: ToolDefinition[]): Promise<void>;
  abstract sendAudio(chunk: Buffer): Promise<void>;
  abstract sendText(text: string): Promise<void>;
  abstract submitToolResult(callId: string, result: unknown): Promise<void>;
  abstract close(): Promise<void>;

  override on<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this {
    return super.on(event, listener as (...args: unknown[]) => void);
  }

  override once<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this {
    return super.once(event, listener as (...args: unknown[]) => void);
  }

  override off<K extends keyof VoiceAdapterEvents>(
    event: K,
    listener: (...args: VoiceAdapterEvents[K]) => void,
  ): this {
    return super.off(event, listener as (...args: unknown[]) => void);
  }

  override emit<K extends keyof VoiceAdapterEvents>(
    event: K,
    ...args: VoiceAdapterEvents[K]
  ): boolean {
    return super.emit(event, ...args);
  }
}
