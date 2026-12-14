import { h } from '../util.js';

/*
 * tabs: [{ id, label }]. render(id, panel) fills the active panel and may
 * return { destroy }. Switching tabs calls onSelect(id); the caller decides
 * whether that re-renders (route change) or not.
 */
export function createTabs({ strip, body, tabs, active, onSelect, render }) {
  let current = null;
  let instance = null;
  const buttons = new Map();
  const panels = new Map();

  strip.replaceChildren();
  body.replaceChildren();
  for (const t of tabs) {
    const id = 'tab-' + t.id;
    const btn = h('button', {
      class: 'x-tab', type: 'button', role: 'tab', id, dataset: { tab: t.id },
      'aria-controls': 'panel-' + t.id, onclick: () => onSelect(t.id),
      onkeydown: e => {
        const i = tabs.findIndex(x => x.id === t.id);
        const n = e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? tabs.length - 1 : null;
        if (n == null) return;
        e.preventDefault();
        const target = tabs[(n + tabs.length) % tabs.length];
        onSelect(target.id);
        requestAnimationFrame(() => buttons.get(target.id)?.focus());
      },
    }, t.label);
    const panel = h('div', { class: 'x-tabpanel', role: 'tabpanel', id: 'panel-' + t.id, 'aria-labelledby': id });
    buttons.set(t.id, btn);
    panels.set(t.id, panel);
    strip.append(btn);
    body.append(panel);
  }

  function show(id) {
    if (!buttons.has(id)) id = tabs[0].id;
    if (instance && instance.destroy) instance.destroy();
    instance = null;
    if (current) panels.get(current).replaceChildren();
    current = id;
    for (const [k, b] of buttons) {
      b.classList.toggle('is-active', k === id);
      b.setAttribute('aria-selected', String(k === id));
      b.tabIndex = k === id ? 0 : -1;
      panels.get(k).classList.toggle('is-active', k === id);
    }
    instance = render(id, panels.get(id)) || null;
    return id;
  }

  show(active);
  return { show, destroy() { if (instance && instance.destroy) instance.destroy(); } };
}
