import fs from 'node:fs/promises';
import path from 'node:path';
import { diskInfo } from './disk.js';
import {
  assertNoSymlinks,
  baseName,
  fail,
  normalizeRelPath,
  parentOf,
  pathExists,
  resolveInside,
  uniqueFolderPath,
  uniquePath,
  validateSegment,
} from './paths.js';

export class FileManager {
  constructor({ videosDir, library, hub, logger = console }) {
    this.videosDir = videosDir;
    this.library = library;
    this.hub = hub;
    this.logger = logger;
  }

  async tree() {
    const videos = await this.library.scan();
    const active = this.hub.activeVideoIds();

    return {
      folders: this.library.listFolders().map((folder) => ({
        path: folder,
        name: baseName(folder),
        parent: parentOf(folder),
      })),
      videos: videos.map((video) => ({
        id: video.id,
        name: video.name,
        relativePath: video.relativePath,
        folder: video.folder,
        size: video.size,
        mime: video.mime,
        mtime: video.mtimeMs,
        inUse: [...(active.get(video.id) || [])],
      })),
      disk: await diskInfo(this.videosDir),
    };
  }

  async createFolder({ parent = '', name }) {
    const parentRel = normalizeRelPath(parent);
    const folderName = validateSegment(String(name ?? '').trim());
    const relative = parentRel ? `${parentRel}/${folderName}` : folderName;

    const { abs: parentAbs } = resolveInside(this.videosDir, parentRel);
    await assertNoSymlinks(this.videosDir, parentRel);
    const parentStat = await fs.stat(parentAbs).catch(() => null);
    if (!parentStat?.isDirectory()) throw fail(400, 'The parent folder does not exist.');

    const { abs } = resolveInside(this.videosDir, relative);
    if (await pathExists(abs)) throw fail(409, 'A folder or file with that name already exists.');

    await fs.mkdir(abs);
    await this.library.scan();
    return { path: relative };
  }

  async rename({ path: entryPath, newName }) {
    await this.library.scan();

    const sourceRel = normalizeRelPath(entryPath, { allowRoot: false });
    const name = validateSegment(String(newName ?? '').trim());
    const parent = parentOf(sourceRel);
    const destinationRel = parent ? `${parent}/${name}` : name;

    if (destinationRel === sourceRel) return { path: sourceRel };

    const { abs: sourceAbs } = resolveInside(this.videosDir, sourceRel);
    await assertNoSymlinks(this.videosDir, parent);
    const stat = await fs.lstat(sourceAbs).catch(() => null);
    if (!stat) throw fail(404, 'That file or folder does not exist.');
    if (stat.isSymbolicLink()) throw fail(400, 'Symlinks are not allowed.');

    const { abs: destinationAbs } = resolveInside(this.videosDir, destinationRel);
    if (await pathExists(destinationAbs)) throw fail(409, 'A file or folder with that name already exists.');

    await this.assertNotActive(sourceRel);
    await fs.rename(sourceAbs, destinationAbs);
    await this.library.scan();
    return { path: destinationRel };
  }

  async move({ paths, destination }) {
    await this.library.scan();

    const destinationFolder = normalizeRelPath(destination);
    const { abs: destinationAbs } = resolveInside(this.videosDir, destinationFolder);
    await assertNoSymlinks(this.videosDir, destinationFolder);
    const destinationStat = await fs.stat(destinationAbs).catch(() => null);
    if (!destinationStat?.isDirectory()) throw fail(400, 'The destination folder does not exist.');

    const items = Array.isArray(paths) ? paths : [];
    if (!items.length) throw fail(400, 'Choose at least one item to move.');

    const planned = [];

    for (const item of items) {
      const sourceRel = normalizeRelPath(item, { allowRoot: false });
      const { abs: sourceAbs } = resolveInside(this.videosDir, sourceRel);
      await assertNoSymlinks(this.videosDir, parentOf(sourceRel));
      const stat = await fs.lstat(sourceAbs).catch(() => null);
      if (!stat) throw fail(404, `"${sourceRel}" does not exist.`);
      if (stat.isSymbolicLink()) throw fail(400, 'Symlinks are not allowed.');

      if (
        stat.isDirectory() &&
        (destinationFolder === sourceRel || destinationFolder.startsWith(`${sourceRel}/`))
      ) {
        throw fail(400, 'A folder cannot be moved into itself or one of its subfolders.');
      }

      const targetRel = destinationFolder
        ? `${destinationFolder}/${baseName(sourceRel)}`
        : baseName(sourceRel);
      if (targetRel === sourceRel) throw fail(400, 'That item is already in that folder.');

      const { abs: targetAbs } = resolveInside(this.videosDir, targetRel);
      if (await pathExists(targetAbs)) {
        throw fail(409, `"${baseName(sourceRel)}" already exists in the destination.`);
      }

      await this.assertNotActive(sourceRel);
      planned.push({ sourceRel, targetRel, sourceAbs, targetAbs });
    }

    for (const item of planned) {
      await fs.rename(item.sourceAbs, item.targetAbs);
    }

    await this.library.scan();
    return { moved: planned.map((item) => item.targetRel) };
  }

