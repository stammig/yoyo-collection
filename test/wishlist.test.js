// Wishlist yoyos are wanted, not owned: private by default, in no total, and
// safe from clients that don't know the flag exists (the Apple apps publish
// through /api/restore, Android syncs through /api/sync/*).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, json, csvForm } from './helpers.js';
import { tempDir, makeAppleBackup, makeBackup, zipForm } from './fixtures.js';

const PW = 'wish-pw';
const ts = (offsetS) => new Date(Date.now() + offsetS * 1000).toISOString().slice(0, 19).replace('T', ' ');

describe('wishlist', () => {
  let s, auth;
  const as = (p, opts = {}) => s.api(p, { ...opts, headers: { ...opts.headers, ...auth } });
  const add = async (y) => (await as('/api/yoyos', json({ color: 'Red', ...y }))).json();
  const put = async (id, body) => (await as(`/api/yoyos/${id}`, { ...json(body), method: 'PUT' })).json();
  const get = async (id) => (await as(`/api/yoyos/${id}`)).json();
  const share = (value) => as('/api/settings/public_wishlist', { ...json({ value }), method: 'PUT' });
  before(async () => {
    s = await startServer({ ADMIN_PASSWORD: PW });
    auth = { Authorization: 'Bearer ' + (await (await s.api('/api/login', json({ password: PW }))).json()).token };
  });
  after(() => s.stop());

  test('visitors see it only when shared, and never its money fields', async () => {
    const y = await add({ brand: 'Secret', model: 'Grail', wishlist: true, retail: 150, paid: 1, seller: 'Someone' });
    assert.equal(y.wishlist, 1);
    const seen = async () => (await (await s.api('/api/yoyos')).json()).find((v) => v.id === y.id);
    assert.equal(await seen(), undefined);
    assert.equal((await s.api(`/api/yoyos/${y.id}`)).status, 404);
    assert.doesNotMatch(await (await s.api(`/y/${y.id}`)).text(), /Grail/);
    await share('1');
    const pub = await seen();
    assert.equal(pub.wishlist, 1);
    for (const k of ['retail', 'paid', 'seller', 'in_hand']) assert.ok(!(k in pub), k);
    assert.match(await (await s.api(`/y/${y.id}`)).text(), /Looking for this one/);
    await share('');
    assert.equal(await seen(), undefined);
  });

  test('a visitor cannot turn sharing on', async () => {
    assert.equal((await s.api('/api/settings/public_wishlist', { ...json({ value: '1' }), method: 'PUT' })).status, 403);
  });

  test('stats leave it out, for the owner and for visitors', async () => {
    const stats = async () => [await (await as('/api/stats')).json(), await (await s.api('/api/stats')).json()];
    await share('1');
    const was = await stats();
    await add({ brand: 'Uncounted', model: 'One', wishlist: true, paid: 500, retail: 600 });
    assert.deepEqual(await stats(), was);
    await share('');
  });

  test('wishlist and owned exclude each other; the newer change wins', async () => {
    const y = await add({ brand: 'Flip', model: 'Flop', in_hand: true, sale_status: 'For Sale' });
    let r = await put(y.id, { wishlist: true, in_hand: true }); // the web sends the whole record
    assert.deepEqual([r.wishlist, r.in_hand, r.sale_status, r.sale_listed_at], [1, 0, '', null]);
    r = await put(y.id, { color: 'Blue' });
    assert.equal(r.wishlist, 1);
    r = await put(y.id, { wishlist: true, in_hand: true });
    assert.deepEqual([r.wishlist, r.in_hand], [0, 1]);
    await put(y.id, { wishlist: true });
    r = await put(y.id, { sale_status: 'For Trade' });
    assert.equal(r.wishlist, 0);
    await put(y.id, { wishlist: true });
    r = await put(y.id, { wishlist: false });
    assert.deepEqual([r.wishlist, r.in_hand], [0, 0], 'ordered: now in Arrivals');
  });

  test('a sync push without the flag keeps it, and in hand clears it', async () => {
    const y = await add({ brand: 'Droid', model: 'Wanted', wishlist: true });
    const push = async (extra, at) => (await (await as('/api/sync/push', json({ yoyos: [
      { uuid: y.uuid, brand: 'Droid', model: 'Wanted', color: 'Green', updated_at: ts(at), deleted_at: null, ...extra }] }))).json()).results[0];
    assert.equal((await push({ in_hand: false }, 10)).applied, true);
    let now = await get(y.id);
    assert.deepEqual([now.color, now.wishlist], ['Green', 1]);
    assert.equal((await push({ in_hand: true }, 20)).applied, true);
    now = await get(y.id);
    assert.deepEqual([now.in_hand, now.wishlist], [1, 0]);
  });

  test('CSV round trip; a sheet without the column keeps the flag', async () => {
    const y = await add({ brand: 'Csv', model: 'Wanted', wishlist: true });
    const csv = await (await as('/api/export.csv')).text();
    assert.match(csv.split('\n')[0], /On Wishlist/);
    const imp = (text) => as('/api/import', csvForm(text));
    await put(y.id, { wishlist: false });
    await imp(csv);
    assert.equal((await get(y.id)).wishlist, 1);
    await imp('Brand,Model,Color,Retail\nCsv,Wanted,Red,90\n');
    assert.equal((await get(y.id)).wishlist, 1);
    await imp('Brand,Model,Color,In Hand\nCsv,Wanted,Red,x\n');
    assert.deepEqual([(await get(y.id)).wishlist, (await get(y.id)).in_hand], [0, 1]);
  });
});

