import { describe, it, expect, afterEach } from 'vitest';
import { WebSocketServer } from 'ws';
import { OpenAIRealtimeAdapter } from '../src/adapters/openai-realtime.js';

describe('OpenAIRealtimeAdapter', () => {
  let wss: WebSocketServer | null = null;

  afterEach(async () => {
    if (wss) {
      await new Promise<void>((resolve) => wss!.close(() => resolve()));
      wss = null;
    }
  });

  it('connects, emits audio with sampleRate 24000, and tracks parallel tool calls', async () => {
    wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await new Promise<void>((resolve) => wss!.once('listening', resolve));
    const port = (wss.address() as { port: number }).port;
    const receivedTypes: string[] = [];

    wss.on('connection', (ws) => {
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { type: string };
        receivedTypes.push(msg.type);
        if (msg.type === 'session.update') {
          ws.send(
            JSON.stringify({
              type: 'response.audio.delta',
              delta: Buffer.from('hello').toString('base64'),
            }),
          );
          ws.send(
            JSON.stringify({
              type: 'response.function_call_arguments.done',
              call_id: 'c1',
              name: 'tool_a',
              arguments: '{"x":1}',
            }),
          );
          ws.send(
            JSON.stringify({
              type: 'response.function_call_arguments.done',
              call_id: 'c2',
              name: 'tool_b',
              arguments: '{"y":2}',
            }),
          );
        }
      });
    });

    const adapter = new OpenAIRealtimeAdapter({
      provider: 'openai-realtime',
      url: `ws://127.0.0.1:${port}`,
    });

    const audioEvents: Array<{ sampleRate?: number }> = [];
    const toolCalls: string[] = [];
    adapter.on('audio', (e) => audioEvents.push({ sampleRate: e.sampleRate }));
    adapter.on('tool_call', (e) => toolCalls.push(e.callId));

    await adapter.connect([]);
    await new Promise((r) => setTimeout(r, 100));

    expect(audioEvents[0]?.sampleRate).toBe(24000);
    expect(toolCalls).toEqual(['c1', 'c2']);

    await adapter.submitToolResult('c1', { ok: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedTypes.filter((t) => t === 'response.create').length).toBe(0);

    await adapter.submitToolResult('c2', { ok: true });
    await new Promise((r) => setTimeout(r, 30));
    expect(receivedTypes.filter((t) => t === 'response.create').length).toBe(1);

    await adapter.close();
  });
});
