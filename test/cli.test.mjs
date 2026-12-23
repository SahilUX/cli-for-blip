// Run with: node --test
// Runs blip.mjs against a fake Blip on a unix socket, with a throwaway HOME. No Blip needed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, appendFileSync, existsSync, readFileSync, statSync, realpathSync, symlinkSync, openSync, chmodSync, renameSync } from 'node:fs';
import { scryptSync, randomBytes } from 'node:crypto';
import { tmpdir, hostname } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runtimePaths } from '../platform.mjs';
import { fields, uv } from '../drpc.mjs';

const paths = (home) => runtimePaths(home, process.platform);
const DRPC = new URL('../drpc.mjs', import.meta.url).href;
const CLI = join(dirname(fileURLToPath(import.meta.url)), '..', 'blip.mjs');
const ld = (tag, b) => Buffer.concat([uv((tag << 3) | 2), uv(b.length), b]);
const s = (tag, v) => ld(tag, Buffer.from(v));
const vi = (tag, n) => Buffer.concat([uv(tag << 3), uv(n)]);
const frame = (kind, msg, data) => Buffer.concat([Buffer.from([(kind << 1) | 1]), uv(1), uv(msg), uv(data.length), data]);
const str = (f) => f?.value.toString('utf8');

const ME = { id: 'user-me', self: true, devices: [{ id: 'dev-here', name: 'server', here: true }, { id: 'dev-phone', name: 'Pixel 8' }] };
const OTHER = { id: 'user-other', self: false, devices: [{ id: 'dev-theirs', name: 'Laptop' }] };

function encodeState(st) {
  const parts = [];
  if (st.email) parts.push(ld(201, Buffer.concat([s(203, st.email), s(204, st.deviceId ?? 'dev-here')])));
  else parts.push(ld(200, vi(1, st.reg ?? 0)));                        // Registration.status
  // A user's fields as Blip sends them: email 1, display name 2, devices 7, id 8, accepted-contact flag 9, is_self 10. A device has kind 2 and, only on your own, a name 3.
  const users = (st.users ?? []).map((u) => ld(1, Buffer.concat([s(1, u.id), ld(2, Buffer.concat([
    ...(u.email ? [s(1, u.email)] : []), ...(u.name ? [s(2, u.name)] : []), s(8, u.id8 ?? u.id), ...(u.contact ? [vi(9, 1)] : []), vi(10, u.self ? 1 : 0),
    ...u.devices.map((d) => ld(7, Buffer.concat([s(1, d.id), ld(2, Buffer.concat([s(1, d.id), ...(d.kind ? [vi(2, d.kind)] : []), ...(d.name ? [s(3, d.name)] : []), vi(6, d.here ? 1 : 0)]))])))]))])));
  parts.push(ld(500, Buffer.concat(users)));
  if (st.synced ?? true) parts.push(ld(400, vi(3, 1)));          // Messaging.initial_sync_complete
  if (st.config) parts.push(ld(100, Buffer.concat([vi(2, st.config.autoAcceptDisabled ? 1 : 0), ...(st.config.folder ? [s(4, st.config.folder)] : [])])));
  for (const t of st.transfers) parts.push(ld(600, Buffer.concat([s(1, t.id), ld(2, Buffer.concat([vi(700, t.direction ?? 2), vi(800, t.status), ...(t.saved ? [s(501, t.saved)] : []), ...(t.err ? [ld(600, s(2, t.err))] : []), ...(t.more ?? [])]))])));   // more: further fields, already encoded
  return ld(2, Buffer.concat(parts));
}

// A fake Blip that answers GetState from `st` and records Dispatch events. New transfers get status st.newStatus.
// Like drpc, it ends each reply with CloseSend and leaves the connection to the client.
async function fakeBlip(dir, st, { garbage = false } = {}) {
  st.transfers ??= []; st.newStatus ??= 8; st.events = [];
  const path = join(dir, 'sock');
  const server = net.createServer((c) => {
    let buf = Buffer.alloc(0); const got = [];
    c.on('error', () => {});
    c.on('data', (d) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {                                                      // frames: control, stream, msg, len, data (all varints < 128 here except len)
        if (buf.length < 4) break;
        let p = 3, len = 0, shift = 0, b;
        do { b = buf[p++]; len |= (b & 0x7f) << shift; shift += 7; } while (b & 0x80);
        if (buf.length < p + len) break;
        got.push({ kind: buf[0] >> 1, data: buf.subarray(p, p + len) }); buf = buf.subarray(p + len);
      }
      if (!got.some((f) => f.kind === 6)) return;
      const method = got[0].data.toString();
      if (garbage) return c.end(Buffer.concat([frame(2, 1, Buffer.from([0x12, 0x40, 0x01])), frame(5, 2, Buffer.alloc(0))]));
      if (method.endsWith('/Dispatch')) {
        const any = fields(fields(got[1].data)[0].value);
        const name = str(any.find((f) => f.tag === 1)).replace('type.googleapis.com/event.', '');
        const ev = fields(any.find((f) => f.tag === 2)?.value ?? Buffer.alloc(0));
        st.events.push({ name, ev });
        if (name === 'TransferCreateRequested') st.transfers.push({ id: str(ev[0]), status: st.newStatus });
        if (name === 'TransferInviteRequested' && st.failAfterInvite) st.failing = true;
        const acted = st.transfers.find((t) => ev[0] && t.id === str(ev[0]));
        if (acted && name === 'TransferAcceptanceRequested' && st.afterAccept) acted.status = st.afterAccept;
        if (acted && name === 'TransferResume' && acted.status === 6 && acted.resumable && st.afterResume) { acted.status = st.afterResume; }   // the engine's own conditions
        if (acted && name === 'TransferDeclineRequested') st.transfers.splice(st.transfers.indexOf(acted), 1);
        if (name === 'SendRegistrationCodeRequested') st.reg = 2;      // CodeSent
        if (name === 'RemoveDeviceThenLogout') { st.onLogout?.(); if (!st.stuck) st.email = ''; if (st.dieOnLogout) st.failing = true; }
        if (name === 'RegistrationRequested' && str(ev[0]) === '123456') st.email = 'me@example.com';
        return c.write(Buffer.concat([frame(2, 1, Buffer.alloc(0)), frame(6, 2, Buffer.alloc(0))]));
      }
      st.reads = (st.reads ?? 0) + 1;
      const step = st.transfers.length && st.steps?.shift();                                  // st.steps: what each read after the send changes in the transfer
      if (step) Object.assign(st.transfers.at(-1), step);
      if (st.syncAfter && st.reads >= st.syncAfter) { st.users = st.later; st.synced = true; }
      if (st.syncAt !== undefined && Date.now() >= st.syncAt) { st.users = st.later; st.synced = true; }
      if (st.failing) return c.write(frame(3, 2, Buffer.concat([Buffer.alloc(8), Buffer.from('boom')])));
      c.write(Buffer.concat([frame(2, 1, encodeState(st)), frame(6, 2, Buffer.alloc(0))]));
    });
  });
  await new Promise((r) => server.listen(path, r));
  return { path, close: () => server.close() };
}

function blip(home, sock, args, extraEnv = {}, { input, stdin = 'pipe' } = {}) {
  const env = { PATH: process.env.PATH, HOME: home, BLIP_SOCK: sock, BLIP_APP: join(home, 'no-app'), ...extraEnv };
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [CLI, ...args], { env, cwd: home, stdio: [stdin, 'pipe', 'pipe'] });
    if (input !== undefined) p.stdin.end(input);
    let out = '', err = '';
    p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => resolve({ code, out, err }));
  });
}

async function setup(st, opts) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const fake = await fakeBlip(home, st, opts);
  return { home, sock: fake.path, done: () => { fake.close(); rmSync(home, { recursive: true, force: true }); } };
}

test('devices lists only your own devices and marks this one', async () => {
  const { home, sock, done } = await setup({ email: 'me@example.com', users: [ME, OTHER] });
  const r = await blip(home, sock, ['devices']);
  done();
  assert.equal(r.code, 0);
  assert.equal(r.out, 'server (this device)\tdev-here\nPixel 8\tdev-phone\n');
});

