import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppManifest, PolicyConfig } from '@voice-infra-mcp/core';
import { PolicyEngine, createGatewayServer } from '../src/index.js';

const testManifest: AppManifest = {
  name: 'security-test-app',
  version: '1.0.0',
  tools: [
    {
      name: 'get_user',
      description: 'Read user',
      riskLevel: 'read',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          limit: { type: 'integer' },
        },
      },
      source: { type: 'openapi', endpoint: 'GET /users/{id}' },
    },
    {
      name: 'delete_user',
      description: 'Delete user',
      riskLevel: 'destructive',
      inputSchema: {
        type: 'object',
        required: ['id'],
        properties: {
          id: { type: 'string' },
          force: { type: 'boolean' },
          password: { type: 'string' },
        },
      },
      source: { type: 'openapi', endpoint: 'DELETE /users/{id}' },
    },
    {
      name: 'blocked_tool',
      description: 'Always denied',
      riskLevel: 'write',
      inputSchema: { type: 'object', properties: {} },
      source: { type: 'openapi', endpoint: 'POST /blocked' },
    },
  ],
};

function makeTempAuditPath(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gateway-sec-'));
  return { dir, path: join(dir, 'audit.jsonl') };
}

describe('PolicyEngine security hardening', () => {
  it('ignores prototype keys in toolRules', () => {
    const { dir, path } = makeTempAuditPath();
    try {
      const engine = new PolicyEngine({ mode: 'read-write' }, path);
      const res = engine.resolveDecision('constructor', 'read');
      expect(res.decision).toBe('allow');
      const toStr = engine.resolveDecision('toString', 'destructive');
      expect(toStr.decision).toBe('confirm');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates PolicyConfig and rejects invalid ttlMs', () => {
    const { dir, path } = makeTempAuditPath();
    try {
      expect(
        () =>
          new PolicyEngine(
            { mode: 'invalid-mode' as unknown as PolicyConfig['mode'] },
            path,
          ),
      ).toThrow();
      expect(() => new PolicyEngine({ mode: 'read-only' }, path, 0)).toThrow(
        RangeError,
      );
      expect(
        () => new PolicyEngine({ mode: 'read-only' }, path, Number.NaN),
      ).toThrow(RangeError);

      const engine = new PolicyEngine({ mode: 'read-write' }, path);
      expect(() => engine.createConfirmation('delete_user', {}, -5)).toThrow(
        RangeError,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('clones args and sweeps expired confirmation tokens', async () => {
    const { dir, path } = makeTempAuditPath();
    try {
      const engine = new PolicyEngine({ mode: 'read-write' }, path, 20);
      const args = { id: '1', nested: { ok: true } };
      const t1 = engine.createConfirmation('delete_user', args);
      args.id = 'mutated';
      await new Promise((r) => setTimeout(r, 35));
      expect(engine.consumeConfirmation(t1)).toBeNull();

      const t2 = engine.createConfirmation('delete_user', { id: '2' }, 5000);
      const rec = engine.consumeConfirmation(t2);
      expect(rec?.args).toEqual({ id: '2' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts secrets in audit log', () => {
    const { dir, path } = makeTempAuditPath();
    try {
      const engine = new PolicyEngine({ mode: 'read-write' }, path);
      engine.evaluate('delete_user', 'destructive', {
        id: '1',
        password: 'super-secret-password',
        token: 'tok-123',
      });
      const entries = engine.readAuditLog();
      expect(entries).toHaveLength(1);
      expect(entries[0]?.args).toEqual({
        id: '1',
        password: '[REDACTED]',
        token: '[REDACTED]',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('redacts secrets in compound and camelCase keys', () => {
    const { dir, path } = makeTempAuditPath();
    try {
      const engine = new PolicyEngine({ mode: 'read-write' }, path);
      engine.evaluate('delete_user', 'destructive', {
        id: '1',
        access_token: 'oauth-secret',
        'api-key': 'key-secret',
        authToken: 'bearer-secret',
        nested: { client_secret: 'client-secret' },
      });
      expect(engine.readAuditLog()[0]?.args).toEqual({
        id: '1',
        access_token: '[REDACTED]',
        'api-key': '[REDACTED]',
        authToken: '[REDACTED]',
        nested: { client_secret: '[REDACTED]' },
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('GatewayServer security hardening', () => {
  it('rejects confirmation token argument substitution and empty/non-string tokens', async () => {
    const { dir, path } = makeTempAuditPath();
    const app = createGatewayServer({
      manifest: testManifest,
      policy: { mode: 'read-write' },
      auditLogPath: path,
    });
    try {
      const emptyRes = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: {
          name: 'delete_user',
          arguments: { id: '1' },
          confirmationToken: '',
        },
      });
      expect(emptyRes.statusCode).toBe(400);

      const nonStrRes = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: {
          name: 'delete_user',
          arguments: { id: '1' },
          confirmationToken: 12345,
        },
      });
      expect(nonStrRes.statusCode).toBe(400);

      const initRes = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: { name: 'delete_user', arguments: { id: '1' } },
      });
      expect(initRes.statusCode).toBe(202);
      const { confirmationToken } = initRes.json() as {
        confirmationToken: string;
      };

      const mismatchRes = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: {
          name: 'delete_user',
          arguments: { id: '999', force: true },
          confirmationToken,
        },
      });
      expect(mismatchRes.statusCode).toBe(403);
      expect(mismatchRes.json()).toMatchObject({
        status: 'denied',
        reason: 'Confirmation token arguments mismatch',
      });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces policy deny even when a confirmationToken is provided', async () => {
    const { dir, path } = makeTempAuditPath();
    const app = createGatewayServer({
      manifest: testManifest,
      policy: { mode: 'read-write', toolRules: { blocked_tool: 'deny' } },
      auditLogPath: path,
    });
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: {
          name: 'blocked_tool',
          arguments: {},
          confirmationToken: 'some-token',
        },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json()).toMatchObject({ status: 'denied' });
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('enforces apiKey Bearer auth and corsOrigins', async () => {
    const { dir, path } = makeTempAuditPath();
    const app = createGatewayServer({
      manifest: testManifest,
      policy: { mode: 'read-only' },
      auditLogPath: path,
      apiKey: 'secret-key-123',
      corsOrigins: ['https://app.example.com'],
    });
    try {
      const healthRes = await app.inject({ method: 'GET', url: '/health' });
      expect(healthRes.statusCode).toBe(200);

      const unauthRes = await app.inject({ method: 'GET', url: '/tools' });
      expect(unauthRes.statusCode).toBe(401);

      const badOriginRes = await app.inject({
        method: 'GET',
        url: '/tools',
        headers: {
          origin: 'https://evil.example.com',
          authorization: 'Bearer secret-key-123',
        },
      });
      expect(badOriginRes.statusCode).toBe(403);

      const okRes = await app.inject({
        method: 'GET',
        url: '/tools',
        headers: {
          origin: 'https://app.example.com',
          authorization: 'Bearer secret-key-123',
        },
      });
      expect(okRes.statusCode).toBe(200);
      expect(okRes.headers['access-control-allow-origin']).toBe(
        'https://app.example.com',
      );
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('validates arguments against inputSchema, handles executeTool errors, and exposes GET /audit', async () => {
    const { dir, path } = makeTempAuditPath();
    const app = createGatewayServer({
      manifest: testManifest,
      policy: { mode: 'read-only' },
      auditLogPath: path,
      toolExecutor: async () => {
        throw new Error('upstream timeout');
      },
    });
    try {
      const missingReq = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: { name: 'get_user', arguments: {} },
      });
      expect(missingReq.statusCode).toBe(400);

      const badType = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: { name: 'get_user', arguments: { id: '1', limit: 'ten' } },
      });
      expect(badType.statusCode).toBe(400);

      const execErr = await app.inject({
        method: 'POST',
        url: '/tools/call',
        payload: { name: 'get_user', arguments: { id: '1' } },
      });
      expect(execErr.statusCode).toBe(500);
      expect(execErr.json()).toMatchObject({
        error: 'Tool execution failed',
        message: 'upstream timeout',
      });

      const auditRes = await app.inject({ method: 'GET', url: '/audit' });
      expect(auditRes.statusCode).toBe(200);
      const { entries } = auditRes.json() as {
        entries: Array<{ outcome?: string; error?: string }>;
      };
      expect(entries.some((e) => e.outcome === 'error')).toBe(true);
    } finally {
      await app.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
