import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  CONFIG_FILENAME,
  MANIFEST_REL_PATH,
  POLICY_FILENAME,
  readConfigFile,
  readManifestFile,
  readPolicyFile,
} from '../config.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorResult {
  dir: string;
  ok: boolean;
  checks: DoctorCheck[];
}

export async function runDoctorCommand(dir = '.'): Promise<DoctorResult> {
  const targetDir = resolve(dir);
  const checks: DoctorCheck[] = [];

  const nodeMajor = Number(process.versions.node.split('.')[0] ?? 0);
  checks.push({
    name: 'node-version',
    ok: nodeMajor >= 18,
    detail: `Node ${process.version}`,
  });

  const policyPath = resolve(targetDir, POLICY_FILENAME);
  if (existsSync(policyPath)) {
    try {
      const policy = await readPolicyFile(targetDir);
      checks.push({
        name: 'policy',
        ok: true,
        detail: `${POLICY_FILENAME} (mode=${policy.mode})`,
      });
    } catch (err) {
      checks.push({
        name: 'policy',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    checks.push({
      name: 'policy',
      ok: false,
      detail: `Missing ${POLICY_FILENAME}`,
    });
  }

  const configPath = resolve(targetDir, CONFIG_FILENAME);
  if (existsSync(configPath)) {
    try {
      const config = await readConfigFile(targetDir);
      checks.push({
        name: 'config',
        ok: true,
        detail: `${CONFIG_FILENAME} (provider=${config.provider})`,
      });
    } catch (err) {
      checks.push({
        name: 'config',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    checks.push({
      name: 'config',
      ok: false,
      detail: `Missing ${CONFIG_FILENAME}`,
    });
  }

  const manifestPath = resolve(targetDir, MANIFEST_REL_PATH);
  if (existsSync(manifestPath)) {
    try {
      const manifest = await readManifestFile(targetDir);
      checks.push({
        name: 'manifest',
        ok: true,
        detail: `${manifest.tools.length} tools`,
      });
    } catch (err) {
      checks.push({
        name: 'manifest',
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      });
    }
  } else {
    checks.push({
      name: 'manifest',
      ok: false,
      detail: `Missing ${MANIFEST_REL_PATH}`,
    });
  }

  return {
    dir: targetDir,
    ok: checks.every((c) => c.ok),
    checks,
  };
}
