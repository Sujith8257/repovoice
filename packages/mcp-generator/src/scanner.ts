import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { parse as parseYaml } from 'yaml';
import type {
  AppManifest,
  McpServerRef,
  ToolDefinition,
  ToolRiskLevel,
} from '@voice-infra-mcp/core';

const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  '.next',
  '.voice-mcp',
  '__pycache__',
  '.venv',
  'venv',
  'coverage',
]);

const HTTP_METHODS = ['get', 'head', 'post', 'put', 'patch', 'delete'] as const;
type HttpMethod = (typeof HTTP_METHODS)[number];

/**
 * Classifies an HTTP method into a ToolRiskLevel.
 */
export function classifyMethodRisk(method: string): ToolRiskLevel {
  const upper = method.trim().toUpperCase();
  if (upper === 'GET' || upper === 'HEAD') {
    return 'read';
  }
  if (upper === 'DELETE') {
    return 'destructive';
  }
  return 'write';
}

function sanitizeToolName(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  return cleaned || 'unnamed_tool';
}

function routeToToolName(method: string, routePath: string): string {
  const normalized = routePath
    .replace(/[:{}]/g, '')
    .replace(/\//g, '_')
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .replace(/_+/g, '_');
  return sanitizeToolName(`${method.toLowerCase()}_${normalized || 'root'}`);
}

function normalizeEndpointKey(method: string, routePath: string): string {
  const normPath = routePath.replace(/:([a-zA-Z0-9_]+)/g, '{$1}');
  return `${method.toUpperCase()} ${normPath}`;
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

interface PackageMetadata {
  name: string;
  version: string;
  description?: string;
  hasMcpDependency: boolean;
  mainEntry?: string;
}

async function readPackageMetadata(repoPath: string): Promise<PackageMetadata> {
  const fallbackName = path.basename(path.resolve(repoPath)) || 'voice-app';
  const pkg = await readJsonSafe(path.join(repoPath, 'package.json'));

  if (pkg) {
    const deps = {
      ...(typeof pkg.dependencies === 'object' && pkg.dependencies !== null
        ? (pkg.dependencies as Record<string, unknown>)
        : {}),
      ...(typeof pkg.devDependencies === 'object' && pkg.devDependencies !== null
        ? (pkg.devDependencies as Record<string, unknown>)
        : {}),
    };
    const hasMcpDependency = Object.keys(deps).some(
      (dep) => dep === '@modelcontextprotocol/sdk' || dep === 'mcp'
    );

    return {
      name: typeof pkg.name === 'string' && pkg.name.trim() ? pkg.name : fallbackName,
      version: typeof pkg.version === 'string' && pkg.version.trim() ? pkg.version : '0.1.0',
      description: typeof pkg.description === 'string' ? pkg.description : undefined,
      hasMcpDependency,
      mainEntry: typeof pkg.main === 'string' ? pkg.main : undefined,
    };
  }

  let hasPythonMcp = false;
  for (const pyFile of ['pyproject.toml', 'requirements.txt']) {
    const fullPath = path.join(repoPath, pyFile);
    if (await fileExists(fullPath)) {
      const content = await fs.readFile(fullPath, 'utf8');
      if (/(?:^|[\s"'=<>])mcp(?:$|[\s"',=<>\]])/m.test(content)) {
        hasPythonMcp = true;
      }
    }
  }

  return {
    name: fallbackName,
    version: '0.1.0',
    hasMcpDependency: hasPythonMcp,
  };
}

function parseMcpServerEntry(name: string, entry: Record<string, unknown>): McpServerRef {
  const command = typeof entry.command === 'string' ? entry.command : undefined;
  const url = typeof entry.url === 'string' ? entry.url : undefined;
  const rawTransport = typeof entry.transport === 'string'
    ? entry.transport
    : typeof entry.type === 'string'
      ? entry.type
      : undefined;

  let transport: McpServerRef['transport'] = 'stdio';
  if (rawTransport === 'sse' || rawTransport === 'streamable-http' || rawTransport === 'stdio') {
    transport = rawTransport;
  } else if (url) {
    transport = url.endsWith('/sse') ? 'sse' : 'streamable-http';
  }

  const args = Array.isArray(entry.args)
    ? entry.args.filter((item): item is string => typeof item === 'string')
    : undefined;

  const env =
    entry.env && typeof entry.env === 'object' && !Array.isArray(entry.env)
      ? Object.fromEntries(
          Object.entries(entry.env as Record<string, unknown>).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string'
          )
        )
      : undefined;

  return {
    name,
    transport,
    ...(command !== undefined ? { command } : {}),
    ...(args !== undefined ? { args } : {}),
    ...(url !== undefined ? { url } : {}),
    ...(env !== undefined ? { env } : {}),
  };
}

async function detectMcpServers(
  repoPath: string,
  pkgMeta: PackageMetadata
): Promise<McpServerRef[]> {
  const configCandidates = [
    'mcp.json',
    path.join('.cursor', 'mcp.json'),
    'claude_desktop_config.json',
    path.join('.vscode', 'mcp.json'),
  ];

  const servers: McpServerRef[] = [];
  const seenNames = new Set<string>();

  for (const relPath of configCandidates) {
    const data = await readJsonSafe(path.join(repoPath, relPath));
    if (!data) continue;

    const rawServers =
      (data.mcpServers && typeof data.mcpServers === 'object' && !Array.isArray(data.mcpServers)
        ? (data.mcpServers as Record<string, unknown>)
        : null) ??
      (data.servers && typeof data.servers === 'object' && !Array.isArray(data.servers)
        ? (data.servers as Record<string, unknown>)
        : null);

    if (!rawServers) continue;

    for (const [name, value] of Object.entries(rawServers)) {
      if (seenNames.has(name) || !value || typeof value !== 'object' || Array.isArray(value)) {
        continue;
      }
      seenNames.add(name);
      servers.push(parseMcpServerEntry(name, value as Record<string, unknown>));
    }
  }

  if (servers.length === 0 && pkgMeta.hasMcpDependency) {
    servers.push({
      name: pkgMeta.name,
      transport: 'stdio',
      command: 'node',
      args: [pkgMeta.mainEntry ?? 'dist/index.js'],
    });
  }

  return servers;
}

function resolveRef(
  schema: Record<string, unknown>,
  spec: Record<string, unknown>
): Record<string, unknown> {
  const ref = schema.$ref;
  if (typeof ref !== 'string' || !ref.startsWith('#/')) {
    return schema;
  }

  const parts = ref.slice(2).split('/');
  let current: unknown = spec;
  for (const part of parts) {
    if (current && typeof current === 'object' && !Array.isArray(current)) {
      current = (current as Record<string, unknown>)[part];
    } else {
      return schema;
    }
  }

  return current && typeof current === 'object' && !Array.isArray(current)
    ? (current as Record<string, unknown>)
    : schema;
}

function buildOpenApiInputSchema(
  operation: Record<string, unknown>,
  pathItem: Record<string, unknown>,
  spec: Record<string, unknown>
): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  const combinedParams = [
    ...(Array.isArray(pathItem.parameters) ? pathItem.parameters : []),
    ...(Array.isArray(operation.parameters) ? operation.parameters : []),
  ];

  for (const rawParam of combinedParams) {
    if (!rawParam || typeof rawParam !== 'object') continue;
    const param = resolveRef(rawParam as Record<string, unknown>, spec);
    const paramName = typeof param.name === 'string' ? param.name : null;
    if (!paramName) continue;

    const paramSchema =
      param.schema && typeof param.schema === 'object'
        ? resolveRef(param.schema as Record<string, unknown>, spec)
        : { type: typeof param.type === 'string' ? param.type : 'string' };

    properties[paramName] = {
      ...paramSchema,
      ...(typeof param.description === 'string' ? { description: param.description } : {}),
    };

    if (param.required === true && !required.includes(paramName)) {
      required.push(paramName);
    }
  }

  const requestBody = operation.requestBody;
  if (requestBody && typeof requestBody === 'object' && !Array.isArray(requestBody)) {
    const resolvedBody = resolveRef(requestBody as Record<string, unknown>, spec);
    const content = resolvedBody.content as Record<string, unknown> | undefined;
    const jsonContent = content?.['application/json'] as Record<string, unknown> | undefined;
    const rawBodySchema = jsonContent?.schema as Record<string, unknown> | undefined;

    if (rawBodySchema && typeof rawBodySchema === 'object') {
      const bodySchema = resolveRef(rawBodySchema, spec);
      if (
        bodySchema.properties &&
        typeof bodySchema.properties === 'object' &&
        !Array.isArray(bodySchema.properties)
      ) {
        for (const [propName, propSchema] of Object.entries(
          bodySchema.properties as Record<string, unknown>
        )) {
          properties[propName] =
            propSchema && typeof propSchema === 'object'
              ? resolveRef(propSchema as Record<string, unknown>, spec)
              : propSchema;
        }
        if (Array.isArray(bodySchema.required)) {
          for (const req of bodySchema.required) {
            if (typeof req === 'string' && !required.includes(req)) {
              required.push(req);
            }
          }
        }
      } else {
        properties.body = bodySchema;
        if (resolvedBody.required === true && !required.includes('body')) {
          required.push('body');
        }
      }
    }
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

async function parseOpenApiSpecs(repoPath: string): Promise<{
  tools: ToolDefinition[];
  specDescription?: string;
}> {
  const candidateNames = [
    'openapi.json',
    'swagger.json',
    'openapi.yaml',
    'openapi.yml',
    'swagger.yaml',
    'swagger.yml',
  ];
  const searchDirs = ['', 'docs', 'api', 'spec', 'specs', 'src'];

  const tools: ToolDefinition[] = [];
  let specDescription: string | undefined;

  for (const dir of searchDirs) {
    for (const fileName of candidateNames) {
      const fullPath = dir ? path.join(repoPath, dir, fileName) : path.join(repoPath, fileName);
      if (!(await fileExists(fullPath))) continue;

      try {
        const raw = await fs.readFile(fullPath, 'utf8');
        const parsed: unknown = fileName.endsWith('.json') ? JSON.parse(raw) : parseYaml(raw);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;

        const spec = parsed as Record<string, unknown>;
        if (!spec.paths || typeof spec.paths !== 'object' || Array.isArray(spec.paths)) continue;

        const info = spec.info as Record<string, unknown> | undefined;
        if (!specDescription && typeof info?.description === 'string') {
          specDescription = info.description;
        }

        for (const [routePath, rawPathItem] of Object.entries(
          spec.paths as Record<string, unknown>
        )) {
          if (!rawPathItem || typeof rawPathItem !== 'object' || Array.isArray(rawPathItem)) {
            continue;
          }
          const pathItem = rawPathItem as Record<string, unknown>;

          for (const method of HTTP_METHODS) {
            const rawOp = pathItem[method];
            if (!rawOp || typeof rawOp !== 'object' || Array.isArray(rawOp)) continue;

            const op = rawOp as Record<string, unknown>;
            const name =
              typeof op.operationId === 'string' && op.operationId.trim()
                ? sanitizeToolName(op.operationId)
                : routeToToolName(method, routePath);

            const description =
              (typeof op.summary === 'string' && op.summary.trim() ? op.summary.trim() : '') ||
              (typeof op.description === 'string' && op.description.trim()
                ? op.description.trim()
                : '') ||
              `${method.toUpperCase()} ${routePath}`;

            tools.push({
              name,
              description,
              riskLevel: classifyMethodRisk(method),
              inputSchema: buildOpenApiInputSchema(op, pathItem, spec),
              source: {
                type: 'openapi',
                endpoint: `${method.toUpperCase()} ${routePath}`,
              },
            });
          }
        }
      } catch {
        // Skip malformed spec files gracefully
      }
    }
  }

  return { tools, specDescription };
}

async function collectSourceFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return results;
  }

  for (const entry of entries) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await collectSourceFiles(fullPath)));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (['.ts', '.js', '.mts', '.mjs', '.cts', '.cjs', '.py', '.go'].includes(ext)) {
        results.push(fullPath);
      }
    }
  }
  return results;
}

