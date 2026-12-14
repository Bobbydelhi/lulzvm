import { h } from '../util.js';

/*
 * columns: [{ key, title, num, sort: row => value | false, render: row => Node|string }]
 * Pass `table` to reuse an existing <table class="x-grid">, otherwise one is created.
 * rowClass(row) adds classes to the tr; rows are keyed by rowId(row).
 */
export function createGrid({ columns, rowId = r => r.id, rowClass, rowData, table, empty = 'No data', onSelect, onDblClick, onContext, label, sortKey = null, sortDir = 'asc' }) {
  const el = table || h('table', { class: 'x-grid' });
  el.setAttribute('role', 'grid');
  if (label) el.setAttribute('aria-label', label);
  const thead = h('thead');
  const tbody = h('tbody');
  el.replaceChildren(thead, tbody);

  let rows = [];
  let selected = null;
  let lastSig = null;
  let sort = sortKey ? { key: sortKey, dir: sortDir } : null;

  function sortBy(key) {
    sort = { key, dir: sort && sort.key === key && sort.dir === 'asc' ? 'desc' : 'asc' };
    renderHead();
    renderBody();
  }

  function renderHead() {
    thead.replaceChildren(h('tr', { role: 'row' }, columns.map(c => {
      const sortable = c.sort !== false && c.sort !== undefined;
      const th = h('th', {
        class: [c.num && 'num', sortable && 'is-sortable', sort && sort.key === c.key && 'is-sorted-' + sort.dir],
        role: 'columnheader', scope: 'col', tabindex: sortable ? '0' : null,
        'aria-sort': sort && sort.key === c.key ? (sort.dir === 'asc' ? 'ascending' : 'descending') : null,
        onclick: sortable ? () => sortBy(c.key) : null,
        onkeydown: sortable ? e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); sortBy(c.key); } } : null,
      }, c.title);
      return th;
    })));
  }

  function sorted() {
    if (!sort) return rows;
    const col = columns.find(c => c.key === sort.key);
    if (!col || typeof col.sort !== 'function') return rows;
    const dir = sort.dir === 'asc' ? 1 : -1;
    return [...rows].sort((a, b) => {
      const x = col.sort(a), y = col.sort(b);
      return (x < y ? -1 : x > y ? 1 : 0) * dir;
    });
  }

  function renderBody() {
    const list = sorted();
    if (!list.length) {
      tbody.replaceChildren(h('tr', { class: 'x-grid-empty' }, h('td', { colspan: columns.length, class: 'x-muted' }, empty)));
      return;
    }
    tbody.replaceChildren(...list.map(row => {
      const id = String(rowId(row));
      const tr = h('tr', {
        role: 'row', tabindex: '-1', dataset: { id, ...(rowData && rowData(row)) },
        class: [rowClass && rowClass(row), id === selected && 'is-selected'],
        'aria-selected': id === selected ? 'true' : null,
        onclick: () => select(id),
        ondblclick: onDblClick ? () => onDblClick(row) : null,
        oncontextmenu: onContext ? e => { e.preventDefault(); select(id); onContext(row, e); } : null,
        onkeydown: e => keyNav(e, tr, row),
      }, columns.map(c => h('td', { class: c.num && 'num', role: 'gridcell' }, c.render ? c.render(row) : row[c.key])));
      return tr;
    }));
    const sel = tbody.querySelector('tr.is-selected') || tbody.querySelector('tr');
    if (sel) sel.tabIndex = 0;
  }

  function keyNav(e, tr, row) {
    const move = { ArrowDown: tr.nextElementSibling, ArrowUp: tr.previousElementSibling }[e.key];
    if (move) { e.preventDefault(); move.focus(); select(move.dataset.id, false); }
    else if (e.key === 'Enter' && onDblClick) onDblClick(row);
  }

  function select(id, focus = true) {
    selected = id;
    for (const tr of tbody.querySelectorAll('tr')) {
      const on = tr.dataset.id === id;
      tr.classList.toggle('is-selected', on);
      tr.tabIndex = on ? 0 : -1;
      if (on) tr.setAttribute('aria-selected', 'true'); else tr.removeAttribute('aria-selected');
    }
    if (focus) tbody.querySelector('tr.is-selected')?.focus({ preventScroll: true });
    if (onSelect) onSelect(rows.find(r => String(rowId(r)) === id) || null);
  }

  renderHead();
  renderBody();

  return {
    el,
    setRows(next) {
      const sig = JSON.stringify(next);
      if (sig === lastSig) return;
      lastSig = sig;
      rows = next;
      if (selected != null && !rows.some(r => String(rowId(r)) === selected)) selected = null;
      renderBody();
    },
    getSelected: () => rows.find(r => String(rowId(r)) === selected) || null,
    select: id => select(String(id), false),
  };
}
