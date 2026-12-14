import { api } from './api.js';
import { h, icon, fmtDate, createPoller } from './util.js';
import { store, emit, on, loadResources } from './store.js';
import { createGrid } from './ui/grid.js';
import { errorBox, confirmBox } from './ui/window.js';
import { toast } from './ui/toast.js';

const DESCRIPTIONS = {
  qmstart: 'VM {id} - Start', qmstop: 'VM {id} - Stop', qmshutdown: 'VM {id} - Shutdown',
  qmreboot: 'VM {id} - Reboot', qmcreate: 'VM {id} - Create', qmconfig: 'VM {id} - Update configuration',
  qmdestroy: 'VM {id} - Destroy',
  vzcreate: 'CT {id} - Create', vzstart: 'CT {id} - Start', vzstop: 'CT {id} - Stop',
  vzshutdown: 'CT {id} - Shutdown', vzreboot: 'CT {id} - Reboot', vzdestroy: 'CT {id} - Destroy',
  imgcreate: 'Create disk {id}', imgupload: 'Upload {id}', imgdelete: 'Delete {id}',
  srvreload: 'Apply network configuration',
};

export const taskDescription = t => (DESCRIPTIONS[t.type] || `${t.type} ${t.id}`).replace('{id}', t.id);

const taskState = t => (t.status === 'running' ? 'running' : t.exitstatus === 'OK' ? 'ok' : 'error');

export const taskColumns = [
  { key: 'start', title: 'Start Time', sort: t => t.starttime, render: t => fmtDate(t.starttime) },
  { key: 'end', title: 'End Time', sort: t => t.endtime || Infinity, render: t => fmtDate(t.endtime) },
  { key: 'node', title: 'Node', sort: t => t.node },
  { key: 'user', title: 'User name', sort: t => t.user },
  { key: 'desc', title: 'Description', sort: taskDescription, render: taskDescription },
  {
    key: 'status', title: 'Status', sort: t => t.exitstatus || '',
    render: t => (taskState(t) === 'running' ? [icon('spinner'), ' running'] : t.exitstatus),
  },
];

export const taskGridOptions = {
  rowId: t => t.upid,
  rowClass: t => ['x-task-row', 'is-' + taskState(t)],
  rowData: t => ({ upid: t.upid }),
  sortKey: 'start',
  sortDir: 'desc',
  onDblClick: t => openViewer(t.upid),
};

export async function openViewer(upid) {
  try {
    const { openTaskViewer } = await import('./dialogs/task-viewer.js');
    await openTaskViewer({ upid });
  } catch (err) {
    await errorBox(err);
  }
}

function parseUpid(upid) {
  const p = upid.split(':');
  return { upid, node: p[1], starttime: parseInt(p[4], 16), type: p[5], id: p[6], user: p[7], status: 'running', exitstatus: null, endtime: null };
}

const tracked = new Set();
let poller = null;
let running = new Set();

export function trackTask(upid) {
  if (!tracked.has(upid)) toast(`${taskDescription(parseUpid(upid))}: started`);
  tracked.add(upid);
  if (!store.tasks.some(t => t.upid === upid)) {
    store.tasks = [parseUpid(upid), ...store.tasks];
    emit('tasks');
  }
  if (poller) poller.now();
}

async function pollTasks() {
  const [tasks, ev] = await Promise.all([
    api.get('/tasks', { limit: 50 }),
    api.get('/events', store.lastEventId ? { since: store.lastEventId, limit: 100 } : { limit: 100 }),
  ]);
  store.tasks = tasks;
  if (ev.events.length) {
    store.events = [...ev.events, ...store.events].sort((a, b) => b.id - a.id).slice(0, 200);
  }
  store.lastEventId = ev.last_id;

  const nowRunning = new Set(tasks.filter(t => t.status === 'running').map(t => t.upid));
  const finished = tasks.filter(t => running.has(t.upid) && t.status !== 'running');
  for (const t of tasks) if (tracked.has(t.upid) && t.status !== 'running') finished.push(t);
  running = nowRunning;
  emit('tasks');
  if (finished.length || ev.events.length) loadResources().catch(() => {});

  for (const t of new Set(finished)) {
    if (!tracked.delete(t.upid)) continue;
    emit('task-finished', t);
    if (t.exitstatus === 'OK') {
      toast(`${taskDescription(t)}: done`, { type: 'ok' });
    } else {
      toast(`${taskDescription(t)}: failed`, { type: 'error' });
      errorBox(`${taskDescription(t)} failed:\n${t.exitstatus}`, 'Task error');
    }
  }
}

