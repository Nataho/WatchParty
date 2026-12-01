import { formatTime, icon } from './ui.js';

export class Player {
  constructor(container, options = {}) {
    this.container = container;
    this.role = options.role || 'guest';
    this.onHostPlay = options.onHostPlay || (() => {});
    this.onHostPause = options.onHostPause || (() => {});
    this.onHostSeek = options.onHostSeek || (() => {});
    this.onHostEnded = options.onHostEnded || (() => {});
    this.onReady = options.onReady || (() => {});
    this.onError = options.onError || (() => {});
    this.onWaiting = options.onWaiting || (() => {});
    this.onPlaying = options.onPlaying || (() => {});

    this.duration = 0;
    this.ready = false;
    this.scrubbing = false;
    this.overlayAction = null;
    this.hideTimer = null;
    this.boundKeydown = (event) => this.onKeydown(event);
    this.boundFullscreen = () => this.onFullscreenChange();

    this.render();
    this.bind();
  }

  render() {
    this.container.innerHTML = `
      <div class="player">
        <video playsinline preload="metadata"></video>
        <div class="player-overlay" hidden>
          <div class="overlay-card">
            <div class="overlay-spinner" hidden></div>
            <p class="overlay-kicker"></p>
            <h2 class="overlay-title"></h2>
            <p class="overlay-text"></p>
            <div class="overlay-progress" hidden>
              <div class="overlay-progress-fill"></div>
            </div>
            <button class="btn btn-primary overlay-action" type="button" hidden></button>
          </div>
        </div>
        <div class="player-controls">
          <div class="controls-row">
            <button class="icon-btn" type="button" data-act="toggle" aria-label="Play">${icon('play')}</button>
            <div class="timeline-wrap">
              <input class="timeline" type="range" min="0" max="1000" value="0" step="1" aria-label="Seek">
            </div>
            <span class="time-label">0:00 / 0:00</span>
            <div class="volume-wrap">
              <button class="icon-btn" type="button" data-act="mute" aria-label="Mute">${icon('volume')}</button>
              <input class="volume-slider" type="range" min="0" max="100" value="100" step="1" aria-label="Volume">
            </div>
            <button class="icon-btn" type="button" data-act="fullscreen" aria-label="Fullscreen">${icon('maximize')}</button>
          </div>
        </div>
      </div>`;

    this.root = this.container.querySelector('.player');
    this.video = this.container.querySelector('video');
    this.overlay = this.container.querySelector('.player-overlay');
    this.overlaySpinner = this.container.querySelector('.overlay-spinner');
    this.overlayKicker = this.container.querySelector('.overlay-kicker');
    this.overlayTitle = this.container.querySelector('.overlay-title');
    this.overlayText = this.container.querySelector('.overlay-text');
    this.overlayProgress = this.container.querySelector('.overlay-progress');
    this.overlayProgressFill = this.container.querySelector('.overlay-progress-fill');
    this.overlayButton = this.container.querySelector('.overlay-action');
    this.toggleButton = this.container.querySelector('[data-act="toggle"]');
    this.timeline = this.container.querySelector('.timeline');
    this.timeLabel = this.container.querySelector('.time-label');
    this.volumeButton = this.container.querySelector('[data-act="mute"]');
    this.volumeSlider = this.container.querySelector('.volume-slider');
    this.fullscreenButton = this.container.querySelector('[data-act="fullscreen"]');

    let savedVolume = 1;
    try {
      const stored = Number(localStorage.getItem('wp-volume'));
      if (Number.isFinite(stored)) savedVolume = Math.min(1, Math.max(0, stored));
    } catch {
      // storage can be unavailable
    }
    this.video.volume = savedVolume;
    this.volumeSlider.value = String(Math.round(savedVolume * 100));
    this.updateVolumeUi();
  }

