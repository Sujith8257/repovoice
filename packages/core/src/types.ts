import { z } from 'zod';

/**
 * Risk classification for a tool exposed to a voice agent.
 */
export const ToolRiskLevelSchema = z.enum(['read', 'write', 'destructive']);
export type ToolRiskLevel = z.infer<typeof ToolRiskLevelSchema>;

/**
 * Origin of a tool definition (MCP server, OpenAPI spec, built-in, or custom).
 */
export const ToolSourceSchema = z.object({
  type: z.enum(['mcp', 'openapi', 'builtin', 'custom']),
  server: z.string().optional(),
  endpoint: z.string().optional(),
});
export type ToolSource = z.infer<typeof ToolSourceSchema>;

/**
 * Normalized tool definition shared across gateway, policy engine, and voice providers.
 */
export const ToolDefinitionSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  riskLevel: ToolRiskLevelSchema,
  inputSchema: z.record(z.string(), z.unknown()),
  source: ToolSourceSchema,
});
export type ToolDefinition = z.infer<typeof ToolDefinitionSchema>;

/**
 * High-level policy mode controlling default tool execution permissions.
 */
export const PolicyModeSchema = z.enum(['read-only', 'read-write', 'custom']);
export type PolicyMode = z.infer<typeof PolicyModeSchema>;

/**
 * Per-tool or default enforcement rule.
 */
export const ToolPolicyRuleSchema = z.enum(['allow', 'deny', 'confirm']);
export type ToolPolicyRule = z.infer<typeof ToolPolicyRuleSchema>;

/**
 * Policy configuration governing tool invocation and confirmation requirements.
 */
export const PolicyConfigSchema = z.object({
  mode: PolicyModeSchema,
  defaultRule: ToolPolicyRuleSchema.optional(),
  toolRules: z.record(z.string(), ToolPolicyRuleSchema).default({}),
  requireConfirmationFor: z.array(ToolRiskLevelSchema).optional(),
});
export type PolicyConfig = z.infer<typeof PolicyConfigSchema>;

/**
 * OpenAI Realtime voice provider configuration.
 */
export const OpenAIRealtimeConfigSchema = z.object({
  provider: z.literal('openai-realtime'),
  apiKey: z.string().optional(),
  model: z.string().default('gpt-4o-realtime-preview'),
  voice: z.string().default('alloy'),
  instructions: z.string().optional(),
});
export type OpenAIRealtimeConfig = z.infer<typeof OpenAIRealtimeConfigSchema>;

/**
 * Gemini Live voice provider configuration.
 */
export const GeminiLiveConfigSchema = z.object({
  provider: z.literal('gemini-live'),
  apiKey: z.string().optional(),
  model: z.string().default('gemini-2.5-flash'),
  voice: z.string().optional(),
  instructions: z.string().optional(),
});
export type GeminiLiveConfig = z.infer<typeof GeminiLiveConfigSchema>;

/**
 * ElevenLabs Conversational AI voice provider configuration.
 */
export const ElevenLabsConfigSchema = z.object({
  provider: z.literal('elevenlabs'),
  apiKey: z.string().optional(),
  agentId: z.string().min(1).optional(),
  voice: z.string().optional(),
  instructions: z.string().optional(),
});
export type ElevenLabsConfig = z.infer<typeof ElevenLabsConfigSchema>;

/**
 * Speech-to-text sub-configuration for modular voice pipelines.
 */
export const SttConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().optional(),
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  language: z.string().optional(),
});
export type SttConfig = z.infer<typeof SttConfigSchema>;

/**
 * LLM sub-configuration for modular voice pipelines.
 */
export const LlmConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
  temperature: z.number().min(0).max(2).optional(),
});
export type LlmConfig = z.infer<typeof LlmConfigSchema>;

/**
 * Text-to-speech sub-configuration for modular voice pipelines.
 */
export const TtsConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().optional(),
  voice: z.string().optional(),
  apiKey: z.string().optional(),
  baseUrl: z.string().url().optional(),
});
export type TtsConfig = z.infer<typeof TtsConfigSchema>;

/**
 * Modular voice pipeline configuration (separate STT, LLM, and TTS providers).
 */
export const ModularVoiceConfigSchema = z.object({
  provider: z.literal('modular'),
  stt: SttConfigSchema,
  llm: LlmConfigSchema,
  tts: TtsConfigSchema,
});
export type ModularVoiceConfig = z.infer<typeof ModularVoiceConfigSchema>;

/**
 * Discriminated union of supported voice provider configurations.
 */
export const VoiceProviderConfigSchema = z.discriminatedUnion('provider', [
  OpenAIRealtimeConfigSchema,
  GeminiLiveConfigSchema,
  ElevenLabsConfigSchema,
  ModularVoiceConfigSchema,
]);
export type VoiceProviderConfig = z.infer<typeof VoiceProviderConfigSchema>;

/**
 * Reference to an external MCP server attached to the voice application.
 */
export const McpServerRefSchema = z.object({
  name: z.string().min(1),
  transport: z.enum(['stdio', 'sse', 'streamable-http']),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  url: z.string().url().optional(),
  env: z.record(z.string(), z.string()).optional(),
});
export type McpServerRef = z.infer<typeof McpServerRefSchema>;

/**
 * Application manifest describing voice provider, policy, MCP servers, and static tools.
 */
export const AppManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().default('0.1.0'),
  description: z.string().optional(),
  voice: VoiceProviderConfigSchema,
  policy: PolicyConfigSchema,
  mcpServers: z.array(McpServerRefSchema).default([]),
  tools: z.array(ToolDefinitionSchema).default([]),
});
export type AppManifest = z.infer<typeof AppManifestSchema>;

/**
 * Runtime configuration for the voice gateway server.
 */
export const GatewayConfigSchema = z.object({
  host: z.string().default('127.0.0.1'),
  port: z.number().int().min(1).max(65535).default(8080),
  apiKey: z.string().optional(),
  corsOrigins: z.array(z.string()).default(['*']),
  manifest: AppManifestSchema,
});
export type GatewayConfig = z.infer<typeof GatewayConfigSchema>;
