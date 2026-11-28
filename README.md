# repovoice

> **@voice-infra-mcp** — Connect any application to a voice agent in minutes.

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![npm workspaces](https://img.shields.io/badge/npm-workspaces-blue.svg)](https://docs.npmjs.com/cli/v8/using-npm/workspaces)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.x-blue.svg)](https://www.typescriptlang.org/)

A standalone, local-first, open-source infrastructure layer that lets any developer connect a voice agent to any application repository — without manually building MCP servers, audio pipelines, or access-control guardrails.

---

## How it works

```
Client App (TS / Python SDK)
        │  WebSocket /v1/voice/session
        ▼
Pluggable Voice Runtime          ← OpenAI Realtime, ElevenLabs,
        │                           or Modular (Whisper → LLM → TTS)
        │                           (Gemini Live schema-defined / planned)
        │  POST /tools/call
        ▼
MCP Gateway & Policy Engine      ← read / write / destructive tags
        │                           confirmation tokens, audit log
        │  Generated MCP server
        ▼
Your Application (HTTP API / DB / Functions)
```

---

## Packages

| Package | Description |
|---|---|
| [`@voice-infra-mcp/core`](packages/core) | Shared Zod schemas + TypeScript types |
| [`@voice-infra-mcp/mcp-generator`](packages/mcp-generator) | Repo scanner & MCP server generator |
| [`@voice-infra-mcp/gateway`](packages/gateway) | Policy engine + Fastify MCP gateway |
| [`@voice-infra-mcp/voice-runtime`](packages/voice-runtime) | Pluggable voice session server |
| [`@voice-infra-mcp/cli`](packages/cli) | `voice-mcp` CLI (`init / dev / serve / policy`) |
| [`@voice-infra-mcp/sdk-ts`](packages/sdk-ts) | TypeScript/Node WebSocket client |
| [`voice-infra-mcp`](packages/sdk-python) | Python async WebSocket client |

---

## Quick Start

```bash
# In any repo — scan routes (OpenAPI, Express, Fastify, Next.js App Router, FastAPI, Flask, Go),
# generate MCP server, write policy + config
npx @voice-infra-mcp/cli init .
# Optional provider templates: --template groq-elevenlabs | elevenlabs

# Edit voice-mcp.config.yaml → point to your LLM/STT/TTS endpoints

# Start the full voice stack (gateway :4101, voice session WS :4100)
# Point --target-url (or TARGET_APP_URL) at your running app; set TARGET_APP_TOKEN for Bearer auth
npx @voice-infra-mcp/cli dev --target-url http://127.0.0.1:3000

# Or start a policy-enforced stdio MCP server for Claude Desktop / Cursor / Antigravity
npx @voice-infra-mcp/cli serve --target-url http://127.0.0.1:3000
```

### Try with the Included Todo Example

```bash
node examples/todo-app/server.mjs
npx @voice-infra-mcp/cli init examples/todo-app
npx @voice-infra-mcp/cli dev --dir examples/todo-app --target-url http://127.0.0.1:3000
# Open examples/voice-web/index.html in your browser to test the WebSocket voice UI
```

### TypeScript client

```ts
import { VoiceAgentClient } from '@voice-infra-mcp/sdk-ts';

const client = new VoiceAgentClient({ url: 'ws://localhost:4100/v1/voice/session' });
await client.connect();

client.on('transcript', (e) => console.log('User said:', e.text));
client.on('audio',      (e) => playAudio(e.chunk));
client.on('confirmation_required', async (e) => {
  const approved = await askUser(`Allow "${e.tool}"?`);
  client.confirmToolCall(e.callId, e.confirmationToken, approved);
});

client.sendText('List all todos');
```

### Python client

```python
from voice_infra_mcp import VoiceAgentClient

async with VoiceAgentClient('ws://localhost:4100/v1/voice/session') as c:
    await c.send_text('List all todos')
    async for event in c:
        print(event)
```

---

## Access Control

The gateway auto-tags every tool:

| HTTP Method | Risk Level | `read-only` (default) | `read-write` |
|---|---|---|---|
| GET / HEAD | `read` | ✅ Allowed | ✅ Allowed |
| POST / PUT / PATCH | `write` | 🚫 Denied | ⚠️ Confirm |
| DELETE | `destructive` | 🚫 Denied | 🚫 Denied |

Edit `voice-mcp.policy.yaml` to change modes or override specific tools:

```yaml
mode: read-write        # read-only | read-write | custom
toolRules:
  delete_todo: confirm  # allow | deny | confirm
```

---

## Development

```bash
# Install dependencies
npm install

# Build all packages
npm run build

# Run all tests (37 TS + 12 Python)
npm run test
cd packages/sdk-python && pip install -e ".[dev]" && pytest -v

# Type-check
npm run typecheck
```

---

## Architecture

See [`packages/core/src/types.ts`](packages/core/src/types.ts) for shared schemas and [`packages/gateway/src/policy-engine.ts`](packages/gateway/src/policy-engine.ts) for policy enforcement details.

---

## Contributing

Pull requests are welcome! Please open an issue first for major changes.

## License

MIT © [Sujith8257](https://github.com/Sujith8257)
