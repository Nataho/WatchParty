import { randomBytes, randomUUID } from 'node:crypto';
import { WebSocket } from 'ws';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const HOST_GRACE_MS = 10_000;
const END_LINGER_MS = 5_000;
const PROGRESS_SAVE_MS = 5_000;
const PING_INTERVAL_MS = 15_000;
const MAX_POSITION = 7 * 24 * 60 * 60;
const VOTE_DURATION_MS = 20_000;
const CONTROL_GUARD_MS = 1_500;
const VOTE_CHOICES = new Set(['yes', 'no', 'skip']);

export class PartyHub {
  constructor({ resumeStore, logger = console }) {
    this.resumeStore = resumeStore;
    this.logger = logger;
    this.parties = new Map();
    this.sockets = new Set();
    this.pingTimer = setInterval(() => this.checkSockets(), PING_INTERVAL_MS);
    this.pingTimer.unref?.();
    this.playbackTimer = setInterval(() => this.tickPlayback(), 1000);
    this.playbackTimer.unref?.();
  }

  tickPlayback() {
    const now = Date.now();
    for (const party of this.parties.values()) {
      if (party.ended || !party.playback.isPlaying) continue;
      if (party.reconnecting || !party.host) continue;
      if (now - party.lastControlAt < CONTROL_GUARD_MS) continue;
      this.broadcastAll(party, {
        type: 'sync',
        action: 'heartbeat',
        position: this.currentPosition(party),
        isPlaying: true,
        serverTime: now,
      });
    }
  }

  create(video, { hostName, startAt, queue } = {}) {
    const code = this.makeCode();
    const hostToken = randomUUID();
    const position = clamp(Number(startAt) || 0, 0, MAX_POSITION);

    let items = Array.isArray(queue) ? queue.filter((item) => item && item.id) : [];
    if (!items.length) items = [video];
    let queueIndex = items.findIndex((item) => item.relativePath === video.relativePath);
    if (queueIndex < 0) queueIndex = items.findIndex((item) => item.id === video.id);
    if (queueIndex < 0) {
      items = [video, ...items];
      queueIndex = 0;
    }

    const party = {
      code,
      video: items[queueIndex],
      queue: items,
      queueIndex,
      queueAutoPlay: false,
      hostName: cleanName(hostName, 'Host'),
      hostToken,
      retiredHostTokens: new Set(),
      host: null,
      hostClientId: null,
      hostReady: false,
      hostProgress: 0,
      hostMode: 'download',
      hostWasPlaying: false,
      guests: new Map(),
      playback: { position, isPlaying: false, updatedAt: Date.now() },
      seq: 0,
      ended: false,
      reconnecting: false,
      endTimer: null,
      lastSavedAt: 0,
      lastControlAt: 0,
      vote: null,
      createdAt: Date.now(),
    };

    this.parties.set(code, party);
    return { code, hostToken };
  }

  info(code) {
    const party = this.parties.get(String(code || '').toUpperCase());
    if (!party || party.ended) return null;
    return {
      code: party.code,
      hostName: party.hostName,
      guestCount: party.guests.size,
      video: publicVideo(party.video),
      queue: this.queuePublic(party),
      playback: { ...party.playback },
      reconnecting: party.reconnecting,
      createdAt: party.createdAt,
    };
  }

  queuePublic(party) {
    return {
      index: party.queueIndex,
      total: party.queue.length,
      items: party.queue.map((video) => publicVideo(video)),
    };
  }

  activeVideoIds() {
    const result = new Map();
    for (const party of this.parties.values()) {
      if (party.ended) continue;
      for (const video of party.queue) {
        const set = result.get(video.id) || new Set();
        set.add(party.code);
        result.set(video.id, set);
      }
    }
    return result;
  }

