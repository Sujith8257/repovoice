import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import type { AppManifest, ToolDefinition } from '@voice-infra-mcp/core';

export interface GenerateMcpServerResult {
  files: string[];
  mode: 'generated' | 'upgraded';
}

function jsonSchemaPropertyToZod(
  propSchema: Record<string, unknown>,
  isRequired: boolean
): string {
  const rawType = propSchema.type;
  let zodExpr = 'z.unknown()';

  if (Array.isArray(propSchema.enum) && propSchema.enum.length > 0) {
    const enumVals = propSchema.enum;
    if (enumVals.every((v): v is string => typeof v === 'string')) {
      zodExpr = `z.enum([${enumVals.map((v) => JSON.stringify(v)).join(', ')}])`;
    } else if (enumVals.length === 1) {
      zodExpr = `z.literal(${JSON.stringify(enumVals[0])})`;
    } else {
      zodExpr = `z.union([${enumVals.map((v) => `z.literal(${JSON.stringify(v)})`).join(', ')}])`;
    }
  } else if (rawType === 'string') {
    zodExpr = 'z.string()';
  } else if (rawType === 'integer') {
    zodExpr = 'z.number().int()';
  } else if (rawType === 'number') {
    zodExpr = 'z.number()';
  } else if (rawType === 'boolean') {
    zodExpr = 'z.boolean()';
  } else if (rawType === 'array') {
    const items =
      propSchema.items && typeof propSchema.items === 'object' && !Array.isArray(propSchema.items)
        ? jsonSchemaPropertyToZod(propSchema.items as Record<string, unknown>, true)
        : 'z.unknown()';
    zodExpr = `z.array(${items})`;
  } else if (rawType === 'object') {
    if (
      propSchema.properties &&
      typeof propSchema.properties === 'object' &&
      !Array.isArray(propSchema.properties)
    ) {
      zodExpr = `z.object(${buildZodShapeLiteral(propSchema)})`;
    } else {
      zodExpr = 'z.record(z.string(), z.unknown())';
    }
  }

  if (typeof propSchema.description === 'string' && propSchema.description.trim()) {
    zodExpr += `.describe(${JSON.stringify(propSchema.description.trim())})`;
  }

  if (!isRequired) {
    zodExpr += '.optional()';
  }

  return zodExpr;
}

function buildZodShapeLiteral(inputSchema: Record<string, unknown>): string {
  const properties =
    inputSchema.properties &&
    typeof inputSchema.properties === 'object' &&
    !Array.isArray(inputSchema.properties)
      ? (inputSchema.properties as Record<string, unknown>)
      : {};
  const requiredSet = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((item): item is string => typeof item === 'string')
      : []
  );

  const entries = Object.entries(properties).map(([key, rawProp]) => {
    const propObj =
      rawProp && typeof rawProp === 'object' && !Array.isArray(rawProp)
        ? (rawProp as Record<string, unknown>)
        : {};
    const safeKey =
      /^[a-zA-Z_$][a-zA-Z0-9_$]*$/.test(key) && key !== '__proto__'
        ? key
        : JSON.stringify(key);
    return `      ${safeKey}: ${jsonSchemaPropertyToZod(propObj, requiredSet.has(key))}`;
  });

  if (entries.length === 0) {
    return '{}';
  }

  return `{\n${entries.join(',\n')}\n    }`;
}

function parseEndpoint(tool: ToolDefinition): { method: string; routePath: string } {
  const endpoint = tool.source.endpoint ?? '';
  const spaceIdx = endpoint.indexOf(' ');
  if (spaceIdx > 0) {
    return {
      method: endpoint.slice(0, spaceIdx).toUpperCase(),
      routePath: endpoint.slice(spaceIdx + 1).trim(),
    };
  }
  return {
    method: tool.riskLevel === 'read' ? 'GET' : tool.riskLevel === 'destructive' ? 'DELETE' : 'POST',
    routePath: `/${tool.name}`,
  };
}

