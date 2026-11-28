import { resolve } from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { ToolDefinition } from '@voice-infra-mcp/core';
import { PolicyEngine } from '@voice-infra-mcp/gateway';
import { scanRepository } from '@voice-infra-mcp/mcp-generator';
import { z, type ZodTypeAny } from 'zod';
import { readManifestFile, readPolicyFile } from '../config.js';
import { createHttpToolExecutor } from '../executor.js';

export interface ServeCommandOptions {
  dir?: string;
  targetUrl?: string;
  targetHeaders?: Record<string, string>;
  connectTransport?: boolean;
}

export interface ServeCommandResult {
  server: McpServer;
  toolCount: number;
  targetUrl: string;
}

function jsonPropToZod(prop: Record<string, unknown>, required: boolean): ZodTypeAny {
  const rawType = prop.type;
  let schema: ZodTypeAny = z.unknown();
  if (rawType === 'string') schema = z.string();
  else if (rawType === 'number' || rawType === 'integer') schema = z.number();
  else if (rawType === 'boolean') schema = z.boolean();
  else if (rawType === 'array') schema = z.array(z.unknown());
  else if (rawType === 'object') schema = z.record(z.string(), z.unknown());

  if (typeof prop.description === 'string' && prop.description.trim()) {
    schema = schema.describe(prop.description.trim());
  }
  return required ? schema : schema.optional();
}

function buildZodInputShape(tool: ToolDefinition): Record<string, ZodTypeAny> {
  const props =
    tool.inputSchema.properties &&
    typeof tool.inputSchema.properties === 'object' &&
    !Array.isArray(tool.inputSchema.properties)
      ? (tool.inputSchema.properties as Record<string, unknown>)
      : {};
  const requiredSet = new Set(
    Array.isArray(tool.inputSchema.required)
      ? tool.inputSchema.required.filter((item): item is string => typeof item === 'string')
      : [],
  );

  const shape: Record<string, ZodTypeAny> = {};
  for (const [key, rawProp] of Object.entries(props)) {
    const propObj =
      rawProp && typeof rawProp === 'object' && !Array.isArray(rawProp)
        ? (rawProp as Record<string, unknown>)
        : {};
    shape[key] = jsonPropToZod(propObj, requiredSet.has(key));
  }

  shape._confirmationToken = z
    .string()
    .optional()
    .describe('Single-use confirmation token when policy requires confirmation.');

  return shape;
}

/**
 * Starts a stdio MCP server exposing manifest tools through PolicyEngine and
 * createHttpToolExecutor for desktop MCP clients (Claude Desktop, Cursor, etc.).
 */
export async function runServeCommand(
  options: ServeCommandOptions = {},
): Promise<ServeCommandResult> {
  const targetDir = resolve(options.dir ?? '.');
  const targetUrl =
    options.targetUrl ??
    process.env.TARGET_APP_URL ??
    'http://127.0.0.1:3000';

  const policy = await readPolicyFile(targetDir);
  let manifest;
  try {
    manifest = await readManifestFile(targetDir);
  } catch {
    manifest = await scanRepository(targetDir);
  }

  const policyEngine = new PolicyEngine(
    policy,
    resolve(targetDir, '.voice-mcp', 'audit.jsonl'),
  );
  const executeTool = createHttpToolExecutor(manifest, {
    targetUrl,
    headers: options.targetHeaders,
  });

  const server = new McpServer({
    name: manifest.name,
    version: manifest.version,
  });

  let toolCount = 0;
  for (const tool of manifest.tools) {
    const precheck = policyEngine.resolveDecision(tool.name, tool.riskLevel);
    if (precheck.decision === 'deny') {
      continue;
    }

    toolCount += 1;
    server.registerTool(
      tool.name,
      {
        description: tool.description || tool.name,
        inputSchema: buildZodInputShape(tool),
      },
      async (rawArgs) => {
        const params = { ...((rawArgs ?? {}) as Record<string, unknown>) };
        const confirmationToken =
          typeof params._confirmationToken === 'string'
            ? params._confirmationToken
            : undefined;
        delete params._confirmationToken;

        if (confirmationToken) {
          const record = policyEngine.consumeConfirmation(confirmationToken);
          if (!record || record.toolName !== tool.name) {
            const reason = 'Invalid or expired confirmation token';
            policyEngine.logAudit({
              toolName: tool.name,
              riskLevel: tool.riskLevel,
              decision: 'deny',
              reason,
              args: params,
            });
            return {
              isError: true,
              content: [{ type: 'text', text: reason }],
            };
          }

          policyEngine.logAudit({
            toolName: tool.name,
            riskLevel: tool.riskLevel,
            decision: 'allow',
            reason: 'Confirmed via confirmation token',
            args: params,
            confirmed: true,
          });
          try {
            const result = await executeTool(tool.name, params);
            return {
              isError: !result.ok,
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
            };
          } catch (err) {
            return {
              isError: true,
              content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
            };
          }
        }

        const evaluation = policyEngine.evaluate(tool.name, tool.riskLevel, params);
        if (evaluation.decision === 'deny') {
          return {
            isError: true,
            content: [{ type: 'text', text: `Denied by policy: ${evaluation.reason}` }],
          };
        }

        if (evaluation.decision === 'confirm') {
          return {
            isError: false,
            content: [
              {
                type: 'text',
                text: JSON.stringify(
                  {
                    status: 'confirmation_required',
                    confirmationToken: evaluation.confirmationToken,
                    tool: tool.name,
                    riskLevel: tool.riskLevel,
                    reason: evaluation.reason,
                  },
                  null,
                  2,
                ),
              },
            ],
          };
        }

        try {
          const result = await executeTool(tool.name, params);
          return {
            isError: !result.ok,
            content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          };
        } catch (err) {
          return {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          };
        }
      },
    );
  }

  if (options.connectTransport !== false) {
    process.stderr.write(
      `Voice MCP stdio server starting (target=${targetUrl}, tools=${toolCount}, mode=${policy.mode})\n`,
    );
    const transport = new StdioServerTransport();
    await server.connect(transport);
  }

  return { server, toolCount, targetUrl };
}