  handleConnection(ws) {
    ws.meta = null;
    ws.isAlive = true;
    this.sockets.add(ws);

    ws.on('pong', () => {
      ws.isAlive = true;
    });

    ws.on('message', (raw) => {
      try {
        this.onMessage(ws, raw);
      } catch (err) {
        this.logger.warn?.('[ws] message failed:', err.message);
      }
    });

    ws.on('close', () => {
      this.sockets.delete(ws);
      clearTimeout(ws.joinTimer);
      this.onClose(ws);
    });

    ws.on('error', (err) => {
      if (err.code !== 'ECONNRESET') {
        this.logger.warn?.('[ws] socket error:', err.message);
      }
    });

    ws.joinTimer = setTimeout(() => {
      if (!ws.meta) closeSocket(ws, 'Join timeout');
    }, 10_000);
    ws.joinTimer.unref?.();
  }

  onMessage(ws, raw) {
    if (!raw || raw.length > 64 * 1024) {
      closeSocket(ws, 'Message too large');
      return;
    }

    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (!ws.meta) {
      if (msg.type === 'join') this.onJoin(ws, msg);
      return;
    }

    const party = this.parties.get(ws.meta.code);
    if (!party || party.ended) return;

    if (ws.meta.role === 'host') {
      if (party.host !== ws) return;
    } else {
      const guest = party.guests.get(ws.meta.clientId);
      if (!guest || guest.ws !== ws) return;
    }

    switch (msg.type) {
      case 'ping':
        this.send(ws, { type: 'pong', t: Number(msg.t) || 0, serverTime: Date.now() });
        break;
      case 'status':
        this.onStatus(party, ws, msg);
        break;
      case 'host:heartbeat':
        if (ws.meta.role === 'host') this.onHeartbeat(party, msg);
        break;
      case 'host:end':
        if (ws.meta.role === 'host') this.onEnd(party, msg);
        break;
      case 'queue:next':
        this.advanceQueue(party, ws, 1, msg);
        break;
      case 'queue:previous':
        this.advanceQueue(party, ws, -1, msg);
        break;
      case 'control:play':
        this.handleControl(party, ws, 'play');
        break;
      case 'control:pause':
        this.handleControl(party, ws, 'pause');
        break;
      case 'vote:start':
        this.startVote(party, ws, msg.target);
        break;
      case 'vote:cast':
        this.castVote(party, ws, msg.choice);
        break;
      default:
        break;
    }
  }

