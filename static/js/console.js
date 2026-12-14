import { h } from './util.js';
import { getKey } from './api.js';

/* Fills host with a toolbar and the noVNC screen; destroy() closes the WebSocket. */
export function mountConsole(host, vmid) {
  let rfb = null;
  let dead = false;
  let wanted = false;

  const status = h('span', { class: 'x-console-status' }, 'Connecting...');
  const target = h('div', { class: 'x-console-view' });
  const screen = h('div', { class: 'x-console-screen' }, target);
  const btnCad = h('button', { class: 'x-btn', type: 'button', disabled: true, onclick: () => rfb && rfb.sendCtrlAltDel() }, 'Send Ctrl-Alt-Del');
  const btnReconnect = h('button', { class: 'x-btn', type: 'button', onclick: connect }, 'Reconnect');
  const btnFull = h('button', { class: 'x-btn', type: 'button', onclick: toggleFullscreen }, 'Fullscreen');

  host.replaceChildren(
    h('div', { class: 'x-toolbar' }, btnCad, btnReconnect, btnFull, h('span', { class: 'x-toolbar-fill' }), status),
    screen,
  );

  function setStatus(text, connected) {
    status.textContent = text;
    btnCad.disabled = !connected;
  }

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else screen.requestFullscreen().catch(() => {});
  }

  function drop() {
    wanted = false;
    if (rfb) {
      const old = rfb;
      rfb = null;
      try { old.disconnect(); } catch { /* already closed */ }
    }
  }

  async function connect() {
    drop();
    target.replaceChildren();
    setStatus('Connecting...', false);
    let RFB;
    try {
      RFB = (await import('/vendor/novnc/core/rfb.js')).default;
    } catch (e) {
      setStatus('Cannot load the VNC client: ' + e.message, false);
      return;
    }
    if (dead) return;

    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const url = `${proto}//${location.host}/api/vms/${encodeURIComponent(vmid)}/vnc`;
    const protocols = ['binary'];
    const key = getKey();
    if (key) protocols.push('bearer.' + key);

    wanted = true;
    const conn = new RFB(target, url, { wsProtocols: protocols });
    conn.scaleViewport = true;
    conn.resizeSession = false;
    rfb = conn;

    conn.addEventListener('connect', () => setStatus('Connected', true));
    conn.addEventListener('credentialsrequired', () => conn.sendCredentials({ password: '' }));
    conn.addEventListener('securityfailure', e => setStatus('Security failure: ' + (e.detail.reason || 'unknown'), false));
    conn.addEventListener('disconnect', e => {
      if (rfb !== conn) return;
      rfb = null;
      setStatus(wanted && !e.detail.clean ? 'Disconnected: connection lost or VM is not running' : 'Disconnected', false);
    });
  }

  connect();

  return {
    destroy() {
      dead = true;
      drop();
      if (document.fullscreenElement === screen) document.exitFullscreen();
    },
  };
}