test('send creates, fills and invites one transfer, then remembers the device privately', async () => {
  const st = { email: 'me@example.com', users: [ME, OTHER] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await blip(home, sock, ['send', 'a.txt', '--to', 'pixel 8']);
  const config = paths(home).config;
  const remembered = JSON.parse(readFileSync(config, 'utf8')).to, mode = statSync(config).mode & 0o777;
  done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(st.events.map((e) => e.name), ['TransferCreateRequested', 'TransferAddContentRequested', 'TransferInviteRequested']);
  assert.equal(str(st.events[1].ev[1]), join(home, 'a.txt'));
  assert.equal(remembered, 'pixel 8');
  assert.equal(mode, 0o600);
});

test('send never matches a device on someone else\'s account', async () => {
  const st = { email: 'me@example.com', users: [ME, OTHER] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await blip(home, sock, ['send', 'a.txt', '--to', 'Laptop']);
  done();
  assert.equal(r.code, 1);
  assert.match(r.err, /no such device "Laptop"/);
  assert.equal(st.events.length, 0);
});

test('send refuses folders that hold Blip\'s own data, and empty paths', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  mkdirSync(join(home, '.local/share/net.blip.Blip'), { recursive: true });
  const results = [];
  for (const p of [home, '/', join(home, '.local'), join(home, '.local/share/net.blip.Blip')]) results.push(await blip(home, sock, ['send', p, '--to', 'Pixel 8']));
  const empty = await blip(home, sock, ['send', '', '--to', 'Pixel 8']);
  done();
  for (const r of results) { assert.equal(r.code, 1); assert.match(r.err, /refusing to send .*Blip's own data/); }
  assert.equal(empty.code, 2);
  assert.equal(st.events.length, 0);
});

test('send refuses devices, FIFOs and links to them', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  execFileSync('mkfifo', [join(home, 'pipe')]);
  symlinkSync('/dev/null', join(home, 'null-link'));
  const results = [];
  for (const p of ['/dev/null', join(home, 'pipe'), join(home, 'null-link')]) results.push(await blip(home, sock, ['send', p, '--to', 'Pixel 8']));
  done();
  for (const r of results) { assert.equal(r.code, 1); assert.match(r.err, /refusing to send .*: not a regular file or folder/); }
  assert.equal(st.events.length, 0);
});

test('native startup reports missing installation', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  try {
    const r = await blip(home, join(home, 'sock'), ['start']);
    assert.equal(r.code, 1);
    assert.match(r.err, /Blip is not installed/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('native startup checks its library and socket name', { skip: !['linux', 'darwin'].includes(process.platform) }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  try {
    const env = { BLIP_APP: process.execPath, BLIP_LIB: join(home, 'missing.so') };
    const missing = await blip(home, join(home, 'sock'), ['start'], env);
    assert.equal(missing.code, 1); assert.match(missing.err, /Blip core is not installed/);
    const path = await blip(home, join(home, 'other-socket'), ['start'], { ...env, BLIP_LIB: process.execPath });
    assert.equal(path.code, 1); assert.equal(path.err, 'native startup requires BLIP_SOCK to end in /sock\n');
    const long = await blip(home, '/' + 'é'.repeat(60) + '/sock', ['start'], { ...env, BLIP_LIB: process.execPath });
    assert.equal(long.code, 1); assert.match(long.err, /socket path is too long/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test('send refuses /dev/stdin and links to it, which the app would open as its own stdin', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  symlinkSync('/dev/stdin', join(home, 'in-link'));
  const results = [];
  for (const p of ['/dev/stdin', join(home, 'in-link')]) results.push(await blip(home, sock, ['send', p, '--to', 'Pixel 8'], {}, { stdin: openSync(join(home, 'a.txt'), 'r') }));
  done();
  for (const r of results) { assert.equal(r.code, 1); assert.match(r.err, /refusing to send .*: not a regular file or folder/); }
  assert.equal(st.events.length, 0);
});

test('a dangling link named like an option is refused too', async () => {
  const { home, sock, done } = await setup({ email: 'me@example.com', users: [ME] });
  symlinkSync(join(home, 'gone'), join(home, '--help'));
  const r = await blip(home, sock, ['send', '--help']);
  done();
  assert.equal(r.code, 2); assert.match(r.err, /is a file but reads as an option/);
});

test('send ignores a remembered device that is not a string', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  mkdirSync(dirname(paths(home).config), { recursive: true });
  writeFileSync(paths(home).config, '{"to": 5}');
  const r = await blip(home, sock, ['send', 'a.txt']);                  // falls back to the only other device
  done();
  assert.equal(r.code, 0, r.err);
});

test('an error from Blip after the transfer exists keeps the transfer id, exit 3', async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 5, failAfterInvite: true };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await blip(home, sock, ['send', 'a.txt']);
  done();
  assert.equal(r.code, 3);
  assert.match(r.err, /drpc error: boom; transfer .* stays queued in Blip/);
});

test('login reads piped answers, and stops cleanly when the input ends', async () => {
  const st = { users: [] };
  const { home, sock, done } = await setup(st);
  const eof = await blip(home, sock, ['login', 'me@example.com'], { BLIP_DEVICE_NAME: ' ' }, { input: '' });
  const agent = fields(st.events.find((e) => e.name === 'SetUserAgent').ev[0].value);
  assert.equal(agent.find((f) => f.tag === 102).value, 5);
  assert.equal(str(agent.find((f) => f.tag === 300)), 'io.github.sahilux.blip-cli');
  assert.equal(str(agent.find((f) => f.tag === 301)), 'blip-cli');
  const sentName = str(st.events.find((e) => e.name === 'SendRegistrationCodeRequested').ev.find((f) => f.tag === 2));
  st.reg = 0;
  const piped = await blip(home, sock, ['login'], {}, { input: 'me@example.com\n123456\n' });
  done();
  assert.equal(eof.code, 1); assert.match(eof.err, /sign-in cancelled: no more input/);
  assert.equal(sentName, hostname().split('.')[0]);                     // a blank BLIP_DEVICE_NAME counts as unset
  assert.equal(piped.code, 0, piped.err); assert.match(piped.err, /signed in as me@example.com/);
});

test('a send that times out says the transfer is still queued', async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 5 };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await blip(home, sock, ['send', 'a.txt'], { BLIP_TIMEOUT_S: '1' });
  done();
  assert.equal(r.code, 3);
  assert.match(r.err, /timed out waiting .*stays queued in Blip/);
});

test('an unexpected reply is an error, not a reason to start a second Blip', async () => {
  const { home, sock, done } = await setup({}, { garbage: true });
  const r = await blip(home, sock, ['status']);
  done();
  assert.equal(r.code, 1);
  assert.match(r.err, /unexpected reply from Blip/);
  assert.doesNotMatch(r.err, /not installed|starting Blip/);
});

test('stop ignores a pid file that does not name a process blip started', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  mkdirSync(paths(home).own, { recursive: true });
  writeFileSync(join(paths(home).own, 'pid'), '-1');
  const r = await blip(home, join(home, 'no-sock'), ['stop']);
  const left = existsSync(join(paths(home).own, 'pid'));
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 0);
  assert.equal(r.err, 'Blip is not running\n');
  assert.equal(left, false);
});

test('send matches a device by id, and treats an empty --to as unset', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const byId = await blip(home, sock, ['send', 'a.txt', '--to', 'dev-phone']);
  const empty = await blip(home, sock, ['send', 'a.txt', '--to=']);
  done();
  assert.equal(byId.code, 0, byId.err);
  assert.equal(empty.code, 0, empty.err);                             // falls back to the remembered device
});

test('send checks its arguments before it touches Blip', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, '--help'), 'x');
  writeFileSync(join(home, 'a.txt'), 'hi');
  const flagFile = await blip(home, sock, ['send', '--help', '--to', 'Pixel 8']);
  const badTimeout = await blip(home, sock, ['send', 'a.txt'], { BLIP_TIMEOUT_S: '0' });
  const missing = await blip(home, join(home, 'no-sock'), ['send', 'nope.txt']);
  const dashed = await blip(home, sock, ['send', '--to', 'Pixel 8', '--', '--help']);
  done();
  assert.equal(flagFile.code, 2); assert.match(flagFile.err, /is a file but reads as an option/);
  assert.equal(badTimeout.code, 2); assert.match(badTimeout.err, /BLIP_TIMEOUT_S must be a positive number/);
  assert.equal(missing.code, 1); assert.match(missing.err, /^not found: /);
  assert.equal(dashed.code, 0, dashed.err);
  assert.equal(st.events.filter((e) => e.name === 'TransferCreateRequested').length, 1);
});

test('status does not start Blip', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const r = await blip(home, join(home, 'no-sock'), ['status']);
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 1);
  assert.equal(r.out, 'Blip is not running (run: blip start)\nuntil it runs, nothing arrives here and paused transfers stay paused\n');
  assert.equal(r.err, '');
});

test('status says when Blip ended without blip stop, every time it is asked', { skip: process.platform !== 'linux' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const { own } = paths(home); mkdirSync(own, { recursive: true });
  writeFileSync(join(own, 'pid'), '4194999 1');                          // above the kernel's highest pid, so no such process
  const first = await blip(home, join(home, 'no-sock'), ['status']);
  const again = await blip(home, join(home, 'no-sock'), ['status']);
  rmSync(home, { recursive: true, force: true });
  assert.equal(first.code, 1);
  assert.match(first.out, /^Blip is not running \(run: blip start\)\nit ended without blip stop: .*app\.log\)\n/);
  assert.equal(again.out, first.out);
});

test('status tells a Blip that is still starting from one that is not running', { skip: process.platform !== 'linux' }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const { own } = paths(home); mkdirSync(own, { recursive: true });
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  const stat = readFileSync(`/proc/${child.pid}/stat`, 'utf8');
  writeFileSync(join(own, 'pid'), `${child.pid} ${stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]}`);
  const r = await blip(home, join(home, 'no-sock'), ['status']);
  child.kill();
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 1);
  assert.match(r.out, /^Blip was started but does not answer yet/);
  assert.doesNotMatch(r.out, /not running/);
});

test('status reads Blip once and never starts it, even if Blip stops meanwhile', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const sock = join(home, 'sock'), app = join(home, 'app'), launched = join(home, 'launched');
  writeFileSync(app, `#!/bin/sh\ntouch '${launched}'\n`, { mode: 0o700 });
  const reply = Buffer.concat([frame(2, 1, encodeState({ users: [], transfers: [] })), frame(6, 2, Buffer.alloc(0))]);
  const server = net.createServer((c) => { c.on('error', () => {}); c.once('data', () => { c.end(reply); server.close(); }); });
  await new Promise((r) => server.listen(sock, r));
  const r = await blip(home, sock, ['status'], { BLIP_APP: app, BLIP_LIB: app });
  const started = existsSync(launched);
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'Blip is running\nnot signed in (run: blip login)\n');
  assert.equal(started, false, 'status must not launch Blip');
});

