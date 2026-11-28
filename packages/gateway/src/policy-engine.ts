import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
  PolicyConfigSchema,
  type PolicyConfig,
  type ToolPolicyRule,
  type ToolRiskLevel,
} from '@voice-infra-mcp/core';

export type PolicyDecision = ToolPolicyRule;

export interface PolicyEvaluation {
  decision: PolicyDecision;
  reason: string;
  confirmationToken?: string;
}

export interface ConfirmationRecord {
  toolName: string;
  args: Record<string, unknown>;
  expiresAt: number;
}

export interface AuditLogEntry {
  timestamp: string;
  toolName: string;
  riskLevel: ToolRiskLevel;
  decision: PolicyDecision;
  reason: string;
  args?: Record<string, unknown>;
  confirmed?: boolean;
  outcome?: 'success' | 'error' | 'denied' | 'confirmation_required';
  error?: string;
}

const DEFAULT_AUDIT_LOG_PATH = '.voice-mcp/audit.jsonl';
const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;
const SENSITIVE_KEY_PATTERN =
  /(?:^|_)(?:password|passwd|secret|token|apikey|api_key|authorization|auth|cookie|credential|private_key)(?:_|$)/;

function isSensitiveKey(key: string): boolean {
  const normalized = key
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .toLowerCase();
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(redactSecrets);
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return value;
}

const CUSTOM_RISK_DEFAULTS: Record<ToolRiskLevel, PolicyDecision> = {
  read: 'allow',
  write: 'confirm',
  destructive: 'deny',
};

/**
 * Evaluates tool invocations against a PolicyConfig, manages single-use
 * confirmation tokens, and appends JSONL audit records.
 */
export class PolicyEngine {
  private readonly policyConfig: PolicyConfig;
  private readonly auditLogPath: string;
  private readonly confirmationTtlMs: number;
  private readonly confirmations = new Map<string, ConfirmationRecord>();

  constructor(
    policyConfig: PolicyConfig,
    auditLogPath: string = DEFAULT_AUDIT_LOG_PATH,
    confirmationTtlMs: number = DEFAULT_CONFIRMATION_TTL_MS,
  ) {
    if (confirmationTtlMs <= 0 || !Number.isFinite(confirmationTtlMs)) {
      throw new RangeError(
        `confirmationTtlMs must be a positive finite number, got ${confirmationTtlMs}`,
      );
    }
    this.policyConfig = structuredClone(PolicyConfigSchema.parse(policyConfig));
    this.auditLogPath = auditLogPath;
    this.confirmationTtlMs = confirmationTtlMs;
  }

  /**
   * Returns a clone of the active policy configuration.
   */
  getPolicy(): PolicyConfig {
    return structuredClone(this.policyConfig);
  }

  /**
   * Resolves the policy decision for a tool without generating tokens or
   * writing audit logs. Suitable for filtering tool listings.
   */
  resolveDecision(
    toolName: string,
    riskLevel: ToolRiskLevel,
  ): { decision: PolicyDecision; reason: string } {
    const { mode, toolRules = {}, defaultRule, requireConfirmationFor } =
      this.policyConfig;
    const explicitRule = Object.hasOwn(toolRules, toolName)
      ? toolRules[toolName]
      : undefined;

    if (mode === 'read-only') {
      if (riskLevel !== 'read') {
        return {
          decision: 'deny',
          reason: `Tool '${toolName}' (${riskLevel}) is denied in read-only mode`,
        };
      }
      if (explicitRule === 'deny') {
        return {
          decision: 'deny',
          reason: `Tool '${toolName}' is explicitly denied by toolRules`,
        };
      }
      if (
        explicitRule === 'confirm' ||
        requireConfirmationFor?.includes('read')
      ) {
        return {
          decision: 'confirm',
          reason: `Tool '${toolName}' requires confirmation`,
        };
      }
      return {
        decision: 'allow',
        reason: `Tool '${toolName}' (read) is allowed in read-only mode`,
      };
    }

    if (mode === 'read-write') {
      if (explicitRule) {
        return {
          decision: explicitRule,
          reason: `Tool '${toolName}' matched explicit rule '${explicitRule}'`,
        };
      }
      if (requireConfirmationFor?.includes(riskLevel)) {
        return {
          decision: 'confirm',
          reason: `Risk level '${riskLevel}' requires confirmation`,
        };
      }
      if (riskLevel === 'destructive') {
        return {
          decision: 'confirm',
          reason: `Destructive tool '${toolName}' requires confirmation in read-write mode`,
        };
      }
      return {
        decision: 'allow',
        reason: `Tool '${toolName}' (${riskLevel}) is allowed in read-write mode`,
      };
    }

    if (mode !== 'custom') {
      return {
        decision: 'deny',
        reason: `Unknown policy mode '${String(mode)}'; failing closed`,
      };
    }

    // mode === 'custom'
    if (explicitRule) {
      return {
        decision: explicitRule,
        reason: `Tool '${toolName}' matched custom rule '${explicitRule}'`,
      };
    }
    if (requireConfirmationFor?.includes(riskLevel)) {
      return {
        decision: 'confirm',
        reason: `Risk level '${riskLevel}' requires confirmation`,
      };
    }
    if (defaultRule) {
      return {
        decision: defaultRule,
        reason: `Tool '${toolName}' matched custom defaultRule '${defaultRule}'`,
      };
    }
    const fallback = CUSTOM_RISK_DEFAULTS[riskLevel];
    return {
      decision: fallback,
      reason: `Tool '${toolName}' (${riskLevel}) matched custom safe default '${fallback}'`,
    };
  }

