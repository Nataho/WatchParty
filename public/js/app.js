import { api } from './api.js';
import * as db from './db.js';
import { folderName, parentFolder } from './folders.js';
import { Room } from './room.js';
import { UploadDialog } from './upload-ui.js';
import {
  confirmDialog,
  escapeHtml,
  formatBytes,
  formatTime,
  icon,
  safeLocalGet,
  safeLocalSet,
  toast,
} from './ui.js';

const app = document.getElementById('app');
const CODE_RE = /^[A-HJ-NP-Z2-9]{5}$/;

const state = {
  room: null,
  routeToken: 0,
  hostName: safeLocalGet('wp-name', ''),
};

function parseRoute() {
  const raw = window.location.hash.replace(/^#/, '') || '/';
  if (raw === '/' || raw === '') return { name: 'landing' };
  if (raw === '/host') return { name: 'host' };
  const match = raw.match(/^\/party\/([A-Za-z0-9]{5})$/);
  if (match) return { name: 'party', code: match[1].toUpperCase() };
  return { name: 'landing' };
}

function brand(href = '#/') {
  return `
    <a class="brand" href="${href}">
      <span class="brand-mark">${icon('play', 19)}</span>
      <span class="brand-name">WATCH<span>PARTY</span></span>
    </a>`;
}

function topbar() {
  return `
    <header class="topbar">
      ${brand()}
      <div class="topbar-right">
        <span class="server-pill" id="server-pill">
          <span class="dot"></span><span id="server-label">Local network</span>
        </span>
        <span class="topbar-hint">Chrome / Edge</span>
      </div>
    </header>`;
}

async function renderRoute() {
  const token = ++state.routeToken;
  if (state.room) {
    state.room.destroy();
    state.room = null;
  }

  const route = parseRoute();
  if (route.name === 'landing') {
    await renderLanding(token);
    return;
  }
  if (route.name === 'host') {
    await renderHost(token);
    return;
  }
  if (route.name === 'party') {
    await renderPartyEntry(route.code, token);
    return;
  }

  window.location.hash = '#/';
}

async function renderLanding(token) {
  document.title = 'Watch Party';
  app.innerHTML = `
    ${topbar()}
    <main class="landing">
      <section class="hero">
        <div class="hero-copy">
          <p class="eyebrow">LOCAL WATCH PARTY</p>
          <h1>Same movie.<br><em>Same moment.</em></h1>
          <p class="hero-text">
            The file stays on your network. Everyone downloads or streams their own copy, and the
            room keeps every screen on the same frame.
          </p>
          <div class="hero-actions">
            <a class="btn btn-primary btn-lg" href="#/host">${icon('play')} Host a party</a>
            <button class="btn btn-ghost btn-lg" type="button" data-focus-code>Join with a code</button>
          </div>
          <div class="hero-stats">
            <div><strong>0</strong><span>cloud uploads</span></div>
            <div><strong>1</strong><span>copy per browser</span></div>
            <div><strong>10s</strong><span>host handoff</span></div>
          </div>
        </div>

        <aside class="ticket">
          <div class="ticket-top">
            <span class="ticket-label">ADMIT ONE</span>
            <span class="ticket-mark">WP</span>
          </div>
          <h2>Have a code?</h2>
          <form class="code-form" id="join-form">
            <input
              class="code-input"
              id="join-code"
              maxlength="5"
              placeholder="ABCDE"
              autocomplete="off"
              spellcheck="false"
              aria-label="Party code"
            >
            <button class="btn btn-dark" type="submit">Join</button>
          </form>
          <p class="ticket-note">Five characters. Ask the host for the invite link if you do not have one.</p>
          <div class="ticket-perf"></div>
        </aside>
      </section>

      <section class="cache-section">
        <div class="section-head">
          <h2>Your cached movies</h2>
          <span id="cache-usage"></span>
        </div>
        <div class="cache-list" id="cache-list"></div>
      </section>

      <footer class="landing-footer">
        Nothing leaves your network. The server streams from disk; every browser keeps its own copy.
      </footer>
    </main>`;

  const input = document.getElementById('join-code');
  const form = document.getElementById('join-form');
  const focusButton = document.querySelector('[data-focus-code]');

  focusButton?.addEventListener('click', () => {
    input?.focus();
    input?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });

  input?.addEventListener('input', () => {
    input.value = normalizeCodeInput(input.value);
  });

  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const code = normalizeCodeInput(input?.value || '');
    if (!CODE_RE.test(code)) {
      toast('Enter the five-character party code.', 'error');
      input?.focus();
      return;
    }
    window.location.hash = `#/party/${code}`;
  });

  document.getElementById('cache-list')?.addEventListener('click', async (event) => {
    const button = event.target.closest('[data-delete]');
    if (!button) return;
    const id = button.dataset.delete;
    const name = button.dataset.name || 'this movie';
    const ok = await confirmDialog({
      title: 'Remove this cached copy?',
      message: `"${name}" will be deleted from this browser. You can download it again from the host later.`,
      confirmLabel: 'Remove',
      danger: true,
    });
    if (!ok) return;
    try {
      await db.deleteVideo(id);
      toast('Cached copy removed.', 'good');
    } catch (error) {
      toast(error?.message || 'Could not remove the cached copy.', 'error');
    }
    if (token === state.routeToken) void refreshCacheList();
  });

  void refreshCacheList();
  void queryServer();
  void db.requestPersistence().catch(() => {});

  if (!/Chrome|Chromium|Edg\//.test(navigator.userAgent)) {
    toast('This app is built for Chrome and Edge. Other browsers may not cache reliably.', 'error', 6000);
  }
}