test('native startup refuses a socket folder that others can write to', { skip: !['linux', 'darwin'].includes(process.platform) }, async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  const shared = join(home, 'shared'), app = join(home, 'app'), launched = join(home, 'launched');
  mkdirSync(shared); chmodSync(shared, 0o777);
  writeFileSync(app, `#!/bin/sh\ntouch '${launched}'\n`, { mode: 0o700 });
  const r = await blip(home, join(shared, 'sock'), ['start'], { BLIP_APP: app, BLIP_LIB: app });
  const started = existsSync(launched);
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 1);
  assert.equal(r.err, `refusing ${shared} for BLIP_SOCK: Blip keeps its cache there, so it must be a folder you own that no one else can write to\n`);
  assert.equal(started, false);
});

test('transfers reports an unknown id, and devices escapes control characters in names', async () => {
  const st = { email: 'me@example.com', users: [{ ...ME, devices: [{ id: 'dev-here', name: 'evil\x1b[2Jname', here: true }] }] };
  st.transfers = [{ id: 't1', status: 9 }];
  const { home, sock, done } = await setup(st);
  const unknown = await blip(home, sock, ['transfers', 'nope']);
  const devices = await blip(home, sock, ['devices']);
  done();
  assert.equal(unknown.code, 1); assert.match(unknown.err, /no such transfer: nope/);
  assert.equal(devices.out, 'evil\\u001b[2Jname (this device)\tdev-here\n');
});

test('a socket that is not a socket is refused', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-test-')));
  writeFileSync(join(home, 'fake-sock'), '');
  const r = await blip(home, join(home, 'fake-sock'), ['devices']);
  rmSync(home, { recursive: true, force: true });
  assert.equal(r.code, 1);
  assert.match(r.err, /refusing .*fake-sock: it is not a socket you own/);
});

// A detached child serving a minimal RPC state exercises the CLI's real Linux
// pid/starttime checks without a Blip installation or account.
test('native lifecycle starts one private daemon without display tools and stops only its own process', { skip: !['linux', 'darwin'].includes(process.platform), timeout: 15000 }, async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'blip-cli-life-')));
  const cache = join(home, 'shared-cache'), sock = join(cache, 'sock');
  mkdirSync(cache); chmodSync(cache, 0o750);
  const app = join(home, 'fake-core.mjs'), lib = join(home, 'fake.so');
  const env = { BLIP_APP: app, BLIP_LIB: lib, PATH: '/nonexistent' };
  t.after(async () => { await blip(home, sock, ['stop'], env); rmSync(home, { recursive: true, force: true }); });
  const helper = join(home, 'identity-helper');
  execFileSync('cc', ['-std=c11', '-O2', join(dirname(CLI), 'native/host.c'), '-ldl', '-o', helper]);
  writeFileSync(lib, 'fixture');
  const response = Buffer.concat([frame(2, 1, encodeState({ transfers: [] })), frame(6, 2, Buffer.alloc(0))]);
  writeFileSync(app, `#!${process.execPath}
import net from 'node:net';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
if (process.argv[2] === '--identity') {
  try { process.stdout.write(execFileSync(${JSON.stringify(helper)}, process.argv.slice(2))); }
  catch (e) { process.exit(e.status ?? 3); }
  process.exit(0);
}
const [lib, cache, data] = process.argv.slice(2);
fs.writeFileSync(data + '/launch.json', JSON.stringify({ args: process.argv.slice(2), tmp: process.env.TMPDIR, pid: process.pid }));
const server = net.createServer(c => {
  c.on('error', () => {});
  c.once('data', b => {
    const dispatch = b.includes(Buffer.from('/Dispatch'));
    if (dispatch) fs.appendFileSync(data + '/events', b);
    if (dispatch) setTimeout(() => { fs.writeFileSync(data + '/initialized', 'ready'); c.end(Buffer.from('050102000d010300', 'hex')); }, 500);
    else c.end(Buffer.from('${response.toString('hex')}', 'hex'));
  });
});
server.listen(cache + '/sock');
process.on('SIGTERM', () => server.close(() => process.exit(0)));
`, { mode: 0o700 });
  const firstStart = blip(home, sock, ['start'], env);
  const until = Date.now() + 3000;
  while (!existsSync(sock) && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
  assert.equal(existsSync(sock), true);
  // The second command sees a listening socket while initialization is still
  // in flight. It must wait for the starter, rather than returning early.
  const secondStart = await blip(home, sock, ['start'], env);
  assert.equal(existsSync(join(paths(home).data, 'initialized')), true);
  const starts = [await firstStart, secondStart];
  for (const r of starts) assert.equal(r.code, 0, r.err);
  assert.equal(starts.filter(r => /starting Blip/.test(r.err)).length, 1);
  const launch = JSON.parse(readFileSync(join(paths(home).data, 'launch.json'), 'utf8'));
  assert.deepEqual(launch.args, [lib, cache, paths(home).data]);
  assert.equal(launch.tmp, join(paths(home).own, 'tmp'));
  assert.ok(readFileSync(join(paths(home).data, 'events')).includes(Buffer.from('event.SetUserAgent')));
  assert.equal(statSync(cache).mode & 0o777, 0o750, 'custom directory permissions must be preserved');
  for (const path of [paths(home).data, paths(home).own]) assert.equal(statSync(path).mode & 0o777, 0o700);
  assert.equal(statSync(join(paths(home).own, 'app.log')).mode & 0o777, 0o600);
  const status = await blip(home, sock, ['status'], env);
  assert.equal(status.code, 0); assert.match(status.out, /running in the background/);
  const pidFile = join(paths(home).own, 'pid');
  const ownership = readFileSync(pidFile, 'utf8');
  if (process.platform === 'darwin') {
    renameSync(helper, `${helper}.absent`);
    const broken = await blip(home, sock, ['stop'], env);
    assert.equal(broken.code, 1); assert.match(broken.err, /could not verify Blip process/);
    assert.equal(readFileSync(pidFile, 'utf8'), ownership, 'helper failure must preserve the ownership record');
    assert.doesNotThrow(() => process.kill(launch.pid, 0));
    renameSync(`${helper}.absent`, helper);
  }
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => other.kill('SIGTERM'));
  let group, since;
  if (process.platform === 'darwin') {
    [, group, since] = execFileSync(helper, ['--identity', String(other.pid)], { encoding: 'utf8' }).trim().split(' ');
  } else {
    const raw = readFileSync(`/proc/${other.pid}/stat`, 'utf8');
    const st = raw.slice(raw.lastIndexOf(')') + 2).split(' ');
    group = st[2]; since = st[19];
  }
  assert.notEqual(group, String(other.pid));
  writeFileSync(pidFile, `${other.pid} ${since}`);
  const nonLeader = await blip(home, sock, ['stop'], env);
  assert.equal(nonLeader.code, 1); assert.match(nonLeader.err, /blip did not start it/);
  assert.doesNotThrow(() => process.kill(other.pid, 0), 'a matching timestamp without process-group ownership must be refused');
  other.kill('SIGTERM');
  writeFileSync(pidFile, `${launch.pid} incorrect-start-time`);
  const refused = await blip(home, sock, ['stop'], env);
  assert.equal(refused.code, 1); assert.match(refused.err, /blip did not start it/);
  assert.doesNotThrow(() => process.kill(launch.pid, 0), 'a mismatched start time must not signal the process');
  writeFileSync(pidFile, ownership);
  const stopped = await blip(home, sock, ['stop'], env);
  assert.equal(stopped.code, 0, stopped.err); assert.match(stopped.err, /Blip stopped/);
  assert.equal(existsSync(join(paths(home).own, 'tmp')), false);
  assert.throws(() => process.kill(launch.pid, 0), { code: 'ESRCH' });
});

test('stop refuses a running instance it did not start', async () => {
  const { home, sock, done } = await setup({ users: [] });
  try {
    const r = await blip(home, sock, ['stop']);
    assert.equal(r.code, 1);
    assert.equal(r.err, 'Blip is running, but blip did not start it (a service or the desktop app?). Stop it there\n');
  } finally { done(); }
});

