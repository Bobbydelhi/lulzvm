import { api } from '../api.js';
import { h, fmtBytes, fmtUptime, pct, createPoller } from '../util.js';
import { store, on, guests } from '../store.js';
import { errorBox } from '../ui/window.js';
import { section, facts, mountGraphs } from './common.js';
import { metric, metrics, guestList, usageList } from './dashboard.js';

const cpuSub = n => `of ${n} CPU${n === 1 ? '' : 's'}`;

function setUsage(tile, used, total) {
  const p = pct(used, total);
  tile.set({ percent: p, value: fmtBytes(used, 1), sub: `of ${fmtBytes(total)} (${p.toFixed(0)}%)` });
}

function loadNote() {
  return h('p', { class: 'x-alert is-hidden', role: 'status' });
}

function showFailure(note, what, err) {
  note.textContent = `${what} could not be loaded (${err.message}). Retrying automatically.`;
  note.classList.remove('is-hidden');
}

function runningTile(label) {
  const tile = metric(label, { ring: false });
  return {
    el: tile.el,
    paint(list) {
      const running = list.filter(g => g.status === 'running');
      const vms = running.filter(g => g.type === 'qemu').length;
      tile.set({ value: `${running.length} of ${list.length}`, sub: `${vms} VM${vms === 1 ? '' : 's'}, ${running.length - vms} CT${running.length - vms === 1 ? '' : 's'} running` });
    },
  };
}

export function nodeSummary(el, { route }) {
  const cpu = metric('CPU');
  const mem = metric('Memory');
  const disk = metric('Disk (root)');
  const uptime = metric('Uptime', { ring: false });
  const running = runningTile('Guests');
  const info = facts();
  const note = loadNote();
  const graphs = h('div', { class: 'x-graphs' });
  const list = guestList();
  el.replaceChildren(h('div', { class: 'x-dash' },
    note,
    metrics(cpu, mem, disk, uptime, running),
    section('Performance', graphs),
    list.el,
    section('System', info.el)));

  const paintGuests = () => {
    const mine = guests().filter(g => g.node === route.id);
    running.paint(mine);
    list.update(mine);
  };

  const poller = createPoller(async () => {
    const s = await api.get('/node/status');
    note.classList.add('is-hidden');
    cpu.set({ percent: s.cpu * 100, value: (s.cpu * 100).toFixed(1) + '%', sub: cpuSub(s.cpuinfo.cpus) });
    setUsage(mem, s.memory.used, s.memory.total);
    setUsage(disk, s.rootfs.used, s.rootfs.total);
    uptime.set({ value: fmtUptime(s.uptime), sub: 'load ' + s.loadavg.map(n => n.toFixed(2)).join(' ') });
    const rows = [
      ['CPU model', `${s.cpuinfo.cpus} x ${s.cpuinfo.model}`],
      ['Kernel', s.kversion],
      ['lulzVM', s.version],
      ['QEMU', `${s.qemu} (${s.hypervisor_mode})`],
    ];
    if (s.swap.total) rows.push(['Swap', `${fmtBytes(s.swap.used)} of ${fmtBytes(s.swap.total)} (${pct(s.swap.used, s.swap.total).toFixed(0)}%)`]);
    info.update(rows);
  }, 4000, { onError: (err, fails) => { if (fails === 1) showFailure(note, 'Node status', err); } });

  paintGuests();
  const off = on('resources', paintGuests);
  poller.start();
  const g = mountGraphs(graphs, '/node/rrd');
  return { destroy() { poller.stop(); g.destroy(); off(); } };
}

