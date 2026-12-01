export function parentFolder(relativePath) {
  const value = String(relativePath || '');
  const index = value.lastIndexOf('/');
  return index < 0 ? '' : value.slice(0, index);
}

export function folderName(relativePath) {
  const value = String(relativePath || '');
  const index = value.lastIndexOf('/');
  return index < 0 ? value : value.slice(index + 1);
}

export function folderDepth(relativePath) {
  if (!relativePath) return 0;
  return String(relativePath).split('/').filter(Boolean).length;
}

export function folderOptionsHtml(folders, selected = '', { rootLabel = 'All movies (root)' } = {}) {
  const options = [`<option value="">${escapeOption(rootLabel)}</option>`];
  for (const folder of folders || []) {
    const depth = Math.max(0, folderDepth(folder) - 1);
    const label = `${'\u00A0\u00A0'.repeat(depth)}${folderName(folder)}`;
    options.push(
      `<option value="${escapeOption(folder)}"${folder === selected ? ' selected' : ''}>${escapeOption(label)}</option>`,
    );
  }
  if (selected && !(folders || []).includes(selected)) {
    options.push(`<option value="${escapeOption(selected)}" selected>${escapeOption(selected)}</option>`);
  }
  return options.join('');
}

function escapeOption(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}
