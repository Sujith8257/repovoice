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
  toolExecutor?: ToolExecutor;
}

interface ToolCallRequestBody {
  name?: unknown;
  arguments?: unknown;
  confirmationToken?: unknown;
}

/**
 * Creates a Fastify HTTP gateway server enforcing PolicyEngine rules over
 * tools defined in an AppManifest.
 */
export function createGatewayServer(
  options: GatewayServerOptions,
): FastifyInstance {
  const { manifest, policy, auditLogPath, toolExecutor } = options;
  const policyEngine = new PolicyEngine(policy, auditLogPath);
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

    const args =
      body.arguments &&
      typeof body.arguments === 'object' &&
      !Array.isArray(body.arguments)
        ? (body.arguments as Record<string, unknown>)
        : {};

    const confirmationToken =
      typeof body.confirmationToken === 'string'
        ? body.confirmationToken
        : undefined;

    if (confirmationToken) {
      const record = policyEngine.consumeConfirmation(confirmationToken);
      if (!record || record.toolName !== name) {
        const reason = 'Invalid or expired confirmation token';
        policyEngine.logAudit({
          toolName: name,
          riskLevel: tool.riskLevel,
          decision: 'deny',
          reason,
          args,
        });
        return reply.code(403).send({
          status: 'denied',
          reason,
          tool: name,
          riskLevel: tool.riskLevel,
        });
      }

      policyEngine.logAudit({
        toolName: name,
        riskLevel: tool.riskLevel,
        decision: 'allow',
        reason: 'Confirmed via confirmation token',
        args,
        confirmed: true,
      });
      const result = await executeTool(name, args);
      return reply.code(200).send({ result });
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

    const result = await executeTool(name, args);
    return reply.code(200).send({ result });
  });

  return app;
}