describe('wishlist and restore', () => {
  let s, dir;
  const list = async () => (await s.api('/api/yoyos')).json();
  before(async () => { s = await startServer(); dir = tempDir(); });
  after(() => s.stop());

  test('an Apple app publish keeps the wishlist it knows nothing about', async () => {
    const both = await (await s.api('/api/yoyos', json({ brand: 'In', model: 'Both', wishlist: true }))).json();
    const gone = await (await s.api('/api/yoyos', json({ brand: 'Gone', model: 'From app', wishlist: true }))).json();
    const only = await (await s.api('/api/yoyos', json({ brand: 'Web', model: 'Only', wishlist: true }))).json();
    await s.api('/api/yoyos', json({ brand: 'Owned', model: 'Web only', in_hand: true }));
    const jpg = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    const fd = new FormData();
    fd.append('photos', new Blob([jpg], { type: 'image/png' }), 'a.png');
    assert.ok((await s.api(`/api/yoyos/${only.id}/photos`, { method: 'POST', body: fd })).ok);

    const zip = await makeAppleBackup(dir, [
      { uuid: both.uuid.toUpperCase(), brand: 'In', model: 'Both' },
      { uuid: gone.uuid.toUpperCase(), brand: 'Gone', model: 'From app', deleted_at: '2026-12-01 00:00:00' },
      { uuid: 'A1B2C3D4-0000-4000-8000-000000000009', brand: 'App', model: 'Owned' },
    ]);
    for (let i = 0; i < 2; i++) { // publishing again changes nothing
      const r = await s.api('/api/restore', zipForm(zip));
      assert.equal(r.status, 200, await r.clone().text());
      const now = await list();
      assert.deepEqual(now.map((y) => [y.model, y.wishlist]).sort(), [['Both', 1], ['Only', 1], ['Owned', 0]]);
      const kept = now.find((y) => y.model === 'Only');
      assert.equal(kept.uuid, only.uuid);
      assert.equal(kept.photos.length, 1);
      assert.equal((await s.api(kept.photos[0].url)).status, 200);
    }
  });

  test('a web backup still replaces everything, and brings its own wishlist', async () => {
    const r = await s.api('/api/restore', zipForm(await makeBackup(dir, { setup: (db) => db.prepare('UPDATE yoyos SET wishlist = 1').run() })));
    assert.equal(r.status, 200);
    assert.deepEqual((await list()).map((y) => [y.model, y.wishlist]), [['Backup', 1]]);
  });
});
