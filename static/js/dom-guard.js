// @ts-check

/**
 * DOM security, safe element factory, token storage, and input validation helpers.
 */

export const NOVNC_MODULE_URL = 'https://cdn.jsdelivr.net/npm/@novnc/novnc@1.5.0/core/rfb.js';

const TOKEN_STORAGE_KEY = 'lulzvm_api_token';
const MAX_ISO_BYTES = 8 * 1024 * 1024 * 1024;
const VALID_BIOS = new Set(['seabios', 'ovmf']);
const VALID_MACHINES = new Set(['q35', 'pc']);
const VALID_CPU_TYPES = new Set(['host', 'max', 'kvm64', 'qemu64']);
const SVG_NS = 'http://www.w3.org/2000/svg';
const SVG_TAGS = new Set(['svg', 'path', 'circle', 'rect', 'line', 'polyline', 'polygon', 'g']);
const BLOCKED_ATTR_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'srcdoc']);
const SAFE_URL_RE = /^(?:\/|#|https?:\/\/)/i;
const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
const IFACE_RE = /^[a-zA-Z][a-zA-Z0-9._-]{0,14}$/;
const PORT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,14}$/;

let memoryToken = '';

/**
 * Escape untrusted values into HTML-safe text representations.
 * @param {unknown} value
 * @returns {string}
 */
export function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&': return '&amp;';
      case '<': return '&lt;';
      case '>': return '&gt;';
      case '"': return '&quot;';
      case "'": return '&#39;';
      default: return ch;
    }
  });
}

/**
 * Safely remove all child nodes from a DOM container.
 * @param {Node | null | undefined} node
 * @returns {void}
 */
