import http from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ToolDefinition } from '@voice-infra-mcp/core';
import { ModularPipelineAdapter } from '../src/adapters/modular-pipeline.js';

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

describe('ModularPipelineAdapter', () => {
  let server: http.Server;
  let baseUrl: string;
  let sttCalls = 0;

  const sampleTools: ToolDefinition[] = [
    {
      name: 'get_weather',
      description: 'Get weather for a city',
      riskLevel: 'read',
      inputSchema: {
        type: 'object',
        properties: { city: { type: 'string' } },
        required: ['city'],
      },
      source: { type: 'custom' },
    },
  ];

  beforeAll(async () => {
    server = http.createServer(async (req, res) => {
      const body = await readBody(req);

      if (req.method === 'POST' && req.url === '/v1/audio/transcriptions') {
        sttCalls += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ text: 'Check weather in Tokyo' }));
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/chat/completions') {
        const parsed = JSON.parse(body.toString('utf8')) as {
          messages: Array<{ role: string; content: string | null }>;
        };
        const hasToolResponse = parsed.messages.some((m) => m.role === 'tool');

        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (!hasToolResponse) {
          res.end(
            JSON.stringify({
              choices: [
                {
                  message: {
                    role: 'assistant',
                    content: null,
                    tool_calls: [
                      {
                        id: 'call_weather_1',
                        type: 'function',
                        function: {
                          name: 'get_weather',
                          arguments: JSON.stringify({ city: 'Tokyo' }),
                        },
                      },
                    ],
                  },
                },
              ],
            }),
          );
          return;
        }

        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: 'It is sunny in Tokyo.',
                },
              },
            ],
          }),
        );
        return;
      }

      if (req.method === 'POST' && req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'Content-Type': 'audio/mpeg' });
        res.end(Buffer.from('MOCK_MP3_BYTES'));
        return;
      }

      res.writeHead(404);
      res.end('Not found');
    });

    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === 'string') {
      throw new Error('Failed to bind mock server');
    }
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('handles sendText -> tool_call -> submitToolResult -> transcript & audio', async () => {
    const adapter = new ModularPipelineAdapter({
      provider: 'modular',
      stt: { provider: 'openai', baseUrl },
      llm: { provider: 'openai', model: 'gpt-4o-mini', baseUrl },
      tts: { provider: 'openai', model: 'tts-1', voice: 'alloy', baseUrl },
    });

    const transcripts: Array<{ role: string; text: string }> = [];
    const audios: Buffer[] = [];
    const toolCalls: Array<{ callId: string; name: string; arguments: Record<string, unknown> }> = [];
    let closed = false;

    adapter.on('transcript', (t) => transcripts.push({ role: t.role, text: t.text }));
    adapter.on('audio', (a) => audios.push(a.audio));
    adapter.on('tool_call', (tc) => toolCalls.push(tc));
    adapter.on('close', () => {
      closed = true;
    });

    await adapter.connect(sampleTools);
    await adapter.sendText('What is the weather in Tokyo?');

    expect(toolCalls).toEqual([
      {
        callId: 'call_weather_1',
        name: 'get_weather',
        arguments: { city: 'Tokyo' },
      },
    ]);

    await adapter.submitToolResult('call_weather_1', { forecast: 'sunny' });

    expect(transcripts).toEqual([
      { role: 'user', text: 'What is the weather in Tokyo?' },
      { role: 'assistant', text: 'It is sunny in Tokyo.' },
    ]);
    expect(audios).toHaveLength(1);
    expect(audios[0].toString('utf8')).toBe('MOCK_MP3_BYTES');

    await adapter.close();
    expect(closed).toBe(true);
  });

  it('handles sendAudio -> STT -> LLM -> tool_call -> TTS', async () => {
    const prevSttCalls = sttCalls;
    const adapter = new ModularPipelineAdapter({
      provider: 'modular',
      stt: { provider: 'whisper', baseUrl, language: 'en' },
      llm: { provider: 'llama-server', model: 'llama-3.1', baseUrl },
      tts: { provider: 'kokoro', baseUrl },
    });

    const transcripts: Array<{ role: string; text: string }> = [];
    const audios: Buffer[] = [];
    const toolCalls: Array<{ callId: string; name: string; arguments: Record<string, unknown> }> = [];

    adapter.on('transcript', (t) => transcripts.push({ role: t.role, text: t.text }));
    adapter.on('audio', (a) => audios.push(a.audio));
    adapter.on('tool_call', (tc) => toolCalls.push(tc));

    await adapter.connect(sampleTools);
    await adapter.sendAudio(Buffer.from('FAKE_WAV_INPUT'));

    expect(sttCalls).toBe(prevSttCalls + 1);
    expect(transcripts[0]).toEqual({ role: 'user', text: 'Check weather in Tokyo' });
    expect(toolCalls).toHaveLength(1);

    await adapter.submitToolResult('call_weather_1', { forecast: 'sunny' });

    expect(transcripts[1]).toEqual({ role: 'assistant', text: 'It is sunny in Tokyo.' });
    expect(audios[0].toString('utf8')).toBe('MOCK_MP3_BYTES');

    await adapter.close();
  });
});
