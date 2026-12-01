import { appUrl } from './base.js';
import { folderName, folderOptionsHtml } from './folders.js';
import { UploadDialog } from './upload-ui.js';
import {
  confirmDialog,
  escapeHtml,
  formatBytes,
  icon,
  promptDialog,
  toast,
} from './ui.js';

const app = document.getElementById('admin-app');

const state = {
  session: null,
  tree: null,
  currentPath: '',
  selected: new Set(),
  busy: false,
};

async function adminFetch(path, { method = 'GET', body } = {}) {
  let response;
  try {
    response = await fetch(appUrl(path), {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        'X-WP-Admin': '1',
      },
      body: body ? JSON.stringify(body) : undefined,
      credentials: 'same-origin',
      cache: 'no-store',
    });
  } catch {
    throw new Error('Could not reach the server.');
  }

  const data = await response.json().catch(() => ({}));

  if (response.status === 401) {
    state.session = null;
    state.tree = null;
    renderLogin('Your admin session expired. Sign in again.');
    throw new Error('Admin login required.');
  }
  if (!response.ok) {
    const error = new Error(data.error || `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return data;
}

async function login(username, password) {
  const response = await fetch(appUrl('/api/admin/login'), {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-WP-Admin': '1',
    },
    body: JSON.stringify({ username, password }),
    credentials: 'same-origin',
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Could not sign in.');
  return data;
}

async function boot() {
  try {
    const response = await fetch(appUrl('/api/admin/session'), {
      credentials: 'same-origin',
      cache: 'no-store',
    });
    const session = await response.json().catch(() => ({}));
    if (!session.authenticated) {
      renderLogin();
      return;
    }
    state.session = session;
    await loadTree();
  } catch {
    renderLogin('Could not reach the server.');
  }
}

function brandMarkup() {
  return `
    <a class="brand" href="./" target="_blank" rel="noopener">
      <span class="brand-mark">${icon('play', 19)}</span>
      <span class="brand-name">WATCH<span>PARTY</span></span>
    </a>`;
}

function renderLogin(errorMessage = '') {
  document.title = 'Library Admin · Watch Party';
  app.innerHTML = `
    <main class="admin-login">
      <div class="panel admin-login-card">
        ${brandMarkup()}
        <p class="eyebrow">LIBRARY ADMIN</p>
        <h1>Sign in</h1>
        <p class="muted">Manage the folders and files inside <code>videos/</code>.</p>

        <form id="admin-login-form" class="admin-login-form">
          <label class="field">
            <span>Username</span>
            <input id="admin-username" value="admin" autocomplete="username" spellcheck="false">
          </label>
          <label class="field">
            <span>Password</span>
            <input id="admin-password" type="password" autocomplete="current-password">
          </label>
          <p class="login-error" id="login-error" ${errorMessage ? '' : 'hidden'}>${escapeHtml(errorMessage)}</p>
          <button class="btn btn-primary btn-block" type="submit" id="login-button">Sign in</button>
        </form>

        <p class="fine-print">Default login is <code>admin</code> / <code>admin123</code>. Change it after signing in.</p>
      </div>
    </main>`;

  const form = document.getElementById('admin-login-form');
  const username = document.getElementById('admin-username');
  const password = document.getElementById('admin-password');
  const error = document.getElementById('login-error');
  const button = document.getElementById('login-button');

  password?.focus();

  form?.addEventListener('submit', async (event) => {
    event.preventDefault();
    button.disabled = true;
    button.textContent = 'Signing in…';
    error.hidden = true;

    try {
      await login(username.value.trim() || 'admin', password.value);
      const response = await fetch(appUrl('/api/admin/session'), {
        credentials: 'same-origin',
        cache: 'no-store',
      });
      const session = await response.json().catch(() => ({}));
      state.session = session;
      await loadTree();
    } catch (err) {
      error.hidden = false;
      error.textContent = err?.message || 'Could not sign in.';
      button.disabled = false;
      button.textContent = 'Sign in';
      password.focus();
      password.select();
    }
  });
}

async function loadTree() {
  const tree = await adminFetch('/api/admin/tree');
  state.tree = tree;
  state.session = {
    authenticated: true,
    username: tree.username,
    defaultPassword: tree.defaultPassword,
  };
  if (state.currentPath && !tree.folders.some((folder) => folder.path === state.currentPath)) {
    state.currentPath = '';
  }
  state.selected.clear();
  renderDashboard();
}

function renderDashboard() {
  if (!state.tree) return;
  const tree = state.tree;
  const current = state.currentPath;
  const currentName = current ? folderName(current) : 'All videos';

  const subfolders = tree.folders
    .filter((folder) => folder.parent === current)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const videos = tree.videos
    .filter((video) => (video.folder || '') === current)
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

  const treeHtml = renderTree();
  const breadcrumb = renderBreadcrumb();
  const listHtml = renderRows(subfolders, videos);
  const selectedCount = state.selected.size;
  const anySelected = selectedCount > 0;
  const oneSelected = selectedCount === 1;

  document.title = 'Library Admin · Watch Party';
  app.innerHTML = `
    <main class="admin-shell">
      <header class="admin-topbar">
        <div class="admin-brand">
          ${brandMarkup()}
          <span class="admin-tag">LIBRARY ADMIN</span>
        </div>
        <div class="admin-top-actions">
          <span class="admin-disk" title="${tree.disk?.total ? `${formatBytes(tree.disk.total)} total` : ''}">
            ${tree.disk?.free != null ? `${formatBytes(tree.disk.free)} free` : ''}
          </span>
          <button class="btn btn-ghost btn-sm" type="button" id="change-password-top">Change password</button>
          <a class="btn btn-ghost btn-sm" href="./" target="_blank" rel="noopener">${icon('play')} Open app</a>
          <button class="btn btn-ghost btn-sm" type="button" id="logout-button">Log out</button>
        </div>
      </header>

      ${
        state.session?.defaultPassword
          ? `<div class="admin-banner">
               <span>${icon('alert')} The default password is active. Change it before adding friends to the network.</span>
               <button class="btn btn-primary btn-sm" type="button" id="change-password">Change password</button>
             </div>`
          : ''
      }

      <div class="admin-layout">
        <aside class="panel admin-sidebar">
          <div class="admin-side-head">
            <h2>Folders</h2>
            <button class="icon-btn" type="button" id="new-folder" aria-label="New folder">${icon('folder')}</button>
          </div>
          <div class="admin-tree" id="admin-tree">${treeHtml}</div>
          <p class="fine-print">Only the contents of <code>videos/</code> are managed here.</p>
        </aside>

        <section class="panel admin-content">
          <div class="admin-content-head">
            <div class="admin-content-title">
              <div class="admin-breadcrumb" id="admin-breadcrumb">${breadcrumb}</div>
              <h1>${escapeHtml(currentName)}</h1>
              <p class="muted">${subfolders.length} folder${subfolders.length === 1 ? '' : 's'} · ${videos.length} file${videos.length === 1 ? '' : 's'}</p>
            </div>
            <div class="admin-toolbar">
              <button class="btn btn-primary btn-sm" type="button" id="upload-button">${icon('download')} Upload</button>
            </div>
          </div>

          <div class="admin-selection-bar">
            <label class="check">
              <input type="checkbox" id="select-all">
              <span>Select all</span>
            </label>
            <span class="admin-selected-count" id="selected-count">${anySelected ? `${selectedCount} selected` : 'Nothing selected'}</span>
            <div class="admin-row-actions">
              <button class="btn btn-ghost btn-sm" type="button" data-action="rename" ${oneSelected ? '' : 'disabled'}>Rename</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="move" ${anySelected ? '' : 'disabled'}>Move</button>
              <button class="btn btn-ghost btn-sm" type="button" data-action="copy" ${anySelected ? '' : 'disabled'}>Copy</button>
              <button class="btn btn-danger-ghost btn-sm" type="button" data-action="delete" ${anySelected ? '' : 'disabled'}>Delete</button>
            </div>
          </div>

          <div class="admin-list" id="admin-list">${listHtml}</div>
        </section>
      </div>
    </main>`;

  bindDashboard();
}

function renderTree() {
  const folders = state.tree.folders;
  const items = [
    `<button class="admin-tree-item ${state.currentPath === '' ? 'is-active' : ''}" type="button" data-tree-folder="">
       ${icon('folder')}<span>All videos</span>
     </button>`,
  ];

  const walk = (parent, depth) => {
    const children = folders
      .filter((folder) => folder.parent === parent)
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

    for (const folder of children) {
      items.push(
        `<button class="admin-tree-item ${folder.path === state.currentPath ? 'is-active' : ''}" type="button" data-tree-folder="${escapeHtml(folder.path)}" style="--depth:${depth}">
           ${icon('folder')}<span>${escapeHtml(folder.name)}</span>
         </button>`,
      );
      walk(folder.path, depth + 1);
    }
  };

  walk('', 0);
  return items.join('');
}

function renderBreadcrumb() {
  const parts = [`<button type="button" data-tree-folder="">videos</button>`];
  if (state.currentPath) {
    let accumulated = '';
    for (const segment of state.currentPath.split('/')) {
      accumulated = accumulated ? `${accumulated}/${segment}` : segment;
      parts.push('<span>/</span>');
      parts.push(
        `<button type="button" data-tree-folder="${escapeHtml(accumulated)}" class="${
          accumulated === state.currentPath ? 'is-current' : ''
        }">${escapeHtml(segment)}</button>`,
      );
    }
  }
  return parts.join('');
}

