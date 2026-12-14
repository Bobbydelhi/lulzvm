import { h } from '../util.js';
import { api } from '../api.js';
import { openWindow, errorBox, msgbox, checkbox, setFieldError, clearFieldErrors } from '../ui/window.js';
import {
  form, textField, numField, selectField, readInt, enterSubmits, loadCluster, loadBridges,
  poolsWith, isoContent, setOptions, BUSES, NIC_MODELS, CACHE_MODES, FORMATS, CPU_TYPES, MAC,
} from './common.js';

async function diskAdd(vm) {
  const { pools } = await loadCluster();
  const images = poolsWith(pools, 'images');
  const fBus = selectField('Bus/Device:', BUSES, { value: 'virtio' });
  const fStorage = selectField('Storage:', images.map(p => ({ value: p.storage, label: p.storage })), {}, { required: true });
  if (!images.length) setOptions(fStorage.control, [], 'No storage for disk images');
  const fSize = numField('Disk size (GiB):', { value: 32, min: 1, max: 32768 }, { required: true });
  const fFormat = selectField('Format:', FORMATS, { value: 'qcow2' });
  const fCache = selectField('Cache:', CACHE_MODES, { value: 'none' });
  return {
    title: 'Add: Hard Disk',
    fields: [fBus, fStorage, fSize, fFormat, fCache],
    async submit() {
      const size = readInt(fSize, { min: 1, max: 32768 });
      if (!fStorage.control.value) setFieldError(fStorage, 'No storage can hold disk images');
      if (size === null || !fStorage.control.value) return false;
      await api.post(`/vms/${vm.vmid}/disks`, {
        bus: fBus.control.value, storage: fStorage.control.value, size_gb: size,
        format: fFormat.control.value, cache: fCache.control.value,
      });
      return true;
    },
  };
}

function diskResize(vm, id) {
  const disk = vm.hardware.disks.find(d => d.id === id);
  const fDisk = textField('Disk:', { value: `${disk.id} (${disk.storage}:${disk.file})`, readOnly: true });
  const fCur = textField('Current size:', { value: `${disk.size_gb} GiB`, readOnly: true });
  const fInc = numField('Size increment (GiB):', { value: 1, min: 1, max: 32768 - disk.size_gb }, { required: true });
  return {
    title: `Resize disk: ${disk.id}`,
    fields: [fDisk, fCur, fInc],
    async submit() {
      const inc = readInt(fInc, { min: 1, max: 32768 - disk.size_gb });
      if (inc === null) return false;
      await api.post(`/vms/${vm.vmid}/disks/${encodeURIComponent(id)}/resize`, { size_gb: disk.size_gb + inc });
      return true;
    },
  };
}

async function nicForm(vm, nic) {
  const bridges = await loadBridges().catch(() => []);
  if (nic && !bridges.includes(nic.bridge)) bridges.push(nic.bridge);
  const fModel = selectField('Model:', NIC_MODELS, { value: nic ? nic.model : 'virtio' });
  const fBridge = selectField('Bridge:', bridges, { value: nic ? nic.bridge : bridges[0] }, { required: true });
  if (!bridges.length) setOptions(fBridge.control, [], 'No bridge defined');
  const fVlan = numField('VLAN Tag:', { value: nic && nic.vlan ? nic.vlan : '', min: 1, max: 4094, placeholder: 'no VLAN' });
  const fMac = textField('MAC address:', { value: nic ? nic.mac : '', placeholder: 'auto', maxlength: 17, spellcheck: 'false' });
  return {
    title: nic ? `Edit: Network Device (${nic.id})` : 'Add: Network Device',
    fields: [fModel, fBridge, fVlan, fMac],
    async submit() {
      let ok = true;
      if (!fBridge.control.value) { setFieldError(fBridge, 'No bridge available. Create one under Node > Network.'); ok = false; }
      let vlan = 0;
      if (fVlan.control.value !== '') { vlan = readInt(fVlan, { min: 1, max: 4094 }); if (vlan === null) ok = false; }
      const mac = fMac.control.value.trim();
      if (mac && !MAC.test(mac)) { setFieldError(fMac, 'Use the form 52:54:00:AA:BB:CC'); ok = false; }
      if (!ok) return false;
      const body = { model: fModel.control.value, bridge: fBridge.control.value, vlan, mac: mac.toUpperCase() };
      if (nic) await api.put(`/vms/${vm.vmid}/nics/${encodeURIComponent(nic.id)}`, body);
      else await api.post(`/vms/${vm.vmid}/nics`, body);
      return true;
    },
  };
}

