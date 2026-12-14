import { h } from '../util.js';
import { api } from '../api.js';
import { field, input, select, setFieldError, clearFieldErrors } from '../ui/window.js';

export const DNS_NAME = /^[A-Za-z0-9][A-Za-z0-9.-]{0,62}$/;
export const MAC = /^([0-9A-Fa-f]{2}:){5}[0-9A-Fa-f]{2}$/;

export const numInput = (attrs = {}) => input({ type: 'number', step: '1', ...attrs });

export function textField(label, attrs, opts) {
  return field(label, input(attrs), opts);
}

export function numField(label, attrs, opts) {
  return field(label, numInput(attrs), opts);
}

export function selectField(label, options, attrs, opts) {
  return field(label, select(options, attrs), opts);
}

export function form(...fields) {
  return h('form', { class: 'x-form', novalidate: true, onsubmit: e => e.preventDefault() }, fields);
}

/** Integer in [min, max] from a numField, or null after flagging the field. */
export function readInt(fieldEl, { min, max }) {
  const raw = fieldEl.control.value.trim();
  const n = Number(raw);
  if (raw === '' || !Number.isInteger(n) || n < min || n > max) {
    setFieldError(fieldEl, raw === '' ? 'This field is required' : `Enter a whole number between ${min} and ${max}`);
    return null;
  }
  return n;
}

export function readName(fieldEl, what) {
  const v = fieldEl.control.value.trim();
  if (!DNS_NAME.test(v)) {
    setFieldError(fieldEl, `${what} may contain only letters, digits, dots and hyphens and must start with a letter or digit`);
    return null;
  }
  return v;
}

/** Runs the checks of one wizard page; true if none failed. */
export function validatePage(page, ...checks) {
  clearFieldErrors(page);
  const results = checks.map(c => c());
  const bad = page.querySelector('.x-field.is-invalid .x-input');
  if (bad) bad.focus();
  return results.every(r => r !== null && r !== false);
}

/** Enter in a form field clicks the dialog's default button (forms without a submit button do not submit on Enter). */
export function enterSubmits(formEl, getButton) {
  formEl.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.defaultPrevented) return;
    const t = e.target;
    if (t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.tagName === 'SELECT' || t.type === 'file') return;
    e.preventDefault();
    getButton().click();
  });
}

/** Enter in a text input moves a wizard on (Next, or Finish on the last page). */
export function enterAdvances(page) {
  page.addEventListener('keydown', e => {
    if (e.key !== 'Enter' || e.defaultPrevented) return;
    const t = e.target;
    if (t.tagName === 'TEXTAREA' || t.tagName === 'BUTTON' || t.tagName === 'SELECT') return;
    const win = page.closest('.x-window');
    const btn = [...win.querySelectorAll('#btn-wiz-next, #btn-wiz-finish')].find(b => !b.classList.contains('is-hidden'));
    if (btn && !btn.disabled) { e.preventDefault(); btn.click(); }
  });
}

export async function loadCluster() {
  const res = await api.get('/cluster/resources');
  return {
    node: (res.find(r => r.type === 'node') || {}).node || 'localhost',
    guests: res.filter(r => r.type === 'qemu' || r.type === 'lxc'),
    pools: res.filter(r => r.type === 'storage'),
  };
}

export const poolsWith = (pools, content) =>
  pools.filter(p => (p.content || '').split(',').includes(content) && p.status !== 'unavailable');

export async function loadBridges() {
  const nets = await api.get('/network');
  return nets.filter(n => n.type === 'bridge').map(n => n.iface);
}

export const isoContent = pool => api.get(`/storage/${encodeURIComponent(pool)}/content`, { content: 'iso' });

export function setOptions(sel, options, placeholder) {
  sel.replaceChildren(...(options.length
    ? options.map(o => h('option', { value: o.value ?? o }, o.label ?? o))
    : [h('option', { value: '' }, placeholder)]));
  sel.disabled = !options.length;
}

export function summary(rows) {
  return h('table', { class: 'x-propgrid' }, rows.map(([k, v]) =>
    h('tr', { class: 'x-prop' }, h('th', { class: 'x-prop-key' }, k), h('td', { class: 'x-prop-val' }, v))));
}

export const OS_TYPES = [
  { value: 'linux', label: 'Linux' },
  { value: 'windows', label: 'Microsoft Windows' },
  { value: 'other', label: 'Other' },
];
export const OS_VERSIONS = {
  linux: [{ value: 'l26', label: '6.x - 2.6 Kernel' }],
  windows: [{ value: 'win11', label: '11/2022/2025' }, { value: 'win10', label: '10/2016/2019' }],
  other: [{ value: 'other', label: 'Other' }],
};
export const osFamily = ostype => (ostype === 'l26' ? 'linux' : ostype === 'other' ? 'other' : 'windows');

export const BUSES = [
  { value: 'virtio', label: 'VirtIO Block' },
  { value: 'scsi', label: 'SCSI' },
  { value: 'sata', label: 'SATA' },
  { value: 'ide', label: 'IDE' },
];
export const NIC_MODELS = [
  { value: 'virtio', label: 'VirtIO (paravirtualized)' },
  { value: 'e1000', label: 'Intel E1000' },
  { value: 'rtl8139', label: 'Realtek RTL8139' },
];
export const CACHE_MODES = [
  { value: 'none', label: 'Default (No cache)' },
  { value: 'writeback', label: 'Write back' },
  { value: 'writethrough', label: 'Write through' },
  { value: 'directsync', label: 'Direct sync' },
  { value: 'unsafe', label: 'Write back (unsafe)' },
];
export const FORMATS = [{ value: 'qcow2', label: 'QEMU image format (qcow2)' }, { value: 'raw', label: 'Raw disk image (raw)' }];
export const CPU_TYPES = [
  { value: 'host', label: 'host' },
  { value: 'max', label: 'max' },
  { value: 'kvm64', label: 'kvm64' },
  { value: 'qemu64', label: 'qemu64' },
];