function renderToolRegistration(tool: ToolDefinition, serverVar: string): string {
  const { method, routePath } = parseEndpoint(tool);
  const zodShape = buildZodShapeLiteral(tool.inputSchema);
  const description = tool.description || `${method} ${routePath}`;

  return `  ${serverVar}.registerTool(
    ${JSON.stringify(tool.name)},
    {
      description: ${JSON.stringify(description)},
      inputSchema: ${zodShape},
    },
    async (args) => {
      const params = (args ?? {}) as Record<string, unknown>;
      const pathParamKeys = new Set<string>();
      try {
        const resolvedPath = ${JSON.stringify(routePath)}.replace(
          /(?::([a-zA-Z0-9_]+)|\\{([a-zA-Z0-9_]+)\\})/g,
          (_match, colonKey: string | undefined, braceKey: string | undefined) => {
            const key = colonKey ?? braceKey ?? '';
            pathParamKeys.add(key);
            const value = params[key];
            if (value === undefined || value === null || String(value) === '') {
              throw new Error(\`Missing required path parameter: \${key}\`);
            }
            const strVal = String(value);
            if (strVal === '.' || strVal === '..' || strVal.includes('/') || strVal.includes('\\\\')) {
              throw new Error(\`Invalid path parameter "\${key}": path traversal is not allowed\`);
            }
            return encodeURIComponent(strVal);
          }
        );

        if (resolvedPath.startsWith('//')) {
          throw new Error('Invalid route path: protocol-relative URLs are not allowed');
        }

        const baseUrl = new URL(TARGET_APP_URL);
        const basePath = baseUrl.pathname.replace(/\\/+$/, '');
        const relPath = resolvedPath.startsWith('/') ? resolvedPath : \`/\${resolvedPath}\`;
        const url = new URL(\`\${basePath}\${relPath}\`, baseUrl.origin);
        if (url.origin !== baseUrl.origin) {
          throw new Error('Invalid route path: cross-origin requests are not allowed');
        }

        const remaining: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(params)) {
          if (!pathParamKeys.has(key) && value !== undefined) {
            remaining[key] = value;
          }
        }

        const method = ${JSON.stringify(method)};
        const hasBody = method !== 'GET' && method !== 'HEAD';
        if (!hasBody) {
          for (const [key, value] of Object.entries(remaining)) {
            url.searchParams.set(key, String(value));
          }
        }

        const hasPayload = hasBody && Object.keys(remaining).length > 0;
        const bodyPayload =
          hasPayload && 'body' in remaining && Object.keys(remaining).length === 1
            ? remaining.body
            : remaining;

        const headers: Record<string, string> = {};
        if (hasPayload) {
          headers['content-type'] = 'application/json';
        }
        if (TARGET_APP_TOKEN) {
          headers['authorization'] = \`Bearer \${TARGET_APP_TOKEN}\`;
        }
        const response = await fetch(url.toString(), {
          method,
          headers: Object.keys(headers).length > 0 ? headers : undefined,
          body: hasPayload ? JSON.stringify(bodyPayload) : undefined,
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        return {
          isError: !response.ok,
          content: [{ type: 'text', text }],
        };
      } catch (error) {
        return {
          isError: true,
          content: [
            {
              type: 'text',
              text: error instanceof Error ? error.message : String(error),
            },
          ],
        };
      }
    }
  );`;
}

function renderGeneratedServer(manifest: AppManifest): string {
  const registrations = manifest.tools
    .map((tool) => renderToolRegistration(tool, 'server'))
    .join('\n\n');

  return `import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';

const TARGET_APP_URL = process.env.TARGET_APP_URL ?? 'http://127.0.0.1:3000';
const TARGET_APP_TOKEN = process.env.TARGET_APP_TOKEN;

export function createMcpServer(): McpServer {
  const server = new McpServer({
    name: ${JSON.stringify(manifest.name)},
    version: ${JSON.stringify(manifest.version)},
  });

${registrations || '  // No routes discovered in repository.'}

  return server;
}

async function main(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntrypoint =
  typeof process !== 'undefined' &&
  Array.isArray(process.argv) &&
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  main().catch((err) => {
    console.error('MCP server failed:', err);
    process.exit(1);
  });
}
`;
}

function renderUpgradeAugment(manifest: AppManifest): string {
  const unexposedRoutes = manifest.tools.filter((tool) => tool.source.type !== 'mcp');
  const toolsMissingDescriptions = manifest.tools.filter(
    (tool) => !tool.description || tool.description.trim().length === 0
  );
  const registrations = unexposedRoutes
    .map((tool) => renderToolRegistration(tool, 'server'))
    .join('\n\n');

  return `import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

const TARGET_APP_URL = process.env.TARGET_APP_URL ?? 'http://127.0.0.1:3000';
const TARGET_APP_TOKEN = process.env.TARGET_APP_TOKEN;

export const existingMcpServers = ${JSON.stringify(manifest.mcpServers, null, 2)} as const;

export const unexposedRoutes = ${JSON.stringify(unexposedRoutes, null, 2)} as const;

export const toolsMissingDescriptions = ${JSON.stringify(toolsMissingDescriptions, null, 2)} as const;

export const augmentManifest = {
  appName: ${JSON.stringify(manifest.name)},
  mode: 'upgraded' as const,
  existingServerCount: existingMcpServers.length,
  unexposedRouteCount: unexposedRoutes.length,
  missingDescriptionCount: toolsMissingDescriptions.length,
};

/**
 * Registers discovered HTTP/OpenAPI routes that are not yet exposed by the
 * existing MCP server configuration.
 */
export function registerMissingTools(server: McpServer): void {
${registrations || '  // All discovered tools are already exposed.'}
}
`;
}

/**
 * Generates either a standalone `.voice-mcp/server.ts` (generate mode) or an
 * `.voice-mcp/augment.ts` wrapper/manifest (upgrade mode when an existing MCP
 * server is detected in the manifest).
 */
export async function generateMcpServer(
  manifest: AppManifest,
  outputDir: string
): Promise<GenerateMcpServerResult> {
  const resolvedOutput = path.resolve(outputDir);
  const voiceMcpDir =
    path.basename(resolvedOutput) === '.voice-mcp'
      ? resolvedOutput
      : path.join(resolvedOutput, '.voice-mcp');

  await fs.mkdir(voiceMcpDir, { recursive: true });

  if (manifest.mcpServers.length > 0) {
    const augmentPath = path.join(voiceMcpDir, 'augment.ts');
    await fs.writeFile(augmentPath, renderUpgradeAugment(manifest), 'utf8');
    return {
      files: [augmentPath],
      mode: 'upgraded',
    };
  }

  const serverPath = path.join(voiceMcpDir, 'server.ts');
  await fs.writeFile(serverPath, renderGeneratedServer(manifest), 'utf8');
  return {
    files: [serverPath],
    mode: 'generated',
  };
}