function buildRouteInputSchema(routePath: string, method: HttpMethod): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  const paramMatches = routePath.matchAll(/(?::([a-zA-Z0-9_]+)|\{([a-zA-Z0-9_]+)\})/g);
  for (const match of paramMatches) {
    const paramName = match[1] ?? match[2];
    if (paramName && !properties[paramName]) {
      properties[paramName] = {
        type: 'string',
        description: `Path parameter ${paramName}`,
      };
      required.push(paramName);
    }
  }

  if (method === 'post' || method === 'put' || method === 'patch') {
    properties.body = {
      type: 'object',
      description: 'JSON request body',
    };
  }

  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

function extractNextAppRouterPath(filePath: string, repoPath: string): string | null {
  const rel = path.relative(repoPath, filePath).replace(/\\/g, '/');
  const match = rel.match(/^(?:src\/)?app\/(.+)\/route\.(?:[cm]?[jt]s)$/);
  if (!match) {
    return null;
  }
  const segments = match[1]
    .split('/')
    .filter((seg) => !(seg.startsWith('(') && seg.endsWith(')')))
    .map((seg) => {
      const catchAll = seg.match(/^\[\[?\.\.\.([^\]]+)\]\]?$/);
      if (catchAll) return `:${catchAll[1]}`;
      const dynamic = seg.match(/^\[([^\]]+)\]$/);
      if (dynamic) return `:${dynamic[1]}`;
      return seg;
    });
  return `/${segments.join('/')}`;
}

