import { fmtBytes } from '../util.js';
import { mountTaskHistory } from '../tasks.js';
import { guestSummary } from './summary.js';
import { propertyTab } from './options.js';
import { guestActions } from './common.js';

const yes = b => (b ? 'Yes' : 'No');
const stoppedHint = 'Containers can only be edited while stopped.';

function resources(el, ctx) {
  return propertyTab(el, {
    url: '/containers/' + ctx.route.id, notice: stoppedHint,
    load: ct => [
      { key: 'memory', label: 'Memory', value: fmtBytes(ct.memory_mb * 1048576), edit: { field: 'memory_mb', type: 'number', min: 16, hint: 'MiB' } },
      { key: 'cores', label: 'Cores', value: String(ct.cores), edit: { field: 'cores', type: 'number', min: 1 } },
      { key: 'rootfs', label: 'Root Disk', value: `${ct.rootfs_gb} GiB` },
    ],
  });
}

function network(el, ctx) {
  return propertyTab(el, {
    url: '/containers/' + ctx.route.id,
    load: ct => [
      { key: 'bridge', label: 'Bridge', value: ct.bridge || '-' },
      { key: 'ip', label: 'IP address', value: ct.ip_cidr || 'dhcp' },
    ],
  });
}

function options(el, ctx) {
  return propertyTab(el, {
    url: '/containers/' + ctx.route.id, notice: stoppedHint,
    load: ct => [
      { key: 'name', label: 'Hostname', value: ct.name, edit: { field: 'name', required: true } },
      { key: 'description', label: 'Description', value: ct.description || '', edit: { field: 'description', type: 'textarea' } },
      { key: 'autostart', label: 'Start at boot', value: yes(ct.autostart), edit: { field: 'autostart', type: 'checkbox' } },
      { key: 'template', label: 'Template', value: ct.template || '-' },
      { key: 'unprivileged', label: 'Unprivileged container', value: yes(ct.unprivileged) },
    ],
  });
}

export default {
  tabs: [
    { id: 'summary', label: 'Summary' }, { id: 'resources', label: 'Resources' }, { id: 'network', label: 'Network' },
    { id: 'options', label: 'Options' }, { id: 'tasks', label: 'Task History' },
  ],
  title: res => ({ name: res.name, meta: `CT ${res.vmid} on ${res.node}`, status: res.status }),
  actions: res => guestActions(res),
  render(tab, el, ctx) {
    switch (tab) {
      case 'resources': return resources(el, ctx);
      case 'network': return network(el, ctx);
      case 'options': return options(el, ctx);
      case 'tasks': return mountTaskHistory(el, { vmid: ctx.route.id });
      default: return guestSummary(el, ctx);
    }
  },
};
