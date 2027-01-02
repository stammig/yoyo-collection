// Fixes and hardening from the engineering scope document: photo file
// clean-up, sync photo ownership, proxy-aware links, Basic Auth, list
// queries, import batches, carrier timeouts, health check and shutdown.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import sharp from 'sharp';
import { startServer, json, csvForm } from './helpers.js';
import { track } from '../carriers.js';
import { tempDir } from './fixtures.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const jpeg = (r, g, b) => sharp({ create: { width: 20, height: 20, channels: 3, background: { r, g, b } } }).jpeg().toBuffer();
const photoForm = (field, bytes) => {
  const fd = new FormData();
  fd.append(field, new Blob([bytes], { type: 'image/jpeg' }), 'p.jpg');
  return { method: 'POST', body: fd };
};
const uploads = (s) => fs.readdirSync(path.join(s.dir, 'uploads')).sort();
const addYoyo = async (s, body) => (await s.api('/api/yoyos', json({ brand: 'B', model: 'M', color: 'C', ...body }))).json();

describe('photo files', () => {
  let s, red, blue;
  before(async () => { s = await startServer(); red = await jpeg(255, 0, 0); blue = await jpeg(0, 0, 255); });
  after(() => s.stop());

  test('uploading to a yoyo that does not exist leaves no file behind', async () => {
    const r = await s.api('/api/yoyos/99999/photos', photoForm('photos', red));
    assert.equal(r.status, 404);
    assert.deepEqual(uploads(s), []);
  });

  test("a sync upload can't overwrite another yoyo's photo", async () => {
    const a = await addYoyo(s, { model: 'A' });
    const b = await addYoyo(s, { model: 'B' });
    const photo = 'aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa';
    assert.equal((await s.api(`/api/sync/photos/${a.uuid}/${photo}`, photoForm('photo', red))).status, 200);
    const file = path.join(s.dir, 'uploads', `${photo}.jpg`);
    const original = fs.readFileSync(file);
    const filesBefore = uploads(s);
    for (const id of [photo, photo.toUpperCase()]) {
      const r = await s.api(`/api/sync/photos/${b.uuid}/${id}`, photoForm('photo', blue));
      assert.equal(r.status, 409);
      assert.ok((await r.json()).error);
    }
    assert.ok(fs.readFileSync(file).equals(original), 'the original bytes are untouched');
    assert.deepEqual(uploads(s), filesBefore);
  });

  test('a sync upload for an unknown yoyo is refused before anything is written', async () => {
    const a = await addYoyo(s, { model: 'Keep' });
    const photo = 'bbbbbbbb-1111-4111-8111-bbbbbbbbbbbb';
    await s.api(`/api/sync/photos/${a.uuid}/${photo}`, photoForm('photo', red));
    const file = path.join(s.dir, 'uploads', `${photo}.jpg`);
    const r = await s.api(`/api/sync/photos/cccccccc-1111-4111-8111-cccccccccccc/${photo}`, photoForm('photo', blue));
    assert.equal(r.status, 404);
    assert.ok(fs.existsSync(file) && fs.readFileSync(file).equals(red));
  });

  test('the owner can still resend the same photo, whatever case the uuid is in', async () => {
    const a = await addYoyo(s, { model: 'Again' });
    const photo = 'dddddddd-1111-4111-8111-dddddddddddd';
    await s.api(`/api/sync/photos/${a.uuid}/${photo}`, photoForm('photo', red));
    const r = await s.api(`/api/sync/photos/${a.uuid.toUpperCase()}/${photo.toUpperCase()}`, photoForm('photo', blue));
    assert.equal(r.status, 200);
    const shown = await (await s.api(`/api/yoyos/${a.id}`)).json();
    assert.equal(shown.photos.length, 1);
    assert.ok(Buffer.from(await (await s.api(shown.photos[0].url)).arrayBuffer()).equals(blue));
  });
});

