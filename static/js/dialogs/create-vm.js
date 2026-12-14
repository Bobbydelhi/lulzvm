import { h, fmtBytes } from '../util.js';
import { api } from '../api.js';
import { openWizard } from '../ui/wizard.js';
import { errorBox, field, checkbox, setFieldError } from '../ui/window.js';
import {
  form, textField, numField, selectField, readInt, readName, validatePage, enterAdvances,
  loadCluster, loadBridges, poolsWith, isoContent, setOptions, review, presetPicker,
  OS_TYPES, OS_VERSIONS, osFamily, BUSES, NIC_MODELS, CACHE_MODES, FORMATS, CPU_TYPES, MAC,
} from './common.js';

const PRESETS = [
  { name: 'Small', text: '1 vCPU, 1 GiB RAM, 16 GiB disk', values: { cores: 1, memory: 1024, disk: 16 } },
  { name: 'Medium', text: '2 vCPUs, 4 GiB RAM, 32 GiB disk', values: { cores: 2, memory: 4096, disk: 32 } },
  { name: 'Large', text: '4 vCPUs, 8 GiB RAM, 64 GiB disk', values: { cores: 4, memory: 8192, disk: 64 } },
];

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

  const fNode = textField('Node:', { value: env.node, readOnly: true });
  const fVmid = numField('VM ID:', { value: nextid.vmid, min: 100, max: 999999999 }, { required: true, hint: 'Unique number across VMs and containers. The next free one is suggested.' });
  const fName = textField('Name:', { maxlength: 63, autocomplete: 'off', spellcheck: 'false' }, { required: true, hint: 'Shown in the tree and used as the hostname. Letters, digits, dots and hyphens.' });
  const fDesc = field('Description:', h('textarea', { class: 'x-input', rows: 3, maxlength: 4096 }));
  fDesc.classList.add('x-adv');
  const fBoot = checkbox('Start at boot');
  fBoot.classList.add('x-adv');
  const pGeneral = form(fNode, fVmid, fName, fDesc, fBoot);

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

  const fMachine = selectField('Machine:', [{ value: 'q35', label: 'q35' }, { value: 'pc', label: 'Default (i440fx)' }], { value: 'q35' }, { hint: 'q35 suits current guests; i440fx only for very old ones.' });
  const fBios = selectField('BIOS:', [{ value: 'seabios', label: 'Default (SeaBIOS)' }, { value: 'ovmf', label: 'OVMF (UEFI)' }], { value: 'seabios' }, { hint: 'Choose OVMF for UEFI-only systems such as Windows 11.' });
  const pSystem = form(fMachine, fBios);

  const fBus = selectField('Bus/Device:', BUSES, { value: 'virtio' }, { hint: 'VirtIO is fastest; Windows needs its driver at install time. SATA works everywhere.' });
  const fStorage = selectField('Storage:', diskPools.map(p => ({ value: p.storage, label: p.storage })), {}, { required: true });
  if (!diskPools.length) setOptions(fStorage.control, [], 'No storage for disk images');
  const fSize = numField('Disk size (GiB):', { value: 32, min: 1, max: 32768 }, { required: true, hint: 'Allocated on demand with qcow2, so it does not use this space up front.' });
  const fFormat = selectField('Format:', FORMATS, { value: 'qcow2' });
  const fCache = selectField('Cache:', CACHE_MODES, { value: 'none' });
  fFormat.classList.add('x-adv');
  fCache.classList.add('x-adv');
  const pDisks = form(fBus, fStorage, fSize, fFormat, fCache);

  const fSockets = numField('Sockets:', { value: 1, min: 1, max: 16 }, { required: true, hint: 'Leave at 1 unless the guest licence counts sockets.' });
  const fCores = numField('Cores:', { value: 2, min: 1, max: 512 }, { required: true });
  const fCpuType = selectField('Type:', CPU_TYPES, { value: 'host' }, { hint: 'host gives the best speed; pick qemu64 to keep the VM portable between machines.' });
  const fTotal = textField('Total cores:', { readOnly: true });
  const updTotal = () => { fTotal.control.value = (Number(fSockets.control.value) || 0) * (Number(fCores.control.value) || 0); };
  fSockets.control.addEventListener('input', updTotal);
  fCores.control.addEventListener('input', updTotal);
  updTotal();
  const pCpu = form(fSockets, fCores, fCpuType, fTotal);

  const fMem = numField('Memory (MiB):', { value: 4096, min: 32, max: 1048576, step: 128 }, { required: true, hint: '1024 MiB = 1 GiB.' });
  const pMem = form(fMem);

