import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AppManifestSchema } from '@voice-infra-mcp/core';
import { scanRepository } from '../src/index.js';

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

describe('scanRepository', () => {
  it('scans an Express app and classifies HTTP routes into ToolRiskLevel', async () => {
    const repo = await makeTempDir('voice-mcp-express-');
    await fs.writeFile(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'express-demo', version: '1.2.0', dependencies: { express: '^4.19.0' } })
    );
    await fs.mkdir(path.join(repo, 'src'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'app.ts'),
      `
        import express from 'express';
        const app = express();
        app.get('/users/:id', (_req, res) => res.json({}));
        app.post('/users', (_req, res) => res.json({}));
        app.patch('/users/:id', (_req, res) => res.json({}));
        app.delete('/users/:id', (_req, res) => res.status(204).end());
      `
    );

    const manifest = await scanRepository(repo);
    expect(() => AppManifestSchema.parse(manifest)).not.toThrow();
    expect(manifest.name).toBe('express-demo');
    expect(manifest.version).toBe('1.2.0');
    expect(manifest.mcpServers).toEqual([]);

    const byEndpoint = new Map(manifest.tools.map((t) => [t.source.endpoint, t]));
    expect(byEndpoint.get('GET /users/:id')?.riskLevel).toBe('read');
    expect(byEndpoint.get('POST /users')?.riskLevel).toBe('write');
    expect(byEndpoint.get('PATCH /users/:id')?.riskLevel).toBe('write');
    expect(byEndpoint.get('DELETE /users/:id')?.riskLevel).toBe('destructive');

    const getUser = byEndpoint.get('GET /users/:id');
    expect(getUser?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
    });
  });

  it('parses OpenAPI JSON specs with parameters, requestBody, and $ref', async () => {
    const repo = await makeTempDir('voice-mcp-openapi-');
    const spec = {
      openapi: '3.0.3',
      info: { title: 'Orders API', version: '1.0.0', description: 'Order service' },
      components: {
        schemas: {
          CreateOrder: {
            type: 'object',
            required: ['sku'],
            properties: {
              sku: { type: 'string', description: 'Product SKU' },
              quantity: { type: 'integer' },
            },
          },
        },
      },
      paths: {
        '/orders/{orderId}': {
          get: {
            operationId: 'getOrder',
            summary: 'Fetch an order by ID',
            parameters: [
              { name: 'orderId', in: 'path', required: true, schema: { type: 'string' } },
            ],
          },
          delete: {
            operationId: 'cancelOrder',
            summary: 'Cancel an order',
            parameters: [
              { name: 'orderId', in: 'path', required: true, schema: { type: 'string' } },
            ],
          },
        },
        '/orders': {
          post: {
            operationId: 'createOrder',
            summary: 'Create a new order',
            requestBody: {
              required: true,
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/CreateOrder' },
                },
              },
            },
          },
        },
      },
    };
    await fs.writeFile(path.join(repo, 'openapi.json'), JSON.stringify(spec, null, 2));

    const manifest = await scanRepository(repo);
    expect(manifest.description).toBe('Order service');
    expect(manifest.tools).toHaveLength(3);

    const getOrder = manifest.tools.find((t) => t.name === 'getOrder');
    expect(getOrder?.riskLevel).toBe('read');
    expect(getOrder?.source.type).toBe('openapi');
    expect(getOrder?.inputSchema).toMatchObject({
      type: 'object',
      properties: { orderId: { type: 'string' } },
      required: ['orderId'],
    });

    const createOrder = manifest.tools.find((t) => t.name === 'createOrder');
    expect(createOrder?.riskLevel).toBe('write');
    expect(createOrder?.inputSchema).toMatchObject({
      type: 'object',
      properties: {
        sku: { type: 'string', description: 'Product SKU' },
        quantity: { type: 'integer' },
      },
      required: ['sku'],
    });

    const cancelOrder = manifest.tools.find((t) => t.name === 'cancelOrder');
    expect(cancelOrder?.riskLevel).toBe('destructive');
  });

  it('parses basic YAML OpenAPI specs and FastAPI decorators', async () => {
    const repo = await makeTempDir('voice-mcp-fastapi-');
    await fs.writeFile(
      path.join(repo, 'openapi.yaml'),
      `openapi: "3.0.0"
info:
  title: Inventory
  version: "0.1.0"
paths:
  /health:
    head:
      operationId: headHealth
      summary: Health check
`
    );
    await fs.writeFile(
      path.join(repo, 'main.py'),
      `
from fastapi import FastAPI
app = FastAPI()

@app.get("/items/{item_id}")
async def read_item(item_id: str):
    return {"item_id": item_id}

@app.post("/items")
def create_item():
    return {}
`
    );

    const manifest = await scanRepository(repo);
    const headHealth = manifest.tools.find((t) => t.name === 'headHealth');
    expect(headHealth?.riskLevel).toBe('read');

    const readItem = manifest.tools.find((t) => t.name === 'read_item');
    expect(readItem?.riskLevel).toBe('read');
    expect(readItem?.source.endpoint).toBe('GET /items/{item_id}');

    const createItem = manifest.tools.find((t) => t.name === 'create_item');
    expect(createItem?.riskLevel).toBe('write');
  });

  it('detects existing MCP configs and package.json SDK dependencies', async () => {
    const repo = await makeTempDir('voice-mcp-existing-');
    await fs.writeFile(
      path.join(repo, 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          billing: {
            command: 'node',
            args: ['dist/mcp.js'],
          },
        },
      })
    );
    await fs.mkdir(path.join(repo, '.cursor'), { recursive: true });
    await fs.writeFile(
      path.join(repo, '.cursor', 'mcp.json'),
      JSON.stringify({
        mcpServers: {
          remoteDocs: {
            url: 'https://example.com/mcp',
          },
        },
      })
    );

    const manifest = await scanRepository(repo);
    expect(manifest.mcpServers).toHaveLength(2);
    expect(manifest.mcpServers[0]).toMatchObject({
      name: 'billing',
      transport: 'stdio',
      command: 'node',
      args: ['dist/mcp.js'],
    });
    expect(manifest.mcpServers[1]).toMatchObject({
      name: 'remoteDocs',
      transport: 'streamable-http',
      url: 'https://example.com/mcp',
    });

    const sdkRepo = await makeTempDir('voice-mcp-sdk-dep-');
    await fs.writeFile(
      path.join(sdkRepo, 'package.json'),
      JSON.stringify({
        name: 'sdk-only-app',
        dependencies: { '@modelcontextprotocol/sdk': '^1.12.0' },
      })
    );
    const sdkManifest = await scanRepository(sdkRepo);
    expect(sdkManifest.mcpServers).toHaveLength(1);
    expect(sdkManifest.mcpServers[0].name).toBe('sdk-only-app');
  });

  it('scans Next.js App Router, Flask, and Go routes', async () => {
    const repo = await makeTempDir('voice-mcp-multi-fw-');

    await fs.mkdir(path.join(repo, 'src', 'app', 'api', 'todos', '[id]'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'src', 'app', 'api', 'todos', '[id]', 'route.ts'),
      `
        export async function GET() { return Response.json({}); }
        export const DELETE = async () => Response.json({});
      `,
    );

    await fs.writeFile(
      path.join(repo, 'app.py'),
      `
        from flask import Flask
        app = Flask(__name__)

        @app.route('/items/<int:item_id>', methods=['GET', 'PATCH'])
        def handle_item(item_id):
            return {}
      `,
    );

    await fs.writeFile(
      path.join(repo, 'main.go'),
      `
        package main
        func main() {
          r.GET("/health", health)
          r.POST("/orders", createOrder)
          http.HandleFunc("DELETE /orders/{id}", deleteOrder)
        }
      `,
    );

    const manifest = await scanRepository(repo);
    const byEndpoint = new Map(manifest.tools.map((t) => [t.source.endpoint, t]));

    expect(byEndpoint.get('GET /api/todos/:id')?.riskLevel).toBe('read');
    expect(byEndpoint.get('DELETE /api/todos/:id')?.riskLevel).toBe('destructive');
    expect(byEndpoint.get('GET /items/{item_id}')?.riskLevel).toBe('read');
    expect(byEndpoint.get('PATCH /items/{item_id}')?.riskLevel).toBe('write');
    expect(byEndpoint.get('GET /health')?.riskLevel).toBe('read');
    expect(byEndpoint.get('POST /orders')?.riskLevel).toBe('write');
    expect(byEndpoint.get('DELETE /orders/{id}')?.riskLevel).toBe('destructive');
  });

  it('handles RFC 6901 $ref, circular refs, allOf, Swagger 2.0, comments, Next.js root/slots, Flask nested parens, Express prefixes, and Python MCP', async () => {
    const repo = await makeTempDir('voice-mcp-edge-');

    await fs.writeFile(path.join(repo, 'requirements.txt'), 'mcp>=1.0.0\nflask\n');
    await fs.writeFile(
      path.join(repo, 'swagger.json'),
      JSON.stringify({
        swagger: '2.0',
        basePath: '/v2',
        paths: {
          '/items': {
            post: {
              operationId: 'createItemV2',
              parameters: [
                {
                  name: 'body',
                  in: 'body',
                  required: true,
                  schema: { $ref: '#/definitions/Item~1Input' },
                },
              ],
            },
          },
          '/nodes': {
            get: {
              operationId: 'getNodes',
              parameters: [
                { name: 'filter', in: 'query', schema: { $ref: '#/definitions/Node' } },
              ],
            },
          },
        },
        definitions: {
          'Item/Input': {
            allOf: [
              { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'] },
              { type: 'object', properties: { name: { type: 'string' } } },
            ],
          },
          Node: {
            type: 'object',
            properties: {
              child: { $ref: '#/definitions/Node' },
            },
          },
        },
      })
    );

    await fs.mkdir(path.join(repo, 'app', '@modal'), { recursive: true });
    await fs.writeFile(
      path.join(repo, 'app', 'route.ts'),
      `export async function GET() { return Response.json({}); }\n`
    );
    await fs.writeFile(
      path.join(repo, 'app', '@modal', 'route.ts'),
      `export async function POST() { return Response.json({}); }\n`
    );

    await fs.writeFile(
      path.join(repo, 'app.py'),
      `
# @app.get("/ignored-comment")
"""
@app.post("/ignored-docstring")
"""
@app.route("/nested", methods=tuple(["PUT"]))
def update_nested():
    pass
`
    );

    await fs.writeFile(
      path.join(repo, 'express.ts'),
      `
// app.get('/ignored', () => {})
app.use('/api/v1', router);
router.get('/health', () => {});
`
    );

    await fs.mkdir(path.join(repo, 'vendor'), { recursive: true });
    await fs.writeFile(path.join(repo, 'vendor', 'lib.go'), `r.GET("/vendor-ignored", h)`);
    await fs.writeFile(path.join(repo, 'express.test.ts'), `app.get('/test-ignored', () => {})`);

    const manifest = await scanRepository(repo);

    expect(manifest.mcpServers[0]).toMatchObject({
      transport: 'stdio',
      command: 'python',
    });

    const createItemV2 = manifest.tools.find((t) => t.name === 'createItemV2');
    expect(createItemV2?.source.endpoint).toBe('POST /v2/items');
    expect(createItemV2?.inputSchema.properties).toHaveProperty('id');
    expect(createItemV2?.inputSchema.properties).toHaveProperty('name');

    expect(manifest.tools.some((t) => t.name === 'getNodes')).toBe(true);
    expect(manifest.tools.some((t) => t.source.endpoint === 'GET /')).toBe(true);
    expect(manifest.tools.some((t) => t.source.endpoint === 'PUT /nested')).toBe(true);
    expect(manifest.tools.some((t) => t.source.endpoint === 'GET /api/v1/health')).toBe(true);
    expect(manifest.tools.some((t) => t.source.endpoint?.includes('ignored'))).toBe(false);
  });
});