  bind() {
    this.toggleButton.addEventListener('click', () => this.toggle());
    this.volumeButton.addEventListener('click', () => this.toggleMute());
    this.fullscreenButton.addEventListener('click', () => this.toggleFullscreen());

    this.timeline.addEventListener('pointerdown', () => {
      this.scrubbing = true;
    });
    this.timeline.addEventListener('input', () => {
      const preview = (Number(this.timeline.value) / 1000) * (this.duration || 0);
      this.timeline.style.setProperty('--progress', `${Number(this.timeline.value) / 10}%`);
      this.timeLabel.textContent = `${formatTime(preview)} / ${formatTime(this.duration)}`;
    });
    this.timeline.addEventListener('change', () => {
      this.scrubbing = false;
      const target = (Number(this.timeline.value) / 1000) * (this.duration || 0);
      this.onHostSeek(target);
      this.update();
    });

    this.volumeSlider.addEventListener('input', () => {
      const volume = Math.min(1, Math.max(0, Number(this.volumeSlider.value) / 100));
      this.video.volume = volume;
      this.video.muted = volume === 0;
      this.saveVolume(volume);
      this.updateVolumeUi();
    });

    this.video.addEventListener('loadedmetadata', () => {
      this.duration = Number.isFinite(this.video.duration) ? this.video.duration : 0;
      this.ready = true;
      this.update();
      this.onReady({ duration: this.duration });
    });

    this.video.addEventListener('timeupdate', () => {
      if (!this.scrubbing) this.update();
    });
    this.video.addEventListener('durationchange', () => {
      this.duration = Number.isFinite(this.video.duration) ? this.video.duration : 0;
      this.update();
    });
    this.video.addEventListener('play', () => {
      this.updatePlayUi();
      this.scheduleControlsHide();
    });
    this.video.addEventListener('pause', () => {
      this.updatePlayUi();
      this.showControls();
    });
    this.video.addEventListener('volumechange', () => this.updateVolumeUi());
    this.video.addEventListener('waiting', () => this.onWaiting());
    this.video.addEventListener('playing', () => this.onPlaying());
    this.video.addEventListener('ended', () => {
      this.updatePlayUi();
      this.showControls();
      if (this.role === 'host') this.onHostEnded();
    });
    this.video.addEventListener('error', () => {
      if (!this.video.error) return;
      this.onError(new Error('The browser could not decode this video. Use an MP4 with H.264 video and AAC audio.'));
    });

    this.video.addEventListener('click', () => {
      this.toggle();
      this.showControls();
    });
    this.video.addEventListener('dblclick', () => this.toggleFullscreen());

    this.root.addEventListener('pointermove', () => this.showControls());
    this.root.addEventListener('pointerleave', () => {
      if (!this.video.paused) this.scheduleControlsHide(900);
    });

    this.overlayButton.addEventListener('click', () => {
      const action = this.overlayAction;
      if (typeof action === 'function') action();
    });

    document.addEventListener('keydown', this.boundKeydown);
    document.addEventListener('fullscreenchange', this.boundFullscreen);
    document.addEventListener('webkitfullscreenchange', this.boundFullscreen);

    this.updatePlayUi();
    this.updateVolumeUi();
    this.update();
  }

  setSource(url, { preload = 'metadata' } = {}) {
    this.video.preload = preload;
    this.video.src = url;
    this.video.load();
  }

  play() {
    return this.video.play();
  }

  pause() {
    this.video.pause();
  }

  seek(seconds) {
    if (!Number.isFinite(seconds)) return;
    const max = this.duration || this.video.duration || seconds;
    this.video.currentTime = Math.min(Math.max(0, seconds), Math.max(0, max));
    this.update();
  }

  get currentTime() {
    return this.video.currentTime || 0;
  }

  get paused() {
    return this.video.paused;
  }

  get durationValue() {
    return this.duration || 0;
  }

  toggle() {
    if (this.video.paused) {
      this.onHostPlay(this.currentTime);
    } else {
      this.onHostPause(this.currentTime);
    }
  }

  toggleMute() {
    this.video.muted = !this.video.muted;
    if (!this.video.muted && this.video.volume === 0) {
      this.video.volume = 0.5;
      this.volumeSlider.value = '50';
    }
    this.saveVolume(this.video.muted ? 0 : this.video.volume);
    this.updateVolumeUi();
  }

  toggleFullscreen() {
    if (document.fullscreenElement || document.webkitFullscreenElement) {
      (document.exitFullscreen || document.webkitExitFullscreen)?.call(document);
      return;
    }
    const request = this.root.requestFullscreen || this.root.webkitRequestFullscreen;
    request?.call(this.root).catch?.(() => {});
  }

  onFullscreenChange() {
    const fullscreen = Boolean(document.fullscreenElement || document.webkitFullscreenElement);
    this.root.classList.toggle('is-fullscreen', fullscreen);
    this.fullscreenButton.innerHTML = icon(fullscreen ? 'minimize' : 'maximize');
    this.fullscreenButton.setAttribute('aria-label', fullscreen ? 'Exit fullscreen' : 'Fullscreen');
    if (fullscreen) {
      this.showControls();
    } else {
      this.root.classList.remove('controls-hidden');
    }
  }