async function cdromForm(vm) {
  const { pools } = await loadCluster();
  const isoPools = poolsWith(pools, 'iso');
  const none = h('input', { type: 'radio', name: 'hw-cd', value: 'none', checked: !vm.cdrom });
  const iso = h('input', { type: 'radio', name: 'hw-cd', value: 'iso', checked: !!vm.cdrom, disabled: !isoPools.length });
  const fMedia = h('div', { class: 'x-field', role: 'radiogroup', 'aria-labelledby': 'hw-cd-label' },
    h('span', { id: 'hw-cd-label', class: 'x-label' }, 'Media:'),
    h('label', { class: 'x-radio' }, iso, h('span', 'ISO image')),
    h('label', { class: 'x-radio' }, none, h('span', 'No media')));
  const fPool = selectField('Storage:', isoPools.map(p => ({ value: p.storage, label: p.storage })), {});
  const fIso = selectField('ISO image:', [], {});

  async function loadIsos() {
    if (!fPool.control.value) { setOptions(fIso.control, [], 'No storage with ISO images'); return; }
    const list = await isoContent(fPool.control.value);
    const names = list.map(i => i.name);
    if (vm.cdrom && !names.includes(vm.cdrom)) names.unshift(vm.cdrom);
    setOptions(fIso.control, names.map(n => ({ value: n, label: n })), 'No ISO images in this storage');
    if (vm.cdrom && names.includes(vm.cdrom)) fIso.control.value = vm.cdrom;
  }
  const sync = () => { fPool.control.disabled = fIso.control.disabled = !iso.checked || !fIso.control.options[0]?.value; };
  await loadIsos();
  iso.addEventListener('change', sync);
  none.addEventListener('change', sync);
  fPool.control.addEventListener('change', async () => { await loadIsos(); sync(); });
  sync();
  return {
    title: 'Edit: CD/DVD Drive',
    fields: [fMedia, fPool, fIso],
    async submit() {
      if (iso.checked && !fIso.control.value) { setFieldError(fIso, 'No ISO image selected'); return false; }
      await api.put(`/vms/${vm.vmid}`, { cdrom: iso.checked ? fIso.control.value : '' });
      return true;
    },
  };
}

function cpuForm(vm) {
  const fSockets = numField('Sockets:', { value: vm.sockets, min: 1, max: 16 }, { required: true });
  const fCores = numField('Cores:', { value: vm.cores, min: 1, max: 512 }, { required: true });
  const fType = selectField('Type:', CPU_TYPES, { value: vm.cpu_type });
  return {
    title: 'Edit: Processors',
    fields: [fSockets, fCores, fType],
    async submit() {
      const s = readInt(fSockets, { min: 1, max: 16 });
      const c = readInt(fCores, { min: 1, max: 512 });
      if (s === null || c === null) return false;
      return api.put(`/vms/${vm.vmid}`, { sockets: s, cores: c, cpu_type: fType.control.value });
    },
  };
}

function memoryForm(vm) {
  const fMem = numField('Memory (MiB):', { value: vm.memory_mb, min: 32, max: 1048576, step: 128 }, { required: true });
  return {
    title: 'Edit: Memory',
    fields: [fMem],
    async submit() {
      const m = readInt(fMem, { min: 32, max: 1048576 });
      if (m === null) return false;
      return api.put(`/vms/${vm.vmid}`, { memory_mb: m });
    },
  };
}

function removeForm(vm, type, id) {
  let what, request;
  const purge = checkbox('Delete the disk image from storage', { checked: false });
  const nodes = [];
  if (type === 'disk') {
    const d = vm.hardware.disks.find(x => x.id === id);
    what = `hard disk ${id} (${d.storage}:${d.file})`;
    nodes.push(purge);
    request = () => api.del(`/vms/${vm.vmid}/disks/${encodeURIComponent(id)}`, { delete_file: purge.control.checked });
  } else if (type === 'nic') {
    what = `network device ${id}`;
    request = () => api.del(`/vms/${vm.vmid}/nics/${encodeURIComponent(id)}`);
  } else {
    what = `CD/DVD drive (${vm.cdrom})`;
    request = () => api.put(`/vms/${vm.vmid}`, { cdrom: '' });
  }
  return {
    title: 'Confirm',
    remove: true,
    fields: [h('div', { class: 'x-msgbox-body' }, h('span', { class: 'x-msgbox-icon x-icon--question' }), h('div', { class: 'x-msgbox-text' }, `Are you sure you want to remove ${what}?`)), ...nodes],
    async submit() { await request(); return true; },
  };
}

/**
 * ctx: { vm, op: 'add' | 'edit' | 'remove' | 'resize', type: 'disk' | 'nic' | 'cdrom' | 'cpu' | 'memory', id? }
 * Resolves with true after the change was saved, null if cancelled.
 */
export async function openHardwareEdit({ vm, op, type, id }) {
  let spec;
  try {
    if (op === 'remove') spec = removeForm(vm, type, id);
    else if (type === 'disk') spec = op === 'add' ? await diskAdd(vm) : diskResize(vm, id);
    else if (type === 'nic') spec = await nicForm(vm, op === 'edit' ? vm.hardware.nics.find(n => n.id === id) : null);
    else if (type === 'cdrom') spec = await cdromForm(vm);
    else if (type === 'cpu') spec = cpuForm(vm);
    else spec = memoryForm(vm);
  } catch (err) {
    await errorBox(err);
    return null;
  }

  const body = form(...spec.fields);
  let changed = null;
  const win = openWindow({
    title: spec.title,
    body,
    cls: 'x-window--sm',
    buttons: [
      { text: 'Cancel', value: null },
      {
        text: spec.remove ? 'Remove' : op === 'add' ? 'Add' : 'OK', id: 'btn-hw-ok', primary: !spec.remove, danger: spec.remove,
        async onClick() {
          clearFieldErrors(body);
          try {
            changed = await spec.submit();
          } catch (err) {
            await errorBox(err);
            return false;
          }
          if (!changed) { body.querySelector('.is-invalid .x-input')?.focus(); return false; }
          return true;
        },
      },
    ],
  });
  const ok = win.footer.querySelector('#btn-hw-ok');
  if (!spec.remove) enterSubmits(body, () => ok);
  await win.done;
  if (changed && changed.pending_restart) {
    await msgbox({ type: 'info', text: 'The change is saved and will be applied the next time the VM starts.' });
  }
  return changed ? true : null;
}
