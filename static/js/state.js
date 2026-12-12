// @ts-check

import { clearChildren, el } from './dom-guard.js';

/**
 * Centralized frontend application state, request cancellation, TTL caching,
 * auto-refresh orchestration, and noVNC RFB session lifecycle.
 */

/**
 * @typedef {'dashboard' | 'vms' | 'containers' | 'storage' | 'network'} ViewName
 */

/**
 * @typedef {'all' | 'running' | 'stopped'} VMStatusFilter
 */

/**
 * @typedef {{ auth_required: boolean, authenticated: boolean, mode: string }} AuthStatus
 */

/**
 * @typedef {{ disconnect?: () => void }} RFBLike
 */

/** @type {WeakMap<HTMLButtonElement, { children: Node[], disabled: boolean }>} */
const buttonOriginalState = new WeakMap();

/**
 * Toggle accessible loading indicator on a button using safe DOM nodes.
 * Stores original child nodes in a WeakMap so state is restored cleanly.
 * @param {HTMLButtonElement | Element | null | undefined} btn
 * @param {boolean} isLoading
 * @param {string} [loadingText]
 * @returns {void}
 */
export function setButtonLoading(btn, isLoading, loadingText = 'Loading...') {
  if (!(btn instanceof HTMLButtonElement)) return;

  if (isLoading) {
    if (!buttonOriginalState.has(btn)) {
      buttonOriginalState.set(btn, {
        children: Array.from(btn.childNodes),
        disabled: btn.disabled,
      });
    }
    clearChildren(btn);
    btn.appendChild(el('span', { class: 'spinner', 'aria-hidden': 'true' }));
    btn.appendChild(document.createTextNode(` ${loadingText}`));
    btn.disabled = true;
    btn.classList.add('btn-loading');
    btn.setAttribute('aria-busy', 'true');
    return;
  }

  const saved = buttonOriginalState.get(btn);
  if (saved) {
    clearChildren(btn);
    for (const child of saved.children) {
      btn.appendChild(child);
    }
    btn.disabled = saved.disabled;
    buttonOriginalState.delete(btn);
  } else {
    btn.disabled = false;
  }
  btn.classList.remove('btn-loading');
  btn.removeAttribute('aria-busy');
}

/**
 * Application state container.
 */
export class AppState {
  constructor() {
    /** @type {ViewName} */
    this.currentView = 'dashboard';

    /** @type {AuthStatus | null} */
    this.authStatus = null;

    /** @type {Record<string, any> | null} */
    this.nodeStats = null;

    /** @type {Array<Record<string, any>>} */
    this.vms = [];

    /** @type {Array<Record<string, any>>} */
    this.containers = [];

    /** @type {Array<Record<string, any>>} */
    this.pools = [];

    /** @type {string[]} */
    this.isos = [];

    /** @type {Array<Record<string, any>>} */
    this.interfaces = [];

    /** @type {Array<Record<string, any>>} */
    this.bridges = [];

    /** @type {string} */
    this.vmSearch = '';

    /** @type {VMStatusFilter} */
    this.vmStatusFilter = 'all';

    /** @type {File | null} */
    this.pendingISOFile = null;

    /** @type {boolean} */
    this.autoRefreshEnabled = true;

    /** @type {number} */
    this.autoRefreshIntervalMs = 5000;

    /** @type {ReturnType<typeof setInterval> | null} */
    this._refreshTimer = null;

    /** @type {boolean} */
    this._refreshInFlight = false;

    /** @type {Map<string, AbortController>} */
    this._viewControllers = new Map();

    /** @type {Map<string, { value: any, expiresAt: number }>} */
    this._cache = new Map();

    /** @type {RFBLike | null} */
    this.activeRFB = null;
  }

  /**
   * Abort any active request for `viewName` and create a fresh AbortController.
   * @param {string} viewName
   * @returns {AbortSignal}
   */
  beginViewLoad(viewName) {
    const existing = this._viewControllers.get(viewName);
    if (existing) {
      existing.abort();
    }
    const controller = new AbortController();
    this._viewControllers.set(viewName, controller);
    return controller.signal;
  }

  /**
   * Release a completed view AbortController if it is still the active one.
   * @param {string} viewName
   * @param {AbortSignal} signal
   * @returns {void}
   */
  endViewLoad(viewName, signal) {
    const current = this._viewControllers.get(viewName);
    if (current && current.signal === signal) {
      this._viewControllers.delete(viewName);
    }
  }

