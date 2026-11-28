import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { PolicyEngine } from '../src/policy-engine.js';

const tempDirs: string[] = [];

function makeAuditPath(): string {
  const dir = mkdtempSync(join(tmpdir(), 'voice-mcp-policy-'));
  tempDirs.push(dir);
  return join(dir, 'audit.jsonl');
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('PolicyEngine', () => {
  it('enforces read-only mode (allow read, deny write and destructive)', () => {
    const auditPath = makeAuditPath();
    const engine = new PolicyEngine({ mode: 'read-only', toolRules: {} }, auditPath);

    expect(engine.evaluate('list_users', 'read').decision).toBe('allow');
    expect(engine.evaluate('create_user', 'write').decision).toBe('deny');
    expect(engine.evaluate('delete_user', 'destructive').decision).toBe('deny');
  });

  it('enforces read-write mode (allow read/write, confirm destructive unless overridden)', () => {
    const auditPath = makeAuditPath();
    const engine = new PolicyEngine(
      {
        mode: 'read-write',
        toolRules: {
          safe_purge: 'allow',
          blocked_op: 'deny',
        },
      },
      auditPath,
    );

    expect(engine.evaluate('get_item', 'read').decision).toBe('allow');
    expect(engine.evaluate('update_item', 'write').decision).toBe('allow');

    const destructiveEval = engine.evaluate('drop_table', 'destructive', { table: 'logs' });
    expect(destructiveEval.decision).toBe('confirm');
    expect(destructiveEval.confirmationToken).toBeTypeOf('string');

    expect(engine.evaluate('safe_purge', 'destructive').decision).toBe('allow');
    expect(engine.evaluate('blocked_op', 'write').decision).toBe('deny');
  });

  it('enforces custom mode with per-tool rules and safe defaults', () => {
    const auditPath = makeAuditPath();
    const engine = new PolicyEngine(
      {
        mode: 'custom',
        toolRules: {
          special_write: 'allow',
          special_read: 'deny',
          special_delete: 'confirm',
        },
      },
      auditPath,
    );

    expect(engine.evaluate('default_read', 'read').decision).toBe('allow');
    expect(engine.evaluate('default_write', 'write').decision).toBe('confirm');
    expect(engine.evaluate('default_delete', 'destructive').decision).toBe('deny');

    expect(engine.evaluate('special_write', 'write').decision).toBe('allow');
    expect(engine.evaluate('special_read', 'read').decision).toBe('deny');
    expect(engine.evaluate('special_delete', 'destructive').decision).toBe('confirm');
  });

  it('issues single-use expiring confirmation tokens', async () => {
    const auditPath = makeAuditPath();
    const engine = new PolicyEngine({ mode: 'read-write', toolRules: {} }, auditPath, 50);

    const token = engine.createConfirmation('delete_user', { id: '42' });
    const consumed = engine.consumeConfirmation(token);
    expect(consumed).not.toBeNull();
    expect(consumed?.toolName).toBe('delete_user');
    expect(consumed?.args).toEqual({ id: '42' });

    // Single-use: second consume returns null
    expect(engine.consumeConfirmation(token)).toBeNull();

    // Expiring: wait past TTL
    const expiringToken = engine.createConfirmation('delete_user', { id: '99' }, 15);
    await new Promise((r) => setTimeout(r, 30));
    expect(engine.consumeConfirmation(expiringToken)).toBeNull();
  });

  it('writes JSONL audit log entries for evaluations', () => {
    const auditPath = makeAuditPath();
    const engine = new PolicyEngine({ mode: 'read-only', toolRules: {} }, auditPath);

    engine.evaluate('get_status', 'read', { verbose: true });
    engine.evaluate('reset_db', 'destructive', { force: true });

    const lines = readFileSync(auditPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      toolName: 'get_status',
      riskLevel: 'read',
      decision: 'allow',
      args: { verbose: true },
    });
    expect(lines[0].timestamp).toBeTypeOf('string');
    expect(lines[1]).toMatchObject({
      toolName: 'reset_db',
      riskLevel: 'destructive',
      decision: 'deny',
    });
  });
});
