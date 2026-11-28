import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type {
  PolicyConfig,
  ToolPolicyRule,
  ToolRiskLevel,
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
}

const DEFAULT_AUDIT_LOG_PATH = '.voice-mcp/audit.jsonl';
const DEFAULT_CONFIRMATION_TTL_MS = 5 * 60 * 1000;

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
    this.policyConfig = policyConfig;
    this.auditLogPath = auditLogPath;
    this.confirmationTtlMs = confirmationTtlMs;
  }

  /**
   * Returns the active policy configuration.
   */
  getPolicy(): PolicyConfig {
    return this.policyConfig;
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
    const explicitRule = toolRules[toolName];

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
   * Creates a single-use, expiring confirmation token for a pending tool call.
   */
  createConfirmation(
    toolName: string,
    args: Record<string, unknown> = {},
    ttlMs?: number,
  ): string {
    const token = randomUUID();
    const effectiveTtl = ttlMs ?? this.confirmationTtlMs;
    this.confirmations.set(token, {
      toolName,
      args,
      expiresAt: Date.now() + effectiveTtl,
    });
    return token;
  }

  /**
   * Consumes a single-use confirmation token. Returns the stored record if
   * valid and unexpired, or null otherwise.
   */
  consumeConfirmation(token: string): ConfirmationRecord | null {
    const record = this.confirmations.get(token);
    if (!record) {
      return null;
    }
    this.confirmations.delete(token);
    if (Date.now() > record.expiresAt) {
      return null;
    }
    return record;
  }

  /**
   * Appends a JSONL audit entry to the configured audit log path.
   */
  logAudit(entry: Omit<AuditLogEntry, 'timestamp'>): void {
    const fullEntry: AuditLogEntry = {
      timestamp: new Date().toISOString(),
      ...entry,
    };
    mkdirSync(dirname(this.auditLogPath), { recursive: true });
    appendFileSync(this.auditLogPath, `${JSON.stringify(fullEntry)}\n`, 'utf8');
  }
}