async function refreshCacheList() {
  const list = document.getElementById('cache-list');
  if (!list) return;

  let videos = [];
  try {
    videos = await db.listCachedVideos();
  } catch {
    videos = [];
  }

  const total = videos.reduce((sum, video) => sum + (Number(video.size) || 0), 0);
  const usage = document.getElementById('cache-usage');
  if (usage) {
    usage.textContent = videos.length ? `${videos.length} cached · ${formatBytes(total)}` : '';
  }

  if (!videos.length) {
    list.innerHTML = `
      <div class="empty-cache">
        ${icon('film', 24)}
        <span>Nothing cached yet. Host a party or open an invite link.</span>
      </div>`;
    return;
  }

  list.innerHTML = videos
    .map(
      (video) => `
        <div class="cache-item">
          <span class="video-icon">${icon('film')}</span>
          <span class="cache-main">
            <span class="cache-name">${escapeHtml(video.name)}</span>
            <span class="cache-meta">${formatBytes(video.size)} · ${new Date(video.cachedAt || Date.now()).toLocaleDateString()}</span>
          </span>
          <button
            class="icon-btn"
            type="button"
            data-delete="${video.id}"
            data-name="${escapeHtml(video.name)}"
            aria-label="Remove cached copy"
          >${icon('trash')}</button>
        </div>`,
    )
    .join('');
}

async function queryServer() {
  try {
    await api.health();
  } catch {
    const pill = document.getElementById('server-pill');
    const label = document.getElementById('server-label');
    pill?.classList.add('is-offline');
    if (label) label.textContent = 'Server offline';
  }
}

