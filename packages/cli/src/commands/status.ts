import { resolve } from 'node:path';
import { readConfigFile, readManifestFile, readPolicyFile } from '../config.js';

export interface StatusResult {
  dir: string;
  provider?: string;
  policyMode?: string;
  toolCount?: number;
  gatewayHealth?: { ok: boolean; status?: number };
  voiceHealth?: { ok: boolean; status?: number };
}

async function probeHealth(url: string): Promise<{ ok: boolean; status?: number }> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, '')}/health`);
    return { ok: res.ok, status: res.status };
  } catch {
    return { ok: false };
  }
}

export async function runStatusCommand(options: {
  dir?: string;
  gatewayUrl?: string;
  voiceUrl?: string;
} = {}): Promise<StatusResult> {
  const targetDir = resolve(options.dir ?? '.');
  const result: StatusResult = { dir: targetDir };

  try {
    const config = await readConfigFile(targetDir);
    result.provider = config.provider;
  } catch {
    // optional
  }

  try {
    const policy = await readPolicyFile(targetDir);
    result.policyMode = policy.mode;
  } catch {
    // optional
  }

  try {
    const manifest = await readManifestFile(targetDir);
    result.toolCount = manifest.tools.length;
  } catch {
    // optional
  }

  if (options.gatewayUrl) {
    result.gatewayHealth = await probeHealth(options.gatewayUrl);
  }
  if (options.voiceUrl) {
    result.voiceHealth = await probeHealth(options.voiceUrl);
  }

  return result;
}
