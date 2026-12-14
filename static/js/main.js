import { api, setKey } from './api.js';
import { h, createPoller } from './util.js';
import { store, on, loadResources, findGuest, findStorage, findNode, nodeName } from './store.js';
import { createTree } from './ui/tree.js';
import { createTabs } from './ui/tabs.js';
import { errorBox, showMenu } from './ui/window.js';
import { toast } from './ui/toast.js';
import { startTaskPanel, trackTask } from './tasks.js';
import { renderActions, guestMenu, statusCell, loading, emptyState } from './views/common.js';
import datacenter from './views/datacenter.js';
import node from './views/node.js';
import vm from './views/vm.js';
import ct from './views/ct.js';
import storage from './views/storage.js';

const VIEWS = { dc: datacenter, node, qemu: vm, lxc: ct, storage };
const $ = id => document.getElementById(id);

let route = null;
let tabs = null;
let view = null;

function parseHash() {
  let parts;
  try {
    parts = location.hash.replace(/^#/, '').split('/').filter(Boolean).map(decodeURIComponent);
  } catch {
    parts = [];
  }
  const type = VIEWS[parts[0]] ? parts[0] : 'dc';
  if (type === 'dc') return { type, id: 'dc', tab: parts[1] || 'summary' };
  return { type, id: parts[1], tab: parts[2] || 'summary' };
}

function hashFor(type, id, tab) {
  if (type === 'dc') return tab && tab !== 'summary' ? '#dc/' + tab : '#dc';
  return `#${type}/${encodeURIComponent(id)}/${tab || 'summary'}`;
}

function lookup(r) {
  switch (r.type) {
    case 'dc': return { id: 'dc' };
    case 'node': return findNode(r.id);
    case 'storage': return findStorage(r.id);
    default: return findGuest(r.type, r.id);
  }
}

const treeKey = (r, res) => (r.type === 'dc' ? 'dc' : res ? res.id : null);

const tree = createTree({
  ul: $('resource-tree'),
  onSelect(type, id) {
    const v = VIEWS[type];
    const keep = route && route.type === type && v.tabs.some(t => t.id === route.tab) ? route.tab : 'summary';
    location.hash = hashFor(type, id, keep);
    if (narrow.matches) setTreeOpen(false);
  },
  onContext(res, x, y) {
    showMenu(guestMenu(res, () => { location.hash = hashFor('qemu', res.vmid, 'console'); }), { x, y });
  },
});

let headerSig = '';

function setHeader() {
  const res = lookup(route);
  const view_ = VIEWS[route.type];
  const heading = res ? view_.title(res) : null;
  const sig = JSON.stringify([route.type, route.id, heading, res && res.status]);
  if (sig === headerSig) return;
  headerSig = sig;
  $('content-title').replaceChildren(...(heading
    ? [h('span', { class: 'x-title-name' }, heading.name), heading.meta && h('span', { class: 'x-title-meta' }, heading.meta),
      heading.status && statusCell(heading.status, heading.label)].filter(Boolean)
    : []));
  renderActions($('content-actions'), res ? view_.actions(res, { goto: tab => { location.hash = hashFor(route.type, route.id, tab); } }) : []);
}

function showMessage(content) {
  if (tabs) tabs.destroy();
  tabs = null;
  headerSig = '';
  $('tab-strip').replaceChildren();
  $('tab-body').replaceChildren(content);
  $('content-title').replaceChildren();
  $('content-actions').replaceChildren();
}

function mount() {
  route = parseHash();
  const res = store.loaded ? lookup(route) : null;
  tree.select(treeKey(route, res));
  if (!store.loaded) return showMessage(loading());
  if (!res) {
    return showMessage(emptyState({
      title: 'This resource does not exist.',
      text: 'It may have been removed, or the link is wrong.',
      actions: [h('a', { class: 'x-btn x-btn--primary', href: '#dc' }, 'Go to Datacenter')],
    }));
  }

  view = VIEWS[route.type];
  const ctx = { route, get: () => lookup(route), goto: tab => { location.hash = hashFor(route.type, route.id, tab); } };
  if (tabs) tabs.destroy();
  tabs = createTabs({
    strip: $('tab-strip'), body: $('tab-body'), tabs: view.tabs, active: route.tab,
    onSelect: tab => { location.hash = hashFor(route.type, route.id, tab); },
    render: (tab, el) => view.render(tab, el, ctx),
  });
  headerSig = '';
  setHeader();
  document.title = `lulzVM - ${nodeName()}`;
}

window.addEventListener('hashchange', () => {
  const next = parseHash();
  if (route && tabs && next.type === route.type && next.id === route.id && lookup(next)) {
    route = next;
    tabs.show(next.tab);
  } else mount();
});

on('resources', () => {
  tree.render();
  if (!route || !store.loaded) return;
  const res = lookup(route);
  if (!res && tabs) {
    location.hash = route.type === 'storage' ? '#dc' : hashFor('node', nodeName());
  } else if (res && !tabs) mount();
  else if (res) setHeader();
});

const resourcePoller = createPoller(loadResources, 4000, {
  onError(err, fails) {
    if (fails === 1) errorBox(err, store.loaded ? 'Connection lost' : 'Could not load resources');
  },
});

/* layout: splitters and narrow screens */

function dragSplitter(el, axis) {
  const root = document.documentElement;
  const apply = px => {
    if (axis === 'x') root.style.setProperty('--x-tree-w', Math.max(140, Math.min(px, window.innerWidth * 0.6)) + 'px');
    else root.style.setProperty('--x-task-h', Math.max(80, Math.min(px, window.innerHeight * 0.7)) + 'px');
  };
  el.addEventListener('pointerdown', e => {
    el.setPointerCapture(e.pointerId);
    el.classList.add('is-dragging');
    const move = ev => apply(axis === 'x' ? ev.clientX - 4 : window.innerHeight - ev.clientY - 4);
    const up = () => {
      el.classList.remove('is-dragging');
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', up);
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', up);
  });
  el.addEventListener('keydown', e => {
    const size = axis === 'x' ? $('tree-panel').offsetWidth : $('task-panel').offsetHeight;
    const step = { ArrowLeft: -16, ArrowUp: 16, ArrowRight: 16, ArrowDown: -16 }[e.key];
    if (!step) return;
    e.preventDefault();
    apply(size + step);
  });
}

const narrow = window.matchMedia('(max-width: 899px)');

function setTreeOpen(open) {
  $('viewport').classList.toggle('is-tree-open', open);
  $('btn-tree-toggle').setAttribute('aria-expanded', String(open || !narrow.matches));
}


async function openDialog(path, fn) {
  try {
    const result = await (await import(path))[fn]({ node: nodeName() });
    if (!result) return null;
    if (result.upid) trackTask(result.upid);
    await loadResources();
    return result.vmid ?? result.ctid;
  } catch (err) {
    await errorBox(err);
    return null;
  }
}

const CREATE = {
  vm: { path: './dialogs/create-vm.js', fn: 'openCreateVm', type: 'qemu', label: 'VM' },
  ct: { path: './dialogs/create-ct.js', fn: 'openCreateCt', type: 'lxc', label: 'CT' },
};

async function createGuest(kind) {
  const c = CREATE[kind];
  const id = await openDialog(c.path, c.fn);
  if (!id) return;
  toast(`${c.label} ${id} created`, { type: 'ok' });
  location.hash = hashFor(c.type, id, 'summary');
}

$('btn-create-vm').addEventListener('click', () => createGuest('vm'));
$('btn-create-ct').addEventListener('click', () => createGuest('ct'));
document.addEventListener('create-guest', e => createGuest(e.detail));
$('btn-user').addEventListener('click', e => showMenu([
  { label: 'Set API key...', onClick: async () => {
    try {
      const key = await (await import('./dialogs/api-key.js')).openApiKey({});
      if (key) { setKey(key); resourcePoller.now(); }
    } catch (err) { await errorBox(err); }
  } },
  { label: 'Clear API key', onClick: () => { setKey(''); resourcePoller.now(); } },
], { anchor: e.currentTarget }));

const search = $('global-search');
search.addEventListener('input', () => tree.setQuery(search.value));
search.addEventListener('keydown', e => {
  if (e.key === 'Escape') { search.value = ''; tree.setQuery(''); search.blur(); }
  if (e.key === 'ArrowDown') { e.preventDefault(); $('resource-tree').querySelector('li[tabindex="0"]')?.focus(); }
});

const typing = t => /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) || t.isContentEditable;
const modalOpen = () => !!document.querySelector('.x-mask');
let goPending = null;

function focusSearch() {
  if (narrow.matches) setTreeOpen(true);
  search.focus();
  search.select();
}

document.addEventListener('keydown', e => {
  if (e.defaultPrevented || modalOpen()) return;
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    focusSearch();
    return;
  }
  if (e.ctrlKey || e.metaKey || e.altKey || typing(e.target)) return;
  if (goPending) {
    clearTimeout(goPending);
    goPending = null;
    const target = { d: '#dc', n: hashFor('node', nodeName()) }[e.key];
    if (target) { e.preventDefault(); location.hash = target; }
    return;
  }
  if (e.key === '/') { e.preventDefault(); focusSearch(); }
  else if (e.key === 'g') goPending = setTimeout(() => { goPending = null; }, 1200);
  else if (e.key === 'Escape' && narrow.matches && $('viewport').classList.contains('is-tree-open')) setTreeOpen(false);
});

dragSplitter($('splitter-v'), 'x');
dragSplitter($('splitter-h'), 'y');
$('btn-tree-toggle').addEventListener('click', () => setTreeOpen(!$('viewport').classList.contains('is-tree-open')));
$('btn-tree-close').addEventListener('click', () => setTreeOpen(false));
narrow.addEventListener('change', () => setTreeOpen(false));
setTreeOpen(false);

startTaskPanel({ table: $('task-table'), tabsEl: $('task-tabs') });
showMessage(loading());
mount();
resourcePoller.start();

api.get('/version').then(v => {
  store.version = v;
  $('app-version').textContent = v.version;
  document.title = `lulzVM - ${v.node}`;
}).catch(() => {});

window.addEventListener('unhandledrejection', e => {
  e.preventDefault();
  errorBox(e.reason);
});
