// @ts-check

/**
 * Internationalization (i18n) catalog and DOM translation utilities.
 */

const LANG_STORAGE_KEY = 'lulzvm_lang';

/** @typedef {'en' | 'es'} SupportedLang */

/**
 * Complete translation dictionaries for English and Spanish.
 * @type {Record<SupportedLang, Record<string, string>>}
 */
export const LANGS = {
  en: {
    dashboard: 'Dashboard',
    vms: 'Virtual Machines',
    containers: 'Containers',
    storage: 'Storage',
    network: 'Network',
    node_overview: 'Node Overview',
    view_dashboard: 'Dashboard',
    view_vms: 'Virtual Machines',
    view_containers: 'Containers',
    view_storage: 'Storage',
    view_network: 'Network',
    host_label: 'Host',
    auto_refresh: 'Auto-refresh',
    autorefresh_on: 'Auto-refresh 5s',
    autorefresh_off: 'Auto-refresh paused',
    refresh: 'Refresh',
    community_msg: 'lulzVM is open source — feel free to contribute, modify and improve it. Together we build something powerful.',
    community_link: 'Contribute on GitHub',

    // Auth
    auth_mode_lan: 'LAN Mode (CSRF)',
    auth_configured: 'API Key Active',
    auth_not_configured: 'API Key Required',
    auth_title: 'API Authentication',
    auth_settings_title: 'API Authentication',
    auth_api_key: 'API Key',
    auth_api_key_label: 'API Key (X-API-Key)',
    auth_api_key_ph: 'Enter node API key...',
    auth_save: 'Save Key',
    auth_clear: 'Clear Key',
    auth_saved: 'API key saved for this session.',
    auth_cleared: 'API key cleared.',
    auth_required_prompt: 'Authentication required. Please configure your API key.',

    // Dashboard & Node telemetry
    summary_vms_running: 'Running VMs',
    summary_vms_total: 'Total VMs',
    summary_cts_running: 'Running CTs',
    summary_cts_total: 'Total CTs',
    summary_cpu: 'CPU Load',
    summary_memory: 'Memory Used',
    summary_disk: 'Root Disk',
    stat_cpu: 'CPU',
    stat_memory: 'Memory',
    stat_disk: 'Root Storage',
    stat_hypervisor: 'Hypervisor',
    stat_uptime: 'Uptime',
    stat_load: 'Load Avg',
    cores_label: 'cores',
    kvm_available: 'KVM Ready',
    kvm_unavailable: 'Software TCG',
    mode_dev_simulated: 'Dev Simulated',

    // VMs
    create_vm: 'Create VM',
    create_vm_title: 'Create Virtual Machine',
    edit_vm_title: 'Edit Virtual Machine',
    vm_id: 'VM ID',
    name: 'Name',
    memory: 'Memory (MB)',
    cores: 'CPU Cores',
    disk: 'Disk (GB)',
    iso_opt: 'ISO (optional)',
    iso_none: 'None',
    boot_on_start: 'Boot on Start',
    bios: 'BIOS / Firmware',
    machine: 'Machine Type',
    cpu_type: 'CPU Model',
    bridge: 'Network Bridge',
    vm_preset: 'Quick Preset',
    preset_nano: 'Nano',
    preset_standard: 'Standard',
    preset_compute: 'Compute',
    search_vms: 'Search VMs by name or ID...',
    vm_search_ph: 'Search by ID or name...',
    filter_all: 'All',
    filter_running: 'Running',
    filter_stopped: 'Stopped',
    tbl_vmid: 'VMID',
    tbl_name: 'Name',
    tbl_status: 'Status',
    tbl_memory: 'Memory',
    tbl_cores: 'Cores',
    tbl_firmware: 'Firmware',
    tbl_actions: 'Actions',
    status_running: 'running',
    status_stopped: 'stopped',
    status_paused: 'paused',
    status_error: 'error',
    status_frozen: 'frozen',
    action_start: 'Start',
    action_stop: 'Stop',
    action_reset: 'Reset',
    action_console: 'Console',
    action_edit: 'Edit',
    action_delete: 'Delete',
    no_vms: 'No virtual machines yet. Create one to get started.',
    no_vms_filtered: 'No virtual machines match the current filter.',
    vm_created: 'VM {vmid} created successfully.',
    vm_updated: 'VM {vmid} updated successfully.',
    vm_deleted: 'VM {vmid} deleted successfully.',
    vm_action_ok: 'VM {vmid}: {action} command completed.',
    vm_rollback_disk: 'VM creation failed; orphaned disk {filename} was rolled back.',
    vm_rollback_failed: 'VM creation failed and disk rollback failed for {filename}.',
    confirm_delete_vm_title: 'Delete Virtual Machine',
    confirm_delete_vm_msg: 'This will permanently delete VM {name} (ID: {vmid}).',

    // Containers (LXC)
    create_ct: 'Create Container',
    create_ct_title: 'Create LXC Container',
    ct_id: 'Container ID',
    ct_name: 'Name',
    ct_template: 'Template',
    ct_memory: 'Memory (MB)',
    ct_cores: 'CPU Cores',
    ct_rootfs: 'RootFS (GB)',
    ct_bridge: 'Bridge',
    ct_ip: 'IPv4 CIDR / dhcp',
    ct_unprivileged: 'Unprivileged Container',
    ct_autostart: 'Start on Boot',
    tbl_ctid: 'CTID',
    tbl_template: 'Template',
    tbl_ip_bridge: 'Network',
    no_containers: 'No containers yet. Create an LXC container to get started.',
    ct_created: 'Container {ctid} created successfully.',
    ct_deleted: 'Container {ctid} deleted successfully.',
    ct_action_ok: 'Container {ctid}: {action} completed.',
    confirm_delete_ct_title: 'Delete Container',
    confirm_delete_ct_msg: 'This will permanently destroy container {name} (CTID: {ctid}).',

    // Storage & ISOs
    storage_pools: 'Storage Pools',
    upload_iso: 'Upload ISO',
    upload_iso_title: 'Upload ISO Image',
    available_isos: 'Available ISOs',
    iso_select: 'Drag and drop an .iso file here or browse',
    iso_dropzone_hint: 'Drag and drop an .iso image here, or click to browse',
    no_file_selected: 'No file selected',
    iso_no_file: 'No file selected',
    iso_uploaded: 'ISO {filename} uploaded successfully.',
    iso_deleted: 'ISO {filename} deleted successfully.',
    upload_failed: 'Upload failed. Verify ISO format, size, or permissions.',
    no_pools: 'No storage pools configured.',
    no_isos: 'No ISO images available.',
    pool_used: 'used',
    pool_free: 'free',
    pool_total: 'total',
    confirm_delete_iso_title: 'Delete ISO Image',
    confirm_delete_iso_msg: 'Permanently delete ISO image "{filename}"?',

    // Network
    net_config: 'Network Configuration',
    apply_changes: 'Apply Changes',
    phys_ifaces: 'Physical Interfaces',
    linux_bridges: 'Linux Bridges',
    create_bridge: '+ Create Bridge',
    create_bridge_title: 'Create Linux Bridge',
    bridge_name: 'Bridge Name',
    bridge_addr: 'CIDR Address (optional)',
    bridge_port: 'Bridge Port (Physical Interface)',
    bridge_port_none: 'None',
    iface_name: 'Interface',
    iface_status: 'Status',
    iface_ip: 'IP Address',
    iface_speed: 'Speed',
    iface_up: 'UP',
    iface_down: 'DOWN',
    bridge_tbl_name: 'Bridge',
    bridge_tbl_addr: 'Address',
    bridge_tbl_ports: 'Ports',
    bridge_tbl_autostart: 'Autostart',
    bridge_tbl_actions: 'Actions',
    no_ifaces: 'No physical interfaces detected.',
    no_bridges: 'No bridges configured.',
    bridge_saved: 'Bridge saved. Remember to Apply Changes.',
    bridge_duplicate: 'Bridge "{name}" already exists.',
    bridge_deleted: 'Bridge {name} deleted.',
    net_applied: 'Network configuration applied successfully.',
    err_loading_net: 'Error loading network',
    err_loading_ifaces: 'Error loading network interfaces.',
    confirm_delete_bridge_title: 'Delete Linux Bridge',
    confirm_delete_bridge_msg: 'Remove bridge "{name}" from configuration?',

    // Console
    vnc_loading: 'Starting VNC session...',
    vnc_connected: 'VNC connected',
    vnc_disconnected: 'VNC session disconnected.',
    vnc_load_error: 'Could not load noVNC module.',
    vnc_error: 'VNC connection error',

    // Generic actions & states
    cancel: 'Cancel',
    create: 'Create',
    save: 'Save Changes',
    upload: 'Upload',
    close: 'Close',
    clear: 'Clear',
    confirm_action: 'Confirm Action',
    confirm: 'Confirm',
    delete: 'Delete',
    loading: 'Loading...',
    creating: 'Creating...',
    saving: 'Saving...',
    uploading: 'Uploading...',
    deleting: 'Deleting...',
    starting: 'Starting...',
    stopping: 'Stopping...',
    resetting: 'Resetting...',
    applying: 'Applying...',
    yes: 'Yes',
    no: 'No',
    none: 'None',
    error_generic: 'Unexpected error occurred.',
  },
  es: {
    dashboard: 'Panel',
    vms: 'Máquinas Virtuales',
    containers: 'Contenedores',
    storage: 'Almacenamiento',
    network: 'Red',
    node_overview: 'Resumen del Nodo',
    view_dashboard: 'Panel',
    view_vms: 'Máquinas Virtuales',
    view_containers: 'Contenedores',
    view_storage: 'Almacenamiento',
    view_network: 'Red',
    host_label: 'Nodo',
    auto_refresh: 'Auto-refresco',
    autorefresh_on: 'Auto-refresco 5s',
    autorefresh_off: 'Auto-refresco pausado',
    refresh: 'Actualizar',
    community_msg: 'lulzVM es open source — siéntete libre de contribuir, modificar y mejorar. Juntos construimos algo poderoso.',
    community_link: 'Contribuir en GitHub',

    // Auth
    auth_mode_lan: 'Modo LAN (CSRF)',
    auth_configured: 'API Key Activa',
    auth_not_configured: 'Requiere API Key',
    auth_title: 'Autenticación API',
    auth_settings_title: 'Autenticación API',
    auth_api_key: 'Clave API',
    auth_api_key_label: 'Clave API (X-API-Key)',
    auth_api_key_ph: 'Ingresa la API key del nodo...',
    auth_save: 'Guardar Clave',
    auth_clear: 'Borrar Clave',
    auth_saved: 'Clave API guardada para esta sesión.',
    auth_cleared: 'Clave API eliminada.',
    auth_required_prompt: 'Autenticación requerida. Configura tu API key.',

    // Dashboard & Node telemetry
    summary_vms_running: 'VMs Activas',
    summary_vms_total: 'Total VMs',
    summary_cts_running: 'CTs Activos',
    summary_cts_total: 'Total CTs',
    summary_cpu: 'Carga CPU',
    summary_memory: 'Memoria en Uso',
    summary_disk: 'Disco Raíz',
    stat_cpu: 'CPU',
    stat_memory: 'Memoria',
    stat_disk: 'Disco Raíz',
    stat_hypervisor: 'Hipervisor',
    stat_uptime: 'Tiempo Activo',
    stat_load: 'Carga Media',
    cores_label: 'núcleos',
    kvm_available: 'KVM Activo',
    kvm_unavailable: 'Emulación TCG',
    mode_dev_simulated: 'Simulación Dev',

    // VMs
    create_vm: 'Crear VM',
    create_vm_title: 'Crear Máquina Virtual',
    edit_vm_title: 'Editar Máquina Virtual',
    vm_id: 'ID de VM',
    name: 'Nombre',
    memory: 'Memoria (MB)',
    cores: 'Núcleos CPU',
    disk: 'Disco (GB)',
    iso_opt: 'ISO (opcional)',
    iso_none: 'Ninguna',
    boot_on_start: 'Iniciar al arrancar',
    bios: 'BIOS / Firmware',
    machine: 'Tipo de Máquina',
    cpu_type: 'Modelo de CPU',
    bridge: 'Bridge de Red',
    vm_preset: 'Perfil Rápido',
    preset_nano: 'Nano',
    preset_standard: 'Estándar',
    preset_compute: 'Cómputo',
    search_vms: 'Buscar VMs por nombre o ID...',
    vm_search_ph: 'Buscar por ID o nombre...',
    filter_all: 'Todas',
    filter_running: 'Corriendo',
    filter_stopped: 'Detenidas',
    tbl_vmid: 'VMID',
    tbl_name: 'Nombre',
    tbl_status: 'Estado',
    tbl_memory: 'Memoria',
    tbl_cores: 'Núcleos',
    tbl_firmware: 'Firmware',
    tbl_actions: 'Acciones',
    status_running: 'corriendo',
    status_stopped: 'detenida',
    status_paused: 'pausada',
    status_error: 'error',
    status_frozen: 'congelado',
    action_start: 'Iniciar',
    action_stop: 'Detener',
    action_reset: 'Reiniciar',
    action_console: 'Consola',
    action_edit: 'Editar',
    action_delete: 'Eliminar',
    no_vms: 'Sin máquinas virtuales. Crea una para empezar.',
    no_vms_filtered: 'Ninguna máquina virtual coincide con el filtro.',
    vm_created: 'VM {vmid} creada exitosamente.',
    vm_updated: 'VM {vmid} actualizada exitosamente.',
    vm_deleted: 'VM {vmid} eliminada exitosamente.',
    vm_action_ok: 'VM {vmid}: acción {action} completada.',
    vm_rollback_disk: 'Falló la creación de la VM; se revirtió el disco {filename}.',
    vm_rollback_failed: 'Falló la creación de la VM y también la reversión del disco {filename}.',
    confirm_delete_vm_title: 'Eliminar Máquina Virtual',
    confirm_delete_vm_msg: 'Esto eliminará permanentemente la VM {name} (ID: {vmid}).',

    // Containers (LXC)
    create_ct: 'Crear Contenedor',
    create_ct_title: 'Crear Contenedor LXC',
    ct_id: 'ID Contenedor',
    ct_name: 'Nombre',
    ct_template: 'Plantilla',
    ct_memory: 'Memoria (MB)',
    ct_cores: 'Núcleos CPU',
    ct_rootfs: 'RootFS (GB)',
    ct_bridge: 'Bridge',
    ct_ip: 'IPv4 CIDR / dhcp',
    ct_unprivileged: 'Contenedor Sin Privilegios',
    ct_autostart: 'Iniciar al arrancar',
    tbl_ctid: 'CTID',
    tbl_template: 'Plantilla',
    tbl_ip_bridge: 'Red',
    no_containers: 'Sin contenedores. Crea un contenedor LXC para empezar.',
    ct_created: 'Contenedor {ctid} creado exitosamente.',
    ct_deleted: 'Contenedor {ctid} eliminado exitosamente.',
    ct_action_ok: 'Contenedor {ctid}: acción {action} completada.',
    confirm_delete_ct_title: 'Eliminar Contenedor',
    confirm_delete_ct_msg: 'Esto destruirá permanentemente el contenedor {name} (CTID: {ctid}).',

    // Storage & ISOs
    storage_pools: 'Pools de Almacenamiento',
    upload_iso: 'Subir ISO',
    upload_iso_title: 'Subir Imagen ISO',
    available_isos: 'ISOs Disponibles',
    iso_select: 'Arrastra y suelta un archivo .iso aquí o examina',
    iso_dropzone_hint: 'Arrastra y suelta una imagen .iso aquí, o haz clic para elegir',
    no_file_selected: 'Ningún archivo seleccionado',
    iso_no_file: 'Ningún archivo seleccionado',
    iso_uploaded: 'ISO {filename} subida exitosamente.',
    iso_deleted: 'ISO {filename} eliminada exitosamente.',
    upload_failed: 'Subida fallida. Verifica formato ISO, tamaño o permisos.',
    no_pools: 'No hay pools de almacenamiento configurados.',
    no_isos: 'No hay imágenes ISO disponibles.',
    pool_used: 'usado',
    pool_free: 'libre',
    pool_total: 'total',
    confirm_delete_iso_title: 'Eliminar Imagen ISO',
    confirm_delete_iso_msg: '¿Eliminar permanentemente la imagen ISO "{filename}"?',

    // Network
    net_config: 'Configuración de Red',
    apply_changes: 'Aplicar Cambios',
    phys_ifaces: 'Interfaces Físicas',
    linux_bridges: 'Linux Bridges',
    create_bridge: '+ Crear Bridge',
    create_bridge_title: 'Crear Linux Bridge',
    bridge_name: 'Nombre del Bridge',
    bridge_addr: 'Dirección CIDR (opcional)',
    bridge_port: 'Puerto del Bridge (Interfaz Física)',
    bridge_port_none: 'Ninguno',
    iface_name: 'Interfaz',
    iface_status: 'Estado',
    iface_ip: 'Dirección IP',
    iface_speed: 'Velocidad',
    iface_up: 'ACTIVA',
    iface_down: 'CAÍDA',
    bridge_tbl_name: 'Bridge',
    bridge_tbl_addr: 'Dirección',
    bridge_tbl_ports: 'Puertos',
    bridge_tbl_autostart: 'Autoinicio',
    bridge_tbl_actions: 'Acciones',
    no_ifaces: 'No se detectaron interfaces físicas.',
    no_bridges: 'No hay bridges configurados.',
    bridge_saved: 'Bridge guardado. Recuerda Aplicar Cambios.',
    bridge_duplicate: 'El bridge "{name}" ya existe.',
    bridge_deleted: 'Bridge {name} eliminado.',
    net_applied: 'Configuración de red aplicada exitosamente.',
    err_loading_net: 'Error cargando red',
    err_loading_ifaces: 'Error cargando interfaces de red.',
    confirm_delete_bridge_title: 'Eliminar Linux Bridge',
    confirm_delete_bridge_msg: '¿Eliminar el bridge "{name}" de la configuración?',

    // Console
    vnc_loading: 'Iniciando sesión VNC...',
    vnc_connected: 'VNC conectado',
    vnc_disconnected: 'Sesión VNC desconectada.',
    vnc_load_error: 'No se pudo cargar el módulo noVNC.',
    vnc_error: 'Error de conexión VNC',

    // Generic actions & states
    cancel: 'Cancelar',
    create: 'Crear',
    save: 'Guardar Cambios',
    upload: 'Subir',
    close: 'Cerrar',
    clear: 'Limpiar',
    confirm_action: 'Confirmar Acción',
    confirm: 'Confirmar',
    delete: 'Eliminar',
    loading: 'Cargando...',
    creating: 'Creando...',
    saving: 'Guardando...',
    uploading: 'Subiendo...',
    deleting: 'Eliminando...',
    starting: 'Iniciando...',
    stopping: 'Deteniendo...',
    resetting: 'Reiniciando...',
    applying: 'Aplicando...',
    yes: 'Sí',
    no: 'No',
    none: 'Ninguno',
    error_generic: 'Ocurrió un error inesperado.',
  },
};