test('send protects the active profile and the Mac desktop container through links', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  try {
    for (const data of [paths(home).data, join(home, 'Library/Group Containers/AY8UB8KTUX.blip')]) {
      mkdirSync(data, { recursive: true });
      if (process.platform === 'darwin') {
        const lower = await blip(home, sock, ['send', data.toLowerCase(), '--to', 'Pixel 8']);
        // This Mac uses case-insensitive APFS. On a case-sensitive volume the
        // alternate spelling may simply be absent, which is also safe.
        assert.equal(lower.code, 1); assert.match(lower.err, /Blip's own data|not found/);
      }
      const link = join(home, 'profile-link');
      symlinkSync(data, link);
      const r = await blip(home, sock, ['send', link, '--to', 'Pixel 8']);
      assert.equal(r.code, 1); assert.match(r.err, /Blip's own data/);
      rmSync(link);
    }
    if (process.platform === 'darwin') {
      // realpath keeps the Data volume firmlink and the /.nofollow prefix, which name the same files.
      for (const alias of [`/System/Volumes/Data${paths(home).data}`, `/.nofollow${paths(home).data}`, `/System/Volumes/Data${home}`, '/System/Volumes/Data']) {
        const r = await blip(home, sock, ['send', alias, '--to', 'Pixel 8']);
        assert.equal(r.code, 1, alias); assert.match(r.err, /Blip's own data/, alias);
      }
    }
    const linkedHome = `${home}-link`;
    symlinkSync(home, linkedHome);
    try {
      const desktop = realpathSync.native(join(home, 'Library/Group Containers/AY8UB8KTUX.blip'));
      const r = await blip(linkedHome, sock, ['send', desktop, '--to', 'Pixel 8']);
      assert.equal(r.code, 1); assert.match(r.err, /Blip's own data/);
    } finally { rmSync(linkedHome); }
    assert.equal(st.events.length, 0);
  } finally { done(); }
});

const IN = (id, status = 3, extra = {}) => ({ id, status, direction: 1, ...extra });

test('every command makes the folder incoming files go to, since the engine fails on a missing one', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['devices']);
  const made = existsSync(join(home, 'Downloads'));
  st.config = { folder: join(home, 'elsewhere/in') };
  const r2 = await blip(home, sock, ['devices']);
  const custom = existsSync(join(home, 'elsewhere/in'));
  done();
  assert.equal(r.code, 0); assert.equal(r2.code, 0);
  assert.ok(made); assert.ok(custom);
  assert.match(r.err, /created .*Downloads for incoming files/);
});

test('a folder that cannot be made is a warning, not a failure', async () => {
  const st = { email: 'me@example.com', users: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'Downloads'), 'a file in the way');
  const r = await blip(home, sock, ['devices']);
  done();
  assert.equal(r.code, 0);
  assert.match(r.err, /warning: can't use .*Downloads for incoming files/);
});

test('accept sends the transfer id, and --dir adds the folder', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [IN('t1'), IN('t2')], afterAccept: 5 };
  const { home, sock, done } = await setup(st);
  const a = await blip(home, sock, ['accept', 't1']);
  const b = await blip(home, sock, ['accept', 't2', '--dir', 'got']);
  done();
  assert.equal(a.code, 0, a.err); assert.equal(b.code, 0, b.err);
  assert.equal(a.out, 't1\tActive\n');
  const acc = st.events.filter((e) => e.name === 'TransferAcceptanceRequested');
  assert.equal(acc.length, 2);
  assert.equal(str(acc[0].ev[0]), 't1'); assert.equal(acc[0].ev.length, 1);
  assert.equal(str(acc[1].ev[1]), join(home, 'got'));
});

test('accept without an id takes every waiting incoming transfer and nothing else', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [IN('a'), IN('b'), IN('done', 8), { id: 'mine', status: 3 }], afterAccept: 5 };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['accept']);
  const none = await blip(home, sock, ['accept']);
  done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(st.events.filter((e) => e.name === 'TransferAcceptanceRequested').map((e) => str(e.ev[0])), ['a', 'b']);
});

test('accept and decline refuse outgoing, finished and unknown transfers', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [{ id: 'mine', status: 3 }, IN('done', 8)] };
  const { home, sock, done } = await setup(st);
  const out = await blip(home, sock, ['accept', 'mine']);
  const fin = await blip(home, sock, ['decline', 'done']);
  const none = await blip(home, sock, ['accept', 'nope']);
  const bare = await blip(home, sock, ['decline']);
  done();
  assert.equal(out.code, 1); assert.match(out.err, /outgoing transfer/);
  assert.equal(fin.code, 1); assert.match(fin.err, /already Completed/);
  assert.equal(none.code, 1); assert.match(none.err, /no such transfer: nope/);
  assert.equal(bare.code, 2);
  assert.equal(st.events.length, 0);
});

const EOF = 'unpack-files: copy: read: unexpected EOF';
const failure = (tag, msg, flags = []) => ld(tag, Buffer.concat([s(2, msg), ...flags.map((f) => vi(f, 1))]));   // TransferErr: action_required 3, fatal 4
const PAUSED = ({ resumable = true, fatal, remoteErr = 'connection lost', remoteMustAct, remoteFatal } = {}) => IN('t1', 6, { resumable, more: [
  failure(600, EOF, fatal ? [4] : []), ...(remoteErr ? [failure(601, remoteErr, [...(remoteMustAct ? [3] : []), ...(remoteFatal ? [4] : [])])] : []), ...(resumable ? [vi(900, 1)] : [])] });

test('accept resumes a paused incoming transfer with the resume event, not an acceptance', async () => {
  for (const [afterResume, out] of [[5, 't1\tActive\n'], [8, 't1\tCompleted\n']]) {
    const st = { email: 'me@example.com', users: [ME], transfers: [PAUSED()], afterResume };
    const { home, sock, done } = await setup(st);
    const r = await blip(home, sock, ['accept', 't1']);
    done();
    assert.equal(r.code, 0, r.err);
    assert.equal(r.out, out);
    assert.deepEqual(st.events.map((e) => [e.name, str(e.ev[0])]), [['TransferResume', 't1']]);
  }
});

test('a resume that still waits for the other device says so', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [PAUSED()], afterResume: 4 };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['accept', 't1'], { BLIP_TIMEOUT_S: '1' });
  done();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 't1\tPending\n');
  assert.match(r.err, /waiting for the other device/);
});

test('a resume that Blip does not act on, or cancels, fails with the error', async () => {
  for (const [afterResume, status] of [[undefined, 'Paused'], [9, 'Cancelled']]) {
    const st = { email: 'me@example.com', users: [ME], transfers: [PAUSED()], afterResume };
    const { home, sock, done } = await setup(st);
    const r = await blip(home, sock, ['accept', 't1'], { BLIP_TIMEOUT_S: '1' });
    done();
    assert.equal(r.code, 1);
    assert.match(r.err, new RegExp(`t1 did not resume: ${status} err=unpack-files: .*partial file in place`));
    assert.equal(r.out, '');
  }
});

test('a paused transfer Blip would not resume gets the reason, and no event', async () => {
  const cases = [
    [{ remoteErr: '' }, /has not reported that it paused too/],
    [{ fatal: true }, /has to be sent again/],
    [{ remoteFatal: true }, /has to be sent again/],
    [{ remoteMustAct: true }, /has to fix its error first/],
    [{}, /not resumable right now/],
  ];
  for (const [more, why] of cases) {
    const st = { email: 'me@example.com', users: [ME], transfers: [PAUSED({ resumable: false, ...more })], afterResume: 5 };
    const { home, sock, done } = await setup(st);
    const r = await blip(home, sock, ['accept', 't1']);
    done();
    assert.equal(r.code, 1);
    assert.match(r.err, why); assert.match(r.err, /Paused err=unpack-files/); assert.match(r.err, /partial file in place/);
    assert.equal(st.events.length, 0);
  }
});

test('a paused transfer cannot move to another folder or be declined, and accept without an id only points to it', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [PAUSED()], afterResume: 5 };
  const { home, sock, done } = await setup(st);
  const dir = await blip(home, sock, ['accept', 't1', '--dir', 'elsewhere']);
  const made = existsSync(join(home, 'elsewhere'));
  const decline = await blip(home, sock, ['decline', 't1']);
  const all = await blip(home, sock, ['accept']);
  st.transfers = [PAUSED({ resumable: false, fatal: true })];
  const final = await blip(home, sock, ['accept']);
  done();
  assert.equal(final.code, 0); assert.match(final.err, /t1 is paused \(Blip marks its error as final/);
  assert.equal(dir.code, 1); assert.match(dir.err, /--dir can't change/); assert.equal(made, false);
  assert.equal(decline.code, 1); assert.match(decline.err, /t1 is Paused; only a transfer that waits to be accepted can be declined/);
  assert.equal(all.code, 0); assert.match(all.err, /t1 is paused \(to resume it: blip accept t1\)/);
  assert.equal(st.events.length, 0);
});

test('decline sends the decline event and reports it', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [IN('t1')] };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['decline', 't1']);
  done();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 't1\tdeclined\n');
  assert.equal(st.events[0].name, 'TransferDeclineRequested');
});

test('an accept that leaves the transfer Invited fails with the engine\'s error', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [IN('t1', 3, { err: 'stat /x: no such file or directory' })] };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['accept', 't1'], { BLIP_TIMEOUT_S: '1' });
  done();
  assert.equal(r.code, 1);
  assert.match(r.err, /t1 is still Invited after accept: Invited err=stat \/x/);
});

test('transfers shows where a received transfer was saved', async () => {
  const st = { email: 'me@example.com', users: [ME], transfers: [IN('t1', 8, { saved: '/home/x/Downloads/a.txt' })] };
  const { home, sock, done } = await setup(st);
  const r = await blip(home, sock, ['transfers']);
  done();
  assert.equal(r.out, 't1\tin\tCompleted\tsaved=/home/x/Downloads/a.txt\n');
});

