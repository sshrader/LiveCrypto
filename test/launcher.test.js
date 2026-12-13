import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';

const TOKEN = 't'.repeat(40);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'md-launch-'));
process.env.DATA_DIR = dir;
process.env.ADMIN_TOKEN = TOKEN;
process.env.PUBLIC_URL = 'https://memedesk.live';
const require = createRequire(import.meta.url);
const chain = require('../launcher/chain.js');
const { createApp } = await import('../src/server.js');
const { testConfig } = await import('./helpers.js');

function newWallet() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  return {
    address: chain.b58encode(publicKey.export({ format: 'der', type: 'spki' }).subarray(-32)),
    sign: (m) => crypto.sign(null, Buffer.from(m), privateKey).toString('base64'),
  };
}
const me = newWallet();
process.env.ADMIN_WALLET = me.address;

function pngDataUrl(n = 64) {
  const crcT = []; for (let i = 0; i < 256; i++) { let c = i; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcT[i] = c >>> 0; }
  const crc = (b) => { let c = 0xffffffff; for (const x of b) c = crcT[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (t, d) => { const l = Buffer.alloc(4); l.writeUInt32BE(d.length); const td = Buffer.concat([Buffer.from(t), d]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([l, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(n, 0); ihdr.writeUInt32BE(n, 4); ihdr[8] = 8; ihdr[9] = 6;
  const raw = Buffer.alloc((n * 4 + 1) * n, 0x7f);
  for (let y = 0; y < n; y++) raw[y * (n * 4 + 1)] = 0;
  const png = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
  return 'data:image/png;base64,' + png.toString('base64');
}

let app, base, cookie;
const call = (p, o = {}) => fetch(base + p, { redirect: 'manual', ...o, headers: { ...(o.headers || {}) } });
const post = (p, body, headers = {}) => call(p, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

test.before(async () => {
  app = createApp(testConfig({ dataDir: dir, adminToken: TOKEN }), { fetchImpl: async () => ({ ok: false, status: 500, text: async () => '', json: async () => ({}) }), log: () => {} });
  base = `http://127.0.0.1:${await app.start(0)}`;
});
test.after(async () => { await app.stop(); });

test('without a login, the launcher page and every launch route are closed', async () => {
  const page = await call('/admin');
  assert.equal(page.status, 401);
  assert.match(await page.text(), /Admin token/);
  for (const p of ['/api/state', '/api/prices', '/admin/tools']) assert.equal((await call(p)).status, 401, p);
  for (const p of ['/api/challenge', '/api/reserve', '/api/metadata', '/api/launched', '/api/release', '/api/ai/ideas', '/api/rpc/devnet', '/api/admin/state']) {
    assert.equal((await post(p, {})).status, 401, p);
  }
});

test('public bits stay public: the bundle, coin metadata for pump.fun, coin pages', async () => {
  assert.equal((await call('/launch.js')).status, 200);
  assert.equal((await call('/style.css')).status, 200);
  assert.equal((await call('/metadata/0123456789abcdef.json')).status, 404); // not found, not 401
  assert.equal((await call('/images/0123456789abcdef.png')).status, 404);
  assert.equal((await call('/api/coin/' + me.address)).status, 404);
  const show = await call('/');
  assert.equal(show.status, 200); // the show itself stays public
  assert.match(await show.text(), /Purr &amp; Bark|Purr & Bark/);
});

test('wrong token is refused, the right one sets a locked-down cookie', async () => {
  assert.equal((await post('/admin/login', { token: 'nope' })).status, 401);
  const ok = await post('/admin/login', { token: TOKEN });
  assert.equal(ok.status, 200);
  const sc = ok.headers.get('set-cookie');
  assert.match(sc, /md_admin=\d+\.[a-f0-9]{64}/);
  assert.match(sc, /HttpOnly/);
  assert.match(sc, /SameSite=Strict/);
  cookie = sc.split(';')[0];
  const page = await call('/admin', { headers: { cookie } });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Meme Desk launcher/);
  assert.equal(page.headers.get('x-frame-options'), 'DENY');
  const st = await (await call('/api/state', { headers: { cookie } })).json();
  assert.equal(st.maxBatch, 1);
  assert.equal(st.cluster, 'devnet'); // safe default
});

test('a forged or expired cookie does not work', async () => {
  const forged = 'md_admin=' + (Date.now() + 1e6) + '.' + 'a'.repeat(64);
  assert.equal((await call('/api/state', { headers: { cookie: forged } })).status, 401);
  const exp = String(Date.now() - 1000);
  const hmac = crypto.createHmac('sha256', crypto.createHash('sha256').update('memedesk-admin-session:' + TOKEN).digest()).update(exp).digest('hex');
  assert.equal((await call('/api/state', { headers: { cookie: `md_admin=${exp}.${hmac}` } })).status, 401);
});

test('POSTs from another site are refused even with a valid cookie', async () => {
  const r = await post('/api/challenge', { wallet: me.address }, { cookie, origin: 'https://evil.example' });
  assert.equal(r.status, 403);
});

test('only ADMIN_WALLET can start a launch session; signature must match', async () => {
  const other = newWallet();
  assert.equal((await post('/api/challenge', { wallet: other.address }, { cookie })).status, 403);
  const ch = await (await post('/api/challenge', { wallet: me.address }, { cookie })).json();
  assert.ok(ch.nonce && ch.message.includes(me.address));
  const bad = await post('/api/reserve', { wallet: me.address, nonce: ch.nonce, signature: newWallet().sign(ch.message) }, { cookie });
  assert.equal(bad.status, 401);
  const ch2 = await (await post('/api/challenge', { wallet: me.address }, { cookie })).json();
  const good = await post('/api/reserve', { wallet: me.address, nonce: ch2.nonce, signature: me.sign(ch2.message) }, { cookie });
  assert.equal(good.status, 200);
  const { token } = await good.json();
  assert.ok(token.length >= 32);

  // the hold token alone is not enough: no cookie, no access
  assert.equal((await post('/api/metadata', {}, { authorization: 'Bearer ' + token })).status, 401);

  // one coin per session
  const meta = (symbol) => post('/api/metadata', { name: 'Meme Desk Coin', symbol, description: 'test', logo: pngDataUrl() }, { cookie, authorization: 'Bearer ' + token });
  const first = await meta('MDESK');
  assert.equal(first.status, 201, await first.clone().text());
  const j = await first.json();
  assert.ok(j.uri.startsWith('https://memedesk.live/metadata/'));
  const second = await meta('MDESK2');
  assert.equal(second.status, 409);
  assert.match((await second.json()).error, /1 coins at most/);

  // pump.fun fetches this without any login
  assert.equal((await call(new URL(j.uri).pathname)).status, 200);
  assert.equal((await call(new URL(j.image).pathname)).status, 200);
});

test('with no ADMIN_WALLET configured, launching is refused outright', async () => {
  const keep = process.env.ADMIN_WALLET;
  delete process.env.ADMIN_WALLET;
  try { assert.equal((await post('/api/challenge', { wallet: me.address }, { cookie })).status, 503); }
  finally { process.env.ADMIN_WALLET = keep; }
});

test('show switch: public page starts in standby, only the admin can Go or Stop', async () => {
  const pub = await (await call('/api/show')).json();
  assert.equal(pub.state, 'standby');
  assert.equal((await post('/api/admin/show', { action: 'go' })).status, 401);
  assert.equal((await call('/api/admin/show')).status, 401);
  assert.equal((await post('/api/admin/show', { action: 'go' }, { cookie, origin: 'https://evil.example' })).status, 403);
  assert.equal((await post('/api/admin/show', { action: 'nope' }, { cookie })).status, 400);
  const before = Date.now();
  const go = await (await post('/api/admin/show', { action: 'go', countdownSec: 999 }, { cookie })).json();
  assert.equal(go.state, 'live');
  assert.equal(go.countdownSec, 120); // clamped
  const live = await (await call('/api/show')).json();
  assert.equal(live.state, 'live');
  assert.ok(live.startedAt >= before && live.serverNow >= live.startedAt);
  assert.equal((await (await post('/api/admin/show', { action: 'stop' }, { cookie })).json()).state, 'standby');
  assert.equal((await (await call('/api/show')).json()).state, 'standby');
});

test('sign out clears the cookie; repeated wrong tokens get locked out', async () => {
  const out = await post('/admin/logout', {}, { cookie });
  assert.match(out.headers.get('set-cookie'), /Max-Age=0/);
  let last;
  for (let i = 0; i < 12; i++) last = (await post('/admin/login', { token: 'wrong' + i })).status;
  assert.equal(last, 429);
  assert.equal((await post('/admin/login', { token: TOKEN })).status, 429); // even the right token waits
});

test('every launcher page script is valid JavaScript (a rename once broke the platform tools page)', async () => {
  const vm = await import('node:vm');
  const fsx = await import('node:fs');
  for (const f of ['index.html', 'admin.html', 'coin.html']) {
    const html = fsx.readFileSync(new URL('../launcher/' + f, import.meta.url), 'utf8');
    for (const m of html.matchAll(/<script>([\s\S]*?)<\/script>/g)) assert.doesNotThrow(() => new vm.Script(m[1]), f);
  }
});
