import { timingSafeEqual } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import Fastify, { type FastifyInstance } from 'fastify';
import type {
  AppManifest,
  PolicyConfig,
  ToolDefinition,
} from '@voice-infra-mcp/core';
import { PolicyEngine } from './policy-engine.js';

export type ToolExecutor = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

export interface GatewayServerOptions {
  manifest: AppManifest;
  policy: PolicyConfig;
  auditLogPath?: string;
  confirmationTtlMs?: number;
  apiKey?: string;
  corsOrigins?: string[];
  toolExecutor?: ToolExecutor;
}

interface ToolCallRequestBody {
  name?: unknown;
  arguments?: unknown;
  confirmationToken?: unknown;
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function matchesJsonSchemaType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'string':
      return typeof value === 'string';
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value);
    case 'boolean':
      return typeof value === 'boolean';
    case 'array':
      return Array.isArray(value);
    case 'object':
      return (
        typeof value === 'object' && value !== null && !Array.isArray(value)
      );
    case 'null':
      return value === null;
    default:
      return true;
  }
}

function validateToolArguments(
  args: Record<string, unknown>,
  inputSchema: Record<string, unknown>,
): string[] {
  const errors: string[] = [];
  const required = Array.isArray(inputSchema.required)
    ? (inputSchema.required as unknown[]).filter(
        (item): item is string => typeof item === 'string',
      )
    : [];

  for (const field of required) {
    if (!Object.hasOwn(args, field) || args[field] === undefined) {
      errors.push(`Missing required argument '${field}'`);
    }
  }

  const properties =
    inputSchema.properties &&
    typeof inputSchema.properties === 'object' &&
    !Array.isArray(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : undefined;

  if (properties) {
    for (const [key, value] of Object.entries(args)) {
      if (!Object.hasOwn(properties, key) || value === undefined) {
        continue;
      }
      const propSchema = properties[key];
      if (
        propSchema &&
        typeof propSchema === 'object' &&
        !Array.isArray(propSchema)
      ) {
        const expectedType = (propSchema as Record<string, unknown>).type;
        if (
          typeof expectedType === 'string' &&
          !matchesJsonSchemaType(value, expectedType)
        ) {
          errors.push(
            `Argument '${key}' must be of type '${expectedType}'`,
          );
        }
      }
    }
  }

  return errors;
}

/**
 * Creates a Fastify HTTP gateway server enforcing PolicyEngine rules over
 * tools defined in an AppManifest.
 */
export function createGatewayServer(
  options: GatewayServerOptions,
): FastifyInstance {
  const {
    manifest,
    policy,
    auditLogPath,
    confirmationTtlMs,
    apiKey,
    corsOrigins,
    toolExecutor,
  } = options;
  const policyEngine = new PolicyEngine(
    policy,
    auditLogPath,
    confirmationTtlMs,
  );
  const toolsByName = new Map<string, ToolDefinition>(
    manifest.tools.map((tool) => [tool.name, tool]),
  );

  const executeTool: ToolExecutor =
    toolExecutor ??
    (async (toolName, args) => ({
      ok: true,
      tool: toolName,
      arguments: args,
    }));

  const app = Fastify({ logger: false });

  app.addHook('onRequest', async (req, reply) => {
    if (corsOrigins && corsOrigins.length > 0) {
      const origin = req.headers.origin;
      if (origin) {
        const allowAll = corsOrigins.includes('*');
        const isAllowed = allowAll || corsOrigins.includes(origin);
        if (!isAllowed) {
          return reply.code(403).send({ error: 'Origin not allowed' });
        }
        reply.header('Access-Control-Allow-Origin', allowAll ? '*' : origin);
        if (!allowAll) {
          reply.header('Vary', 'Origin');
        }
        reply.header('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        reply.header(
          'Access-Control-Allow-Headers',
          'Content-Type, Authorization',
        );
      }
      if (req.method === 'OPTIONS') {
        return reply.code(204).send();
      }
    }

    if (apiKey) {
      const path = req.url.split('?')[0];
      if (path !== '/health') {
        const authHeader = req.headers.authorization;
        const token =
          typeof authHeader === 'string' && authHeader.startsWith('Bearer ')
            ? authHeader.slice('Bearer '.length)
            : '';
        if (!token || !safeTokenEquals(token, apiKey)) {
          return reply.code(401).send({ error: 'Unauthorized' });
        }
      }
    }
  });

  app.get('/health', async () => ({
    status: 'ok',
    service: '@voice-infra-mcp/gateway',
    name: manifest.name,
    version: manifest.version,
  }));

  app.get('/tools', async () => {
    const tools = manifest.tools.filter(
      (tool) =>
        policyEngine.resolveDecision(tool.name, tool.riskLevel).decision !==
        'deny',
    );
    return { tools };
  });

  app.get('/policy', async () => policyEngine.getPolicy());

  app.get<{ Querystring: { limit?: string } }>('/audit', async (req) => {
    const rawLimit = req.query?.limit;
    const parsedLimit =
      rawLimit !== undefined ? Number.parseInt(rawLimit, 10) : undefined;
    const limit =
      parsedLimit !== undefined && Number.isFinite(parsedLimit) && parsedLimit > 0
        ? parsedLimit
        : undefined;
    return { entries: policyEngine.readAuditLog(limit) };
  });

  app.post<{ Body: ToolCallRequestBody }>('/tools/call', async (req, reply) => {
    const body = req.body ?? {};
    const name = typeof body.name === 'string' ? body.name : '';
    if (!name) {
      return reply.code(400).send({ error: 'Tool name is required' });
    }

    const tool = toolsByName.get(name);
    if (!tool) {
      return reply.code(404).send({ error: 'Tool not found', tool: name });
    }

    if (
      body.arguments !== undefined &&
      (typeof body.arguments !== 'object' ||
        body.arguments === null ||
        Array.isArray(body.arguments))
    ) {
      return reply
        .code(400)
        .send({ error: 'arguments must be a plain object' });
    }

    const args =
      body.arguments !== undefined
        ? (body.arguments as Record<string, unknown>)
        : {};

    const validationErrors = validateToolArguments(args, tool.inputSchema);
    if (validationErrors.length > 0) {
      return reply.code(400).send({
        error: 'Invalid tool arguments',
        details: validationErrors,
      });
    }

    const hasConfirmationToken =
      Object.hasOwn(body, 'confirmationToken') &&
      body.confirmationToken !== undefined;

    if (hasConfirmationToken) {
      if (
        typeof body.confirmationToken !== 'string' ||
        body.confirmationToken.trim() === ''
      ) {
        return reply.code(400).send({
          error: 'confirmationToken must be a non-empty string',
        });
      }

      const currentDecision = policyEngine.resolveDecision(
        name,
        tool.riskLevel,
      );
      if (currentDecision.decision === 'deny') {
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'deny',
          reason: currentDecision.reason,
          args,
          outcome: 'denied',
        });
        return reply.code(403).send({
          status: 'denied',
          reason: currentDecision.reason,
          tool: name,
          riskLevel: tool.riskLevel,
        });
      }

      const record = policyEngine.consumeConfirmation(body.confirmationToken);
      if (!record || record.toolName !== name) {
        const reason = 'Invalid or expired confirmation token';
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'deny',
          reason,
          args,
          outcome: 'denied',
        });
        return reply.code(403).send({
          status: 'denied',
          reason,
          tool: name,
          riskLevel: tool.riskLevel,
        });
      }

      if (!isDeepStrictEqual(args, record.args)) {
        const reason = 'Confirmation token arguments mismatch';
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'deny',
          reason,
          args,
          outcome: 'denied',
        });
        return reply.code(403).send({
          status: 'denied',
          reason,
          tool: name,
          riskLevel: tool.riskLevel,
        });
      }

      try {
        const result = await executeTool(name, record.args);
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'allow',
          reason: 'Confirmed via confirmation token',
          args: record.args,
          confirmed: true,
          outcome: 'success',
        });
        return reply.code(200).send({ result });
      } catch (err) {
        const message =
          err instanceof Error ? err.message : 'Unknown tool execution error';
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'allow',
          reason: 'Confirmed via confirmation token',
          args: record.args,
          confirmed: true,
          outcome: 'error',
          error: message,
        });
        return reply.code(500).send({
          error: 'Tool execution failed',
          message,
          tool: name,
        });
      }
    }

    const evaluation = policyEngine.evaluate(name, tool.riskLevel, args);
    if (evaluation.decision === 'deny') {
      return reply.code(403).send({
        status: 'denied',
        reason: evaluation.reason,
        tool: name,
        riskLevel: tool.riskLevel,
      });
    }

    if (evaluation.decision === 'confirm') {
      return reply.code(202).send({
        status: 'confirmation_required',
        confirmationToken: evaluation.confirmationToken,
        tool: name,
        riskLevel: tool.riskLevel,
        reason: evaluation.reason,
      });
    }

    try {
      const result = await executeTool(name, args);
      policyEngine.logAudit({
        toolName: name,
        riskLevel: tool.riskLevel,
        decision: 'allow',
        reason: evaluation.reason,
        args,
        outcome: 'success',
      });
      return reply.code(200).send({ result });
    } catch (err) {
      const message =
        err instanceof Error ? err.message : 'Unknown tool execution error';
      policyEngine.logAudit({
        toolName: name,
        riskLevel: tool.riskLevel,
        decision: 'allow',
        reason: evaluation.reason,
        args,
        outcome: 'error',
        error: message,
      });
      return reply.code(500).send({
        error: 'Tool execution failed',
        message,
        tool: name,
      });
    }
  });

  return app;
}