/**
 * Resolve stored language safely, defaulting to English.
 * @returns {SupportedLang}
 */
function loadInitialLang() {
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      const stored = globalThis.localStorage.getItem(LANG_STORAGE_KEY);
      if (stored === 'es' || stored === 'en') {
        return stored;
      }
    }
  } catch {
    // Ignore storage access restrictions
  }
  return 'en';
}

/** @type {SupportedLang} */
let currentLang = loadInitialLang();

/**
 * Get the active UI language code.
 * @returns {SupportedLang}
 */
export function getLang() {
  return currentLang;
}

/**
 * Change the active UI language and update all translated DOM nodes.
 * @param {string} lang
 * @returns {SupportedLang}
 */
export function setLang(lang) {
  /** @type {SupportedLang} */
  const normalized = lang === 'es' ? 'es' : 'en';
  currentLang = normalized;
  try {
    if (typeof globalThis.localStorage !== 'undefined') {
      globalThis.localStorage.setItem(LANG_STORAGE_KEY, normalized);
    }
  } catch {
    // Ignore storage write errors
  }
  applyTranslations();
  return currentLang;
}

/**
 * Translate an i18n key with optional `{placeholder}` interpolation.
 * @param {string} key
 * @param {Record<string, string | number | boolean | null | undefined>} [params]
 * @returns {string}
 */