function renderRows(subfolders, videos) {
  const rows = [];

  for (const folder of subfolders) {
    const childCount = state.tree.folders.filter((item) => item.parent === folder.path).length;
    const videoCount = state.tree.videos.filter((video) => video.folder === folder.path).length;
    const meta = [
      childCount ? `${childCount} folder${childCount === 1 ? '' : 's'}` : '',
      videoCount ? `${videoCount} file${videoCount === 1 ? '' : 's'}` : '',
    ]
      .filter(Boolean)
      .join(' · ') || 'Folder';

    rows.push(`
      <div class="admin-row admin-folder-row">
        <label class="admin-check">
          <input type="checkbox" data-select="${escapeHtml(folder.path)}" ${state.selected.has(folder.path) ? 'checked' : ''}>
        </label>
        <button class="admin-row-main" type="button" data-tree-folder="${escapeHtml(folder.path)}">
          <span class="admin-icon folder">${icon('folder')}</span>
          <span class="admin-main">
            <span class="admin-name">${escapeHtml(folder.name)}</span>
            <span class="admin-meta">${escapeHtml(meta)}</span>
          </span>
        </button>
      </div>`);
  }

  for (const video of videos) {
    const inUse = video.inUse?.length
      ? `<span class="admin-badge admin-badge-warn">In use: ${escapeHtml(video.inUse.join(', '))}</span>`
      : '';
    rows.push(`
      <div class="admin-row">
        <label class="admin-check">
          <input type="checkbox" data-select="${escapeHtml(video.relativePath)}" ${state.selected.has(video.relativePath) ? 'checked' : ''}>
        </label>
        <span class="admin-icon">${icon('film')}</span>
        <span class="admin-main">
          <span class="admin-name">${escapeHtml(video.name)}</span>
          <span class="admin-meta">${formatBytes(video.size)} · ${new Date(video.mtime).toLocaleString()}</span>
        </span>
        ${inUse}
        <span class="admin-id" title="Content ID">${escapeHtml(video.id.slice(0, 8))}</span>
      </div>`);
  }

  if (!rows.length) {
    return `
      <div class="admin-empty">
        ${icon('folder', 30)}
        <strong>This folder is empty</strong>
        <p>Upload a movie here, or create a series/season folder.</p>
      </div>`;
  }

  return rows.join('');
}

