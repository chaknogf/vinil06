import { PeerServer } from 'peer';

const port = Number(process.env.PORT || 9000);
const path = process.env.PEER_PATH || '/peerjs';

PeerServer({
  port,
  path,
  proxied: true
});

console.log(`PeerServer listening on :${port} path ${path}`);