export function t(key, params) {
  const dict = LANGS[currentLang] || LANGS.en;
  let template = dict[key] ?? LANGS.en[key] ?? key;
  if (params && typeof params === 'object') {
    for (const [paramKey, paramVal] of Object.entries(params)) {
      if (paramVal !== undefined && paramVal !== null) {
        template = template.replaceAll(`{${paramKey}}`, String(paramVal));
      }
    }
  }
  return template;
}

/**
 * Apply translations to all static DOM nodes annotated with `data-i18n*`.
 * @param {ParentNode} [root]
 * @returns {void}
 */
export function applyTranslations(root = typeof document !== 'undefined' ? document : undefined) {
  if (!root) return;

  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = currentLang;
  }

  root.querySelectorAll('[data-i18n]').forEach((node) => {
    if (node instanceof HTMLElement) {
      const key = node.dataset.i18n;
      if (key) node.textContent = t(key);
    }
  });

  root.querySelectorAll('[data-i18n-ph]').forEach((node) => {
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement) {
      const key = node.dataset.i18nPh;
      if (key) node.placeholder = t(key);
    }
  });

  root.querySelectorAll('[data-i18n-title]').forEach((node) => {
    if (node instanceof HTMLElement) {
      const key = node.dataset.i18nTitle;
      if (key) node.title = t(key);
    }
  });

  root.querySelectorAll('[data-i18n-aria]').forEach((node) => {
    if (node instanceof HTMLElement) {
      const key = node.dataset.i18nAria;
      if (key) node.setAttribute('aria-label', t(key));
    }
  });

  if (typeof document !== 'undefined') {
    const selector = document.getElementById('lang-selector');
    if (selector) {
      selector.querySelectorAll('button[data-lang]').forEach((btn) => {
        if (btn instanceof HTMLButtonElement) {
          const isActive = btn.dataset.lang === currentLang;
          btn.classList.toggle('active', isActive);
          btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
        }
      });
    }
  }
}
