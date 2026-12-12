// @ts-check

import { clearChildren, el } from './dom-guard.js';
import { t } from './i18n.js';

/**
 * Pure, XSS-safe DOM rendering components built exclusively with DocumentFragment,
 * `el()`, and `clearChildren()`.
 */

const VALID_VM_BADGES = new Set(['running', 'stopped', 'paused', 'error']);
const VALID_CT_BADGES = new Set(['running', 'stopped', 'frozen', 'error']);
const VALID_TOAST_TYPES = new Set(['info', 'success', 'error', 'warning']);

/**
 * Format uptime seconds into a concise human-readable duration.
 * @param {unknown} rawSeconds
 * @returns {string}
 */
function formatUptime(rawSeconds) {
  const total = Number(rawSeconds);
  if (!Number.isFinite(total) || total < 0) return '-';
  const secs = Math.floor(total);
  const days = Math.floor(secs / 86400);
  const hours = Math.floor((secs % 86400) / 3600);
  const mins = Math.floor((secs % 3600) / 60);
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${mins}m`;
  return `${mins}m ${secs % 60}s`;
}

/**
 * Clamp a numeric percentage into [0, 100].
 * @param {unknown} value
 * @returns {number}
 */
function clampPercent(value) {
  const num = Number(value);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num * 10) / 10));
}

/**
 * Choose semantic progress meter classes according to utilization percentage.
 * @param {number} percent
 * @returns {string}
 */
function meterClassForPercent(percent) {
  if (percent >= 85) return 'meter-progress is-danger';
  if (percent >= 65) return 'meter-progress is-warning';
  return 'meter-progress is-ok';
}

/**
 * Format load average value (array or string) safely.
 * @param {unknown} loadAvg
 * @returns {string}
 */
function formatLoadAvg(loadAvg) {
  if (Array.isArray(loadAvg) && loadAvg.length > 0) {
    return loadAvg.map((v) => Number(v).toFixed(2)).join(', ');
  }
  if (typeof loadAvg === 'string' && loadAvg.trim()) {
    return loadAvg.trim();
  }
  return '-';
}

/**
 * Create a styled `<progress class="meter-progress">` element.
 * @param {number} percent
 * @param {string} label
 * @returns {HTMLElement}
 */
function createProgressMeter(percent, label) {
  const clamped = clampPercent(percent);
  return /** @type {HTMLElement} */ (
    el('progress', {
      class: meterClassForPercent(clamped),
      max: '100',
      value: String(clamped),
      'aria-label': label,
    })
  );
}

/**
 * Render top KPI summary cards on the Dashboard.
 * @param {HTMLElement | null} container
 * @param {Record<string, any> | null} nodeStats
 * @param {Array<Record<string, any>>} vms
 * @param {Array<Record<string, any>>} containers
 * @returns {void}
 */
export function renderSummaryStrip(container, nodeStats, vms = [], containers = []) {
  if (!container) return;
  clearChildren(container);

  const runningVMs = vms.filter((vm) => vm.status === 'running').length;
  const runningCTs = containers.filter((ct) => ct.status === 'running').length;
  const cpuPct = clampPercent(nodeStats?.cpu_usage ?? 0);
  const memPct = clampPercent(nodeStats?.mem_percent ?? 0);
  const memUsed = nodeStats?.mem_used_gb ?? '-';
  const memTotal = nodeStats?.mem_total_gb ?? '-';
  const modeRaw = String(nodeStats?.hypervisor_mode || (nodeStats?.kvm_available ? 'kvm' : 'tcg'));
  const lulzVer = String(nodeStats?.lulzvm_version || '2.0.0');

  const cards = [
    {
      label: t('summary_vms_running'),
      value: `${runningVMs} / ${vms.length}`,
      sub: `${vms.length} ${t('summary_vms_total')}`,
    },
    {
      label: t('summary_cts_running'),
      value: `${runningCTs} / ${containers.length}`,
      sub: `${containers.length} ${t('summary_cts_total')}`,
    },
    {
      label: t('summary_cpu'),
      value: `${cpuPct}%`,
      sub: `${nodeStats?.cpu_count ?? '-'} ${t('cores_label')}`,
    },
    {
      label: t('summary_memory'),
      value: `${memPct}%`,
      sub: `${memUsed} / ${memTotal} GB`,
    },
    {
      label: t('stat_hypervisor'),
      value: modeRaw.toUpperCase(),
      sub: `lulzVM v${lulzVer}`,
    },
  ];

  const fragment = document.createDocumentFragment();
  for (const card of cards) {
    fragment.appendChild(
      el('div', { class: 'kpi-card' }, [
        el('div', { class: 'kpi-label' }, [card.label]),
        el('div', { class: 'kpi-value' }, [card.value]),
        el('div', { class: 'kpi-sub' }, [card.sub]),
      ])
    );
  }
  container.appendChild(fragment);
}

/**
 * Render node telemetry cards with `<progress class="meter-progress">` bars.
 * @param {HTMLElement | null} container
 * @param {Record<string, any> | null} node
 * @returns {void}
 */
export function renderNodeStats(container, node) {
  if (!container) return;
  clearChildren(container);
  if (!node) return;

  const cpuPct = clampPercent(node.cpu_usage);
  const memPct = clampPercent(node.mem_percent);
  const diskPct = clampPercent(node.disk_percent);
  const mode = String(node.hypervisor_mode || (node.kvm_available ? 'kvm' : 'tcg'));

  let hypervisorStatus = t('kvm_unavailable');
  if (node.kvm_available) {
    hypervisorStatus = t('kvm_available');
  } else if (mode === 'dev-simulated') {
    hypervisorStatus = t('mode_dev_simulated');
  }

  const fragment = document.createDocumentFragment();

  fragment.appendChild(
    el('div', { class: 'stat-card' }, [
      el('div', { class: 'stat-label' }, [t('stat_cpu')]),
      el('div', { class: 'stat-value' }, [`${cpuPct}%`]),
      createProgressMeter(cpuPct, t('stat_cpu')),
      el('div', { class: 'stat-sub' }, [
        `${node.cpu_count ?? '-'} ${t('cores_label')} · ${t('stat_load')}: ${formatLoadAvg(node.load_avg)}`,
      ]),
    ])
  );

  fragment.appendChild(
    el('div', { class: 'stat-card' }, [
      el('div', { class: 'stat-label' }, [t('stat_memory')]),
      el('div', { class: 'stat-value' }, [`${node.mem_used_gb ?? 0} / ${node.mem_total_gb ?? 0} GB`]),
      createProgressMeter(memPct, t('stat_memory')),
      el('div', { class: 'stat-sub' }, [`${memPct}%`]),
    ])
  );

  fragment.appendChild(
    el('div', { class: 'stat-card' }, [
      el('div', { class: 'stat-label' }, [t('stat_disk')]),
      el('div', { class: 'stat-value' }, [`${node.disk_used_gb ?? 0} / ${node.disk_total_gb ?? 0} GB`]),
      createProgressMeter(diskPct, t('stat_disk')),
      el('div', { class: 'stat-sub' }, [`${diskPct}%`]),
    ])
  );

  fragment.appendChild(
    el('div', { class: 'stat-card' }, [
      el('div', { class: 'stat-label' }, [t('stat_hypervisor')]),
      el('div', { class: 'stat-value' }, [hypervisorStatus]),
      el('div', { class: 'stat-sub' }, [String(node.qemu_version || mode)]),
      el('div', { class: 'stat-sub' }, [`${t('stat_uptime')}: ${formatUptime(node.uptime_seconds)}`]),
    ])
  );

  container.appendChild(fragment);
}

/**
 * Render Virtual Machines table with delegated `data-vm-action` controls.
 * @param {HTMLElement | null} container
 * @param {Array<Record<string, any>>} vms
 * @param {string} [emptyKey]
 * @returns {void}
 */
export function renderVMTable(container, vms = [], emptyKey = 'no_vms') {
  if (!container) return;
  clearChildren(container);

  if (!vms.length) {
    container.appendChild(el('p', { class: 'empty' }, [t(emptyKey)]));
    return;
  }

  const tbody = el('tbody');
  for (const vm of vms) {
    const rawStatus = String(vm.status || 'stopped').toLowerCase();
    const safeStatus = VALID_VM_BADGES.has(rawStatus) ? rawStatus : 'stopped';
    const vmid = String(vm.vmid ?? '');
    const name = String(vm.name ?? '');
    const memMb = vm.memory_mb ?? vm.hardware?.memory_mb ?? '-';
    const cores = vm.cores ?? vm.hardware?.cores ?? '-';
    const bios = String(vm.bios ?? vm.hardware?.bios ?? 'seabios');
    const machine = String(vm.machine ?? vm.hardware?.machine ?? 'q35');

    /** @type {HTMLElement[]} */
    const actionButtons = [];
    if (safeStatus === 'stopped' || safeStatus === 'error') {
      actionButtons.push(
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-green',
              'data-vm-action': 'start',
              'data-vmid': vmid,
            },
            [t('action_start')]
          )
        )
      );
    } else {
      actionButtons.push(
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-red',
              'data-vm-action': 'stop',
              'data-vmid': vmid,
            },
            [t('action_stop')]
          )
        ),
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm',
              'data-vm-action': 'reset',
              'data-vmid': vmid,
            },
            [t('action_reset')]
          )
        ),
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-accent',
              'data-vm-action': 'console',
              'data-vmid': vmid,
              'data-vm-name': name,
            },
            [t('action_console')]
          )
        )
      );
    }

    actionButtons.push(
      /** @type {HTMLElement} */ (
        el(
          'button',
          {
            type: 'button',
            class: 'btn-sm',
            'data-vm-action': 'edit',
            'data-vmid': vmid,
          },
          [t('action_edit')]
        )
      ),
      /** @type {HTMLElement} */ (
        el(
          'button',
          {
            type: 'button',
            class: 'btn-sm btn-danger',
            'data-vm-action': 'delete',
            'data-vmid': vmid,
            'data-vm-name': name,
          },
          [t('action_delete')]
        )
      )
    );

    tbody.appendChild(
      el('tr', null, [
        el('td', { class: 'mono' }, [vmid]),
        el('td', null, [name]),
        el('td', null, [
          el('span', { class: `badge badge-${safeStatus}` }, [t(`status_${safeStatus}`)]),
        ]),
        el('td', { class: 'mono' }, [`${memMb} MB`]),
        el('td', { class: 'mono' }, [String(cores)]),
        el('td', { class: 'mono' }, [`${bios} / ${machine}`]),
        el('td', { class: 'actions' }, actionButtons),
      ])
    );
  }

  const fragment = document.createDocumentFragment();
  fragment.appendChild(
    el('table', { class: 'data-table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', null, [t('tbl_vmid')]),
          el('th', null, [t('tbl_name')]),
          el('th', null, [t('tbl_status')]),
          el('th', null, [t('tbl_memory')]),
          el('th', null, [t('tbl_cores')]),
          el('th', null, [t('tbl_firmware')]),
          el('th', null, [t('tbl_actions')]),
        ]),
      ]),
      tbody,
    ])
  );

  container.appendChild(fragment);
}

/**
 * Render LXC Containers list with `data-ct-action="start|stop|delete"` and `data-ctid`.
 * @param {HTMLElement | null} container
 * @param {Array<Record<string, any>>} containers
 * @returns {void}
 */
export function renderContainersList(container, containers = []) {
  if (!container) return;
  clearChildren(container);

  if (!containers.length) {
    container.appendChild(el('p', { class: 'empty' }, [t('no_containers')]));
    return;
  }

  const tbody = el('tbody');
  for (const ct of containers) {
    const rawStatus = String(ct.status || 'stopped').toLowerCase();
    const safeStatus = VALID_CT_BADGES.has(rawStatus) ? rawStatus : 'stopped';
    const ctid = String(ct.ctid ?? '');
    const name = String(ct.name ?? '');
    const template = String(ct.template ?? '-');
    const memMb = ct.memory_mb ?? '-';
    const cores = ct.cores ?? '-';
    const bridge = String(ct.bridge || 'lulzbr0');
    const ipCidr = String(ct.ip_cidr || ct.ip || 'dhcp');

    /** @type {HTMLElement[]} */
    const actionButtons = [];
    if (safeStatus !== 'running') {
      actionButtons.push(
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-green',
              'data-ct-action': 'start',
              'data-ctid': ctid,
            },
            [t('action_start')]
          )
        )
      );
    } else {
      actionButtons.push(
        /** @type {HTMLElement} */ (
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-red',
              'data-ct-action': 'stop',
              'data-ctid': ctid,
            },
            [t('action_stop')]
          )
        )
      );
    }

    actionButtons.push(
      /** @type {HTMLElement} */ (
        el(
          'button',
          {
            type: 'button',
            class: 'btn-sm btn-danger',
            'data-ct-action': 'delete',
            'data-ctid': ctid,
            'data-ct-name': name,
          },
          [t('action_delete')]
        )
      )
    );

    tbody.appendChild(
      el('tr', null, [
        el('td', { class: 'mono' }, [ctid]),
        el('td', null, [name]),
        el('td', null, [
          el('span', { class: `badge badge-${safeStatus}` }, [t(`status_${safeStatus}`)]),
        ]),
        el('td', { class: 'mono' }, [template]),
        el('td', { class: 'mono' }, [`${memMb} MB`]),
        el('td', { class: 'mono' }, [String(cores)]),
        el('td', { class: 'mono' }, [`${ipCidr} (${bridge})`]),
        el('td', { class: 'actions' }, actionButtons),
      ])
    );
  }

  const fragment = document.createDocumentFragment();
  fragment.appendChild(
    el('table', { class: 'data-table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', null, [t('tbl_ctid')]),
          el('th', null, [t('tbl_name')]),
          el('th', null, [t('tbl_status')]),
          el('th', null, [t('tbl_template')]),
          el('th', null, [t('tbl_memory')]),
          el('th', null, [t('tbl_cores')]),
          el('th', null, [t('tbl_ip_bridge')]),
          el('th', null, [t('tbl_actions')]),
        ]),
      ]),
      tbody,
    ])
  );

  container.appendChild(fragment);
}

/**
 * Render storage pools with capacity `<progress class="meter-progress">` bars.
 * @param {HTMLElement | null} container
 * @param {Array<Record<string, any>>} pools
 * @returns {void}
 */
export function renderStoragePools(container, pools = []) {
  if (!container) return;
  clearChildren(container);

  if (!pools.length) {
    container.appendChild(el('p', { class: 'empty' }, [t('no_pools')]));
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const pool of pools) {
    const id = String(pool.id ?? '');
    const name = String(pool.name || id);
    const type = String(pool.type || 'dir');
    const location = String(pool.path || pool.dataset || '-');

    const totalGb = Number(pool.total_gb ?? 0);
    const usedGb = Number(pool.used_gb ?? 0);
    let pct = Number(pool.used_percent);
    if (!Number.isFinite(pct)) {
      pct = totalGb > 0 ? (usedGb / totalGb) * 100 : 0;
    }
    const clampedPct = clampPercent(pct);

    let capacityText = location;
    if (totalGb > 0) {
      capacityText = `${usedGb} / ${totalGb} GB (${clampedPct}% ${t('pool_used')})`;
    } else if (pool.zfs_used || pool.zfs_available) {
      capacityText = `${pool.zfs_used || '0'} ${t('pool_used')} · ${pool.zfs_available || '0'} ${t('pool_free')}`;
    }

    fragment.appendChild(
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label' }, [`${id} · ${type}`]),
        el('div', { class: 'stat-value' }, [name]),
        createProgressMeter(clampedPct, `${name} capacity`),
        el('div', { class: 'stat-sub mono' }, [location]),
        el('div', { class: 'stat-sub' }, [capacityText]),
      ])
    );
  }

  container.appendChild(fragment);
}

/**
 * Render ISO images grid with `data-iso-delete` actions.
 * @param {HTMLElement | null} container
 * @param {string[]} isos
 * @returns {void}
 */
export function renderISOList(container, isos = []) {
  if (!container) return;
  clearChildren(container);

  if (!isos.length) {
    container.appendChild(el('p', { class: 'empty' }, [t('no_isos')]));
    return;
  }

  const fragment = document.createDocumentFragment();
  for (const iso of isos) {
    const filename = String(iso);
    fragment.appendChild(
      el('div', { class: 'stat-card' }, [
        el('div', { class: 'stat-label' }, ['ISO-9660']),
        el('div', { class: 'stat-value' }, [filename]),
        el('div', { class: 'stat-actions' }, [
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-danger',
              'data-iso-delete': filename,
              'aria-label': `${t('action_delete')} ${filename}`,
            },
            [t('action_delete')]
          ),
        ]),
      ])
    );
  }

  container.appendChild(fragment);
}

/**
 * Render physical network interfaces table.
 * @param {HTMLElement | null} container
 * @param {Array<Record<string, any>>} ifaces
 * @returns {void}
 */
export function renderInterfacesTable(container, ifaces = []) {
  if (!container) return;
  clearChildren(container);

  if (!ifaces.length) {
    container.appendChild(el('p', { class: 'empty' }, [t('no_ifaces')]));
    return;
  }

  const tbody = el('tbody');
  for (const iface of ifaces) {
    const isUp = Boolean(iface.isup);
    const speedVal = Number(iface.speed);
    const speedText = Number.isFinite(speedVal) && speedVal > 0 ? `${speedVal} Mbps` : '-';

    tbody.appendChild(
      el('tr', null, [
        el('td', { class: 'mono' }, [String(iface.name ?? '')]),
        el('td', null, [
          el('span', { class: `badge ${isUp ? 'badge-up' : 'badge-down'}` }, [
            isUp ? t('iface_up') : t('iface_down'),
          ]),
        ]),
        el('td', { class: 'mono' }, [String(iface.ip || '-')]),
        el('td', { class: 'mono' }, [speedText]),
      ])
    );
  }

  const fragment = document.createDocumentFragment();
  fragment.appendChild(
    el('table', { class: 'data-table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', null, [t('iface_name')]),
          el('th', null, [t('iface_status')]),
          el('th', null, [t('iface_ip')]),
          el('th', null, [t('iface_speed')]),
        ]),
      ]),
      tbody,
    ])
  );

  container.appendChild(fragment);
}

/**
 * Render Linux bridges table with `data-bridge-delete` buttons.
 * @param {HTMLElement | null} container
 * @param {Array<Record<string, any>>} bridges
 * @returns {void}
 */
export function renderBridgesTable(container, bridges = []) {
  if (!container) return;
  clearChildren(container);

  if (!bridges.length) {
    container.appendChild(el('p', { class: 'empty' }, [t('no_bridges')]));
    return;
  }

  const tbody = el('tbody');
  for (const bridge of bridges) {
    const name = String(bridge.name ?? '');
    const ports = Array.isArray(bridge.interfaces) && bridge.interfaces.length
      ? bridge.interfaces.join(', ')
      : '-';

    tbody.appendChild(
      el('tr', null, [
        el('td', { class: 'mono' }, [name]),
        el('td', { class: 'mono' }, [String(bridge.address || '-')]),
        el('td', { class: 'mono' }, [ports]),
        el('td', null, [bridge.autostart !== false ? t('yes') : t('no')]),
        el('td', { class: 'actions' }, [
          el(
            'button',
            {
              type: 'button',
              class: 'btn-sm btn-danger',
              'data-bridge-delete': name,
              'aria-label': `${t('action_delete')} ${name}`,
            },
            [t('action_delete')]
          ),
        ]),
      ])
    );
  }

  const fragment = document.createDocumentFragment();
  fragment.appendChild(
    el('table', { class: 'data-table' }, [
      el('thead', null, [
        el('tr', null, [
          el('th', null, [t('bridge_tbl_name')]),
          el('th', null, [t('bridge_tbl_addr')]),
          el('th', null, [t('bridge_tbl_ports')]),
          el('th', null, [t('bridge_tbl_autostart')]),
          el('th', null, [t('bridge_tbl_actions')]),
        ]),
      ]),
      tbody,
    ])
  );

  container.appendChild(fragment);
}

/**
 * Populate a `<select>` element with ISO filenames.
 * @param {HTMLSelectElement | null} selectEl
 * @param {string[]} isos
 * @param {string} [selectedValue]
 * @returns {void}
 */
export function populateISOSelect(selectEl, isos = [], selectedValue = '') {
  if (!selectEl) return;
  clearChildren(selectEl);

  const fragment = document.createDocumentFragment();
  fragment.appendChild(el('option', { value: '' }, [t('iso_none')]));

  const current = String(selectedValue || '').trim();
  for (const iso of isos) {
    const filename = String(iso);
    const isSelected = current === filename || (current.length > 0 && current.endsWith(`/${filename}`));
    const option = /** @type {HTMLOptionElement} */ (
      el('option', { value: filename, selected: isSelected }, [filename])
    );
    fragment.appendChild(option);
  }

  selectEl.appendChild(fragment);
}

/**
 * Populate a `<select>` element with available Linux bridges.
 * @param {HTMLSelectElement | null} selectEl
 * @param {Array<Record<string, any>>} bridges
 * @param {string} [selectedValue]
 * @returns {void}
 */
export function populateBridgeSelect(selectEl, bridges = [], selectedValue = 'lulzbr0') {
  if (!selectEl) return;
  clearChildren(selectEl);

  /** @type {Set<string>} */
  const names = new Set();
  for (const bridge of bridges) {
    if (bridge && typeof bridge.name === 'string' && bridge.name.trim()) {
      names.add(bridge.name.trim());
    }
  }
  if (!names.has('lulzbr0')) {
    names.add('lulzbr0');
  }
  const preferred = String(selectedValue || 'lulzbr0').trim() || 'lulzbr0';
  if (!names.has(preferred)) {
    names.add(preferred);
  }

  const fragment = document.createDocumentFragment();
  for (const name of names) {
    fragment.appendChild(
      el('option', { value: name, selected: name === preferred }, [name])
    );
  }
  selectEl.appendChild(fragment);
}

/**
 * Populate bridge port `<select>` with physical network interfaces.
 * @param {HTMLSelectElement | null} selectEl
 * @param {Array<Record<string, any>>} ifaces
 * @returns {void}
 */
export function populateBridgePortsSelect(selectEl, ifaces = []) {
  if (!selectEl) return;
  clearChildren(selectEl);

  const fragment = document.createDocumentFragment();
  fragment.appendChild(el('option', { value: '' }, [t('bridge_port_none')]));

  for (const iface of ifaces) {
    if (!iface || !iface.name) continue;
    const name = String(iface.name);
    const label = iface.ip ? `${name} (${iface.ip})` : name;
    fragment.appendChild(el('option', { value: name }, [label]));
  }

  selectEl.appendChild(fragment);
}

/**
 * Render status inside the VNC console viewport safely.
 * @param {HTMLElement | null} container
 * @param {{ type?: 'loading' | 'error' | 'disconnected' | 'info', message?: string, detail?: string }} status
 * @returns {void}
 */
export function renderConsoleStatus(container, status = {}) {
  if (!container) return;
  clearChildren(container);

  const type = status.type || 'info';
  const message = status.message || t('vnc_loading');
  const fragment = document.createDocumentFragment();

  if (type === 'loading') {
    fragment.appendChild(el('div', { class: 'spinner spinner-lg', 'aria-hidden': 'true' }));
    fragment.appendChild(el('p', { class: 'console-status' }, [message]));
  } else if (type === 'error' || type === 'disconnected') {
    fragment.appendChild(el('p', { class: 'console-error' }, [message]));
    if (status.detail) {
      fragment.appendChild(el('p', { class: 'console-status' }, [status.detail]));
    }
  } else {
    fragment.appendChild(el('p', { class: 'console-status' }, [message]));
  }

  container.appendChild(fragment);
}

/**
 * Display a non-blocking toast notification using safe DOM nodes.
 * @param {string} message
 * @param {'info' | 'success' | 'error' | 'warning'} [type]
 * @returns {void}
 */
export function showToast(message, type = 'info') {
  if (typeof document === 'undefined') return;
  let container = document.getElementById('toast-container');
  if (!container) {
    container = /** @type {HTMLElement} */ (
      el('div', { id: 'toast-container', 'aria-live': 'polite', 'aria-atomic': 'true' })
    );
    document.body.appendChild(container);
  }

  const safeType = VALID_TOAST_TYPES.has(type) ? type : 'info';
  const toastEl = /** @type {HTMLElement} */ (
    el(
      'div',
      { class: `toast toast-${safeType}`, role: 'status' },
      [
        el('div', { class: 'toast-content' }, [String(message)]),
        el(
          'button',
          {
            type: 'button',
            class: 'toast-close',
            'data-dismiss-toast': 'true',
            'aria-label': t('close'),
          },
          ['×']
        ),
      ]
    )
  );

  container.appendChild(toastEl);

  setTimeout(() => {
    if (toastEl.parentNode) {
      toastEl.remove();
    }
  }, 5000);
}
