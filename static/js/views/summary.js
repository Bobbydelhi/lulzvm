import { api } from '../api.js';
import { h, fmtBytes, fmtUptime, pct, createPoller } from '../util.js';
import { store, on, guests } from '../store.js';
import { errorBox } from '../ui/window.js';
import { panel, propGrid, gauge, statusCell, mountGraphs } from './common.js';
import { createGrid } from '../ui/grid.js';

function twoColumns(left, graphsHost) {
  return h('div', { class: 'x-summary' },
    h('div', { class: 'x-summary-col x-summary-status' }, left),
    h('div', { class: 'x-summary-col x-summary-graphs' }, graphsHost));
}

const cpuText = (frac, n) => `${(frac * 100).toFixed(1)}% of ${n} CPU(s)`;
const memText = (used, total) => `${pct(used, total).toFixed(2)}% (${fmtBytes(used)} of ${fmtBytes(total)})`;

export function nodeSummary(el, { route }) {
  const props = propGrid([]);
  const cpu = gauge('CPU usage');
  const mem = gauge('Memory usage');
  const root = gauge('HD space (root)');
  const swap = gauge('SWAP usage');
  const graphs = h('div');
  const note = h('p', { class: 'x-muted is-hidden' });
  el.replaceChildren(twoColumns(panel('Status', props.el, cpu.el, mem.el, root.el, swap.el, note), graphs));

  const poller = createPoller(async () => {
    const s = await api.get('/node/status');
    note.classList.add('is-hidden');
    props.update([
      ['Uptime', fmtUptime(s.uptime)],
      ['Load average', s.loadavg.map(n => n.toFixed(2)).join(', ')],
      ['CPU(s)', `${s.cpuinfo.cpus} x ${s.cpuinfo.model}`],
      ['Kernel Version', s.kversion],
      ['lulzVM Version', s.version],
      ['QEMU', `${s.qemu} (${s.hypervisor_mode})`],
    ]);
    cpu.set(s.cpu * 100, cpuText(s.cpu, s.cpuinfo.cpus));
    mem.set(pct(s.memory.used, s.memory.total), memText(s.memory.used, s.memory.total));
    root.set(pct(s.rootfs.used, s.rootfs.total), memText(s.rootfs.used, s.rootfs.total));
    swap.el.classList.toggle('is-hidden', !s.swap.total);
    swap.set(pct(s.swap.used, s.swap.total), memText(s.swap.used, s.swap.total));
  }, 4000, {
    onError: (err, fails) => { if (fails === 1) { note.textContent = 'Could not load node status: ' + err.message; note.classList.remove('is-hidden'); } },
  });
  poller.start();
  const g = mountGraphs(graphs, '/node/rrd');
  return { destroy() { poller.stop(); g.destroy(); } };
}

function guestRows(res, vm, status) {
  const running = res.status === 'running';
  const rows = [
    ['Status', statusCell(running && status && status.qmpstatus && status.qmpstatus !== 'running' ? status.qmpstatus : res.status)],
    ['Node', res.node],
  ];
  if (running) rows.push(['Uptime', fmtUptime(res.uptime)]);
  rows.push(['Bootdisk size', fmtBytes(res.maxdisk)]);
  if (res.type === 'lxc') rows.push(['IPs', (vm && vm.ip_cidr) || '-']);
  else rows.push(['IPs', 'No Guest Agent configured']);
  if (vm && vm.description) rows.push(['Notes', vm.description]);
  return rows;
}