  onJoin(ws, msg) {
    const code = String(msg.code || '').trim().toUpperCase();
    const party = this.parties.get(code);
    if (!party || party.ended) {
      this.fail(ws, 'That party is no longer active.');
      return;
    }

    let role = msg.role === 'host' ? 'host' : msg.role === 'guest' ? 'guest' : null;
    if (!role) {
      this.fail(ws, 'Invalid party role.');
      return;
    }

    const clientId = String(msg.clientId || randomUUID()).slice(0, 64);
    const wasReconnecting = party.reconnecting;
    let roleNotice = null;
    let restoredPlayback = null;

    if (role === 'host' && String(msg.token || '') !== party.hostToken) {
      const staleToken = String(msg.token || '');
      if (party.host || party.retiredHostTokens.has(staleToken)) {
        role = 'guest';
        roleNotice = 'host-key-invalid';
        this.logger.log(`[party ${code}] former host key joined as guest`);
      } else {
        this.fail(ws, 'Host key is not valid for this party. Start a new party from the host screen.');
        return;
      }
    }

    const name = cleanName(msg.name, role === 'host' ? 'Host' : 'Guest');

    if (role === 'host') {
      if (party.host && party.host !== ws) {
        closeSocket(party.host, 'Replaced by a newer host connection');
      }
      party.host = ws;
      party.hostClientId = clientId;
      party.hostName = name;
      party.hostReady = false;
      party.hostProgress = 0;
      party.hostMode = 'download';
      party.reconnecting = false;
      party.queueAutoPlay = false;
      if (party.endTimer) {
        clearTimeout(party.endTimer);
        party.endTimer = null;
      }

      if (wasReconnecting) {
        const now = Date.now();
        restoredPlayback = party.hostWasPlaying ? 'play' : 'pause';
        party.hostWasPlaying = false;
        party.playback = {
          position: party.playback.position,
          isPlaying: restoredPlayback === 'play',
          updatedAt: now,
        };
        if (restoredPlayback === 'play') party.lastControlAt = now;
      }
    } else {
      const existing = party.guests.get(clientId);
      if (existing && existing.ws !== ws) {
        closeSocket(existing.ws, 'Replaced by a newer connection');
      }
      party.guests.set(clientId, {
        ws,
        clientId,
        name,
        ready: false,
        progress: 0,
        mode: 'download',
        joinedAt: Date.now(),
      });
    }

    ws.meta = { role, clientId, name, code };
    ws.isAlive = true;
    clearTimeout(ws.joinTimer);

    this.send(ws, {
      type: 'joined',
      self: { role, clientId, name, roleNotice },
      party: this.info(code),
      video: publicVideo(party.video),
      playback: { ...party.playback },
      vote: this.votePublic(party),
    });
    this.broadcastParticipants(party);

    if (role === 'host') {
      this.logger.log(`[party ${code}] host connected (${name})`);
      if (wasReconnecting) {
        this.broadcastGuests(party, { type: 'host:back' });
        this.broadcastAll(party, {
          type: 'sync',
          action: restoredPlayback,
          position: party.playback.position,
          isPlaying: restoredPlayback === 'play',
          serverTime: party.playback.updatedAt,
          seq: ++party.seq,
          sourceId: 'host-return',
        });
      }
    } else {
      this.logger.log(
        `[party ${code}] guest joined (${name})${roleNotice ? ' after losing host role' : ''}`,
      );
    }
  }

  onStatus(party, ws, msg) {
    if (msg.videoId && String(msg.videoId) !== party.video.id) return;

    const ready = Boolean(msg.ready);
    const progress = clamp(Number(msg.progress) || 0, 0, 1);
    const mode = msg.mode === 'stream' ? 'stream' : 'download';

    if (ws.meta.role === 'host') {
      party.hostReady = ready;
      party.hostProgress = progress;
      party.hostMode = mode;

      if (ready && party.queueAutoPlay && !party.playback.isPlaying) {
        const now = Date.now();
        party.queueAutoPlay = false;
        party.playback = {
          position: party.playback.position,
          isPlaying: true,
          updatedAt: now,
        };
        party.lastControlAt = now;
        this.broadcastAll(party, {
          type: 'sync',
          action: 'play',
          position: party.playback.position,
          isPlaying: true,
          serverTime: now,
          seq: ++party.seq,
          sourceId: 'queue-auto',
        });
      }
    } else {
      const guest = party.guests.get(ws.meta.clientId);
      if (!guest) return;
      guest.ready = ready;
      guest.progress = progress;
      guest.mode = mode;
    }

    this.broadcastParticipants(party);
  }

  currentPosition(party) {
    if (!party.playback.isPlaying) return clamp(party.playback.position, 0, MAX_POSITION);
    const elapsed = (Date.now() - party.playback.updatedAt) / 1000;
    return clamp(party.playback.position + Math.max(0, elapsed), 0, MAX_POSITION);
  }

  onHeartbeat(party, msg) {
    if (party.ended || !party.playback.isPlaying) return;
    if (msg.isPlaying === false) return;
    if (msg.videoId && String(msg.videoId) !== party.video.id) return;

    const now = Date.now();
    if (now - party.lastControlAt < CONTROL_GUARD_MS) return;

    const position = clamp(Number(msg.position) || 0, 0, MAX_POSITION);
    party.playback.position = position;
    party.playback.updatedAt = now;

    if (now - party.lastSavedAt >= PROGRESS_SAVE_MS) {
      party.lastSavedAt = now;
      this.resumeStore.set(party.video, {
        position,
        resumeAt: Math.max(0, position - 10),
        reason: 'progress',
      });
    }
  }