fName.after(presetPicker(PRESETS, {
  selected: PRESETS[1],
  inputs: { cores: fCores, memory: fMem, disk: fSize },
  onApply: updTotal,
}));

  const noNet = checkbox('No network device', { checked: !bridges.length });
  const fBridge = selectField('Bridge:', bridges, {});
  if (!bridges.length) setOptions(fBridge.control, [], 'No bridge defined');
  const fVlan = numField('VLAN Tag:', { min: 1, max: 4094, placeholder: 'no VLAN' }, { hint: 'Leave empty for untagged traffic.' });
  const fModel = selectField('Model:', NIC_MODELS, { value: 'virtio' });
  const fMac = textField('MAC address:', { placeholder: 'auto', maxlength: 17, spellcheck: 'false' }, { hint: 'Generated automatically when empty.' });
  fMac.classList.add('x-adv');
  const netFields = [fBridge, fVlan, fModel, fMac];
  const syncNet = () => netFields.forEach(f => { f.control.disabled = noNet.control.checked || (f === fBridge && !bridges.length); });
  noNet.control.addEventListener('change', syncNet);
  syncNet();
  const pNet = form(noNet, fBridge, fVlan, fModel, fMac);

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
    const disk = p.disks[0];
    confirmBody.replaceChildren(review(`${p.name} (VM ${p.vmid} on ${env.node})`, [
      { title: 'General', rows: [
        ['Operating system', osLabel(osFamily(p.ostype), p.ostype)],
        ['Installation media', p.cdrom ? `${fIsoPool.control.value}:iso/${p.cdrom}` : 'None'],
        ['Start at boot', p.onboot ? 'Yes' : 'No'],
      ] },
      { title: 'Hardware', rows: [
        ['CPU', `${p.sockets * p.cores} core${p.sockets * p.cores === 1 ? '' : 's'} (${p.sockets} socket${p.sockets === 1 ? '' : 's'} x ${p.cores}), ${p.cpu_type}`],
        ['Memory', fmtBytes(p.memory_mb * 1048576)],
        ['Disk', `${disk.size_gb} GiB on ${disk.storage}, ${disk.bus}, ${disk.format}`],
        ['Firmware', `${p.machine === 'q35' ? 'q35' : 'i440fx'}, ${p.bios === 'ovmf' ? 'UEFI (OVMF)' : 'BIOS (SeaBIOS)'}`],
      ] },
      { title: 'Network', rows: [
        ['Interface', nic ? `${nic.model} on ${nic.bridge}${nic.vlan ? `, VLAN ${nic.vlan}` : ''}${nic.mac ? `, ${nic.mac}` : ''}` : 'None'],
      ] },
    ]));
  }

  const steps = [
    {
      id: 'general', intro: 'Name the machine and choose how big it should be.', title: 'General', page: pGeneral,
      validate: () => validatePage(pGeneral,
        () => {
          const id = readInt(fVmid, { min: 100, max: 999999999 });
          if (id !== null && taken.has(String(id))) {
            setFieldError(fVmid, `ID ${id} is already used by ${taken.get(String(id)).type === 'lxc' ? 'CT' : 'VM'} ${taken.get(String(id)).name}`);
            return null;
          }
          return id;
        },
        () => readName(fName)),
    },
    {
      id: 'os', intro: 'Pick the installer image and the type of operating system.', title: 'OS', page: pOs,
      validate: () => validatePage(pOs, () => {
        if (mediaIso.checked && !fIso.control.value) {
          setFieldError(fIso, 'No ISO image selected. Upload one to the storage first or choose "Do not use any media".');
          return null;
        }
        return true;
      }),
    },
    { id: 'system', intro: 'Defaults work for most guests.', title: 'System', page: pSystem },
    {
      id: 'disks', intro: 'The virtual disk the system is installed on.', title: 'Disks', page: pDisks,
      validate: () => validatePage(pDisks,
        () => {
          if (!fStorage.control.value) { setFieldError(fStorage, 'No storage can hold disk images'); return null; }
          return true;
        },
        () => readInt(fSize, { min: 1, max: 32768 })),
    },
    {
      id: 'cpu', intro: 'How many processor cores the guest sees.', title: 'CPU', page: pCpu,
      validate: () => validatePage(pCpu, () => readInt(fSockets, { min: 1, max: 16 }), () => readInt(fCores, { min: 1, max: 512 })),
    },
    {
      id: 'memory', intro: 'How much RAM the guest gets.', title: 'Memory', page: pMem,
      validate: () => validatePage(pMem, () => readInt(fMem, { min: 32, max: 1048576 })),
    },
    {
      id: 'network', intro: 'Connect the machine to a bridge.', title: 'Network', page: pNet,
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
    { id: 'confirm', intro: 'Review the settings, then create the machine.', title: 'Confirm', page: pConfirm, onShow: renderConfirm },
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
