import { resolve } from 'node:path';
import { createGatewayServer } from '@voice-infra-mcp/gateway';
import { scanRepository } from '@voice-infra-mcp/mcp-generator';
import { createVoiceSessionServer } from '@voice-infra-mcp/voice-runtime';
import { readConfigFile, readManifestFile, readPolicyFile } from '../config.js';
import { createHttpToolExecutor } from '../executor.js';

export interface DevCommandOptions {
  dir?: string;
  gatewayPort?: number;
  voicePort?: number;
  host?: string;
  apiKey?: string;
  targetUrl?: string;
  targetHeaders?: Record<string, string>;
}

export interface DevServerHandles {
  gatewayUrl: string;
  voiceWsUrl: string;
  close: () => Promise<void>;
}

async function startServerIfNeeded(
  server: unknown,
  port: number,
  host: string,
): Promise<void> {
  if (!server || typeof server !== 'object') return;
  const candidate = server as {
    listen?: (...args: unknown[]) => unknown;
    listening?: boolean;
  };
  if (candidate.listening) return;
  if (typeof candidate.listen === 'function') {
    await candidate.listen({ port, host });
  }
}

async function closeServer(server: unknown): Promise<void> {
  if (!server || typeof server !== 'object') return;
  const candidate = server as { close?: () => unknown };
  if (typeof candidate.close === 'function') {
    await candidate.close();
  }
}

export async function runDevCommand(
  options: DevCommandOptions = {},
): Promise<DevServerHandles> {
  const targetDir = resolve(options.dir ?? '.');
  const host = options.host ?? '127.0.0.1';
  const gatewayPort = options.gatewayPort ?? 4101;
  const voicePort = options.voicePort ?? 4100;

  const policy = await readPolicyFile(targetDir);
  const provider = await readConfigFile(targetDir);

  let manifest;
  try {
    manifest = await readManifestFile(targetDir);
  } catch {
    manifest = await scanRepository(targetDir);
  }

  const targetUrl =
    options.targetUrl ??
    process.env.TARGET_APP_URL ??
    'http://127.0.0.1:3000';
  const toolExecutor = createHttpToolExecutor(manifest, {
    targetUrl,
    headers: options.targetHeaders,
  });

  const gatewayServer = await createGatewayServer({
    manifest,
    policy,
    toolExecutor,
    auditLogPath: resolve(targetDir, '.voice-mcp', 'audit.jsonl'),
  });
  await startServerIfNeeded(gatewayServer, gatewayPort, host);

  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host;
  const gatewayUrl = `http://${connectHost}:${gatewayPort}`;
  const voiceServer = await createVoiceSessionServer({
    provider,
    gatewayUrl,
    port: voicePort,
    host,
    apiKey: options.apiKey ?? process.env.VOICE_MCP_API_KEY,
  });

  const voiceWsUrl = `ws://${host}:${voicePort}/v1/voice/session`;
  const ruleCount = Object.keys(policy.toolRules ?? {}).length;

  console.log(`Voice MCP Dev Server running`);
  console.log(`  Voice WS URL : ${voiceWsUrl}`);
  console.log(`  Gateway URL  : ${gatewayUrl}`);
  console.log(`  Target URL   : ${targetUrl}`);
  console.log(
    `  Policy       : mode=${policy.mode}, toolRules=${ruleCount}, tools=${manifest.tools.length}`,
  );

  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await closeServer(voiceServer);
    await closeServer(gatewayServer);
  };

  const onSignal = () => {
    void close().finally(() => process.exit(0));
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  return {
    gatewayUrl,
    voiceWsUrl,
    close,
  };
}