  handleControl(party, ws, action) {
    if (party.ended) return;
    if (party.reconnecting || !party.host) {
      this.send(ws, {
        type: 'error',
        message: 'The host is reconnecting. Wait a moment.',
        fatal: false,
      });
      return;
    }
    const now = Date.now();
    const sourceId = ws.meta.clientId;
    party.queueAutoPlay = false;

    if (action === 'pause') {
      if (!party.playback.isPlaying) {
        this.send(ws, {
          type: 'sync',
          action: 'pause',
          position: this.currentPosition(party),
          isPlaying: false,
          serverTime: now,
          sourceId,
        });
        return;
      }

      const position = this.currentPosition(party);
      party.playback = { position, isPlaying: false, updatedAt: now };
      party.lastControlAt = now;
      this.resumeStore.set(party.video, {
        position,
        resumeAt: Math.max(0, position - 10),
        reason: 'paused',
      });
      this.broadcastAll(party, {
        type: 'sync',
        action: 'pause',
        position,
        isPlaying: false,
        serverTime: now,
        seq: ++party.seq,
        sourceId,
      });
      return;
    }

    if (party.playback.isPlaying) {
      this.send(ws, {
        type: 'sync',
        action: 'play',
        position: this.currentPosition(party),
        isPlaying: true,
        serverTime: now,
        sourceId,
      });
      return;
    }

    const position = party.playback.position;
    party.playback = { position, isPlaying: true, updatedAt: now };
    party.lastControlAt = now;
    this.broadcastAll(party, {
      type: 'sync',
      action: 'play',
      position,
      isPlaying: true,
      serverTime: now,
      seq: ++party.seq,
      sourceId,
    });
  }

  onEnd(party, msg) {
    if (Number.isFinite(Number(msg.position))) {
      party.playback.position = clamp(Number(msg.position), 0, MAX_POSITION);
    }
    this.endParty(party, 'host-ended');
  }

  advanceQueue(party, ws, delta, msg) {
    if (party.ended) return;
    if (ws.meta.role !== 'host' || party.host !== ws) {
      this.send(ws, { type: 'error', message: 'Only the host can change the playlist.', fatal: false });
      return;
    }
    if (party.reconnecting || !party.host) {
      this.send(ws, {
        type: 'error',
        message: 'The host is reconnecting. Wait a moment.',
        fatal: false,
      });
      return;
    }

    const target = party.queueIndex + delta;
    if (target < 0 || target >= party.queue.length) {
      this.send(ws, {
        type: 'error',
        message: delta > 0 ? 'That was the last episode.' : 'This is the first episode.',
        fatal: false,
      });
      return;
    }

    this.switchEpisode(party, target, { fromEnded: Boolean(msg.fromEnded) });
  }

  switchEpisode(party, target, { fromEnded = false } = {}) {
    if (party.ended || target < 0 || target >= party.queue.length) return;

    const now = Date.now();
    const continuePlaying = party.playback.isPlaying && !fromEnded;

    if (fromEnded) {
      this.resumeStore.set(party.video, {
        position: 0,
        resumeAt: 0,
        reason: 'finished',
      });
    } else {
      const position = this.currentPosition(party);
      this.resumeStore.set(party.video, {
        position,
        resumeAt: Math.max(0, position - 10),
        reason: 'episode-switch',
      });
    }

    if (party.vote) this.cancelVote(party, 'episode-changed');

    const next = party.queue[target];
    const saved = this.resumeStore.get(next.fingerprint);
    const start =
      saved && Number(saved.resumeAt) > 1 ? clamp(Number(saved.resumeAt), 0, MAX_POSITION) : 0;

    party.queueIndex = target;
    party.video = next;
    party.playback = { position: start, isPlaying: false, updatedAt: now };
    party.queueAutoPlay = Boolean(fromEnded || continuePlaying);
    party.lastControlAt = now;
    party.lastSavedAt = 0;

    this.logger.log(
      `[party ${party.code}] episode ${target + 1}/${party.queue.length}: "${next.name}" at ${start.toFixed(1)}s${
        party.queueAutoPlay ? ' (auto-play when ready)' : ''
      }`,
    );

    this.broadcastAll(party, {
      type: 'queue:state',
      queue: this.queuePublic(party),
      video: publicVideo(next),
      playback: { ...party.playback },
      autoPlay: party.queueAutoPlay,
    });
  }

