import { api, setKey } from './api.js';
import { createPoller, setShown } from './util.js';
import { store, on, loadResources, findGuest, findStorage, findNode, nodeName } from './store.js';
import { createTree } from './ui/tree.js';
import { createTabs } from './ui/tabs.js';
import { errorBox, showMenu } from './ui/window.js';
import { startTaskPanel, trackTask } from './tasks.js';
import { renderActions, guestMenu, empty } from './views/common.js';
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
  const parts = location.hash.replace(/^#/, '').split('/').filter(Boolean).map(decodeURIComponent);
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

function setHeader() {
  const res = lookup(route);
  const view_ = VIEWS[route.type];
  $('content-title').textContent = res ? view_.title(res) : '';
  renderActions($('content-actions'), res ? view_.actions(res, { goto: tab => { location.hash = hashFor(route.type, route.id, tab); } }) : []);
}

function showMessage(text) {
  if (tabs) tabs.destroy();
  tabs = null;
  $('tab-strip').replaceChildren();
  $('tab-body').replaceChildren(empty(text));
  $('content-title').textContent = '';
  $('content-actions').replaceChildren();
}

function mount() {
  route = parseHash();
  const res = store.loaded ? lookup(route) : null;
  tree.select(treeKey(route, res));
  if (!store.loaded) return showMessage('Loading...');
  if (!res) return showMessage('This resource does not exist.');

  view = VIEWS[route.type];
  const ctx = { route, get: () => lookup(route), goto: tab => { location.hash = hashFor(route.type, route.id, tab); } };
  if (tabs) tabs.destroy();
  tabs = createTabs({
    strip: $('tab-strip'), body: $('tab-body'), tabs: view.tabs, active: route.tab,
    onSelect: tab => { location.hash = hashFor(route.type, route.id, tab); },
    render: (tab, el) => view.render(tab, el, ctx),
  });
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
    apply(axis === 'x' ? size + step : size + step);
  });
}

const narrow = window.matchMedia('(max-width: 899px)');
let treeOpen = false;

function setTreeOpen(open) {
  treeOpen = open;
  const collapsed = narrow.matches;
  setShown($('tree-panel'), !collapsed || open);
  setShown($('splitter-v'), !collapsed);
  setShown($('content-panel'), !collapsed || !open);
  setShown($('btn-tree-toggle'), collapsed);
  $('btn-tree-toggle').setAttribute('aria-expanded', String(!collapsed || open));
  $('tree-panel').style.maxWidth = collapsed && open ? 'none' : '';
  $('tree-panel').style.flexBasis = collapsed && open ? '100%' : '';
}

/* topbar */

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

$('btn-create-vm').addEventListener('click', async () => {
  const id = await openDialog('./dialogs/create-vm.js', 'openCreateVm');
  if (id) location.hash = hashFor('qemu', id, 'summary');
});
$('btn-create-ct').addEventListener('click', async () => {
  const id = await openDialog('./dialogs/create-ct.js', 'openCreateCt');
  if (id) location.hash = hashFor('lxc', id, 'summary');
});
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
document.addEventListener('keydown', e => {
  const t = e.target;
  if (e.key === '/' && !e.ctrlKey && !e.metaKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName) && !document.querySelector('.x-mask')) {
    e.preventDefault();
    search.focus();
    search.select();
  }
});

dragSplitter($('splitter-v'), 'x');
dragSplitter($('splitter-h'), 'y');
$('btn-tree-toggle').addEventListener('click', () => setTreeOpen(!treeOpen));
narrow.addEventListener('change', () => setTreeOpen(false));
setTreeOpen(false);

startTaskPanel({ table: $('task-table'), tabsEl: $('task-tabs') });
showMessage('Loading...');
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