export function guestSummary(el, { get, route }) {
  const isVm = route.type === 'qemu';
  const base = (isVm ? '/vms/' : '/containers/') + route.id;
  const cpu = metric('CPU');
  const mem = metric('Memory');
  const disk = metric('Boot disk', { ring: false });
  const uptime = metric('Uptime', { ring: false });
  const info = facts();
  const note = loadNote();
  const graphs = h('div', { class: 'x-graphs' });
  el.replaceChildren(h('div', { class: 'x-dash' },
    note,
    metrics(cpu, mem, disk, uptime),
    section('Performance', graphs),
    section('Details', info.el)));

  let detail = null;
  let status = null;
  const paint = () => {
    const res = get();
    if (!res) return;
    const running = res.status === 'running';
    const s = status && isVm ? status : { cpu: res.cpu, cpus: res.maxcpu, mem: res.mem, maxmem: res.maxmem };
    const cpus = s.cpus ?? res.maxcpu;
    cpu.set(running
      ? { percent: s.cpu * 100, value: (s.cpu * 100).toFixed(1) + '%', sub: cpuSub(cpus) }
      : { percent: 0, value: '-', sub: cpuSub(cpus) });
    if (running) setUsage(mem, s.mem, s.maxmem);
    else mem.set({ percent: 0, value: '-', sub: `of ${fmtBytes(s.maxmem)}` });
    disk.set({ value: fmtBytes(res.maxdisk), sub: res.type === 'lxc' ? 'root filesystem' : 'first disk' });
    uptime.set({ value: running ? fmtUptime(res.uptime) : 'Stopped', sub: running ? 'since last start' : 'not running' });
    const rows = [['Node', res.node], [isVm ? 'VM ID' : 'CT ID', res.vmid]];
    if (running && status && status.qmpstatus && status.qmpstatus !== 'running') rows.push(['QMP state', status.qmpstatus]);
    rows.push(['IP address', res.type === 'lxc' ? (detail && detail.ip_cidr) || '-' : 'Needs the QEMU guest agent']);
    if (detail && detail.description) rows.push(['Notes', detail.description]);
    info.update(rows);
  };
  const loadDetail = () => api.get(base).then(d => { detail = d; paint(); }).catch(err => errorBox(err));

  const poller = createPoller(async () => {
    if (isVm) status = await api.get(base + '/status');
    note.classList.add('is-hidden');
    paint();
  }, 4000, { onError: (err, fails) => { if (fails === 1) showFailure(note, 'Live status', err); } });
  const offs = [on('resources', paint), on('task-finished', loadDetail)];
  loadDetail();
  poller.start();
  const g = mountGraphs(graphs, base + '/rrd');
  return { destroy() { poller.stop(); g.destroy(); offs.forEach(f => f()); } };
}

export function datacenterSummary(el) {
  const cpu = metric('CPU');
  const mem = metric('Memory');
  const disk = metric('Storage');
  const nodesOnline = metric('Nodes', { ring: false });
  const running = runningTile('Guests');
  const list = guestList();
  const nodeRows = usageList('Nodes');
  const storageRows = usageList('Storage');
  el.replaceChildren(h('div', { class: 'x-dash' },
    metrics(cpu, mem, disk, nodesOnline, running),
    list.el,
    section('Nodes', nodeRows.el),
    section('Storage', storageRows.el)));

  const paint = () => {
    const ns = store.resources.filter(r => r.type === 'node');
    const stor = store.resources.filter(r => r.type === 'storage');
    const gs = guests();
    const cores = ns.reduce((a, n) => a + n.maxcpu, 0);
    const used = ns.reduce((a, n) => a + n.cpu * n.maxcpu, 0);
    cpu.set({ percent: pct(used, cores), value: pct(used, cores).toFixed(1) + '%', sub: cpuSub(cores) });
    setUsage(mem, ns.reduce((a, n) => a + n.mem, 0), ns.reduce((a, n) => a + n.maxmem, 0));
    setUsage(disk, stor.reduce((a, s) => a + s.disk, 0), stor.reduce((a, s) => a + s.maxdisk, 0));
    const online = ns.filter(n => n.status === 'online').length;
    nodesOnline.set({ value: `${online} of ${ns.length}`, sub: 'online' });
    running.paint(gs);
    list.update(gs);
    nodeRows.set(ns.map(n => ({
      href: '#node/' + encodeURIComponent(n.node), name: n.node, status: n.status === 'online' ? 'running' : 'stopped', label: n.status,
      meta: n.status === 'online' ? 'up ' + fmtUptime(n.uptime) : 'offline',
      bars: [
        { label: 'CPU', percent: n.cpu * 100, text: (n.cpu * 100).toFixed(1) + '%' },
        { label: 'Memory', percent: pct(n.mem, n.maxmem), text: `${fmtBytes(n.mem)} of ${fmtBytes(n.maxmem)}` },
      ],
    })));
    storageRows.set(stor.map(s => ({
      href: '#storage/' + encodeURIComponent(s.storage), name: s.storage, status: s.status === 'available' ? 'running' : 'error', label: s.status,
      meta: `on ${s.node}`,
      bars: [{ label: 'Used', percent: pct(s.disk, s.maxdisk), text: `${fmtBytes(s.disk)} of ${fmtBytes(s.maxdisk)}` }],
    })));
  };
  paint();
  return { destroy: on('resources', paint) };
}
