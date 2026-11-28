import type { AppManifest, ToolDefinition } from '@voice-infra-mcp/core';

export interface HttpToolExecutorOptions {
  targetUrl?: string;
  headers?: Record<string, string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface HttpToolExecutionResult {
  ok: boolean;
  status: number;
  data: unknown;
}

function parseEndpoint(tool: ToolDefinition): {
  method: string;
  routePath: string;
} {
  const endpoint = tool.source.endpoint ?? '';
  const spaceIdx = endpoint.indexOf(' ');
  if (spaceIdx > 0) {
    return {
      method: endpoint.slice(0, spaceIdx).toUpperCase(),
      routePath: endpoint.slice(spaceIdx + 1).trim(),
    };
  }
  const fallbackMethod =
    tool.riskLevel === 'read'
      ? 'GET'
      : tool.riskLevel === 'destructive'
        ? 'DELETE'
        : 'POST';
  return {
    method: fallbackMethod,
    routePath: endpoint.startsWith('/') ? endpoint : `/${tool.name}`,
  };
}

/**
 * Builds a gateway ToolExecutor that proxies tool invocations over HTTP to the
 * target application using endpoint metadata from the AppManifest.
 */
export function createHttpToolExecutor(
  manifest: AppManifest,
  options: HttpToolExecutorOptions = {},
): (toolName: string, args: Record<string, unknown>) => Promise<HttpToolExecutionResult> {
  const baseUrl =
    options.targetUrl ??
    process.env.TARGET_APP_URL ??
    'http://127.0.0.1:3000';
  const fetchImpl = options.fetchImpl ?? fetch;
  const toolsByName = new Map(manifest.tools.map((tool) => [tool.name, tool]));

  const defaultHeaders: Record<string, string> = { ...options.headers };
  if (!defaultHeaders.authorization && !defaultHeaders.Authorization) {
    const token = process.env.TARGET_APP_TOKEN;
    if (token) {
      defaultHeaders.Authorization = `Bearer ${token}`;
    }
  }

  return async (toolName: string, args: Record<string, unknown>) => {
    const tool = toolsByName.get(toolName);
    if (!tool) {
      throw new Error(`Unknown tool: ${toolName}`);
    }

    const { method, routePath } = parseEndpoint(tool);
    const pathParamKeys = new Set<string>();
    const resolvedPath = routePath.replace(
      /(?::([a-zA-Z0-9_]+)|\{([a-zA-Z0-9_]+)\})/g,
      (_match, colonKey: string | undefined, braceKey: string | undefined) => {
        const key = colonKey ?? braceKey ?? '';
        pathParamKeys.add(key);
        const value = args[key];
        if (value === undefined || value === null || value === '') {
          throw new Error(`Missing required path parameter: ${key}`);
        }
        return encodeURIComponent(String(value));
      },
    );

    const parsedBase = new URL(baseUrl);
    const basePath = parsedBase.pathname.replace(/\/+$/, '');
    const relPath = resolvedPath.startsWith('/') ? resolvedPath : `/${resolvedPath}`;
    parsedBase.pathname = `${basePath}${relPath}`;
    const url = parsedBase;
    const remaining: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(args)) {
      if (!pathParamKeys.has(key) && value !== undefined) {
        remaining[key] = value;
      }
    }

    const hasBody = method !== 'GET' && method !== 'HEAD';
    if (!hasBody) {
      for (const [key, value] of Object.entries(remaining)) {
        url.searchParams.set(key, String(value));
      }
    }

    const headers: Record<string, string> = { ...defaultHeaders };
    const hasRemaining = Object.keys(remaining).length > 0;
    let body: string | undefined;
    if (hasBody && hasRemaining) {
      headers['content-type'] = 'application/json';
      const bodyPayload =
        'body' in remaining && Object.keys(remaining).length === 1
          ? remaining.body
          : remaining;
      body = JSON.stringify(bodyPayload);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 30_000);
    timer.unref?.();
    let response: Response;
    try {
      response = await fetchImpl(url.toString(), {
        method,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        body,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const contentType = response.headers.get('content-type') ?? '';
    const data =
      contentType.includes('application/json') || contentType.includes('+json')
        ? await response.json().catch(() => null)
        : await response.text();

    return {
      ok: response.ok,
      status: response.status,
      data,
    };
  };
}
