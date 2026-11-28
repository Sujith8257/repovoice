import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppManifest } from '@voice-infra-mcp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { writeManifestFile, writePolicyFile } from '../src/config.js';
import { runServeCommand } from '../src/commands/serve.js';
import { createHttpToolExecutor } from '../src/executor.js';

const tempDirs: string[] = [];

function makeManifest(): AppManifest {
  return {
    name: 'todo-example',
    version: '1.0.0',
    voice: {
      provider: 'modular',
      stt: { provider: 'openai', model: 'whisper-1' },
      llm: { provider: 'openai', model: 'gpt-4o-mini' },
      tts: { provider: 'openai', model: 'tts-1', voice: 'alloy' },
    },
    policy: { mode: 'read-only', toolRules: {} },
    mcpServers: [],
    tools: [
      {
        name: 'list_todos',
        description: 'List todos',
        riskLevel: 'read',
        inputSchema: {
          type: 'object',
          properties: { completed: { type: 'boolean' } },
        },
        source: { type: 'openapi', endpoint: 'GET /todos' },
      },
      {
        name: 'create_todo',
        description: 'Create todo',
        riskLevel: 'write',
        inputSchema: {
          type: 'object',
          properties: { title: { type: 'string' } },
          required: ['title'],
        },
        source: { type: 'openapi', endpoint: 'POST /todos' },
      },
      {
        name: 'delete_todo',
        description: 'Delete todo',
        riskLevel: 'destructive',
        inputSchema: {
          type: 'object',
          properties: { id: { type: 'string' } },
          required: ['id'],
        },
        source: { type: 'openapi', endpoint: 'DELETE /todos/{id}' },
      },
    ],
  };
}

afterEach(async () => {
  delete process.env.TARGET_APP_TOKEN;
  await Promise.all(
    tempDirs.map((dir) => rm(dir, { recursive: true, force: true })),
  );
  tempDirs.length = 0;
});

describe('createHttpToolExecutor', () => {
  it('proxies GET query params, POST JSON body, DELETE path params, and auth headers', async () => {
    process.env.TARGET_APP_TOKEN = 'secret-token';
    const fetchMock = vi.fn<typeof fetch>(async () => {
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });

    const execute = createHttpToolExecutor(makeManifest(), {
      targetUrl: 'http://127.0.0.1:3000',
      fetchImpl: fetchMock,
    });

    const getRes = await execute('list_todos', { completed: false });
    expect(getRes).toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://127.0.0.1:3000/todos?completed=false',
      expect.objectContaining({
        method: 'GET',
        headers: { Authorization: 'Bearer secret-token' },
      }),
    );

    await execute('create_todo', { title: 'Buy milk' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://127.0.0.1:3000/todos',
      expect.objectContaining({
        method: 'POST',
        headers: {
          Authorization: 'Bearer secret-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ title: 'Buy milk' }),
      }),
    );

    await execute('delete_todo', { id: '42' });
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      'http://127.0.0.1:3000/todos/42',
      expect.objectContaining({ method: 'DELETE' }),
    );
  });
});

describe('voice-mcp serve', () => {
  it('registers only policy-permitted tools without connecting transport in test mode', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'voice-mcp-serve-'));
    tempDirs.push(dir);

    await writePolicyFile(dir, { mode: 'read-only', toolRules: {} });
    await writeManifestFile(dir, makeManifest());

    const result = await runServeCommand({
      dir,
      targetUrl: 'http://127.0.0.1:3000',
      connectTransport: false,
    });

    expect(result.toolCount).toBe(1);
    expect(result.targetUrl).toBe('http://127.0.0.1:3000');
  });
});
