// @ts-check

import {
  NOVNC_MODULE_URL,
  clearApiToken,
  getApiToken,
  hasApiToken,
  setApiToken,
  validateBridgePayload,
  validateContainerCreatePayload,
  validateISOFile,
  validateVMCreatePayload,
  validateVMUpdatePayload,
} from './js/dom-guard.js';
import { ApiError, apiRequest, setUnauthorizedHandler, uploadISOFile } from './js/api-client.js';
import { applyTranslations, setLang, t } from './js/i18n.js';
import { appState, setButtonLoading } from './js/state.js';
import {
  populateBridgePortsSelect,
  populateBridgeSelect,
  populateISOSelect,
  renderBridgesTable,
  renderConsoleStatus,
  renderContainersList,
  renderISOList,
  renderInterfacesTable,
  renderNodeStats,
  renderStoragePools,
  renderSummaryStrip,
  renderVMTable,
  showToast,
} from './js/components.js';

/**
 * @typedef {'nano' | 'standard' | 'compute'} VMPresetName
 */

/** @type {Record<VMPresetName, { memory_mb: number, cores: number, disk_gb: number }>} */
const VM_PRESETS = {
  nano: { memory_mb: 512, cores: 1, disk_gb: 8 },
  standard: { memory_mb: 2048, cores: 2, disk_gb: 20 },
  compute: { memory_mb: 4096, cores: 4, disk_gb: 40 },
};

/** @type {((accepted: boolean) => void) | null} */
let pendingConfirmResolve = null;

/** @type {boolean} */
let authPromptOpen = false;

/**
 * Extract an error message safely from an unknown thrown value.
 * @param {unknown} err
 * @returns {string}
 */
function getErrorMessage(err) {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return t('error_generic');
}

/**
 * Check whether an error came from request cancellation.
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbortError(err) {
  return Boolean(err && typeof err === 'object' && /** @type {{ name?: string }} */ (err).name === 'AbortError');
}

/**
 * Format file size in MiB/GiB for ISO dropzone preview.
 * @param {number} bytes
 * @returns {string}
 */
function formatFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

/**
 * Open a modal by ID using `.is-hidden` class toggling.
 * @param {string} modalId
 * @returns {void}
 */
function openModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.remove('is-hidden');
}

/**
 * Close a modal by ID; tears down VNC or confirmation promise if applicable.
 * @param {string} modalId
 * @returns {void}
 */
function closeModal(modalId) {
  const modal = document.getElementById(modalId);
  if (!modal) return;
  modal.classList.add('is-hidden');

  if (modalId === 'modal-console') {
    appState.disconnectActiveRFB();
  }
  if (modalId === 'modal-auth') {
    authPromptOpen = false;
  }
  if (modalId === 'modal-confirm' && pendingConfirmResolve) {
    const resolve = pendingConfirmResolve;
    pendingConfirmResolve = null;
    resolve(false);
  }
}

/**
 * Resolve `#modal-confirm` with user acceptance or cancellation.
 * @param {boolean} accepted
 * @returns {void}
 */
function resolveConfirmModal(accepted) {
  const modal = document.getElementById('modal-confirm');
  if (modal) {
    modal.classList.add('is-hidden');
  }
  if (pendingConfirmResolve) {
    const resolve = pendingConfirmResolve;
    pendingConfirmResolve = null;
    resolve(accepted);
  }
}

/**
 * Display the accessible confirmation modal and return a Promise<boolean>.
 * Replaces `window.confirm()`.
 * @param {{ title: string, message: string }} options
 * @returns {Promise<boolean>}
 */
function confirmAction({ title, message }) {
  if (pendingConfirmResolve) {
    pendingConfirmResolve(false);
    pendingConfirmResolve = null;
  }

  const titleEl = document.getElementById('confirm-modal-title');
  const msgEl = document.getElementById('confirm-modal-message');
  if (titleEl) titleEl.textContent = title;
  if (msgEl) msgEl.textContent = message;

  openModal('modal-confirm');

  const cancelBtn = document.getElementById('btn-cancel-confirm');
  if (cancelBtn instanceof HTMLButtonElement) {
    cancelBtn.focus();
  }

  return new Promise((resolve) => {
    pendingConfirmResolve = resolve;
  });
}

/**
 * Query `/api/auth/status` and reflect `lan_csrf` vs `api_key` mode in sidebar.
 * @returns {Promise<void>}
 */
async function refreshAuthStatus() {
  const indicator = document.getElementById('auth-status-indicator');
  const label = document.getElementById('auth-status-label');

  try {
    const status = await apiRequest('GET', '/api/auth/status', null, {
      suppressUnauthorizedHandler: true,
    });
    appState.authStatus = status;

    if (indicator) {
      indicator.classList.remove('is-ok', 'is-lan', 'is-required', 'is-error');
      if (!status?.auth_required || status?.mode === 'lan_csrf') {
        indicator.classList.add('is-lan');
      } else if (status.authenticated) {
        indicator.classList.add('is-ok');
      } else {
        indicator.classList.add('is-required');
      }
    }

    if (label) {
      if (!status?.auth_required || status?.mode === 'lan_csrf') {
        label.textContent = t('auth_mode_lan');
      } else if (status.authenticated) {
        label.textContent = t('auth_configured');
      } else {
        label.textContent = t('auth_not_configured');
      }
    }
  } catch (err) {
    if (isAbortError(err)) return;
    if (indicator) {
      indicator.classList.remove('is-ok', 'is-lan');
      indicator.classList.add('is-required');
    }
    if (label) {
      label.textContent = hasApiToken() ? t('auth_configured') : t('auth_not_configured');
    }
  }
}

/**
 * Open API authentication modal safely.
 * @param {boolean} [fromUnauthorized]
 * @returns {void}
 */
function openAuthModal(fromUnauthorized = false) {
  if (fromUnauthorized && authPromptOpen) return;
  authPromptOpen = true;
  const input = document.getElementById('auth-api-key');
  if (input instanceof HTMLInputElement) {
    input.value = getApiToken();
  }
  openModal('modal-auth');
  if (input instanceof HTMLInputElement) {
    input.focus();
  }
}

/**
 * Update topbar view title, active sidebar item, and visible view section.
 * @param {'dashboard' | 'vms' | 'containers' | 'storage' | 'network'} view
 * @returns {void}
 */
