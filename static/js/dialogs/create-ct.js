import { h, fmtBytes } from '../util.js';
import { api } from '../api.js';
import { openWizard } from '../ui/wizard.js';
import { errorBox, field, checkbox, setFieldError } from '../ui/window.js';
import {
  form, textField, numField, selectField, readInt, readName, validatePage, enterAdvances,
  loadCluster, loadBridges, setOptions, review, presetPicker,
} from './common.js';
import { openTaskViewer } from './task-viewer.js';

const PRESETS = [
  { name: 'Small', text: '1 core, 512 MiB RAM, 4 GiB disk', values: { cores: 1, memory: 512, disk: 4 } },
  { name: 'Medium', text: '2 cores, 1 GiB RAM, 8 GiB disk', values: { cores: 2, memory: 1024, disk: 8 } },
  { name: 'Large', text: '4 cores, 2 GiB RAM, 16 GiB disk', values: { cores: 4, memory: 2048, disk: 16 } },
];

const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

function validCidr(v) {
  const m = CIDR.exec(v);
  return !!m && m.slice(1, 5).every(o => Number(o) <= 255) && Number(m[5]) <= 32;
}

/** Resolves with { ctid, upid } or null if cancelled. The task viewer opens as soon as the CT is queued. */
export async function openCreateCt() {
  let env, nextid, bridges, templates;
  try {
    [env, nextid, bridges, templates] = await Promise.all([
      loadCluster(), api.get('/cluster/nextid'), loadBridges().catch(() => []), api.get('/containers/templates'),
    ]);
  } catch (err) {
    await errorBox(err);
    return null;
  }
  const taken = new Map(env.guests.map(g => [String(g.vmid), g]));

  const fNode = textField('Node:', { value: env.node, readOnly: true });
  const fCtid = numField('CT ID:', { value: nextid.vmid, min: 100, max: 999999999 }, { required: true, hint: 'Unique number across VMs and containers. The next free one is suggested.' });
  const fName = textField('Hostname:', { maxlength: 63, autocomplete: 'off', spellcheck: 'false' }, { required: true, hint: 'Letters, digits, dots and hyphens.' });
  const fUnpriv = checkbox('Unprivileged container', { checked: true });
const unprivHint = h('p', { class: 'x-hint x-hint--block' }, 'Safer: root inside the container has no special rights on the host.');
  const fDesc = field('Description:', h('textarea', { class: 'x-input', rows: 3, maxlength: 4096 }));
  const fBoot = checkbox('Start at boot');
  fDesc.classList.add('x-adv');
  fBoot.classList.add('x-adv');
  const pGeneral = form(fNode, fCtid, fName, fUnpriv, unprivHint, fDesc, fBoot);

  const fTemplate = selectField('Template:', templates.map(t => ({ value: t.template, label: t.label })), {}, { required: true });
  if (!templates.length) setOptions(fTemplate.control, [], 'No templates available');
  const pTemplate = form(fTemplate);

  const fDisk = numField('Disk size (GiB):', { value: 8, min: 1, max: 32768 }, { required: true, hint: 'Size of the root filesystem.' });
  const pDisks = form(fDisk);

  const fCores = numField('Cores:', { value: 2, min: 1, max: 256 }, { required: true });
  const pCpu = form(fCores);

  const fMem = numField('Memory (MiB):', { value: 1024, min: 32, max: 1048576, step: 128 }, { required: true, hint: '1024 MiB = 1 GiB.' });
  const pMem = form(fMem);

fName.after(presetPicker(PRESETS, {
  selected: PRESETS[1],
  inputs: { cores: fCores, memory: fMem, disk: fDisk },
}));

  const fBridge = selectField('Bridge:', bridges, {}, { required: true });
  if (!bridges.length) setOptions(fBridge.control, [], 'No bridge defined');
  const ipDhcp = h('input', { type: 'radio', name: 'ct-ip', value: 'dhcp', checked: true });
  const ipStatic = h('input', { type: 'radio', name: 'ct-ip', value: 'static' });
  const fIpMode = h('div', { class: 'x-field', role: 'radiogroup', 'aria-labelledby': 'ct-ip-label' },
    h('span', { id: 'ct-ip-label', class: 'x-label' }, 'IPv4:'),
    h('label', { class: 'x-radio' }, ipStatic, h('span', 'Static')),
    h('label', { class: 'x-radio' }, ipDhcp, h('span', 'DHCP')));
  const fIp = textField('IPv4/CIDR:', { placeholder: '10.0.0.2/24', spellcheck: 'false', disabled: true }, { hint: 'Only needed for a static address.' });
  const syncIp = () => { fIp.control.disabled = !ipStatic.checked; };
  ipStatic.addEventListener('change', syncIp);
  ipDhcp.addEventListener('change', syncIp);
  const pNet = form(fBridge, fIpMode, fIp);

  const confirmBody = h('div');
  const pConfirm = h('div', { class: 'x-form' }, confirmBody);

  const templateLabel = () => (templates.find(t => t.template === fTemplate.control.value) || {}).label || fTemplate.control.value;
  const payload = () => ({
    ctid: Number(fCtid.control.value),
    name: fName.control.value.trim(),
    description: fDesc.control.value.trim(),
    template: fTemplate.control.value,
    memory_mb: Number(fMem.control.value),
    cores: Number(fCores.control.value),
    rootfs_gb: Number(fDisk.control.value),
    bridge: fBridge.control.value,
    ip_cidr: ipStatic.checked ? fIp.control.value.trim() : 'dhcp',
    autostart: fBoot.control.checked,
    unprivileged: fUnpriv.control.checked,
  });

  const steps = [
    {
      id: 'general', intro: 'Name the container and choose how big it should be.', title: 'General', page: pGeneral,
      validate: () => validatePage(pGeneral,
        () => {
          const id = readInt(fCtid, { min: 100, max: 999999999 });
          if (id !== null && taken.has(String(id))) {
            const g = taken.get(String(id));
            setFieldError(fCtid, `ID ${id} is already used by ${g.type === 'lxc' ? 'CT' : 'VM'} ${g.name}`);
            return null;
          }
          return id;
        },
        () => readName(fName)),
    },
    {
      id: 'template', intro: 'The operating system image the container starts from.', title: 'Template', page: pTemplate,
      validate: () => validatePage(pTemplate, () => {
        if (fTemplate.control.value) return true;
        setFieldError(fTemplate, 'No template available');
        return null;
      }),
    },
    { id: 'disks', intro: 'The size of the root filesystem.', title: 'Disks', page: pDisks, validate: () => validatePage(pDisks, () => readInt(fDisk, { min: 1, max: 32768 })) },
    { id: 'cpu', intro: 'How many processor cores the container can use.', title: 'CPU', page: pCpu, validate: () => validatePage(pCpu, () => readInt(fCores, { min: 1, max: 256 })) },
    { id: 'memory', intro: 'How much RAM the container gets.', title: 'Memory', page: pMem, validate: () => validatePage(pMem, () => readInt(fMem, { min: 32, max: 1048576 })) },
    {
      id: 'network', intro: 'Connect the container to a bridge.', title: 'Network', page: pNet,
      validate: () => validatePage(pNet,
        () => {
          if (fBridge.control.value) return true;
          setFieldError(fBridge, 'No bridge available. Create one under Node > Network.');
          return null;
        },
        () => {
          if (!ipStatic.checked || validCidr(fIp.control.value.trim())) return true;
          setFieldError(fIp, 'Use CIDR notation, e.g. 10.0.0.2/24');
          return null;
        }),
    },
    {
      id: 'confirm', intro: 'Review the settings, then create the container.', title: 'Confirm', page: pConfirm,
      onShow() {
        const p = payload();
        confirmBody.replaceChildren(review(`${p.name} (CT ${p.ctid} on ${env.node})`, [
          { title: 'General', rows: [
            ['Template', templateLabel()],
            ['Privileges', p.unprivileged ? 'Unprivileged' : 'Privileged'],
            ['Start at boot', p.autostart ? 'Yes' : 'No'],
          ] },
          { title: 'Resources', rows: [
            ['CPU', `${p.cores} core${p.cores === 1 ? '' : 's'}`],
            ['Memory', fmtBytes(p.memory_mb * 1048576)],
            ['Root disk', `${p.rootfs_gb} GiB`],
          ] },
          { title: 'Network', rows: [['Interface', `bridge ${p.bridge}, ${p.ip_cidr === 'dhcp' ? 'DHCP' : p.ip_cidr}`]] },
        ]));
      },
    },
  ];
  steps.forEach(s => enterAdvances(s.page));

  const result = await openWizard({
    title: 'Create: LXC Container',
    steps,
    advanced: true,
    async onFinish() {
      const p = payload();
      const { upid } = await api.post('/containers', p);
      return { ctid: p.ctid, upid };
    },
  });
  if (result) openTaskViewer({ upid: result.upid, title: `CT ${result.ctid} - Create` });
  return result;
}
