import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppManifest } from '@voice-infra-mcp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';

vi.mock('@voice-infra-mcp/mcp-generator', () => ({
  scanRepository: vi.fn(async (repoPath: string): Promise<AppManifest> => ({
    name: 'fixture-app',
    version: '0.1.0',
    voice: {
      provider: 'modular',
      stt: { provider: 'openai', model: 'whisper-1' },
      llm: { provider: 'openai', model: 'gpt-4o-mini' },
      tts: { provider: 'openai', model: 'tts-1', voice: 'alloy' },
    },
    policy: {
      mode: 'read-only',
      toolRules: {},
    },
    mcpServers: [],
    tools: [
      {
        name: 'get_users',
        description: `GET /users from ${repoPath}`,
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        source: { type: 'openapi', endpoint: '/users' },
      },
    ],
  })),
  generateMcpServer: vi.fn(
    async (_manifest: AppManifest, outputDir: string) => ({
      files: [join(outputDir, '.voice-mcp', 'server.ts')],
      mode: 'generated' as const,
    }),
  ),
}));

import { runInitCommand } from '../src/commands/init.js';

describe('voice-mcp init', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
    tempDirs.length = 0;
  });

  it('writes default read-only policy, modular config, and manifest', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-init-'));
    tempDirs.push(dir);

    const result = await runInitCommand(dir);
    expect(result.mode).toBe('generated');
    expect(result.manifest.tools).toHaveLength(1);

    const policyRaw = await readFile(join(dir, 'voice-mcp.policy.yaml'), 'utf8');
    expect(parseYaml(policyRaw)).toEqual({
      mode: 'read-only',
      toolRules: {},
    });

    const configRaw = await readFile(join(dir, 'voice-mcp.config.yaml'), 'utf8');
    expect(parseYaml(configRaw)).toMatchObject({
      provider: 'modular',
      stt: { provider: 'openai' },
      llm: { provider: 'openai' },
      tts: { provider: 'openai' },
    });

    const manifestRaw = await readFile(
      join(dir, '.voice-mcp', 'manifest.json'),
      'utf8',
    );
    expect(JSON.parse(manifestRaw).name).toBe('fixture-app');
  });

  it('supports openai-realtime config template', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-init-rt-'));
    tempDirs.push(dir);

    await runInitCommand(dir, { template: 'openai-realtime' });

    const configRaw = await readFile(join(dir, 'voice-mcp.config.yaml'), 'utf8');
    expect(parseYaml(configRaw)).toEqual({
      provider: 'openai-realtime',
      model: 'gpt-4o-realtime-preview',
      voice: 'alloy',
    });
  });
});