function setActiveViewDOM(view) {
  appState.currentView = view;

  document.querySelectorAll('.view').forEach((section) => {
    section.classList.toggle('is-hidden', section.id !== `view-${view}`);
  });

  document.querySelectorAll('.nav-item[data-view]').forEach((item) => {
    if (item instanceof HTMLElement) {
      const isActive = item.dataset.view === view;
      item.classList.toggle('active', isActive);
      if (isActive) {
        item.setAttribute('aria-current', 'page');
      } else {
        item.removeAttribute('aria-current');
      }
    }
  });

  const titleEl = document.getElementById('topbar-view-title');
  if (titleEl) {
    titleEl.dataset.i18n = view;
    titleEl.textContent = t(view);
  }
}

/**
 * Update topbar host badge from node telemetry.
 * @param {Record<string, any> | null} node
 * @returns {void}
 */
function updateHostBadge(node) {
  const badge = document.getElementById('topbar-host-badge');
  if (!badge || !node) return;
  const hostname = String(node.hostname || 'local');
  const mode = String(node.hypervisor_mode || (node.kvm_available ? 'kvm' : 'tcg'));
  badge.textContent = `${t('host_label')}: ${hostname} (${mode})`;
}

/**
 * Load Dashboard telemetry, VMs, and Containers concurrently using `Promise.allSettled`.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function loadDashboard({ force = false, silent = false } = {}) {
  const signal = appState.beginViewLoad('dashboard');
  try {
    const cachedNode = !force ? appState.getCached('node') : null;
    const cachedVMs = !force ? appState.getCached('vms') : null;
    const cachedCTs = !force ? appState.getCached('containers') : null;

    const results = await Promise.allSettled([
      cachedNode ? Promise.resolve(cachedNode) : apiRequest('GET', '/api/nodes/', null, { signal }),
      cachedVMs ? Promise.resolve(cachedVMs) : apiRequest('GET', '/api/vms/', null, { signal }),
      cachedCTs ? Promise.resolve(cachedCTs) : apiRequest('GET', '/api/containers/', null, { signal }),
    ]);

    if (signal.aborted) return;

    const [nodeRes, vmsRes, ctsRes] = results;
    let firstError = null;

    if (nodeRes.status === 'fulfilled' && nodeRes.value) {
      appState.nodeStats = nodeRes.value;
      appState.setCached('node', nodeRes.value, 3500);
      updateHostBadge(nodeRes.value);
    } else if (nodeRes.status === 'rejected' && !isAbortError(nodeRes.reason)) {
      firstError = firstError || nodeRes.reason;
    }

    if (vmsRes.status === 'fulfilled' && Array.isArray(vmsRes.value)) {
      appState.vms = vmsRes.value;
      appState.setCached('vms', vmsRes.value, 3500);
    } else if (vmsRes.status === 'rejected' && !isAbortError(vmsRes.reason)) {
      firstError = firstError || vmsRes.reason;
    }

    if (ctsRes.status === 'fulfilled' && Array.isArray(ctsRes.value)) {
      appState.containers = ctsRes.value;
      appState.setCached('containers', ctsRes.value, 3500);
    } else if (ctsRes.status === 'rejected' && !isAbortError(ctsRes.reason)) {
      firstError = firstError || ctsRes.reason;
    }

    renderSummaryStrip(
      document.getElementById('summary-strip'),
      appState.nodeStats,
      appState.vms,
      appState.containers
    );
    renderNodeStats(document.getElementById('node-stats'), appState.nodeStats);
    renderVMTable(document.getElementById('vm-table-container'), appState.vms, 'no_vms');

    if (firstError && !silent) {
      showToast(getErrorMessage(firstError), 'error');
    }
  } finally {
    appState.endViewLoad('dashboard', signal);
  }
}

/**
 * Re-render the VMs list from cached `appState.vms` using current search and status filters.
 * @returns {void}
 */
function renderFilteredVMs() {
  const listEl = document.getElementById('vms-list');
  const filtered = appState.getFilteredVMs();
  const emptyKey = appState.vms.length > 0 ? 'no_vms_filtered' : 'no_vms';
  renderVMTable(listEl, filtered, emptyKey);
}

/**
 * Load Virtual Machines view using `Promise.allSettled` + `AbortSignal`.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function loadVMs({ force = false, silent = false } = {}) {
  const signal = appState.beginViewLoad('vms');
  try {
    const cachedVMs = !force ? appState.getCached('vms') : null;
    const [vmsRes] = await Promise.allSettled([
      cachedVMs ? Promise.resolve(cachedVMs) : apiRequest('GET', '/api/vms/', null, { signal }),
    ]);

    if (signal.aborted) return;

    if (vmsRes.status === 'fulfilled') {
      const list = Array.isArray(vmsRes.value) ? vmsRes.value : [];
      appState.vms = list;
      appState.setCached('vms', list, 3500);
      renderFilteredVMs();
    } else if (!isAbortError(vmsRes.reason) && !silent) {
      showToast(getErrorMessage(vmsRes.reason), 'error');
    }
  } finally {
    appState.endViewLoad('vms', signal);
  }
}

/**
 * Load LXC Containers view using `Promise.allSettled` + `AbortSignal`.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function loadContainers({ force = false, silent = false } = {}) {
  const signal = appState.beginViewLoad('containers');
  try {
    const cachedCTs = !force ? appState.getCached('containers') : null;
    const [ctsRes] = await Promise.allSettled([
      cachedCTs ? Promise.resolve(cachedCTs) : apiRequest('GET', '/api/containers/', null, { signal }),
    ]);

    if (signal.aborted) return;

    if (ctsRes.status === 'fulfilled') {
      const list = Array.isArray(ctsRes.value) ? ctsRes.value : [];
      appState.containers = list;
      appState.setCached('containers', list, 3500);
      renderContainersList(document.getElementById('containers-list'), list);
    } else if (!isAbortError(ctsRes.reason) && !silent) {
      showToast(getErrorMessage(ctsRes.reason), 'error');
    }
  } finally {
    appState.endViewLoad('containers', signal);
  }
}

/**
 * Load Storage Pools & Available ISOs concurrently using `Promise.allSettled` + `AbortSignal`.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function loadStorage({ force = false, silent = false } = {}) {
  const signal = appState.beginViewLoad('storage');
  try {
    const cachedPools = !force ? appState.getCached('pools') : null;
    const cachedISOs = !force ? appState.getCached('isos') : null;

    const [poolsRes, isosRes] = await Promise.allSettled([
      cachedPools ? Promise.resolve(cachedPools) : apiRequest('GET', '/api/storage/', null, { signal }),
      cachedISOs ? Promise.resolve(cachedISOs) : apiRequest('GET', '/api/storage/isos', null, { signal }),
    ]);

    if (signal.aborted) return;

    let firstError = null;

    if (poolsRes.status === 'fulfilled') {
      const pools = Array.isArray(poolsRes.value) ? poolsRes.value : [];
      appState.pools = pools;
      appState.setCached('pools', pools, 3500);
      renderStoragePools(document.getElementById('storage-list'), pools);
    } else if (!isAbortError(poolsRes.reason)) {
      firstError = firstError || poolsRes.reason;
    }

    if (isosRes.status === 'fulfilled') {
      const isos = Array.isArray(isosRes.value) ? isosRes.value : [];
      appState.isos = isos;
      appState.setCached('isos', isos, 3500);
      renderISOList(document.getElementById('iso-list'), isos);
    } else if (!isAbortError(isosRes.reason)) {
      firstError = firstError || isosRes.reason;
    }

    if (firstError && !silent) {
      showToast(getErrorMessage(firstError), 'error');
    }
  } finally {
    appState.endViewLoad('storage', signal);
  }
}

/**
 * Load Network interfaces & Linux bridges concurrently using `Promise.allSettled` + `AbortSignal`.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function loadNetwork({ force = false, silent = false } = {}) {
  const signal = appState.beginViewLoad('network');
  try {
    const cachedIfaces = !force ? appState.getCached('interfaces') : null;
    const cachedBridges = !force ? appState.getCached('bridges') : null;

    const [ifacesRes, bridgesRes] = await Promise.allSettled([
      cachedIfaces
        ? Promise.resolve(cachedIfaces)
        : apiRequest('GET', '/api/network/interfaces', null, { signal }),
      cachedBridges
        ? Promise.resolve(cachedBridges)
        : apiRequest('GET', '/api/network/bridges', null, { signal }),
    ]);

    if (signal.aborted) return;

    let firstError = null;

    if (ifacesRes.status === 'fulfilled') {
      const ifaces = Array.isArray(ifacesRes.value) ? ifacesRes.value : [];
      appState.interfaces = ifaces;
      appState.setCached('interfaces', ifaces, 3500);
      renderInterfacesTable(document.getElementById('interfaces-list'), ifaces);
    } else if (!isAbortError(ifacesRes.reason)) {
      firstError = firstError || ifacesRes.reason;
    }

    if (bridgesRes.status === 'fulfilled') {
      const bridges = Array.isArray(bridgesRes.value) ? bridgesRes.value : [];
      appState.bridges = bridges;
      appState.setCached('bridges', bridges, 3500);
      renderBridgesTable(document.getElementById('bridges-list'), bridges);
    } else if (!isAbortError(bridgesRes.reason)) {
      firstError = firstError || bridgesRes.reason;
    }

    if (firstError && !silent) {
      showToast(`${t('err_loading_net')}: ${getErrorMessage(firstError)}`, 'error');
    }
  } finally {
    appState.endViewLoad('network', signal);
  }
}

/**
 * Refresh the currently visible view.
 * @param {{ force?: boolean, silent?: boolean }} [options]
 * @returns {Promise<void>}
 */