function bindDashboard() {
  const tree = document.getElementById('admin-tree');
  const breadcrumb = document.getElementById('admin-breadcrumb');
  const list = document.getElementById('admin-list');
  const selectAll = document.getElementById('select-all');
  const actions = document.querySelectorAll('[data-action]');

  const navigate = (path) => {
    state.currentPath = path;
    state.selected.clear();
    renderDashboard();
  };

  tree?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tree-folder]');
    if (!button) return;
    navigate(button.dataset.treeFolder || '');
  });

  breadcrumb?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tree-folder]');
    if (!button) return;
    navigate(button.dataset.treeFolder || '');
  });

  list?.addEventListener('click', (event) => {
    const button = event.target.closest('[data-tree-folder]');
    if (!button) return;
    navigate(button.dataset.treeFolder || '');
  });

  list?.addEventListener('change', (event) => {
    const checkbox = event.target.closest('[data-select]');
    if (!checkbox) return;
    if (checkbox.checked) state.selected.add(checkbox.dataset.select);
    else state.selected.delete(checkbox.dataset.select);
    updateSelectionUi();
  });

  selectAll?.addEventListener('change', () => {
    const checkboxes = Array.from(list?.querySelectorAll('[data-select]') || []);
    state.selected.clear();
    if (selectAll.checked) {
      for (const checkbox of checkboxes) state.selected.add(checkbox.dataset.select);
    }
    for (const checkbox of checkboxes) checkbox.checked = selectAll.checked;
    updateSelectionUi();
  });

  for (const action of actions) {
    action.addEventListener('click', () => {
      const name = action.dataset.action;
      if (name === 'rename') void renameSelected();
      if (name === 'move') void moveSelected(false);
      if (name === 'copy') void moveSelected(true);
      if (name === 'delete') void deleteSelected();
    });
  }

  document.getElementById('new-folder')?.addEventListener('click', () => void createFolder());
  document.getElementById('upload-button')?.addEventListener('click', () => openUpload());
  document.getElementById('logout-button')?.addEventListener('click', () => void logout());
  document.getElementById('change-password')?.addEventListener('click', () => openPasswordDialog());
  document.getElementById('change-password-top')?.addEventListener('click', () => openPasswordDialog());

  updateSelectionUi();
}

