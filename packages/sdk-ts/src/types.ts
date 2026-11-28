import type { ToolRiskLevel } from '@voice-infra-mcp/core';

export interface VoiceAgentClientOptions {
  /** WebSocket URL of the voice session server (e.g. ws://localhost:4100/v1/voice/session). */
  url: string;
  /** Optional API key sent as Bearer token (Node) or query parameter (browser). */
  apiKey?: string;
}

export interface TranscriptEvent {
  type: 'transcript';
  text: string;
  role?: 'user' | 'assistant' | string;
  isFinal?: boolean;
}

export interface AudioEvent {
  type: 'audio';
  /** Raw decoded audio bytes. */
  audio: Uint8Array;
  /** Base64-encoded audio string when received over JSON. */
  data?: string;
  /** Audio encoding format (e.g. 'pcm16', 'wav', 'mp3'). */
  format?: string;
  /** Audio sample rate in Hz (e.g. 24000). */
  sampleRate?: number;
}

export interface ToolCallEvent {
  type: 'tool_call';
  callId: string;
  tool: string;
  arguments: Record<string, unknown>;
  result?: unknown;
}

export interface ConfirmationRequiredEvent {
  type: 'confirmation_required';
  callId: string;
  confirmationToken: string;
  tool: string;
  riskLevel: ToolRiskLevel;
  arguments: Record<string, unknown>;
}

export interface ErrorEvent {
  type: 'error';
  message: string;
  code?: string;
}

export interface CloseEvent {
  type: 'close';
  code?: number;
  reason?: string;
}

export type VoiceClientEventMap = {
  open: void;
  transcript: TranscriptEvent;
  audio: AudioEvent;
  tool_call: ToolCallEvent;
  confirmation_required: ConfirmationRequiredEvent;
  error: ErrorEvent;
  close: CloseEvent;
};

export type VoiceClientEventName = keyof VoiceClientEventMap;
export type VoiceEventHandler<K extends VoiceClientEventName> = (
  payload: VoiceClientEventMap[K],
) => void;
