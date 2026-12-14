/*
 * Modal windows, message boxes, popup menus and form-field helpers.
 *
 * openWindow({ title, body, cls, buttons, footer, closable, onClose, initialFocus })
 *   Opens .x-window inside #modal-root. cls is added to the window (e.g.
 *   'x-window--sm'). buttons: [{ text, value, primary, danger, id, onClick }];
 *   clicking one closes the window with `value` unless onClick(win) returns
 *   false. `footer` replaces the button row with a custom node. Esc closes with
 *   undefined when closable (default true). Returns { el, body, footer, close(value), done }
 *   where `done` resolves with the close value. Focus is trapped while the
 *   window is on top and restored to the opener on close.
 * msgbox({ type, title, text, buttons, defaultButton }) -> Promise<label>
 *   type: error | info | question | warning. buttons: array of labels.
 * errorBox(err, title)           -> Promise (shows ApiError.detail or message)
 * confirmBox(text, { title, danger, yes, no }) -> Promise<boolean>
 * showMenu(items, { x, y, anchor, onClose }) -> { close }
 *   items: [{ label, icon, disabled, onClick }] or { sep: true }.
 * field(label, control, { required, hint, id }) -> .x-field element; el.control is the input.
 * input(attrs) / select(options, attrs) / checkbox(label, attrs) -> checkbox.control is the <input>.
 * setFieldError(fieldEl, message) / clearFieldErrors(root)
 */
import { h, icon } from '../util.js';

const stack = [];
let seq = 0;

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

const visible = el => el.offsetParent !== null || el === document.activeElement;

document.addEventListener('keydown', e => {
  const top = stack[stack.length - 1];
  if (!top) return;
  if (e.key === 'Escape' && top.closable && !e.defaultPrevented) {
    e.preventDefault();
    top.close(undefined);
  } else if (e.key === 'Tab') {
    const items = [...top.el.querySelectorAll(FOCUSABLE)].filter(visible);
    if (!items.length) { e.preventDefault(); top.el.focus(); return; }
    const first = items[0];
    const last = items[items.length - 1];
    if (!top.el.contains(document.activeElement)) { e.preventDefault(); first.focus(); }
    else if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  }
});

export function openWindow({ title, body, cls = '', buttons = [], footer, closable = true, onClose, initialFocus, role = 'dialog' }) {
  const opener = document.activeElement;
  const titleId = 'win-title-' + (++seq);
  let finish;
  const done = new Promise(r => { finish = r; });

  const header = h('div', { class: 'x-window-header' },
    h('span', { id: titleId, class: 'x-window-title' }, title),
    closable && h('button', { class: 'x-window-close', type: 'button', 'aria-label': 'Close', onclick: () => handle.close(undefined) }));

  const bodyEl = h('div', { class: 'x-window-body' }, body);
  const footerEl = footer || h('div', { class: 'x-window-footer' },
    h('span', { class: 'x-toolbar-fill' }),
    buttons.map(b => h('button', {
      class: ['x-btn', b.primary && 'x-btn--primary', b.danger && 'x-btn--danger'],
      type: 'button',
      id: b.id,
      onclick: async () => { if (b.onClick && await b.onClick(handle) === false) return; handle.close(b.value); },
    }, b.text)));

  const el = h('div', { class: 'x-window ' + cls, role, 'aria-modal': 'true', 'aria-labelledby': titleId, tabindex: '-1' }, header, bodyEl, footerEl);
  const mask = h('div', { class: 'x-mask' }, el);

  const handle = {
    el, mask, body: bodyEl, footer: footerEl, done, closable,
    close(value) {
      const i = stack.indexOf(handle);
      if (i < 0) return;
      stack.splice(i, 1);
      mask.remove();
      if (onClose) onClose(value);
      finish(value);
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
    },
  };

  stack.push(handle);
  document.getElementById('modal-root').append(mask);
  const target = initialFocus
    || bodyEl.querySelector('input:not([readonly]):not([type=hidden]):not([type=checkbox]), select, textarea')
    || footerEl.querySelector('.x-btn--primary')
    || el;
  target.focus();
  return handle;
}

export function msgbox({ type = 'info', title, text, buttons = ['OK'], defaultButton }) {
  const titles = { error: 'Error', info: 'Information', question: 'Confirm', warning: 'Warning' };
  const lines = String(text).split('\n');
  const body = h('div', { class: 'x-msgbox-body' },
    h('span', { class: 'x-msgbox-icon x-icon--' + type }),
    h('div', { class: 'x-msgbox-text' }, lines.flatMap((l, i) => (i ? [h('br'), l] : [l]))));
  const win = openWindow({
    title: title || titles[type], body, role: 'alertdialog',
    cls: 'x-window--sm x-msgbox',
    buttons: buttons.map(label => ({ text: label, value: label, primary: label === (defaultButton || buttons[0]) })),
    closable: buttons.length === 1 || buttons.includes('Cancel') || buttons.includes('No'),
  });
  return win.done.then(v => v ?? (buttons.includes('No') ? 'No' : buttons.includes('Cancel') ? 'Cancel' : buttons[0]));
}

