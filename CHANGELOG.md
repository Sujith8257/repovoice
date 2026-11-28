# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- `voice-mcp serve` stdio MCP server command for Claude Desktop, Cursor, and Antigravity
- ElevenLabs voice provider adapter and `--template elevenlabs` / `--template groq-elevenlabs` CLI templates
- Next.js App Router, Flask, and Go (`net/http`, Gin, Echo, Chi) route scanning in `@voice-infra-mcp/mcp-generator`
- `examples/voice-web/` browser WebSocket voice UI example
- GitHub Actions CI workflow (`.github/workflows/ci.yml`)

## [0.1.0] - 2026-11-28

### Added
- `@voice-infra-mcp/core`: Shared Zod schemas and TypeScript types (ToolRiskLevel, PolicyConfig, VoiceProviderConfig, AppManifest, GatewayConfig)
- `@voice-infra-mcp/mcp-generator`: Repository scanner (OpenAPI, Express/Fastify/FastAPI routes, existing MCP detection) and MCP server generator (generate + upgrade modes)
- `@voice-infra-mcp/gateway`: Policy engine (read-only/read-write/custom modes, confirmation tokens, JSONL audit log) and Fastify gateway server
- `@voice-infra-mcp/voice-runtime`: VoiceAdapter interface, OpenAI Realtime adapter, Modular STT→LLM→TTS pipeline adapter, WebSocket session server
- `@voice-infra-mcp/cli`: `voice-mcp init / dev / policy` CLI commands
- `@voice-infra-mcp/sdk-ts`: Isomorphic TypeScript/Node.js WebSocket client
- `voice-infra-mcp` (Python): Async Python WebSocket client with typed events
