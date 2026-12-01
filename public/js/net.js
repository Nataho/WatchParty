export class PartySocket {
  constructor({ code, role, token = null, name, clientId, onEvent }) {
    this.code = String(code || '').toUpperCase();
    this.role = role;
    this.token = token || null;
    this.name = name || (role === 'host' ? 'Host' : 'Guest');
    this.clientId = clientId || makeClientId();
    this.onEvent = onEvent || (() => {});

    this.ws = null;
    this.closed = false;
    this.ended = false;
    this.joined = false;
    this.retry = 0;

    this.reconnectTimer = null;
    this.pingTimer = null;
    this.burstTimers = [];
    this.samples = [];
    this.offset = 0;
  }

  connect() {
    if (this.closed || this.ended) return;
    if (
      this.ws &&
      (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)
    ) {
      return;
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const ws = new WebSocket(`${protocol}//${window.location.host}/ws`);
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.retry = 0;
      this.sendRaw({
        type: 'join',
        code: this.code,
        role: this.role,
        token: this.token,
        name: this.name,
        clientId: this.clientId,
      });
      this.startPings();
      this.onEvent('open', {});
    });

    ws.addEventListener('message', (event) => {
      let message;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      this.handleMessage(message);
    });

    ws.addEventListener('close', (event) => {
      this.stopPings();
      if (this.closed || this.ended) return;
      this.joined = false;
      this.onEvent('closed', { code: event.code, reason: event.reason });
      this.scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // The close event always follows and handles retries.
    });
  }

  handleMessage(message) {
    if (!message || typeof message.type !== 'string') return;

    if (message.type === 'pong') {
      this.handlePong(message);
      return;
    }

    if (message.type === 'error') {
      this.onEvent('error', message);
      if (message.fatal) {
        this.closed = true;
        this.ended = true;
        this.closeSocket('Join rejected');
      }
      return;
    }

    if (message.type === 'joined') {
      this.joined = true;
      this.onEvent('joined', message);
      return;
    }

    if (message.type === 'party:ended') {
      this.ended = true;
      this.onEvent('party:ended', message);
      this.closeSocket('Party ended');
      return;
    }

    this.onEvent(message.type, message);
  }

  handlePong(message) {
    const received = Date.now();
    const sent = Number(message.t);
    const serverTime = Number(message.serverTime);
    if (!Number.isFinite(sent) || !Number.isFinite(serverTime)) return;

    const rtt = Math.max(0, received - sent);
    const offset = serverTime - (sent + rtt / 2);
    this.samples.push({ offset, rtt });
    if (this.samples.length > 10) this.samples.shift();

    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a), this.samples[0]);
    this.offset = best.offset;
    this.onEvent('clock', { offset: this.offset, rtt: best.rtt });
  }

  serverNow() {
    return Date.now() + this.offset;
  }

  setIdentity({ role = this.role, token = this.token, name = this.name } = {}) {
    this.role = role;
    this.token = token || null;
    this.name = name || this.name;
  }

  send(type, payload = {}) {
    return this.sendRaw({ type, ...payload });
  }

  sendRaw(payload) {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return false;
    try {
      this.ws.send(JSON.stringify(payload));
      return true;
    } catch {
      return false;
    }
  }

  ping() {
    this.send('ping', { t: Date.now() });
  }

  startPings() {
    this.stopPings();
    for (const wait of [0, 120, 260, 450, 700]) {
      const timer = setTimeout(() => {
        if (this.ws?.readyState === WebSocket.OPEN) this.ping();
      }, wait);
      this.burstTimers.push(timer);
    }
    this.pingTimer = setInterval(() => {
      if (this.ws?.readyState === WebSocket.OPEN) this.ping();
    }, 15_000);
  }

  stopPings() {
    if (this.pingTimer) {
      clearInterval(this.pingTimer);
      this.pingTimer = null;
    }
    for (const timer of this.burstTimers) clearTimeout(timer);
    this.burstTimers = [];
  }

  scheduleReconnect() {
    if (this.closed || this.ended || this.reconnectTimer) return;
    const wait = Math.min(8000, 500 * 2 ** this.retry) + Math.round(Math.random() * 250);
    this.retry += 1;
    this.onEvent('reconnecting', { wait });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  close() {
    this.closed = true;
    this.stopPings();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.closeSocket('Left party');
  }

  closeSocket(reason) {
    const ws = this.ws;
    this.ws = null;
    if (!ws) return;
    try {
      ws.close(1000, String(reason).slice(0, 120));
    } catch {
      try {
        ws.terminate?.();
      } catch {
        // already gone
      }
    }
  }
}

function makeClientId() {
  try {
    if (crypto.randomUUID) return crypto.randomUUID();
  } catch {
    // fall through
  }
  return `c_${Math.random().toString(36).slice(2)}${Date.now().toString(36)}`;
}
