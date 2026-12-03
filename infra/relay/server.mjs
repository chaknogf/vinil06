import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = Number(process.env.PORT || 8080);
const PATH = process.env.RELAY_PATH || '/vinil06';

const httpServer = createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('ok');
    return;
  }
  res.writeHead(404);
  res.end();
});

const wss = new WebSocketServer({ server: httpServer, path: PATH });

/** @type {Map<string, Set<any>>} */
const rooms = new Map();

function getRoom(code) {
  if (!rooms.has(code)) rooms.set(code, new Set());
  return rooms.get(code);
}

wss.on('connection', (ws) => {
  ws.__room = null;
  ws.__clientId = null;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.kind === 'JOIN') {
      const roomCode = String(msg.roomCode || '').toUpperCase();
      const clientId = String(msg.clientId || '');
      if (!roomCode || !clientId) return;
      if (ws.__room) {
        const old = rooms.get(ws.__room);
        old?.delete(ws);
        if (old?.size === 0) rooms.delete(ws.__room);
      }
      ws.__room = roomCode;
      ws.__clientId = clientId;
      getRoom(roomCode).add(ws);
      return;
    }

    if (ws.__room && msg.roomCode === ws.__room) {
      const set = rooms.get(ws.__room);
      if (!set) return;
      const data = JSON.stringify(msg);
      for (const client of set) {
        if (client === ws) continue;
        if (client.readyState === 1) {
          try {
            client.send(data);
          } catch {
            // ignore
          }
        }
      }
    }
  });

  ws.on('close', () => {
    if (!ws.__room) return;
    const set = rooms.get(ws.__room);
    if (!set) return;
    set.delete(ws);
    if (set.size === 0) rooms.delete(ws.__room);
  });
});

httpServer.listen(PORT, '0.0.0.0', () => {
  console.log(`Relay listening on :${PORT}${PATH}`);
});