function updateSelectionUi() {
  const count = state.selected.size;
  const countEl = document.getElementById('selected-count');
  if (countEl) countEl.textContent = count ? `${count} selected` : 'Nothing selected';

  const actions = document.querySelectorAll('[data-action]');
  for (const action of actions) {
    const name = action.dataset.action;
    action.disabled = name === 'rename' ? count !== 1 : count === 0;
  }

  const selectAll = document.getElementById('select-all');
  const checkboxes = Array.from(document.querySelectorAll('#admin-list [data-select]'));
  if (selectAll) {
    selectAll.checked = checkboxes.length > 0 && checkboxes.every((checkbox) => checkbox.checked);
    selectAll.indeterminate = checkboxes.some((checkbox) => checkbox.checked) && !selectAll.checked;
  }
}

async function createFolder() {
  const name = await promptDialog({
    title: 'New folder',
    message: state.currentPath ? `Create a folder inside ${state.currentPath}.` : 'Create a folder at the top level.',
    label: 'Folder name',
    placeholder: 'Season 1',
    confirmLabel: 'Create',
  });
  if (!name) return;

  try {
    const result = await adminFetch('/api/admin/folders', {
      method: 'POST',
      body: { parent: state.currentPath, name },
    });
    toast(`Created ${result.path}.`, 'good');
    state.currentPath = result.path;
    await loadTree();
  } catch (error) {
    toast(error?.message || 'Could not create the folder.', 'error');
  }
}

async function renameSelected() {
  const [selected] = [...state.selected];
  if (!selected) return;
  const currentName = selected.includes('/') ? selected.slice(selected.lastIndexOf('/') + 1) : selected;

  const newName = await promptDialog({
    title: 'Rename',
    message: selected,
    label: 'New name',
    value: currentName,
    confirmLabel: 'Rename',
  });
  if (!newName || newName === currentName) return;

  try {
    const result = await adminFetch('/api/admin/rename', {
      method: 'POST',
      body: { path: selected, newName },
    });
    toast(`Renamed to ${result.path}.`, 'good');
    state.selected.clear();
    await loadTree();
  } catch (error) {
    toast(error?.message || 'Could not rename that item.', 'error');
  }
}

async function moveSelected(copy) {
  if (!state.selected.size) return;
  const paths = [...state.selected];
  const destination = await chooseFolderDialog({
    title: copy ? 'Copy to folder' : 'Move to folder',
    message: `${paths.length} item${paths.length === 1 ? '' : 's'} selected.`,
    folders: state.tree.folders.map((folder) => folder.path),
  });
  if (destination == null) return;

  try {
    const result = await adminFetch(copy ? '/api/admin/copy' : '/api/admin/move', {
      method: 'POST',
      body: { paths, destination },
    });
    toast(copy ? `Copied ${result.copied?.length || paths.length} item(s).` : `Moved ${result.moved?.length || paths.length} item(s).`, 'good');
    state.selected.clear();
    await loadTree();
  } catch (error) {
    toast(error?.message || `Could not ${copy ? 'copy' : 'move'} those items.`, 'error');
  }
}

