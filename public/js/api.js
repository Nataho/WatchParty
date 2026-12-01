import { appUrl } from './base.js';

export class ApiError extends Error {
  constructor(message, status = 0) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

async function request(path, { method = 'GET', body, signal } = {}) {
  let response;
  try {
    response = await fetch(appUrl(path), {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal,
      cache: 'no-store',
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    throw new ApiError('Could not reach the server. Is it still running?', 0);
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    // non-JSON error page
  }

  if (!response.ok) {
    throw new ApiError(data?.error || `Request failed (${response.status})`, response.status);
  }
  return data;
}

export const api = {
  health: () => request('/api/health'),
  videos: () => request('/api/videos'),
  folders: () => request('/api/folders'),
  video: (id) => request(`/api/videos/${encodeURIComponent(id)}`),
  createParty: (payload) => request('/api/parties', { method: 'POST', body: payload }),
  party: (code) => request(`/api/parties/${encodeURIComponent(code)}`),
  adminSession: () => request('/api/admin/session'),
};
