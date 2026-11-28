import { describe, expect, it } from 'vitest';
import {
  AppManifestSchema,
  GatewayConfigSchema,
  PolicyConfigSchema,
  PolicyModeSchema,
  ToolDefinitionSchema,
  ToolPolicyRuleSchema,
  ToolRiskLevelSchema,
  VoiceProviderConfigSchema,
} from './types.js';

describe('core schemas', () => {
  it('validates ToolRiskLevel values', () => {
    expect(ToolRiskLevelSchema.parse('read')).toBe('read');
    expect(ToolRiskLevelSchema.parse('write')).toBe('write');
    expect(ToolRiskLevelSchema.parse('destructive')).toBe('destructive');
    expect(() => ToolRiskLevelSchema.parse('admin')).toThrow();
  });

  it('validates ToolDefinition', () => {
    const tool = ToolDefinitionSchema.parse({
      name: 'list_issues',
      description: 'List repository issues',
      riskLevel: 'read',
      inputSchema: { type: 'object', properties: { repo: { type: 'string' } } },
      source: { type: 'mcp', server: 'github' },
    });

    expect(tool.name).toBe('list_issues');
    expect(tool.riskLevel).toBe('read');
    expect(tool.source.type).toBe('mcp');
  });

  it('validates PolicyMode, ToolPolicyRule, and PolicyConfig defaults', () => {
    expect(PolicyModeSchema.parse('read-only')).toBe('read-only');
    expect(ToolPolicyRuleSchema.parse('confirm')).toBe('confirm');

    const policy = PolicyConfigSchema.parse({
      mode: 'custom',
      defaultRule: 'deny',
      toolRules: {
        list_issues: 'allow',
        delete_repo: 'confirm',
      },
      requireConfirmationFor: ['destructive'],
    });

    expect(policy.mode).toBe('custom');
    expect(policy.toolRules.delete_repo).toBe('confirm');
  });

  it('validates all VoiceProviderConfig discriminated union variants', () => {
    const openai = VoiceProviderConfigSchema.parse({
      provider: 'openai-realtime',
    });
    expect(openai.provider).toBe('openai-realtime');
    if (openai.provider === 'openai-realtime') {
      expect(openai.model).toBe('gpt-4o-realtime-preview');
      expect(openai.voice).toBe('alloy');
    }

    const gemini = VoiceProviderConfigSchema.parse({
      provider: 'gemini-live',
    });
    expect(gemini.provider).toBe('gemini-live');
    if (gemini.provider === 'gemini-live') {
      expect(gemini.model).toBe('gemini-2.5-flash');
    }

    const modular = VoiceProviderConfigSchema.parse({
      provider: 'modular',
      stt: { provider: 'deepgram', model: 'nova-2' },
      llm: { provider: 'openai', model: 'gpt-4o-mini', temperature: 0.3 },
      tts: { provider: 'elevenlabs', voice: 'rachel' },
    });
    expect(modular.provider).toBe('modular');
    if (modular.provider === 'modular') {
      expect(modular.stt.provider).toBe('deepgram');
      expect(modular.llm.model).toBe('gpt-4o-mini');
      expect(modular.tts.provider).toBe('elevenlabs');
    }

    expect(() =>
      VoiceProviderConfigSchema.parse({ provider: 'unknown-provider' }),
    ).toThrow();
  });

  it('validates AppManifest and GatewayConfig with defaults', () => {
    const manifest = AppManifestSchema.parse({
      name: 'support-voice-agent',
      voice: { provider: 'gemini-live' },
      policy: { mode: 'read-only' },
    });

    expect(manifest.version).toBe('0.1.0');
    expect(manifest.mcpServers).toEqual([]);
    expect(manifest.tools).toEqual([]);

    const gateway = GatewayConfigSchema.parse({ manifest });
    expect(gateway.host).toBe('127.0.0.1');
    expect(gateway.port).toBe(8080);
    expect(gateway.corsOrigins).toEqual(['*']);
  });
});
