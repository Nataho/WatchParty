import { api } from './api.js';
import { appUrl, inviteUrl as createInviteUrl, publicUrl } from './base.js';
import { buildBlob, ensureCached, isFullyCached } from './download.js';
import { PartySocket } from './net.js';
import { Player } from './player.js';
import { UploadDialog } from './upload-ui.js';
import { VoteDialog } from './vote-ui.js';
import {
  confirmDialog,
  copyText,
  escapeHtml,
  formatBytes,
  formatSpeed,
  formatTime,
  icon,
  initials,
  toast,
} from './ui.js';

const DRIFT_LIMIT = 0.7;
const STREAM_HEAD_START_BYTES = 50 * 1024 * 1024;
const STREAM_FALLBACK_MS = 12_000;

export class Room {
  constructor({ code, role, token, name, info }) {
    this.code = String(code || '').toUpperCase();
    this.role = role;
    this.token = token || null;
    this.name = name;
    this.info = info;
    this.video = info?.video || {
      id: '',
      name: 'Movie',
      size: 0,
      mime: 'video/mp4',
      relativePath: '',
      folder: '',
    };
    this.playback = info?.playback || { position: 0, isPlaying: false, updatedAt: Date.now() };
    this.queue = Array.isArray(info?.queue?.items) ? info.queue.items : [];
    this.queueIndex = Math.max(0, Number(info?.queue?.index) || 0);
    this.videoEpoch = 0;

    this.app = document.getElementById('app');
    this.stageFrame = null;
    this.peopleList = null;
    this.syncPill = null;
    this.banner = null;
    this.bannerText = null;
    this.videoTitle = null;
    this.videoSub = null;

    this.socket = null;
    this.player = null;
    this.blobUrl = null;
    this.downloadAbort = null;
    this.downloadStarted = false;
    this.lastProgress = null;
    this.lastStatusAt = 0;
    this.lastSync = null;
    this.participants = [];
    this.ready = false;
    this.ended = false;
    this.destroyed = false;
    this.hasJoinedOnce = false;
    this.heartbeatTimer = null;
    this.syncWarnTimer = null;
    this.autoplayBlocked = false;
    this.voteActive = false;
    this.voteId = null;
    this.hostReconnecting = false;
    this.voteDialog = null;
    this.uploadDialog = null;
    this.pendingSeek = false;
    this.playbackMode = null;
    this.streamReady = false;
    this.prefetchAbort = null;
    this.streamBufferTimer = null;
    this.streamStartedAt = 0;
    this.streamFallbackShown = false;
    this.streamTargetBytes = 0;
    this.streamBytes = 0;
    this.streamWaitShown = false;
    this.network = null;
    this.networkPromise = null;
    this.boundBeforeUnload = () => {
      this.socket?.close();
    };
  }

  start() {
    this.render();
    this.bindChrome();

    this.voteDialog = new VoteDialog({
      onVote: (choice) => this.socket?.send('vote:cast', { choice }),
      now: () => this.socket?.serverNow() || Date.now(),
    });

    this.socket = new PartySocket({
      code: this.code,
      role: this.role,
      token: this.token,
      name: this.name,
      onEvent: (type, payload) => this.onSocket(type, payload),
    });
    this.socket.connect();

    void this.preparePlayback();
    window.addEventListener('beforeunload', this.boundBeforeUnload);
    document.title = `Party ${this.code} · Watch Party`;
  }

  render() {
    const sub = this.stageSubText();

    this.app.innerHTML = `
      <main class="room">
        <header class="room-top">
          <span class="brand">
            <span class="brand-mark">${icon('play', 19)}</span>
            <span class="brand-name">WATCH<span>PARTY</span></span>
          </span>
          <div class="room-top-mid">
            <span class="code-chip"><span class="dot"></span>${this.code}</span>
            <button class="icon-btn" type="button" data-copy aria-label="Copy invite link">${icon('copy')}</button>
          </div>
          <button class="btn btn-ghost btn-sm" type="button" data-leave>${icon('x')} Leave</button>
        </header>

        <div class="room-main">
          <section class="stage">
            <div class="stage-frame" id="stage-frame"></div>
            <div class="room-banner" id="room-banner" hidden>
              ${icon('wifi-off')}<span id="room-banner-text"></span>
            </div>
            <div class="stage-meta">
              <div>
                <h1 class="video-title" id="video-title">${escapeHtml(this.video.name)}</h1>
                <p class="video-sub" id="video-sub">${escapeHtml(sub)}</p>
              </div>
              <span class="sync-pill" id="sync-pill"><span class="dot"></span>Connecting…</span>
            </div>
          </section>

          <aside class="sidebar">
            <section class="side-block">
              <h2>Party code</h2>
              <div class="party-code">${this.code}</div>
              <button class="btn btn-primary btn-block" type="button" data-copy>
                ${icon('link')} Copy invite link
              </button>
            </section>

            <section class="side-block">
              <h2>In the room</h2>
              <ul class="people" id="people"></ul>
            </section>

            <section class="side-block">
              <h2>Library</h2>
              <button class="btn btn-ghost btn-block" type="button" data-upload>
                ${icon('download')} Add a movie
              </button>
              <p class="fine-print">Adds it to the server library for a future party. It does not change this one.</p>
            </section>

            <div id="host-tools-slot">${this.hostToolsHtml()}</div>
          </aside>
        </div>
      </main>`;

    this.stageFrame = document.getElementById('stage-frame');
    this.peopleList = document.getElementById('people');
    this.syncPill = document.getElementById('sync-pill');
    this.banner = document.getElementById('room-banner');
    this.bannerText = document.getElementById('room-banner-text');
    this.videoTitle = document.getElementById('video-title');
    this.videoSub = document.getElementById('video-sub');

    this.renderParticipants();
    this.setSync('Connecting…');
    this.renderDownloadPanel();
  }

  stageSubText(duration = 0) {
    const bits = [];
    if (this.video.folder) bits.push(this.video.folder);
    bits.push(this.role === 'host' ? 'Hosting' : 'Guest', formatBytes(this.video.size));
    if (duration > 0) bits.push(formatTime(duration));
    return bits.join(' · ');
  }

  bindChrome() {
    for (const button of document.querySelectorAll('[data-copy]')) {
      button.addEventListener('click', async () => {
        const invite = await this.inviteUrl();
        const ok = await copyText(invite);
        toast(ok ? 'Invite link copied.' : 'Could not copy. Select the link manually.', ok ? 'good' : 'error');
      });
    }

    document.querySelector('[data-leave]')?.addEventListener('click', () => this.leave());
    document.querySelector('[data-upload]')?.addEventListener('click', () => this.openUpload());
    this.bindHostTools();
  }

  async inviteUrl() {
    if (publicUrl) return createInviteUrl(this.code);

    let origin = window.location.origin;

    if (isLoopbackHost(window.location.hostname)) {
      if (!this.network) {
        this.networkPromise ??= api
          .health()
          .then((data) => {
            this.network = data.network || null;
          })
          .catch(() => {});
        await this.networkPromise;
      }
      if (this.network?.preferred) origin = this.network.preferred;
    }

    const pathname = new URL(document.baseURI).pathname || '/';
    const path = pathname.endsWith('/') ? pathname : `${pathname}/`;
    return new URL(`#/party/${this.code}`, `${origin}${path}`).href;
  }

  openUpload() {
    if (this.uploadDialog?.dialog?.open) return;
    const dialog = new UploadDialog({
      defaultFolder: this.video.folder || '',
      onComplete: async (result) => {
        const name = result.video?.name || result.upload?.name || 'Movie';
        toast(`Added ${name} to the library.`, 'good');
      },
    });
    this.uploadDialog = dialog;
    void dialog.open();
  }