export function clearChildren(node) {
  if (!node) return;
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

/**
 * Append a child value safely to a parent DOM node.
 * @param {Node} parent
 * @param {unknown} child
 * @returns {void}
 */
function appendChildSafe(parent, child) {
  if (child === null || child === undefined || typeof child === 'boolean') return;
  if (Array.isArray(child)) {
    for (const item of child) {
      appendChildSafe(parent, item);
    }
    return;
  }
  if (child instanceof Node) {
    parent.appendChild(child);
    return;
  }
  parent.appendChild(document.createTextNode(String(child)));
}

/**
 * Apply an attribute or listener safely onto an element.
 * @param {Element} node
 * @param {string} key
 * @param {unknown} val
 * @returns {void}
 */
function applyAttribute(node, key, val) {
  if (val === null || val === undefined || val === false) return;
  if (BLOCKED_ATTR_KEYS.has(key)) return;

  const lowerKey = key.toLowerCase();
  if (lowerKey === 'style') return;

  if (lowerKey === 'on' && typeof val === 'object') {
    for (const [evtName, handler] of Object.entries(/** @type {Record<string, unknown>} */ (val))) {
      if (typeof handler === 'function') {
        node.addEventListener(evtName, /** @type {EventListener} */ (handler));
      }
    }
    return;
  }

  if (lowerKey.startsWith('on')) {
    if (typeof val === 'function') {
      node.addEventListener(lowerKey.slice(2), /** @type {EventListener} */ (val));
    }
    return;
  }

  if (key === 'className' || key === 'class') {
    const classStr = Array.isArray(val) ? val.filter(Boolean).join(' ') : String(val);
    if (classStr) node.setAttribute('class', classStr);
    return;
  }

  if (key === 'dataset' && typeof val === 'object') {
    if (node instanceof HTMLElement || node instanceof SVGElement) {
      for (const [dKey, dVal] of Object.entries(/** @type {Record<string, unknown>} */ (val))) {
        if (dVal !== null && dVal !== undefined) {
          node.dataset[dKey] = String(dVal);
        }
      }
    }
    return;
  }

  if (key === 'text' || key === 'textContent') {
    node.textContent = String(val);
    return;
  }

  if (key === 'htmlFor') {
    node.setAttribute('for', String(val));
    return;
  }

  if ((lowerKey === 'href' || lowerKey === 'src') && !SAFE_URL_RE.test(String(val).trim())) {
    return;
  }

  if (key === 'value') {
    if (node instanceof HTMLInputElement || node instanceof HTMLSelectElement || node instanceof HTMLTextAreaElement || node instanceof HTMLOptionElement) {
      node.value = String(val);
    } else if (node instanceof HTMLProgressElement) {
      const num = Number(val);
      if (Number.isFinite(num)) node.value = num;
    }
    node.setAttribute('value', String(val));
    return;
  }

  if (key === 'checked' && node instanceof HTMLInputElement) {
    node.checked = Boolean(val);
    if (val) node.setAttribute('checked', '');
    return;
  }

  if (key === 'selected' && node instanceof HTMLOptionElement) {
    node.selected = Boolean(val);
    if (val) node.setAttribute('selected', '');
    return;
  }

  if (val === true) {
    node.setAttribute(key, '');
    return;
  }

  node.setAttribute(key, String(val));
}

/**
 * Create a DOM element safely without HTML string interpolation.
 * @param {string} tag
 * @param {Record<string, unknown> | Node | string | number | unknown[] | null} [attrs]
 * @param {...unknown} children
 * @returns {HTMLElement | SVGElement}
 */
export function el(tag, attrs = null, ...children) {
  const safeTag = String(tag).toLowerCase();
  const node = SVG_TAGS.has(safeTag)
    ? document.createElementNS(SVG_NS, safeTag)
    : document.createElement(safeTag);

  const isAttrObject =
    attrs !== null &&
    typeof attrs === 'object' &&
    !Array.isArray(attrs) &&
    !(attrs instanceof Node);

  if (isAttrObject) {
    for (const [key, val] of Object.entries(/** @type {Record<string, unknown>} */ (attrs))) {
      applyAttribute(node, key, val);
    }
  } else if (attrs !== null && attrs !== undefined) {
    appendChildSafe(node, attrs);
  }

  for (const child of children) {
    appendChildSafe(node, child);
  }

  return /** @type {HTMLElement | SVGElement} */ (node);
}

/**
 * Access sessionStorage safely if available.
 * @returns {Storage | null}
 */
function getStorage() {
  try {
    if (typeof globalThis.sessionStorage !== 'undefined') {
      return globalThis.sessionStorage;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Retrieve the currently stored API token.
 * @returns {string}
 */
export function getApiToken() {
  const storage = getStorage();
  if (storage) {
    try {
      const stored = storage.getItem(TOKEN_STORAGE_KEY);
      if (typeof stored === 'string' && stored.length > 0) {
        memoryToken = stored;
        return stored;
      }
    } catch {
      // Fallback to in-memory token
    }
  }
  return memoryToken;
}

/**
 * Store an API token after basic header-safety checks.
 * @param {string} token
 * @returns {void}
 */
export function setApiToken(token) {
  if (typeof token !== 'string') {
    throw new TypeError('API token must be a string');
  }
  const normalized = token.trim();
  if (!normalized) {
    clearApiToken();
    return;
  }
  if (/[\r\n\0]/.test(normalized)) {
    throw new Error('API token contains invalid control characters');
  }
  memoryToken = normalized;
  const storage = getStorage();
  if (storage) {
    try {
      storage.setItem(TOKEN_STORAGE_KEY, normalized);
    } catch {
      // Keep in-memory token only
    }
  }
}

/**
 * Remove any stored API token.
 * @returns {void}
 */
export function clearApiToken() {
  memoryToken = '';
  const storage = getStorage();
  if (storage) {
    try {
      storage.removeItem(TOKEN_STORAGE_KEY);
    } catch {
      // Ignore storage access errors
    }
  }
}

/**
 * Check whether a non-empty API token is configured.
 * @returns {boolean}
 */
export function hasApiToken() {
  return getApiToken().length > 0;
}

/**
 * Parse and validate a bounded integer.
 * @param {unknown} raw
 * @param {string} label
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function requireIntRange(raw, label, min, max) {
  const num = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(num) || num < min || num > max) {
    throw new Error(`${label} must be an integer between ${min} and ${max}`);
  }
  return num;
}

/**
 * Validate a VM or container name.
 * @param {unknown} raw
 * @param {string} label
 * @returns {string}
 */
function requireSafeName(raw, label) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!NAME_RE.test(name)) {
    throw new Error(`${label} must be 1-64 alphanumeric characters (.-_ allowed after start)`);
  }
  return name;
}

/**
 * Validate an optional CD-ROM ISO path or filename.
 * @param {unknown} raw
 * @returns {string | null}
 */
function normalizeOptionalCdrom(raw) {
  if (raw === null || raw === undefined) return null;
  const value = String(raw).trim();
  if (!value) return null;
  if (value.includes('..') || value.includes('\\') || /[\x00-\x1f]/.test(value)) {
    throw new Error('ISO path contains invalid characters');
  }
  return value;
}

/**
 * Validate an IPv4 CIDR address (e.g., 192.168.1.10/24).
 * @param {string} cidr
 * @returns {boolean}
 */
function isValidIPv4Cidr(cidr) {
  const parts = cidr.split('/');
  if (parts.length !== 2) return false;
  const [ip, prefixStr] = parts;
  if (!/^\d{1,2}$/.test(prefixStr)) return false;
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) return false;
  const octets = ip.split('.');
  if (octets.length !== 4) return false;
  return octets.every((oct) => {
    if (!/^\d{1,3}$/.test(oct)) return false;
    const n = Number(oct);
    return n >= 0 && n <= 255;
  });
}

/**
 * Validate payload for VM creation.
 * @param {Record<string, unknown>} payload
 * @returns {Record<string, unknown>}
 */
export function validateVMCreatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('VM payload is required');
  }

  const hardware = /** @type {Record<string, unknown> | undefined} */ (
    payload.hardware && typeof payload.hardware === 'object' ? payload.hardware : undefined
  );

  const vmid = requireIntRange(payload.vmid, 'VM ID', 100, 999999999);
  const name = requireSafeName(payload.name, 'VM Name');
  const memory_mb = requireIntRange(
    payload.memory_mb ?? hardware?.memory_mb,
    'Memory (MB)',
    32,
    1048576
  );
  const cores = requireIntRange(payload.cores ?? hardware?.cores, 'CPU Cores', 1, 512);

  /** @type {Record<string, unknown>} */
  const clean = {
    vmid,
    name,
    memory_mb,
    cores,
  };

  if (payload.disk_gb !== undefined && payload.disk_gb !== null) {
    clean.disk_gb = requireIntRange(payload.disk_gb, 'Disk (GB)', 1, 32768);
  }

  const bios = String(payload.bios ?? hardware?.bios ?? 'seabios').trim().toLowerCase();
  if (!VALID_BIOS.has(bios)) {
    throw new Error('BIOS must be seabios or ovmf');
  }
  clean.bios = bios;

  const machine = String(payload.machine ?? hardware?.machine ?? 'q35').trim().toLowerCase();
  if (!VALID_MACHINES.has(machine)) {
    throw new Error('Machine type must be q35 or pc');
  }
  clean.machine = machine;

  const cpu_type = String(payload.cpu_type ?? hardware?.cpu_type ?? 'host').trim().toLowerCase();
  if (!VALID_CPU_TYPES.has(cpu_type)) {
    throw new Error('CPU type must be host, max, kvm64, or qemu64');
  }
  clean.cpu_type = cpu_type;

  if (payload.bridge !== undefined && payload.bridge !== null && String(payload.bridge).trim() !== '') {
    const bridge = String(payload.bridge).trim();
    if (!PORT_RE.test(bridge)) {
      throw new Error('Bridge interface name is invalid');
    }
    clean.bridge = bridge;
  }

  const boot = /** @type {Record<string, unknown> | undefined} */ (
    payload.boot && typeof payload.boot === 'object' ? payload.boot : undefined
  );
  clean.cdrom = normalizeOptionalCdrom(payload.cdrom ?? boot?.cdrom);

  const options = /** @type {Record<string, unknown> | undefined} */ (
    payload.options && typeof payload.options === 'object' ? payload.options : undefined
  );
  clean.onboot = Boolean(payload.onboot ?? options?.onboot ?? false);

  if (Array.isArray(payload.disks)) {
    clean.disks = payload.disks;
  }
  if (Array.isArray(payload.nics)) {
    clean.nics = payload.nics;
  }

  return clean;
}