async function deleteSelected() {
  if (!state.selected.size) return;
  const paths = [...state.selected];
  const confirmed = await confirmDialog({
    title: `Delete ${paths.length} item${paths.length === 1 ? '' : 's'}?`,
    message: `${paths.join(' · ')}\n\nThis removes the files or folders from the server. It cannot be undone.`,
    confirmLabel: 'Delete',
    danger: true,
  });
  if (!confirmed) return;

  try {
    const result = await adminFetch('/api/admin/delete', {
      method: 'POST',
      body: { paths },
    });
    toast(`Deleted ${result.removed?.length || paths.length} item(s).`, 'good');
    state.selected.clear();
    await loadTree();
  } catch (error) {
    toast(error?.message || 'Could not delete those items.', 'error');
  }
}

function openUpload() {
  const dialog = new UploadDialog({
    defaultFolder: state.currentPath,
    title: 'Upload a movie',
    onComplete: async () => {
      await loadTree();
    },
  });
  void dialog.open();
}

async function logout() {
  try {
    await fetch(appUrl('/api/admin/logout'), {
      method: 'POST',
      headers: { 'X-WP-Admin': '1' },
      credentials: 'same-origin',
    });
  } catch {
    // ignore
  }
  state.session = null;
  state.tree = null;
  state.selected.clear();
  renderLogin();
}

function openPasswordDialog() {
  const dialog = document.createElement('dialog');
  dialog.className = 'admin-dialog';
  dialog.innerHTML = `
    <div class="dialog-body">
      <h2>Change password</h2>
      <p>The admin username stays <code>${escapeHtml(state.session?.username || 'admin')}</code>.</p>
      <label class="field"><span>Current password</span><input type="password" id="pw-current" autocomplete="current-password"></label>
      <label class="field"><span>New password</span><input type="password" id="pw-new" autocomplete="new-password"></label>
      <label class="field"><span>Confirm new password</span><input type="password" id="pw-confirm" autocomplete="new-password"></label>
      <p class="login-error" id="pw-error" hidden></p>
      <div class="dialog-actions">
        <button class="btn btn-ghost" type="button" data-cancel>Cancel</button>
        <button class="btn btn-primary" type="button" id="pw-save">Save password</button>
      </div>
    </div>`;
  document.body.appendChild(dialog);
  dialog.showModal();

  const close = () => {
    if (dialog.open) dialog.close();
    dialog.remove();
  };

  dialog.querySelector('[data-cancel]')?.addEventListener('click', close);
  dialog.addEventListener('cancel', (event) => {
    event.preventDefault();
    close();
  });

  const error = dialog.querySelector('#pw-error');
  dialog.querySelector('#pw-save')?.addEventListener('click', async () => {
    const current = dialog.querySelector('#pw-current').value;
    const next = dialog.querySelector('#pw-new').value;
    const confirm = dialog.querySelector('#pw-confirm').value;

    error.hidden = true;
    if (next.length < 8) {
      error.hidden = false;
      error.textContent = 'The new password must be at least 8 characters.';
      return;
    }
    if (next !== confirm) {
      error.hidden = false;
      error.textContent = 'The new passwords do not match.';
      return;
    }

    try {
      await adminFetch('/api/admin/password', {
        method: 'POST',
        body: { currentPassword: current, newPassword: next },
      });
      state.session.defaultPassword = false;
      close();
      toast('Password changed. Other admin sessions were signed out.', 'good');
      renderDashboard();
    } catch (err) {
      error.hidden = false;
      error.textContent = err?.message || 'Could not change the password.';
    }
  });
}

function chooseFolderDialog({ title, message = '', folders, value = '' }) {
  return new Promise((resolve) => {
    const dialog = document.createElement('dialog');
    dialog.className = 'admin-dialog';
    dialog.innerHTML = `
      <div class="dialog-body">
        <h2>${escapeHtml(title)}</h2>
        ${message ? `<p>${escapeHtml(message)}</p>` : ''}
        <label class="field">
          <span>Destination</span>
          <select class="upload-select">${folderOptionsHtml(folders, value, { rootLabel: 'All videos (root)' })}</select>
        </label>
        <div class="dialog-actions">
          <button class="btn btn-ghost" type="button" data-cancel>Cancel</button>
          <button class="btn btn-primary" type="button" data-ok>Continue</button>
        </div>
      </div>`;
    document.body.appendChild(dialog);
    dialog.showModal();

    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      if (dialog.open) dialog.close();
      dialog.remove();
      resolve(result);
    };

    dialog.querySelector('[data-cancel]')?.addEventListener('click', () => settle(null));
    dialog.querySelector('[data-ok]')?.addEventListener('click', () => {
      settle(dialog.querySelector('.upload-select').value || '');
    });
    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      settle(null);
    });
  });
}

boot();