// What the engine (Linux 1.2.6) logged at logout, in a sandbox against a fake server.
const REMOVED = (id) => `2026/11/25 21:19:13 INFO reducing event type=*event.InsertAnalyticsEvent event="name:\\"DeviceRemove\\"  props:{key:\\"device_id\\"  value:\\"${id}\\"}"\n`;
const SIGNED_OUT = '2026/11/25 21:19:13 INFO reducing event type=*event.InsertAnalyticsEvent event="name:\\"SignOut\\""\n2026/11/25 21:19:13 INFO reducing event type=*event.Logout event=""\n';
const OFFLINE = '2026/11/25 21:19:17 ERROR removing device tag=UserHandler error="performing request: Delete \\"https://example.invalid/devices/dev-here\\": network failure"\n';
async function logout({ before = '', during = '', env = {}, noLog = false, ...more } = {}) {
  const st = { email: 'me@example.com', users: [ME], ...more };
  const { home, sock, done } = await setup(st);
  const log = join(paths(home).own, 'app.log');
  if (!noLog) { mkdirSync(dirname(log), { recursive: true }); writeFileSync(log, before); st.onLogout = () => appendFileSync(log, during); }
  const r = await blip(home, sock, ['logout'], env);
  done();
  return { ...r, events: st.events.map((e) => e.name) };
}

test('logout reports the device as removed only when the engine logged it', async () => {
  const r = await logout({ before: 'INFO older\n', during: REMOVED('dev-here') + SIGNED_OUT });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /signed out of me@example\.com and removed this device from your account/);
  assert.deepEqual(r.events, ['RemoveDeviceThenLogout']);
});

test('logout exits 4 when the removal is not confirmed', async () => {
  const cases = {
    'the removal failed': { during: OFFLINE + SIGNED_OUT },
    'the log says nothing': { during: SIGNED_OUT },
    'the engine logs elsewhere': { noLog: true },
    'an earlier logout was confirmed': { before: REMOVED('dev-here'), during: OFFLINE + SIGNED_OUT },
    'another device was removed': { during: REMOVED('dev-phone') + SIGNED_OUT },
    'a similar id was removed': { during: REMOVED('dev-here-2') + SIGNED_OUT },
    'the session has no device id': { deviceId: '', during: REMOVED('') + SIGNED_OUT },
    'other logged text imitates the line': { during: `2026/11/25 21:19:13 INFO reducing event type=*event.SomethingElse event="${REMOVED('dev-here').trim()}"\n${SIGNED_OUT}` },
  };
  for (const [what, opts] of Object.entries(cases)) {
    const r = await logout(opts);
    assert.equal(r.code, 4, `${what}: ${r.err}`);
    assert.match(r.err, /signed out of me@example\.com on this machine, but Blip did not confirm .* may still be listed there\. Remove it in Blip on another device/, what);
    assert.doesNotMatch(r.err, /and removed this device/, what);
  }
});

test('logout reads a log that a restart began anew', async () => {
  const home = { before: 'x'.repeat(4000) };
  const st = { email: 'me@example.com', users: [ME] };
  const s2 = await setup(st); const log = join(paths(s2.home).own, 'app.log');
  mkdirSync(dirname(log), { recursive: true }); writeFileSync(log, home.before);
  st.onLogout = () => writeFileSync(log, REMOVED('dev-here'));
  const r = await blip(s2.home, s2.sock, ['logout']);
  s2.done();
  assert.equal(r.code, 0, r.err);
});

test('logout with no one signed in does nothing', async () => {
  const r = await logout({ email: '' });
  assert.equal(r.code, 0);
  assert.equal(r.err.includes('not signed in'), true);
  assert.deepEqual(r.events, []);
});

test('logout exits 3 when Blip does not sign out in time or stops answering', async () => {
  const slow = await logout({ stuck: true, env: { BLIP_TIMEOUT_S: '1' } });
  assert.equal(slow.code, 3); assert.match(slow.err, /has not signed out after 1 s.*may still be listed on your account/);
  const lost = await logout({ dieOnLogout: true });
  assert.equal(lost.code, 3); assert.match(lost.err, /lost contact with Blip while signing out: .*may still be listed on your account/);
});

test('decline checks its arguments before anything else', async () => {
  const st = { users: [ME] };                                          // signed out
  const { home, sock, done } = await setup(st);
  const bare = await blip(home, sock, ['decline']);
  const dir = await blip(home, sock, ['decline', 't1', '--dir', 'x']);
  const offline = await blip(home, join(home, 'none'), ['decline']);
  done();
  for (const r of [bare, offline]) { assert.equal(r.code, 2); assert.match(r.err, /usage: blip decline <id>/); }
  assert.equal(dir.code, 2); assert.match(dir.err, /--dir only goes with accept/);
});

