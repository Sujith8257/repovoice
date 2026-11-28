import { resolve } from 'node:path';
import type { PolicyConfig } from '@voice-infra-mcp/core';
import { readPolicyFile, writePolicyFile } from '../config.js';

export type EditablePolicyMode = 'read-only' | 'read-write';

export interface PolicyCommandOptions {
  dir?: string;
}

export async function runPolicyCommand(
  mode?: string,
  options: PolicyCommandOptions = {},
): Promise<PolicyConfig> {
  const targetDir = resolve(options.dir ?? '.');
  const current = await readPolicyFile(targetDir);

  if (!mode) {
    return current;
  }

  if (mode !== 'read-only' && mode !== 'read-write') {
    throw new Error(
      `Invalid policy mode "${mode}". Expected "read-only" or "read-write".`,
    );
  }

  const updated: PolicyConfig = {
    ...current,
    mode,
  };
  await writePolicyFile(targetDir, updated);
  return updated;
}
