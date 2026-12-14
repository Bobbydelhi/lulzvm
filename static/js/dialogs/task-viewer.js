import { h } from '../util.js';
import { api } from '../api.js';
import { openWindow, errorBox } from '../ui/window.js';
import { taskDescription } from '../tasks.js';

const PAGE = 500;

/** Shows the log of a task, following it while it runs. Resolves when the window is closed. */
export function openTaskViewer({ upid, title }) {
  let closed = false;
  let timer = null;
  let next = 0;
  let failures = 0;

  const log = h('pre', { class: 'x-tasklog', tabindex: '0', 'aria-label': 'Task log' });
  const state = h('span', { class: 'x-status x-status--busy' }, 'running');
  const bar = h('div', { class: 'x-tasklog-bar' }, h('span', 'Status:'), state);

  const win = openWindow({
    title: 'Task viewer: ' + (title || upid),
    body: [bar, log],
    cls: 'x-window--task',
    initialFocus: log,
    onClose: () => { closed = true; clearTimeout(timer); },
    buttons: [
      {
        text: 'Stop', id: 'btn-task-stop',
        async onClick() {
          try {
            await api.del(`/tasks/${encodeURIComponent(upid)}`);
          } catch (err) {
            await errorBox(err, 'Cannot stop task');
          }
          poll();
          return false;
        },
      },
      { text: 'Close', value: true, primary: true },
    ],
  });
  const stopBtn = win.footer.querySelector('#btn-task-stop');

  function append(text) {
    const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 24;
    log.append(text + '\n');
    if (atEnd) log.scrollTop = log.scrollHeight;
  }

  function show(t) {
    const running = t.status === 'running';
    const ok = t.exitstatus === 'OK';
    state.className = 'x-status ' + (running ? 'x-status--busy' : ok ? 'x-status--ok' : 'x-status--error');
    state.textContent = running ? 'running' : ok ? 'OK' : (t.exitstatus || 'stopped');
    stopBtn.disabled = !running;
    if (!title) win.el.querySelector('.x-window-title').textContent = 'Task viewer: ' + taskDescription(t);
  }

  async function poll() {
    clearTimeout(timer);
    if (closed) return;
    try {
      const t = await api.get(`/tasks/${encodeURIComponent(upid)}/status`);
      if (closed) return;
      let more = true;
      while (more && !closed) {
        const page = await api.get(`/tasks/${encodeURIComponent(upid)}/log`, { start: next, limit: PAGE });
        for (const l of page.lines) append(l.t);
        next += page.lines.length;
        more = page.lines.length === PAGE;
      }
      if (closed) return;
      show(t);
      failures = 0;
      if (t.status !== 'running') return;
    } catch (err) {
      if (err.status === 404) {
        append('Task not found: ' + upid);
        stopBtn.disabled = true;
        return;
      }
      if (++failures >= 5) {
        append('Lost connection to the server: ' + err.message);
        return;
      }
    }
    timer = setTimeout(poll, 1000);
  }

  poll();
  return win.done;
}
