import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppManifest, PolicyConfig } from '@voice-infra-mcp/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGatewayServer } from '../src/gateway-server.js';

const tempDirs: string[] = [];

function makeAuditPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'voice-mcp-gw-'));
  tempDirs.push(dir);
  return join(dir, 'audit.jsonl');
}

function makeManifest(policy: PolicyConfig): AppManifest {
  return {
    name: 'test-app',
    version: '0.1.0',
    voice: {
      provider: 'openai-realtime',
      model: 'gpt-4o-realtime-preview',
      voice: 'alloy',
    },
    policy,
    mcpServers: [],
    tools: [
      {
        name: 'get_orders',
        description: 'List orders',
        riskLevel: 'read',
        inputSchema: { type: 'object', properties: {} },
        source: { type: 'builtin' },
      },
      {
        name: 'create_order',
        description: 'Create order',
        riskLevel: 'write',
        inputSchema: { type: 'object', properties: {} },
        source: { type: 'builtin' },
      },
      {
        name: 'delete_order',
        description: 'Delete order',
        riskLevel: 'destructive',
        inputSchema: { type: 'object', properties: {} },
        source: { type: 'builtin' },
      },
    ],
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('createGatewayServer', () => {
  it('exposes /health, /policy, and filters /tools in read-only mode', async () => {
    const policy: PolicyConfig = { mode: 'read-only', toolRules: {} };
    const server = createGatewayServer({
      manifest: makeManifest(policy),
      policy,
      auditLogPath: makeAuditPath(),
    });

    const healthRes = await server.inject({ method: 'GET', url: '/health' });
    expect(healthRes.statusCode).toBe(200);
    expect(healthRes.json()).toMatchObject({ status: 'ok', name: 'test-app' });

    const policyRes = await server.inject({ method: 'GET', url: '/policy' });
    expect(policyRes.statusCode).toBe(200);
    expect(policyRes.json()).toEqual(policy);

    const toolsRes = await server.inject({ method: 'GET', url: '/tools' });
    expect(toolsRes.statusCode).toBe(200);
    const { tools } = toolsRes.json() as { tools: Array<{ name: string }> };
    expect(tools.map((t) => t.name)).toEqual(['get_orders']);

    await server.close();
  });

  it('denies write and destructive tools with 403 in read-only mode', async () => {
    const policy: PolicyConfig = { mode: 'read-only', toolRules: {} };
    const executor = vi.fn(async (name, args) => ({ name, args }));
    const server = createGatewayServer({
      manifest: makeManifest(policy),
      policy,
      auditLogPath: makeAuditPath(),
      toolExecutor: executor,
    });

    const readRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: { name: 'get_orders', arguments: { limit: 10 } },
    });
    expect(readRes.statusCode).toBe(200);
    expect(readRes.json()).toEqual({
      result: { name: 'get_orders', args: { limit: 10 } },
    });

    const writeRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: { name: 'create_order', arguments: { item: 'book' } },
    });
    expect(writeRes.statusCode).toBe(403);
    expect(executor).toHaveBeenCalledTimes(1);

    await server.close();
  });

  it('supports 202 confirmation flow -> 200 execution -> 403 replay in read-write mode', async () => {
    const auditPath = makeAuditPath();
    const policy: PolicyConfig = { mode: 'read-write', toolRules: {} };
    const executor = vi.fn(async (name, args) => ({ executed: name, args }));
    const server = createGatewayServer({
      manifest: makeManifest(policy),
      policy,
      auditLogPath: auditPath,
      toolExecutor: executor,
    });

    // Step 1: destructive tool triggers 202 confirmation_required
    const firstRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: { name: 'delete_order', arguments: { id: 'ord_1' } },
    });
    expect(firstRes.statusCode).toBe(202);
    const firstBody = firstRes.json() as {
      status: string;
      confirmationToken: string;
      tool: string;
      riskLevel: string;
    };
    expect(firstBody.status).toBe('confirmation_required');
    expect(firstBody.tool).toBe('delete_order');
    expect(firstBody.riskLevel).toBe('destructive');
    expect(firstBody.confirmationToken).toBeTypeOf('string');
    expect(executor).not.toHaveBeenCalled();

    // Step 2: confirm with token -> 200
    const confirmRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: {
        name: 'delete_order',
        arguments: { id: 'ord_1' },
        confirmationToken: firstBody.confirmationToken,
      },
    });
    expect(confirmRes.statusCode).toBe(200);
    expect(confirmRes.json()).toEqual({
      result: { executed: 'delete_order', args: { id: 'ord_1' } },
    });
    expect(executor).toHaveBeenCalledTimes(1);

    // Step 3: replaying single-use token -> 403
    const replayRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: {
        name: 'delete_order',
        arguments: { id: 'ord_1' },
        confirmationToken: firstBody.confirmationToken,
      },
    });
    expect(replayRes.statusCode).toBe(403);

    const auditLines = readFileSync(auditPath, 'utf8').trim().split('\n');
    expect(auditLines.length).toBeGreaterThanOrEqual(3);

    await server.close();
  });

  it('enforces custom policy mode rules via HTTP', async () => {
    const policy: PolicyConfig = {
      mode: 'custom',
      toolRules: {
        create_order: 'confirm',
        delete_order: 'deny',
      },
    };
    const server = createGatewayServer({
      manifest: makeManifest(policy),
      policy,
      auditLogPath: makeAuditPath(),
    });

    const toolsRes = await server.inject({ method: 'GET', url: '/tools' });
    const { tools } = toolsRes.json() as { tools: Array<{ name: string }> };
    expect(tools.map((t) => t.name)).toEqual(['get_orders', 'create_order']);

    const writeRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: { name: 'create_order', arguments: {} },
    });
    expect(writeRes.statusCode).toBe(202);

    const deleteRes = await server.inject({
      method: 'POST',
      url: '/tools/call',
      payload: { name: 'delete_order', arguments: {} },
    });
    expect(deleteRes.statusCode).toBe(403);

    await server.close();
  });
});
