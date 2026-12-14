import { h } from '../util.js';
import { api } from '../api.js';
import { openWizard } from '../ui/wizard.js';
import { errorBox, field, checkbox, setFieldError } from '../ui/window.js';
import {
  form, textField, numField, selectField, readInt, readName, validatePage, enterAdvances,
  loadCluster, loadBridges, setOptions, summary,
} from './common.js';
import { openTaskViewer } from './task-viewer.js';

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
  const fCtid = numField('CT ID:', { value: nextid.vmid, min: 100, max: 999999999 }, { required: true });
  const fName = textField('Hostname:', { maxlength: 63, autocomplete: 'off', spellcheck: 'false' }, { required: true });
  const fUnpriv = checkbox('Unprivileged container', { checked: true });
  const fDesc = field('Description:', h('textarea', { class: 'x-input', rows: 3, maxlength: 4096 }));
  const fBoot = checkbox('Start at boot');
  fDesc.classList.add('x-adv');
  fBoot.classList.add('x-adv');
  const pGeneral = form(fNode, fCtid, fName, fUnpriv, fDesc, fBoot);

  const fTemplate = selectField('Template:', templates.map(t => ({ value: t.template, label: t.label })), {}, { required: true });
  if (!templates.length) setOptions(fTemplate.control, [], 'No templates available');
  const pTemplate = form(fTemplate);

  const fDisk = numField('Disk size (GiB):', { value: 8, min: 1, max: 32768 }, { required: true });
  const pDisks = form(fDisk);

  const fCores = numField('Cores:', { value: 1, min: 1, max: 256 }, { required: true });
  const pCpu = form(fCores);

  const fMem = numField('Memory (MiB):', { value: 512, min: 32, max: 1048576, step: 128 }, { required: true });
  const pMem = form(fMem);

  const fBridge = selectField('Bridge:', bridges, {}, { required: true });
  if (!bridges.length) setOptions(fBridge.control, [], 'No bridge defined');
  const ipDhcp = h('input', { type: 'radio', name: 'ct-ip', value: 'dhcp', checked: true });
  const ipStatic = h('input', { type: 'radio', name: 'ct-ip', value: 'static' });
  const fIpMode = h('div', { class: 'x-field', role: 'radiogroup', 'aria-labelledby': 'ct-ip-label' },
    h('span', { id: 'ct-ip-label', class: 'x-label' }, 'IPv4:'),
    h('label', { class: 'x-radio' }, ipStatic, h('span', 'Static')),
    h('label', { class: 'x-radio' }, ipDhcp, h('span', 'DHCP')));
  const fIp = textField('IPv4/CIDR:', { placeholder: '10.0.0.2/24', spellcheck: 'false', disabled: true });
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
      id: 'general', title: 'General', page: pGeneral,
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
        () => readName(fName, 'Hostname')),
    },
    {
      id: 'template', title: 'Template', page: pTemplate,
      validate: () => validatePage(pTemplate, () => {
        if (fTemplate.control.value) return true;
        setFieldError(fTemplate, 'No template available');
        return null;
      }),
    },
    { id: 'disks', title: 'Disks', page: pDisks, validate: () => validatePage(pDisks, () => readInt(fDisk, { min: 1, max: 32768 })) },
    { id: 'cpu', title: 'CPU', page: pCpu, validate: () => validatePage(pCpu, () => readInt(fCores, { min: 1, max: 256 })) },
    { id: 'memory', title: 'Memory', page: pMem, validate: () => validatePage(pMem, () => readInt(fMem, { min: 32, max: 1048576 })) },
    {
      id: 'network', title: 'Network', page: pNet,
      validate: () => validatePage(pNet,
        () => {
          if (fBridge.control.value) return true;
          setFieldError(fBridge, 'No bridge available. Create one under Node > Network.');
          return null;
        },
        () => {
          if (!ipStatic.checked || validCidr(fIp.control.value.trim())) return true;
          setFieldError(fIp, 'Enter an IPv4 address in CIDR notation, e.g. 10.0.0.2/24');
          return null;
        }),
    },
    {
      id: 'confirm', title: 'Confirm', page: pConfirm,
      onShow() {
        const p = payload();
        confirmBody.replaceChildren(summary([
          ['Node', env.node],
          ['CT ID', p.ctid],
          ['Hostname', p.name],
          ['Unprivileged', p.unprivileged ? 'Yes' : 'No'],
          ['Start at boot', p.autostart ? 'Yes' : 'No'],
          ['Template', templateLabel()],
          ['Root disk', `${p.rootfs_gb} GiB`],
          ['Cores', p.cores],
          ['Memory', `${p.memory_mb} MiB`],
          ['Network', `bridge ${p.bridge}, ${p.ip_cidr === 'dhcp' ? 'DHCP' : p.ip_cidr}`],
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
