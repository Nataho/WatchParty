import fs from 'node:fs/promises';

export async function diskInfo(dir) {
  try {
    const stats = await fs.statfs(dir);
    return {
      free: Number(stats.bavail) * Number(stats.bsize),
      total: Number(stats.blocks) * Number(stats.bsize),
    };
  } catch {
    return { free: null, total: null };
  }
}
