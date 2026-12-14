import { api } from '../api.js';
import { h, createPoller } from '../util.js';
import { createGrid } from '../ui/grid.js';
import { errorBox, confirmBox } from '../ui/window.js';
import { trackTask, mountTaskHistory } from '../tasks.js';
import { nodeSummary } from './summary.js';
import { button, toolbar, toolbarSep, statusCell } from './common.js';

function networkTab(el) {
  const grid = createGrid({
    label: 'Network devices', empty: 'No network devices', rowId: n => n.iface,
    onSelect: () => sync(), onDblClick: n => edit(n),
    columns: [
      { key: 'iface', title: 'Name', sort: n => n.iface },
      { key: 'type', title: 'Type', sort: n => n.type, render: n => (n.type === 'bridge' ? 'Linux Bridge' : n.type === 'eth' ? 'Network Device' : n.type) },
      { key: 'active', title: 'Active', sort: n => n.active, render: n => statusCell(n.active ? 'ok' : 'stopped') },
      { key: 'autostart', title: 'Autostart', sort: n => n.autostart, render: n => (n.autostart ? 'Yes' : 'No') },
      { key: 'ports', title: 'Ports/Slaves', sort: n => n.bridge_ports || '', render: n => n.bridge_ports || '' },
      { key: 'address', title: 'CIDR', sort: n => n.address || '', render: n => n.address || '' },
      { key: 'used', title: 'Used by', render: n => (n.used_by || []).join(', ') },
    ],
  });

  async function edit(n) {
    if (!n || n.type !== 'bridge') return;
    try {
      const { openBridge } = await import('../dialogs/bridge.js');
      if (await openBridge({ bridge: n })) poller.now();
    } catch (err) { await errorBox(err); }
  }

  const bCreate = button('Create', { icon: 'add', onClick: async () => {
    try {
      const { openBridge } = await import('../dialogs/bridge.js');
      if (await openBridge({})) poller.now();
    } catch (err) { await errorBox(err); }
  } });
  const bEdit = button('Edit', { icon: 'edit', onClick: () => edit(grid.getSelected()) });
  const bRemove = button('Remove', { icon: 'remove', onClick: async () => {
    const n = grid.getSelected();
    if (!n || !await confirmBox(`Remove bridge ${n.iface}?`, { danger: true })) return;
    try { await api.del('/network/bridges/' + encodeURIComponent(n.iface)); poller.now(); } catch (err) { await errorBox(err); }
  } });
  const bApply = button('Apply Configuration', { onClick: async () => {
    try { const r = await api.post('/network/apply'); if (r && r.upid) trackTask(r.upid); } catch (err) { await errorBox(err); }
  } });
  const bReload = button('Reload', { icon: 'refresh', onClick: () => poller.now() });

  function sync() {
    const n = grid.getSelected();
    const isBridge = !!n && n.type === 'bridge';
    for (const b of [bEdit, bRemove]) { b.disabled = !isBridge; b.classList.toggle('is-disabled', !isBridge); }
  }

  el.replaceChildren(
    toolbar(bCreate, bEdit, bRemove, toolbarSep(), bApply, h('span', { class: 'x-toolbar-fill' }), bReload),
    h('div', { class: 'x-grid-wrap' }, grid.el));
  sync();
  const poller = createPoller(async () => { grid.setRows(await api.get('/network')); sync(); }, 15000, {
    onError: (err, fails) => { if (fails === 1) errorBox(err); },
  });
  poller.start();
  return { destroy: () => poller.stop() };
}

export default {
  tabs: [{ id: 'summary', label: 'Summary' }, { id: 'network', label: 'Network' }, { id: 'tasks', label: 'Task History' }],
  title: res => ({ name: res.node, meta: 'Node', status: res.status === 'online' ? 'running' : 'stopped', label: res.status }),
  actions: () => [],
  render(tab, el, ctx) {
    if (tab === 'network') return networkTab(el);
    if (tab === 'tasks') return mountTaskHistory(el, {});
    return nodeSummary(el, ctx);
  },
};