async function renderHost(token) {
  document.title = 'Host a party · Watch Party';
  app.innerHTML = `
    ${topbar()}
    <main class="page">
      <a class="back-link" href="#/">${icon('arrow-left', 16)} Back</a>
      <div class="page-head">
        <p class="eyebrow">HOST A PARTY</p>
        <h1>Pick a movie</h1>
        <p class="muted">
          Files come from the <code>videos</code> folder on the server. Add a movie here, or create series and
          season folders in <a href="./admin" target="_blank" rel="noopener">the admin page</a>.
        </p>
      </div>

      <div class="host-grid">
        <section class="panel">
          <div class="panel-head">
            <h2>Library</h2>
            <div class="library-actions">
              <button class="btn btn-primary btn-sm" type="button" id="add-movie">${icon('download')} Add movie</button>
              <button class="btn btn-ghost btn-sm" type="button" id="refresh-videos">${icon('refresh')} Refresh</button>
            </div>
          </div>
          <div class="folder-path" id="folder-path"></div>
          <div class="video-list" id="video-list">
            <div class="empty-library"><span>Loading the library…</span></div>
          </div>
        </section>

        <aside class="panel setup-panel">
          <h2>Party setup</h2>
          <label class="field">
            <span>Your name</span>
            <input id="host-name" maxlength="40" placeholder="Host" value="${escapeHtml(state.hostName)}">
          </label>

          <div class="resume-box" id="resume-box" hidden>
            <label class="check">
              <input type="checkbox" id="use-resume" checked>
              <span>Resume at <strong id="resume-time">0:00</strong></span>
            </label>
          </div>

          <div class="setup-summary" id="setup-summary">Select a movie to continue.</div>
          <button class="btn btn-primary btn-block" type="button" id="create-party" disabled>Create party</button>
          <p class="fine-print">The movies in the selected folder become the playlist. The host can move between episodes; everyone else can play, pause, and vote on seeks.</p>
        </aside>
      </div>
    </main>`;

  const listEl = document.getElementById('video-list');
  const folderPathEl = document.getElementById('folder-path');
  const addMovieBtn = document.getElementById('add-movie');
  const refreshBtn = document.getElementById('refresh-videos');
  const nameInput = document.getElementById('host-name');
  const summary = document.getElementById('setup-summary');
  const createBtn = document.getElementById('create-party');
  const resumeBox = document.getElementById('resume-box');
  const resumeCheck = document.getElementById('use-resume');
  const resumeTime = document.getElementById('resume-time');

  let videos = [];
  let folders = [];
  let cachedIds = new Set();
  let currentFolder = '';
  let selectedPath = null;

  const selectedVideo = () => videos.find((video) => video.relativePath === selectedPath) || null;
  const childFolders = () =>
    folders.filter((folder) => parentFolder(folder) === currentFolder);
  const folderVideos = () =>
    videos.filter((video) => (video.folder || '') === currentFolder);
  const episodeCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const queueFor = (video) => {
    if (!video.folder) return [video];
    return videos
      .filter((item) => (item.folder || '') === video.folder)
      .sort((a, b) => episodeCollator.compare(a.name, b.name));
  };

  function renderFolderPath() {
    if (!folderPathEl) return;

    const segments = currentFolder ? currentFolder.split('/') : [];
    let accumulated = '';
    const parts = [
      `<button type="button" data-browse-folder="" class="${currentFolder ? '' : 'is-current'}">All movies</button>`,
    ];

    for (const segment of segments) {
      accumulated = accumulated ? `${accumulated}/${segment}` : segment;
      parts.push('<span class="folder-sep">/</span>');
      parts.push(
        `<button type="button" data-browse-folder="${escapeHtml(accumulated)}" class="${
          accumulated === currentFolder ? 'is-current' : ''
        }">${escapeHtml(segment)}</button>`,
      );
    }

    folderPathEl.innerHTML = parts.join('');
  }

  function updateSetup() {
    const video = selectedVideo();
    if (!video) {
      summary.textContent = 'Select a movie to continue.';
      createBtn.disabled = true;
      resumeBox.hidden = true;
      return;
    }

    const playlist = queueFor(video);
    summary.innerHTML = `<strong>${escapeHtml(video.name)}</strong><br>${
      video.folder ? `${escapeHtml(video.folder)}<br>` : ''
    }${formatBytes(video.size)} · ${
      video.resume && video.resume.resumeAt > 1
        ? `saved at ${formatTime(video.resume.resumeAt)}`
        : 'fresh start'
    }${
      playlist.length > 1
        ? `<br><span class="setup-playlist">Playlist: ${playlist.length} episodes in this folder</span>`
        : ''
    }`;
    createBtn.disabled = false;

    if (video.resume && video.resume.resumeAt > 1) {
      resumeBox.hidden = false;
      resumeTime.textContent = formatTime(video.resume.resumeAt);
      resumeCheck.checked = true;
    } else {
      resumeBox.hidden = true;
    }
  }

  function renderList() {
    if (!listEl) return;
    renderFolderPath();

    const subfolders = childFolders();
    const listedVideos = folderVideos();

    if (!subfolders.length && !listedVideos.length) {
      const rootEmpty = !currentFolder && !folders.length && !videos.length;
      listEl.innerHTML = `
        <div class="empty-library">
          ${icon(rootEmpty ? 'film' : 'folder', 32)}
          <strong>${rootEmpty ? 'The library is empty' : 'This folder is empty'}</strong>
          <p>${
            rootEmpty
              ? 'Use Add movie, or drop an MP4 into the videos folder next to server.js.'
              : 'Use Add movie, or create a series and season folder in /admin.'
          }</p>
        </div>`;
      updateSetup();
      return;
    }

    const folderRows = subfolders
      .map((folder) => {
        const name = folderName(folder);
        const directVideos = videos.filter((video) => (video.folder || '') === folder).length;
        const childCount = folders.filter((item) => parentFolder(item) === folder).length;
        const meta =
          [
            childCount ? `${childCount} folder${childCount === 1 ? '' : 's'}` : '',
            directVideos ? `${directVideos} movie${directVideos === 1 ? '' : 's'}` : '',
          ]
            .filter(Boolean)
            .join(' · ') || 'Folder';

        return `
          <button class="video-item is-folder" type="button" data-browse-folder="${escapeHtml(folder)}">
            <span class="video-icon folder-icon">${icon('folder')}</span>
            <span class="video-main">
              <span class="video-name">${escapeHtml(name)}</span>
              <span class="video-meta">${escapeHtml(meta)}</span>
            </span>
            <span class="folder-chevron">${icon('arrow-left')}</span>
          </button>`;
      })
      .join('');

    const videoRows = listedVideos
      .map((video) => {
        const badges = [];
        if (cachedIds.has(video.id)) badges.push('<span class="badge">Cached</span>');
        if (video.resume && video.resume.resumeAt > 1) {
          badges.push(`<span class="badge badge-yellow">Resume ${formatTime(video.resume.resumeAt)}</span>`);
        }

        return `
          <button class="video-item ${video.relativePath === selectedPath ? 'is-selected' : ''}" type="button" data-video-path="${escapeHtml(video.relativePath)}">
            <span class="video-icon">${icon('film')}</span>
            <span class="video-main">
              <span class="video-name">${escapeHtml(video.name)}</span>
              <span class="video-meta">${formatBytes(video.size)} ${badges.join('')}</span>
            </span>
            <span class="video-check">${icon('check')}</span>
          </button>`;
      })
      .join('');

    listEl.innerHTML = folderRows + videoRows;
    updateSetup();
  }

  async function load(showToast = false) {
    listEl.innerHTML = '<div class="empty-library"><span>Loading the library…</span></div>';
    try {
      const data = await api.videos();
      if (token !== state.routeToken) return;
      videos = Array.isArray(data.videos) ? data.videos : [];
      folders = Array.isArray(data.folders) ? data.folders : [];
      try {
        cachedIds = new Set((await db.listCachedVideos()).map((video) => video.id));
      } catch {
        cachedIds = new Set();
      }
      if (currentFolder && !folders.includes(currentFolder)) currentFolder = '';
      if (selectedPath && !videos.some((video) => video.relativePath === selectedPath)) selectedPath = null;
      renderList();
      if (showToast) toast('Library refreshed.', 'good');
    } catch (error) {
      if (token !== state.routeToken) return;
      videos = [];
      listEl.innerHTML = `
        <div class="empty-library">
          ${icon('alert', 32)}
          <strong>Could not load the library</strong>
          <p>${escapeHtml(error?.message || 'The server did not answer.')}</p>
          <button class="btn btn-ghost btn-sm" type="button" data-retry>Try again</button>
        </div>`;
      listEl.querySelector('[data-retry]')?.addEventListener('click', () => load(true));
    }
  }

  listEl.addEventListener('click', (event) => {
    const folderButton = event.target.closest('[data-browse-folder]');
    if (folderButton) {
      currentFolder = folderButton.dataset.browseFolder || '';
      selectedPath = null;
      renderList();
      return;
    }

    const videoButton = event.target.closest('[data-video-path]');
    if (!videoButton) return;
    selectedPath = videoButton.dataset.videoPath;
    renderList();
  });

  folderPathEl.addEventListener('click', (event) => {
    const folderButton = event.target.closest('[data-browse-folder]');
    if (!folderButton) return;
    currentFolder = folderButton.dataset.browseFolder || '';
    selectedPath = null;
    renderList();
  });

  addMovieBtn.addEventListener('click', () => {
    const dialog = new UploadDialog({
      defaultFolder: currentFolder,
      onComplete: async (result) => {
        await load(false);
        const video = result.video;
        if (video?.relativePath) {
          currentFolder = video.folder || '';
          selectedPath = video.relativePath;
          renderList();
        }
        toast(`Added ${video?.name || result.upload?.name || 'movie'} to the library.`, 'good');
      },
    });
    void dialog.open();
  });

  refreshBtn.addEventListener('click', () => load(true));

  nameInput.addEventListener('input', () => {
    state.hostName = nameInput.value.trim();
  });

  nameInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !createBtn.disabled) createBtn.click();
  });

  createBtn.addEventListener('click', async () => {
    const video = selectedVideo();
    if (!video) return;

    const hostName = nameInput.value.trim() || 'Host';
    state.hostName = hostName;
    safeLocalSet('wp-name', hostName);

    const useResume = Boolean(video.resume && resumeCheck.checked);
    const startAt = useResume ? video.resume.resumeAt : 0;

    createBtn.disabled = true;
    createBtn.textContent = 'Creating…';

    try {
      const result = await api.createParty({
        videoId: video.id,
        videoPath: video.relativePath,
        hostName,
        startAt,
      });
      try {
        sessionStorage.setItem(`wp-host-${result.code}`, result.hostToken);
      } catch {
        // sessionStorage can be blocked; the party still works without refresh recovery
      }
      window.location.hash = `#/party/${result.code}`;
    } catch (error) {
      createBtn.disabled = false;
      createBtn.textContent = 'Create party';
      toast(error?.message || 'Could not create the party.', 'error');
    }
  });

  await load(false);
}

