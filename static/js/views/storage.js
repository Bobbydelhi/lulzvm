import { api } from '../api.js';
import { h, fmtBytes, fmtDate, pct, createPoller } from '../util.js';
import { createGrid } from '../ui/grid.js';
import { errorBox, confirmBox, select } from '../ui/window.js';
import { on } from '../store.js';
import { section, facts, button, toolbar, toolbarSep } from './common.js';
import { metric, metrics } from './dashboard.js';

function summaryTab(el, { get }) {
  const info = facts();
  const usage = metric('Used space');
  el.replaceChildren(h('div', { class: 'x-dash' }, metrics(usage), section('Details', info.el)));
  const paint = () => {
    const s = get();
    if (!s) return;
    info.update([
      ['Storage', s.storage],
      ['Node', s.node],
      ['Content', s.content],
      ['Enabled', 'Yes'],
      ['Active', s.status === 'available' ? 'Yes' : 'No'],
    ]);
    const p = pct(s.disk, s.maxdisk);
    usage.set({ percent: p, value: fmtBytes(s.disk), sub: `of ${fmtBytes(s.maxdisk)} (${p.toFixed(0)}%)` });
  };
  paint();
  return { destroy: on('resources', paint) };
}

function contentTab(el, { get }) {
  const pool = get().storage;
  const kind = select([{ value: 'iso', label: 'ISO Images' }, { value: 'images', label: 'Disk Images' }], { 'aria-label': 'Content type' });
  const grid = createGrid({
    label: 'Storage content', empty: 'No volumes', rowId: v => v.volid, onSelect: () => sync(),
    columns: [
      { key: 'name', title: 'Name', sort: v => v.name },
      { key: 'format', title: 'Format', sort: v => v.format },
      { key: 'size', title: 'Size', num: true, sort: v => v.size, render: v => fmtBytes(v.size) },
      { key: 'ctime', title: 'Created', sort: v => v.ctime || 0, render: v => fmtDate(v.ctime) },
      { key: 'used', title: 'Used by', render: v => (v.used_by || []).join(', ') },
    ],
  });
  const bUpload = button('Upload', { icon: 'upload', onClick: async () => {
    try {
      const { openUploadIso } = await import('../dialogs/upload-iso.js');
      if (await openUploadIso({ pool })) poller.now();
    } catch (err) { await errorBox(err); }
  } });
  const bRemove = button('Remove', { icon: 'remove', onClick: async () => {
    const v = grid.getSelected();
    if (!v || !await confirmBox(`Are you sure you want to remove '${v.name}'?`, { danger: true })) return;
    try { await api.del(`/storage/${encodeURIComponent(pool)}/${encodeURIComponent(v.name)}`); poller.now(); } catch (err) { await errorBox(err); }
  } });
  const bReload = button('Reload', { icon: 'refresh', onClick: () => poller.now() });

  function sync() {
    const none = !grid.getSelected();
    bRemove.disabled = none;
    bRemove.classList.toggle('is-disabled', none);
    bUpload.classList.toggle('is-hidden', kind.value !== 'iso');
  }

  el.replaceChildren(
    toolbar(kind, toolbarSep(), bUpload, bRemove, h('span', { class: 'x-toolbar-fill' }), bReload),
    h('div', { class: 'x-grid-wrap' }, grid.el));
  const poller = createPoller(async () => { grid.setRows(await api.get(`/storage/${encodeURIComponent(pool)}/content`, { content: kind.value })); sync(); }, 15000, {
    onError: (err, fails) => { if (fails === 1) errorBox(err); },
  });
  kind.addEventListener('change', () => { grid.setRows([]); sync(); poller.now(); });
  sync();
  poller.start();
  return { destroy: () => poller.stop() };
}

export default {
  tabs: [{ id: 'summary', label: 'Summary' }, { id: 'content', label: 'Content' }],
  title: res => ({ name: res.storage, meta: `Storage on ${res.node}`, status: res.status === 'available' ? 'running' : 'error', label: res.status }),
  actions: () => [],
  render: (tab, el, ctx) => (tab === 'content' ? contentTab(el, ctx) : summaryTab(el, ctx)),
};
