import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const STATE_VERSION = 1;

export class ResumeStore {
  constructor(dataDir, logger = console) {
    this.file = path.join(dataDir, 'state.json');
    this.logger = logger;
    this.data = { version: STATE_VERSION, videos: {} };
    this.timer = null;
    this.stopped = false;
    this.saveChain = Promise.resolve();
  }

  async init() {
    try {
      const raw = (await fsp.readFile(this.file, 'utf8')).replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && parsed.videos && typeof parsed.videos === 'object') {
        this.data = { version: STATE_VERSION, videos: parsed.videos };
      }
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger.warn?.('[resume] could not read state:', err.message);
      }
    }
  }

  get(fingerprint) {
    const entry = this.data.videos[fingerprint];
    return entry ? { ...entry } : null;
  }

  set(video, { position, resumeAt, reason }) {
    if (!video?.fingerprint) return;
    this.data.videos[video.fingerprint] = {
      id: video.id,
      name: video.name,
      position: round(position),
      resumeAt: round(resumeAt),
      reason: String(reason || 'progress'),
      updatedAt: Date.now(),
    };
    this.schedule();
  }

  schedule() {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.save().catch((err) => {
        this.logger.warn?.('[resume] save failed:', err.message);
      });
    }, 600);
    this.timer.unref?.();
  }

  async save() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.stopped) return;

    const payload = JSON.stringify(this.data, null, 2);
    const tmp = `${this.file}.tmp`;
    this.saveChain = this.saveChain
      .then(async () => {
        if (this.stopped) return;
        await fsp.writeFile(tmp, payload, 'utf8');
        await fsp.rename(tmp, this.file);
      })
      .catch((err) => {
        this.logger.warn?.('[resume] write failed:', err.message);
      });
    await this.saveChain;
  }

  flushSync() {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      const payload = JSON.stringify(this.data, null, 2);
      const tmp = `${this.file}.tmp`;
      fs.writeFileSync(tmp, payload, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (err) {
      this.logger.warn?.('[resume] shutdown write failed:', err.message);
    }
  }

  async flush() {
    await this.save();
  }
}

function round(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.round(n * 10) / 10;
}