  startVote(party, ws, target) {
    if (party.ended) return;
    if (party.reconnecting || !party.host) {
      this.send(ws, {
        type: 'error',
        message: 'The host is reconnecting. Wait a moment.',
        fatal: false,
      });
      return;
    }
    if (party.vote) {
      this.send(ws, { type: 'error', message: 'A vote is already in progress.', fatal: false });
      return;
    }

    const now = Date.now();
    const position = clamp(Number(target) || 0, 0, MAX_POSITION);
    const current = this.currentPosition(party);

    if (Math.abs(position - current) < 1) {
      this.send(ws, {
        type: 'sync',
        action: 'seek',
        position: current,
        isPlaying: party.playback.isPlaying,
        serverTime: now,
        sourceId: 'vote',
      });
      return;
    }

    const eligible = new Set();
    if (party.host && party.hostClientId) eligible.add(party.hostClientId);
    for (const guest of party.guests.values()) eligible.add(guest.clientId);
    eligible.add(ws.meta.clientId);

    if (eligible.size <= 1) {
      this.seekParty(party, position, 'vote');
      return;
    }

    const vote = {
      id: randomUUID(),
      target: position,
      initiatorId: ws.meta.clientId,
      initiatorName: ws.meta.name,
      endsAt: now + VOTE_DURATION_MS,
      eligible,
      votes: new Map([[ws.meta.clientId, 'yes']]),
      timer: null,
      finished: false,
    };

    vote.timer = setTimeout(() => {
      if (party.vote?.id === vote.id) this.finishVote(party, 'timeout');
    }, VOTE_DURATION_MS);
    vote.timer.unref?.();

    party.vote = vote;
    this.logger.log(
      `[party ${party.code}] vote started by ${ws.meta.name}: skip to ${position.toFixed(1)}s`,
    );
    this.broadcastAll(party, { type: 'vote:state', vote: this.votePublic(party) });
  }

  castVote(party, ws, choice) {
    if (party.reconnecting || !party.host) {
      this.send(ws, {
        type: 'error',
        message: 'The host is reconnecting. Wait a moment.',
        fatal: false,
      });
      return;
    }
    const vote = party.vote;
    if (!vote || vote.finished) {
      this.send(ws, { type: 'error', message: 'That vote has already ended.', fatal: false });
      return;
    }
    if (!VOTE_CHOICES.has(choice)) return;
    if (!vote.eligible.has(ws.meta.clientId)) {
      this.send(ws, { type: 'error', message: 'You joined after this vote started.', fatal: false });
      return;
    }
    if (vote.votes.has(ws.meta.clientId)) {
      this.send(ws, { type: 'error', message: 'You already voted in this round.', fatal: false });
      return;
    }

    vote.votes.set(ws.meta.clientId, choice);
    this.broadcastAll(party, { type: 'vote:state', vote: this.votePublic(party) });

    if (vote.votes.size >= vote.eligible.size) {
      this.finishVote(party, 'all-voted');
    }
  }