  renderParticipants() {
    if (!this.peopleList) return;
    if (!this.participants.length) {
      this.peopleList.innerHTML =
        '<li class="person"><span class="avatar">…</span><span class="person-main"><span class="person-name">Connecting…</span></span></li>';
      return;
    }

    this.peopleList.innerHTML = this.participants
      .map((person) => {
        const isHost = person.role === 'host';
        const offline = person.online === false;
        const mode = person.mode === 'stream' ? 'stream' : 'download';
        let status = 'Joining…';
        let statusClass = '';
        if (offline) {
          status = 'Reconnecting…';
          statusClass = 'is-offline';
        } else if (person.ready) {
          status = isHost ? 'Host · ready' : 'Ready';
          statusClass = 'is-ready';
        } else if (mode === 'stream') {
          status =
            person.progress > 0
              ? `Buffering ${Math.min(99, Math.round(person.progress * 100))}%`
              : 'Buffering…';
        } else if (person.progress > 0) {
          status = `Downloading ${Math.min(99, Math.round(person.progress * 100))}%`;
        }

        return `
          <li class="person ${isHost ? 'is-host' : ''} ${offline ? 'is-offline' : ''}">
            <span class="avatar">${escapeHtml(initials(person.name))}</span>
            <span class="person-main">
              <span class="person-name">${escapeHtml(person.name)} ${isHost ? '<em>host</em>' : ''}</span>
              <span class="person-status ${statusClass}">${status}</span>
            </span>
          </li>`;
      })
      .join('');
  }

  hostToolsHtml() {
    const total = this.queue.length;
    const index = total ? Math.min(Math.max(0, this.queueIndex), total - 1) : 0;
    const current = this.queue[index] || this.video;
    const next = this.queue[index + 1];
    const isHost = this.role === 'host';

    const queueBlock =
      total > 1
        ? `<div class="queue-box">
             <div class="queue-head">
               <span class="queue-kicker">Playlist</span>
               <span class="queue-count">${index + 1} / ${total}</span>
             </div>
             <p class="queue-title">${escapeHtml(current.name || this.video.name)}</p>
             <p class="queue-next">${next ? `Next: ${escapeHtml(next.name)}` : 'Last episode in this folder'}</p>
             ${
               isHost
                 ? `<div class="queue-actions">
                      <button class="btn btn-ghost btn-sm" type="button" data-prev ${
                        index <= 0 ? 'disabled' : ''
                      }>${icon('arrow-left', 15)} Previous</button>
                      <button class="btn btn-ghost btn-sm" type="button" data-next ${
                        index >= total - 1 ? 'disabled' : ''
                      }>Next ${icon('arrow-right', 15)}</button>
                    </div>`
                 : ''
             }
           </div>`
        : '';

    if (isHost) {
      return `
        <section class="side-block host-tools">
          <h2>Host</h2>
          ${queueBlock}
          <p>Everyone can play and pause. Moving the timeline starts a majority vote. If you disconnect, another viewer takes over after 10 seconds.</p>
          <button class="btn btn-danger-ghost btn-block" type="button" data-end>
            ${icon('power')} End party
          </button>
        </section>`;
    }

    return `
      <section class="side-block side-note">
        <p><strong>Shared controls.</strong> Anyone can play or pause. Dragging the timeline starts a vote: yes, no, or skip. Yes must beat no. If the host disconnects, another viewer becomes host after 10 seconds.</p>
        ${queueBlock}
      </section>`;
  }

  renderHostTools() {
    const slot = document.getElementById('host-tools-slot');
    if (!slot) return;
    slot.innerHTML = this.hostToolsHtml();
    this.bindHostTools();
    this.updateStageSub(this.player?.durationValue || 0);
  }

  bindHostTools() {
    const slot = document.getElementById('host-tools-slot');
    if (!slot) return;
    slot.querySelector('[data-end]')?.addEventListener('click', () => this.leave());
    slot.querySelector('[data-prev]')?.addEventListener('click', () => this.requestQueue(-1));
    slot.querySelector('[data-next]')?.addEventListener('click', () => this.requestQueue(1));
  }

  setRole(role) {
    if (role !== 'host' && role !== 'guest') return;
    if (this.role === role) {
      this.renderHostTools();
      return;
    }

    this.role = role;
    if (role === 'guest') {
      this.token = null;
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.player) this.player.role = role;
    this.socket?.setIdentity({
      role,
      token: role === 'host' ? this.token : null,
      name: this.name,
    });
    this.renderHostTools();
    if (role === 'host' && this.ready) this.startHeartbeat();
  }

  applyQueue(queue) {
    if (!queue || !Array.isArray(queue.items)) return;
    this.queue = queue.items;
    const max = Math.max(0, this.queue.length - 1);
    this.queueIndex = Math.min(Math.max(0, Number(queue.index) || 0), max);
    this.renderHostTools();
  }

  requestQueue(delta) {
    if (this.role !== 'host' || this.destroyed || this.ended) return;
    const target = this.queueIndex + delta;
    if (target < 0 || target >= this.queue.length) return;
    if (!this.socket?.joined) {
      toast('Reconnecting. Try again in a moment.', 'error');
      return;
    }
    this.socket.send(delta > 0 ? 'queue:next' : 'queue:previous');
  }

  switchVideo(video, playback) {
    if (!video || !video.id || this.destroyed || this.ended) return;

    this.videoEpoch += 1;
    this.video = { ...this.video, ...video };
    this.playback = playback
      ? { ...playback }
      : { position: 0, isPlaying: false, updatedAt: Date.now() };
    this.lastSync = null;
    this.voteActive = false;
    this.voteId = null;
    this.voteDialog?.close();
    this.pendingSeek = false;
    this.autoplayBlocked = false;

    this.clearStreamBuffer();
    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.downloadAbort?.abort();
    this.downloadAbort = null;
    this.downloadStarted = false;
    this.lastProgress = null;
    this.ready = false;
    this.streamReady = false;
    this.streamWaitShown = false;
    this.streamTargetBytes = 0;
    this.streamBytes = 0;
    this.streamFallbackShown = false;

    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }

