import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

const CONFIG_VERSION = 1;
export const DEFAULT_ADMIN_USERNAME = 'admin';
export const DEFAULT_ADMIN_PASSWORD = 'admin123';
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;

export class AdminAuth {
  constructor(dataDir, logger = console) {
    this.file = path.join(dataDir, 'config.json');
    this.logger = logger;
    this.config = null;
    this.sessions = new Map();
  }

  async init() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });

    let parsed = null;
    try {
      const raw = (await fs.readFile(this.file, 'utf8')).replace(/^\uFEFF/, '');
      parsed = JSON.parse(raw);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        this.logger.warn?.('[admin] could not read config:', err.message);
        await this.backupBrokenConfig();
      }
    }

    if (!isValidConfig(parsed)) {
      parsed = await createDefaultConfig();
      await this.saveConfig(parsed);
      this.logger.log(
        `[admin] created default admin login: ${DEFAULT_ADMIN_USERNAME} / ${DEFAULT_ADMIN_PASSWORD}`,
      );
    }

    this.config = parsed;
  }

  get username() {
    return this.config?.admin?.username || DEFAULT_ADMIN_USERNAME;
  }

  isDefaultPassword() {
    return Boolean(this.config?.defaultPassword);
  }

  async verify(username, password) {
    if (!this.config?.admin) return false;

    const candidate = String(password ?? '');
    const expectedUsername = this.config.admin.username;
    const computed = Buffer.from(await hashPassword(candidate, this.config.admin.salt), 'hex');
    const stored = Buffer.from(this.config.admin.hash, 'hex');
    const passwordOk =
      computed.length === stored.length && timingSafeEqual(computed, stored);

    return String(username ?? '') === expectedUsername && passwordOk;
  }

  async changePassword(currentPassword, nextPassword) {
    if (!(await this.verify(this.username, currentPassword))) {
      throw withStatus(new Error('Current password is incorrect.'), 400);
    }
    if (String(nextPassword ?? '').length < 8) {
      throw withStatus(new Error('The new password must be at least 8 characters.'), 400);
    }

    const salt = randomBytes(16).toString('hex');
    const hash = await hashPassword(nextPassword, salt);
    this.config.admin.salt = salt;
    this.config.admin.hash = hash;
    this.config.admin.updatedAt = Date.now();
    this.config.defaultPassword = false;
    await this.saveConfig(this.config);
  }

  createSession() {
    const token = randomBytes(32).toString('hex');
    this.sessions.set(token, {
      createdAt: Date.now(),
      expiresAt: Date.now() + SESSION_TTL_MS,
    });
    return token;
  }

  validateSession(token) {
    if (!token) return false;
    const session = this.sessions.get(token);
    if (!session) return false;
    if (session.expiresAt <= Date.now()) {
      this.sessions.delete(token);
      return false;
    }
    session.expiresAt = Date.now() + SESSION_TTL_MS;
    return true;
  }

  destroySession(token) {
    if (token) this.sessions.delete(token);
  }

  clearSessions(exceptToken = null) {
    for (const token of this.sessions.keys()) {
      if (token !== exceptToken) this.sessions.delete(token);
    }
  }

  async saveConfig(config = this.config) {
    const tmp = `${this.file}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(config, null, 2), 'utf8');
    await fs.rename(tmp, this.file);
  }

  async backupBrokenConfig() {
    try {
      const backup = `${this.file}.bad-${Date.now()}`;
      await fs.rename(this.file, backup);
      this.logger.warn?.(`[admin] backed up unreadable config to ${backup}`);
    } catch {
      // If it cannot be moved, the default config will overwrite it.
    }
  }
}

async function createDefaultConfig() {
  const salt = randomBytes(16).toString('hex');
  const hash = await hashPassword(DEFAULT_ADMIN_PASSWORD, salt);
  return {
    version: CONFIG_VERSION,
    admin: {
      username: DEFAULT_ADMIN_USERNAME,
      salt,
      hash,
      updatedAt: Date.now(),
    },
    defaultPassword: true,
    createdAt: Date.now(),
  };
}

function isValidConfig(config) {
  return Boolean(
    config &&
      config.version === CONFIG_VERSION &&
      config.admin &&
      typeof config.admin.username === 'string' &&
      typeof config.admin.salt === 'string' &&
      typeof config.admin.hash === 'string',
  );
}

async function hashPassword(password, salt) {
  const buffer = await scrypt(String(password ?? ''), String(salt), 64);
  return Buffer.from(buffer).toString('hex');
}

function withStatus(error, status) {
  error.status = status;
  return error;
}