  finishVote(party, reason) {
    const vote = party.vote;
    if (!vote || vote.finished) return;

    vote.finished = true;
    clearTimeout(vote.timer);
    party.vote = null;

    const tally = this.tally(vote);
    const passed = tally.yes > tally.no;

    this.logger.log(
      `[party ${party.code}] vote ${passed ? 'passed' : 'failed'} (${reason}): yes=${tally.yes} no=${tally.no} skip=${tally.skip}`,
    );

    this.broadcastAll(party, {
      type: 'vote:result',
      voteId: vote.id,
      passed,
      tally,
      target: vote.target,
      reason,
    });

    if (passed) this.seekParty(party, vote.target, 'vote');
  }

  seekParty(party, target, sourceId) {
    if (party.ended) return;
    const now = Date.now();
    const position = clamp(Number(target) || 0, 0, MAX_POSITION);
    party.queueAutoPlay = false;
    party.playback.position = position;
    party.playback.updatedAt = now;
    party.lastControlAt = now;

    this.resumeStore.set(party.video, {
      position,
      resumeAt: Math.max(0, position - 10),
      reason: 'progress',
    });

    this.broadcastAll(party, {
      type: 'sync',
      action: 'seek',
      position,
      isPlaying: party.playback.isPlaying,
      serverTime: now,
      seq: ++party.seq,
      sourceId,
    });
  }

  cancelVote(party, reason) {
    const vote = party.vote;
    if (!vote) return;

    clearTimeout(vote.timer);
    vote.finished = true;
    party.vote = null;
    this.broadcastAll(party, {
      type: 'vote:result',
      voteId: vote.id,
      passed: false,
      tally: this.tally(vote),
      target: vote.target,
      reason,
    });
  }

  removeVoter(party, clientId) {
    const vote = party.vote;
    if (!vote || vote.finished || !vote.eligible.has(clientId)) return;

    vote.eligible.delete(clientId);
    vote.votes.delete(clientId);
    this.broadcastAll(party, { type: 'vote:state', vote: this.votePublic(party) });

    if (vote.votes.size >= vote.eligible.size) {
      this.finishVote(party, 'all-voted');
    }
  }

  onClose(ws) {
    const meta = ws.meta;
    if (!meta) return;
    const party = this.parties.get(meta.code);
    if (!party) return;

    if (meta.role === 'host') {
      if (party.host === ws) this.hostGone(party);
      return;
    }

    const guest = party.guests.get(meta.clientId);
    if (guest && guest.ws === ws) {
      party.guests.delete(meta.clientId);
      this.removeVoter(party, meta.clientId);
      this.logger.log(`[party ${party.code}] guest left (${guest.name})`);
      this.broadcastParticipants(party);
    }
  }

  hostGone(party) {
    if (party.ended || party.reconnecting) return;

    const wasPlaying = party.playback.isPlaying;
    const position = clamp(this.currentPosition(party), 0, MAX_POSITION);
    party.host = null;
    party.reconnecting = true;
    party.hostWasPlaying = wasPlaying;
    party.playback = { position, isPlaying: false, updatedAt: Date.now() };
    party.queueAutoPlay = false;

    this.resumeStore.set(party.video, {
      position,
      resumeAt: Math.max(0, position - 10),
      reason: 'host-disconnect',
    });

    this.cancelVote(party, 'host-disconnected');
    if (party.hostClientId) this.removeVoter(party, party.hostClientId);

    this.logger.log(
      `[party ${party.code}] host disconnected, waiting ${Math.round(HOST_GRACE_MS / 1000)}s`,
    );
    this.broadcastParticipants(party);
    this.broadcastGuests(party, { type: 'host:reconnecting', graceMs: HOST_GRACE_MS });

    party.endTimer = setTimeout(() => {
      party.endTimer = null;
      if (party.ended || party.host) return;
      if (party.guests.size > 0) {
        this.promoteHost(party);
      } else {
        this.endParty(party, 'host-disconnect');
      }
    }, HOST_GRACE_MS);
    party.endTimer.unref?.();
  }

