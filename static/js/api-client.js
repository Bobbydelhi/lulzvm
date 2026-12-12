// @ts-check

import { getApiToken, validateISOFile } from './dom-guard.js';

/** @type {((error: ApiError) => void) | null} */
let unauthorizedHandler = null;

/**
 * Structured HTTP/API error with status code and parsed payload.
 */
export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   * @param {unknown} [data]
   */
  constructor(message, status, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

/**
 * Register a callback invoked whenever the backend responds with HTTP 401.
 * @param {((error: ApiError) => void) | null} handler
 * @returns {void}
 */
export function setUnauthorizedHandler(handler) {
  if (handler !== null && typeof handler !== 'function') {
    throw new TypeError('Unauthorized handler must be a function or null');
  }
  unauthorizedHandler = handler;
}

/**
 * Validate that a request target is a safe relative same-origin path.
 * @param {string} path
 * @returns {string}
 */
function assertSafeApiPath(path) {
  if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
    throw new ApiError('Invalid API path: must be a relative same-origin path', 400);
  }
  return path;
}

/**
 * Extract a human-readable error message from a parsed response payload.
 * @param {unknown} payload
 * @param {number} status
 * @returns {string}
 */
function extractErrorDetail(payload, status) {
  if (payload && typeof payload === 'object') {
    const record = /** @type {Record<string, unknown>} */ (payload);
    if (typeof record.detail === 'string' && record.detail.trim()) {
      return record.detail;
    }
    if (Array.isArray(record.detail) && record.detail.length > 0) {
      const first = record.detail[0];
      if (first && typeof first === 'object' && typeof /** @type {Record<string, unknown>} */ (first).msg === 'string') {
        return String(/** @type {Record<string, unknown>} */ (first).msg);
      }
    }
    if (typeof record.message === 'string' && record.message.trim()) {
      return record.message;
    }
  }
  if (typeof payload === 'string' && payload.trim()) {
    return payload.trim();
  }
  return `HTTP ${status}`;
}

/**
 * Perform a same-origin JSON API request with CSRF header and optional API key.
 * @param {string} method
 * @param {string} [path]
 * @param {unknown} [body]
 * @param {{ signal?: AbortSignal, headers?: Record<string, string>, suppressUnauthorizedHandler?: boolean }} [options]
 * @returns {Promise<any>}
 */
export async function apiRequest(method, path = '', body = null, options = {}) {
  let resolvedMethod = String(method || 'GET').toUpperCase();
  let resolvedPath = path;
  let resolvedBody = body;
  let resolvedOptions = options || {};

  if (typeof method === 'string' && method.startsWith('/') && (!path || typeof path === 'object')) {
    resolvedPath = method;
    resolvedMethod = 'GET';
    resolvedOptions = /** @type {typeof resolvedOptions} */ (typeof path === 'object' && path !== null ? path : {});
    resolvedBody = null;
  } else if (
    (resolvedMethod === 'GET' || resolvedMethod === 'HEAD') &&
    body &&
    typeof body === 'object' &&
    !Array.isArray(body) &&
    ('signal' in /** @type {Record<string, unknown>} */ (body) ||
      'headers' in /** @type {Record<string, unknown>} */ (body) ||
      'suppressUnauthorizedHandler' in /** @type {Record<string, unknown>} */ (body)) &&
    Object.keys(resolvedOptions).length === 0
  ) {
    resolvedOptions = /** @type {typeof resolvedOptions} */ (body);
    resolvedBody = null;
  }

  const safePath = assertSafeApiPath(resolvedPath);

  /** @type {Record<string, string>} */
  const headers = {
    Accept: 'application/json',
    'X-Requested-With': 'XMLHttpRequest',
    ...(resolvedOptions.headers || {}),
  };

  const token = getApiToken();
  if (token) {
    headers['X-API-Key'] = token;
  }

  /** @type {RequestInit} */
  const fetchOptions = {
    method: resolvedMethod,
    headers,
    credentials: 'same-origin',
    signal: resolvedOptions.signal,
  };

  if (resolvedBody !== null && resolvedBody !== undefined && resolvedMethod !== 'GET' && resolvedMethod !== 'HEAD') {
    if (typeof FormData !== 'undefined' && resolvedBody instanceof FormData) {
      fetchOptions.body = resolvedBody;
    } else {
      headers['Content-Type'] = 'application/json';
      fetchOptions.body = JSON.stringify(resolvedBody);
    }
  }

  const response = await fetch(safePath, fetchOptions);

  if (!response.ok) {
    let parsedError = null;
    try {
      const rawText = await response.text();
      if (rawText) {
        try {
          parsedError = JSON.parse(rawText);
        } catch {
          parsedError = rawText;
        }
      }
    } catch {
      parsedError = null;
    }

    const message = extractErrorDetail(parsedError, response.status);
    const apiErr = new ApiError(message, response.status, parsedError);

    if (response.status === 401 && unauthorizedHandler && !resolvedOptions.suppressUnauthorizedHandler) {
      unauthorizedHandler(apiErr);
    }

    throw apiErr;
  }

  if (response.status === 204) {
    return null;
  }

  const contentType = response.headers.get('content-type') || '';
  const text = await response.text();
  if (!text) return null;

  if (contentType.includes('application/json')) {
    return JSON.parse(text);
  }

  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/**
 * Upload an ISO image using XMLHttpRequest to emit real-time progress updates.
 * @param {File} file
 * @param {{ onProgress?: (percent: number, loaded?: number, total?: number) => void, signal?: AbortSignal } | ((percent: number, loaded?: number, total?: number) => void)} [options]
 * @returns {Promise<any>}
 */
export function uploadISOFile(file, options = {}) {
  const validFile = /** @type {File} */ (validateISOFile(file));
  const resolved = typeof options === 'function' ? { onProgress: options } : (options || {});
  const { onProgress, signal } = resolved;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Upload aborted', 'AbortError'));
      return;
    }

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/storage/upload-iso', true);
    xhr.withCredentials = false;
    xhr.setRequestHeader('X-Requested-With', 'XMLHttpRequest');

    const token = getApiToken();
    if (token) {
      xhr.setRequestHeader('X-API-Key', token);
    }

    const cleanupAbort = () => {
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const onAbort = () => {
      xhr.abort();
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && typeof onProgress === 'function') {
        const percent = Math.min(100, Math.max(0, Math.round((event.loaded / event.total) * 100)));
        onProgress(percent, event.loaded, event.total);
      }
    };

    xhr.onload = () => {
      cleanupAbort();
      let parsed = null;
      if (xhr.responseText) {
        try {
          parsed = JSON.parse(xhr.responseText);
        } catch {
          parsed = xhr.responseText;
        }
      }

      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(parsed);
        return;
      }

      const message = extractErrorDetail(parsed, xhr.status);
      const apiErr = new ApiError(message, xhr.status, parsed);
      if (xhr.status === 401 && unauthorizedHandler) {
        unauthorizedHandler(apiErr);
      }
      reject(apiErr);
    };

    xhr.onerror = () => {
      cleanupAbort();
      reject(new ApiError('Network error during ISO upload', 0));
    };

    xhr.onabort = () => {
      cleanupAbort();
      reject(new DOMException('Upload aborted', 'AbortError'));
    };

    const formData = new FormData();
    formData.append('file', validFile);
    xhr.send(formData);
  });
}
