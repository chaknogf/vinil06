# Infra Fly (Vinil06)

## Estado actual (optimizado)

- **Una sola máquina/app en Fly (org personal, región dfw):** `vinil06-relay`
  - Hace de **relay WebSocket** para el modo `syncProvider: 'cloud'` (el que usa el front en producción/dev ahora).
  - URL: `wss://vinil06-relay.fly.dev/vinil06`
  - Código: `infra/relay/` (Node + `ws`). Health: `https://vinil06-relay.fly.dev/health`

Las apps antiguas `vinil06-signal` y `vinil06-turn` fueron eliminadas para no gastar el límite de máquinas (y porque TURN no estaba operativo sin IPv4 dedicada).

## Si quieres volver a P2P (PeerJS) en el futuro

1. Recrear `vinil06-signal` desde `infra/signaling/` (`flyctl apps create ...` + `flyctl deploy`) y, si lo necesitas, exponerla; además actualizar el front para usar `peer.signal` a ese host.
2. Para TURN propio en Fly se requiere **IPv4 dedicada** (plan de pago) y configurar `infra/turn/fly.toml` con secretos (`use-auth-secret`). Eso es más costoso/operativo.
3. En `src/environments/environment*.ts` cambiar `syncProvider` de nuevo a `'peer'` y ajustar `peer.iceServers`.

## Recomendación

- **Para conexión entre Wi‑Fi y datos móviles, usa el modo `cloud`** (relay). Es el más fiable con esta configuración.
- Mantén **solo `vinil06-relay`** en Fly mientras uses `cloud`. Esto optimiza el uso de máquinas.

## Comandos útiles

```bash
export PATH="$HOME/.fly/bin:$PATH"
flyctl status -a vinil06-relay
flyctl logs -a vinil06-relay
flyctl machines list -a vinil06-relay
```
