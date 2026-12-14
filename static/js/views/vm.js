import { api } from '../api.js';
import { h, fmtBytes } from '../util.js';
import { errorBox, showMenu } from '../ui/window.js';
import { on } from '../store.js';
import { mountTaskHistory } from '../tasks.js';
import { guestSummary } from './summary.js';
import { propertyTab } from './options.js';
import { button, toolbar, toolbarSep, selectableProps, guestActions, empty } from './common.js';

const BIOS = { seabios: 'Default (SeaBIOS)', ovmf: 'OVMF (UEFI)' };

function hardwareRows(vm) {
  const hw = vm.hardware;
  const rows = [
    { key: 'memory', icon: 'memory', label: 'Memory', value: fmtBytes(hw.memory_mb * 1048576) },
    { key: 'cpu', icon: 'cpu', label: 'Processors', value: `${hw.cores * hw.sockets} (${hw.sockets} socket${hw.sockets === 1 ? '' : 's'}, ${hw.cores} cores)` },
    { key: 'bios', icon: 'cpu', label: 'BIOS', value: BIOS[hw.bios] || hw.bios },
    { key: 'machine', icon: 'cpu', label: 'Machine', value: hw.machine },
  ];
  for (const d of hw.disks) {
    rows.push({ key: 'disk:' + d.id, icon: 'disk', label: `Hard Disk (${d.id})`, value: `${d.storage}:${d.file}, size=${d.size_gb}G` });
  }
  rows.push({ key: 'cdrom', icon: 'cdrom', label: 'CD/DVD Drive', value: vm.boot.cdrom ? `local:iso/${vm.boot.cdrom}` : 'none' });
  for (const n of hw.nics) {
    rows.push({ key: 'nic:' + n.id, icon: 'nic', label: `Network Device (${n.id})`, value: `${n.model}=${n.mac}, bridge=${n.bridge}${n.vlan ? ', tag=' + n.vlan : ''}` });
  }
  return rows;
}

function hardwareTab(el, { route, get }) {
  const id = route.id;
  let vm = null;
  let rows = [];
  const props = selectableProps(() => sync());
  const note = h('p', { class: 'x-note is-hidden' }, 'Hardware can only be changed while the VM is stopped.');
  const bAdd = button('Add', { icon: 'add', onClick: e => showMenu([
    { label: 'Hard Disk', icon: 'disk', onClick: () => change('add', 'disk') },
    { label: 'Network Device', icon: 'nic', onClick: () => change('add', 'nic') },
  ], { anchor: e.currentTarget }) });
  const bRemove = button('Remove', { icon: 'remove', onClick: () => change('remove') });
  const bEdit = button('Edit', { icon: 'edit', onClick: () => change('edit') });
  const bResize = button('Resize', { onClick: () => change('resize') });
  const bReload = button('Reload', { icon: 'refresh', onClick: () => refresh() });

  const kindOf = key => (key || '').split(':')[0];
  const setEnabled = (b, on_) => { b.disabled = !on_; b.classList.toggle('is-disabled', !on_); };

  function sync() {
    const running = get() && get().status === 'running';
    const key = props.selected();
    const kind = kindOf(key);
    note.classList.toggle('is-hidden', !running);
    setEnabled(bAdd, !running);
    setEnabled(bEdit, !running && ['memory', 'cpu', 'nic', 'cdrom'].includes(kind));
    setEnabled(bRemove, !running && ['disk', 'nic', 'cdrom'].includes(kind));
    setEnabled(bResize, !running && kind === 'disk');
  }

  async function refresh() {
    try {
      vm = await api.get('/vms/' + id);
      rows = hardwareRows(vm);
      props.set(rows);
      sync();
    } catch (err) { await errorBox(err); }
  }

  async function change(op, type) {
    const key = props.selected();
    try {
      const { openHardwareEdit } = await import('../dialogs/hardware-edit.js');
      const done = await openHardwareEdit({ vm, op, type: type || kindOf(key), id: (key || '').split(':')[1] });
      if (done) await refresh();
    } catch (err) { await errorBox(err); }
  }

  props.onActivate(() => !bEdit.disabled && change('edit'));
  el.replaceChildren(
    toolbar(bAdd, toolbarSep(), bRemove, bEdit, bResize, h('span', { class: 'x-toolbar-fill' }), bReload),
    note,
    h('div', { class: 'x-panel-body' }, props.el));
  refresh();
  const off = on('resources', sync);
  return { destroy: off };
}

function optionsTab(el, ctx) {
  const yes = b => (b ? 'Yes' : 'No');
  return propertyTab(el, {
    url: '/vms/' + ctx.route.id,
    load: vm => [
      { key: 'name', label: 'Name', value: vm.name, edit: { field: 'name', required: true } },
      { key: 'description', label: 'Description', value: vm.description || '', edit: { field: 'description', type: 'textarea' } },
      { key: 'onboot', label: 'Start at boot', value: yes(vm.onboot), edit: { field: 'onboot', type: 'checkbox' } },
      { key: 'boot', label: 'Boot Order', value: (vm.boot.order || []).join(', ') || 'Default' },
      { key: 'ostype', label: 'OS Type', value: vm.ostype },
      { key: 'tablet', label: 'Use tablet for pointer', value: yes(vm.options.tablet) },
      { key: 'agent', label: 'QEMU Guest Agent', value: yes(vm.options.agent) },
    ],
  });
}

export default {
  tabs: [
    { id: 'summary', label: 'Summary' }, { id: 'console', label: 'Console', fill: true }, { id: 'hardware', label: 'Hardware' },
    { id: 'options', label: 'Options' }, { id: 'tasks', label: 'Task History' },
  ],
  title: res => ({ name: res.name, meta: `VM ${res.vmid} on ${res.node}`, status: res.status }),
  actions: (res, { goto }) => guestActions(res, { openConsole: () => goto('console') }),
  render(tab, el, ctx) {
    switch (tab) {
      case 'console': return mountConsolePanel(el, ctx);
      case 'hardware': return hardwareTab(el, ctx);
      case 'options': return optionsTab(el, ctx);
      case 'tasks': return mountTaskHistory(el, { vmid: ctx.route.id });
      default: return guestSummary(el, ctx);
    }
  },
};

function mountConsolePanel(el, { route, get }) {
  const host = h('div', { id: 'console-host', class: 'x-console' });
  el.replaceChildren(host);
  let inst = null;
  let dead = false;

  function draw() {
    const res = get();
    if (!res || res.status !== 'running') {
      if (inst) { inst.destroy(); inst = null; }
      host.replaceChildren(empty('The console is available while the VM is running.'));
    } else if (!inst) {
      import('../console.js')
        .then(m => { if (!dead && !inst && get().status === 'running') inst = m.mountConsole(host, route.id); })
        .catch(err => { host.replaceChildren(empty('Console failed to load: ' + err.message)); });
    }
  }
  draw();
  const off = on('resources', draw);
  return { destroy() { dead = true; off(); if (inst) inst.destroy(); } };
}