export function guestSummary(el, { get, route }) {
  const isVm = route.type === 'qemu';
  const base = (isVm ? '/vms/' : '/containers/') + route.id;
  const props = propGrid([]);
  const cpu = gauge('CPU usage');
  const mem = gauge('Memory usage');
  const graphs = h('div');
  const note = h('p', { class: 'x-muted is-hidden' });
  el.replaceChildren(twoColumns(panel('Status', props.el, cpu.el, mem.el, note), graphs));

  let detail = null;
  let status = null;
  const paint = () => {
    const res = get();
    if (!res) return;
    props.update(guestRows(res, detail, status));
    const s = status && isVm ? status : { cpu: res.cpu, cpus: res.maxcpu, mem: res.mem, maxmem: res.maxmem };
    cpu.set(s.cpu * 100, cpuText(s.cpu, s.cpus ?? res.maxcpu));
    mem.set(pct(s.mem, s.maxmem), memText(s.mem, s.maxmem));
  };
  const loadDetail = () => api.get(base).then(d => { detail = d; paint(); }).catch(err => errorBox(err));

  const poller = createPoller(async () => {
    if (isVm) status = await api.get(base + '/status');
    note.classList.add('is-hidden');
    paint();
  }, 4000, {
    onError: (err, fails) => { if (fails === 1) { note.textContent = 'Could not load status: ' + err.message; note.classList.remove('is-hidden'); } },
  });
  const offs = [on('resources', paint), on('task-finished', loadDetail)];
  loadDetail();
  poller.start();
  const g = mountGraphs(graphs, base + '/rrd');
  return { destroy() { poller.stop(); g.destroy(); offs.forEach(f => f()); } };
}

function count(list, status) {
  return list.filter(r => r.status === status).length;
}

export function datacenterSummary(el) {
  const nodesGrid = createGrid({
    label: 'Nodes', empty: 'No nodes',
    rowId: n => n.node,
    columns: [
      { key: 'name', title: 'Name', sort: n => n.node, render: n => n.node },
      { key: 'status', title: 'Status', sort: n => n.status, render: n => statusCell(n.status === 'online' ? 'running' : 'stopped') },
      { key: 'cpu', title: 'CPU', num: true, sort: n => n.cpu, render: n => (n.cpu * 100).toFixed(1) + '%' },
      { key: 'mem', title: 'Memory', num: true, sort: n => n.mem, render: n => `${fmtBytes(n.mem)} / ${fmtBytes(n.maxmem)}` },
      { key: 'up', title: 'Uptime', num: true, sort: n => n.uptime, render: n => fmtUptime(n.uptime) },
    ],
  });
  const props = propGrid([]);
  const cpu = gauge('CPU');
  const mem = gauge('Memory');
  const disk = gauge('Storage');
  el.replaceChildren(h('div', { class: 'x-summary' },
    h('div', { class: 'x-summary-col x-summary-status' }, panel('Resources', props.el, cpu.el, mem.el, disk.el)),
    h('div', { class: 'x-summary-col x-summary-graphs' }, panel('Nodes', h('div', { class: 'x-grid-wrap' }, nodesGrid.el)))));

  const paint = () => {
    const ns = store.resources.filter(r => r.type === 'node');
    const gs = guests();
    const vms = gs.filter(g => g.type === 'qemu');
    const cts = gs.filter(g => g.type === 'lxc');
    const stor = store.resources.filter(r => r.type === 'storage');
    props.update([
      ['Nodes online', `${count(ns, 'online')} of ${ns.length}`],
      ['Virtual machines', `${count(vms, 'running')} running, ${vms.length} total`],
      ['Containers', `${count(cts, 'running')} running, ${cts.length} total`],
      ['Storages', String(stor.length)],
    ]);
    const cores = ns.reduce((a, n) => a + n.maxcpu, 0);
    const used = ns.reduce((a, n) => a + n.cpu * n.maxcpu, 0);
    cpu.set(pct(used, cores), `${pct(used, cores).toFixed(1)}% of ${cores} CPU(s)`);
    const m = ns.reduce((a, n) => a + n.mem, 0);
    const mm = ns.reduce((a, n) => a + n.maxmem, 0);
    mem.set(pct(m, mm), memText(m, mm));
    const d = stor.reduce((a, s) => a + s.disk, 0);
    const dm = stor.reduce((a, s) => a + s.maxdisk, 0);
    disk.set(pct(d, dm), memText(d, dm));
    nodesGrid.setRows(ns);
  };
  paint();
  const off = on('resources', paint);
  return { destroy: off };
}

