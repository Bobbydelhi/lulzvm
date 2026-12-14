import { h } from '../util.js';

const LIMIT = 4;

/* Short, self-dismissing message in the corner; errors stay longer. */
export function toast(text, { type = 'info' } = {}) {
  const root = document.getElementById('toast-root');
  let timer = null;
  const dismiss = () => { clearTimeout(timer); el.remove(); };
  const el = h('div', { class: 'x-toast x-toast--' + type },
    h('span', { class: 'x-toast-text' }, text),
    h('button', { class: 'x-toast-close', type: 'button', 'aria-label': 'Dismiss', onclick: dismiss }));
  while (root.children.length >= LIMIT) root.firstElementChild.remove();
  root.append(el);
  timer = setTimeout(dismiss, type === 'error' ? 9000 : 4000);
}
