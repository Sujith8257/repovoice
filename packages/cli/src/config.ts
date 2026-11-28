import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  AppManifestSchema,
  PolicyConfigSchema,
  VoiceProviderConfigSchema,
  type AppManifest,
  type PolicyConfig,
  type VoiceProviderConfig,
} from '@voice-infra-mcp/core';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';

export const POLICY_FILENAME = 'voice-mcp.policy.yaml';
export const CONFIG_FILENAME = 'voice-mcp.config.yaml';
export const MANIFEST_REL_PATH = join('.voice-mcp', 'manifest.json');

export type ConfigTemplate =
  | 'modular'
  | 'openai-realtime'
  | 'groq-elevenlabs'
  | 'elevenlabs';

export function createDefaultPolicy(): PolicyConfig {
  return {
    mode: 'read-only',
    toolRules: {},
  };
}

export function createConfigTemplate(
  template: ConfigTemplate = 'modular',
): VoiceProviderConfig {
  if (template === 'openai-realtime') {
    return {
      provider: 'openai-realtime',
      model: 'gpt-4o-realtime-preview',
      voice: 'alloy',
    };
  }

  if (template === 'elevenlabs') {
    return {
      provider: 'elevenlabs',
    };
  }

  if (template === 'groq-elevenlabs') {
    return {
      provider: 'modular',
      stt: {
        provider: 'groq',
        model: 'whisper-large-v3-turbo',
      },
      llm: {
        provider: 'groq',
        model: 'llama-3.3-70b-versatile',
      },
      tts: {
        provider: 'elevenlabs',
        model: 'eleven_multilingual_v2',
        voice: 'JBFqnCBsd6RMkjVDRZzb',
      },
    };
  }

  return {
    provider: 'modular',
    stt: {
      provider: 'openai',
      model: 'whisper-1',
    },
    llm: {
      provider: 'openai',
      model: 'gpt-4o-mini',
    },
    tts: {
      provider: 'openai',
      model: 'tts-1',
      voice: 'alloy',
    },
  };
}

export async function readPolicyFile(dir: string): Promise<PolicyConfig> {
  const filePath = join(dir, POLICY_FILENAME);
  const raw = await readFile(filePath, 'utf8');
  const parsed = parseYaml(raw);
  return PolicyConfigSchema.parse(parsed);
}

export async function writePolicyFile(
  dir: string,
  policy: PolicyConfig,
): Promise<string> {
  const validated = PolicyConfigSchema.parse(policy);
  const filePath = join(dir, POLICY_FILENAME);
  await writeFile(filePath, stringifyYaml(validated), 'utf8');
  return filePath;
}

export async function readConfigFile(dir: string): Promise<VoiceProviderConfig> {
  const filePath = join(dir, CONFIG_FILENAME);
  const raw = await readFile(filePath, 'utf8');
  const parsed = parseYaml(raw);
  return VoiceProviderConfigSchema.parse(parsed);
}

export async function writeConfigFile(
  dir: string,
  config: VoiceProviderConfig,
): Promise<string> {
  const validated = VoiceProviderConfigSchema.parse(config);
  const filePath = join(dir, CONFIG_FILENAME);
  await writeFile(filePath, stringifyYaml(validated), 'utf8');
  return filePath;
}

export async function readManifestFile(dir: string): Promise<AppManifest> {
  const filePath = join(dir, MANIFEST_REL_PATH);
  const raw = await readFile(filePath, 'utf8');
  return AppManifestSchema.parse(JSON.parse(raw));
}

export async function writeManifestFile(
  dir: string,
  manifest: AppManifest,
): Promise<string> {
  const filePath = join(dir, MANIFEST_REL_PATH);
  await mkdir(dirname(filePath), { recursive: true });
  await writeFile(filePath, JSON.stringify(manifest, null, 2), 'utf8');
  return filePath;
}