  /**
   * Evaluates a tool invocation, creates a confirmation token when needed,
   * and writes an audit log entry.
   */
  evaluate(
    toolName: string,
    riskLevel: ToolRiskLevel,
    args?: Record<string, unknown>,
  ): PolicyEvaluation {
    const { decision, reason } = this.resolveDecision(toolName, riskLevel);
    const confirmationToken =
      decision === 'confirm'
        ? this.createConfirmation(toolName, args)
        : undefined;

    this.logAudit({
      toolName,
      riskLevel,
      decision,
      reason,
      ...(args !== undefined ? { args } : {}),
    });

    return {
      decision,
      reason,
      ...(confirmationToken ? { confirmationToken } : {}),
    };
  }

  /**
   * Sweeps expired confirmation tokens from memory.
   */
  private sweepExpiredConfirmations(now: number = Date.now()): void {
    for (const [token, record] of this.confirmations.entries()) {
      if (now > record.expiresAt) {
        this.confirmations.delete(token);
      }
    }
  }

  /**
   * Creates a single-use, expiring confirmation token for a pending tool call.
   */
  createConfirmation(
    toolName: string,
    args: Record<string, unknown> = {},
    ttlMs?: number,
  ): string {
    const effectiveTtl = ttlMs ?? this.confirmationTtlMs;
    if (effectiveTtl <= 0 || !Number.isFinite(effectiveTtl)) {
      throw new RangeError(
        `ttlMs must be a positive finite number, got ${effectiveTtl}`,
      );
    }
    const now = Date.now();
    this.sweepExpiredConfirmations(now);
    const token = randomUUID();
    this.confirmations.set(token, {
      toolName,
      args: structuredClone(args),
      expiresAt: now + effectiveTtl,
    });
    return token;
  }

  /**
   * Consumes a single-use confirmation token. Returns the stored record if
   * valid and unexpired, or null otherwise.
   */
  consumeConfirmation(token: string): ConfirmationRecord | null {
    const now = Date.now();
    const record = this.confirmations.get(token);
    if (!record) {
      this.sweepExpiredConfirmations(now);
      return null;
    }
    this.confirmations.delete(token);
    this.sweepExpiredConfirmations(now);
    if (now > record.expiresAt) {
      return null;
    }
    return record;
  }

  /**
   * Appends a JSONL audit entry to the configured audit log path.
   */
  logAudit(entry: Omit<AuditLogEntry, 'timestamp'>): void {
    const sanitizedArgs =
      entry.args !== undefined
        ? (redactSecrets(entry.args) as Record<string, unknown>)
        : undefined;
    const fullEntry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
      ...(sanitizedArgs !== undefined ? { args: sanitizedArgs } : {}),
    };
    try {
      mkdirSync(dirname(this.auditLogPath), { recursive: true });
      appendFileSync(
        this.auditLogPath,
        `${JSON.stringify(fullEntry)}\n`,
        'utf8',
      );
    } catch {
      // Avoid crashing request handling if audit log path is unwritable.
    }
  }

  /**
   * Reads audit log entries from the configured JSONL audit log path.
   */
  readAuditLog(limit?: number): AuditLogEntry[] {
    if (!existsSync(this.auditLogPath)) {
      return [];
    }
    try {
      const raw = readFileSync(this.auditLogPath, 'utf8');
      const entries = raw
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as AuditLogEntry);
      if (limit !== undefined && limit > 0) {
        return entries.slice(-limit);
      }
      return entries;
    } catch {
      return [];
    }
  }
}