  promoteHost(party) {
    if (party.ended || party.host) return;

    const guests = [...party.guests.values()].filter(
      (guest) => guest.ws && guest.ws.readyState === WebSocket.OPEN,
    );
    if (!guests.length) {
      this.endParty(party, 'host-disconnect');
      return;
    }

    const ready = guests.filter((guest) => guest.ready);
    let pool = ready;
    if (!pool.length) {
      const bestProgress = Math.max(...guests.map((guest) => Number(guest.progress) || 0));
      pool = guests.filter((guest) => (Number(guest.progress) || 0) >= bestProgress);
    }

    const chosen = pool[Math.floor(Math.random() * pool.length)];
    const oldToken = party.hostToken;
    const hostToken = randomUUID();

    party.retiredHostTokens.add(oldToken);
    if (party.retiredHostTokens.size > 8) {
      party.retiredHostTokens.delete(party.retiredHostTokens.values().next().value);
    }
    party.hostToken = hostToken;
    party.guests.delete(chosen.clientId);
    party.host = chosen.ws;
    party.hostClientId = chosen.clientId;
    party.hostName = chosen.name;
    party.hostReady = Boolean(chosen.ready);
    party.hostProgress = Number(chosen.progress) || 0;
    party.hostMode = chosen.mode === 'stream' ? 'stream' : 'download';
    party.reconnecting = false;
    party.hostWasPlaying = false;
    party.queueAutoPlay = false;
    chosen.ws.meta.role = 'host';

    this.logger.log(
      `[party ${party.code}] promoted ${chosen.name} to host (${party.hostReady ? 'ready' : 'not ready'})`,
    );

    this.send(chosen.ws, {
      type: 'host:promoted',
      token: hostToken,
      hostName: chosen.name,
      playback: { ...party.playback },
      queue: this.queuePublic(party),
      video: publicVideo(party.video),
    });

    this.broadcastGuests(party, {
      type: 'host:changed',
      hostName: chosen.name,
      reason: 'host-disconnect',
    });

    const now = Date.now();
    this.broadcastGuests(party, {
      type: 'sync',
      action: 'pause',
      position: party.playback.position,
      isPlaying: false,
      serverTime: now,
      seq: ++party.seq,
      sourceId: 'host-promoted',
    });
    this.broadcastParticipants(party);
  }

  endParty(party, reason) {
    if (party.ended) return;
    party.ended = true;
    party.reconnecting = false;
    if (party.endTimer) {
      clearTimeout(party.endTimer);
      party.endTimer = null;
    }
    if (party.vote) {
      clearTimeout(party.vote.timer);
      party.vote = null;
    }

    const position = clamp(party.playback.position, 0, MAX_POSITION);
    const resumeAt = reason === 'host-ended' ? position : Math.max(0, position - 10);

    this.resumeStore.set(party.video, { position, resumeAt, reason });
    this.logger.log(
      `[party ${party.code}] ended (${reason}) at ${position.toFixed(1)}s, resume at ${resumeAt.toFixed(1)}s`,
    );

    this.broadcastAll(party, { type: 'party:ended', reason, position, resumeAt });

    const timer = setTimeout(() => {
      for (const guest of party.guests.values()) {
        closeSocket(guest.ws, 'Party ended');
      }
      closeSocket(party.host, 'Party ended');
      this.parties.delete(party.code);
    }, END_LINGER_MS);
    timer.unref?.();
  }

  broadcastParticipants(party) {
    const participants = [];
    if (party.hostClientId) {
      participants.push({
        id: party.hostClientId,
        role: 'host',
        name: party.hostName,
        ready: party.hostReady,
        progress: party.hostProgress,
        mode: party.hostMode,
        online: Boolean(party.host),
      });
    }
    for (const guest of party.guests.values()) {
      participants.push({
        id: guest.clientId,
        role: 'guest',
        name: guest.name,
        ready: guest.ready,
        progress: guest.progress,
        mode: guest.mode,
        online: true,
      });
    }

    this.broadcastAll(party, {
      type: 'participants',
      participants,
      reconnecting: party.reconnecting,
    });
  }