export function startTaskPanel({ table, tabsEl }) {
  const grid = createGrid({ table, empty: 'No tasks', label: 'Tasks', columns: taskColumns, ...taskGridOptions });
  const logGrid = createGrid({
    table: null, empty: 'No cluster log entries', label: 'Cluster log', rowId: e => e.id, sortKey: 'time', sortDir: 'desc',
    rowClass: e => (e.pri === 'error' ? 'is-error' : ''),
    columns: [
      { key: 'time', title: 'Time', sort: e => e.id, render: e => fmtDate(e.time) },
      { key: 'node', title: 'Node', sort: e => e.node },
      { key: 'user', title: 'User name', sort: e => e.user },
      { key: 'tag', title: 'Service', sort: e => e.tag },
      { key: 'msg', title: 'Message', sort: e => e.msg },
    ],
  });
  let mode = 'tasks';
  table.parentElement.append(logGrid.el);

  function show() {
    grid.setRows(store.tasks);
    logGrid.setRows(store.events);
    grid.el.classList.toggle('is-hidden', mode !== 'tasks');
    logGrid.el.classList.toggle('is-hidden', mode !== 'log');
  }

  function setMode(m) {
    mode = m;
    for (const b of tabsEl.querySelectorAll('.x-tab')) {
      b.classList.toggle('is-active', b.dataset.tab === m);
      b.setAttribute('aria-selected', String(b.dataset.tab === m));
    }
    show();
  }

  tabsEl.setAttribute('role', 'tablist');
  for (const b of tabsEl.querySelectorAll('.x-tab')) {
    b.setAttribute('role', 'tab');
    b.addEventListener('click', () => setMode(b.dataset.tab));
  }
  on('tasks', show);
  setMode('tasks');

  poller = createPoller(pollTasks, () => (running.size || tracked.size ? 3000 : 10000), {
    onError: (err, fails) => { if (fails === 3) errorBox(err, 'Task list unavailable'); },
  });
  poller.start();
}

export function mountTaskHistory(panel, query) {
  const grid = createGrid({ columns: taskColumns, empty: 'No tasks', label: 'Task history', ...taskGridOptions });
  const wrap = h('div', { class: 'x-grid-wrap' }, grid.el);
  const reload = h('button', { class: 'x-btn', type: 'button', onclick: () => p.now() }, icon('refresh'), 'Reload');
  panel.replaceChildren(h('div', { class: 'x-toolbar' }, reload), wrap);
  const p = createPoller(async () => grid.setRows(await api.get('/tasks', { limit: 100, ...query })), 5000, {
    onError: (err, fails) => { if (fails === 1) errorBox(err); },
  });
  const off = on('task-finished', () => p.now());
  p.start();
  return { destroy() { p.stop(); off(); } };
}

const KIND = { qemu: 'VM', lxc: 'CT' };
const API = { qemu: 'vms', lxc: 'containers' };

const inFlight = new Set();

export async function guestAction(res, action) {
  const key = res.type + res.vmid;
  if (inFlight.has(key)) return false;
  const kind = KIND[res.type];
  const name = `${kind} ${res.vmid} (${res.name})`;
  const questions = {
    shutdown: { text: `Shut down ${name}? The guest is asked to power off cleanly.`, yes: 'Shut down' },
    stop: { text: `Stop ${name} immediately? This is like pulling the power cable and unsaved data in the guest is lost.`, yes: 'Stop now' },
    reboot: { text: `Reboot ${name}? The guest is asked to restart.`, yes: 'Reboot' },
    remove: { text: `Remove ${name}? The guest and all its disks are deleted permanently.`, yes: 'Remove' },
  };
  inFlight.add(key);
  try {
    const q = questions[action];
    if (q && !await confirmBox(q.text, { danger: action === 'remove' || action === 'stop', title: q.yes + '?', yes: q.yes, no: 'Cancel' })) return false;
    const base = `/${API[res.type]}/${res.vmid}`;
    let result;
    if (action === 'remove') result = await api.del(base, res.type === 'qemu' ? { purge: true } : undefined);
    else if (action === 'stop') result = await api.post(base + '/stop', undefined, { force: true });
    else result = await api.post(`${base}/${action}`);
    if (result && result.upid) trackTask(result.upid);
    await loadResources();
    return true;
  } catch (err) {
    await errorBox(err);
    return false;
  } finally {
    inFlight.delete(key);
  }
}