async function refreshCurrentView(options = {}) {
  switch (appState.currentView) {
    case 'dashboard':
      await loadDashboard(options);
      break;
    case 'vms':
      await loadVMs(options);
      break;
    case 'containers':
      await loadContainers(options);
      break;
    case 'storage':
      await loadStorage(options);
      break;
    case 'network':
      await loadNetwork(options);
      break;
  }
}

/**
 * Re-render the active view synchronously from cached state (e.g. after language switch).
 * @returns {void}
 */
function rerenderCurrentViewFromState() {
  updateHostBadge(appState.nodeStats);
  switch (appState.currentView) {
    case 'dashboard':
      renderSummaryStrip(
        document.getElementById('summary-strip'),
        appState.nodeStats,
        appState.vms,
        appState.containers
      );
      renderNodeStats(document.getElementById('node-stats'), appState.nodeStats);
      renderVMTable(document.getElementById('vm-table-container'), appState.vms, 'no_vms');
      break;
    case 'vms':
      renderFilteredVMs();
      break;
    case 'containers':
      renderContainersList(document.getElementById('containers-list'), appState.containers);
      break;
    case 'storage':
      renderStoragePools(document.getElementById('storage-list'), appState.pools);
      renderISOList(document.getElementById('iso-list'), appState.isos);
      break;
    case 'network':
      renderInterfacesTable(document.getElementById('interfaces-list'), appState.interfaces);
      renderBridgesTable(document.getElementById('bridges-list'), appState.bridges);
      break;
  }
}

/**
 * Switch active view and trigger view data loading.
 * @param {string} viewName
 * @returns {Promise<void>}
 */
async function switchView(viewName) {
  /** @type {Set<string>} */
  const allowed = new Set(['dashboard', 'vms', 'containers', 'storage', 'network']);
  const target = allowed.has(viewName) ? /** @type {import('./js/state.js').ViewName} */ (viewName) : 'dashboard';
  setActiveViewDOM(target);
  await refreshCurrentView({ force: false });
}

/**
 * Apply a VM resource preset inside `#modal-create-vm`.
 * @param {VMPresetName} presetName
 * @returns {void}
 */
function applyVMPreset(presetName) {
  const preset = VM_PRESETS[presetName];
  if (!preset) return;

  const memInput = document.getElementById('new-mem');
  const coresInput = document.getElementById('new-cores');
  const diskInput = document.getElementById('new-disk');

  if (memInput instanceof HTMLInputElement) memInput.value = String(preset.memory_mb);
  if (coresInput instanceof HTMLInputElement) coresInput.value = String(preset.cores);
  if (diskInput instanceof HTMLInputElement) diskInput.value = String(preset.disk_gb);

  document.querySelectorAll('[data-vm-preset]').forEach((btn) => {
    if (btn instanceof HTMLElement) {
      const isSelected = btn.dataset.vmPreset === presetName;
      btn.classList.toggle('active', isSelected);
      btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false');
    }
  });
}

/**
 * Suggest the next unused VMID/CTID >= baseId.
 * @param {Array<Record<string, any>>} items
 * @param {string} idKey
 * @param {number} baseId
 * @returns {number}
 */
function suggestNextId(items, idKey, baseId) {
  const used = new Set(items.map((item) => Number(item[idKey])).filter((n) => Number.isInteger(n)));
  let candidate = baseId;
  while (used.has(candidate)) {
    candidate += 1;
  }
  return candidate;
}

/**
 * Open Create VM modal after loading available ISOs and bridges concurrently.
 * @returns {Promise<void>}
 */