describe('links behind an https proxy', () => {
  let s;
  before(async () => {
    s = await startServer();
    const y = await addYoyo(s, {});
    await s.api(`/api/yoyos/${y.id}/photos`, photoForm('photos', await jpeg(1, 2, 3)));
  });
  after(() => s.stop());
  const csv = async (headers) => (await s.api('/api/export.csv', { headers })).text();

  test('CSV photo links use the forwarded protocol', async () => {
    assert.match(await csv({ 'X-Forwarded-Proto': 'https' }), /https:\/\/127\.0\.0\.1:\d+\/uploads\//);
    assert.match(await csv({ 'X-Forwarded-Proto': 'https, http' }), /https:\/\/127/);
  });
  test('without the header, or with a made-up protocol, they stay http', async () => {
    assert.match(await csv({}), /(^|[",])http:\/\/127/m);
    const odd = await csv({ 'X-Forwarded-Proto': 'javascript' });
    assert.doesNotMatch(odd, /javascript/);
    assert.match(odd, /http:\/\/127/);
  });
});

describe('Basic Auth', () => {
  let s;
  before(async () => { s = await startServer({ AUTH_USER: 'dave', AUTH_PASS: 'abc:123' }); });
  after(() => s.stop());
  const as = (creds) => s.api('/api/yoyos', { headers: { Authorization: 'Basic ' + Buffer.from(creds).toString('base64') } });

  test('a password containing a colon works', async () => {
    assert.equal((await as('dave:abc:123')).status, 200);
  });
  test('wrong, partial and malformed credentials are refused', async () => {
    for (const c of ['dave:abc', 'dave:abc:1234', 'dave:', 'dave', 'eve:abc:123', '']) {
      assert.equal((await as(c)).status, 401, JSON.stringify(c));
    }
    assert.equal((await s.api('/api/yoyos')).status, 401);
  });
  test('the health check answers without credentials, and says nothing else', async () => {
    const r = await s.api('/healthz');
    assert.equal(r.status, 200);
    assert.deepEqual(await r.json(), { ok: true });
  });
});

describe('health check and rate limit', () => {
  test('health checks are never rate limited', async () => {
    const s = await startServer({ RATE_LIMIT_MAX: '3' });
    try {
      for (let i = 0; i < 6; i++) assert.equal((await s.api('/healthz')).status, 200);
    } finally { await s.stop(); }
  });
});

describe('the collection list', () => {
  test('matches the single-yoyo route, photo and video order included', async () => {
    const s = await startServer({ HTTPS_PROXY: '', NODE_USE_ENV_PROXY: '' });
    try {
      const a = await addYoyo(s, { brand: 'A' });
      const b = await addYoyo(s, { brand: 'B' });
      await addYoyo(s, { brand: 'C' });
      for (const [y, n] of [[a, 3], [b, 2], [a, 1]]) {
        for (let i = 0; i < n; i++) await s.api(`/api/yoyos/${y.id}/photos`, photoForm('photos', await jpeg(i * 9, 0, 0)));
      }
      const ids = (await (await s.api(`/api/yoyos/${a.id}`)).json()).photos.map((p) => p.id).reverse();
      await s.api(`/api/yoyos/${a.id}/photos/order`, { ...json({ ids }), method: 'PUT' });
      const db = new DatabaseSync(path.join(s.dir, 'yoyos.db'));
      const add = db.prepare("INSERT INTO videos (yoyo_id, uuid, provider, embed_ref, url, title, sort_order) VALUES (?, ?, 'instagram', ?, ?, 't', ?)");
      add.run(b.id, 'v1', 'p/abcde1', 'https://www.instagram.com/p/abcde1/', 1);
      add.run(b.id, 'v2', 'p/abcde2', 'https://www.instagram.com/p/abcde2/', 0);
      db.close();

      const list = await (await s.api('/api/yoyos')).json();
      assert.deepEqual(list.map((y) => [y.photos.length, y.videos.length]), [[4, 0], [2, 2], [0, 0]]);
      assert.deepEqual(list[0].photos.map((p) => p.id), ids);
      assert.deepEqual(list[1].videos.map((v) => v.uuid), ['v2', 'v1']);
      for (const y of list) assert.deepEqual(y, await (await s.api(`/api/yoyos/${y.id}`)).json());
    } finally { await s.stop(); }
  });
});

describe('import and sync batches', () => {
  let s;
  before(async () => {
    s = await startServer({ ADMIN_PASSWORD: 'pw' });
    const { token } = await (await s.api('/api/login', json({ password: 'pw' }))).json();
    const raw = s.api;
    s.api = (p, o = {}) => raw(p, { ...o, headers: { ...o.headers, Authorization: `Bearer ${token}` } });
    await s.api('/api/fields', json({ label: 'Pads', type: 'select', options: ['Old'] }));
  });
  after(() => s.stop());
  const options = async () => (await (await s.api('/api/fields')).json())[0].options;

  test('every new choice in one import is remembered', async () => {
    await s.api('/api/import', csvForm('Brand,Model,Color,Pads\nA,1,x,Blue\nA,2,x,Green\nA,3,x,Blue\n'));
    assert.deepEqual(await options(), ['Old', 'Blue', 'Green']);
  });
  test('every new choice in one sync push is remembered', async () => {
    const now = new Date().toISOString().slice(0, 19).replace('T', ' ');
    const rec = (n, pads) => ({ uuid: `eeeeeeee-1111-4111-8111-00000000000${n}`, updated_at: now, brand: 'S', model: String(n), custom: { pads } });
    const r = await s.api('/api/sync/push', json({ yoyos: [rec(1, 'Red'), rec(2, 'Pink')] }));
    assert.ok((await r.json()).results.every((x) => x.applied));
    assert.deepEqual(await options(), ['Old', 'Blue', 'Green', 'Red', 'Pink']);
  });
  test('an import reports the columns it did not use', async () => {
    const r = await (await s.api('/api/import', csvForm('Brand,Model,Color,Pads,Shelf Spot,Percent off,Mood\nA,9,x,Old,3,10%,ok\n'))).json();
    assert.equal(r.created, 1);
    assert.deepEqual(r.ignoredColumns, ['Shelf Spot', 'Mood']);
  });
  test("re-importing the app's own export ignores nothing", async () => {
    const csv = await (await s.api('/api/export.csv')).text();
    const r = await (await s.api('/api/import', csvForm(csv))).json();
    assert.deepEqual(r.ignoredColumns, []);
  });
});

describe('carrier lookups', () => {
  const env = { UPS_CLIENT_ID: 'a', UPS_CLIENT_SECRET: 'b', USPS_CLIENT_ID: 'a', USPS_CLIENT_SECRET: 'b', FEDEX_API_KEY: 'a', FEDEX_SECRET_KEY: 'b' };
  const realFetch = globalThis.fetch;
  after(() => { globalThis.fetch = realFetch; });

  test('a carrier that never answers is reported in plain words', async () => {
    globalThis.fetch = async () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
    await assert.rejects(track('1', 'ups', env), /UPS took too long to answer/);
  });
  test('every carrier request has a time limit', async () => {
    const calls = [];
    globalThis.fetch = async (url, opts) => {
      calls.push([url, opts?.signal instanceof AbortSignal]);
      return Response.json(/token$/.test(url) ? { access_token: 't', expires_in: 3600 } : {});
    };
    for (const c of ['ups', 'usps', 'fedex']) await track('1', c, env).catch(() => {});
    assert.equal(calls.length, 6);
    for (const [url, limited] of calls) assert.ok(limited, `${url} has no time limit`);
  });
});

describe('database and shutdown', () => {
  test('a write waits for a short lock instead of failing', async () => {
    const s = await startServer();
    try {
      const other = new DatabaseSync(path.join(s.dir, 'yoyos.db'));
      other.exec('BEGIN IMMEDIATE');
      setTimeout(() => { other.exec('COMMIT'); other.close(); }, 600);
      const r = await s.api('/api/yoyos', json({ brand: 'Wait', model: 'Ed' }));
      assert.equal(r.status, 201);
    } finally { await s.stop(); }
  });

  for (const signal of ['SIGTERM', 'SIGINT']) {
    test(`${signal} finishes the request in hand, closes the database and exits cleanly`, async () => {
      const dir = tempDir('yoyo-stop-');
      const child = spawn(process.execPath, ['server.js'], {
        cwd: root, stdio: ['ignore', 'pipe', 'ignore'],
        env: { ...process.env, PORT: '0', DB_PATH: path.join(dir, 'yoyos.db'), UPLOAD_DIR: path.join(dir, 'uploads'), ADMIN_PASSWORD: '', AUTH_USER: '', READ_ONLY: '', DEMO_MODE: '' },
      });
      const exit = new Promise((r) => child.once('exit', (code, sig) => r({ code, sig })));
      const port = await new Promise((resolve) => {
        let log = '';
        child.stdout.on('data', (d) => { log += d; const m = log.match(/localhost:(\d+)/); if (m) resolve(m[1]); });
      });
      // A request whose body is still arriving when the signal lands.
      let finishBody;
      const body = new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode('{"brand":"Last",'));
          finishBody = () => { c.enqueue(new TextEncoder().encode('"model":"One"}')); c.close(); };
        },
      });
      const pending = fetch(`http://127.0.0.1:${port}/api/yoyos`, { method: 'POST', duplex: 'half', headers: { 'Content-Type': 'application/json' }, body });
      await new Promise((r) => setTimeout(r, 300));
      child.kill(signal);
      await new Promise((r) => setTimeout(r, 200));
      finishBody();
      assert.equal((await pending).status, 201);
      assert.deepEqual(await exit, { code: 0, sig: null });
      assert.ok(!fs.existsSync(path.join(dir, 'yoyos.db-wal')), 'the write-ahead log was folded into the database');
      const db = new DatabaseSync(path.join(dir, 'yoyos.db'));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM yoyos WHERE brand = 'Last'").get().n, 1);
      db.close();
    });
  }
});

describe('page assets', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  // Some hosts serve public/ themselves with a week-long cache. A browser that
  // mixes an old script with the new page breaks it, so an updated file needs
  // a new address.
  for (const page of ['/', '/index.html', '/y/99999']) {
    test(`${page} loads scripts and styles by an address that follows their content`, async () => {
      const r = await s.api(page);
      assert.equal(r.status, 200);
      assert.match(r.headers.get('content-type'), /text\/html/);
      assert.equal(r.headers.get('cache-control'), 'no-cache');
      const html = await r.text();
      const assets = [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css)[^"]*)"/g)].map((m) => m[1]);
      assert.ok(assets.length >= 5, `found ${assets}`);
      for (const url of assets) {
        const [file, v] = url.split('?v=');
        const bytes = fs.readFileSync(path.join(root, 'public', file));
        assert.equal(v, createHash('sha256').update(bytes).digest('hex').slice(0, 12), url);
        assert.equal((await s.api(url)).status, 200);
      }
    });
  }
});
