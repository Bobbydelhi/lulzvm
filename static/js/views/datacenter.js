import { h, fmtBytes, pct } from '../util.js';
import { store, on } from '../store.js';
import { createGrid } from '../ui/grid.js';
import { datacenterSummary } from './summary.js';
import { statusCell } from './common.js';

function storageTab(el) {
  const grid = createGrid({
    label: 'Storage', empty: 'No storage configured', rowId: s => s.id,
    columns: [
      { key: 'id', title: 'ID', sort: s => s.storage, render: s => s.storage },
      { key: 'node', title: 'Node', sort: s => s.node },
      { key: 'content', title: 'Content', sort: s => s.content },
      { key: 'status', title: 'Status', sort: s => s.status, render: s => statusCell(s.status === 'available' ? 'ok' : 'error') },
      { key: 'used', title: 'Used', num: true, sort: s => s.disk, render: s => fmtBytes(s.disk) },
      { key: 'total', title: 'Total', num: true, sort: s => s.maxdisk, render: s => fmtBytes(s.maxdisk) },
      { key: 'pct', title: 'Usage %', num: true, sort: s => pct(s.disk, s.maxdisk), render: s => pct(s.disk, s.maxdisk).toFixed(2) + '%' },
    ],
  });
  el.replaceChildren(h('div', { class: 'x-grid-wrap' }, grid.el));
  const paint = () => grid.setRows(store.resources.filter(r => r.type === 'storage'));
  paint();
  return { destroy: on('resources', paint) };
}

export default {
  tabs: [{ id: 'summary', label: 'Summary' }, { id: 'storage', label: 'Storage' }],
  title: () => ({ name: 'Datacenter', meta: 'All nodes' }),
  actions: () => [],
  render: (tab, el) => (tab === 'storage' ? storageTab(el) : datacenterSummary(el)),
};
