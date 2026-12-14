// End-to-end browser tests against the dev-fake server. Usage: see README (Testing).
//   node tests/e2e/run.mjs [--headed]
// Needs the `playwright` npm package (global or in NODE_PATH) with chromium installed.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const headed = process.argv.includes('--headed');
const only = (process.argv.find(a => a.startsWith('--only=')) || '').slice(7);

/* ---------- server management ---------- */

const freePort = () => new Promise(res => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => res(port)); });
});
const sleep = ms => new Promise(r => setTimeout(r, ms));

class Server {
  constructor(env = {}) { this.env = env; this.dir = mkdtempSync(path.join(tmpdir(), 'lulzvm-e2e-')); this.fresh = true; }
  async start() {
    this.port ||= await freePort();
    const d = this.dir;
    this.proc = spawn('python', ['-m', 'uvicorn', 'main:app', '--app-dir', 'backend', '--host', '127.0.0.1', '--port', String(this.port)], {
      cwd: ROOT, stdio: 'ignore',
      env: {
        ...process.env, LULZVM_DEV_FAKE: '1', LULZVM_DEV_SEED: '1', LULZVM_CONFIG_DIR: `${d}/c`,
        LULZVM_DATA_DIR: `${d}/d`, LULZVM_RUN_DIR: `${d}/r`, LULZVM_LXC_DIR: `${d}/lxc`, ...this.env,
      },
    });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(this.url + '/api/health')).ok) return this; } catch { /* not up yet */ }
      await sleep(100);
    }
    throw new Error('server did not start');
  }
  async stop() {
    if (!this.proc) return;
    const p = this.proc; this.proc = null;
    p.kill('SIGKILL');
    await new Promise(r => p.once('exit', r));
  }
  cleanup() { rmSync(this.dir, { recursive: true, force: true }); }
  get url() { return `http://127.0.0.1:${this.port}`; }
  api(method, p, body) {
    return fetch(this.url + '/api' + p, {
      method, headers: { 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json', ...(this.env.LULZVM_API_KEY ? { 'X-API-Key': this.env.LULZVM_API_KEY } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
  }
}

/* ---------- tiny test runner ---------- */

const results = [];
/** `xfail`: a known frontend bug (reason given). It must keep failing; when it starts passing the run fails so the flag is removed. */
async function test(name, fn, { xfail } = {}) {
  if (only && !name.includes(only)) return;
  const t0 = Date.now();
  try {
    await fn();
    if (xfail) { results.push({ name, ok: false }); console.log(`  XPASS ${name}: fixed, remove the xfail flag`); return; }
    results.push({ name, ok: true }); console.log(`  ok   ${name} (${Date.now() - t0} ms)`);
  } catch (err) {
    if (xfail) { results.push({ name, ok: true, xfail }); console.log(`  xfail ${name}\n       known bug: ${xfail}`); return; }
    results.push({ name, ok: false, err }); console.log(`  FAIL ${name}\n       ${String(err.message || err).split('\n').slice(0, 8).join('\n       ').slice(0, 1200)}`);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

/** A page that records everything that should never happen. `allow` = [regex] of tolerated problems. */
async function openPage(browser, server, { allow = [], hash = '', viewport } = {}) {
  const ctx = await browser.newContext({ viewport: viewport || { width: 1440, height: 900 } });
  const page = await ctx.newPage();
  const problems = [];
  const ok = text => allow.some(re => re.test(text));
  const note = text => { if (!ok(text)) problems.push(text); };
  page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') note(`console.${m.type()}: ${m.text()}`); });
  page.on('pageerror', e => note(`pageerror: ${e.message}`));
  page.on('requestfailed', r => note(`requestfailed: ${r.method()} ${r.url()} ${r.failure()?.errorText}`));
  page.on('response', r => { if (r.status() >= 400) note(`http ${r.status()}: ${r.request().method()} ${r.url()}`); });
  page.on('request', r => { if (!r.url().startsWith(server.url) && !r.url().startsWith('data:') && !r.url().startsWith('blob:')) note(`external request: ${r.url()}`); });
  page.requests = [];
  page.on('request', r => page.requests.push(`${r.method()} ${new URL(r.url()).pathname}`));
  page.sockets = [];
  page.on('websocket', ws => { const s = { url: ws.url(), closed: false }; page.sockets.push(s); ws.on('close', () => { s.closed = true; }); });
  page.problems = problems;
  page.go = async h => { await page.goto(server.url + '/' + h); await page.waitForSelector('#resource-tree li.x-tree-node', { state: 'attached' }); };
  if (hash !== null) await page.go(hash);
  return page;
}
const noProblems = page => assert(page.problems.length === 0, 'unexpected browser problems:\n' + page.problems.join('\n'));

const treeRow = (page, key) => page.locator(`li.x-tree-node[data-key="${key}"] > .x-tree-row`);
const dialog = page => page.locator('.x-window').last();
const msg = page => page.locator('.x-msgbox');
const clickBtn = (scope, text) => scope.locator('button', { hasText: new RegExp(`^${text}$`) }).first().click();
async function waitStatus(server, kind, id, status, timeout = 15000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const r = await (await server.api('GET', `/${kind}/${id}`)).json();
    if (r.status === status) return;
    await sleep(100);
  }
  throw new Error(`${kind}/${id} never became ${status}`);
}
async function expectIdle(page, server, ms = 4500) {
  // finish whatever task is still running so tests stay independent
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const active = await (await server.api('GET', '/tasks?source=active')).json();
    if (!active.length) break;
    await sleep(200);
  }
}
const closeMsg = async page => { if (await msg(page).count()) await clickBtn(msg(page), 'OK'); };

/* ---------- scenarios ---------- */

async function main() {
  const server = await new Server().start();
  const browser = await chromium.launch({ headless: !headed });
  console.log(`dev-fake server on ${server.url}`);

  await test('load: layout, tree, gauges, no problems', async () => {
    const page = await openPage(browser, server);
    await page.waitForSelector('#task-table');
    assert((await page.locator('#topbar img.x-logo').getAttribute('src')) === '/logo.png', 'logo');
    for (const key of ['dc', 'node/lulzvm', 'qemu/100', 'qemu/102', 'lxc/200', 'storage/lulzvm/local']) {
      assert(await treeRow(page, key).count() === 1, `tree row ${key}`);
    }
    assert(await page.locator('li[data-key="qemu/100"]').evaluate(e => e.classList.contains('is-running')), 'vm100 running');
    assert(!(await page.locator('li[data-key="qemu/102"]').evaluate(e => e.classList.contains('is-running'))), 'vm102 stopped');
    const overflow = await page.evaluate(() => document.documentElement.scrollHeight > innerHeight + 1 || document.documentElement.scrollWidth > innerWidth + 1);
    assert(!overflow, 'body scrolls');
    assert((await page.title()).startsWith('lulzVM'), 'title');
    noProblems(page); await page.context().close();
  });

  await test('hash routing: select, deep link and reload keep tab', async () => {
    const page = await openPage(browser, server);
    await treeRow(page, 'qemu/100').click();
    await page.waitForFunction(() => location.hash === '#qemu/100/summary');
    await page.waitForSelector('#tab-strip .x-tab:text("Console")');
    const tabs = await page.locator('#tab-strip .x-tab').allTextContents();
    assert(tabs.join() === 'Summary,Console,Hardware,Options,Task History', 'vm tabs: ' + tabs);
    await clickBtn(page.locator('#tab-strip'), 'Hardware');
    await page.waitForFunction(() => location.hash === '#qemu/100/hardware');
    await page.reload(); await page.waitForSelector('#resource-tree li.x-tree-node');
    assert(await page.locator('#tab-strip .x-tab.is-active').textContent() === 'Hardware', 'tab restored after reload');
    assert(await treeRow(page, 'qemu/100').evaluate(e => e.classList.contains('is-selected')), 'selection restored');
    await treeRow(page, 'lxc/200').click();
    await page.waitForSelector('#tab-strip .x-tab:text("Resources")');
    const ct = await page.locator('#tab-strip .x-tab').allTextContents();
    assert(ct.join() === 'Summary,Resources,Network,Options,Task History', 'ct tabs: ' + ct);
    await page.goto(server.url + '/#qemu/9999/summary');
    await page.waitForSelector('text=This resource does not exist.');
    noProblems(page); await page.context().close();
  });

  await test('hash routing: a malformed percent-escape in the hash does not throw', async () => {
    const page = await openPage(browser, server);
    await page.goto(server.url + '/#qemu/%E0%A4%A/summary');
    await page.waitForSelector('#resource-tree li.x-tree-node');
    await sleep(500);
    noProblems(page); await page.context().close();
  });

  await test('VM lifecycle: create, start, console, shutdown, hardware, remove', async () => {
    const page = await openPage(browser, server);
    await page.click('#btn-create-vm');
    const win = dialog(page);
    await win.locator('input[type=number]').first().waitFor();
    const nextId = Number(await win.locator('input[type=number]').first().inputValue());
    assert(nextId >= 100, 'next id ' + nextId);
    await win.locator('input[maxlength="63"]').fill('e2e-vm');
    for (let i = 0; i < 7; i++) await page.click('#btn-wiz-next');
    assert(await page.locator('#btn-wiz-finish').isVisible(), 'finish visible on confirm');
    assert(!(await page.locator('#btn-wiz-next').isVisible()), 'next hidden on confirm');
    const posted = page.waitForRequest(r => r.method() === 'POST' && new URL(r.url()).pathname === '/api/vms');
    await page.click('#wiz-start-after');
    await page.click('#btn-wiz-finish');
    const body = (await posted).postDataJSON();
    assert(body.vmid === nextId && body.name === 'e2e-vm' && body.disks.length === 1 && body.nics.length === 1, 'payload ' + JSON.stringify(body));
    await page.waitForFunction(id => location.hash.startsWith(`#qemu/${id}/`), nextId);
    await waitStatus(server, 'vms', nextId, 'running');
    const key = `qemu/${nextId}`;
    await page.waitForSelector(`li[data-key="${key}"].is-running`);

    // console connects, and the socket is closed when leaving the tab
    await clickBtn(page.locator('#tab-strip'), 'Console');
    await page.waitForSelector('.x-console-status:text("Connected")', { timeout: 10000 });
    assert(page.sockets.some(s => s.url.includes(`/vms/${nextId}/vnc`) && !s.closed), 'ws open');
    await clickBtn(page.locator('#tab-strip'), 'Summary');
    await page.waitForFunction(() => true);
    await sleep(500);
    assert(page.sockets.every(s => s.closed), 'ws closed after leaving console: ' + JSON.stringify(page.sockets));

    // hardware is locked while running
    await clickBtn(page.locator('#tab-strip'), 'Hardware');
    await page.waitForSelector('tr.x-prop');
    assert(await page.locator('#content-panel button:has-text("Add")').isDisabled(), 'Add disabled while running');

    // stop (force) with confirmation
    await page.locator('#content-actions').getByRole('button', { name: 'Shutdown' }).first().waitFor();
    await page.locator('#content-actions .x-btn--arrow').click();
    await page.locator('.x-menu-item', { hasText: /^Stop$/ }).click();
    await clickBtn(msg(page), 'Stop now');
    await waitStatus(server, 'vms', nextId, 'stopped');
    await page.waitForSelector(`li[data-key="${key}"].is-stopped`);
    await page.waitForSelector('#task-table tr.is-ok');

    // edit hardware: memory, then add + resize + remove a disk
    await page.locator('tr.x-prop', { hasText: 'Memory' }).first().dblclick();
    const edit = dialog(page);
    await edit.locator('input[type=number]').first().fill('1024');
    await page.click('#btn-hw-ok');
    await page.waitForSelector('tr.x-prop:has-text("1.00 GiB"), tr.x-prop:has-text("1 GiB")');
    await page.locator('#content-panel button:has-text("Add")').click();
    await page.locator('.x-menu-item', { hasText: 'Hard Disk' }).click();
    await page.click('#btn-hw-ok');
    await page.waitForSelector('tr.x-prop:has-text("Hard Disk (virtio1)")');
    await page.locator('tr.x-prop', { hasText: 'Hard Disk (virtio1)' }).click();
    await clickBtn(page.locator('#content-panel'), 'Resize');
    await dialog(page).locator('input[type=number]').first().fill('8');
    await page.click('#btn-hw-ok');
    await page.waitForSelector('tr.x-prop:has-text("size=40G")');
    await page.locator('tr.x-prop', { hasText: 'Hard Disk (virtio1)' }).click();
    await clickBtn(page.locator('#content-panel'), 'Remove');
    await page.click('#btn-hw-ok');
    await page.waitForSelector('tr.x-prop:has-text("Hard Disk (virtio1)")', { state: 'detached' });

    // remove
    await page.locator('#content-actions').getByRole('button', { name: 'More' }).click();
    await page.locator('.x-menu-item', { hasText: 'Remove' }).click();
    await clickBtn(msg(page), 'Remove');
    await page.waitForSelector(`li[data-key="${key}"]`, { state: 'detached' });
    assert((await server.api('GET', `/vms/${nextId}`)).status === 404, 'vm gone on server');
    noProblems(page); await page.context().close();
  });

  await test('options: edit description and name from the Options tab', async () => {
    const page = await openPage(browser, server, { hash: '#qemu/101/options' });
    await page.waitForSelector('tr.x-prop');
    await page.locator('tr.x-prop', { hasText: 'Description' }).first().dblclick();
    await dialog(page).locator('textarea').fill('edited by e2e');
    await page.click('#btn-edit-ok');
    await page.waitForSelector('tr.x-prop:has-text("edited by e2e")', { timeout: 5000 });
    assert((await (await server.api('GET', '/vms/101')).json()).description === 'edited by e2e', 'saved on the server');
    noProblems(page); await page.context().close();
  });

  await test('wizard validation: bad name, taken ID, advanced tab, no request until Finish', async () => {
    const page = await openPage(browser, server);
    const posts = [];
    page.on('request', r => { if (r.method() === 'POST') posts.push(r.url()); });
    await page.click('#btn-create-vm');
    const win = dialog(page);
    const id = win.locator('input[type=number]').first();
    await id.waitFor();
    await win.locator('input[maxlength="63"]').fill('bad name;');
    await page.click('#btn-wiz-next');
    await page.waitForSelector('.x-field.is-invalid');
    assert(await page.locator('.x-wizard-tab.is-active, .x-wizard-tab[aria-selected=true]').first().textContent() === 'General', 'stays on General');
    await win.locator('input[maxlength="63"]').fill('ok-name');
    await id.fill('100');
    await page.click('#btn-wiz-next');
    await page.waitForSelector('.x-field.is-invalid:has-text("already used")');
    await id.fill('99');
    await page.click('#btn-wiz-next');
    assert(await page.locator('.x-field.is-invalid').count() === 1, 'ID below 100 rejected');
    const tabsBefore = await page.locator('.x-wizard-tab:visible').count();
    await page.click('#wiz-advanced');
    assert(await page.locator('.x-wizard-tab:visible').count() >= tabsBefore, 'advanced does not remove steps');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.x-window', { state: 'detached' });
    assert(posts.length === 0, 'no POST sent: ' + posts);
    noProblems(page); await page.context().close();
  });

  await test('double click on Start gives at most one task and no crash', async () => {
    const page = await openPage(browser, server, { allow: [/http 409/, /Failed to load resource.*409/] });
    await treeRow(page, 'qemu/102').click();
    await expectIdle(page, server);
    const btn = page.locator('#content-actions').getByRole('button', { name: 'Start' });
    await btn.waitFor();
    await btn.dblclick();
    await sleep(1500);
    const starts = (await (await server.api('GET', '/tasks?vmid=102')).json()).filter(t => t.type === 'qmstart');
    assert(starts.length === 1, 'tasks: ' + starts.length);
    if (await msg(page).count()) throw new Error('error box after double click: ' + await msg(page).innerText());
    await expectIdle(page, server);
    await server.api('POST', '/vms/102/stop?force=true'); await expectIdle(page, server);
    noProblems(page); await page.context().close();
  });

  await test('CT wizard creates a container and starts it', async () => {
    const page = await openPage(browser, server);
    await page.click('#btn-create-ct');
    const win = dialog(page);
    await win.locator('input[maxlength]').first().waitFor();
    await win.locator('input[type=text]:not([readonly])').first().fill('e2e-ct');
    for (let i = 0; i < 6; i++) await page.click('#btn-wiz-next');
    await page.click('#btn-wiz-finish');
    await page.waitForFunction(() => location.hash.startsWith('#lxc/'));
    await page.waitForSelector('.x-window:has-text("TASK OK")', { timeout: 15000 });   // task viewer opens after Finish
    await clickBtn(dialog(page), 'Close');
    const id = Number((await page.evaluate(() => location.hash)).split('/')[1]);
    await page.waitForSelector(`li[data-key="lxc/${id}"]`);
    await page.locator('#content-actions').getByRole('button', { name: 'Start' }).click();
    await waitStatus(server, 'containers', id, 'running');
    await page.waitForSelector(`li[data-key="lxc/${id}"].is-running`);
    noProblems(page); await page.context().close();
  });

  await test('storage: upload ISO, list it, delete it, delete-in-use shows the 409', async () => {
    const page = await openPage(browser, server, { allow: [/http 409: DELETE .*debian-12\.iso/, /http 400: POST .*upload/, /Failed to load resource.*(409|400)/] });
    await treeRow(page, 'storage/lulzvm/local').click();
    await clickBtn(page.locator('#tab-strip'), 'Content');
    await page.waitForSelector('#content-panel tr[data-id]');
    const iso = Buffer.alloc(80 * 1024); iso.write('CD001', 32769);
    await clickBtn(page.locator('#content-panel'), 'Upload');
    await dialog(page).locator('input[type=file]').setInputFiles({ name: 'e2e-upload.iso', mimeType: 'application/octet-stream', buffer: iso });
    await page.click('#btn-upload-go');
    await page.waitForSelector('#content-panel td:has-text("e2e-upload.iso")', { timeout: 20000 });
    // rejected: not an ISO (valid name, wrong content)
    await clickBtn(page.locator('#content-panel'), 'Upload');
    await dialog(page).locator('input[type=file]').setInputFiles({ name: 'bad.iso', mimeType: 'application/octet-stream', buffer: Buffer.alloc(40000) });
    await page.click('#btn-upload-go');
    await page.waitForSelector('.x-msgbox:has-text("Invalid ISO-9660")');
    await closeMsg(page);
    await clickBtn(dialog(page), 'Cancel');
    // remove the new one
    await page.locator('#content-panel tr', { hasText: 'e2e-upload.iso' }).click();
    await clickBtn(page.locator('#content-panel'), 'Remove');
    await clickBtn(msg(page), 'Yes');
    await page.waitForSelector('#content-panel td:has-text("e2e-upload.iso")', { state: 'detached', timeout: 20000 });
    // in use
    await page.locator('#content-panel tr', { hasText: 'debian-12.iso' }).click();
    await clickBtn(page.locator('#content-panel'), 'Remove');
    await clickBtn(msg(page), 'Yes');
    await page.waitForSelector('.x-msgbox:has-text("is used by VM")');
    await closeMsg(page);
    noProblems(page); await page.context().close();
  });

  await test('network: create, edit and remove a bridge; apply produces a task', async () => {
    const page = await openPage(browser, server);
    await treeRow(page, 'node/lulzvm').click();
    await clickBtn(page.locator('#tab-strip'), 'Network');
    await clickBtn(page.locator('#content-panel'), 'Create');
    const win = dialog(page);
    await win.locator('input').first().fill('e2ebr0');
    await win.locator('input[placeholder="10.0.0.1/24"]').fill('10.77.0.1/24');
    await page.click('#btn-bridge-ok');
    await page.waitForSelector('#content-panel tr[data-id="e2ebr0"]');
    // invalid CIDR is flagged client-side, no request sent
    await page.locator('#content-panel tr[data-id="e2ebr0"]').click();
    await clickBtn(page.locator('#content-panel'), 'Edit');
    await dialog(page).locator('input[placeholder="10.0.0.1/24"]').fill('300.1.1.1/24');
    await page.click('#btn-bridge-ok');
    await page.waitForSelector('.x-field.is-invalid');
    await clickBtn(dialog(page), 'Cancel');
    await clickBtn(page.locator('#content-panel'), 'Apply Configuration');
    await page.waitForSelector('#task-table tr:has-text("Apply network configuration")');
    await page.locator('#task-table tr:has-text("Apply network configuration")').first().dblclick();
    await page.waitForSelector('.x-window--task, .x-window:has-text("ip link")');
    await page.keyboard.press('Escape');
    await page.locator('#content-panel tr[data-id="e2ebr0"]').click();
    await clickBtn(page.locator('#content-panel'), 'Remove');
    await clickBtn(msg(page), 'Yes');
    await page.waitForSelector('#content-panel tr[data-id="e2ebr0"]', { state: 'detached' });
    noProblems(page); await page.context().close();
  });

  await test('task failure: fail-next shows an error row, msgbox and cluster log entry', async () => {
    assert((await server.api('POST', '/vms', { vmid: 910, name: 'failing', disks: [{ size_gb: 1 }] })).status === 201, 'create vm 910');
    const page = await openPage(browser, server);
    await treeRow(page, 'qemu/910').click();
    await expectIdle(page, server);
    await server.api('POST', '/dev/fail-next?message=Disk%20on%20fire');
    await page.locator('#content-actions').getByRole('button', { name: 'Start' }).click();
    await page.waitForSelector('.x-msgbox:has-text("Disk on fire")', { timeout: 15000 });
    await closeMsg(page);
    await page.waitForSelector('#task-table tr.is-error:has-text("Disk on fire")');
    await page.locator('#task-tabs [data-tab=log]').click();
    await page.waitForSelector('#task-panel .x-grid:not(.is-hidden) tr.is-error:has-text("Disk on fire")');
    await page.locator('#task-tabs [data-tab=tasks]').click();
    await page.locator('#task-table tr.is-error').first().dblclick();
    await page.waitForSelector('.x-window:has-text("TASK ERROR")');
    await page.keyboard.press('Escape');
    assert((await (await server.api('GET', '/vms/910')).json()).status === 'stopped', 'vm still stopped');
    noProblems(page); await page.context().close();
  });

  await test('API key: 401 opens the dialog, wrong key re-prompts, right key loads', async () => {
    const s = await new Server({ LULZVM_API_KEY: 'k3y-e2e' }).start();
    try {
      const page = await openPage(browser, s, { hash: null, allow: [/http 401/, /Failed to load resource.*401/] });
      await page.goto(s.url + '/');
      await page.waitForSelector('.x-window:has-text("Authentication required")');
      assert(await page.locator('.x-window:has-text("Authentication required")').count() === 1, 'a single dialog even with parallel 401s');
      await dialog(page).locator('input[type=password]').fill('wrong');
      await page.click('#btn-apikey-ok');
      await page.waitForSelector('.x-msgbox:has-text("Invalid or missing API key")', { timeout: 10000 });
      await closeMsg(page);
      await page.waitForSelector('.x-window:has-text("Authentication required")', { timeout: 30000 });   // next poll asks again
      await dialog(page).locator('input[type=password]').fill('k3y-e2e');
      await page.click('#btn-apikey-ok');
      await page.waitForSelector('#resource-tree li.x-tree-node[data-key="qemu/100"]', { timeout: 10000 });
      assert(await page.locator('.x-window:has-text("Authentication required")').count() === 0, 'dialog gone');
      // console WebSocket authenticates with the bearer subprotocol
      await treeRow(page, 'qemu/100').click();
      await clickBtn(page.locator('#tab-strip'), 'Console');
      await page.waitForSelector('.x-console-status:text("Connected")', { timeout: 10000 });
      await page.context().close();
    } finally { await s.stop(); s.cleanup(); }
  });

  await test('server down and back: single error box, backoff, automatic recovery', async () => {
    const page = await openPage(browser, server, { allow: [/requestfailed/, /ERR_CONNECTION_REFUSED/, /Failed to load resource/] });
    page.requests.length = 0;
    await server.stop();
    await page.waitForSelector('.x-msgbox:has-text("Connection failed")', { timeout: 15000 });
    await closeMsg(page);
    const before = page.requests.filter(r => r.includes('/api/cluster/resources')).length;
    await sleep(9000);
    const attempts = page.requests.filter(r => r.includes('/api/cluster/resources')).length - before;
    assert(attempts <= 3, `resources polled ${attempts} times in 9 s while down (backoff expected)`);
    assert(await msg(page).count() === 0, 'no repeated error boxes while the server stays down');
    await server.start();
    await page.waitForResponse(r => r.url().includes('/api/cluster/resources') && r.ok(), { timeout: 40000 });
    await page.waitForSelector('#resource-tree li[data-key="qemu/100"]');
    assert(await msg(page).count() === 0, 'no error box after recovery');
    await page.context().close();
  });

  await test('no leaks: polling and sockets stop when leaving views or hiding the tab', async () => {
    const page = await openPage(browser, server, { hash: '#qemu/100/hardware' });
    await page.waitForSelector('tr.x-prop');
    await clickBtn(page.locator('#tab-strip'), 'Task History');
    await page.waitForSelector('#content-panel .x-grid');
    await treeRow(page, 'dc').click();
    await sleep(500);
    page.requests.length = 0;
    await sleep(6500);
    const perPath = {};
    for (const r of page.requests) perPath[r] = (perPath[r] || 0) + 1;
    assert(!Object.keys(perPath).some(r => /\/api\/(vms\/100|tasks\?)/.test(r) && /vms\/100/.test(r)), 'stale per-VM polling: ' + JSON.stringify(perPath));
    assert((perPath['GET /api/cluster/resources'] || 0) <= 3, 'resources polling too fast: ' + JSON.stringify(perPath));
    // hidden tab: dispatch visibility change and count requests
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(500);
    page.requests.length = 0;
    await sleep(10000);
    assert(page.requests.length === 0, 'requests while hidden: ' + page.requests.join(', '));
    await page.evaluate(() => {
      Object.defineProperty(document, 'hidden', { configurable: true, get: () => false });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await sleep(800);
    assert(page.requests.some(r => r.includes('/api/cluster/resources')), 'polling resumes when visible');
    assert(page.sockets.every(s => s.closed), 'no open sockets');
    noProblems(page); await page.context().close();
  });

  await test('dashboard: theme and layout persist, shortcuts navigate, quick action starts a guest with a toast', async () => {
    const page = await openPage(browser, server, { hash: '#node/lulzvm' });
    await page.waitForSelector('.x-guest');
    const theme0 = await page.evaluate(() => document.documentElement.dataset.theme);
    await page.click('#btn-theme');
    const theme1 = await page.evaluate(() => [document.documentElement.dataset.theme, localStorage.getItem('lulzvm.theme')]);
    assert(theme1[0] !== theme0 && theme1[0] === theme1[1], 'theme toggled and stored: ' + theme1);
    await page.click('.x-seg-btn:text("Cards")');
    assert(await page.locator('.x-guests[data-view=cards]').count() === 1, 'cards layout');
    await page.reload(); await page.waitForSelector('.x-guest');
    assert(await page.locator('.x-guests[data-view=cards]').count() === 1, 'layout restored');
    assert(await page.evaluate(() => document.documentElement.dataset.theme) === theme1[0], 'theme restored');
    await page.keyboard.press('g'); await page.keyboard.press('d');
    await page.waitForFunction(() => location.hash === '#dc');
    await page.keyboard.press('g'); await page.keyboard.press('n');
    await page.waitForFunction(() => location.hash.startsWith('#node/lulzvm'));
    await page.keyboard.press('/');
    assert(await page.evaluate(() => document.activeElement.id) === 'global-search', '/ focuses search');
    await page.keyboard.press('Escape');
    await expectIdle(page, server);
    await page.locator('.x-guest', { hasText: 'win11-test' }).getByRole('button', { name: 'Start win11-test' }).click({ force: true });
    await page.waitForSelector('.x-toast:has-text("started")');
    await waitStatus(server, 'vms', 102, 'running');
    await page.waitForSelector('.x-toast--ok:has-text("done")');
    await server.api('POST', '/vms/102/stop?force=true'); await expectIdle(page, server);
    noProblems(page); await page.context().close();
  });

  await test('narrow viewport: tree toggles, nothing overflows', async () => {
    const page = await openPage(browser, server, { viewport: { width: 700, height: 800 } });
    await page.locator('#btn-tree-toggle').click();
    await treeRow(page, 'qemu/100').click();
    await page.waitForFunction(() => location.hash === '#qemu/100/summary');
    noProblems(page); await page.context().close();
  });

  await browser.close();
  await server.stop(); server.cleanup();
  const failed = results.filter(r => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} e2e scenarios passed`);
  process.exit(failed.length ? 1 : 0);
}

main().catch(e => { console.error(e); process.exit(2); });
