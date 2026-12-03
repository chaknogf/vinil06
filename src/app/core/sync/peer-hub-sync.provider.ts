import { Injectable, signal } from '@angular/core';
import { DataConnection, Peer } from 'peerjs';
import { BehaviorSubject, Observable, Subject } from 'rxjs';
import { environment } from '../../../environments/environment';
import { ConnectionStatus, Role } from '../models/game.models';
import { AnySyncMessage, RoomSyncProvider } from './room-sync.provider';

function parseEnvelope(raw: unknown): AnySyncMessage | null {
  let value: unknown = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<AnySyncMessage>;
  if (
    typeof candidate.kind !== 'string' ||
    typeof candidate.roomCode !== 'string' ||
    typeof candidate.clientId !== 'string'
  ) {
    return null;
  }
  return value as AnySyncMessage;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Backoff tipo "connectWithRetry": espera progresiva para reconectar sin saturar.
 * Todo en TypeScript, sin servicios externos.
 */
async function connectWithRetry(
  connectFn: () => Promise<boolean>,
  maxAttempts = 6,
  baseDelayMs = 600
): Promise<boolean> {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const ok = await connectFn();
      if (ok) return true;
    } catch {
      // se reintenta
    }
    if (attempt === maxAttempts) return false;
    const wait = Math.min(baseDelayMs * Math.pow(1.6, attempt - 1), 5000);
    await delay(wait);
  }
  return false;
}

/**
 * Transporte peer-to-peer con el anfitrión como hub de su sala.
 *
 * Nota (restricción “sin servicios externos”): PeerJS por defecto usa su
 * servidor de señalización en la nube y este código usa STUN/TURN públicos
 * (Open Relay). Eso son dependencias externas reales para atravesar NAT.
 * Aquí se implementa resiliencia en TypeScript (reintentos con backoff,
 * recreación de Peer, reintentos al abrir canal guest) para mejorar conexión
 * y detección/recuperación, pero una conectividad remota fiable entre NAT
 * estrictos suele requerir TURN/servidor de señal propios.
 */
@Injectable()
export class PeerHubSyncProvider implements RoomSyncProvider {
  readonly kind = 'peer' as const;

  readonly #status$ = new BehaviorSubject<ConnectionStatus>('idle');
  readonly #connectionCount$ = new BehaviorSubject<number>(0);
  readonly #messages$ = new Subject<AnySyncMessage>();
  readonly status: Observable<ConnectionStatus> = this.#status$.asObservable();
  readonly connectionCount$: Observable<number> = this.#connectionCount$.asObservable();
  readonly messages$: Observable<AnySyncMessage> = this.#messages$.asObservable();
  readonly lastError = signal('');

  #peer: Peer | null = null;
  #connections: DataConnection[] = [];
  #openConnections = new Set<DataConnection>();
  #role: Role = 'player';
  #roomId = '';
  #retryId: ReturnType<typeof setTimeout> | null = null;
  #retries = 0;
  #guestConnectInFlight = false;

  connect(roomCode: string, role: Role, _clientId: string): void {
    this.disconnect();
    this.#role = role;
    this.#retries = 0;
    this.#roomId = `vinil06-${roomCode.toUpperCase()}`;
    this.#createPeer();
  }

  /**
   * PeerJS destruye su objeto `Peer` en la mayoría de los errores de
   * señalización. Reutilizarlo era el motivo por el que el "reintento
   * automático" nunca volvía a conectar: aquí siempre se crea uno nuevo.
   */
  #createPeer(): void {
    const signal = environment.peer.signal as
      | { host?: string; port?: number; path?: string; secure?: boolean }
      | undefined;
    const options: Record<string, unknown> = {
      config: { iceServers: environment.peer.iceServers }
    };
    if (signal?.host) {
      options['host'] = signal.host;
      options['port'] = signal.port ?? (signal.secure ? 443 : 9000);
      options['path'] = signal.path ?? '/peerjs';
      options['secure'] = signal.secure !== false;
    }
    const peer =
      this.#role === 'host' ? new Peer(this.#roomId, options as any) : new Peer(options as any);
    this.#peer = peer;

