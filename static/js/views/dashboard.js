import { h, icon, level, pct } from '../util.js';
import { guestAction } from '../tasks.js';
import { emptyState } from './common.js';

const SVG = 'http://www.w3.org/2000/svg';
const RING_R = 22;
const RING_LEN = 2 * Math.PI * RING_R;

function svg(tag, attrs) {
  const el = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/* Large figure with an optional ring showing the percentage; set({ percent, value, sub }). */
export function metric(label, { ring = true } = {}) {
  const arc = svg('circle', { class: 'x-ring-value', cx: 28, cy: 28, r: RING_R, transform: 'rotate(-90 28 28)', 'stroke-dasharray': RING_LEN, 'stroke-dashoffset': RING_LEN });
  const dial = ring && svg('svg', { class: 'x-ring', viewBox: '0 0 56 56', 'aria-hidden': 'true' });
  if (dial) dial.append(svg('circle', { class: 'x-ring-track', cx: 28, cy: 28, r: RING_R }), arc);
  const value = h('strong', { class: 'x-metric-value' });
  const sub = h('span', { class: 'x-metric-sub' });
  const el = h('div', { class: 'x-metric', role: ring ? 'meter' : 'group', 'aria-label': label, dataset: { level: 'none' } },
    dial,
    h('div', { class: 'x-metric-text' }, h('span', { class: 'x-metric-label' }, label), value, sub));
  if (ring) { el.setAttribute('aria-valuemin', '0'); el.setAttribute('aria-valuemax', '100'); }
  return {
    el,
    set({ percent = null, value: v, sub: s = '' }) {
      if (value.textContent !== v) value.textContent = v;
      if (sub.textContent !== s) sub.textContent = s;
      if (!ring) return;
      const p = percent ?? 0;
      arc.setAttribute('stroke-dashoffset', (RING_LEN * (1 - Math.min(p, 100) / 100)).toFixed(1));
      el.dataset.level = percent == null ? 'none' : level(p);
      el.setAttribute('aria-valuenow', p.toFixed(0));
      el.setAttribute('aria-valuetext', `${v} ${s}`.trim());
    },
  };
}

export const metrics = (...tiles) => h('div', { class: 'x-metrics' }, tiles.map(t => t.el));

/* Labelled thin bar; set(percent | null, text). */
export function usage(label) {
  const fill = h('span', { class: 'x-bar-fill' });
  const text = h('span', { class: 'x-usage-value' });
  const track = h('span', { class: 'x-bar', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100' }, fill);
  const el = h('div', { class: 'x-usage', dataset: { level: 'none' } }, h('span', { class: 'x-usage-label' }, label), track, text);
  return {
    el,
    set(percent, t) {
      fill.style.width = (percent ?? 0).toFixed(1) + '%';
      el.dataset.level = percent == null ? 'none' : level(percent);
      if (percent == null) track.removeAttribute('aria-valuenow'); else track.setAttribute('aria-valuenow', percent.toFixed(0));
      if (text.textContent !== t) text.textContent = t;
    },
  };
}

function usageRow(r) {
  const chip = h('span');
  const name = h('a', { class: 'x-usage-name', href: r.href }, r.name);
  const meta = h('span', { class: 'x-usage-meta' });
  const bars = r.bars.map(b => usage(b.label));
  const el = h('li', { class: 'x-usage-row' }, chip, name, meta, h('div', { class: 'x-usage-bars' }, bars.map(u => u.el)));
  return {
    el,
    update(next) {
      chip.className = 'x-status x-status--' + next.status;
      chip.textContent = next.label;
      meta.textContent = next.meta;
      next.bars.forEach((b, i) => bars[i].set(b.percent, b.text));
    },
  };
}

/* Rows of { href, name, status, label, meta, bars: [{ label, percent, text }] } for nodes and storage, updated in place. */
export function usageList(label) {
  const el = h('ul', { class: 'x-usage-list', 'aria-label': label });
  const rows = new Map();
  return {
    el,
    set(next) {
      const keys = next.map(r => r.href);
      for (const k of [...rows.keys()]) if (!keys.includes(k)) rows.delete(k);
      for (const r of next) {
        if (!rows.has(r.href)) rows.set(r.href, usageRow(r));
        rows.get(r.href).update(r);
      }
      const wanted = keys.map(k => rows.get(k).el);
      if (wanted.some((n, i) => el.children[i] !== n) || el.children.length !== wanted.length) el.replaceChildren(...wanted);
    },
  };
}

const VIEW_KEY = 'lulzvm.guest-view';
const readView = () => { try { return localStorage.getItem(VIEW_KEY) === 'cards' ? 'cards' : 'list'; } catch { return 'list'; } };
const saveView = v => { try { localStorage.setItem(VIEW_KEY, v); } catch { /* storage unavailable */ } };

const guestHref = res => `#${res.type}/${res.vmid}/summary`;
const kindLabel = res => (res.type === 'qemu' ? 'VM' : 'CT');
const create = kind => document.dispatchEvent(new CustomEvent('create-guest', { detail: kind }));

function guestItem(res) {
  let current = res;
  let shown = null;
  const name = h('strong', { class: 'x-guest-name' });
  const meta = h('span', { class: 'x-guest-meta' });
  const link = h('a', { class: 'x-guest-link' }, name, meta);
  const chip = h('span', { class: 'x-status' });
  const cpu = usage('CPU');
  const mem = usage('Memory');
  const actions = h('div', { class: 'x-guest-actions' });
  const el = h('li', { class: 'x-guest', dataset: { guest: res.type + '/' + res.vmid } }, chip, link, h('div', { class: 'x-guest-usage' }, cpu.el, mem.el), actions);

  const act = (label, ic, fn, primary) => h('button', {
    class: ['x-btn', 'x-btn--sm', primary && 'x-btn--primary'], type: 'button', 'aria-label': `${label} ${current.name}`,
    onclick: fn,
  }, icon(ic), label);

  function update(next) {
    current = next;
    const running = next.status === 'running';
    link.href = guestHref(next);
    if (name.textContent !== next.name) name.textContent = next.name;
    meta.textContent = `${kindLabel(next)} ${next.vmid}`;
    chip.className = 'x-status x-status--' + next.status;
    chip.textContent = next.status;
    el.classList.toggle('is-running', running);
    cpu.set(running ? next.cpu * 100 : null, running ? (next.cpu * 100).toFixed(1) + '%' : '-');
    mem.set(running ? pct(next.mem, next.maxmem) : null, running ? `${pct(next.mem, next.maxmem).toFixed(0)}%` : '-');
    if (shown !== next.status) {
      shown = next.status;
      actions.replaceChildren(...(running
        ? [act('Shutdown', 'shutdown', () => guestAction(current, 'shutdown')),
          next.type === 'qemu' && act('Console', 'console', () => { location.hash = `#qemu/${current.vmid}/console`; }, true)]
        : [act('Start', 'start', () => guestAction(current, 'start'), true)]).filter(Boolean));
    }
  }
  update(res);
  return { el, update };
}

/* Guest overview as rows or cards; the layout choice is remembered. update(list) is cheap to call on every poll. */
export function guestList({ title = 'Guests' } = {}) {
  const items = new Map();
  const list = h('ul', { class: 'x-guests', role: 'list' });
  const body = h('div');
  let view = readView();

  const toggles = ['list', 'cards'].map(v => h('button', {
    class: 'x-seg-btn', type: 'button', 'aria-pressed': String(v === view),
    onclick: () => {
      view = v;
      saveView(v);
      apply();
    },
  }, v === 'list' ? 'List' : 'Cards'));
  const count = h('span', { class: 'x-section-count' });
  const head = h('div', { class: 'x-section-head' },
    h('h2', { class: 'x-section-title' }, title, count),
    h('div', { class: 'x-seg', role: 'group', 'aria-label': 'Layout' }, toggles));
  const el = h('section', { class: 'x-section x-guest-section' }, head, body);

  function apply() {
    list.dataset.view = view;
    toggles.forEach((b, i) => b.setAttribute('aria-pressed', String(['list', 'cards'][i] === view)));
  }

  const emptyBlock = emptyState({
    title: 'No virtual machines yet',
    text: 'Create a virtual machine from an ISO image, or a container from a template.',
    actions: [
      h('button', { class: 'x-btn x-btn--primary', type: 'button', onclick: () => create('vm') }, 'Create VM'),
      h('button', { class: 'x-btn', type: 'button', onclick: () => create('ct') }, 'Create CT'),
    ],
  });

  apply();
  return {
    el,
    update(guests) {
      count.textContent = guests.length ? `${guests.filter(g => g.status === 'running').length} of ${guests.length} running` : '';
      head.classList.toggle('is-hidden', !guests.length);
      if (!guests.length) {
        items.clear();
        list.replaceChildren();
        body.replaceChildren(emptyBlock);
        return;
      }
      const sorted = [...guests].sort((a, b) => a.vmid - b.vmid);
      const keys = new Set();
      for (const g of sorted) {
        const key = g.type + '/' + g.vmid;
        keys.add(key);
        if (items.has(key)) items.get(key).update(g); else items.set(key, guestItem(g));
      }
      for (const k of items.keys()) if (!keys.has(k)) items.delete(k);
      const wanted = sorted.map(g => items.get(g.type + '/' + g.vmid).el);
      if (list.parentNode !== body) body.replaceChildren(list);
      if (wanted.some((n, i) => list.children[i] !== n) || list.children.length !== wanted.length) list.replaceChildren(...wanted);
    },
  };
}