test('devices waits for the first sync after sign-in, and fails clearly without it', async () => {
  // Just after login the engine is signed in but has no device list until it syncs with Blip's server.
  const st = { email: 'me@example.com', users: [], synced: false, syncAfter: 4, later: [ME, OTHER] };
  const { home, sock, done } = await setup(st);
  const late = await blip(home, sock, ['devices']);
  Object.assign(st, { users: [], synced: false, syncAfter: 0 });
  const never = await blip(home, sock, ['devices'], { BLIP_TIMEOUT_S: '1' });
  Object.assign(st, { users: [OTHER], synced: true });
  const wrong = await blip(home, sock, ['devices'], { BLIP_TIMEOUT_S: '1' });
  done();
  assert.equal(late.code, 0, late.err);
  assert.equal(late.out, 'server (this device)\tdev-here\nPixel 8\tdev-phone\n');
  assert.equal(never.code, 1); assert.match(never.err, /has not loaded your devices from its server after 1 s \(is this machine online\?\)/);
  assert.equal(wrong.code, 1); assert.match(wrong.err, /can't tell which devices are yours \(is this a supported Blip version\?\)/);
});

test('send waits for the first sync instead of refusing', async () => {
  // The device list shows up 1.5 s after the command starts, well after send first asks for it.
  const st = { email: 'me@example.com', users: [], synced: false, syncAt: Date.now() + 1e9, later: [ME] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  st.syncAt = Date.now() + 1500;
  const r = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8']);
  done();
  assert.equal(r.code, 0, r.err);
  assert.equal(st.events[0].name, 'TransferCreateRequested');
  assert.equal(str(fields(st.events[0].ev[1].value)[1]), 'dev-phone');
});

test('a device list from before the sync is used only for an exact device id', async () => {
  const twin = { id: 'user-me', self: true, devices: [...ME.devices, { id: 'dev-phone-2', name: 'Pixel 8' }] };
  // Before the sync the engine still has an old list with one Pixel 8; the synced list has two.
  const st = { email: 'me@example.com', users: [ME], synced: false, syncAt: Date.now() + 1e9, later: [twin] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const env = { BLIP_TIMEOUT_S: '1' };
  for (const [dir, to] of [['cfg-name', 'Pixel 8'], ['cfg-id', 'dev-phone']]) { mkdirSync(join(home, dir, 'blip-cli'), { recursive: true }); writeFileSync(join(home, dir, 'blip-cli/config.json'), JSON.stringify({ to })); }
  const list = await blip(home, sock, ['devices'], env);
  const byName = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8'], env);
  const onlyOne = await blip(home, sock, ['send', 'a.txt'], env);
  const byId = await blip(home, sock, ['send', 'a.txt', '--to', 'dev-phone'], env);
  const rememberedName = await blip(home, sock, ['send', 'a.txt'], { ...env, XDG_CONFIG_HOME: join(home, 'cfg-name') });
  const rememberedId = await blip(home, sock, ['send', 'a.txt'], { ...env, XDG_CONFIG_HOME: join(home, 'cfg-id') });
  const created = st.events.filter((e) => e.name === 'TransferCreateRequested').length;
  st.syncAt = 0;                                                       // now the sync arrives
  const synced = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8'], env);
  done();
  assert.equal(list.code, 0); assert.match(list.err, /note: Blip has not finished syncing your devices .* may be out of date/);
  assert.equal(list.out, 'server (this device)\tdev-here\nPixel 8\tdev-phone\n');
  assert.equal(byName.code, 1, byName.err); assert.match(byName.err, /has not finished syncing .*pass the device id from blip devices with --to/);
  assert.equal(onlyOne.code, 2, onlyOne.err); assert.match(onlyOne.err, /which device\? pass --to <device>/);
  assert.equal(byId.code, 0, byId.err);
  assert.equal(rememberedName.code, 1, rememberedName.err); assert.match(rememberedName.err, /has not finished syncing/);
  assert.equal(rememberedId.code, 0, rememberedId.err);
  assert.equal(created, 2);
  assert.equal(synced.code, 1); assert.match(synced.err, /ambiguous device "Pixel 8"/);
});

test('folder and auto-accept show the engine\'s settings and send changes', async () => {
  const st = { email: 'me@example.com', users: [ME], config: {} };
  const { home, sock, done } = await setup(st);
  const dir = join(home, 'new place');
  const show = await blip(home, sock, ['folder']);
  const a = await blip(home, sock, ['auto-accept']);
  const bad = await blip(home, sock, ['auto-accept', 'maybe']);
  st.config = { folder: dir, autoAcceptDisabled: true };
  const set = await blip(home, sock, ['folder', dir]);
  const off = await blip(home, sock, ['auto-accept', 'off']);
  const b = await blip(home, sock, ['auto-accept']);
  const made = existsSync(dir);
  done();
  assert.equal(show.out, `incoming files are saved to ${join(home, 'Downloads')} (default)\n`);
  assert.equal(a.out, 'auto-accept is on\n');
  assert.equal(bad.code, 2);
  assert.equal(set.out, `incoming files are saved to ${dir}\n`);
  assert.equal(b.out, 'auto-accept is off\n');
  const folderEv = st.events.find((e) => e.name === 'TransferSetCustomDefaultSavePath');
  assert.equal(str(folderEv.ev[0]), dir);
  assert.ok(made);
  assert.equal(st.events.find((e) => e.name === 'TransferSetAutoAccept').ev[0].value, 0);
});

// ---- Sending to other people's devices (accepted contacts), behind the password gate ----
// All names, emails and ids below are made up.
const CASEY = { id: 'user-casey', contact: true, email: 'casey@example.com', name: 'Casey Example', devices: [{ id: 'dev-casey', kind: 4 }] };
const DANA = { id: 'user-dana', contact: true, email: 'dana@example.com', name: 'Dana Example', devices: [{ id: 'dev-dana-a', kind: 2 }, { id: 'dev-dana-b', kind: 4 }] };
const DANA_TOO = { id: 'user-dana-too', contact: true, email: 'dana.too@example.com', name: 'dana example', devices: [{ id: 'dev-dana-too', kind: 2 }] };
const STRANGER = { id: 'user-stranger', email: 'stranger@example.com', name: 'Stranger Example', devices: [] };   // Blip lists them, but they are no contact
const CONTACT_USERS = [ME, CASEY, DANA, STRANGER];
const PASSWORD = 'correct horse battery';
const gateFile = (home) => join(dirname(paths(home).config), 'contacts-gate.json');
// Writes what `blip config allow-others` would, so most tests don't need a terminal.
function enableGate(home, password = PASSWORD, extra = {}) {
  const salt = randomBytes(16), N = 1 << 15;
  mkdirSync(dirname(gateFile(home)), { recursive: true });
  writeFileSync(gateFile(home), JSON.stringify({ v: 1, scrypt: { N, r: 8, p: 1, keylen: 32 }, salt: salt.toString('base64'), hash: scryptSync(password, salt, 32, { N, r: 8, p: 1, maxmem: 64 << 20 }).toString('base64'), failures: 0, lockedUntil: 0, ...extra }) + '\n', { mode: 0o600 });
}
const gateState = (home) => JSON.parse(readFileSync(gateFile(home), 'utf8'));
const passwordFile = (home, text = `${PASSWORD}\n`, name = 'pw') => { const f = join(home, name); writeFileSync(f, text, { mode: 0o600 }); return f; };
const peerOf = (ev) => { const p = fields(ev[1].value); return [str(p.find((f) => f.tag === 1)), str(p.find((f) => f.tag === 2))]; };
const sendTo = (home, sock, who, extra = [], env = {}, io) => blip(home, sock, ['send', 'a.txt', '--to-contact', who, ...extra], env, io);
async function contactSetup(users = CONTACT_USERS, more = {}) {
  const st = { email: 'me@example.com', users, ...more };
  const ctx = await setup(st);
  writeFileSync(join(ctx.home, 'a.txt'), 'hi');
  return { st, ...ctx };
}

// Runs blip on a pseudo-terminal and types `answers` at its prompts (each ends in ": "), like a person would. Python's pty module does the terminal.
const HAS_PTY = (() => { try { execFileSync('python3', ['-I', '-c', 'import pty']); return true; } catch { return false; } })();
const PTY = `
import os, pty, sys, json, select, base64
cfg = json.loads(sys.argv[1]); answers = list(cfg['answers'])
pid, fd = pty.fork()
if pid == 0:
    os.chdir(cfg['cwd']); os.execvpe(cfg['argv'][0], cfg['argv'], cfg['env'])
out = b''
while True:
    r, _, _ = select.select([fd], [], [], 30)
    if not r: break
    try: d = os.read(fd, 4096)
    except OSError: break
    if not d: break
    out += d
    if answers and d.endswith(b': '):
        os.write(fd, answers.pop(0).encode() + b'\\r')
_, status = os.waitpid(pid, 0)
print(json.dumps({'code': os.waitstatus_to_exitcode(status), 'out': base64.b64encode(out).decode()}))
`;
function onTerminal(home, sock, args, answers, extraEnv = {}) {                       // async: the fake Blip lives in this process and has to keep answering
  const env = { PATH: process.env.PATH, HOME: home, BLIP_SOCK: sock, BLIP_APP: join(home, 'no-app'), ...extraEnv };
  return new Promise((resolve, reject) => {
    const p = spawn('python3', ['-I', '-c', PTY, JSON.stringify({ argv: [process.execPath, CLI, ...args], env, cwd: home, answers })], { stdio: ['ignore', 'pipe', 'inherit'] });
    let text = ''; p.stdout.on('data', (d) => (text += d)); p.on('error', reject);
    p.on('close', () => { try { const r = JSON.parse(text); resolve({ code: r.code, out: Buffer.from(r.out, 'base64').toString().replace(/\r\n/g, '\n') }); } catch (e) { reject(e); } });
  });
}

test('sending to contacts is off by default, and says how to turn it on', async () => {
  const { st, home, sock, done } = await contactSetup();
  const file = passwordFile(home);
  const results = [await sendTo(home, sock, 'casey@example.com'), await sendTo(home, sock, 'casey@example.com', ['--password-file', file]), await blip(home, sock, ['contacts'])];
  const shown = await blip(home, sock, ['config']);
  const made = existsSync(gateFile(home));
  done();
  for (const r of results) { assert.equal(r.code, 5); assert.match(r.err, /off/); assert.match(r.err, /blip config allow-others/); }
  assert.equal(st.events.length, 0);
  assert.equal(st.reads ?? 0, 0);                                      // refused before Blip was even asked
  assert.match(shown.out, /sending to contacts is off/);
  assert.equal(made, false);
});

test('turning it on needs a terminal: not a pipe, a file, a flag or an environment variable', async () => {
  const { home, sock, done } = await contactSetup();
  const piped = await blip(home, sock, ['config', 'allow-others'], { BLIP_PASSWORD: PASSWORD }, { input: `${PASSWORD}\n${PASSWORD}\n` });
  const file = await blip(home, sock, ['config', 'allow-others', '--password-file', passwordFile(home)]);
  const flagged = await blip(home, sock, ['config', 'allow-others', '--password', PASSWORD]);
  const made = existsSync(gateFile(home));
  done();
  assert.equal(piped.code, 5); assert.match(piped.err, /needs a person at a terminal/);
  assert.equal(file.code, 2); assert.match(file.err, /only goes with send --to-contact/);
  assert.equal(flagged.code, 2); assert.match(flagged.err, /does not take the password as a flag/);
  assert.equal(made, false);
});

test('contacts lists accepted contacts and their devices, not you and not strangers', async () => {
  const { home, sock, done } = await contactSetup();
  enableGate(home);
  const r = await blip(home, sock, ['contacts']);
  const extra = await blip(home, sock, ['contacts', 'x']);
  done();
  assert.equal(r.code, 0, r.err);
  assert.equal(r.out, 'Casey Example\tcasey@example.com\tdev-casey\tkind 4\nDana Example\tdana@example.com\tdev-dana-a\tkind 2\nDana Example\tdana@example.com\tdev-dana-b\tkind 4\n');
  assert.equal(extra.code, 2);
});

test('send --to-contact names the person, asks nothing on stdin, and sends to that user and all their devices', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const r = await sendTo(home, sock, 'Casey EXAMPLE', ['--password-file', passwordFile(home)]);
  const remembered = existsSync(paths(home).config), after = gateState(home);
  done();
  assert.equal(r.code, 0, r.err);
  assert.deepEqual(st.events.map((e) => e.name), ['TransferCreateRequested', 'TransferAddContentRequested', 'TransferInviteRequested']);
  assert.deepEqual(peerOf(st.events[0].ev), ['user-casey', '']);       // the person, with an empty device id: Blip tells all their devices
  assert.deepEqual(peerOf(st.events[2].ev), ['user-casey', '']);
  assert.match(r.err, /sending to Casey Example <casey@example.com>, all their devices:\n  .*a\.txt\n/);
  assert.doesNotMatch(r.err, /dev-casey|kind/);
  assert.equal(remembered, false);                                     // a contact is never remembered as the default device
  assert.equal(after.failures, 0);
  assert.doesNotMatch(r.err + r.out, new RegExp(PASSWORD));
});

test('the password file may or may not end in a newline', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const bare = await sendTo(home, sock, 'casey@example.com', ['--password-file', passwordFile(home, PASSWORD)]);
  const crlf = await sendTo(home, sock, 'casey@example.com', ['--password-file', passwordFile(home, `${PASSWORD}\r\n`)]);
  const two = await sendTo(home, sock, 'casey@example.com', ['--password-file', passwordFile(home, `${PASSWORD}\nmore\n`)]);
  const none = await sendTo(home, sock, 'casey@example.com', ['--password-file', join(home, 'missing')]);
  done();
  assert.equal(bare.code, 0, bare.err); assert.equal(crlf.code, 0, crlf.err);
  assert.equal(two.code, 5); assert.match(two.err, /one line/);
  assert.equal(none.code, 5); assert.match(none.err, /not found/);
  assert.equal(st.events.length, 6);
});

test('a password file pays for one send: the same file again is refused, a fresh one is not', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const file = passwordFile(home, undefined, 'one');
  const first = await sendTo(home, sock, 'casey@example.com', ['--password-file', file]);
  const again = await sendTo(home, sock, 'casey@example.com', ['--password-file', file]);
  const afterAgain = gateState(home);
  rmSync(file); passwordFile(home, undefined, 'one');                  // a new file at the same path is a new answer
  const fresh = await sendTo(home, sock, 'casey@example.com', ['--password-file', file]);
  done();
  assert.equal(first.code, 0, first.err);
  assert.equal(again.code, 5); assert.match(again.err, /already used for an earlier send/);
  assert.equal(afterAgain.failures, 0);                                // that is a refusal, not a wrong guess
  assert.equal(fresh.code, 0, fresh.err);
  assert.equal(st.events.length, 6);
});

