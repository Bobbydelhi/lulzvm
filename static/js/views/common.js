import { api } from '../api.js';
import { h, icon, fmtBytes, gaugeClass, createPoller } from '../util.js';
import { showMenu } from '../ui/window.js';
import { guestAction } from '../tasks.js';

export function panel(title, ...body) {
  return h('div', { class: 'x-panel' },
    h('div', { class: 'x-panel-header' }, h('span', { class: 'x-panel-title' }, title)),
    h('div', { class: 'x-panel-body' }, body));
}

export const empty = text => h('p', { class: 'x-muted x-empty' }, text);

export function statusCell(status) {
  return h('span', { class: 'x-status x-status--' + status }, status);
}

export function propGrid(rows) {
  const tbody = h('tbody');
  const el = h('table', { class: 'x-propgrid' }, tbody);

  function update(next) {
    if (tbody.children.length !== next.length) {
      tbody.replaceChildren(...next.map(([k]) => h('tr', { class: 'x-prop' }, h('th', { class: 'x-prop-key' }, k), h('td', { class: 'x-prop-val' }))));
    }
    next.forEach(([k, v], i) => {
      const tr = tbody.children[i];
      if (tr.firstChild.textContent !== k) tr.firstChild.textContent = k;
      const td = tr.lastChild;
      const text = v instanceof Node ? v.textContent : String(v ?? '-');
      if (td.textContent !== text || v instanceof Node) td.replaceChildren(v instanceof Node ? v : text);
    });
  }
  update(rows);
  return { el, update };
}

export function gauge(label) {
  const bar = h('div', { class: 'x-gauge-bar' });
  const text = h('span', { class: 'x-gauge-text' });
  const box = h('div', { class: 'x-gauge x-gauge--ok', role: 'meter', 'aria-label': label, 'aria-valuemin': '0', 'aria-valuemax': '100' }, bar, text);
  return {
    el: h('div', { class: 'x-gauge-row' }, h('span', { class: 'x-gauge-label' }, label), box),
    set(percent, label2) {
      bar.style.width = percent.toFixed(1) + '%';
      box.classList.remove('x-gauge--ok', 'x-gauge--warn', 'x-gauge--crit');
      box.classList.add(gaugeClass(percent));
      box.setAttribute('aria-valuenow', percent.toFixed(0));
      if (text.textContent !== label2) text.textContent = label2;
    },
  };
}

export function button(label, { icon: ic, onClick, disabled = false, primary = false, danger = false } = {}) {
  return h('button', {
    class: ['x-btn', primary && 'x-btn--primary', danger && 'x-btn--danger', disabled && 'is-disabled'],
    type: 'button', disabled, onclick: onClick,
  }, ic && icon(ic), label);
}

export const toolbar = (...kids) => h('div', { class: 'x-toolbar' }, kids);
export const toolbarSep = () => h('span', { class: 'x-toolbar-sep' });

function menuButton(a) {
  const arrow = h('button', {
    class: 'x-btn x-btn--arrow', type: 'button', 'aria-haspopup': 'menu', 'aria-label': a.label + ' options', disabled: a.disabled,
    onclick: e => showMenu(a.menu, { anchor: e.currentTarget.parentElement }),
  });
  return arrow;
}

export function renderActions(container, actions) {
  container.replaceChildren(...actions.map(a => {
    if (a.menu && a.onClick) {
      return h('div', { class: 'x-btn-split' }, button(a.label, a), menuButton(a));
    }
    if (a.menu) {
      return h('button', {
        class: 'x-btn', type: 'button', 'aria-haspopup': 'menu', disabled: a.disabled,
        onclick: e => showMenu(a.menu, { anchor: e.currentTarget }),
      }, a.icon && icon(a.icon), a.label, h('span', { class: 'x-btn-caret' }));
    }
    return button(a.label, a);
  }));
}

export function guestActions(res, { openConsole } = {}) {
  const running = res.status === 'running';
  const act = name => () => guestAction(res, name);
  const list = [
    { label: 'Start', icon: 'start', disabled: running, onClick: act('start') },
    {
      label: 'Shutdown', icon: 'shutdown', disabled: !running, onClick: act('shutdown'),
      menu: [
        { label: 'Shutdown', icon: 'shutdown', disabled: !running, onClick: act('shutdown') },
        { label: 'Stop', icon: 'stop', disabled: !running, onClick: act('stop') },
        { label: 'Reboot', icon: 'reboot', disabled: !running, onClick: act('reboot') },
      ],
    },
  ];
  if (openConsole) list.push({ label: 'Console', icon: 'console', disabled: !running, onClick: openConsole });
  list.push({
    label: 'More',
    menu: [{ label: 'Remove', icon: 'remove', disabled: running, onClick: act('remove') }],
  });
  return list;
}

