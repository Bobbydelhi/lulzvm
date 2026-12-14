const KEY_STORE = 'lulzvm.apikey';

export class ApiError extends Error {
  constructor(status, detail) {
    super(detail);
    this.status = status;
    this.detail = detail;
  }
}

export const getKey = () => sessionStorage.getItem(KEY_STORE) || '';
export const setKey = key => (key ? sessionStorage.setItem(KEY_STORE, key) : sessionStorage.removeItem(KEY_STORE));

function detailText(d, fallback) {
  if (Array.isArray(d)) return d.map(e => `${(e.loc || []).slice(1).join('.')}: ${e.msg}`).join('\n');
  return typeof d === 'string' && d ? d : fallback;
}

function headers(extra) {
  const hd = { 'X-Requested-With': 'XMLHttpRequest', ...extra };
  if (getKey()) hd['X-API-Key'] = getKey();
  return hd;
}

let keyPrompt = null;
function askForKey() {
  if (!keyPrompt) {
    keyPrompt = import('./dialogs/api-key.js')
      .then(m => m.openApiKey({}))
      .then(key => { if (key) setKey(key); return !!key; })
      .catch(() => false)
      .finally(() => { keyPrompt = null; });
  }
  return keyPrompt;
}

async function request(method, path, { query, body } = {}, retry = true) {
  let url = '/api' + path;
  if (query) {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v != null && v !== '') q.set(k, v);
    if (q.size) url += '?' + q;
  }
  const init = { method, headers: headers(body !== undefined ? { 'Content-Type': 'application/json' } : {}) };
  if (body !== undefined) init.body = JSON.stringify(body);

  let res;
  try {
    res = await fetch(url, init);
  } catch {
    throw new ApiError(0, 'Connection failed: the server did not respond.');
  }
  if (res.status === 401 && retry && await askForKey()) return request(method, path, { query, body }, false);
  if (res.status === 204) return null;

  const isJson = (res.headers.get('content-type') || '').includes('json');
  const data = isJson ? await res.json().catch(() => null) : null;
  if (!res.ok) throw new ApiError(res.status, detailText(data && data.detail, `${res.status} ${res.statusText}`));
  return data;
}

export const api = {
  get: (path, query) => request('GET', path, { query }),
  post: (path, body, query) => request('POST', path, { body: body === undefined ? {} : body, query }),
  put: (path, body) => request('PUT', path, { body }),
  del: (path, query) => request('DELETE', path, { query }),
};

export function upload(path, file, onProgress, signal) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api' + path);
    for (const [k, v] of Object.entries(headers())) xhr.setRequestHeader(k, v);
    if (signal) signal.addEventListener('abort', () => { xhr.abort(); reject(new ApiError(0, 'Upload cancelled')); });
    xhr.upload.onprogress = e => e.lengthComputable && onProgress && onProgress(e.loaded / e.total);
    xhr.onerror = () => reject(new ApiError(0, 'Connection failed during upload.'));
    xhr.onload = () => {
      let data = null;
      try { data = JSON.parse(xhr.responseText); } catch { /* not JSON */ }
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else reject(new ApiError(xhr.status, detailText(data && data.detail, `${xhr.status} ${xhr.statusText}`)));
    };
    const form = new FormData();
    form.append('file', file);
    xhr.send(form);
  });
}

export function wsUrl(path) {
  return (location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/api' + path;
}

export const wsProtocols = () => (getKey() ? ['binary', 'bearer.' + getKey()] : ['binary']);
