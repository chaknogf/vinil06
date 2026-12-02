# Reporte · Conectividad remota de salas (P2P, TURN y alternativas)

Fecha: 2026-12-02
Autor: agente OpenCode
Estado: cambios de resiliencia aplicados en `peer` + análisis de infraestructura

## 1. Problema reportado

Al invitar a una sala, los participantes no aparecían / la sala no los detectaba.
Pruebas realizadas entre dispositivos en redes distintas (Wi‑Fi y datos móviles).

## 2. Diagnóstico

El transporte por defecto del proyecto es **WebRTC P2P con el anfitrión como hub**
(`syncProvider: 'peer'`, `PeerHubSyncProvider` con PeerJS). No hay backend propio ni
base de datos: el host publica el estado en RAM y los invitados abren DataChannels
directos hacia él.

Con ese modelo, "no detecta participantes" casi nunca es falta de base de datos. Las
causas reales son de conectividad y de carreras de arranque:

- **NAT/firewall**: en 4G/5G y NAT simétrico el P2P directo no abre; hace falta TURN.
- **TURN público compartido** (`openrelay.metered.ca` en `environment.*.peer.iceServers`):
  puede saturarse, ir lento o cortar sesiones. Es el punto más frágil.
- **Señalización PeerJS en la nube**: otro servicio externo que puede tardar o fallar.
- **Carreras al conectar**: el invitado entra antes de que el host esté listo o el
  DataChannel queda a medio abrir; sin reintentos se queda en "conectando".
- **Silencios de canal**: un DataChannel puede figurar `open` sin entregar datos
  (móvil en segundo plano, cambio de red); sin heartbeat/refresh el cliente queda mudo.

## 3. Qué se implementó (solo TypeScript, sin servicios nuevos)

### 3.1 `src/app/core/sync/peer-hub-sync.provider.ts`

- `connectWithRetry`: reintentos con backoff exponencial acotado (~hasta 5 s).
- `#openGuestConnectionWithRetry`: el invitado reintenta abrir el canal varias veces
  antes de declarar `unavailable`; recrea/`reconnect()` el `Peer` cuando aplica.
- Backoff del reintento de nivel Peer: `1200 ms * 1.4^n` con techo de 6 s.
- Limpieza consistente en `#teardown` (incluye flag de conexión en vuelo).
- `lastError` se limpia al abrir canal para no arrastrar errores viejos.
- Documentado en el propio archivo el límite real: PeerJS cloud + STUN/TURN públicos
  son dependencias externas; el código mitiga fallos transitorios, no NAT imposible.

### 3.2 `src/app/core/services/game-session.service.ts`

- **Burst de `STATE_REQUEST`** al reconectar (`#requestStateBurst`: 0 / 800 / 2200 ms):
  evita quedarse sin snapshot si el primer mensaje se pierde.
- **Heartbeat tolerante** (cada 4 s):
  - invitado pide `STATE_REQUEST` si lleva ~10 s sin PING/STATE;
  - si lleva ~18 s "conectado" sin datos, `retryConnection()`;
  - si está `unavailable`, reintenta conexión;
  - host tolera ~60 s sin HELLO antes de marcar desconectado (móviles en segundo plano).
- `#resumeForeground`: al volver del fondo se re-pide estado y se reintenta conexión
  con un pequeño retardo para evitar carreras.

### 3.3 Verificación

```
pnpm run build   # OK (solo warnings conocidos de webrtc-adapter/CommonJS)
```

## 4. Límite técnico que no se puede resolver solo con TypeScript

En navegadores **no existe** forma de que un cliente acepte conexiones entrantes
arbitrarias ni abra puertos. "Cada usuario se vuelve servidor" no es viable en una web
app: los peers siguen detrás de NAT. Lo máximo es WebRTC (que ya se usa) más TURN.

Ninguna cantidad de TypeScript sustituye a TURN cuando la red exige relay. Los
reintentos/heartbeats mejoran mucho la percepción ("ya no se cae y no vuelve"), pero no
atraviesan NAT simétrico ni firewalls que bloquean el tráfico.

## 5. ¿Se puede usar Vercel como TURN / servidor de sala?

**No para TURN.** Vercel es serverless: no expone UDP, ni rangos de puertos de relay,
ni procesos persistentes con IP pública fija, ni WebSockets de larga duración fiables.
TURN es infraestructura de red, no una función.

Vercel **sí** puede seguir siendo parte del proyecto para:

- servir el frontend (como ahora);
- emitir **credenciales TURN temporales** (HMAC con `use-auth-secret` de coturn) desde
  un endpoint, evitando claves fijas en el bundle;
- `api/catalog` y demás HTTP puntual.

## 6. Opciones para conexión remota fiable

### Opción A · TURN + PeerServer propios (mantener P2P)

- **VPS con IP pública** (Linux, ~2 GB RAM; el tráfico del juego es JSON pequeño).
- **coturn** con `use-auth-secret`, UDP/TCP 3478 y rango UDP de relay abiertos
  (firewall del VPS y del proveedor); `turns:443` opcional con TLS.
- **PeerServer propio** detrás de Caddy/Nginx con WSS.
- En el repo:
  - `environment.peer.iceServers` → TURN propio (dev y prod);
  - nueva config `peerServer` y adaptar `PeerHubSyncProvider` para pasar
    `host/port/path/secure` al construir `Peer`.
- Vercel: frontend + endpoint de credenciales TURN.

### Opción B · Relay WebSocket propio (más simple y estable)

Un proceso Node/TS en el VPS que reenvía los mismos mensajes por `roomCode`
(`STATE`, `HELLO`, `ANSWER`, `PING`, `BYE`…) y gestiona presencia. Encaja con
`RoomSyncService` y el camino `cloud` ya esbozado en `environment.cloud`.
Ventaja: no depende de TURN ni de negociación P2P; funciona tras HTTPS/WSS.
Coste: cambia el transporte (el host deja de ser hub WebRTC).

### Opción C · Relay gestionado (Firebase/Supabase)

Ya existe `FirebaseRoomSyncProvider` implementado y desactivado. Es la vía de menor
esfuerzo hacia un relay gestionado, a costa de depender de un servicio externo.

## 7. Recomendación

1. Corto plazo: lo ya implementado (reintentos + heartbeat + burst de estado) reduce
   los falsos "no detecta" y las caídas sin recuperación.
2. Para remoto fiable de verdad: **Opción A** (TURN + PeerServer propios en VPS) si se
   quiere conservar P2P; **Opción B** (relay WebSocket propio) si se prioriza
   estabilidad y simplicidad operativa.
3. Vercel no puede alojar TURN. Puede alojar frontend y credenciales temporales.

## 8. Archivos tocados

- `src/app/core/sync/peer-hub-sync.provider.ts`
- `src/app/core/services/game-session.service.ts`
- `report.md` (este documento)