async function openCreateVMModal() {
  const [isosRes, bridgesRes] = await Promise.allSettled([
    apiRequest('GET', '/api/storage/isos'),
    apiRequest('GET', '/api/network/bridges'),
  ]);

  const isos = isosRes.status === 'fulfilled' && Array.isArray(isosRes.value) ? isosRes.value : appState.isos;
  const bridges =
    bridgesRes.status === 'fulfilled' && Array.isArray(bridgesRes.value)
      ? bridgesRes.value
      : appState.bridges;

  const vmidInput = document.getElementById('new-vmid');
  if (vmidInput instanceof HTMLInputElement) {
    vmidInput.value = String(suggestNextId(appState.vms, 'vmid', 100));
  }
  const nameInput = document.getElementById('new-name');
  if (nameInput instanceof HTMLInputElement) {
    nameInput.value = '';
  }

  populateISOSelect(
    /** @type {HTMLSelectElement | null} */ (document.getElementById('new-iso-select')),
    isos
  );
  populateBridgeSelect(
    /** @type {HTMLSelectElement | null} */ (document.getElementById('new-bridge-select')),
    bridges,
    'lulzbr0'
  );

  openModal('modal-create-vm');
}

/**
 * Create a virtual disk and VM; rolls back disk on VM creation failure.
 * @param {HTMLButtonElement | null} submitBtn
 * @returns {Promise<void>}
 */
async function handleCreateVM(submitBtn) {
  const vmidInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-vmid'));
  const nameInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-name'));
  const memInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-mem'));
  const coresInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-cores'));
  const diskInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-disk'));
  const biosSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-bios'));
  const machineSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-machine'));
  const cpuSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-cpu-type'));
  const bridgeSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-bridge-select'));
  const isoSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-iso-select'));
  const onbootCheck = /** @type {HTMLInputElement | null} */ (document.getElementById('new-onboot'));

  /** @type {Record<string, unknown>} */
  let clean;
  try {
    clean = validateVMCreatePayload({
      vmid: Number(vmidInput?.value),
      name: nameInput?.value || '',
      memory_mb: Number(memInput?.value),
      cores: Number(coresInput?.value),
      disk_gb: Number(diskInput?.value),
      bios: biosSelect?.value || 'seabios',
      machine: machineSelect?.value || 'q35',
      cpu_type: cpuSelect?.value || 'host',
      bridge: bridgeSelect?.value || 'lulzbr0',
      cdrom: isoSelect?.value || null,
      onboot: Boolean(onbootCheck?.checked),
    });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    return;
  }

  const vmid = Number(clean.vmid);
  const diskGb = Number(clean.disk_gb || 10);
  const bridge = String(clean.bridge || 'lulzbr0');
  const filename = `vm-${vmid}-disk-0.qcow2`;
  let diskCreated = false;

  setButtonLoading(submitBtn, true, t('creating'));
  try {
    await apiRequest('POST', '/api/storage/create-disk', {
      pool_id: 'local',
      filename,
      size_gb: diskGb,
      format: 'qcow2',
    });
    diskCreated = true;

    await apiRequest('POST', '/api/vms/', {
      ...clean,
      disks: [
        {
          id: 'scsi0',
          bus: 'virtio',
          storage: 'local',
          file: filename,
          size_gb: diskGb,
          cache: 'none',
          aio: 'io_uring',
        },
      ],
      nics: [
        {
          id: 'net0',
          model: 'virtio',
          bridge,
          mac: '',
          vlan: 0,
        },
      ],
    });

    appState.invalidateCache('vms');
    appState.invalidateCache('pools');
    showToast(t('vm_created', { vmid }), 'success');
    closeModal('modal-create-vm');
    await refreshCurrentView({ force: true });
  } catch (err) {
    if (diskCreated) {
      try {
        await apiRequest('DELETE', `/api/storage/local/${encodeURIComponent(filename)}`);
        showToast(`${getErrorMessage(err)} — ${t('vm_rollback_disk', { filename })}`, 'warning');
      } catch {
        showToast(`${getErrorMessage(err)} — ${t('vm_rollback_failed', { filename })}`, 'error');
      }
    } else {
      showToast(getErrorMessage(err), 'error');
    }
  } finally {
    setButtonLoading(submitBtn, false);
  }
}

/**
 * Open Edit VM modal populated with VM details and ISO list.
 * @param {number} vmid
 * @returns {Promise<void>}
 */
async function openEditVMModal(vmid) {
  const [vmRes, isosRes] = await Promise.allSettled([
    apiRequest('GET', `/api/vms/${vmid}`),
    apiRequest('GET', '/api/storage/isos'),
  ]);

  if (vmRes.status !== 'fulfilled' || !vmRes.value) {
    const err = vmRes.status === 'rejected' ? vmRes.reason : new Error(t('error_generic'));
    showToast(getErrorMessage(err), 'error');
    return;
  }

  const vm = vmRes.value;
  const isos = isosRes.status === 'fulfilled' && Array.isArray(isosRes.value) ? isosRes.value : appState.isos;

  const editId = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-vmid'));
  const editName = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-name'));
  const editMem = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-mem'));
  const editCores = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-cores'));
  const editOnboot = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-onboot'));
  const editIso = /** @type {HTMLSelectElement | null} */ (document.getElementById('edit-iso-select'));

  if (editId) editId.value = String(vm.vmid ?? vmid);
  if (editName) editName.value = String(vm.name ?? vm.vm?.name ?? '');
  if (editMem) editMem.value = String(vm.memory_mb ?? vm.hardware?.memory_mb ?? 512);
  if (editCores) editCores.value = String(vm.cores ?? vm.hardware?.cores ?? 1);
  if (editOnboot) editOnboot.checked = Boolean(vm.onboot ?? vm.options?.onboot ?? false);

  const currentCdrom = String(vm.cdrom ?? vm.boot?.cdrom ?? '');
  populateISOSelect(editIso, isos, currentCdrom);

  openModal('modal-edit-vm');
}

/**
 * Save VM edits via `PUT /api/vms/{vmid}`.
 * @param {HTMLButtonElement | null} submitBtn
 * @returns {Promise<void>}
 */
