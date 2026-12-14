export function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  if (attrs && (typeof attrs !== 'object' || attrs instanceof Node || Array.isArray(attrs))) {
    kids.unshift(attrs);
    attrs = null;
  }
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = Array.isArray(v) ? v.flat(Infinity).filter(Boolean).join(' ') : v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'text') el.textContent = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' || k === 'checked' || k === 'selected' || k === 'disabled' || k === 'readOnly') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  append(el, kids);
  return el;
}

export function append(el, kids) {
  for (const k of kids) {
    if (k == null || k === false) continue;
    if (Array.isArray(k)) append(el, k);
    else el.append(k instanceof Node ? k : String(k));
  }
  return el;
}

/* .x-btn sets its own display, which beats .is-hidden, so buttons need the CSSOM too */
export function setShown(el, shown) {
  el.classList.toggle('is-hidden', !shown);
  el.style.display = shown ? '' : 'none';
}

export const icon = name => h('span', { class: 'x-icon x-icon--' + name });

const UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
export function fmtBytes(n) {
  if (n == null || Number.isNaN(n)) return '-';
  let i = 0;
  while (n >= 1024 && i < UNITS.length - 1) { n /= 1024; i++; }
  return (i === 0 ? String(n) : n.toFixed(2)) + ' ' + UNITS[i];
}

export function fmtUptime(s) {
  if (!s) return '-';
  const d = Math.floor(s / 86400);
  const rest = s % 86400;
  const p = n => String(Math.floor(n)).padStart(2, '0');
  const t = `${p(rest / 3600)}:${p((rest % 3600) / 60)}:${p(rest % 60)}`;
  return d ? `${d} day${d === 1 ? '' : 's'} ${t}` : t;
}

export function fmtDate(epoch) {
  if (!epoch) return '';
  const d = new Date(epoch * 1000);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export function pct(used, total) {
  return total > 0 ? Math.min(100, (used / total) * 100) : 0;
}

export const fmtPct = f => (f * 100).toFixed(1) + '%';

export function gaugeClass(p) {
  return p >= 90 ? 'x-gauge--crit' : p >= 70 ? 'x-gauge--warn' : 'x-gauge--ok';
}

/*
 * Runs fn repeatedly. `interval` is ms or a function returning ms. Failures
 * double the delay (up to 60 s); nothing runs while the tab is hidden and a
 * run is triggered as soon as it becomes visible again.
 */
export function createPoller(fn, interval, { onError, onRecover } = {}) {
  let timer = null;
  let active = false;
  let busy = false;
  let fails = 0;

  function schedule() {
    clearTimeout(timer);
    if (!active || document.hidden) return;
    const base = typeof interval === 'function' ? interval() : interval;
    timer = setTimeout(run, Math.min(base * 2 ** Math.min(fails, 4), 60000));
  }

  async function run() {
    if (!active || busy) return;
    clearTimeout(timer);
    busy = true;
    try {
      await fn();
      if (fails && onRecover) onRecover();
      fails = 0;
    } catch (err) {
      fails++;
      if (onError) onError(err, fails);
    } finally {
      busy = false;
      schedule();
    }
  }

  const onVisibility = () => (document.hidden ? clearTimeout(timer) : run());
  document.addEventListener('visibilitychange', onVisibility);

  return {
    start() { active = true; if (!document.hidden) run(); },
    stop() { active = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onVisibility); },
    now: run,
  };
}
