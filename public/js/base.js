const config = window.__WATCHPARTY__ || {};

export const basePath = String(config.basePath || '').replace(/\/+$/, '');
export const publicUrl = String(config.publicUrl || '').replace(/\/+$/, '');

export function appUrl(path = '') {
  const clean = String(path).replace(/^\/+/, '');
  return new URL(clean, document.baseURI).href;
}

export function socketUrl(path = 'ws') {
  const url = new URL(String(path).replace(/^\/+/, ''), document.baseURI);
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  return url.href;
}

export function inviteUrl(code) {
  const base = publicUrl || document.baseURI;
  const pageBase = base.endsWith('/') ? base : `${base}/`;
  return new URL(`#/party/${String(code || '').toUpperCase()}`, pageBase).href;
}