export function errorBox(err, title) {
  const text = err && (err.detail || err.message) ? (err.detail || err.message) : String(err);
  return msgbox({ type: 'error', title, text });
}

export async function confirmBox(text, { title = 'Confirm', danger = false, yes = 'Yes', no = 'No' } = {}) {
  const body = h('div', { class: 'x-msgbox-body' },
    h('span', { class: 'x-msgbox-icon x-icon--question' }),
    h('div', { class: 'x-msgbox-text' }, text));
  const win = openWindow({
    title, body, role: 'alertdialog', cls: 'x-window--sm x-msgbox',
    buttons: [{ text: yes, value: true, primary: !danger, danger }, { text: no, value: false, primary: danger }],
  });
  return (await win.done) === true;
}

let openMenu = null;

export function showMenu(items, { x = 0, y = 0, anchor, onClose } = {}) {
  if (openMenu) openMenu.close();
  const list = h('ul', { class: 'x-menu is-open', role: 'menu' });
  const rows = [];

  function close() {
    if (openMenu !== api) return;
    openMenu = null;
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', keys, true);
    window.removeEventListener('blur', close);
    list.remove();
    if (onClose) onClose();
  }
  const api = { close };

  for (const it of items) {
    if (it.sep) { list.append(h('li', { class: 'x-menu-sep', role: 'separator' })); continue; }
    const li = h('li', {
      class: ['x-menu-item', it.disabled && 'is-disabled'], role: 'menuitem', tabindex: '-1',
      'aria-disabled': it.disabled ? 'true' : null,
      onclick: () => { if (it.disabled) return; close(); it.onClick(); },
    }, it.icon && icon(it.icon), it.label);
    rows.push(li);
    list.append(li);
  }

  function outside(e) { if (!list.contains(e.target)) close(); }
  function keys(e) {
    const enabled = rows.filter(r => !r.classList.contains('is-disabled'));
    const i = enabled.indexOf(document.activeElement);
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); enabled[(i + 1) % enabled.length]?.focus(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); enabled[(i - 1 + enabled.length) % enabled.length]?.focus(); }
    else if ((e.key === 'Enter' || e.key === ' ') && i >= 0) { e.preventDefault(); enabled[i].click(); }
    else if (e.key === 'Tab') close();
  }

  document.body.append(list);
  const r = anchor ? anchor.getBoundingClientRect() : null;
  const px = r ? r.left : x;
  const py = r ? r.bottom : y;
  list.style.position = 'fixed';
  list.style.left = Math.max(0, Math.min(px, window.innerWidth - list.offsetWidth - 2)) + 'px';
  list.style.top = Math.max(0, Math.min(py, window.innerHeight - list.offsetHeight - 2)) + 'px';
  openMenu = api;
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', keys, true);
  window.addEventListener('blur', close);
  (rows.find(r2 => !r2.classList.contains('is-disabled')) || list).focus();
  return api;
}

let fieldSeq = 0;

export function field(label, control, { required = false, hint, id } = {}) {
  const fid = id || control.id || 'f-' + (++fieldSeq);
  control.id = fid;
  const el = h('div', { class: ['x-field', required && 'x-field--required'] },
    h('label', { class: 'x-label', for: fid }, label),
    control,
    hint && h('span', { class: 'x-hint' }, hint));
  el.control = control;
  return el;
}

export const input = (attrs = {}) => h('input', { class: 'x-input', type: 'text', ...attrs });

export function select(options, attrs = {}) {
  const sel = h('select', { class: 'x-input', ...attrs });
  for (const o of options) {
    const opt = typeof o === 'string' ? { value: o, label: o } : o;
    sel.append(h('option', { value: opt.value, selected: opt.value === attrs.value }, opt.label));
  }
  if (attrs.value != null) sel.value = attrs.value;
  return sel;
}

export function checkbox(label, attrs = {}) {
  const control = h('input', { type: 'checkbox', ...attrs });
  const el = h('label', { class: 'x-checkbox' }, control, h('span', label));
  Object.defineProperty(el, 'control', { value: control }); // label.control is a read-only DOM getter
  return el;
}

export function setFieldError(fieldEl, message) {
  fieldEl.classList.add('is-invalid');
  let err = fieldEl.querySelector('.x-field-error');
  if (!err) { err = h('span', { class: 'x-field-error', role: 'alert' }); fieldEl.append(err); }
  err.textContent = message;
  if (fieldEl.control) fieldEl.control.setAttribute('aria-invalid', 'true');
}

export function clearFieldErrors(root) {
  for (const f of root.querySelectorAll('.x-field.is-invalid')) {
    f.classList.remove('is-invalid');
    f.querySelector('.x-field-error')?.remove();
    f.control?.removeAttribute('aria-invalid');
  }
}