test('a wrong password sends nothing, counts, and locks after three tries, even for the right password', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const wrong = passwordFile(home, 'not the password\n', 'bad'), right = passwordFile(home);
  const one = await sendTo(home, sock, 'casey@example.com', ['--password-file', wrong]);
  const two = await sendTo(home, sock, 'casey@example.com', ['--password-file', wrong]);
  const three = await sendTo(home, sock, 'casey@example.com', ['--password-file', wrong]);
  const lockedAt = gateState(home);
  const locked = await sendTo(home, sock, 'casey@example.com', ['--password-file', right]);
  const listing = await blip(home, sock, ['contacts']);
  const lockFile = existsSync(`${gateFile(home)}.lock`);
  assert.equal(st.events.length, 0);
  // The lock runs out: the right password works again and clears the count.
  enableGate(home, PASSWORD, { failures: lockedAt.failures, lockedUntil: Date.now() - 1000 });
  const later = await sendTo(home, sock, 'casey@example.com', ['--password-file', right]);
  const cleared = gateState(home);
  // A wrong try just after a lock ran out locks again, for longer.
  enableGate(home, PASSWORD, { failures: 3, lockedUntil: Date.now() - 1000 });
  const again = await sendTo(home, sock, 'casey@example.com', ['--password-file', wrong]);
  const longer = gateState(home).lockedUntil - Date.now();
  done();
  for (const r of [one, two, three]) assert.equal(r.code, 5);
  assert.match(one.err, /wrong password \(2 more tries before it locks\)/);
  assert.match(two.err, /wrong password \(1 more try before it locks\)/);
  assert.match(three.err, /wrong password\. sending to contacts is locked for 15 minutes/);
  assert.equal(lockedAt.failures, 3);
  assert.equal(locked.code, 5); assert.match(locked.err, /locked for \d+ minutes?/);
  assert.equal(listing.code, 5); assert.match(listing.err, /locked/);   // a locked gate closes the listing too
  assert.equal(lockFile, false);
  assert.equal(later.code, 0, later.err);
  assert.deepEqual([cleared.failures, cleared.lockedUntil], [0, 0]);
  assert.equal(again.code, 5); assert.ok(longer > 25 * 60 * 1000, `second lock lasts ${longer} ms`);
  assert.equal(st.events.length, 3);                                   // only the one that worked
});

test('parallel wrong guesses all count', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const wrong = passwordFile(home, 'not the password\n', 'bad');
  const rs = await Promise.all(Array.from({ length: 6 }, () => sendTo(home, sock, 'casey@example.com', ['--password-file', wrong])));
  const after = gateState(home);
  done();
  assert.ok(rs.every((r) => r.code === 5));
  assert.equal(after.failures, 3);                                     // the lock held after the third; the others were refused unchecked
  assert.ok(after.lockedUntil > Date.now());
  assert.equal(st.events.length, 0);
});

test('the password has no route in except a prompt on a terminal and --password-file', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const file = passwordFile(home);
  const asFlag = await sendTo(home, sock, 'casey@example.com', ['--password', PASSWORD]);
  const asFlagEq = await sendTo(home, sock, 'casey@example.com', [`--password=${PASSWORD}`]);
  const env = { BLIP_PASSWORD: PASSWORD, PASSWORD, BLIP_PASSWORD_FILE: file, BLIP_CONTACT_PASSWORD: PASSWORD };
  const asEnv = await sendTo(home, sock, 'casey@example.com', [], env);
  const piped = await sendTo(home, sock, 'casey@example.com', [], {}, { input: `${PASSWORD}\n` });
  const devStdin = await sendTo(home, sock, 'casey@example.com', ['--password-file', '/dev/stdin'], {}, { input: `${PASSWORD}\n` });
  const fromFile = await sendTo(home, sock, 'casey@example.com', ['--password-file', '/dev/stdin'], {}, { stdin: openSync(file, 'r') });
  const procFd = await sendTo(home, sock, 'casey@example.com', ['--password-file', '/proc/self/fd/0'], {}, { stdin: openSync(file, 'r') });
  symlinkSync('/dev/stdin', join(home, 'in-link'));
  const viaLink = await sendTo(home, sock, 'casey@example.com', ['--password-file', join(home, 'in-link')], {}, { stdin: openSync(file, 'r') });
  execFileSync('mkfifo', [join(home, 'pipe')]);
  const fifo = await sendTo(home, sock, 'casey@example.com', ['--password-file', join(home, 'pipe')]);
  const counted = gateState(home);
  done();
  for (const r of [asFlag, asFlagEq]) { assert.equal(r.code, 2); assert.match(r.err, /does not take the password as a flag/); }
  for (const r of [asEnv, piped]) { assert.equal(r.code, 5); assert.match(r.err, /no password.*never from a flag, an environment variable or stdin/); }
  for (const r of [devStdin, fromFile, procFd, viaLink, fifo]) { assert.equal(r.code, 5); assert.match(r.err, /refusing .*: a password file has to be a regular file/); }
  assert.equal(st.events.length, 0);
  assert.equal(counted.failures, 0);                                   // refused before any guess was checked
});

test('an unknown, unmatched or ambiguous contact fails clearly before any password is asked', async () => {
  const { st, home, sock, done } = await contactSetup([ME, CASEY, DANA, DANA_TOO, STRANGER]);
  enableGate(home);
  const ask = (who, extra = []) => sendTo(home, sock, who, extra);   // no password given: any password error would show up as exit 5
  const results = {};
  for (const who of ['casey', 'Casey', 'example.com', 'Stranger Example', 'stranger@example.com', 'Pixel 8', 'user-casey', 'dev-casey']) results[who] = await ask(who);
  const ambiguous = await ask('dana example');
  const byEmail = await ask('dana.too@example.com');
  const manyDevices = await ask('dana@example.com');
  const badDevice = await ask('dana@example.com', ['--contact-device', 'dev-casey']);
  const blank = await ask('  ');
  const noDevices = await sendTo(home, sock, 'casey@example.com', ['--contact-device', 'nope']);
  done();
  for (const [who, r] of Object.entries(results)) { assert.equal(r.code, 1, who); assert.match(r.err, /no such contact/, who); }
  assert.equal(ambiguous.code, 1); assert.match(ambiguous.err, /matches 2 contacts \(Dana Example <dana@example.com>, dana example <dana.too@example.com>\)\. Give the email/);
  assert.equal(byEmail.code, 5); assert.match(byEmail.err, /sending to dana example <dana.too@example.com>, all their devices:/);   // resolved; only the password is missing
  assert.equal(manyDevices.code, 5); assert.match(manyDevices.err, /sending to Dana Example <dana@example.com>, all their devices:/);   // several devices need no choice
  assert.equal(badDevice.code, 1); assert.match(badDevice.err, /has no device "dev-casey"/);
  assert.equal(blank.code, 2); assert.match(blank.err, /empty --to-contact/);
  assert.equal(noDevices.code, 1); assert.match(noDevices.err, /has no device "nope"/);
  assert.equal(st.events.length, 0);
});

test('a contact with several devices is sent to as a person, with an empty device id both in create and invite', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const r = await sendTo(home, sock, 'dana@example.com', ['--password-file', passwordFile(home)]);
  done();
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /sending to Dana Example <dana@example.com>, all their devices:/);
  assert.deepEqual(st.events.map((e) => e.name), ['TransferCreateRequested', 'TransferAddContentRequested', 'TransferInviteRequested']);
  assert.deepEqual(peerOf(st.events[0].ev), ['user-dana', '']);
  assert.deepEqual(peerOf(st.events[2].ev), ['user-dana', '']);
});

test('--contact-device pins one device: its id goes in the create and invite events, and the line says so', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const r = await sendTo(home, sock, 'dana@example.com', ['--contact-device', 'dev-dana-b', '--password-file', passwordFile(home)]);
  done();
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /sending to Dana Example <dana@example.com>, device dev-dana-b \(kind 4\) only:/);
  assert.doesNotMatch(r.err, /all their devices/);
  assert.deepEqual(peerOf(st.events[0].ev), ['user-dana', 'dev-dana-b']);
  assert.deepEqual(peerOf(st.events[2].ev), ['user-dana', 'dev-dana-b']);
});

test('--to and --to-contact do not mix, and the contact flags need --to-contact', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const both = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8', '--to-contact', 'casey@example.com']);
  const lone = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8', '--password-file', passwordFile(home)]);
  const lone2 = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8', '--contact-device', 'dev-casey']);
  const wrongCmd = await blip(home, sock, ['devices', '--to-contact', 'casey@example.com']);
  done();
  for (const r of [both, lone, lone2, wrongCmd]) assert.equal(r.code, 2);
  assert.match(both.err, /different things/); assert.match(lone.err, /--password-file only goes with send --to-contact/);
  assert.equal(st.events.length, 0);
});

