import { appUrl } from './base.js';
import { escapeHtml, formatBytes, formatSpeed, icon } from './ui.js';
import { folderOptionsHtml } from './folders.js';
import { cancelUpload, uploadFile, validateUploadFile } from './upload.js';

export class UploadDialog {
  constructor({ defaultFolder = '', onComplete = null, title = 'Add a movie' } = {}) {
    this.defaultFolder = defaultFolder || '';
    this.onComplete = onComplete;
    this.title = title;
    this.dialog = null;
    this.files = [];
    this.rows = [];
    this.folders = [];
    this.uploading = false;
    this.abort = null;
    this.uploadId = null;
  }

  async open() {
    this.folders = await loadFolders();
    if (!this.folders.includes(this.defaultFolder)) this.defaultFolder = '';
    this.build();
    this.dialog.showModal();
  }

  build() {
    const dialog = document.createElement('dialog');
    dialog.className = 'upload-dialog';
    dialog.innerHTML = `
      <div class="dialog-body upload-body">
        <div class="upload-head">
          <div>
            <p class="eyebrow">LIBRARY</p>
            <h2>${escapeHtml(this.title)}</h2>
          </div>
          <button class="icon-btn" type="button" data-close aria-label="Close">${icon('x')}</button>
        </div>

        <label class="field">
          <span>Destination folder</span>
          <select class="upload-select" id="upload-folder">
            ${folderOptionsHtml(this.folders, this.defaultFolder, { rootLabel: 'All movies (root)' })}
          </select>
        </label>
        <p class="fine-print">Create series and season folders in <a href="./admin" target="_blank" rel="noopener">the admin page</a>.</p>

        <label class="upload-drop" id="upload-drop">
          <span class="upload-drop-icon">${icon('download')}</span>
          <strong>Choose videos or drop them here</strong>
          <span>MP4, M4V, or WebM. Uploads resume if the connection drops.</span>
          <input
            type="file"
            id="upload-input"
            accept=".mp4,.m4v,.webm,video/mp4,video/webm,video/x-m4v"
            multiple
            hidden
          >
        </label>

        <div class="upload-list" id="upload-list"></div>

        <p class="upload-note">Keep this tab open while uploading. Files over 2 GB may not play back even if they upload.</p>

        <div class="upload-actions">
          <button class="btn btn-ghost" type="button" data-close>Close</button>
          <button class="btn btn-primary" type="button" id="upload-start" disabled>
            ${icon('download')} Upload
          </button>
        </div>
      </div>`;

    document.body.appendChild(dialog);
    this.dialog = dialog;
    this.onHashChange = () => {
      void this.close();
    };
    window.addEventListener('hashchange', this.onHashChange);
    this.folderSelect = dialog.querySelector('#upload-folder');
    this.fileInput = dialog.querySelector('#upload-input');
    this.dropZone = dialog.querySelector('#upload-drop');
    this.list = dialog.querySelector('#upload-list');
    this.startButton = dialog.querySelector('#upload-start');

    for (const button of dialog.querySelectorAll('[data-close]')) {
      button.addEventListener('click', () => this.close());
    }

    this.fileInput.addEventListener('change', () => {
      this.setFiles(Array.from(this.fileInput.files || []));
    });

    for (const eventName of ['dragenter', 'dragover']) {
      this.dropZone.addEventListener(eventName, (event) => {
        event.preventDefault();
        this.dropZone.classList.add('is-dragging');
      });
    }
    for (const eventName of ['dragleave', 'dragend']) {
      this.dropZone.addEventListener(eventName, () => {
        this.dropZone.classList.remove('is-dragging');
      });
    }
    this.dropZone.addEventListener('drop', (event) => {
      event.preventDefault();
      this.dropZone.classList.remove('is-dragging');
      if (this.uploading) return;
      this.setFiles(Array.from(event.dataTransfer?.files || []));
    });

    this.startButton.addEventListener('click', () => this.startUploads());

    dialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      this.close();
    });
  }

  setFiles(files) {
    if (this.uploading) return;
    this.files = files;
    this.list.innerHTML = '';
    this.rows = [];

    for (const file of files) {
      const row = document.createElement('div');
      row.className = 'upload-row';
      row.innerHTML = `
        <div class="upload-row-head">
          <span class="upload-name">${escapeHtml(file.name)}</span>
          <span class="upload-status">Ready</span>
        </div>
        <div class="progress"><div class="progress-fill"></div></div>
        <div class="upload-row-meta">${formatBytes(file.size)}</div>`;
      this.list.appendChild(row);
      this.rows.push({ file, row });
    }

    this.startButton.disabled = files.length === 0;
    this.startButton.innerHTML = `${icon('download')} Upload${files.length > 1 ? ` ${files.length}` : ''}`;
  }

  async startUploads() {
    if (this.uploading || !this.files.length) return;

    this.uploading = true;
    this.abort = new AbortController();
    this.uploadId = null;
    this.folderSelect.disabled = true;
    this.fileInput.disabled = true;
    this.startButton.disabled = true;

    const folder = this.folderSelect.value || '';

    for (const item of this.rows) {
      if (this.abort.signal.aborted) break;

      const { file, row } = item;
      const status = row.querySelector('.upload-status');
      const fill = row.querySelector('.progress-fill');
      const meta = row.querySelector('.upload-row-meta');

      try {
        validateUploadFile(file);
      } catch (error) {
        row.classList.add('is-error');
        status.textContent = error.message;
        continue;
      }

      row.classList.add('is-active');
      status.textContent = 'Starting…';
      fill.style.width = '0%';

      try {
        const result = await uploadFile(file, {
          folder,
          signal: this.abort.signal,
          onUploadId: (id) => {
            this.uploadId = id;
          },
          onProgress: (progress) => {
            fill.style.width = `${Math.round(progress.fraction * 100)}%`;
            status.textContent = `${Math.round(progress.fraction * 100)}%`;
            meta.textContent = `${formatBytes(progress.uploaded)} / ${formatBytes(progress.total)}${
              progress.speed > 0 ? ` · ${formatSpeed(progress.speed)}` : ''
            }`;
          },
        });

        row.classList.remove('is-active');
        row.classList.add('is-done');
        fill.style.width = '100%';
        status.textContent = 'Added';
        meta.textContent = `${formatBytes(result.video?.size || file.size)} · ${
          result.video?.relativePath || result.upload?.relativePath || file.name
        }`;
        this.uploadId = null;
        try {
          await this.onComplete?.(result);
        } catch {
          // The upload succeeded even if the parent refresh failed.
        }
      } catch (error) {
        row.classList.remove('is-active');
        row.classList.add('is-error');
        if (error?.name === 'AbortError') {
          status.textContent = 'Cancelled';
          break;
        }
        status.textContent = 'Failed';
        meta.textContent = error?.message || 'Upload failed.';
      }
    }

    if (this.abort) this.abort = null;
    this.uploading = false;
    this.folderSelect.disabled = false;
    this.fileInput.disabled = false;
    this.startButton.disabled = true;
    this.startButton.innerHTML = `${icon('check')} Done`;
    this.files = [];
  }

  async close() {
    if (this.onHashChange) {
      window.removeEventListener('hashchange', this.onHashChange);
      this.onHashChange = null;
    }
    if (this.uploading) {
      this.uploading = false;
      this.abort?.abort();
      if (this.uploadId) await cancelUpload(this.uploadId).catch(() => {});
    }
    if (this.dialog?.open) this.dialog.close();
    this.dialog?.remove();
    this.dialog = null;
  }
}

async function loadFolders() {
  try {
    const response = await fetch(appUrl('/api/folders'), { cache: 'no-store' });
    if (!response.ok) return [];
    const data = await response.json();
    return Array.isArray(data.folders) ? data.folders : [];
  } catch {
    return [];
  }
}
