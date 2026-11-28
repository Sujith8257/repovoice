import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PolicyEngine } from '../src/policy-engine.js';

describe('PolicyEngine.readAuditLog', () => {
  it('skips malformed JSONL lines instead of discarding the whole log', () => {
    const dir = mkdtempSync(join(tmpdir(), 'voice-mcp-audit-'));
    try {
      const auditPath = join(dir, 'audit.jsonl');
      const first = {
        timestamp: '2026-01-01T00:00:00.000Z',
        toolName: 'first',
        riskLevel: 'read',
        decision: 'allow',
        reason: 'ok',
      };
      const second = {
        timestamp: '2026-01-01T00:00:01.000Z',
        toolName: 'second',
        riskLevel: 'write',
        decision: 'deny',
        reason: 'blocked',
      };
      writeFileSync(
        auditPath,
        `${JSON.stringify(first)}\n{not json}\n${JSON.stringify(second)}\n`,
        'utf8',
      );

      const engine = new PolicyEngine({ mode: 'read-only', toolRules: {} }, auditPath);

      expect(engine.readAuditLog()).toEqual([first, second]);
      expect(engine.readAuditLog(1)).toEqual([second]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
