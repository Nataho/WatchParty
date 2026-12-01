import fs from 'node:fs/promises';
import path from 'node:path';

export const VIDEO_EXTENSIONS = new Map([
  ['.mp4', 'video/mp4'],
  ['.m4v', 'video/mp4'],
  ['.webm', 'video/webm'],
]);

export const MAX_FOLDER_DEPTH = 6;
export const MAX_SEGMENT_LENGTH = 80;
export const MAX_REL_PATH_LENGTH = 220;

const RESERVED_NAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;
const INVALID_CHARS = /[<>:"|?*\/\\\u0000-\u001f]/;

export class PathError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'PathError';
    this.status = status;
  }
}

export function normalizeRelPath(input, { allowRoot = true, maxDepth = MAX_FOLDER_DEPTH } = {}) {
  if (input == null) input = '';
  if (typeof input !== 'string') throw new PathError('Path must be text.');

  const trimmed = input.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!trimmed) {
    if (allowRoot) return '';
    throw new PathError('A folder path is required.');
  }

  const segments = trimmed.split('/').map((segment) => segment.trim());
  if (segments.length > maxDepth) throw new PathError('That folder is nested too deeply.');

  for (const segment of segments) validateSegment(segment);
  const normalized = segments.join('/');
  if (normalized.length > MAX_REL_PATH_LENGTH) {
    throw new PathError('That path is too long.');
  }
  return normalized;
}

export function validateSegment(segment) {
  const value = String(segment ?? '').trim();
  if (!value) throw new PathError('Names cannot be empty.');
  if (value === '.' || value === '..') throw new PathError('That name is not allowed.');
  if (value.startsWith('.')) throw new PathError('Hidden names are not allowed.');
  if (value.length > MAX_SEGMENT_LENGTH) throw new PathError('That name is too long.');
  if (INVALID_CHARS.test(value)) {
    throw new PathError('Names cannot contain < > : " | ? * or control characters.');
  }
  if (value.endsWith('.') || value.endsWith(' ')) {
    throw new PathError('Names cannot end with a dot or a space.');
  }
  if (RESERVED_NAMES.test(value)) throw new PathError('That name is reserved by Windows.');
  return value;
}

export function sanitizeFileName(name) {
  const base = path.basename(String(name ?? '').replace(/\\/g, '/')).trim();
  validateSegment(base);
  if (!isVideoFileName(base)) {
    throw new PathError('Only MP4, M4V, and WebM files can be uploaded.');
  }
  return base;
}

export function isVideoFileName(name) {
  return VIDEO_EXTENSIONS.has(path.extname(String(name ?? '')).toLowerCase());
}

export function videoMime(name) {
  return VIDEO_EXTENSIONS.get(path.extname(String(name ?? '')).toLowerCase()) || 'application/octet-stream';
}

export function parentOf(relativePath) {
  const index = String(relativePath || '').lastIndexOf('/');
  return index < 0 ? '' : relativePath.slice(0, index);
}

export function baseName(relativePath) {
  const value = String(relativePath || '');
  const index = value.lastIndexOf('/');
  return index < 0 ? value : value.slice(index + 1);
}

export function joinRel(...parts) {
  return parts
    .map((part) => String(part || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, ''))
    .filter(Boolean)
    .join('/');
}

export function relativeVideoPath(folder, name) {
  return folder ? `${folder}/${name}` : name;
}

export function resolveInside(root, relativePath) {
  const normalized = normalizeRelPath(relativePath);
  const rootAbs = path.resolve(root);
  const abs = path.resolve(rootAbs, ...normalized.split('/').filter(Boolean));
  if (abs !== rootAbs && !abs.startsWith(rootAbs + path.sep)) {
    throw new PathError('That path escapes the videos folder.');
  }
  return { abs, rel: normalized, rootAbs };
}

export async function assertNoSymlinks(root, relativePath) {
  const { abs, rootAbs } = resolveInside(root, relativePath);
  const parts = path.relative(rootAbs, abs).split(path.sep).filter(Boolean);
  let current = rootAbs;

  for (const part of parts) {
    current = path.join(current, part);
    try {
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink()) throw new PathError('Symlinks are not allowed.');
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
}

export async function pathExists(target) {
  try {
    await fs.lstat(target);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

export async function uniquePath(dir, name) {
  const extension = path.extname(name);
  const stem = path.basename(name, extension);

  for (let index = 1; index <= 999; index += 1) {
    const candidate = index === 1 ? name : `${stem} (${index})${extension}`;
    const absolute = path.join(dir, candidate);
    if (!(await pathExists(absolute))) return { abs: absolute, name: candidate };
  }

  throw new PathError('Could not find an available file name.', 409);
}

export async function uniqueFolderPath(parentDir, name) {
  for (let index = 1; index <= 999; index += 1) {
    const candidate = index === 1 ? name : `${name} (${index})`;
    const absolute = path.join(parentDir, candidate);
    if (!(await pathExists(absolute))) return { abs: absolute, name: candidate };
  }

  throw new PathError('Could not find an available folder name.', 409);
}

export function fail(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
