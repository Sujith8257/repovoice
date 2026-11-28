import { resolve } from 'node:path';
import type { AppManifest } from '@voice-infra-mcp/core';
import {
  generateMcpServer,
  scanRepository,
} from '@voice-infra-mcp/mcp-generator';
import {
  createConfigTemplate,
  createDefaultPolicy,
  writeConfigFile,
  writeManifestFile,
  writePolicyFile,
  type ConfigTemplate,
} from '../config.js';

export interface InitCommandOptions {
  template?: ConfigTemplate;
}

export interface InitCommandResult {
  dir: string;
  manifest: AppManifest;
  mode: 'generated' | 'upgraded';
  generatedFiles: string[];
  policyPath: string;
  configPath: string;
  manifestPath: string;
}

export async function runInitCommand(
  dir = '.',
  options: InitCommandOptions = {},
): Promise<InitCommandResult> {
  const targetDir = resolve(dir);
  const template: ConfigTemplate = options.template ?? 'modular';

  const manifest = await scanRepository(targetDir);
  const genResult = await generateMcpServer(manifest, targetDir);

  const policyPath = await writePolicyFile(targetDir, createDefaultPolicy());
  const configPath = await writeConfigFile(
    targetDir,
    createConfigTemplate(template),
  );
  const manifestPath = await writeManifestFile(targetDir, manifest);

  return {
    dir: targetDir,
    manifest,
    mode: genResult.mode,
    generatedFiles: genResult.files,
    policyPath,
    configPath,
    manifestPath,
  };
}
