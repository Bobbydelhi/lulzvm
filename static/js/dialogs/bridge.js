import { api } from '../api.js';
import { openWindow, errorBox, checkbox, setFieldError, clearFieldErrors } from '../ui/window.js';
import { form, textField, enterSubmits } from './common.js';

const NAME = /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/;
const IFACE = /^[A-Za-z0-9_.-]{1,15}$/;
const CIDR = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/(\d{1,2})$/;

function validCidr(v) {
  const m = CIDR.exec(v);
  return !!m && m.slice(1, 5).every(o => Number(o) <= 255) && Number(m[5]) <= 32;
}

/** Create or edit a Linux bridge. Resolves with the saved config, or null if cancelled. */
export function openBridge({ bridge } = {}) {
  const editing = !!bridge;
  const fName = textField('Name:', { value: editing ? bridge.iface : '', readOnly: editing, placeholder: 'lulzbr1', maxlength: 15, spellcheck: 'false', autocomplete: 'off' }, { required: true });
  const fAddr = textField('IPv4/CIDR:', { value: (editing && bridge.address) || '', placeholder: '10.0.0.1/24', spellcheck: 'false' });
  const fPorts = textField('Bridge ports:', { value: (editing && bridge.bridge_ports) || '', placeholder: 'eth0', spellcheck: 'false' }, { hint: 'space-separated' });
  const fAuto = checkbox('Autostart', { checked: editing ? !!bridge.autostart : true });
  const body = form(fName, fAddr, fPorts, fAuto);

  const read = () => {
    clearFieldErrors(body);
    const name = fName.control.value.trim();
    const address = fAddr.control.value.trim();
    const ports = fPorts.control.value.split(/[\s,]+/).filter(Boolean);
    let valid = true;
    if (!NAME.test(name)) { setFieldError(fName, 'Start with a letter; letters, digits, dots, hyphens and underscores only, up to 15 characters'); valid = false; }
    if (address && !validCidr(address)) { setFieldError(fAddr, 'Enter an IPv4 address in CIDR notation, e.g. 10.0.0.1/24'); valid = false; }
    const badPort = ports.find(p => !IFACE.test(p));
    if (badPort) { setFieldError(fPorts, `Invalid interface name: ${badPort}`); valid = false; }
    if (!valid) { body.querySelector('.is-invalid .x-input').focus(); return null; }
    return { name, address: address || null, autostart: fAuto.control.checked, interfaces: ports };
  };

  let saved = null;
  const win = openWindow({
    title: editing ? 'Edit: Linux Bridge' : 'Create: Linux Bridge',
    body,
    cls: 'x-window--sm',
    buttons: [
      { text: 'Cancel', value: null },
      {
        text: editing ? 'OK' : 'Create', id: 'btn-bridge-ok', primary: true,
        async onClick() {
          const cfg = read();
          if (!cfg) return false;
          try {
            saved = await api.put('/network/bridges/' + encodeURIComponent(cfg.name), cfg);
          } catch (err) {
            await errorBox(err);
            return false;
          }
          return true;
        },
      },
    ],
  });
  const ok = win.footer.querySelector('#btn-bridge-ok');
  enterSubmits(body, () => ok);
  return win.done.then(() => saved);
}