/**
 * Validate payload for VM update.
 * @param {Record<string, unknown>} payload
 * @returns {Record<string, unknown>}
 */
export function validateVMUpdatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('VM update payload is required');
  }

  /** @type {Record<string, unknown>} */
  const clean = {};

  if (payload.name !== undefined) {
    clean.name = requireSafeName(payload.name, 'VM Name');
  }
  if (payload.memory_mb !== undefined) {
    clean.memory_mb = requireIntRange(payload.memory_mb, 'Memory (MB)', 32, 1048576);
  }
  if (payload.cores !== undefined) {
    clean.cores = requireIntRange(payload.cores, 'CPU Cores', 1, 512);
  }
  if (payload.cdrom !== undefined) {
    const cdrom = normalizeOptionalCdrom(payload.cdrom);
    clean.cdrom = cdrom === null ? '' : cdrom;
  }
  if (payload.onboot !== undefined) {
    clean.onboot = Boolean(payload.onboot);
  }
  if (payload.bios !== undefined) {
    const bios = String(payload.bios).trim().toLowerCase();
    if (!VALID_BIOS.has(bios)) {
      throw new Error('BIOS must be seabios or ovmf');
    }
    clean.bios = bios;
  }
  if (payload.machine !== undefined) {
    const machine = String(payload.machine).trim().toLowerCase();
    if (!VALID_MACHINES.has(machine)) {
      throw new Error('Machine type must be q35 or pc');
    }
    clean.machine = machine;
  }
  if (payload.cpu_type !== undefined) {
    const cpu_type = String(payload.cpu_type).trim().toLowerCase();
    if (!VALID_CPU_TYPES.has(cpu_type)) {
      throw new Error('CPU type must be host, max, kvm64, or qemu64');
    }
    clean.cpu_type = cpu_type;
  }
  if (payload.bridge !== undefined && payload.bridge !== null && String(payload.bridge).trim() !== '') {
    const bridge = String(payload.bridge).trim();
    if (!PORT_RE.test(bridge)) {
      throw new Error('Bridge interface name is invalid');
    }
    clean.bridge = bridge;
  }

  if (Object.keys(clean).length === 0) {
    throw new Error('At least one VM field must be provided for update');
  }

  return clean;
}