test('sends to your own devices stay ungated, with the gate on or off', async () => {
  const { st, home, sock, done } = await contactSetup();
  const off = await blip(home, sock, ['send', 'a.txt', '--to', 'pixel 8']);
  enableGate(home, PASSWORD, { failures: 3, lockedUntil: Date.now() + 3600e3 });   // even a locked gate leaves them alone
  const on = await blip(home, sock, ['send', 'a.txt', '--to', 'Pixel 8'], { BLIP_PASSWORD: 'x' }, { input: '' });
  const theirs = await blip(home, sock, ['send', 'a.txt', '--to', 'Casey Example']);
  const devices = await blip(home, sock, ['devices']);
  done();
  assert.equal(off.code, 0, off.err); assert.equal(on.code, 0, on.err);
  assert.equal(theirs.code, 1); assert.match(theirs.err, /no such device "Casey Example" among your own devices/);
  assert.equal(devices.out, 'server (this device)\tdev-here\nPixel 8\tdev-phone\n');
  assert.deepEqual(st.events.filter((e) => e.name !== 'TransferAddContentRequested').map((e) => peerOf(e.ev)[1]), ['dev-phone', 'dev-phone', 'dev-phone', 'dev-phone']);
});

test('a damaged gate file is not read as off, and a hash is all it holds', async () => {
  const { st, home, sock, done } = await contactSetup();
  enableGate(home);
  const text = readFileSync(gateFile(home), 'utf8'), mode = statSync(gateFile(home)).mode & 0o777;
  const results = [];
  for (const bad of ['{', '{"v":1}', text.replace('"v":1', '"v":2'), text.replace(/"N":32768/, '"N":4'), text.replace(/"failures":0/, '"failures":-1')]) {
    writeFileSync(gateFile(home), bad);
    results.push(await sendTo(home, sock, 'casey@example.com', ['--password-file', passwordFile(home)]));
  }
  const status = await blip(home, sock, ['config']);
  const off = await blip(home, sock, ['config', 'allow-others', 'off']);
  const gone = !existsSync(gateFile(home));
  done();
  assert.equal(mode, 0o600);
  assert.doesNotMatch(text, new RegExp(PASSWORD));
  assert.deepEqual(Object.keys(JSON.parse(text)), ['v', 'scrypt', 'salt', 'hash', 'failures', 'lockedUntil']);
  for (const r of results) { assert.equal(r.code, 5); assert.match(r.err, /damaged/); }
  assert.match(status.out, /off \(.*damaged\)/);
  assert.equal(off.code, 0); assert.ok(gone);
  assert.equal(st.events.length, 0);
});

test('contacts are not read from a list that has not synced, or from state that looks wrong', async () => {
  const { st, home, sock, done } = await contactSetup([ME, CASEY], { synced: false });
  enableGate(home);
  const file = passwordFile(home);
  const unsynced = await sendTo(home, sock, 'casey@example.com', ['--password-file', file], { BLIP_TIMEOUT_S: '1' });
  st.synced = true; st.users = [ME, { ...CASEY, id8: 'someone-else' }];
  const odd = await blip(home, sock, ['contacts']);
  done();
  assert.equal(unsynced.code, 1); assert.match(unsynced.err, /not finished syncing your contacts/);
  assert.equal(odd.code, 1); assert.match(odd.err, /can't read your contacts/);
  assert.equal(st.events.length, 0);
});

test('on a terminal: set the password, send with the prompt, hidden', { skip: !HAS_PTY && 'needs python3 with pty' }, async () => {
  const { st, home, sock, done } = await contactSetup();
  const short = await onTerminal(home, sock, ['config', 'allow-others'], ['short']);
  const differ = await onTerminal(home, sock, ['config', 'allow-others'], [PASSWORD, `${PASSWORD}x`]);
  const none = existsSync(gateFile(home));
  const set = await onTerminal(home, sock, ['config', 'allow-others'], [PASSWORD, PASSWORD]);
  const gate = readFileSync(gateFile(home), 'utf8');
  const status = await blip(home, sock, ['config']);
  const resend = await onTerminal(home, sock, ['config', 'allow-others'], ['wrong wrong wrong']);   // changing it takes the current one
  const wrongAnswer = await onTerminal(home, sock, ['send', 'a.txt', '--to-contact', 'casey@example.com'], ['nope nope nope']);
  const noEvents = st.events.length;
  const sent = await onTerminal(home, sock, ['send', 'a.txt', '--to-contact', 'casey@example.com'], [PASSWORD]);
  const changed = await onTerminal(home, sock, ['config', 'allow-others'], [PASSWORD, 'another long phrase', 'another long phrase']);
  const again = await onTerminal(home, sock, ['send', 'a.txt', '--to-contact', 'casey@example.com'], ['another long phrase']);
  done();
  assert.equal(short.code, 1); assert.match(short.out, /at least 10 characters/);
  assert.equal(differ.code, 1); assert.match(differ.out, /two passwords differ/);
  assert.equal(none, false);
  assert.equal(set.code, 0, set.out); assert.match(set.out, /sending to contacts is on\. Only a hash of the password is stored/);
  assert.doesNotMatch(gate, new RegExp(PASSWORD)); assert.match(gate, /"scrypt":\{"N":32768,"r":8,"p":1,"keylen":32\}/);
  assert.match(status.out, /sending to contacts is on/);
  assert.equal(resend.code, 5); assert.match(resend.out, /wrong password/);
  assert.equal(wrongAnswer.code, 5); assert.equal(noEvents, 0);
  assert.equal(sent.code, 0, sent.out); assert.match(sent.out, /sending to Casey Example <casey@example\.com>/);
  for (const r of [set, sent, wrongAnswer, changed]) assert.doesNotMatch(r.out, new RegExp(`${PASSWORD}|nope nope|another long phrase`));   // typed, not echoed
  assert.equal(changed.code, 0, changed.out);
  assert.equal(again.code, 0, again.out);
  assert.equal(st.events.length, 6);
});

// ---- Progress of a send ----
const FILE = 1, FOLDER_STUB = 4;                                         // AnyItem's fields
const ITEMS = ld(400, Buffer.concat([[FILE, 10_000_000], [FOLDER_STUB, 20_000_000]].map(([kind, bytes], i) => ld(1, Buffer.concat([s(1, `item-${i}`), ld(2, ld(kind, vi(1, bytes)))])))));
const progress = (bytes) => vi(1100, bytes);
const progressSteps = () => [{ status: 5, more: [ITEMS] }, { more: [ITEMS, progress(12_600_000)] }, { more: [ITEMS, progress(30_000_400)] }, { status: 8 }];

test('send shows its progress on a terminal and clears it before each line', { skip: !HAS_PTY && 'needs python3 with pty' }, async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 3, steps: progressSteps() };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await onTerminal(home, sock, ['send', 'a.txt'], []);
  done();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Active\n0% {2}0 B of 30\.0 MB\r\x1b\[K42% {2}12\.6 MB of 30\.0 MB\r\x1b\[K99% {2}30\.0 MB of 30\.0 MB\r\x1b\[KCompleted\n$/);
});

test('a terminal that closes during a send does not change its exit code', { skip: !HAS_PTY && 'needs python3 with pty' }, async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 5, steps: progressSteps() };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  // Runs send in its own session with stderr on a pty, and closes the other end once it says Active.
  const closing = `
import os, pty, subprocess, sys
m, s = pty.openpty()
p = subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=s, start_new_session=True)
os.close(s); out = b''
while b'Active' not in out: out += os.read(m, 4096)
os.close(m); print(p.wait())`;
  const code = await new Promise((resolve) => {
    const p = spawn('python3', ['-I', '-c', closing, process.execPath, CLI, 'send', 'a.txt'], { env: { PATH: process.env.PATH, HOME: home, BLIP_SOCK: sock, TERM: 'xterm' }, cwd: home, stdio: ['ignore', 'pipe', 'inherit'] });
    let out = ''; p.stdout.on('data', (d) => (out += d)); p.on('close', () => resolve(out.trim()));
  });
  done();
  assert.equal(code, '0');
});

test('a dumb terminal gets the state lines only', { skip: !HAS_PTY && 'needs python3 with pty' }, async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 3, steps: progressSteps() };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await onTerminal(home, sock, ['send', 'a.txt'], [], { TERM: 'dumb' });
  done();
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /Pixel 8\nActive\nCompleted\n$/);
});

test('an error on a terminal does not land on the progress line', { skip: !HAS_PTY && 'needs python3 with pty' }, async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 5, steps: [{ more: [progress(1500)] }, { status: 9 }] };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await onTerminal(home, sock, ['send', 'a.txt'], []);
  done();
  assert.equal(r.code, 1);
  assert.match(r.out, /Active\n1\.5 kB\r\x1b\[KCancelled\ntransfer .* was cancelled/);          // no sizes from Blip: bytes only
});

test('send prints no progress and no control characters when stderr is not a terminal', async () => {
  const st = { email: 'me@example.com', users: [ME], newStatus: 3, steps: progressSteps() };
  const { home, sock, done } = await setup(st);
  writeFileSync(join(home, 'a.txt'), 'hi');
  const r = await blip(home, sock, ['send', 'a.txt']);
  done();
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^(created .*\n)?transfer \S+ -> Pixel 8\nActive\nCompleted\n$/);
  assert.equal(r.out, '');
});
