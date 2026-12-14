/*
 * Multi-step wizard on top of openWindow. steps: [{ id, title, intro, page, advanced, validate, onShow }];
 * pages keep their values across Back/Next, fields with class x-adv show only with Advanced.
 * onFinish({ startAfter }) may throw to keep the wizard open. Resolves with its result, or null if cancelled.
 */
import { h } from '../util.js';
import { openWindow, errorBox, checkbox } from './window.js';

export function openWizard({ title, steps, advanced = false, startAfter, finishText = 'Finish', onFinish }) {
  let index = 0;
  let reached = 0;
  let showAdvanced = false;
  let finished = false;

  const tabs = steps.map((s, i) => h('button', {
    class: 'x-wizard-tab', type: 'button', role: 'tab', dataset: { step: s.id },
    onclick: () => go(i),
  }, s.title));
  const pages = steps.map(s => {
    s.page.classList.add('x-wizard-page');
    s.page.dataset.step = s.id;
    if (s.intro) s.page.prepend(h('p', { class: 'x-step-intro' }, s.intro));
    return s.page;
  });

  const startBox = startAfter ? checkbox(startAfter, { id: 'wiz-start-after' }) : null;

  const advBox = advanced ? checkbox('Advanced', { id: 'wiz-advanced' }) : null;
  const btnBack = h('button', { id: 'btn-wiz-back', class: 'x-btn', type: 'button', onclick: () => go(prevIndex(index)) }, 'Back');
  const btnNext = h('button', { id: 'btn-wiz-next', class: 'x-btn x-btn--primary', type: 'button', onclick: () => go(nextIndex(index)) }, 'Next');
  const btnFinish = h('button', { id: 'btn-wiz-finish', class: 'x-btn x-btn--primary', type: 'button', onclick: finish }, finishText);

  advBox?.classList.add('x-footer-left');
  const footer = h('div', { class: 'x-window-footer' },
    advBox, h('span', { class: 'x-toolbar-fill' }), btnBack, btnNext, btnFinish);

  const body = h('div', { class: 'x-wizard' },
    h('div', { class: 'x-wizard-tabs', role: 'tablist' }, tabs),
    h('div', { class: 'x-wizard-pages' }, pages));

  const available = i => !steps[i].advanced || showAdvanced;
  function nextIndex(i) { let n = i + 1; while (n < steps.length && !available(n)) n++; return Math.min(n, steps.length - 1); }
  function prevIndex(i) { let n = i - 1; while (n > 0 && !available(n)) n--; return Math.max(n, 0); }
  const lastIndex = () => { let n = steps.length - 1; while (n > 0 && !available(n)) n--; return n; };

  function render() {
    steps.forEach((s, i) => {
      const tab = tabs[i];
      tab.classList.toggle('is-active', i === index);
      tab.classList.toggle('is-done', i < index && i <= reached);
      tab.classList.toggle('is-disabled', i > reached || !available(i));
      tab.classList.toggle('is-hidden', !available(i));
      tab.setAttribute('aria-selected', String(i === index));
      if (i === index) tab.setAttribute('aria-current', 'step'); else tab.removeAttribute('aria-current');
      tab.tabIndex = i === index ? 0 : -1;
      pages[i].classList.toggle('is-active', i === index);
    });
    const last = index === lastIndex();
    btnBack.disabled = index === 0;
    btnNext.classList.toggle('is-hidden', last);
    btnFinish.classList.toggle('is-hidden', !last);
  }

  function go(target) {
    if (target === index || target < 0 || !available(target)) return;
    if (target > index) {
      for (let i = index; i < target; i++) {
        if (steps[i].validate && !steps[i].validate()) { index = i; render(); steps[i].onShow?.(); return; }
      }
    }
    index = target;
    reached = Math.max(reached, index);
    render();
    steps[index].onShow?.();
    if (index === lastIndex() && startBox) pages[index].append(startBox);
    pages[index].querySelector('input:not([readonly]), select, textarea')?.focus({ preventScroll: true });
    pages[index].parentElement.scrollTop = 0;
  }

  async function finish() {
    for (let i = 0; i < steps.length; i++) {
      if (available(i) && steps[i].validate && !steps[i].validate()) { index = i; render(); return; }
    }
    btnFinish.disabled = true;
    try {
      const result = await onFinish({ startAfter: !!startBox && startBox.control.checked });
      finished = true;
      win.close(result === undefined ? true : result);
    } catch (err) {
      await errorBox(err);
    } finally {
      btnFinish.disabled = false;
    }
  }

  if (advBox) {
    advBox.control.addEventListener('change', () => {
      showAdvanced = advBox.control.checked;
      body.classList.toggle('is-advanced', showAdvanced);
      for (const el of body.querySelectorAll('.x-adv')) el.classList.toggle('is-hidden', !showAdvanced);
      if (!available(index)) index = prevIndex(index);
      render();
    });
    for (const el of body.querySelectorAll('.x-adv')) el.classList.add('is-hidden');
  }

  tabs.forEach(t => t.addEventListener('keydown', e => {
    const i = tabs.indexOf(t);
    const dir = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!dir) return;
    e.preventDefault();
    const n = dir > 0 ? nextIndex(i) : prevIndex(i);
    if (n <= reached) { go(n); tabs[n].focus(); }
  }));

  const win = openWindow({ title, body, footer, cls: 'x-window--wizard', initialFocus: btnNext });
  render();
  steps[0].onShow?.();
  pages[0].querySelector('input:not([readonly]), select, textarea')?.focus();

  const result = win.done.then(v => (finished ? v : null));
  result.win = win;
  return result;
}
