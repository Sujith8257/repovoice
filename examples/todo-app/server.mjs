import http from 'node:http';

const PORT = Number(process.env.PORT ?? 3000);
let nextId = 3;
const todos = [
  { id: '1', title: 'Try voice-mcp init', completed: true },
  { id: '2', title: 'Test voice-mcp dev', completed: false },
];

function sendJson(res, status, data) {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(data));
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);

  if (req.method === 'GET' && url.pathname === '/health') {
    return sendJson(res, 200, { status: 'ok' });
  }

  if (req.method === 'GET' && url.pathname === '/todos') {
    const completedParam = url.searchParams.get('completed');
    const filtered =
      completedParam === null
        ? todos
        : todos.filter((t) => String(t.completed) === completedParam);
    return sendJson(res, 200, { todos: filtered });
  }

  if (req.method === 'POST' && url.pathname === '/todos') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {
      return sendJson(res, 400, { error: 'Invalid JSON body' });
    }
    const title = typeof body.title === 'string' ? body.title.trim() : '';
    if (!title) {
      return sendJson(res, 400, { error: 'Field "title" is required' });
    }
    const todo = {
      id: String(nextId++),
      title,
      completed: false,
    };
    todos.push(todo);
    return sendJson(res, 201, { todo });
  }

  const deleteMatch = url.pathname.match(/^\/todos\/([^/]+)$/);
  if (req.method === 'DELETE' && deleteMatch) {
    const id = decodeURIComponent(deleteMatch[1]);
    const idx = todos.findIndex((t) => t.id === id);
    if (idx === -1) {
      return sendJson(res, 404, { error: 'Todo not found', id });
    }
    const [removed] = todos.splice(idx, 1);
    return sendJson(res, 200, { deleted: removed });
  }

  return sendJson(res, 404, { error: 'Not found' });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`Todo example API listening on http://127.0.0.1:${PORT}`);
});