async function renderPartyEntry(code, token) {
  document.title = `Party ${code} · Watch Party`;
  app.innerHTML = `
    ${topbar()}
    <main class="center-page">
      <div class="panel join-card">
        <p class="eyebrow">OPENING TICKET</p>
        <h1>${code}</h1>
        <p class="muted">Checking the room…</p>
      </div>
    </main>`;

  let info;
  try {
    info = await api.party(code);
  } catch (error) {
    if (token !== state.routeToken) return;
    renderPartyNotFound(code, error?.message);
    return;
  }
  if (token !== state.routeToken) return;

  let hostToken = null;
  try {
    hostToken = sessionStorage.getItem(`wp-host-${code}`);
  } catch {
    hostToken = null;
  }

  if (hostToken) {
    startRoom({
      code,
      role: 'host',
      token: hostToken,
      name: state.hostName || info.hostName || 'Host',
      info,
    });
    return;
  }

  const reconnecting = Boolean(info.reconnecting);
  app.innerHTML = `
    ${topbar()}
    <main class="center-page">
      <div class="panel join-card">
        <a class="back-link" href="#/">${icon('arrow-left', 16)} Back</a>
        <p class="eyebrow">JOIN A PARTY</p>
        <h1>${code}</h1>
        <p class="join-host muted">
          Hosted by <strong>${escapeHtml(info.hostName || 'Host')}</strong>
          · ${info.guestCount || 0} guest${info.guestCount === 1 ? '' : 's'}
          ${reconnecting ? '· host reconnecting' : ''}
        </p>

        <div class="join-video">
          ${icon('film')}
          <span class="join-video-main">
            <span>${escapeHtml(info.video?.name || 'Movie')}</span>
            ${info.video?.folder ? `<small>${escapeHtml(info.video.folder)}</small>` : ''}
          </span>
          <span>${formatBytes(info.video?.size || 0)}</span>
        </div>

        <form id="join-party-form">
          <label class="field">
            <span>Your name</span>
            <input id="guest-name" maxlength="40" placeholder="Guest" value="${escapeHtml(state.hostName)}">
          </label>
          <button class="btn btn-primary btn-block" type="submit">Join party</button>
        </form>
        <p class="fine-print">Choose download or stream after you join. Keep the tab open. If the host drops, another viewer takes over.</p>
      </div>
    </main>`;

  const form = document.getElementById('join-party-form');
  const nameInput = document.getElementById('guest-name');
  nameInput?.focus();
  nameInput?.select();

  form?.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = nameInput.value.trim() || 'Guest';
    state.hostName = name;
    safeLocalSet('wp-name', name);
    startRoom({ code, role: 'guest', token: null, name, info });
  });
}

function renderPartyNotFound(code, message) {
  document.title = 'Party not found · Watch Party';
  app.innerHTML = `
    ${topbar()}
    <main class="center-page">
      <div class="panel join-card join-error">
        <p class="eyebrow">PARTY NOT FOUND</p>
        <h1>${code}</h1>
        <p class="muted">${escapeHtml(message || 'This room does not exist, or the host already closed it.')}</p>
        <a class="btn btn-primary" href="#/">Back home</a>
      </div>
    </main>`;
}

function startRoom(options) {
  if (state.room) {
    state.room.destroy();
    state.room = null;
  }
  const room = new Room(options);
  state.room = room;
  room.start();
}

function normalizeCodeInput(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 5);
}

window.addEventListener('hashchange', () => {
  void renderRoute();
});

void renderRoute();