async function handleUpdateVM(submitBtn) {
  const editId = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-vmid'));
  const editName = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-name'));
  const editMem = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-mem'));
  const editCores = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-cores'));
  const editIso = /** @type {HTMLSelectElement | null} */ (document.getElementById('edit-iso-select'));
  const editOnboot = /** @type {HTMLInputElement | null} */ (document.getElementById('edit-onboot'));

  const vmid = Number(editId?.value);
  /** @type {Record<string, unknown>} */
  let clean;
  try {
    clean = validateVMUpdatePayload({
      name: editName?.value || '',
      memory_mb: Number(editMem?.value),
      cores: Number(editCores?.value),
      cdrom: editIso?.value || '',
      onboot: Boolean(editOnboot?.checked),
    });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    return;
  }

  setButtonLoading(submitBtn, true, t('saving'));
  try {
    await apiRequest('PUT', `/api/vms/${vmid}`, clean);
    appState.invalidateCache('vms');
    showToast(t('vm_updated', { vmid }), 'success');
    closeModal('modal-edit-vm');
    await refreshCurrentView({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
  } finally {
    setButtonLoading(submitBtn, false);
  }
}

/**
 * Execute VM action (`start` | `stop` | `reset` | `console` | `edit` | `delete`).
 * @param {HTMLButtonElement} btn
 * @param {number} vmid
 * @param {string} action
 * @param {string} [vmName]
 * @returns {Promise<void>}
 */
async function handleVMAction(btn, vmid, action, vmName = '') {
  if (action === 'edit') {
    await openEditVMModal(vmid);
    return;
  }
  if (action === 'console') {
    await openConsoleModal(vmid, vmName || `VM ${vmid}`);
    return;
  }
  if (action === 'delete') {
    const confirmed = await confirmAction({
      title: t('confirm_delete_vm_title'),
      message: t('confirm_delete_vm_msg', { vmid, name: vmName || `VM ${vmid}` }),
    });
    if (!confirmed) return;

    setButtonLoading(btn, true, t('deleting'));
    try {
      await apiRequest('DELETE', `/api/vms/${vmid}`);
      appState.invalidateCache('vms');
      showToast(t('vm_deleted', { vmid }), 'success');
      await refreshCurrentView({ force: true });
    } catch (err) {
      showToast(getErrorMessage(err), 'error');
      setButtonLoading(btn, false);
    }
    return;
  }

  if (action === 'start' || action === 'stop' || action === 'reset') {
    const loadingKey =
      action === 'start' ? 'starting' : action === 'stop' ? 'stopping' : 'resetting';
    setButtonLoading(btn, true, t(loadingKey));
    try {
      await apiRequest('POST', `/api/vms/${vmid}/${action}`);
      appState.invalidateCache('vms');
      showToast(t('vm_action_ok', { vmid, action: t(`action_${action}`) }), 'success');
      await refreshCurrentView({ force: true });
    } catch (err) {
      showToast(getErrorMessage(err), 'error');
      setButtonLoading(btn, false);
    }
  }
}

/**
 * Open VNC Console modal and initialize noVNC RFB session safely.
 * @param {number} vmid
 * @param {string} name
 * @returns {Promise<void>}
 */
async function openConsoleModal(vmid, name) {
  appState.disconnectActiveRFB();

  const titleEl = document.getElementById('console-title');
  if (titleEl) {
    titleEl.textContent = `${t('action_console')}: ${name} (ID: ${vmid})`;
  }

  const container = document.getElementById('noVNC_container');
  renderConsoleStatus(container, { type: 'loading', message: t('vnc_loading') });
  openModal('modal-console');

  if (!container) return;

  /** @type {any} */
  let RFBClass;
  try {
    const mod = await import(NOVNC_MODULE_URL);
    RFBClass = mod.default;
  } catch (err) {
    renderConsoleStatus(container, {
      type: 'error',
      message: t('vnc_load_error'),
      detail: getErrorMessage(err),
    });
    showToast(t('vnc_load_error'), 'error');
    return;
  }

  // Abort connection if user closed the modal while module was loading
  const modal = document.getElementById('modal-console');
  if (!modal || modal.classList.contains('is-hidden')) {
    return;
  }

  const protocol = window.location.protocol === 'https:' ? 'wss' : 'ws';
  const wsUrl = `${protocol}://${window.location.host}/api/vms/${vmid}/vnc`;
  const token = getApiToken();

  try {
    // Clear spinner placeholder before mounting noVNC canvas
    renderConsoleStatus(container, { type: 'info', message: '' });
    while (container.firstChild) {
      container.removeChild(container.firstChild);
    }

    const rfbOptions = token
      ? { wsProtocols: ['binary', `bearer.${token}`] }
      : { wsProtocols: ['binary'] };
    const rfb = new RFBClass(container, wsUrl, rfbOptions);
    rfb.scaleViewport = true;
    rfb.resizeSession = true;

    rfb.addEventListener('connect', () => {
      showToast(`${t('vnc_connected')}: ${name}`, 'success');
    });

    rfb.addEventListener('disconnect', () => {
      if (modal && !modal.classList.contains('is-hidden')) {
        renderConsoleStatus(container, {
          type: 'disconnected',
          message: t('vnc_disconnected'),
        });
      }
      if (appState.activeRFB === rfb) {
        appState.activeRFB = null;
      }
    });

    appState.setActiveRFB(rfb);
  } catch (err) {
    renderConsoleStatus(container, {
      type: 'error',
      message: t('vnc_error'),
      detail: getErrorMessage(err),
    });
    showToast(`${t('vnc_error')}: ${getErrorMessage(err)}`, 'error');
  }
}

/**
 * Open Create Container modal with current bridge options.
 * @returns {Promise<void>}
 */
async function openCreateContainerModal() {
  let bridges = appState.bridges;
  try {
    const fetched = await apiRequest('GET', '/api/network/bridges');
    if (Array.isArray(fetched)) {
      bridges = fetched;
      appState.bridges = fetched;
    }
  } catch {
    // Fallback to cached bridges
  }

  const ctidInput = document.getElementById('new-ctid');
  if (ctidInput instanceof HTMLInputElement) {
    ctidInput.value = String(suggestNextId(appState.containers, 'ctid', 200));
  }
  const nameInput = document.getElementById('new-ct-name');
  if (nameInput instanceof HTMLInputElement) {
    nameInput.value = '';
  }

  populateBridgeSelect(
    /** @type {HTMLSelectElement | null} */ (document.getElementById('new-ct-bridge')),
    bridges,
    'lulzbr0'
  );

  openModal('modal-create-ct');
}

/**
 * Create a new LXC container via `POST /api/containers/`.
 * @param {HTMLButtonElement | null} submitBtn
 * @returns {Promise<void>}
 */
async function handleCreateContainer(submitBtn) {
  const ctidInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ctid'));
  const nameInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-name'));
  const tplInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-template'));
  const memInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-mem'));
  const coresInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-cores'));
  const rootfsInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-rootfs'));
  const bridgeSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-ct-bridge'));
  const ipInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-ip'));
  const unprivCheck = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-unprivileged'));
  const autoCheck = /** @type {HTMLInputElement | null} */ (document.getElementById('new-ct-autostart'));

  /** @type {Record<string, unknown>} */
  let clean;
  try {
    clean = validateContainerCreatePayload({
      ctid: Number(ctidInput?.value),
      name: nameInput?.value || '',
      template: tplInput?.value || 'alpine-3.20',
      memory_mb: Number(memInput?.value),
      cores: Number(coresInput?.value),
      rootfs_gb: Number(rootfsInput?.value),
      bridge: bridgeSelect?.value || 'lulzbr0',
      ip_cidr: ipInput?.value || 'dhcp',
      unprivileged: Boolean(unprivCheck?.checked ?? true),
      autostart: Boolean(autoCheck?.checked),
    });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    return;
  }

  setButtonLoading(submitBtn, true, t('creating'));
  try {
    await apiRequest('POST', '/api/containers/', clean);
    appState.invalidateCache('containers');
    showToast(t('ct_created', { ctid: String(clean.ctid) }), 'success');
    closeModal('modal-create-ct');
    await refreshCurrentView({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
  } finally {
    setButtonLoading(submitBtn, false);
  }
}

/**
 * Execute LXC container action (`start` | `stop` | `delete`).
 * @param {HTMLButtonElement} btn
 * @param {number} ctid
 * @param {string} action
 * @param {string} [ctName]
 * @returns {Promise<void>}
 */
async function handleContainerAction(btn, ctid, action, ctName = '') {
  if (action === 'delete') {
    const confirmed = await confirmAction({
      title: t('confirm_delete_ct_title'),
      message: t('confirm_delete_ct_msg', { ctid, name: ctName || `CT ${ctid}` }),
    });
    if (!confirmed) return;

    setButtonLoading(btn, true, t('deleting'));
    try {
      await apiRequest('DELETE', `/api/containers/${ctid}`);
      appState.invalidateCache('containers');
      showToast(t('ct_deleted', { ctid }), 'success');
      await refreshCurrentView({ force: true });
    } catch (err) {
      showToast(getErrorMessage(err), 'error');
      setButtonLoading(btn, false);
    }
    return;
  }

  if (action === 'start' || action === 'stop') {
    setButtonLoading(btn, true, t(action === 'start' ? 'starting' : 'stopping'));
    try {
      await apiRequest('POST', `/api/containers/${ctid}/${action}`);
      appState.invalidateCache('containers');
      showToast(t('ct_action_ok', { ctid, action: t(`action_${action}`) }), 'success');
      await refreshCurrentView({ force: true });
    } catch (err) {
      showToast(getErrorMessage(err), 'error');
      setButtonLoading(btn, false);
    }
  }
}

/**
 * Update selected ISO filename label and pending file reference.
 * @param {File | null} file
 * @returns {void}
 */
function setSelectedISOFile(file) {
  appState.pendingISOFile = file;
  const label = document.getElementById('iso-selected-name');
  if (!label) return;
  if (file) {
    label.textContent = `${file.name} (${formatFileSize(file.size)})`;
  } else {
    label.textContent = t('no_file_selected');
  }
}

/**
 * Reset upload form and open `#modal-upload-iso`.
 * @returns {void}
 */
function openUploadISOModal() {
  const fileInput = document.getElementById('iso-file');
  if (fileInput instanceof HTMLInputElement) {
    fileInput.value = '';
  }
  setSelectedISOFile(null);

  const track = document.getElementById('upload-progress');
  const bar = document.getElementById('upload-progress-bar');
  if (track) track.classList.add('is-hidden');
  if (bar instanceof HTMLProgressElement) bar.value = 0;

  openModal('modal-upload-iso');
}

/**
 * Validate and upload the selected ISO file with progress bar updates.
 * @param {HTMLButtonElement | null} uploadBtn
 * @returns {Promise<void>}
 */
async function handleUploadISO(uploadBtn) {
  const fileInput = /** @type {HTMLInputElement | null} */ (document.getElementById('iso-file'));
  const file = fileInput?.files?.[0] || appState.pendingISOFile;

  try {
    validateISOFile(file);
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    return;
  }

  if (!file) return;

  const track = document.getElementById('upload-progress');
  const bar = document.getElementById('upload-progress-bar');
  if (track) track.classList.remove('is-hidden');
  if (bar instanceof HTMLProgressElement) bar.value = 0;

  setButtonLoading(uploadBtn, true, t('uploading'));
  try {
    await uploadISOFile(file, {
      onProgress: (percent) => {
        if (bar instanceof HTMLProgressElement) {
          bar.value = percent;
        }
      },
    });
    appState.invalidateCache('isos');
    appState.invalidateCache('pools');
    showToast(t('iso_uploaded', { filename: file.name }), 'success');
    closeModal('modal-upload-iso');
    await loadStorage({ force: true });
  } catch (err) {
    if (!isAbortError(err)) {
      showToast(getErrorMessage(err) || t('upload_failed'), 'error');
    }
  } finally {
    setButtonLoading(uploadBtn, false);
    if (track) track.classList.add('is-hidden');
    if (bar instanceof HTMLProgressElement) bar.value = 0;
  }
}

/**
 * Delete an ISO image after confirmation.
 * @param {HTMLButtonElement} btn
 * @param {string} filename
 * @returns {Promise<void>}
 */
async function handleDeleteISO(btn, filename) {
  const confirmed = await confirmAction({
    title: t('confirm_delete_iso_title'),
    message: t('confirm_delete_iso_msg', { filename }),
  });
  if (!confirmed) return;

  setButtonLoading(btn, true, t('deleting'));
  try {
    const encoded = encodeURIComponent(filename);
    try {
      await apiRequest('DELETE', `/api/storage/isos/${encoded}`);
    } catch (err) {
      if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
        await apiRequest('DELETE', `/api/storage/local/${encoded}`);
      } else {
        throw err;
      }
    }
    appState.invalidateCache('isos');
    appState.invalidateCache('pools');
    showToast(t('iso_deleted', { filename }), 'success');
    await loadStorage({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    setButtonLoading(btn, false);
  }
}

/**
 * Open Create Linux Bridge modal with physical interface port options.
 * @returns {Promise<void>}
 */
async function openCreateBridgeModal() {
  let ifaces = appState.interfaces;
  try {
    const fetched = await apiRequest('GET', '/api/network/interfaces');
    if (Array.isArray(fetched)) {
      ifaces = fetched;
      appState.interfaces = fetched;
    }
  } catch (err) {
    showToast(`${t('err_loading_ifaces')} ${getErrorMessage(err)}`, 'error');
  }

  populateBridgePortsSelect(
    /** @type {HTMLSelectElement | null} */ (document.getElementById('new-bridge-ports')),
    ifaces
  );
  openModal('modal-create-bridge');
}

/**
 * Validate and persist a new Linux bridge via `POST /api/network/bridges`.
 * @param {HTMLButtonElement | null} submitBtn
 * @returns {Promise<void>}
 */
async function handleCreateBridge(submitBtn) {
  const nameInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-bridge-name'));
  const addrInput = /** @type {HTMLInputElement | null} */ (document.getElementById('new-bridge-addr'));
  const portSelect = /** @type {HTMLSelectElement | null} */ (document.getElementById('new-bridge-ports'));

  /** @type {Record<string, unknown>} */
  let bridgeConfig;
  try {
    bridgeConfig = validateBridgePayload({
      name: nameInput?.value || '',
      address: addrInput?.value || null,
      autostart: true,
      interfaces: portSelect?.value ? [portSelect.value] : [],
    });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    return;
  }

  setButtonLoading(submitBtn, true, t('saving'));
  try {
    const existing = await apiRequest('GET', '/api/network/bridges');
    const bridges = Array.isArray(existing) ? [...existing] : [];
    const bridgeName = String(bridgeConfig.name);

    if (bridges.some((b) => String(b.name) === bridgeName)) {
      showToast(t('bridge_duplicate', { name: bridgeName }), 'error');
      return;
    }

    bridges.push(bridgeConfig);
    await apiRequest('POST', '/api/network/bridges', { bridges });

    appState.invalidateCache('bridges');
    showToast(t('bridge_saved'), 'success');
    closeModal('modal-create-bridge');
    await loadNetwork({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
  } finally {
    setButtonLoading(submitBtn, false);
  }
}

/**
 * Delete a Linux bridge after confirmation.
 * @param {HTMLButtonElement} btn
 * @param {string} bridgeName
 * @returns {Promise<void>}
 */
async function handleDeleteBridge(btn, bridgeName) {
  const confirmed = await confirmAction({
    title: t('confirm_delete_bridge_title'),
    message: t('confirm_delete_bridge_msg', { name: bridgeName }),
  });
  if (!confirmed) return;

  setButtonLoading(btn, true, t('deleting'));
  try {
    await apiRequest('DELETE', `/api/network/bridges/${encodeURIComponent(bridgeName)}`);
    appState.invalidateCache('bridges');
    showToast(t('bridge_deleted', { name: bridgeName }), 'success');
    await loadNetwork({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
    setButtonLoading(btn, false);
  }
}

/**
 * Apply pending Linux bridge configuration live via `POST /api/network/apply`.
 * @param {HTMLButtonElement | null} applyBtn
 * @returns {Promise<void>}
 */
async function handleApplyNetwork(applyBtn) {
  setButtonLoading(applyBtn, true, t('applying'));
  try {
    await apiRequest('POST', '/api/network/apply');
    appState.invalidateCache('interfaces');
    appState.invalidateCache('bridges');
    showToast(t('net_applied'), 'success');
    await loadNetwork({ force: true });
  } catch (err) {
    showToast(getErrorMessage(err), 'error');
  } finally {
    setButtonLoading(applyBtn, false);
  }
}

/**
 * Sync auto-refresh button visual state (`aria-pressed` and `.is-paused`).
 * @returns {void}
 */
function syncAutoRefreshUI() {
  const btn = document.getElementById('btn-toggle-autorefresh');
  const dot = document.getElementById('autorefresh-dot');
  const enabled = appState.autoRefreshEnabled;

  if (btn) {
    btn.setAttribute('aria-pressed', enabled ? 'true' : 'false');
    btn.title = enabled ? t('autorefresh_on') : t('autorefresh_off');
  }
  if (dot) {
    dot.classList.toggle('is-paused', !enabled);
  }
}

/**
 * Bind drag-and-drop and click/keyboard behavior for `#iso-dropzone`.
 * @returns {void}
 */
function setupISODropzone() {
  const dropzone = document.getElementById('iso-dropzone');
  const fileInput = document.getElementById('iso-file');
  if (!dropzone) return;

  dropzone.addEventListener('click', (event) => {
    if (event.target === fileInput) return;
    if (fileInput instanceof HTMLInputElement) {
      fileInput.click();
    }
  });

  dropzone.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      if (fileInput instanceof HTMLInputElement) {
        fileInput.click();
      }
    }
  });

  dropzone.addEventListener('dragenter', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault();
    dropzone.classList.add('is-dragover');
  });

  dropzone.addEventListener('dragleave', (event) => {
    if (event.target === dropzone) {
      dropzone.classList.remove('is-dragover');
    }
  });

  dropzone.addEventListener('drop', (event) => {
    event.preventDefault();
    dropzone.classList.remove('is-dragover');

    const files = event.dataTransfer?.files;
    if (!files || files.length === 0) return;

    const droppedFile = files[0];
    if (fileInput instanceof HTMLInputElement && typeof DataTransfer !== 'undefined') {
      try {
        const transfer = new DataTransfer();
        transfer.items.add(droppedFile);
        fileInput.files = transfer.files;
      } catch {
        // Some environments disallow programmatic assignment to input.files; pendingISOFile still holds it
      }
    }
    setSelectedISOFile(droppedFile);
  });
}

/**
 * Register global delegated event listeners on `document`.
 * @returns {void}
 */
function registerGlobalListeners() {
  document.addEventListener('click', (event) => {
    const target = event.target;
    if (!(target instanceof Element)) return;

    // 1. Toast dismiss
    const toastClose = target.closest('[data-dismiss-toast]');
    if (toastClose) {
      toastClose.closest('.toast')?.remove();
      return;
    }

    // 2. Modal close buttons
    const closeBtn = target.closest('[data-close-modal]');
    if (closeBtn instanceof HTMLElement) {
      const modalId = closeBtn.dataset.closeModal;
      if (modalId) closeModal(modalId);
      return;
    }

    // 3. Backdrop click closes open modal
    if (target.classList.contains('modal') && target.id) {
      closeModal(target.id);
      return;
    }

    // 4. Sidebar navigation
    const navItem = target.closest('.nav-item[data-view]');
    if (navItem instanceof HTMLElement) {
      event.preventDefault();
      const view = navItem.dataset.view;
      if (view) void switchView(view);
      return;
    }

    // 5. Language selector
    const langBtn = target.closest('#lang-selector button[data-lang]');
    if (langBtn instanceof HTMLElement) {
      const lang = langBtn.dataset.lang;
      if (lang) {
        setLang(lang);
        void refreshAuthStatus();
        rerenderCurrentViewFromState();
      }
      return;
    }

    // 6. VM preset buttons
    const presetBtn = target.closest('[data-vm-preset]');
    if (presetBtn instanceof HTMLElement) {
      const preset = presetBtn.dataset.vmPreset;
      if (preset === 'nano' || preset === 'standard' || preset === 'compute') {
        applyVMPreset(preset);
      }
      return;
    }

    // 7. VM status filter pills
    const filterBtn = target.closest('#vm-status-filters button[data-status-filter]');
    if (filterBtn instanceof HTMLElement) {
      const filter = filterBtn.dataset.statusFilter;
      if (filter === 'all' || filter === 'running' || filter === 'stopped') {
        appState.vmStatusFilter = filter;
        document.querySelectorAll('#vm-status-filters button[data-status-filter]').forEach((elBtn) => {
          if (elBtn instanceof HTMLElement) {
            const active = elBtn.dataset.statusFilter === filter;
            elBtn.classList.toggle('active', active);
            elBtn.setAttribute('aria-pressed', active ? 'true' : 'false');
          }
        });
        renderFilteredVMs();
      }
      return;
    }

    // 8. VM row actions
    const vmActionBtn = target.closest('[data-vm-action][data-vmid]');
    if (vmActionBtn instanceof HTMLButtonElement) {
      const vmid = Number(vmActionBtn.dataset.vmid);
      const action = vmActionBtn.dataset.vmAction || '';
      const vmName = vmActionBtn.dataset.vmName || '';
      if (Number.isInteger(vmid)) {
        void handleVMAction(vmActionBtn, vmid, action, vmName);
      }
      return;
    }

    // 9. Container row actions
    const ctActionBtn = target.closest('[data-ct-action][data-ctid]');
    if (ctActionBtn instanceof HTMLButtonElement) {
      const ctid = Number(ctActionBtn.dataset.ctid);
      const action = ctActionBtn.dataset.ctAction || '';
      const ctName = ctActionBtn.dataset.ctName || '';
      if (Number.isInteger(ctid)) {
        void handleContainerAction(ctActionBtn, ctid, action, ctName);
      }
      return;
    }

    // 10. ISO delete action
    const isoDelBtn = target.closest('[data-iso-delete]');
    if (isoDelBtn instanceof HTMLButtonElement) {
      const filename = isoDelBtn.dataset.isoDelete || '';
      if (filename) void handleDeleteISO(isoDelBtn, filename);
      return;
    }

    // 11. Bridge delete action
    const bridgeDelBtn = target.closest('[data-bridge-delete]');
    if (bridgeDelBtn instanceof HTMLButtonElement) {
      const bridgeName = bridgeDelBtn.dataset.bridgeDelete || '';
      if (bridgeName) void handleDeleteBridge(bridgeDelBtn, bridgeName);
      return;
    }

    // 12. Named static controls
    const actionTarget = target.closest('button');
    if (!(actionTarget instanceof HTMLButtonElement)) return;

    switch (actionTarget.id) {
      case 'btn-close-community-banner':
        document.getElementById('community-banner')?.classList.add('is-hidden');
        break;
      case 'btn-auth-settings':
        openAuthModal(false);
        break;
      case 'btn-save-auth': {
        const keyInput = document.getElementById('auth-api-key');
        const tokenVal = keyInput instanceof HTMLInputElement ? keyInput.value : '';
        try {
          setApiToken(tokenVal);
          showToast(t(tokenVal.trim() ? 'auth_saved' : 'auth_cleared'), 'success');
          closeModal('modal-auth');
          appState.invalidateCache();
          void refreshAuthStatus();
          void refreshCurrentView({ force: true });
        } catch (err) {
          showToast(getErrorMessage(err), 'error');
        }
        break;
      }
      case 'btn-clear-auth': {
        clearApiToken();
        const keyInput = document.getElementById('auth-api-key');
        if (keyInput instanceof HTMLInputElement) keyInput.value = '';
        showToast(t('auth_cleared'), 'info');
        closeModal('modal-auth');
        appState.invalidateCache();
        void refreshAuthStatus();
        break;
      }
      case 'btn-toggle-autorefresh':
        appState.toggleAutoRefresh();
        syncAutoRefreshUI();
        break;
      case 'btn-refresh-view':
        appState.invalidateCache();
        void refreshCurrentView({ force: true });
        break;
      case 'btn-show-create-vm':
        void openCreateVMModal();
        break;
      case 'btn-confirm-create-vm':
        void handleCreateVM(actionTarget);
        break;
      case 'btn-confirm-edit-vm':
        void handleUpdateVM(actionTarget);
        break;
      case 'btn-show-create-ct':
        void openCreateContainerModal();
        break;
      case 'btn-confirm-create-ct':
        void handleCreateContainer(actionTarget);
        break;
      case 'btn-show-upload-iso':
        openUploadISOModal();
        break;
      case 'btn-do-upload':
        void handleUploadISO(actionTarget);
        break;
      case 'btn-show-create-bridge':
        void openCreateBridgeModal();
        break;
      case 'btn-confirm-create-bridge':
        void handleCreateBridge(actionTarget);
        break;
      case 'btn-apply-network':
        void handleApplyNetwork(actionTarget);
        break;
      case 'btn-confirm-accept':
        resolveConfirmModal(true);
        break;
      case 'btn-cancel-confirm':
        resolveConfirmModal(false);
        break;
    }
  });

  // Live VM search input without re-fetching backend
  document.addEventListener('input', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'vm-search-input') {
      appState.vmSearch = target.value;
      renderFilteredVMs();
    }
  });

  // ISO file input selection change
  document.addEventListener('change', (event) => {
    const target = event.target;
    if (target instanceof HTMLInputElement && target.id === 'iso-file') {
      setSelectedISOFile(target.files?.[0] || null);
    }
  });

  // Escape closes the topmost open modal
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    const openModals = Array.from(document.querySelectorAll('.modal:not(.is-hidden)'));
    const topModal = openModals[openModals.length - 1];
    if (topModal && topModal.id) {
      closeModal(topModal.id);
    }
  });

  setupISODropzone();
}

/**
 * Bootstrap application state, auth indicator, views, and 5s auto-refresh loop.
 * @returns {Promise<void>}
 */
async function initApp() {
  setUnauthorizedHandler(() => {
    void refreshAuthStatus();
    showToast(t('auth_required_prompt'), 'warning');
    openAuthModal(true);
  });

  applyTranslations();
  syncAutoRefreshUI();
  registerGlobalListeners();

  await refreshAuthStatus();
  await switchView('dashboard');

  appState.startAutoRefresh(async () => {
    await refreshCurrentView({ force: true, silent: true });
  });
}

window.addEventListener('error', (event) => {
  if (event.error && isAbortError(event.error)) return;
  showToast(event.message || t('error_generic'), 'error');
});

window.addEventListener('unhandledrejection', (event) => {
  if (isAbortError(event.reason)) {
    event.preventDefault();
    return;
  }
  if (event.reason instanceof ApiError && event.reason.status === 401) {
    return;
  }
  showToast(getErrorMessage(event.reason), 'error');
});

window.addEventListener('DOMContentLoaded', () => {
  void initApp();
});