  /**
   * Abort active loads for a specific view or all views.
   * @param {string} [viewName]
   * @returns {void}
   */
  abortViewLoads(viewName) {
    if (viewName) {
      const controller = this._viewControllers.get(viewName);
      if (controller) {
        controller.abort();
        this._viewControllers.delete(viewName);
      }
      return;
    }
    for (const controller of this._viewControllers.values()) {
      controller.abort();
    }
    this._viewControllers.clear();
  }

  /**
   * Retrieve a cached value if its TTL has not expired.
   * @template T
   * @param {string} key
   * @returns {T | null}
   */
  getCached(key) {
    const entry = this._cache.get(key);
    if (!entry) return null;
    if (Date.now() >= entry.expiresAt) {
      this._cache.delete(key);
      return null;
    }
    return /** @type {T} */ (entry.value);
  }

  /**
   * Store a value in the TTL cache.
   * @param {string} key
   * @param {unknown} value
   * @param {number} [ttlMs]
   * @returns {void}
   */
  setCached(key, value, ttlMs = 4000) {
    if (ttlMs <= 0) return;
    this._cache.set(key, {
      value,
      expiresAt: Date.now() + ttlMs,
    });
  }

  /**
   * Invalidate cached entries matching an optional key prefix.
   * @param {string} [prefix]
   * @returns {void}
   */
  invalidateCache(prefix) {
    if (!prefix) {
      this._cache.clear();
      return;
    }
    for (const key of this._cache.keys()) {
      if (key.startsWith(prefix)) {
        this._cache.delete(key);
      }
    }
  }

  /**
   * Return VMs filtered by current status pill and live search query.
   * @returns {Array<Record<string, any>>}
   */
  getFilteredVMs() {
    const query = this.vmSearch.trim().toLowerCase();
    const statusFilter = this.vmStatusFilter;

    return this.vms.filter((vm) => {
      const status = String(vm.status || 'stopped').toLowerCase();
      if (statusFilter === 'running' && status !== 'running') {
        return false;
      }
      if (statusFilter === 'stopped' && status === 'running') {
        return false;
      }
      if (!query) return true;
      const vmidText = String(vm.vmid ?? '').toLowerCase();
      const nameText = String(vm.name ?? '').toLowerCase();
      return vmidText.includes(query) || nameText.includes(query);
    });
  }

  /**
   * Check whether any modal dialog is currently visible.
   * @returns {boolean}
   */
  hasOpenModal() {
    if (typeof document === 'undefined') return false;
    return document.querySelector('.modal:not(.is-hidden)') !== null;
  }

  /**
   * Register a newly created noVNC RFB instance after tearing down any prior session.
   * @param {RFBLike | null} rfb
   * @returns {void}
   */
  setActiveRFB(rfb) {
    if (this.activeRFB && this.activeRFB !== rfb) {
      this.disconnectActiveRFB();
    }
    this.activeRFB = rfb;
  }

  /**
   * Gracefully disconnect and clear the active noVNC RFB instance.
   * @returns {void}
   */
  disconnectActiveRFB() {
    if (this.activeRFB && typeof this.activeRFB.disconnect === 'function') {
      try {
        this.activeRFB.disconnect();
      } catch {
        // Ignore teardown errors on closed sockets
      }
    }
    this.activeRFB = null;
  }

  /**
   * Toggle auto-refresh enabled state.
   * @returns {boolean}
   */
  toggleAutoRefresh() {
    this.autoRefreshEnabled = !this.autoRefreshEnabled;
    return this.autoRefreshEnabled;
  }

  /**
   * Start periodic auto-refresh timer; skips ticks when paused, hidden, or modal is open.
   * @param {() => Promise<void> | void} tickHandler
   * @returns {void}
   */
  startAutoRefresh(tickHandler) {
    this.stopAutoRefresh();
    this._refreshTimer = setInterval(async () => {
      if (!this.autoRefreshEnabled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (this.hasOpenModal()) return;
      if (this._refreshInFlight) return;
      this._refreshInFlight = true;
      try {
        await tickHandler();
      } finally {
        this._refreshInFlight = false;
      }
    }, this.autoRefreshIntervalMs);
  }

  /**
   * Stop the periodic auto-refresh timer.
   * @returns {void}
   */
  stopAutoRefresh() {
    if (this._refreshTimer !== null) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }
}

/**
 * Shared singleton application state.
 */
export const appState = new AppState();