  onKeydown(event) {
    if (this.destroyed) return;
    if (document.querySelector('dialog[open]')) return;

    const tag = document.activeElement?.tagName;
    if (
      tag === 'INPUT' ||
      tag === 'TEXTAREA' ||
      tag === 'SELECT' ||
      tag === 'BUTTON' ||
      document.activeElement?.isContentEditable
    ) {
      return;
    }

    if (event.code === 'Space') {
      event.preventDefault();
      this.toggle();
      return;
    }

    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const delta = event.key === 'ArrowLeft' ? -5 : 5;
      this.onHostSeek(Math.min(Math.max(0, this.currentTime + delta), this.duration || 0));
      return;
    }

    if (event.key === 'm' || event.key === 'M') {
      this.toggleMute();
      return;
    }

    if (event.key === 'f' || event.key === 'F') {
      this.toggleFullscreen();
    }
  }

  showOverlay({
    kicker = '',
    title = '',
    text = '',
    actionLabel = '',
    loading = false,
    progress = null,
    onAction = null,
  } = {}) {
    this.overlayKicker.textContent = kicker;
    this.overlayTitle.textContent = title;
    this.overlayText.textContent = text;
    this.overlaySpinner.hidden = !loading;
    this.overlayButton.hidden = !actionLabel;
    this.overlayButton.textContent = actionLabel;
    this.overlayAction = onAction;
    this.overlay.hidden = false;
    this.overlayProgress.hidden = progress == null;
    if (progress != null) this.setOverlayProgress(progress);
  }

  setOverlayProgress(fraction) {
    const value = Math.min(1, Math.max(0, Number(fraction) || 0));
    this.overlayProgressFill.style.width = `${(value * 100).toFixed(1)}%`;
  }

  updateOverlayProgress(fraction) {
    this.overlayProgress.hidden = false;
    this.setOverlayProgress(fraction);
  }

  hideOverlay() {
    this.overlay.hidden = true;
    this.overlayAction = null;
  }

  update() {
    const duration = this.duration || 0;
    const current = this.currentTime;
    const percent = duration > 0 ? Math.min(100, Math.max(0, (current / duration) * 100)) : 0;

    if (!this.scrubbing) {
      this.timeline.value = String(Math.round(percent * 10));
    }
    this.timeline.style.setProperty('--progress', `${this.scrubbing ? Number(this.timeline.value) / 10 : percent}%`);
    this.timeLabel.textContent = `${formatTime(current)} / ${formatTime(duration)}`;
  }

  updatePlayUi() {
    const paused = this.video.paused;
    this.toggleButton.innerHTML = icon(paused ? 'play' : 'pause');
    this.toggleButton.setAttribute('aria-label', paused ? 'Play' : 'Pause');
  }

  updateVolumeUi() {
    const muted = this.video.muted || this.video.volume === 0;
    this.volumeButton.innerHTML = icon(muted ? 'volume-mute' : 'volume');
    this.volumeButton.setAttribute('aria-label', muted ? 'Unmute' : 'Mute');
    this.volumeSlider.style.setProperty(
      '--volume',
      `${Math.round((this.video.muted ? 0 : this.video.volume) * 100)}%`,
    );
  }

  saveVolume(volume) {
    try {
      localStorage.setItem('wp-volume', String(volume));
    } catch {
      // ignore
    }
  }

  showControls() {
    this.root.classList.remove('controls-hidden');
    if (!this.video.paused) this.scheduleControlsHide();
  }

  scheduleControlsHide(delay = 2600) {
    clearTimeout(this.hideTimer);
    if (this.video.paused) return;
    this.hideTimer = setTimeout(() => {
      if (!this.video.paused) this.root.classList.add('controls-hidden');
    }, delay);
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.hideTimer);
    document.removeEventListener('keydown', this.boundKeydown);
    document.removeEventListener('fullscreenchange', this.boundFullscreen);
    document.removeEventListener('webkitfullscreenchange', this.boundFullscreen);
    try {
      this.video.pause();
    } catch {
      // ignore
    }
    this.video.removeAttribute('src');
    try {
      this.video.load();
    } catch {
      // ignore
    }
    this.container.innerHTML = '';
  }
}
