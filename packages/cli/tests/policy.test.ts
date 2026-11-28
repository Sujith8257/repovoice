import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { runPolicyCommand } from '../src/commands/policy.js';

describe('voice-mcp policy', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(
      tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
    );
    tempDirs.length = 0;
  });

  it('reads current policy mode when called without mode argument', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-policy-read-'));
    tempDirs.push(dir);

    await writeFile(
      join(dir, 'voice-mcp.policy.yaml'),
      stringifyYaml({ mode: 'read-only', toolRules: { delete_user: 'deny' } }),
      'utf8',
    );

    const policy = await runPolicyCommand(undefined, { dir });
    expect(policy.mode).toBe('read-only');
    expect(policy.toolRules).toEqual({ delete_user: 'deny' });
  });

  it('updates policy mode between read-only and read-write while preserving toolRules', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-policy-write-'));
    tempDirs.push(dir);

    await writeFile(
      join(dir, 'voice-mcp.policy.yaml'),
      stringifyYaml({ mode: 'read-only', toolRules: { drop_db: 'deny' } }),
      'utf8',
    );

    const updated = await runPolicyCommand('read-write', { dir });
    expect(updated.mode).toBe('read-write');

    const raw = await readFile(join(dir, 'voice-mcp.policy.yaml'), 'utf8');
    expect(parseYaml(raw)).toEqual({
      mode: 'read-write',
      toolRules: { drop_db: 'deny' },
    });
  });

  it('rejects unsupported policy mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-policy-invalid-'));
    tempDirs.push(dir);

    await writeFile(
      join(dir, 'voice-mcp.policy.yaml'),
      stringifyYaml({ mode: 'read-only', toolRules: {} }),
      'utf8',
    );

    await expect(runPolicyCommand('unsafe', { dir })).rejects.toThrow(
      /Invalid policy mode/i,
    );
  });
});
