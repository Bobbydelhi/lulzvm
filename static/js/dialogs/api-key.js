import { h } from '../util.js';
import { openWindow, field, input, setFieldError, clearFieldErrors } from '../ui/window.js';
import { enterSubmits } from './common.js';

/** Asks for the API key. Resolves with the key, or null if dismissed. */
export function openApiKey() {
  const key = input({ type: 'password', autocomplete: 'off', spellcheck: 'false', name: 'api-key' });
  const f = field('API key:', key, { required: true });
  const body = h('form', { class: 'x-form', onsubmit: e => e.preventDefault() },
    h('p', 'This server requires an API key. Enter the value of LULZVM_API_KEY.'),
    f);

  const win = openWindow({
    title: 'Authentication required',
    body,
    cls: 'x-window--sm',
    initialFocus: key,
    buttons: [
      { text: 'Cancel', value: false },
      {
        text: 'OK', id: 'btn-apikey-ok', value: true, primary: true,
        onClick() {
          clearFieldErrors(body);
          if (key.value.trim()) return true;
          setFieldError(f, 'Enter the API key');
          key.focus();
          return false;
        },
      },
    ],
  });
  const ok = win.footer.querySelector('#btn-apikey-ok');
  enterSubmits(body, () => ok);
  return win.done.then(v => (v === true ? key.value.trim() : null));
}