/**
 * Validate payload for LXC container creation.
 * @param {Record<string, unknown>} payload
 * @returns {Record<string, unknown>}
 */
export function validateContainerCreatePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Container payload is required');
  }

  const ctid = requireIntRange(payload.ctid, 'Container ID', 100, 999999999);
  const name = requireSafeName(payload.name, 'Container Name');

  const template = typeof payload.template === 'string' ? payload.template.trim() : '';
  if (!template || template.length > 128 || template.includes('..') || /[\\\s\x00-\x1f]/.test(template)) {
    throw new Error('Container template must be a valid non-empty template identifier');
  }

  const memory_mb = requireIntRange(payload.memory_mb, 'Memory (MB)', 32, 1048576);
  const cores = requireIntRange(payload.cores, 'CPU Cores', 1, 512);
  const rootfs_gb = requireIntRange(payload.rootfs_gb, 'RootFS (GB)', 1, 32768);

  const bridge = String(payload.bridge ?? 'lulzbr0').trim();
  if (!PORT_RE.test(bridge)) {
    throw new Error('Container bridge name is invalid');
  }

  const rawIp = payload.ip_cidr === null || payload.ip_cidr === undefined ? '' : String(payload.ip_cidr).trim();
  let ip_cidr = 'dhcp';
  if (rawIp && rawIp.toLowerCase() !== 'dhcp') {
    if (!isValidIPv4Cidr(rawIp)) {
      throw new Error('Container IP must be "dhcp" or a valid IPv4 CIDR (e.g. 192.168.1.50/24)');
    }
    ip_cidr = rawIp;
  }

  return {
    ctid,
    name,
    template,
    memory_mb,
    cores,
    rootfs_gb,
    bridge,
    ip_cidr,
    unprivileged: payload.unprivileged !== undefined ? Boolean(payload.unprivileged) : true,
    autostart: Boolean(payload.autostart),
  };
}