    peer.on('open', () => {
      if (this.#peer !== peer) return;
      if (this.#role === 'host') {
        this.#retries = 0;
        this.lastError.set('');
        this.#status$.next('connected');
      } else {
        this.#openGuestConnectionWithRetry();
      }
    });

    peer.on('connection', (connection) => this.#register(connection));

    peer.on('disconnected', () => {
      if (this.#peer === peer && !peer.destroyed) peer.reconnect();
    });

    peer.on('error', (error) => {
      if (this.#peer !== peer) return;
      this.lastError.set((error as { type?: string })?.type || 'peer-error');
      this.#status$.next('unavailable');
      // Vale para el host (ID ocupado, señalización caída) y para el jugador
      // (el anfitrión aún no abrió la sala, NAT, TURN sin respuesta…).
      this.#teardown();
      this.#scheduleRetry();
    });
  }

  #teardown(): void {
    this.#guestConnectInFlight = false;
    if (this.#peer && !this.#peer.destroyed) this.#peer.destroy();
    this.#peer = null;
    for (const connection of this.#connections) connection.close();
    this.#connections = [];
    this.#openConnections.clear();
    this.#connectionCount$.next(0);
  }

  publish(message: AnySyncMessage): void {
    const payload = JSON.stringify(message);
    for (const connection of [...this.#connections]) {
      if (!connection.open) continue;
      try {
        connection.send(payload);
      } catch {
        // Un canal caído no puede frenar el motor del juego.
      }
    }
  }

  disconnect(): void {
    if (this.#retryId !== null) {
      clearTimeout(this.#retryId);
      this.#retryId = null;
    }
    this.#teardown();
    this.#roomId = '';
    this.#retries = 0;
    this.lastError.set('');
    this.#status$.next('idle');
  }

  #openGuestConnection(): void {
    const peer = this.#peer;
    if (!peer || peer.destroyed || peer.disconnected) {
      this.#teardown();
      this.#scheduleRetry();
      return;
    }
    this.#register(peer.connect(this.#roomId, { serialization: 'json' }));
  }

  /**
   * Invitado: reintentos con backoff al abrir canal (el host puede tardar o la
   * primera negociación fallar). Todo en TypeScript, sin servicios externos.
   */
  #openGuestConnectionWithRetry(): void {
    if (this.#guestConnectInFlight || this.#role !== 'player' || !this.#roomId) return;
    this.#guestConnectInFlight = true;
    void connectWithRetry(
      async () => {
        if (this.#role !== 'player' || !this.#roomId) return false;
        const peer = this.#peer;
        if (!peer || peer.destroyed) return false;
        if (peer.disconnected) {
          try {
            peer.reconnect();
          } catch {
            return false;
          }
          await delay(400);
          if (!this.#peer || this.#peer.destroyed || this.#peer.disconnected) return false;
        }
        this.#openGuestConnection();
        // Damos tiempo a que el canal intente abrirse; el éxito real se marca en 'open'.
        await delay(1200);
        return this.#openConnections.size > 0;
      },
      6,
      700
    ).then((ok) => {
      this.#guestConnectInFlight = false;
      if (!ok && this.#role === 'player' && this.#roomId) {
        this.#status$.next('unavailable');
        this.#scheduleRetry();
      }
    });
  }

  #register(connection: DataConnection): void {
    this.#connections.push(connection);

    connection.on('open', () => {
      this.#retries = 0;
      this.#openConnections.add(connection);
      this.#connectionCount$.next(this.#openConnections.size);
      this.lastError.set('');
      this.#status$.next('connected');
    });

    connection.on('data', (raw) => {
      const message = parseEnvelope(raw);
      if (message) this.#messages$.next(message);
    });

    connection.on('error', () => this.#onConnectionLost(connection));
    connection.on('close', () => this.#onConnectionLost(connection));
  }

  #onConnectionLost(connection?: DataConnection): void {
    if (connection) this.#openConnections.delete(connection);
    this.#connectionCount$.next(this.#openConnections.size);
    this.#connections = connection
      ? this.#connections.filter((item) => item !== connection)
      : this.#connections.filter((item) => item.open);
    if (this.#role !== 'player') return;

    this.#status$.next('unavailable');
    this.#teardown();
    this.#scheduleRetry();
  }

  /**
   * Backoff suave, sin límite mientras la sala siga abierta. Cada intento
   * construye un Peer nuevo: reutilizar el anterior no funcionaba.
   */
  #scheduleRetry(): void {
    if (this.#retryId !== null || !this.#roomId) return;
    const delayMs = Math.min(1200 * Math.pow(1.4, this.#retries), 6000);
    this.#retries++;
    this.#retryId = setTimeout(() => {
      this.#retryId = null;
      if (this.#roomId) this.#createPeer();
    }, delayMs);
  }
}