export function guestMenu(res, openConsole) {
  const running = res.status === 'running';
  const act = name => () => guestAction(res, name);
  const items = [
    { label: 'Start', icon: 'start', disabled: running, onClick: act('start') },
    { label: 'Shutdown', icon: 'shutdown', disabled: !running, onClick: act('shutdown') },
    { label: 'Stop', icon: 'stop', disabled: !running, onClick: act('stop') },
    { label: 'Reboot', icon: 'reboot', disabled: !running, onClick: act('reboot') },
  ];
  if (res.type === 'qemu') items.push({ sep: true }, { label: 'Console', icon: 'console', disabled: !running, onClick: openConsole });
  items.push({ sep: true }, { label: 'Remove', icon: 'remove', disabled: running, onClick: act('remove') });
  return items;
}

const GRAPHS = [
  { title: 'CPU usage', format: v => v.toFixed(1) + '%', series: [{ name: 'CPU usage', pick: p => p.cpu * 100 }] },
  { title: 'Memory usage', format: fmtBytes, series: [{ name: 'Memory usage', pick: p => p.mem }, { name: 'Total', pick: p => p.maxmem }] },
];

export function mountGraphs(container, url) {
  const cells = GRAPHS.map(g => {
    const canvas = h('canvas', { class: 'x-chart', width: 480, height: 120, role: 'img', 'aria-label': g.title + ' over time' });
    const note = h('p', { class: 'x-muted is-hidden' });
    return { g, canvas, note, panel: panel(g.title, canvas, note) };
  });
  container.replaceChildren(...cells.map(c => c.panel));
  let data = null;
  let charts = null;

  async function draw() {
    charts ||= await import('../charts.js');
    for (const c of cells) {
      const series = c.g.series.map(s => ({ name: s.name, data: data.map(p => ({ t: p.t, v: s.pick(p) })) }));
      charts.drawLineChart(c.canvas, series, { min: 0, format: c.g.format });
    }
  }

  const poller = createPoller(async () => {
    try {
      data = (await api.get(url)).data;
    } catch (err) {
      for (const c of cells) { c.note.textContent = 'No graph data available: ' + err.message; c.note.classList.remove('is-hidden'); }
      throw err;
    }
    for (const c of cells) c.note.classList.add('is-hidden');
    await draw();
  }, 10000);
  const ro = new ResizeObserver(() => data && draw());
  ro.observe(container);
  poller.start();
  return { destroy() { poller.stop(); ro.disconnect(); } };
}

/* propgrid whose rows can be selected: rows are { key, label, value } */
export function selectableProps(onSelect) {
  const tbody = h('tbody');
  const el = h('table', { class: 'x-propgrid', role: 'grid', 'aria-label': 'Configuration' }, tbody);
  let selected = null;
  let handlers = {};

  function mark(key) {
    selected = key;
    for (const tr of tbody.children) {
      const on = tr.dataset.key === key;
      tr.classList.toggle('is-selected', on);
      tr.setAttribute('aria-selected', String(on));
      tr.tabIndex = on || (!key && tr === tbody.firstChild) ? 0 : -1;
    }
    if (onSelect) onSelect(key);
  }

  return {
    el,
    selected: () => selected,
    onActivate(fn) { handlers.activate = fn; },
    set(rows) {
      if (selected && !rows.some(r => r.key === selected)) selected = null;
      tbody.replaceChildren(...rows.map(r => h('tr', {
        class: ['x-prop', r.key === selected && 'is-selected'], dataset: { key: r.key }, role: 'row',
        tabindex: r.key === selected ? '0' : '-1', 'aria-selected': String(r.key === selected),
        onclick: () => mark(r.key),
        ondblclick: () => handlers.activate && handlers.activate(r.key),
        onkeydown: e => {
          const sib = e.key === 'ArrowDown' ? e.currentTarget.nextElementSibling : e.key === 'ArrowUp' ? e.currentTarget.previousElementSibling : null;
          if (sib) { e.preventDefault(); sib.focus(); mark(sib.dataset.key); }
          else if (e.key === 'Enter' && handlers.activate) handlers.activate(r.key);
        },
      }, h('th', { class: 'x-prop-key', scope: 'row' }, r.icon && icon(r.icon), r.label), h('td', { class: 'x-prop-val' }, r.value))));
      if (!selected && tbody.firstChild) tbody.firstChild.tabIndex = 0;
      if (onSelect) onSelect(selected);
    },
  };
}