function normalizeFlaskPath(rawPath: string): string {
  return rawPath.replace(/<(?:[a-zA-Z_][a-zA-Z0-9_]*:)?([a-zA-Z_][a-zA-Z0-9_]*)>/g, '{$1}');
}

function scanSourceContent(
  filePath: string,
  content: string,
  repoPath: string = '',
): ToolDefinition[] {
  const tools: ToolDefinition[] = [];
  const ext = path.extname(filePath).toLowerCase();

  if (ext === '.py') {
    const fastApiRegex =
      /@(?:app|router|api_router|bp|blueprint)\s*\.\s*(get|post|put|patch|delete|head)\s*\(\s*(['"])([^'"]+)\2/gim;
    for (const match of content.matchAll(fastApiRegex)) {
      const method = match[1].toLowerCase() as HttpMethod;
      const routePath = normalizeFlaskPath(match[3]);
      const afterDecorator = content.slice(
        (match.index ?? 0) + match[0].length,
        (match.index ?? 0) + match[0].length + 300,
      );
      const defMatch = afterDecorator.match(/(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);
      const name = defMatch ? sanitizeToolName(defMatch[1]) : routeToToolName(method, routePath);

      tools.push({
        name,
        description: `${method.toUpperCase()} ${routePath}`,
        riskLevel: classifyMethodRisk(method),
        inputSchema: buildRouteInputSchema(routePath, method),
        source: {
          type: 'custom',
          endpoint: `${method.toUpperCase()} ${routePath}`,
        },
      });
    }

    const flaskRouteRegex =
      /@[a-zA-Z_][a-zA-Z0-9_]*\s*\.\s*route\s*\(\s*(['"])([^'"]+)\1([^)]*)\)/gim;
    for (const match of content.matchAll(flaskRouteRegex)) {
      const routePath = normalizeFlaskPath(match[2]);
      const argsTail = match[3] ?? '';
      const methodsMatch = argsTail.match(/methods\s*=\s*[\[(]([^\])]+)[\])]/i);
      const parsedMethods: HttpMethod[] = methodsMatch
        ? Array.from(methodsMatch[1].matchAll(/['"]([a-zA-Z]+)['"]/g))
            .map((m) => m[1].toLowerCase() as HttpMethod)
            .filter((m) => (HTTP_METHODS as readonly string[]).includes(m))
        : ['get'];
      const methods = parsedMethods.length > 0 ? parsedMethods : (['get'] as HttpMethod[]);

      const afterDecorator = content.slice(
        (match.index ?? 0) + match[0].length,
        (match.index ?? 0) + match[0].length + 300,
      );
      const defMatch = afterDecorator.match(/(?:async\s+)?def\s+([a-zA-Z_][a-zA-Z0-9_]*)\s*\(/);

      for (const method of methods) {
        const name =
          defMatch && methods.length === 1
            ? sanitizeToolName(defMatch[1])
            : routeToToolName(method, routePath);
        tools.push({
          name,
          description: `${method.toUpperCase()} ${routePath}`,
          riskLevel: classifyMethodRisk(method),
          inputSchema: buildRouteInputSchema(routePath, method),
          source: {
            type: 'custom',
            endpoint: `${method.toUpperCase()} ${routePath}`,
          },
        });
      }
    }

    return tools;
  }

  if (ext === '.go') {
    const goRouterRegex =
      /\.\s*(GET|POST|PUT|PATCH|DELETE|HEAD|Get|Post|Put|Patch|Delete|Head)\s*\(\s*"([^"]+)"/g;
    for (const match of content.matchAll(goRouterRegex)) {
      const method = match[1].toLowerCase() as HttpMethod;
      const routePath = match[2];
      tools.push({
        name: routeToToolName(method, routePath),
        description: `${method.toUpperCase()} ${routePath}`,
        riskLevel: classifyMethodRisk(method),
        inputSchema: buildRouteInputSchema(routePath, method),
        source: {
          type: 'custom',
          endpoint: `${method.toUpperCase()} ${routePath}`,
        },
      });
    }

    const goHttpRegex = /\.\s*HandleFunc\s*\(\s*"(?:(GET|POST|PUT|PATCH|DELETE|HEAD)\s+)?([^"]+)"/g;
    for (const match of content.matchAll(goHttpRegex)) {
      const method = (match[1] ?? 'GET').toLowerCase() as HttpMethod;
      const routePath = match[2];
      tools.push({
        name: routeToToolName(method, routePath),
        description: `${method.toUpperCase()} ${routePath}`,
        riskLevel: classifyMethodRisk(method),
        inputSchema: buildRouteInputSchema(routePath, method),
        source: {
          type: 'custom',
          endpoint: `${method.toUpperCase()} ${routePath}`,
        },
      });
    }

    return tools;
  }

  const nextRoutePath = repoPath ? extractNextAppRouterPath(filePath, repoPath) : null;
  if (nextRoutePath) {
    const nextExportRegex =
      /export\s+(?:async\s+function|function|const|let)\s+(GET|POST|PUT|PATCH|DELETE|HEAD)\b/g;
    for (const match of content.matchAll(nextExportRegex)) {
      const method = match[1].toLowerCase() as HttpMethod;
      tools.push({
        name: routeToToolName(method, nextRoutePath),
        description: `${method.toUpperCase()} ${nextRoutePath}`,
        riskLevel: classifyMethodRisk(method),
        inputSchema: buildRouteInputSchema(nextRoutePath, method),
        source: {
          type: 'custom',
          endpoint: `${method.toUpperCase()} ${nextRoutePath}`,
        },
      });
    }
  }

  const jsRouteRegex =
    /(?:^|[^\w$.])(?:app|router|server|fastify)\s*\.\s*(get|post|put|patch|delete|head)\s*(?:<[^>]*>)?\s*\(\s*(['"`])([^'"`]+)\2/gim;
  for (const match of content.matchAll(jsRouteRegex)) {
    const method = match[1].toLowerCase() as HttpMethod;
    const routePath = match[3];
    tools.push({
      name: routeToToolName(method, routePath),
      description: `${method.toUpperCase()} ${routePath}`,
      riskLevel: classifyMethodRisk(method),
      inputSchema: buildRouteInputSchema(routePath, method),
      source: {
        type: 'custom',
        endpoint: `${method.toUpperCase()} ${routePath}`,
      },
    });
  }

  return tools;
}

function deduplicateTools(tools: ToolDefinition[]): ToolDefinition[] {
  const byEndpoint = new Map<string, ToolDefinition>();
  const usedNames = new Set<string>();
  const result: ToolDefinition[] = [];

  for (const tool of tools) {
    const endpoint = tool.source.endpoint;
    if (endpoint) {
      const [method, ...rest] = endpoint.split(' ');
      const key = normalizeEndpointKey(method, rest.join(' '));
      if (byEndpoint.has(key)) {
        continue;
      }
      byEndpoint.set(key, tool);
    }

    let finalName = tool.name;
    let suffix = 2;
    while (usedNames.has(finalName)) {
      finalName = `${tool.name}_${suffix++}`;
    }
    usedNames.add(finalName);

    result.push(finalName === tool.name ? tool : { ...tool, name: finalName });
  }

  return result;
}

/**
 * Scans a repository for existing MCP configs, OpenAPI/Swagger specs, and
 * Express/Fastify/FastAPI HTTP routes, returning a normalized AppManifest.
 */
export async function scanRepository(repoPath: string): Promise<AppManifest> {
  const resolvedRoot = path.resolve(repoPath);
  const pkgMeta = await readPackageMetadata(resolvedRoot);
  const mcpServers = await detectMcpServers(resolvedRoot, pkgMeta);
  const { tools: openApiTools, specDescription } = await parseOpenApiSpecs(resolvedRoot);

  const sourceFiles = await collectSourceFiles(resolvedRoot);
  const routeTools: ToolDefinition[] = [];
  for (const file of sourceFiles) {
    try {
      const content = await fs.readFile(file, 'utf8');
      routeTools.push(...scanSourceContent(file, content, resolvedRoot));
    } catch {
      // Ignore unreadable files
    }
  }

  const tools = deduplicateTools([...openApiTools, ...routeTools]);

  return {
    name: pkgMeta.name,
    version: pkgMeta.version,
    ...(pkgMeta.description ?? specDescription
      ? { description: pkgMeta.description ?? specDescription }
      : {}),
    voice: {
      provider: 'openai-realtime',
      model: 'gpt-4o-realtime-preview',
      voice: 'alloy',
    },
    policy: {
      mode: 'read-only',
      toolRules: {},
    },
    mcpServers,
    tools,
  };
}