/**
 * Validate a single Linux bridge configuration object.
 * @param {Record<string, unknown>} bridge
 * @returns {{ name: string, address: string | null, autostart: boolean, interfaces: string[] }}
 */
function validateSingleBridge(bridge) {
  if (!bridge || typeof bridge !== 'object') {
    throw new Error('Bridge configuration object is required');
  }

  const name = typeof bridge.name === 'string' ? bridge.name.trim() : '';
  if (!IFACE_RE.test(name)) {
    throw new Error('Bridge name must start with a letter and be at most 15 valid characters');
  }

  let address = null;
  if (bridge.address !== null && bridge.address !== undefined) {
    const trimmed = String(bridge.address).trim();
    if (trimmed) {
      if (!isValidIPv4Cidr(trimmed)) {
        throw new Error('Bridge address must be a valid IPv4 CIDR (e.g. 192.168.1.100/24)');
      }
      address = trimmed;
    }
  }

  /** @type {string[]} */
  const interfaces = [];
  if (Array.isArray(bridge.interfaces)) {
    for (const iface of bridge.interfaces) {
      const cleanIface = String(iface ?? '').trim();
      if (!cleanIface) continue;
      if (!PORT_RE.test(cleanIface)) {
        throw new Error(`Invalid bridge port interface: ${cleanIface}`);
      }
      interfaces.push(cleanIface);
    }
  }

  return {
    name,
    address,
    autostart: bridge.autostart !== undefined ? Boolean(bridge.autostart) : true,
    interfaces,
  };
}

/**
 * Validate a bridge object or `{ bridges: [...] }` payload.
 * @param {Record<string, unknown>} payload
 * @returns {Record<string, unknown>}
 */
export function validateBridgePayload(payload) {
  if (!payload || typeof payload !== 'object') {
    throw new Error('Bridge payload is required');
  }

  if (Array.isArray(payload.bridges)) {
    return {
      bridges: payload.bridges.map((b) => validateSingleBridge(/** @type {Record<string, unknown>} */ (b))),
    };
  }

  return validateSingleBridge(payload);
}

/**
 * Validate an ISO File before upload.
 * @param {File | { name?: string, size?: number } | null | undefined} file
 * @returns {File | { name?: string, size?: number }}
 */
export function validateISOFile(file) {
  if (!file || typeof file !== 'object') {
    throw new Error('Please select an ISO file to upload');
  }

  const fileName = typeof file.name === 'string' ? file.name.trim() : '';
  if (!fileName || fileName.length > 255) {
    throw new Error('Invalid ISO filename');
  }
  if (fileName.includes('..') || fileName.includes('/') || fileName.includes('\\') || /[\x00-\x1f]/.test(fileName)) {
    throw new Error('ISO filename contains disallowed path characters');
  }
  if (!/\.iso$/i.test(fileName)) {
    throw new Error('Only .iso image files are permitted');
  }

  const size = Number(file.size);
  if (!Number.isFinite(size) || size <= 0) {
    throw new Error('ISO file cannot be empty');
  }
  if (size > MAX_ISO_BYTES) {
    throw new Error('ISO file exceeds the maximum allowed size of 8 GiB');
  }

  return file;
}
