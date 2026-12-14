import { h, fmtBytes } from '../util.js';
import { upload } from '../api.js';
import { openWindow, errorBox, field, select, setFieldError, clearFieldErrors } from '../ui/window.js';
import { loadCluster, poolsWith, enterSubmits } from './common.js';

const FILE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/** Resolves with { pool, filename } after a successful upload, null otherwise. */
export async function openUploadIso({ pool } = {}) {
  let pools;
  try {
    pools = poolsWith((await loadCluster()).pools, 'iso');
  } catch (err) {
    await errorBox(err);
    return null;
  }
  if (!pools.length) {
    await errorBox(new Error('No storage is configured for ISO images.'), 'Upload');
    return null;
  }

  const fPool = field('Storage:', select(pools.map(p => ({ value: p.storage, label: p.storage })), { value: pool }), { required: true });
  const file = h('input', { class: 'x-input', type: 'file', accept: '.iso,application/x-iso9660-image' });
  const fFile = field('File:', file, { required: true });
  const bar = h('div', { class: 'x-gauge x-gauge--ok' }, h('div', { class: 'x-gauge-bar' }), h('span', { class: 'x-gauge-text' }, ''));
  const row = h('div', { class: 'x-gauge-row' }, h('span', { class: 'x-gauge-label' }, 'Progress'), bar);
  const body = h('form', { class: 'x-form', onsubmit: e => e.preventDefault() }, fPool, fFile);

  let ctl = null;
  let result = null;
  file.addEventListener('change', () => clearFieldErrors(body));
  const fill = bar.querySelector('.x-gauge-bar');
  const text = bar.querySelector('.x-gauge-text');

  const win = openWindow({
    title: 'Upload',
    body,
    cls: 'x-window--sm',
    onClose: () => ctl && ctl.abort(),
    buttons: [
      { text: 'Cancel', value: false },
      {
        text: 'Upload', id: 'btn-upload-go', primary: true,
        async onClick() {
          clearFieldErrors(body);
          const f = file.files[0];
          if (!f) { setFieldError(fFile, 'Select an ISO image'); file.focus(); return false; }
          if (!f.name.toLowerCase().endsWith('.iso')) { setFieldError(fFile, 'Only .iso files can be uploaded'); return false; }
          if (!FILE_NAME.test(f.name)) { setFieldError(fFile, 'The file name may only contain letters, digits, dots, hyphens and underscores. Rename the file first.'); return false; }
          if (!f.size) { setFieldError(fFile, 'The file is empty'); return false; }

          ctl = new AbortController();
          const target = fPool.control.value;
          const goBtn = win.footer.querySelector('#btn-upload-go');
          goBtn.disabled = true;
          fPool.control.disabled = true;
          file.disabled = true;
          body.append(row);
          try {
            await upload(`/storage/${encodeURIComponent(target)}/upload`, f, frac => {
              fill.style.width = (frac * 100).toFixed(1) + '%';
              text.textContent = `${Math.floor(frac * 100)}% (${fmtBytes(frac * f.size)} of ${fmtBytes(f.size)})`;
            }, ctl.signal);
            result = { pool: target, filename: f.name };
            return true;
          } catch (err) {
            if (!ctl.signal.aborted) await errorBox(err, 'Upload failed');
            goBtn.disabled = false;
            fPool.control.disabled = false;
            file.disabled = false;
            row.remove();
            return false;
          } finally {
            ctl = null;
          }
        },
      },
    ],
  });
  const go = win.footer.querySelector('#btn-upload-go');
  enterSubmits(body, () => go);
  await win.done;
  return result;
}
