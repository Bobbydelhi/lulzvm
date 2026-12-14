import { h } from '../util.js';
import { store, nodes } from '../store.js';

const open = new Set(['dc']);
const seenNodes = new Set();

function matches(res, q) {
  const text = [res.vmid, res.name, res.storage, res.status, res.type === 'qemu' ? 'vm qemu' : res.type === 'lxc' ? 'ct lxc container' : res.type].join(' ').toLowerCase();
  return q.split(/\s+/).every(w => text.includes(w));
}

function model(query) {
  const q = query.trim().toLowerCase();
  const ns = nodes().map(n => {
    const kids = store.resources
      .filter(r => r.node === n.node && (r.type === 'qemu' || r.type === 'lxc') && (!q || matches(r, q)))
      .sort((a, b) => a.vmid - b.vmid)
      .map(r => ({ key: r.id, type: r.type, id: String(r.vmid), state: r.status, idText: String(r.vmid), label: `(${r.name})`, icon: r.type === 'qemu' ? 'vm' : 'ct', res: r }));
    const stores = store.resources
      .filter(r => r.node === n.node && r.type === 'storage' && (!q || matches(r, q)))
      .map(r => ({ key: r.id, type: 'storage', id: r.storage, label: `${r.storage} (${r.node})`, icon: 'storage', res: r }));
    return { key: n.id, type: 'node', id: n.node, label: n.node, icon: 'node', children: [...kids, ...stores], res: n, show: !q || kids.length || stores.length };
  }).filter(n => n.show);
  return [{ key: 'dc', type: 'dc', id: 'dc', label: 'Datacenter', icon: 'dc', children: ns, searching: !!q }];
}