  broadcastGuests(party, payload) {
    for (const guest of party.guests.values()) {
      this.send(guest.ws, payload);
    }
  }

  broadcastAll(party, payload) {
    this.send(party.host, payload);
    for (const guest of party.guests.values()) {
      this.send(guest.ws, payload);
    }
  }

  send(ws, payload) {
    if (!ws || ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // The close handler will clean up.
    }
  }

  fail(ws, message) {
    this.send(ws, { type: 'error', message, fatal: true });
    closeSocket(ws, 'Join failed');
  }

  votePublic(party) {
    const vote = party.vote;
    if (!vote) return null;
    return {
      id: vote.id,
      target: vote.target,
      initiatorId: vote.initiatorId,
      initiatorName: vote.initiatorName,
      endsAt: vote.endsAt,
      eligibleIds: [...vote.eligible],
      votes: Object.fromEntries(vote.votes),
      tally: this.tally(vote),
      votedCount: vote.votes.size,
      eligibleCount: vote.eligible.size,
    };
  }

  tally(vote) {
    const result = { yes: 0, no: 0, skip: 0 };
    for (const choice of vote.votes.values()) {
      if (result[choice] != null) result[choice] += 1;
    }
    return result;
  }

  checkSockets() {
    for (const ws of this.sockets) {
      if (!ws.isAlive) {
        try {
          ws.terminate();
        } catch {
          // already gone
        }
        continue;
      }
      ws.isAlive = false;
      try {
        ws.ping();
      } catch {
        // close event handles it
      }
    }

    const now = Date.now();
    for (const [code, party] of this.parties) {
      if (party.ended) continue;
      if (!party.host && party.guests.size === 0 && now - party.createdAt > 10 * 60 * 1000) {
        this.parties.delete(code);
        this.logger.log(`[party ${code}] removed stale empty party`);
      }
    }
  }

  makeCode() {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      let code = '';
      const bytes = randomBytes(5);
      for (const byte of bytes) {
        code += CODE_ALPHABET[byte % CODE_ALPHABET.length];
      }
      if (!this.parties.has(code)) return code;
    }
    throw new Error('Could not allocate a party code');
  }

  shutdown() {
    clearInterval(this.pingTimer);
    clearInterval(this.playbackTimer);

    for (const party of this.parties.values()) {
      if (party.ended) continue;
      party.ended = true;
      if (party.endTimer) clearTimeout(party.endTimer);
      if (party.vote) {
        clearTimeout(party.vote.timer);
        party.vote = null;
      }

      const position = clamp(party.playback.position, 0, MAX_POSITION);
      const resumeAt = Math.max(0, position - 10);
      this.resumeStore.set(party.video, {
        position,
        resumeAt,
        reason: 'server-shutdown',
      });
      this.broadcastAll(party, {
        type: 'party:ended',
        reason: 'server-shutdown',
        position,
        resumeAt,
      });
    }

    this.resumeStore.flushSync();

    for (const ws of this.sockets) {
      closeSocket(ws, 'Server shutting down');
    }
    this.sockets.clear();
    this.parties.clear();
  }
}

export function publicVideo(video) {
  return {
    id: video.id,
    name: video.name,
    size: video.size,
    mime: video.mime,
    relativePath: video.relativePath,
    folder: video.folder,
  };
}

function cleanName(value, fallback) {
  const name = String(value || '').trim().slice(0, 40);
  return name || fallback;
}

function clamp(value, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return min;
  return Math.min(max, Math.max(min, n));
}

function closeSocket(ws, reason) {
  if (!ws) return;
  try {
    ws.close(1000, String(reason).slice(0, 120));
  } catch {
    try {
      ws.terminate();
    } catch {
      // already closed
    }
  }
}
