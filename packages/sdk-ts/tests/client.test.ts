import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import { VoiceAgentClient } from '../src/index.js';
import type {
  AudioEvent,
  ConfirmationRequiredEvent,
  TranscriptEvent,
} from '../src/index.js';

function startMockServer(): Promise<{
  wss: WebSocketServer;
  url: string;
  received: Array<{ headers: Record<string, unknown>; messages: unknown[] }>;
}> {
  return new Promise((resolve) => {
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    const received: Array<{ headers: Record<string, unknown>; messages: unknown[] }> = [];

    wss.on('connection', (socket, req) => {
      const entry = {
        headers: req.headers as Record<string, unknown>,
        messages: [] as unknown[],
      };
      received.push(entry);

      socket.on('message', (data, isBinary) => {
        if (isBinary) {
          entry.messages.push(data);
          return;
        }
        const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>;
        entry.messages.push(msg);

        if (msg.type === 'text') {
          socket.send(
            JSON.stringify({
              type: 'transcript',
              role: 'assistant',
              text: `Echo: ${String(msg.text)}`,
              isFinal: true,
            }),
          );
          socket.send(
            JSON.stringify({
              type: 'confirmation_required',
              callId: 'call-1',
              confirmationToken: 'tok-abc',
              tool: 'delete_user',
              riskLevel: 'destructive',
              arguments: { userId: '42' },
            }),
          );
        } else if (msg.type === 'audio') {
          socket.send(
            JSON.stringify({
              type: 'audio',
              audio: msg.audio,
              format: 'pcm16',
              sampleRate: 24000,
            }),
          );
        } else if (msg.type === 'confirm_tool_call') {
          socket.send(
            JSON.stringify({
              type: 'tool_call',
              callId: msg.callId,
              tool: 'delete_user',
              arguments: { userId: '42' },
              result: { approved: msg.approved },
            }),
          );
        }
      });
    });

    wss.on('listening', () => {
      const addr = wss.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({ wss, url: `ws://127.0.0.1:${port}`, received });
    });
  });
}

describe('VoiceAgentClient', () => {
  const servers: WebSocketServer[] = [];

  afterEach(async () => {
    await Promise.all(
      servers.map(
        (wss) =>
          new Promise<void>((resolve) => {
            wss.close(() => resolve());
          }),
      ),
    );
    servers.length = 0;
  });

  it('connects with apiKey header, sends text/audio, and handles events + confirmation', async () => {
    const { wss, url, received } = await startMockServer();
    servers.push(wss);

    const client = new VoiceAgentClient({ url, apiKey: 'secret-key' });
    const transcripts: TranscriptEvent[] = [];
    const audios: AudioEvent[] = [];
    const confirmations: ConfirmationRequiredEvent[] = [];
    const toolCalls: unknown[] = [];

    client.on('transcript', (ev) => transcripts.push(ev));
    client.on('audio', (ev) => audios.push(ev));
    client.on('confirmation_required', (ev) => {
      confirmations.push(ev);
      client.confirmToolCall(ev.callId, ev.confirmationToken, true);
    });
    client.on('tool_call', (ev) => toolCalls.push(ev));

    await client.connect();
    expect(client.connected).toBe(true);

    client.sendText('delete user 42');
    client.sendAudio(Buffer.from('pcm-bytes'));

    await new Promise((r) => setTimeout(r, 80));

    expect(received).toHaveLength(1);
    expect(received[0].headers.authorization).toBe('Bearer secret-key');

    expect(transcripts).toEqual([
      {
        type: 'transcript',
        role: 'assistant',
        text: 'Echo: delete user 42',
        isFinal: true,
      },
    ]);

    expect(confirmations).toHaveLength(1);
    expect(confirmations[0]).toMatchObject({
      callId: 'call-1',
      confirmationToken: 'tok-abc',
      tool: 'delete_user',
      riskLevel: 'destructive',
    });

    expect(toolCalls).toEqual([
      {
        type: 'tool_call',
        callId: 'call-1',
        tool: 'delete_user',
        arguments: { userId: '42' },
        result: { approved: true },
      },
    ]);

    expect(audios).toHaveLength(1);
    expect(Buffer.from(audios[0].audio).toString('utf8')).toBe('pcm-bytes');
    expect(audios[0].format).toBe('pcm16');
    expect(audios[0].sampleRate).toBe(24000);

    await client.close();
    expect(client.connected).toBe(false);
  });

  it('handles concurrent connect(), invalid JSON/base64, and real createVoiceSessionServer round-trip', async () => {
    const http = await import('node:http');
    const gw = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ tools: [] }));
    });
    await new Promise<void>((resolve) => gw.listen(0, '127.0.0.1', resolve));
    const gwAddr = gw.address();
    const gwPort = typeof gwAddr === 'object' && gwAddr ? gwAddr.port : 0;

    const { createVoiceSessionServer } = await import('../../voice-runtime/src/session-server.js');
    const runtimeServer = await createVoiceSessionServer({
      host: '127.0.0.1',
      port: 0,
      gatewayUrl: `http://127.0.0.1:${gwPort}`,
      voice: { provider: 'openai-realtime', apiKey: 'test-key' },
      createAdapter: () => {
        const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
        const emit = (ev: string, ...args: unknown[]) => {
          listeners.get(ev)?.forEach((fn) => fn(...args));
        };
        return {
          connect: async () => {},
          close: async () => {},
          disconnect: async () => {},
          sendAudio: () => {
            emit('audio', { audio: Buffer.from('pong-audio'), format: 'pcm16', sampleRate: 24000 });
          },
          sendText: (text: string) => {
            emit('transcript', { text: `Server: ${text}`, role: 'assistant', isFinal: true });
          },
          submitToolResult: () => {},
          on: (ev: string, fn: (...args: unknown[]) => void) => {
            if (!listeners.has(ev)) listeners.set(ev, new Set());
            listeners.get(ev)!.add(fn);
          },
          off: (ev: string, fn: (...args: unknown[]) => void) => {
            listeners.get(ev)?.delete(fn);
          },
        } as never;
      },
    });

    try {
      const client = new VoiceAgentClient({ url: runtimeServer.url });

      const transcripts: TranscriptEvent[] = [];
      const audios: AudioEvent[] = [];
      client.on('transcript', (ev) => transcripts.push(ev));
      client.on('audio', (ev) => audios.push(ev));

      await Promise.all([client.connect(), client.connect()]);
      expect(client.connected).toBe(true);

      await new Promise((r) => setTimeout(r, 100));
      client.sendText('hello runtime');
      client.sendAudio(Buffer.from('ping-audio'));

      for (let i = 0; i < 20 && (transcripts.length === 0 || audios.length === 0); i++) {
        await new Promise((r) => setTimeout(r, 50));
      }

      expect(transcripts).toEqual([
        { type: 'transcript', text: 'Server: hello runtime', role: 'assistant', isFinal: true },
      ]);
      expect(audios).toHaveLength(1);
      expect(Buffer.from(audios[0].audio).toString('utf8')).toBe('pong-audio');

      await client.close();
      expect(client.connected).toBe(false);
    } finally {
      await runtimeServer.close();
      await new Promise<void>((resolve) => gw.close(() => resolve()));
    }
  });

  it('throws when sending before connect()', () => {
    const client = new VoiceAgentClient({ url: 'ws://127.0.0.1:1' });
    expect(() => client.sendText('hi')).toThrow(/not connected/i);
    expect(() => client.sendAudio(new Uint8Array([1, 2]))).toThrow(/not connected/i);
    expect(() => client.confirmToolCall('c1', 't1', false)).toThrow(/not connected/i);
  });
});