export function createTree({ ul, onSelect, onContext }) {
  let selectedKey = null;
  let query = '';

  function makeNode(spec) {
    const li = h('li', { class: 'x-tree-node', role: 'treeitem', tabindex: '-1', dataset: { key: spec.key, type: spec.type, id: spec.id } },
      h('div', { class: 'x-tree-row' },
        h('span', { class: 'x-tree-toggle' }),
        h('span', { class: 'x-icon x-icon--' + spec.icon, 'aria-hidden': 'true' }),
        h('span', { class: 'x-tree-id' }),
        h('span', { class: 'x-tree-label' })));
    return li;
  }

  function sync(parent, specs, searching) {
    const existing = new Map([...parent.children].map(li => [li.dataset.key, li]));
    let prev = null;
    for (const spec of specs) {
      let li = existing.get(spec.key);
      existing.delete(spec.key);
      if (!li) li = makeNode(spec);
      update(li, spec, searching);
      const want = prev ? prev.nextSibling : parent.firstChild;
      if (li !== want) parent.insertBefore(li, want);
      prev = li;
    }
    for (const li of existing.values()) li.remove();
  }

  function update(li, spec, searching) {
    const kids = spec.children || [];
    const isOpen = kids.length > 0 && (searching || open.has(spec.key));
    li.classList.toggle('is-open', isOpen);
    li.classList.toggle('is-running', spec.state === 'running');
    li.classList.toggle('is-stopped', spec.state === 'stopped');
    li.classList.toggle('is-paused', spec.state === 'paused');
    li.setAttribute('aria-selected', String(spec.key === selectedKey));
    if (kids.length) li.setAttribute('aria-expanded', String(isOpen)); else li.removeAttribute('aria-expanded');
    const row = li.firstElementChild;
    row.classList.toggle('is-selected', spec.key === selectedKey);
    row.querySelector('.x-tree-toggle').classList.toggle('is-leaf', !kids.length);
    const idEl = row.querySelector('.x-tree-id');
    idEl.textContent = spec.idText || '';
    idEl.classList.toggle('is-hidden', !spec.idText);
    const lab = row.querySelector('.x-tree-label');
    if (lab.textContent !== spec.label) lab.textContent = spec.label;
    let sub = li.querySelector(':scope > ul');
    if (kids.length) {
      if (!sub) { sub = h('ul', { class: 'x-tree-children', role: 'group' }); li.append(sub); }
      sync(sub, kids, searching);
    } else if (sub) sub.remove();
    li._spec = spec;
  }

  function render() {
    const m = model(query);
    for (const n of m[0].children) if (!seenNodes.has(n.key)) { seenNodes.add(n.key); open.add(n.key); }
    sync(ul, m, m[0].searching);
    const tabStop = ul.querySelector('li[aria-selected="true"]') || ul.querySelector('li');
    for (const li of ul.querySelectorAll('li')) li.tabIndex = li === tabStop ? 0 : -1;
  }

  function visibleItems() {
    return [...ul.querySelectorAll('li')].filter(li => {
      for (let p = li.parentElement.closest('li'); p; p = p.parentElement.closest('li')) if (!p.classList.contains('is-open')) return false;
      return true;
    });
  }

  function toggle(li, force) {
    const key = li.dataset.key;
    const want = force ?? !li.classList.contains('is-open');
    if (want) open.add(key); else open.delete(key);
    render();
  }

  function activate(li) {
    const s = li._spec;
    onSelect(s.type, s.id);
  }

  function menuAt(li, x, y) {
    const s = li._spec;
    if (s.type === 'qemu' || s.type === 'lxc') onContext(s.res, x, y);
  }

  ul.setAttribute('role', 'tree');
  ul.setAttribute('aria-label', 'Resource tree');

  ul.addEventListener('click', e => {
    const li = e.target.closest('li');
    if (!li || !e.target.closest('.x-tree-row') || e.target.closest('li') !== li) return;
    if (e.target.closest('.x-tree-toggle') && !e.target.classList.contains('is-leaf')) { toggle(li); return; }
    li.focus();
    activate(li);
  });
  ul.addEventListener('dblclick', e => {
    const row = e.target.closest('.x-tree-row');
    if (row && row.parentElement._spec.children?.length) toggle(row.parentElement);
  });
  ul.addEventListener('contextmenu', e => {
    const row = e.target.closest('.x-tree-row');
    if (!row) return;
    e.preventDefault();
    const li = row.parentElement;
    activate(li);
    menuAt(li, e.clientX, e.clientY);
  });
  ul.addEventListener('keydown', e => {
    const li = e.target.closest('li');
    if (!li || e.target !== li) return;
    const items = visibleItems();
    const i = items.indexOf(li);
    const spec = li._spec;
    const focusItem = el => { if (el) { el.focus(); el.scrollIntoView({ block: 'nearest' }); } };
    switch (e.key) {
      case 'ArrowDown': focusItem(items[i + 1]); break;
      case 'ArrowUp': focusItem(items[i - 1]); break;
      case 'Home': focusItem(items[0]); break;
      case 'End': focusItem(items[items.length - 1]); break;
      case 'ArrowRight':
        if (spec.children?.length) { if (!li.classList.contains('is-open')) toggle(li, true); else focusItem(li.querySelector('li')); }
        break;
      case 'ArrowLeft':
        if (li.classList.contains('is-open')) toggle(li, false);
        else focusItem(li.parentElement.closest('li'));
        break;
      case 'Enter': case ' ': activate(li); break;
      case 'ContextMenu': { const r = li.firstElementChild.getBoundingClientRect(); menuAt(li, r.left + 24, r.bottom); break; }
      case 'F10': if (e.shiftKey) { const r = li.firstElementChild.getBoundingClientRect(); menuAt(li, r.left + 24, r.bottom); break; } return;
      default: return;
    }
    e.preventDefault();
  });

  return {
    render,
    setQuery(q) { query = q; render(); },
    select(key) {
      selectedKey = key;
      if (key) {
        // make sure ancestors are expanded so the selection is visible
        let changed = false;
        const li0 = ul.querySelector(`li[data-key="${CSS.escape(key)}"]`);
        for (let p = li0 && li0.parentElement.closest('li'); p; p = p.parentElement.closest('li')) {
          if (!open.has(p.dataset.key)) { open.add(p.dataset.key); changed = true; }
        }
        if (changed || !li0) open.add('dc');
      }
      render();
      ul.querySelector('li[aria-selected="true"] > .x-tree-row')?.scrollIntoView({ block: 'nearest' });
    },
    ensureOpen(...keys) { keys.forEach(k => open.add(k)); },
  };
}