  async copy({ paths, destination }) {
    const destinationFolder = normalizeRelPath(destination);
    const { abs: destinationAbs } = resolveInside(this.videosDir, destinationFolder);
    await assertNoSymlinks(this.videosDir, destinationFolder);
    const destinationStat = await fs.stat(destinationAbs).catch(() => null);
    if (!destinationStat?.isDirectory()) throw fail(400, 'The destination folder does not exist.');

    const items = Array.isArray(paths) ? paths : [];
    if (!items.length) throw fail(400, 'Choose at least one item to copy.');

    const planned = [];

    for (const item of items) {
      const sourceRel = normalizeRelPath(item, { allowRoot: false });
      const { abs: sourceAbs } = resolveInside(this.videosDir, sourceRel);
      await assertNoSymlinks(this.videosDir, parentOf(sourceRel));
      const stat = await fs.lstat(sourceAbs).catch(() => null);
      if (!stat) throw fail(404, `"${sourceRel}" does not exist.`);
      if (stat.isSymbolicLink()) throw fail(400, 'Symlinks are not allowed.');

      if (
        stat.isDirectory() &&
        (destinationFolder === sourceRel || destinationFolder.startsWith(`${sourceRel}/`))
      ) {
        throw fail(400, 'A folder cannot be copied into itself or one of its subfolders.');
      }

      const target = stat.isDirectory()
        ? await uniqueFolderPath(destinationAbs, baseName(sourceRel))
        : await uniquePath(destinationAbs, baseName(sourceRel));

      planned.push({ sourceAbs, targetAbs: target.abs, targetRel: destinationFolder ? `${destinationFolder}/${target.name}` : target.name, isDirectory: stat.isDirectory() });
    }

    for (const item of planned) {
      try {
        if (item.isDirectory) {
          await fs.cp(item.sourceAbs, item.targetAbs, {
            recursive: true,
            errorOnExist: true,
            force: false,
          });
        } else {
          await fs.copyFile(item.sourceAbs, item.targetAbs);
        }
      } catch (err) {
        await fs.rm(item.targetAbs, { recursive: true, force: true }).catch(() => {});
        throw err;
      }
    }

    await this.library.scan();
    return { copied: planned.map((item) => item.targetRel) };
  }

  async remove({ paths }) {
    await this.library.scan();

    const items = Array.isArray(paths) ? paths : [];
    if (!items.length) throw fail(400, 'Choose at least one item to delete.');

    const planned = [];
    for (const item of items) {
      const relative = normalizeRelPath(item, { allowRoot: false });
      const { abs } = resolveInside(this.videosDir, relative);
      await assertNoSymlinks(this.videosDir, parentOf(relative));
      const stat = await fs.lstat(abs).catch(() => null);
      if (!stat) throw fail(404, `"${relative}" does not exist.`);
      if (stat.isSymbolicLink()) throw fail(400, 'Symlinks are not allowed.');
      await this.assertNotActive(relative);
      planned.push({ relative, abs });
    }

    for (const item of planned) {
      await fs.rm(item.abs, { recursive: true, force: false });
    }

    await this.library.scan();
    return { removed: planned.map((item) => item.relative) };
  }

  activeCodesFor(entryPath) {
    const relative = normalizeRelPath(entryPath, { allowRoot: false });
    const affected = this.library
      .list()
      .filter(
        (video) =>
          video.relativePath === relative || video.relativePath.startsWith(`${relative}/`),
      );
    const active = this.hub.activeVideoIds();
    const codes = new Set();
    for (const video of affected) {
      for (const code of active.get(video.id) || []) codes.add(code);
    }
    return [...codes];
  }

  async assertNotActive(entryPath) {
    const codes = this.activeCodesFor(entryPath);
    if (codes.length) {
      throw fail(
        409,
        `This item is being used by party ${codes.join(', ')}. End the party before moving, renaming, or deleting it.`,
      );
    }
  }
}
