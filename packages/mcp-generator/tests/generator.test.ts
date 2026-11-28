import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppManifest } from '@voice-infra-mcp/core';
import { generateMcpServer, scanRepository } from '../src/index.js';

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))
  );
});

describe('generateMcpServer', () => {
  it('emits .voice-mcp/server.ts in generate mode when no existing MCP server is detected', async () => {
    const repo = await makeTempDir('voice-mcp-gen-');
    await fs.writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'shop-api', version: '0.2.0' })
    );
    await fs.writeFile(
      path.join(repo, 'server.ts'),
      `
        app.get('/products/:id', () => {});
        app.post('/products', () => {});
      `
    );

    const manifest = await scanRepository(repo);
    const result = await generateMcpServer(manifest, repo);

    expect(result.mode).toBe('generated');
    expect(result.files).toEqual([path.join(repo, '.voice-mcp', 'server.ts')]);

    const generated = await fs.readFile(result.files[0], 'utf8');
    expect(generated).toContain("import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'");
    expect(generated).toContain(
      "import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'"
    );
    expect(generated).toContain('TARGET_APP_URL');
    expect(generated).toContain('fetch(url.toString()');
    expect(generated).toContain('"get_products_id"');
    expect(generated).toContain('"post_products"');
    expect(generated).toContain('z.string()');
  });

  it('emits .voice-mcp/augment.ts in upgrade mode when an existing MCP server is present', async () => {
    const outDir = await makeTempDir('voice-mcp-upgrade-');
    const manifest: AppManifest = {
      name: 'existing-mcp-app',
      version: '1.0.0',
      voice: {
        provider: 'openai-realtime',
        model: 'gpt-4o-realtime-preview',
        voice: 'alloy',
      },
      policy: {
        mode: 'read-only',
        toolRules: {},
      },
      mcpServers: [
        {
          name: 'existing-server',
          transport: 'stdio',
          command: 'node',
          args: ['dist/mcp.js'],
        },
      ],
      tools: [
        {
          name: 'alreadyExposed',
          description: '',
          riskLevel: 'read',
          inputSchema: { type: 'object', properties: {} },
          source: { type: 'mcp', server: 'existing-server' },
        },
        {
          name: 'get_orders',
          description: 'List orders',
          riskLevel: 'read',
          inputSchema: { type: 'object', properties: {} },
          source: { type: 'openapi', endpoint: 'GET /orders' },
        },
      ],
    };

    const result = await generateMcpServer(manifest, outDir);

    expect(result.mode).toBe('upgraded');
    expect(result.files).toEqual([path.join(outDir, '.voice-mcp', 'augment.ts')]);

    const augmentCode = await fs.readFile(result.files[0], 'utf8');
    expect(augmentCode).toContain('existingMcpServers');
    expect(augmentCode).toContain('unexposedRoutes');
    expect(augmentCode).toContain('toolsMissingDescriptions');
    expect(augmentCode).toContain('"get_orders"');
    expect(augmentCode).toContain('"alreadyExposed"');
    expect(augmentCode).toContain('registerMissingTools');
  });

  it('hardens generated code against path traversal, SSRF, empty-body Content-Type, and upgrades Zod types', async () => {
    const outDir = await makeTempDir('voice-mcp-hardened-');
    const manifest: AppManifest = {
      name: 'hardened-app',
      version: '1.0.0',
      voice: { provider: 'openai-realtime', model: 'gpt-4o-realtime-preview', voice: 'alloy' },
      policy: { mode: 'read-only', toolRules: {} },
      mcpServers: [],
      tools: [
        {
          name: 'update_item',
          description: 'Update item',
          riskLevel: 'write',
          inputSchema: {
            type: 'object',
            properties: JSON.parse(
              JSON.stringify({
                id: { type: 'string' },
                count: { type: 'integer' },
                status: { type: 'string', enum: ['open', 'closed'] },
                tags: { type: 'array', items: { type: 'string' } },
                meta: { type: 'object', properties: { flag: { type: 'boolean' } }, required: ['flag'] },
              }).replace(/\}$/, ',"__proto__":{"type":"string"}}')
            ),
            required: ['id', 'count'],
          },
          source: { type: 'openapi', endpoint: 'POST /items/{id}' },
        },
      ],
    };

    const result = await generateMcpServer(manifest, outDir);
    const code = await fs.readFile(result.files[0], 'utf8');

    expect(code).toContain("process.env.TARGET_APP_URL ?? 'http://127.0.0.1:3000'");
    expect(code).toContain('path traversal is not allowed');
    expect(code).toContain('protocol-relative URLs are not allowed');
    expect(code).toContain('AbortSignal.timeout(30_000)');
    expect(code).toContain('if (hasPayload) {');
    expect(code).toContain('if (isEntrypoint)');
    expect(code).toContain('z.number().int()');
    expect(code).toContain('z.enum(["open", "closed"])');
    expect(code).toContain('z.array(z.string())');
    expect(code).toContain('"__proto__": z.string().optional()');
  });
});
