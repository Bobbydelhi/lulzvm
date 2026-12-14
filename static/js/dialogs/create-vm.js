import { h } from '../util.js';
import { api } from '../api.js';
import { openWizard } from '../ui/wizard.js';
import { errorBox, field, checkbox, setFieldError } from '../ui/window.js';
import {
  form, textField, numField, selectField, readInt, readName, validatePage, enterAdvances,
  loadCluster, loadBridges, poolsWith, isoContent, setOptions, summary,
  OS_TYPES, OS_VERSIONS, osFamily, BUSES, NIC_MODELS, CACHE_MODES, FORMATS, CPU_TYPES, MAC,
} from './common.js';

const osLabel = (type, ver) => `${OS_TYPES.find(t => t.value === type).label} ${OS_VERSIONS[type].find(v => v.value === ver).label}`;

/** Resolves with { vmid, upid } (upid only when started after creation) or null if cancelled. */
export async function openCreateVm() {
  let env, nextid, bridges;
  try {
    [env, nextid, bridges] = await Promise.all([
      loadCluster(), api.get('/cluster/nextid'), loadBridges().catch(() => []),
    ]);
  } catch (err) {
    await errorBox(err);
    return null;
  }
  const taken = new Map(env.guests.map(g => [String(g.vmid), g]));
  const isoPools = poolsWith(env.pools, 'iso');
  const diskPools = poolsWith(env.pools, 'images');

  // General
  const fNode = textField('Node:', { value: env.node, readOnly: true });
  const fVmid = numField('VM ID:', { value: nextid.vmid, min: 100, max: 999999999 }, { required: true });
  const fName = textField('Name:', { maxlength: 63, autocomplete: 'off', spellcheck: 'false' }, { required: true });
  const fDesc = field('Description:', h('textarea', { class: 'x-input', rows: 3, maxlength: 4096 }));
  fDesc.classList.add('x-adv');
  const fBoot = checkbox('Start at boot');
  fBoot.classList.add('x-adv');
  const pGeneral = form(fNode, fVmid, fName, fDesc, fBoot);

  // OS
  const mediaIso = h('input', { type: 'radio', name: 'vm-media', value: 'iso', checked: isoPools.length > 0, disabled: !isoPools.length });
  const mediaNone = h('input', { type: 'radio', name: 'vm-media', value: 'none', checked: !isoPools.length });
  const fMedia = h('div', { class: 'x-field', role: 'radiogroup', 'aria-labelledby': 'vm-media-label' },
    h('span', { id: 'vm-media-label', class: 'x-label' }, 'Media:'),
    h('label', { class: 'x-radio' }, mediaIso, h('span', 'Use CD/DVD disc image file (iso)')),
    h('label', { class: 'x-radio' }, mediaNone, h('span', 'Do not use any media')));
  fMedia.control = mediaIso;
  const fIsoPool = selectField('Storage:', isoPools.map(p => ({ value: p.storage, label: p.storage })), {});
  const fIso = selectField('ISO image:', [], {}, { required: true });
  const fOsType = selectField('Type:', OS_TYPES, { value: 'linux' });
  const fOsVer = selectField('Version:', OS_VERSIONS.linux, {});
  const pOs = form(fMedia, fIsoPool, fIso, h('hr'), fOsType, fOsVer);

  async function loadIsos() {
    const pool = fIsoPool.control.value;
    if (!pool) { setOptions(fIso.control, [], 'No storage with ISO images'); return; }
    try {
      const list = await isoContent(pool);
      setOptions(fIso.control, list.map(i => ({ value: i.name, label: i.name })), 'No ISO images in this storage');
    } catch (err) {
      setOptions(fIso.control, [], 'Could not list ISO images');
      await errorBox(err);
    }
  }
  function syncMedia() {
    const on = mediaIso.checked;
    fIsoPool.control.disabled = !on;
    fIso.control.disabled = !on || !fIso.control.options[0]?.value;
  }
  fIsoPool.control.addEventListener('change', async () => { await loadIsos(); syncMedia(); });
  mediaIso.addEventListener('change', syncMedia);
  mediaNone.addEventListener('change', syncMedia);
  fOsType.control.addEventListener('change', () => setOptions(fOsVer.control, OS_VERSIONS[fOsType.control.value]));
  loadIsos().then(syncMedia);

  // System
  const fMachine = selectField('Machine:', [{ value: 'q35', label: 'q35' }, { value: 'pc', label: 'Default (i440fx)' }], { value: 'q35' });
  const fBios = selectField('BIOS:', [{ value: 'seabios', label: 'Default (SeaBIOS)' }, { value: 'ovmf', label: 'OVMF (UEFI)' }], { value: 'seabios' });
  const pSystem = form(fMachine, fBios);

  // Disks
  const fBus = selectField('Bus/Device:', BUSES, { value: 'virtio' });
  const fStorage = selectField('Storage:', diskPools.map(p => ({ value: p.storage, label: p.storage })), {}, { required: true });
  if (!diskPools.length) setOptions(fStorage.control, [], 'No storage for disk images');
  const fSize = numField('Disk size (GiB):', { value: 32, min: 1, max: 32768 }, { required: true });
  const fFormat = selectField('Format:', FORMATS, { value: 'qcow2' });
  const fCache = selectField('Cache:', CACHE_MODES, { value: 'none' });
  fFormat.classList.add('x-adv');
  fCache.classList.add('x-adv');
  const pDisks = form(fBus, fStorage, fSize, fFormat, fCache);

  // CPU
  const fSockets = numField('Sockets:', { value: 1, min: 1, max: 16 }, { required: true });
  const fCores = numField('Cores:', { value: 1, min: 1, max: 512 }, { required: true });
  const fCpuType = selectField('Type:', CPU_TYPES, { value: 'host' });
  const fTotal = textField('Total cores:', { readOnly: true });
  const updTotal = () => { fTotal.control.value = (Number(fSockets.control.value) || 0) * (Number(fCores.control.value) || 0); };
  fSockets.control.addEventListener('input', updTotal);
  fCores.control.addEventListener('input', updTotal);
  updTotal();
  const pCpu = form(fSockets, fCores, fCpuType, fTotal);

  // Memory
  const fMem = numField('Memory (MiB):', { value: 2048, min: 32, max: 1048576, step: 128 }, { required: true });
  const pMem = form(fMem);

  // Network
  const noNet = checkbox('No network device', { checked: !bridges.length });
  const fBridge = selectField('Bridge:', bridges, {});
  if (!bridges.length) setOptions(fBridge.control, [], 'No bridge defined');
  const fVlan = numField('VLAN Tag:', { min: 1, max: 4094, placeholder: 'no VLAN' });
  const fModel = selectField('Model:', NIC_MODELS, { value: 'virtio' });
  const fMac = textField('MAC address:', { placeholder: 'auto', maxlength: 17, spellcheck: 'false' });
  fMac.classList.add('x-adv');
  const netFields = [fBridge, fVlan, fModel, fMac];
  const syncNet = () => netFields.forEach(f => { f.control.disabled = noNet.control.checked || (f === fBridge && !bridges.length); });
  noNet.control.addEventListener('change', syncNet);
  syncNet();
  const pNet = form(noNet, fBridge, fVlan, fModel, fMac);

  // Confirm
  const confirmBody = h('div');
  const pConfirm = h('div', { class: 'x-form' }, confirmBody);

  const payload = () => {
    const ostype = fOsVer.control.value;
    const p = {
      vmid: Number(fVmid.control.value),
      name: fName.control.value.trim(),
      description: fDesc.control.value.trim(),
      ostype,
      memory_mb: Number(fMem.control.value),
      cores: Number(fCores.control.value),
      sockets: Number(fSockets.control.value),
      cpu_type: fCpuType.control.value,
      machine: fMachine.control.value,
      bios: fBios.control.value,
      disks: [{ bus: fBus.control.value, storage: fStorage.control.value, size_gb: Number(fSize.control.value), format: fFormat.control.value, cache: fCache.control.value }],
      nics: [],
      onboot: fBoot.control.checked,
    };
    if (!noNet.control.checked) {
      const nic = { model: fModel.control.value, bridge: fBridge.control.value, vlan: Number(fVlan.control.value) || 0 };
      const mac = fMac.control.value.trim();
      if (mac) nic.mac = mac.toUpperCase();
      p.nics.push(nic);
    }
    if (mediaIso.checked && fIso.control.value) p.cdrom = fIso.control.value;
    return p;
  };

  function renderConfirm() {
    const p = payload();
    const nic = p.nics[0];
    confirmBody.replaceChildren(summary([
      ['Node', env.node],
      ['VM ID', p.vmid],
      ['Name', p.name],
      ['Start at boot', p.onboot ? 'Yes' : 'No'],
      ['OS type', osLabel(osFamily(p.ostype), p.ostype)],
      ['CD/DVD', p.cdrom ? `${fIsoPool.control.value}:iso/${p.cdrom}` : 'none'],
      ['Machine', p.machine === 'q35' ? 'q35' : 'Default (i440fx)'],
      ['BIOS', p.bios === 'ovmf' ? 'OVMF (UEFI)' : 'Default (SeaBIOS)'],
      ['Hard disk', `${p.disks[0].bus} on ${p.disks[0].storage}, ${p.disks[0].size_gb} GiB (${p.disks[0].format})`],
      ['Sockets / Cores', `${p.sockets} / ${p.cores} (${p.sockets * p.cores} total), ${p.cpu_type}`],
      ['Memory', `${p.memory_mb} MiB`],
      ['Network', nic ? `${nic.model}, bridge ${nic.bridge}${nic.vlan ? `, tag ${nic.vlan}` : ''}${nic.mac ? `, ${nic.mac}` : ''}` : 'none'],
    ]));
  }

  const steps = [
    {
      id: 'general', title: 'General', page: pGeneral,
      validate: () => validatePage(pGeneral,
        () => {
          const id = readInt(fVmid, { min: 100, max: 999999999 });
          if (id !== null && taken.has(String(id))) {
            setFieldError(fVmid, `ID ${id} is already used by ${taken.get(String(id)).type === 'lxc' ? 'CT' : 'VM'} ${taken.get(String(id)).name}`);
            return null;
          }
          return id;
        },
        () => readName(fName, 'Name')),
    },
    {
      id: 'os', title: 'OS', page: pOs,
      validate: () => validatePage(pOs, () => {
        if (mediaIso.checked && !fIso.control.value) {
          setFieldError(fIso, 'No ISO image selected. Upload one to the storage first or choose "Do not use any media".');
          return null;
        }
        return true;
      }),
    },
    { id: 'system', title: 'System', page: pSystem },
    {
      id: 'disks', title: 'Disks', page: pDisks,
      validate: () => validatePage(pDisks,
        () => {
          if (!fStorage.control.value) { setFieldError(fStorage, 'No storage can hold disk images'); return null; }
          return true;
        },
        () => readInt(fSize, { min: 1, max: 32768 })),
    },
    {
      id: 'cpu', title: 'CPU', page: pCpu,
      validate: () => validatePage(pCpu, () => readInt(fSockets, { min: 1, max: 16 }), () => readInt(fCores, { min: 1, max: 512 })),
    },
    {
      id: 'memory', title: 'Memory', page: pMem,
      validate: () => validatePage(pMem, () => readInt(fMem, { min: 32, max: 1048576 })),
    },
    {
      id: 'network', title: 'Network', page: pNet,
      validate: () => validatePage(pNet,
        () => {
          if (noNet.control.checked) return true;
          if (!fBridge.control.value) { setFieldError(fBridge, 'No bridge available. Create one under Node > Network.'); return null; }
          return true;
        },
        () => (noNet.control.checked || fVlan.control.value === '' ? true : readInt(fVlan, { min: 1, max: 4094 })),
        () => {
          const m = fMac.control.value.trim();
          if (noNet.control.checked || !m || MAC.test(m)) return true;
          setFieldError(fMac, 'Use the form 52:54:00:AA:BB:CC');
          return null;
        }),
    },
    { id: 'confirm', title: 'Confirm', page: pConfirm, onShow: renderConfirm },
  ];
  steps.forEach(s => enterAdvances(s.page));

  return openWizard({
    title: 'Create: Virtual Machine',
    steps,
    advanced: true,
    startAfter: 'Start after created',
    async onFinish({ startAfter }) {
      const p = payload();
      await api.post('/vms', p);
      let upid = null;
      if (startAfter) {
        try {
          upid = (await api.post(`/vms/${p.vmid}/start`)).upid;
        } catch (err) {
          await errorBox(err, `VM ${p.vmid} was created but could not be started`);
        }
      }
      return { vmid: p.vmid, upid };
    },
  });
}