    if (this.videoTitle) this.videoTitle.textContent = this.video.name;
    this.updateStageSub(0);
    this.setSync('Next episode');
    this.hideBanner();
    this.renderHostTools();
    document.title = `${this.video.name} · Party ${this.code}`;
    void this.preparePlayback();
  }

  onQueueState(payload) {
    if (!payload) return;
    this.applyQueue(payload.queue);
    if (payload.video) {
      this.switchVideo(payload.video, payload.playback);
    } else {
      this.renderHostTools();
    }
  }

  onHostPromoted(payload) {
    if (!payload) return;

    this.hostReconnecting = false;
    this.hideBanner();
    this.token = payload.token || null;
    if (payload.hostName) this.name = payload.hostName;
    try {
      if (this.token) sessionStorage.setItem(`wp-host-${this.code}`, this.token);
    } catch {
      // sessionStorage can be blocked; the party still works until refresh
    }

    this.socket?.setIdentity({ role: 'host', token: this.token, name: this.name });
    this.setRole('host');
    this.applyQueue(payload.queue);

    if (payload.video && payload.video.relativePath !== this.video.relativePath) {
      this.switchVideo(payload.video, payload.playback);
    } else {
      this.player?.pause();
      this.setSync('Paused');
      this.lastSync = null;
      if (payload.playback) this.playback = { ...payload.playback };
      if (this.ready && this.player) {
        this.handleSync(
          {
            action: 'pause',
            position: Number(payload.playback?.position) || 0,
            isPlaying: false,
            serverTime: Number(payload.playback?.updatedAt) || Date.now(),
          },
          true,
        );
      }
    }

    this.renderHostTools();
    toast('You are hosting this party now.', 'good', 6000);
  }

  onHostChanged(payload) {
    this.hostReconnecting = false;
    this.hideBanner();
    this.player?.pause();
    this.setSync('Host changed', 'warn');
    toast(`${payload?.hostName || 'Another guest'} is now hosting.`, 'good', 5000);
  }

  async preparePlayback() {
    if (this.destroyed || this.ended) return;

    const video = this.video;
    const epoch = this.videoEpoch;
    let cached = false;
    try {
      cached = await isFullyCached(video);
    } catch {
      cached = false;
    }
    if (this.destroyed || this.ended || epoch !== this.videoEpoch) return;

    if (cached) {
      this.playbackMode = 'download';
      this.beginDownload();
      return;
    }
    if (this.playbackMode === 'download') {
      this.beginDownload();
      return;
    }
    if (this.playbackMode === 'stream') {
      this.beginStream();
      return;
    }
    this.renderModeChoice();
  }

  renderModeChoice() {
    if (!this.stageFrame || this.destroyed) return;
    const context = this.video.folder
      ? `${this.video.folder} · ${formatBytes(this.video.size)}`
      : formatBytes(this.video.size);
    const hostNote =
      this.role === 'host'
        ? '<p class="mode-note">Host tip: download first for the most stable party clock. Guests can still stream.</p>'
        : '';

    this.stageFrame.innerHTML = `
      <div class="mode-panel">
        <div class="mode-head">
          <p class="eyebrow">HOW DO YOU WANT TO WATCH?</p>
          <h2>${escapeHtml(this.video.name)}</h2>
          <p class="mode-context">${escapeHtml(context)}</p>
        </div>
        <div class="mode-options">
          <button class="mode-option" type="button" data-mode="download">
            <span class="mode-icon">${icon('download')}</span>
            <span class="mode-title">Download everything</span>
            <span class="mode-text">Wait for the full copy. Smoothest playback and saved in this browser for next time.</span>
            <span class="mode-meta">${formatBytes(this.video.size)}</span>
          </button>
          <button class="mode-option" type="button" data-mode="stream">
            <span class="mode-icon mode-icon-stream">${icon('play')}</span>
            <span class="mode-title">Stream now</span>
            <span class="mode-text">Buffer up to the first 50 MB, then play. The rest loads from the server; nothing is saved for next time.</span>
            <span class="mode-meta">${formatBytes(Math.min(STREAM_HEAD_START_BYTES, Number(this.video.size) || STREAM_HEAD_START_BYTES))} head start</span>
          </button>
        </div>
        ${hostNote}
      </div>`;

    for (const button of this.stageFrame.querySelectorAll('[data-mode]')) {
      button.addEventListener('click', () => this.choosePlaybackMode(button.dataset.mode));
    }
  }

  choosePlaybackMode(mode) {
    if (this.destroyed || this.ended || this.playbackMode) return;
    this.playbackMode = mode === 'stream' ? 'stream' : 'download';
    if (this.playbackMode === 'stream') this.beginStream();
    else this.beginDownload();
  }

  createPlayer() {
    const epoch = this.videoEpoch;
    const current = () =>
      !this.destroyed && !this.ended && epoch === this.videoEpoch;

    return new Player(this.stageFrame, {
      role: this.role,
      onHostPlay: () => current() && this.requestPlay(),
      onHostPause: () => current() && this.requestPause(),
      onHostSeek: (position) => current() && this.requestSeek(position),
      onHostEnded: () => current() && this.onLocalEnded(),
      onReady: ({ duration }) => current() && this.onPlayerReady(duration),
      onError: (error) => current() && this.onPlayerError(error),
      onWaiting: () => current() && this.onPlayerWaiting(),
      onPlaying: () => current() && this.onPlayerPlaying(),
    });
  }

  beginStream() {
    if (this.destroyed || this.ended) return;

    this.streamReady = false;
    this.ready = false;
    this.streamTargetBytes = 0;
    this.streamBytes = 0;
    this.player = this.createPlayer();
    this.player.setSource(appUrl(`/api/videos/${encodeURIComponent(this.video.id)}/file`), {
      preload: 'metadata',
    });
    this.player.showOverlay({
      kicker: 'STREAMING',
      title: 'Preparing stream',
      text: 'Looking up the movie…',
      loading: true,
    });
    this.sendStatus(false, 0, 'stream');
  }

  renderStreamPrep() {
    if (!this.stageFrame || this.destroyed) return;
    const target = this.streamTargetBytes;
    const wholeFile = target >= (Number(this.video.size) || 0) - 1;

    this.stageFrame.innerHTML = `
      <div class="download-panel">
        <div class="download-icon">${icon('play')}</div>
        <p class="eyebrow">STREAMING</p>
        <h2>${wholeFile ? 'Buffering the movie' : 'Buffering the first 50 MB'}</h2>
        <p class="download-file">${escapeHtml(this.video.name)}</p>
        <div class="progress"><div class="progress-fill" id="stream-fill"></div></div>
        <div class="download-stats">
          <span id="stream-pct">0%</span>
          <span id="stream-size">${formatBytes(0)} / ${formatBytes(target)}</span>
        </div>
        <p class="download-speed" id="stream-speed">Starting…</p>
        <p class="fine-print">Playback starts after the head start. The rest streams from the server.</p>
        <div class="ended-actions">
          <button class="btn btn-ghost" type="button" data-stream-download>Download the whole movie instead</button>
        </div>
      </div>`;

    this.streamFill = document.getElementById('stream-fill');
    this.streamPct = document.getElementById('stream-pct');
    this.streamSize = document.getElementById('stream-size');
    this.streamSpeed = document.getElementById('stream-speed');

    this.stageFrame.querySelector('[data-stream-download]')?.addEventListener('click', () => {
      this.prefetchAbort?.abort();
      this.switchToDownload();
    });
  }

  updateStreamPrepUi(done, target, speed) {
    const fraction = target > 0 ? Math.min(1, done / target) : 0;
    if (this.streamFill) this.streamFill.style.width = `${(fraction * 100).toFixed(1)}%`;
    if (this.streamPct) this.streamPct.textContent = `${Math.floor(fraction * 100)}%`;
    if (this.streamSize) {
      this.streamSize.textContent = `${formatBytes(Math.min(done, target))} / ${formatBytes(target)}`;
    }
    if (this.streamSpeed) {
      if (speed > 0) {
        const remaining = Math.max(0, target - done);
        this.streamSpeed.textContent = `${formatSpeed(speed)} · about ${formatTime(
          Math.max(1, Math.ceil(remaining / speed)),
        )} left`;
      } else {
        this.streamSpeed.textContent = 'Downloading the head start…';
      }
    }
  }

  async prefetchStreamHead() {
    this.prefetchAbort?.abort();
    const controller = new AbortController();
    this.prefetchAbort = controller;
    const { signal } = controller;

    const fileSize = Number(this.video.size) || 0;
    const target = this.streamTargetBytes;
    const chunkSize = 2 * 1024 * 1024;
    const totalChunks = Math.max(1, Math.ceil(target / chunkSize));

    let cursor = 0;
    let done = 0;
    let speed = 0;
    let lastTime = performance.now();
    let lastDone = 0;

    const update = () => {
      this.streamBytes = done;
      this.updateStreamPrepUi(done, target, speed);
      this.sendStatus(false, target > 0 ? done / target : 0, 'stream');
    };

    update();

    const fetchHeadChunk = async (index) => {
      const start = index * chunkSize;
      const end = Math.min(start + chunkSize, target, fileSize) - 1;
      const length = end - start + 1;
      let attempt = 0;

      for (;;) {
        if (signal.aborted) throw abortError();
        try {
          const response = await fetch(
            appUrl(`/api/videos/${encodeURIComponent(this.video.id)}/file`),
            {
              headers: { Range: `bytes=${start}-${end}` },
              signal,
            },
          );
          if (response.status !== 206) {
            throw new Error(`The server returned ${response.status} for the head start.`);
          }
          const blob = await response.blob();
          if (blob.size !== length) {
            throw new Error('The head start arrived incomplete.');
          }
          return blob.size;
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          attempt += 1;
          if (attempt > 3) throw error;
          await waitFor(350 * 2 ** (attempt - 1), signal);
        }
      }
    };

    const worker = async () => {
      for (;;) {
        if (signal.aborted) throw abortError();
        const index = cursor;
        cursor += 1;
        if (index >= totalChunks) return;

        const bytes = await fetchHeadChunk(index);
        done += bytes;

        const now = performance.now();
        const elapsed = (now - lastTime) / 1000;
        if (elapsed >= 0.4) {
          speed = (done - lastDone) / elapsed;
          lastTime = now;
          lastDone = done;
        }
        update();
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(3, totalChunks) }, () => worker()),
      );
      if (this.destroyed || this.ended || signal.aborted) return;

      this.prefetchAbort = null;
      this.streamBytes = done;
      this.updateStreamPrepUi(done, target, speed);
      this.sendStatus(false, 1, 'stream');
      this.startStreamPlayer();
    } catch (error) {
      if (this.destroyed || this.ended || error?.name === 'AbortError') return;
      this.prefetchAbort = null;
      this.showStreamPrepError(error);
    }
  }

  startStreamPlayer() {
    if (this.destroyed || this.ended) return;
    this.player = this.createPlayer();
    this.player.setSource(appUrl(`/api/videos/${encodeURIComponent(this.video.id)}/file`), {
      preload: 'auto',
    });
    this.player.showOverlay({
      kicker: 'STREAMING',
      title: 'Opening stream',
      text: 'Starting playback…',
      loading: true,
    });
  }

  showStreamPrepError(error) {
    if (!this.stageFrame) return;
    this.stageFrame.innerHTML = `
      <div class="download-panel">
        <div class="download-icon">${icon('alert')}</div>
        <p class="eyebrow">STREAM FAILED</p>
        <h2>Could not prepare the stream</h2>
        <p class="download-error">${escapeHtml(error?.message || 'The server did not answer.')}</p>
        <div class="ended-actions">
          <button class="btn btn-primary" type="button" data-stream-retry>Try again</button>
          <button class="btn btn-ghost" type="button" data-stream-download>Download instead</button>
        </div>
      </div>`;

    this.stageFrame.querySelector('[data-stream-retry]')?.addEventListener('click', () => {
      this.beginStream();
    });
    this.stageFrame.querySelector('[data-stream-download]')?.addEventListener('click', () => {
      this.switchToDownload();
    });
  }

  showStreamPrefetchOverlay(done, target) {
    if (!this.player) return;
    const size = Number(this.video.size) || 0;
    const wholeMovie = this.streamStartPosition < 0.5 && target >= size - 1;
    const from =
      this.streamStartPosition > 1 ? ` from ${formatTime(this.streamStartPosition)}` : '';

    this.player.showOverlay({
      kicker: 'STREAMING',
      title: wholeMovie ? 'Buffering the movie' : 'Buffering the head start',
      text: `${formatBytes(Math.min(done, target))} of ${formatBytes(target)} downloaded${from}. Playback starts after the head start.`,
      progress: target > 0 ? Math.min(1, done / target) : 0,
      actionLabel: 'Download instead',
      onAction: () => this.switchToDownload(),
    });
  }

  async startStreamPrefetch(duration) {
    if (!this.player || this.destroyed || this.ended) return;

    this.prefetchAbort?.abort();
    const controller = new AbortController();
    this.prefetchAbort = controller;
    const { signal } = controller;

    const fileSize = Number(this.video.size) || 0;
    const message = this.lastSync || this.playbackToMessage(this.playback);
    const partyPosition = Math.min(
      Math.max(0, this.expectedPosition(message)),
      Math.max(0, duration - 0.25),
    );
    this.streamStartPosition = partyPosition;

    const byteOffset =
      fileSize > 0 && duration > 0
        ? Math.floor((partyPosition / duration) * fileSize)
        : 0;
    const startByte = Math.max(0, Math.min(Math.max(0, fileSize - 1), byteOffset));
    const target = Math.max(1, Math.min(STREAM_HEAD_START_BYTES, fileSize - startByte));
    this.streamTargetBytes = target;
    this.streamBytes = 0;

    const chunkSize = 2 * 1024 * 1024;
    const totalChunks = Math.max(1, Math.ceil(target / chunkSize));

    let cursor = 0;
    let done = 0;
    let speed = 0;
    let lastTime = performance.now();
    let lastDone = 0;

    const update = () => {
      this.streamBytes = done;
      this.showStreamPrefetchOverlay(done, target);
      this.sendStatus(false, target > 0 ? done / target : 0, 'stream');
    };

    update();

    const fetchHeadChunk = async (index) => {
      const start = startByte + index * chunkSize;
      const end = Math.min(start + chunkSize, startByte + target, fileSize) - 1;
      const length = end - start + 1;
      let attempt = 0;

      for (;;) {
        if (signal.aborted) throw abortError();
        try {
          const response = await fetch(
            appUrl(`/api/videos/${encodeURIComponent(this.video.id)}/file`),
            {
              headers: { Range: `bytes=${start}-${end}` },
              signal,
            },
          );
          if (response.status !== 206) {
            throw new Error(`The server returned ${response.status} for the head start.`);
          }
          const blob = await response.blob();
          if (blob.size !== length) {
            throw new Error('The head start arrived incomplete.');
          }
          return blob.size;
        } catch (error) {
          if (error?.name === 'AbortError') throw error;
          attempt += 1;
          if (attempt > 3) throw error;
          await waitFor(350 * 2 ** (attempt - 1), signal);
        }
      }
    };

    const worker = async () => {
      for (;;) {
        if (signal.aborted) throw abortError();
        const index = cursor;
        cursor += 1;
        if (index >= totalChunks) return;

        const bytes = await fetchHeadChunk(index);
        done += bytes;

        const now = performance.now();
        const elapsed = (now - lastTime) / 1000;
        if (elapsed >= 0.4) {
          speed = (done - lastDone) / elapsed;
          lastTime = now;
          lastDone = done;
        }
        update();
      }
    };

    try {
      await Promise.all(
        Array.from({ length: Math.min(3, totalChunks) }, () => worker()),
      );
      if (this.destroyed || this.ended || signal.aborted) return;

      this.prefetchAbort = null;
      this.streamBytes = done;
      this.showStreamPrefetchOverlay(done, target);
      this.sendStatus(false, 1, 'stream');
      this.player.seek(this.streamStartPosition);
      this.finishStreamBuffer();
    } catch (error) {
      if (this.destroyed || this.ended || error?.name === 'AbortError') return;
      this.prefetchAbort = null;
      this.player?.showOverlay({
        kicker: 'STREAM',
        title: 'Could not prepare the stream',
        text: error?.message || 'The server did not answer.',
        actionLabel: 'Download instead',
        onAction: () => this.switchToDownload(),
      });
      toast('Refresh to try streaming again.', 'error', 6000);
    }
  }

  beginStreamBuffer(duration) {
    if (!this.player || this.destroyed || this.ended) return;

    this.clearStreamBuffer();
    this.streamReady = false;
    this.ready = false;
    this.streamStartedAt = performance.now();
    this.streamFallbackShown = false;
    this.streamTargetBytes = Math.max(
      1,
      Math.min(STREAM_HEAD_START_BYTES, Number(this.video.size) || STREAM_HEAD_START_BYTES),
    );

    const message = this.lastSync || this.playbackToMessage(this.playback);
    const targetPosition = Math.min(this.expectedPosition(message), duration || 0);
    this.player.seek(Math.max(0, targetPosition));
    this.streamBytes = this.bufferedAheadBytes();
    this.showStreamBufferOverlay(this.streamBytes, false);

    this.streamBufferTimer = setInterval(() => this.checkStreamBuffer(duration), 350);
    this.checkStreamBuffer(duration);
  }

  checkStreamBuffer(duration) {
    if (!this.player || this.destroyed || this.ended || this.streamReady) return;

    const bytes = this.bufferedAheadBytes();
    this.streamBytes = bytes;
    const target = this.streamTargetBytes || STREAM_HEAD_START_BYTES;
    const fraction = target > 0 ? Math.min(1, bytes / target) : 0;
    this.sendStatus(false, fraction, 'stream');

    if (bytes >= target || this.bufferedToEnd(duration)) {
      this.finishStreamBuffer();
      return;
    }

    if (
      !this.streamFallbackShown &&
      performance.now() - this.streamStartedAt > STREAM_FALLBACK_MS &&
      bytes > 0
    ) {
      this.streamFallbackShown = true;
    }

    this.showStreamBufferOverlay(bytes, this.streamFallbackShown);
  }

  showStreamBufferOverlay(bytes, allowStart) {
    if (!this.player) return;
    const target = this.streamTargetBytes || STREAM_HEAD_START_BYTES;
    const fraction = target > 0 ? Math.min(1, bytes / target) : 0;
    const wholeFile = target >= (Number(this.video.size) || 0) - 1;

    this.player.showOverlay({
      kicker: 'STREAMING',
      title: wholeFile ? 'Buffering the movie' : 'Buffering the first 50 MB',
      text: `${formatBytes(Math.min(bytes, target))} of ${formatBytes(target)} buffered. Playback starts after the head start.`,
      progress: fraction,
      actionLabel: allowStart ? 'Start now' : '',
      onAction: allowStart ? () => this.finishStreamBuffer() : null,
    });
  }

  finishStreamBuffer() {
    if (!this.player || this.destroyed || this.ended || this.streamReady) return;

    this.clearStreamBuffer();
    this.streamReady = true;
    this.ready = true;
    this.streamWaitShown = false;
    this.sendStatus(true, 1, 'stream');
    if (this.role === 'host') this.startHeartbeat();
    this.player.hideOverlay();
    this.applyInitialPlayback();
  }

  clearStreamBuffer() {
    if (this.streamBufferTimer) {
      clearInterval(this.streamBufferTimer);
      this.streamBufferTimer = null;
    }
  }

  bufferedAheadBytes() {
    const video = this.player?.video;
    if (!video) return 0;

    const duration = Number(video.duration) || 0;
    const size = Number(this.video.size) || 0;
    if (!duration || !size) return 0;

    const bytesPerSecond = size / duration;
    const current = Number(video.currentTime) || 0;
    let secondsAhead = 0;

    for (let index = 0; index < video.buffered.length; index += 1) {
      const start = video.buffered.start(index);
      const end = video.buffered.end(index);
      if (current >= start - 0.5 && current <= end + 0.5) {
        secondsAhead = Math.max(secondsAhead, end - current);
      } else if (current < start && start - current < 2) {
        secondsAhead = Math.max(secondsAhead, end - start);
      }
    }

    return Math.max(0, secondsAhead * bytesPerSecond);
  }

  bufferedToEnd(duration) {
    const video = this.player?.video;
    if (!video || !duration) return false;

    const current = Number(video.currentTime) || 0;
    for (let index = 0; index < video.buffered.length; index += 1) {
      const start = video.buffered.start(index);
      const end = video.buffered.end(index);
      if (start <= current + 0.5 && end >= duration - 0.5) return true;
    }
    return false;
  }

  onPlayerWaiting() {
    if (
      this.playbackMode !== 'stream' ||
      !this.streamReady ||
      this.ended ||
      this.destroyed ||
      !this.player
    ) {
      return;
    }
    this.streamWaitShown = true;
    this.player.showOverlay({
      kicker: 'STREAM',
      title: 'Buffering…',
      text: 'The stream needs a moment. Playback resumes automatically.',
      loading: true,
    });
  }

  onPlayerPlaying() {
    if (!this.streamWaitShown) return;
    this.streamWaitShown = false;
    this.player?.hideOverlay();
  }

  switchToDownload() {
    if (this.destroyed || this.ended) return;

    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.playbackMode = 'download';
    this.streamReady = false;
    this.streamWaitShown = false;
    this.ready = false;
    this.clearStreamBuffer();
    this.player?.destroy();
    this.player = null;
    this.downloadStarted = false;
    this.downloadAbort?.abort();
    this.lastProgress = null;
    this.renderDownloadPanel();
    this.beginDownload();
  }

  renderDownloadPanel() {
    if (!this.stageFrame || this.destroyed) return;
    this.stageFrame.innerHTML = `
      <div class="download-panel">
        <div class="download-icon">${icon('download')}</div>
        <p class="eyebrow">YOUR LOCAL COPY</p>
        <h2 id="download-title">Preparing the movie</h2>
        <p class="download-file" id="download-file">${escapeHtml(this.video.name)}</p>
        <div class="progress"><div class="progress-fill" id="download-fill"></div></div>
        <div class="download-stats">
          <span id="download-pct">0%</span>
          <span id="download-size">${formatBytes(0)} / ${formatBytes(this.video.size)}</span>
        </div>
        <p class="download-speed" id="download-speed">Starting…</p>
        <p class="fine-print">Keep this tab open until it finishes. The file is stored in this browser only.</p>
      </div>`;

    this.dlTitle = document.getElementById('download-title');
    this.dlFile = document.getElementById('download-file');
    this.dlFill = document.getElementById('download-fill');
    this.dlPct = document.getElementById('download-pct');
    this.dlSize = document.getElementById('download-size');
    this.dlSpeed = document.getElementById('download-speed');

    if (this.lastProgress) this.updateDownloadUi(this.lastProgress);
  }

  updateDownloadUi(progress) {
    if (!this.dlFill) return;
    const fraction = Math.min(1, Math.max(0, Number(progress.fraction) || 0));
    this.dlFill.style.width = `${(fraction * 100).toFixed(1)}%`;
    this.dlPct.textContent = `${Math.floor(fraction * 100)}%`;
    this.dlSize.textContent = `${formatBytes(progress.done || 0)} / ${formatBytes(progress.total || this.video.size)}`;

    if (progress.complete) {
      this.dlTitle.textContent = 'Ready to watch';
      this.dlSpeed.textContent = 'Download complete. Loading the player…';
      return;
    }

    if (progress.speed > 0) {
      const remaining = Math.max(0, (progress.total || 0) - (progress.done || 0));
      const eta = Math.max(1, Math.round(remaining / progress.speed));
      this.dlSpeed.textContent = `${formatSpeed(progress.speed)} · about ${formatTime(eta)} left`;
    } else {
      this.dlSpeed.textContent = 'Starting…';
    }
  }

  async beginDownload() {
    if (this.destroyed || this.downloadStarted) return;
    if (!this.playbackMode) this.playbackMode = 'download';
    this.downloadStarted = true;
    this.downloadAbort = new AbortController();
    const { signal } = this.downloadAbort;
    const epoch = this.videoEpoch;

    this.renderDownloadPanel();

    try {
      const result = await ensureCached(this.video, {
        signal,
        onProgress: (progress) => {
          if (this.destroyed || epoch !== this.videoEpoch) return;
          this.lastProgress = progress;
          this.updateDownloadUi(progress);
          this.sendStatus(Boolean(progress.complete), progress.fraction, 'download');
        },
      });

      if (this.destroyed || epoch !== this.videoEpoch) return;
      if (result.cached) {
        this.lastProgress = {
          fraction: 1,
          done: this.video.size,
          total: this.video.size,
          speed: 0,
          complete: true,
        };
        this.updateDownloadUi(this.lastProgress);
      }
      await this.loadPlayer(epoch);
    } catch (error) {
      if (this.destroyed || epoch !== this.videoEpoch || error?.name === 'AbortError') return;
      this.showDownloadError(error);
    }
  }

  showDownloadError(error) {
    if (!this.stageFrame) return;
    const quota = error?.name === 'QuotaExceededError' || /quota/i.test(error?.message || '');
    const message = quota
      ? 'This browser is out of storage for the movie. Remove a cached movie from the home screen and try again.'
      : error?.message || 'The download failed.';

    this.stageFrame.innerHTML = `
      <div class="download-panel">
        <div class="download-icon">${icon('alert')}</div>
        <p class="eyebrow">DOWNLOAD FAILED</p>
        <h2>Could not cache the movie</h2>
        <p class="download-error">${escapeHtml(message)}</p>
        <div class="ended-actions">
          <button class="btn btn-primary" type="button" data-retry>Try again</button>
          <a class="btn btn-ghost" href="#/">Back home</a>
        </div>
      </div>`;

    this.stageFrame.querySelector('[data-retry]')?.addEventListener('click', () => {
      this.downloadStarted = true;
      this.downloadAbort?.abort();
      this.downloadStarted = false;
      this.beginDownload();
    });
  }

  async loadPlayer(epoch = this.videoEpoch) {
    if (this.destroyed) return;

    const video = this.video;
    let blob;
    try {
      blob = await buildBlob(video);
    } catch (error) {
      if (this.destroyed || epoch !== this.videoEpoch) return;
      this.showDownloadError(error);
      return;
    }
    if (this.destroyed || epoch !== this.videoEpoch) return;

    this.blobUrl = URL.createObjectURL(blob);

    this.player = this.createPlayer();
    this.player.setSource(this.blobUrl);
  }

  onPlayerReady(duration) {
    if (this.destroyed || this.ended) return;
    this.updateStageSub(duration);

    if (this.playbackMode === 'stream' && !this.streamReady) {
      this.startStreamPrefetch(duration);
      return;
    }

    this.ready = true;
    this.sendStatus(true, 1, this.playbackMode || 'download');

    if (this.role === 'host') this.startHeartbeat();
    this.applyInitialPlayback();
  }

  onPlayerError(error) {
    if (this.playbackMode === 'stream' && !this.ended) {
      this.clearStreamBuffer();
      this.player?.showOverlay({
        kicker: 'STREAM',
        title: 'Stream failed',
        text: error?.message || 'The server stream stopped. You can download the movie instead.',
        actionLabel: 'Download instead',
        onAction: () => this.switchToDownload(),
      });
      toast('The stream failed. You can download the movie instead.', 'error', 6000);
      return;
    }

    this.player?.showOverlay({
      kicker: 'FORMAT',
      title: 'This file will not play',
      text: error?.message || 'Use an MP4 with H.264 video and AAC audio.',
      actionLabel: '',
    });
    toast('The browser could not play this movie. Try an MP4 with H.264/AAC.', 'error', 6000);
  }

  updateStageSub(duration) {
    if (!this.videoSub) return;
    this.videoSub.textContent = this.stageSubText(duration);
  }

  applyInitialPlayback() {
    if (!this.player) return;
    const message = this.lastSync || this.playbackToMessage(this.playback);
    const duration = this.player.durationValue;
    const position = Math.min(this.expectedPosition(message), duration || this.expectedPosition(message));
    this.player.seek(Math.max(0, position));
    if (message.isPlaying) this.tryPlay(position);
    else this.showPaused(position);
  }

  showPaused(position) {
    if (!this.player) return;
    this.streamWaitShown = false;
    const duration = this.player.durationValue;
    const atEnd = duration > 0 && position >= duration - 0.5;

    this.setSync('Paused');

    if (atEnd) {
      this.player.showOverlay({
        kicker: 'THE END',
        title: 'That is a wrap',
        text: 'Start a vote to jump back to the beginning.',
        actionLabel: 'Play again',
        onAction: () => this.requestSeek(0),
      });
      return;
    }

    this.player.showOverlay({
      kicker: 'PAUSED',
      title: position > 1 ? `Paused at ${formatTime(position)}` : 'Ready to watch',
      text:
        this.role === 'host'
          ? 'You are hosting. Press Play to resume the room.'
          : 'Anyone in the room can start playback.',
      actionLabel: 'Play',
      onAction: () => this.requestPlay(),
    });
  }

  tryPlay(position) {
    if (!this.player || this.ended) return;
    this.streamWaitShown = false;
    this.player.hideOverlay();
    this.player.seek(position);

    this.player
      .play()
      .then(() => {
        this.autoplayBlocked = false;
        this.setSync('Playing', 'live');
      })
      .catch(() => {
        this.autoplayBlocked = true;
        this.setSync('Tap to play', 'warn');
        this.showJoinOverlay(position);
      });
  }

  showJoinOverlay(position) {
    if (!this.player) return;
    this.streamWaitShown = false;
    this.player.showOverlay({
      kicker: 'TAP TO JOIN',
      title: 'Join playback',
      text: 'Your browser needs one click before it can start the movie.',
      actionLabel: 'Join playback',
      onAction: () => {
        this.autoplayBlocked = false;
        this.player?.hideOverlay();
        const message = this.lastSync || this.playbackToMessage(this.playback);
        if (!message.isPlaying) {
          this.showPaused(this.expectedPosition(message));
          return;
        }
        const target = this.expectedPosition(message);
        this.player?.seek(Math.min(target, this.player.durationValue || target));
        this.player
          ?.play()
          .then(() => {
            this.setSync('Playing', 'live');
          })
          .catch(() => {
            this.autoplayBlocked = true;
            this.showJoinOverlay(target);
          });
      },
    });
  }

  requestPlay() {
    if (!this.ready) {
      toast(
        this.playbackMode === 'stream'
          ? 'Still buffering the first 50 MB.'
          : 'Still preparing the movie.',
        'error',
      );
      return;
    }
    if (!this.socket?.joined) {
      toast('Reconnecting. Try again in a moment.', 'error');
      return;
    }
    this.socket.send('control:play');
  }

  requestPause() {
    if (!this.ready) {
      toast(
        this.playbackMode === 'stream'
          ? 'Still buffering the first 50 MB.'
          : 'Still preparing the movie.',
        'error',
      );
      return;
    }
    if (!this.socket?.joined) {
      toast('Reconnecting. Try again in a moment.', 'error');
      return;
    }
    this.socket.send('control:pause');
  }

  async requestSeek(position) {
    if (!this.player || this.ended) return;

    if (!this.ready) {
      toast(
        this.playbackMode === 'stream'
          ? 'Still buffering the first 50 MB.'
          : 'Still preparing the movie.',
        'error',
      );
      this.player.update();
      return;
    }

    if (!this.socket?.joined) {
      toast('Reconnecting. Try again in a moment.', 'error');
      this.player.update();
      return;
    }
    if (this.voteActive) {
      toast('A vote is already in progress.', 'error');
      this.player.update();
      return;
    }
    if (this.pendingSeek) {
      this.player.update();
      return;
    }

    const duration = this.player.durationValue || 0;
    const target = Math.min(Math.max(0, Number(position) || 0), duration || Number(position) || 0);

    if (Math.abs(target - this.player.currentTime) < 1) {
      this.player.update();
      return;
    }

    this.pendingSeek = true;
    const confirmed = await confirmDialog({
      title: `Go to ${formatTime(target)}?`,
      message: 'This starts a vote to skip. Everyone can vote yes, no, or skip.',
      confirmLabel: 'Start vote',
    });
    this.pendingSeek = false;

    if (!confirmed) {
      this.player.update();
      return;
    }

    this.socket.send('vote:start', { target });
    this.player.update();
  }

  startHeartbeat() {
    if (this.heartbeatTimer || this.role !== 'host') return;
    this.heartbeatTimer = setInterval(() => {
      if (this.destroyed || this.ended || !this.player) return;
      this.socket?.send('host:heartbeat', {
        position: this.player.currentTime,
        isPlaying: !this.player.paused,
        videoId: this.video.id,
      });
    }, 1000);
  }

  onLocalEnded() {
    if (!this.player) return;
    const duration = this.player.durationValue;
    const hasNext =
      this.role === 'host' && this.queue.length > 1 && this.queueIndex < this.queue.length - 1;

    if (hasNext) {
      this.setSync('Loading next episode');
      const sent = this.socket?.send('queue:next', {
        fromEnded: true,
        position: duration,
      });
      if (sent) return;
    }

    this.setSync('Paused');
    this.showPaused(duration);
    if (this.role === 'host') this.socket?.send('control:pause');
  }

  expectedPosition(message) {
    const position = Math.max(0, Number(message?.position) || 0);
    if (!message?.isPlaying) return position;
    const serverNow = this.socket?.serverNow() || Date.now();
    const at = Number(message.serverTime ?? message.updatedAt) || serverNow;
    const elapsed = Math.max(0, (serverNow - at) / 1000);
    return position + elapsed;
  }

  playbackToMessage(playback) {
    return {
      action: playback?.isPlaying ? 'play' : 'pause',
      position: playback?.position || 0,
      isPlaying: Boolean(playback?.isPlaying),
      serverTime: playback?.updatedAt || Date.now(),
    };
  }

  handleSync(message, force = false) {
    if (!message) return;

    this.lastSync = message;
    this.playback = {
      position: Number(message.position) || 0,
      isPlaying: Boolean(message.isPlaying),
      updatedAt: Number(message.serverTime) || Date.now(),
    };

    if (this.hostReconnecting) return;
    if (message.action === 'heartbeat' && this.role === 'host') return;
    if (!this.ready || !this.player || this.ended) return;

    const expected = this.expectedPosition(message);
    const duration = this.player.durationValue;

    if (!message.isPlaying) {
      if (!this.player.paused) this.player.pause();
      if (Math.abs(this.player.currentTime - expected) > 0.5) this.player.seek(expected);
      this.autoplayBlocked = false;
      this.setSync('Paused');
      this.showPaused(expected);
      return;
    }

    if (this.player.paused) {
      if (this.autoplayBlocked) return;
      this.tryPlay(expected);
      return;
    }

    const drift = this.player.currentTime - expected;
    if (Math.abs(drift) > DRIFT_LIMIT) {
      this.player.seek(expected);
      if (duration > 0 && expected >= duration - 0.3) {
        this.player.pause();
        return;
      }
      this.flashSyncWarn();
    } else if (!force) {
      this.setSync('Playing', 'live');
    }
  }

  flashSyncWarn() {
    this.setSync('Catching up', 'warn');
    clearTimeout(this.syncWarnTimer);
    this.syncWarnTimer = setTimeout(() => {
      if (!this.ended && this.player && !this.player.paused) this.setSync('Playing', 'live');
    }, 1600);
  }

  setSync(label, kind = '') {
    if (!this.syncPill) return;
    const cls = kind === 'live' ? 'is-live' : kind === 'warn' ? 'is-warn' : '';
    this.syncPill.className = `sync-pill ${cls}`.trim();
    this.syncPill.innerHTML = `<span class="dot"></span>${escapeHtml(label)}`;
  }

  showBanner(text) {
    if (!this.banner) return;
    this.bannerText.textContent = text;
    this.banner.hidden = false;
  }

  hideBanner() {
    if (this.banner) this.banner.hidden = true;
  }

  sendStatus(ready, progress, mode = this.playbackMode) {
    if (!this.socket) return;
    const now = performance.now();
    if (!ready && now - this.lastStatusAt < 900) return;
    this.lastStatusAt = now;
    this.socket.send('status', {
      ready: Boolean(ready),
      progress: Math.min(1, Math.max(0, Number(progress) || 0)),
      mode: mode === 'stream' ? 'stream' : 'download',
      videoId: this.video.id,
    });
  }

  onSocket(type, payload) {
    if (this.destroyed) return;

    switch (type) {
      case 'open':
        this.setSync('Connecting…');
        this.hideBanner();
        break;

      case 'joined':
        this.onJoined(payload);
        break;

      case 'participants':
        this.participants = payload.participants || [];
        this.renderParticipants();
        break;

      case 'sync':
        this.handleSync(payload);
        break;

      case 'vote:state': {
        const vote = payload.vote;
        if (!vote) break;
        this.voteActive = true;
        if (this.voteDialog.vote?.id === vote.id) {
          this.voteDialog.update(vote, this.socket.clientId);
        } else {
          this.voteDialog.open(vote, this.socket.clientId);
        }
        this.voteId = vote.id;
        break;
      }

      case 'vote:result':
        this.voteActive = false;
        this.voteId = null;
        this.voteDialog.close();
        if (payload.reason === 'host-disconnected') {
          toast('Vote cancelled: the host disconnected.', 'error');
        } else if (payload.reason === 'episode-changed') {
          toast('Vote cancelled: the episode changed.', 'error');
        } else if (payload.passed) {
          toast(`Vote passed — skipping to ${formatTime(payload.target)}.`, 'good');
        } else {
          toast(
            `Vote failed (${payload.tally?.yes || 0} yes, ${payload.tally?.no || 0} no). Staying here.`,
            'error',
          );
        }
        break;

      case 'queue:state':
        this.onQueueState(payload);
        break;

      case 'host:promoted':
        this.onHostPromoted(payload);
        break;

      case 'host:changed':
        this.onHostChanged(payload);
        break;

      case 'host:reconnecting':
        this.hostReconnecting = true;
        this.player?.pause();
        this.setSync('Host reconnecting', 'warn');
        this.showBanner('Host connection lost. Waiting 10 seconds before handing off…');
        break;

      case 'host:back':
        this.hostReconnecting = false;
        this.hideBanner();
        this.setSync(this.player?.paused ? 'Paused' : 'Playing', this.player?.paused ? '' : 'live');
        toast('The host is back.', 'good');
        break;

      case 'party:ended':
        this.onPartyEnded(payload);
        break;

      case 'error':
        if (payload.fatal) {
          this.renderFatal(payload.message || 'The party could not be joined.');
        } else {
          toast(payload.message || 'The server rejected that action.', 'error');
        }
        break;

      case 'closed':
        if (this.ended) break;
        this.player?.pause();
        this.setSync('Reconnecting', 'warn');
        this.showBanner('Connection lost. Trying to reconnect…');
        break;

      case 'reconnecting':
        this.setSync('Reconnecting', 'warn');
        this.showBanner('Connection lost. Trying to reconnect…');
        break;

      case 'clock':
      default:
        break;
    }
  }

  onJoined(message) {
    if (this.destroyed || this.ended) return;
    this.hasJoinedOnce = true;

    const previous = this.video;
    const videoChanged = Boolean(
      message.video &&
        (message.video.id !== previous.id ||
          message.video.relativePath !== previous.relativePath),
    );

    this.playback = message.playback || this.playback;
    this.lastSync = null;
    this.hostReconnecting = Boolean(message.party?.reconnecting);
    if (message.self?.name) this.name = message.self.name;
    const joinedQueue = message.queue || message.party?.queue;
    if (joinedQueue) this.applyQueue(joinedQueue);

    const actualRole = message.self?.role === 'host' ? 'host' : 'guest';
    if (actualRole !== this.role) {
      const wasHost = this.role === 'host';
      this.setRole(actualRole);
      if (wasHost && actualRole === 'guest') {
        try {
          sessionStorage.removeItem(`wp-host-${this.code}`);
        } catch {
          // ignore
        }
        toast(
          `${message.party?.hostName || 'Another guest'} is now hosting. You joined as a guest.`,
          'info',
          6000,
        );
      }
    }

    if (message.video) {
      if (videoChanged) {
        if (this.player || this.downloadStarted || this.prefetchAbort) {
          this.switchVideo(message.video, message.playback);
        } else {
          this.videoEpoch += 1;
          this.video = { ...this.video, ...message.video };
          this.lastSync = null;
          if (this.videoTitle) this.videoTitle.textContent = this.video.name;
          this.updateStageSub(0);
          document.title = `${this.video.name} · Party ${this.code}`;
          void this.preparePlayback();
        }
      } else {
        this.video = { ...this.video, ...message.video };
        if (this.videoTitle) this.videoTitle.textContent = this.video.name;
      }
    }

    this.hideBanner();
    if (this.playbackMode) {
      const progress = this.ready
        ? 1
        : this.playbackMode === 'stream' && this.streamTargetBytes > 0
          ? Math.min(1, this.streamBytes / this.streamTargetBytes)
          : this.lastProgress?.fraction || 0;
      this.sendStatus(this.ready, progress, this.playbackMode);
    }

    if (message.party?.reconnecting) {
      this.setSync('Host reconnecting', 'warn');
      this.showBanner('Waiting for the host to come back…');
    } else if (!this.ready) {
      this.setSync('Connected');
    }

    if (message.vote) {
      this.voteActive = true;
      this.voteDialog.open(message.vote, this.socket.clientId);
      this.voteId = message.vote.id;
    } else {
      this.voteActive = false;
      this.voteId = null;
      this.voteDialog.close();
    }

    this.renderHostTools();
    if (this.role === 'host' && this.ready) this.startHeartbeat();

    if (!videoChanged && this.ready && this.player) {
      this.handleSync(this.playbackToMessage(this.playback), true);
    }
  }

  onPartyEnded(payload) {
    if (this.ended) return;
    this.ended = true;
    this.voteActive = false;
    this.voteId = null;
    this.voteDialog?.close();
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearTimeout(this.syncWarnTimer);
    this.clearStreamBuffer();
    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.streamReady = false;
    this.streamWaitShown = false;
    this.downloadAbort?.abort();
    this.socket?.close();

    try {
      sessionStorage.removeItem(`wp-host-${this.code}`);
    } catch {
      // ignore
    }

    this.player?.pause();
    this.player?.destroy();
    this.player = null;
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }

    const reason = payload?.reason || 'host-disconnect';
    const resumeAt = Number(payload?.resumeAt) || 0;
    let title = 'Party ended';
    let text = 'The room is closed.';

    if (reason === 'host-disconnect') {
      title = 'The host left';
      text = 'The host disconnected and no other viewer was available to take over. Your cached copy is still here.';
    } else if (reason === 'host-ended') {
      title = 'That is a wrap';
      text = 'The host ended the party for everyone.';
    } else if (reason === 'server-shutdown') {
      title = 'The server stopped';
      text = 'The watch party server shut down. Start it again to host another room.';
    }

    this.setSync('Ended');
    this.hideBanner();

    if (this.stageFrame) {
      this.stageFrame.innerHTML = `
        <div class="ended-panel">
          <div class="ended-icon">${icon('power')}</div>
          <p class="eyebrow">PARTY ENDED</p>
          <h2>${escapeHtml(title)}</h2>
          <p class="muted">${escapeHtml(text)}</p>
          <p class="ended-resume">Resume point saved at ${formatTime(resumeAt)}</p>
          <div class="ended-actions">
            <a class="btn btn-primary" href="#/">Back home</a>
            ${this.role === 'host' ? '<a class="btn btn-ghost" href="#/host">Host again</a>' : ''}
          </div>
        </div>`;
    }
  }

  renderFatal(message) {
    if (this.ended) return;
    this.ended = true;
    this.voteDialog?.close();
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearTimeout(this.syncWarnTimer);
    this.clearStreamBuffer();
    this.downloadAbort?.abort();
    this.socket?.close();
    this.player?.destroy();
    this.player = null;
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }

    this.app.innerHTML = `
      <main class="center-page">
        <div class="panel join-card join-error">
          <p class="eyebrow">CANNOT JOIN</p>
          <h1>Party unavailable</h1>
          <p class="muted">${escapeHtml(message)}</p>
          <a class="btn btn-primary" href="#/">Back home</a>
        </div>
      </main>`;
    document.title = 'Watch Party';
  }

  async leave() {
    if (this.ended) {
      window.location.hash = '#/';
      return;
    }

    if (this.role === 'host') {
      const ok = await confirmDialog({
        title: 'End the party?',
        message: 'Everyone will be disconnected. The resume point is saved at the current position.',
        confirmLabel: 'End party',
        danger: true,
      });
      if (!ok) return;

      this.ended = true;
      this.socket?.send('host:end', {
        position: this.player?.currentTime || this.playback?.position || 0,
      });
      this.socket?.close();
    } else {
      this.socket?.close();
    }

    window.location.hash = '#/';
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    clearTimeout(this.syncWarnTimer);
    this.clearStreamBuffer();
    this.prefetchAbort?.abort();
    this.prefetchAbort = null;
    this.downloadAbort?.abort();
    window.removeEventListener('beforeunload', this.boundBeforeUnload);
    this.socket?.close();
    this.socket = null;
    this.voteDialog?.close();
    this.voteDialog = null;
    if (this.uploadDialog) {
      void this.uploadDialog.close();
      this.uploadDialog = null;
    }
    if (this.player) {
      this.player.destroy();
      this.player = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}

function isLoopbackHost(host) {
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
}

function abortError() {
  return new DOMException('Stream preparation cancelled', 'AbortError');
}

function waitFor(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
