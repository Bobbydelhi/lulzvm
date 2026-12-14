import { api } from '../api.js';
import { h } from '../util.js';
import { openWindow, errorBox, field, input, checkbox, setFieldError, clearFieldErrors } from '../ui/window.js';
import { button, toolbar, selectableProps } from './common.js';

/* Small edit dialog for one property. type: text | textarea | number | checkbox. Resolves the new value or undefined. */
export function editField({ title, label, type = 'text', value, min, max, hint, required = false }) {
  let control;
  let row;
  if (type === 'checkbox') {
    row = checkbox(label, { checked: !!value });
    control = row.control;
  } else {
    control = type === 'textarea'
      ? h('textarea', { class: 'x-input', rows: 4, value: value ?? '' })
      : input({ type, value: value ?? '', min, max, required: required || null });
    row = field(label + ':', control, { hint, required });
  }
  const form = h('form', { class: 'x-form' }, row);
  const win = openWindow({
    title, body: form, cls: 'x-window--sm',
    buttons: [
      { text: 'Cancel', value: undefined },
      {
        text: 'OK', value: true, primary: true, id: 'btn-edit-ok',
        onClick: w => {
          clearFieldErrors(form);
          if (type !== 'checkbox' && !control.checkValidity()) { setFieldError(row, control.validationMessage); return false; }
          w.result = type === 'checkbox' ? control.checked : type === 'number' ? Number(control.value) : control.value;
          return true;
        },
      },
    ],
  });
  form.addEventListener('submit', e => { e.preventDefault(); win.el.querySelector('#btn-edit-ok').click(); });
  return win.done.then(ok => (ok === true ? win.result : undefined));
}

/*
 * Property list with an Edit button. load(detail) returns rows
 * { key, label, value, edit? } where edit = { field, type, hint, min, max }
 * names the request field sent with PUT.
 */
export function propertyTab(el, { url, load, notice }) {
  let detail = null;
  let rows = [];
  const props = selectableProps(() => sync());
  const bEdit = button('Edit', { icon: 'edit', onClick: () => edit(props.selected()) });
  const bReload = button('Reload', { icon: 'refresh', onClick: () => refresh() });

  function sync() {
    const r = rows.find(x => x.key === props.selected());
    const can = !!(r && r.edit);
    bEdit.disabled = !can;
    bEdit.classList.toggle('is-disabled', !can);
  }

  async function refresh() {
    try {
      detail = await api.get(url);
      rows = load(detail);
      props.set(rows);
      sync();
    } catch (err) { await errorBox(err); }
  }

  async function edit(key) {
    const r = rows.find(x => x.key === key);
    if (!r || !r.edit) return;
    const value = await editField({ title: 'Edit: ' + r.label, label: r.label, value: detail[r.edit.field], ...r.edit });
    if (value === undefined) return;
    try {
      await api.put(url, { [r.edit.field]: value });
      await refresh();
    } catch (err) { await errorBox(err); }
  }

  props.onActivate(edit);
  el.replaceChildren(toolbar(bEdit, h('span', { class: 'x-toolbar-fill' }), bReload));
  if (notice) el.append(h('p', { class: 'x-note' }, notice));
  el.append(props.el);
  refresh();
  return { refresh };
}
