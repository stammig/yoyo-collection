// Recently deleted: a deleted yoyo keeps its details, photos and videos until
// it is restored or deleted forever, and every sync client still hears about
// each step.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import sharp from 'sharp';
import { startServer, json } from './helpers.js';
import { tempDir, makeAppleBackup, makeBackup, zipForm } from './fixtures.js';

const PW = 'trash-pw';
let s, jpeg, auth;
const own = (p, opts = {}) => s.api(p, { ...opts, headers: { ...(opts.headers || {}), ...auth } });
const body = async (res) => { assert.ok(res.ok, `HTTP ${res.status} ${await res.clone().text()}`); return res.json(); };
const del = (p) => own(p, { method: 'DELETE' });
const post = (p) => own(p, { method: 'POST' });
const trash = async () => body(await own('/api/yoyos/trash'));
const inTrash = async (id) => (await trash()).find((y) => y.id === id);
const live = async () => body(await own('/api/yoyos'));
const change = async (uuid) => (await body(await own('/api/sync/changes?limit=500'))).yoyos.find((y) => y.uuid.toLowerCase() === uuid.toLowerCase());
const push = async (rec) => (await body(await own('/api/sync/push', json({ yoyos: [rec] })))).results[0];
const ts = (offsetS = 0) => new Date(Date.now() + offsetS * 1000).toISOString().slice(0, 19).replace('T', ' ');
const onDisk = (url) => fs.existsSync(path.join(s.dir, url));
async function gone(url) { // files are removed just after the response
  for (let i = 0; i < 50 && onDisk(url); i++) await new Promise((r) => setTimeout(r, 20));
  return !onDisk(url);
}

async function addYoyo(fields = {}, photos = 2) {
  const y = await body(await own('/api/yoyos', json({ brand: 'Trash', model: 'Can', color: 'Red', paid: 50, ...fields })));
  if (!photos) return y;
  const fd = new FormData();
  for (let i = 0; i < photos; i++) fd.append('photos', new Blob([jpeg], { type: 'image/jpeg' }), `${i}.jpg`);
  return body(await own(`/api/yoyos/${y.id}/photos`, { method: 'POST', body: fd }));
}

describe('recently deleted', () => {
  before(async () => {
    s = await startServer({ ADMIN_PASSWORD: PW });
    jpeg = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#36c' } }).jpeg().toBuffer();
    const { token } = await (await s.api('/api/login', json({ password: PW }))).json();
    auth = { Authorization: 'Bearer ' + token };
  });
  after(() => s.stop());

  test('a deleted yoyo can be restored with its details, photo order and videos', async () => {
    const y = await addYoyo({ seller: 'Shop' });
    await body(await own(`/api/yoyos/${y.id}/videos`, json({ url: 'https://youtu.be/dQw4w9WgXcQ', title: 'Review' })));
    await body(await del(`/api/yoyos/${y.id}`));
    assert.ok(!(await live()).some((x) => x.id === y.id), 'off the shelf');
    assert.equal((await own(`/api/yoyos/${y.id}`)).status, 404);
    const t = await inTrash(y.id);
    assert.ok(t.deleted_at);
    assert.equal(t.photos.length, 2);

    const back = await body(await post(`/api/yoyos/${y.id}/restore`));
    assert.equal(back.deleted_at, null);
    assert.equal(back.seller, 'Shop');
    assert.deepEqual(back.photos, y.photos);
    assert.equal(back.videos[0].title, 'Review');
    for (const p of back.photos) assert.equal((await s.api(p.url)).status, 200);
    assert.ok(!await inTrash(y.id));
  });

  test('restoring something that is not in the trash is a 404', async () => {
    const y = await addYoyo({}, 0);
    assert.equal((await post(`/api/yoyos/${y.id}/restore`)).status, 404);
    assert.equal((await post('/api/yoyos/999999/restore')).status, 404);
  });

  test('visitors cannot list, restore or empty the trash', async () => {
    const y = await addYoyo({}, 0);
    await del(`/api/yoyos/${y.id}`);
    for (const [p, method] of [['/api/yoyos/trash', 'GET'], [`/api/yoyos/${y.id}/restore`, 'POST'], [`/api/yoyos/trash/${y.id}`, 'DELETE'], ['/api/yoyos/trash', 'DELETE']]) {
      const { status } = await s.api(p, { method });
      assert.ok(status === 401 || status === 403, `${method} ${p}: ${status}`);
    }
    assert.ok(await inTrash(y.id));
  });

  test('photos of a deleted yoyo are not shown to visitors', async () => {
    const y = await addYoyo({}, 1);
    await del(`/api/yoyos/${y.id}`);
    for (const url of [y.photos[0].url, y.photos[0].thumbUrl]) {
      assert.equal((await s.api(url)).status, 404, url);
      const mine = await own(url);
      assert.equal(mine.status, 200, url);
      assert.match(mine.headers.get('cache-control'), /no-store/);
    }
  });

  test('deleting forever removes the files and blanks the record, and cannot be undone', async () => {
    const y = await addYoyo({ seller: 'Private seller' }, 1);
    assert.equal((await del(`/api/yoyos/trash/${y.id}`)).status, 404, 'a live yoyo is never deleted forever in one step');
    await del(`/api/yoyos/${y.id}`);
    await body(await del(`/api/yoyos/trash/${y.id}`));
    assert.ok(await gone(y.photos[0].url));
    assert.ok(await gone(y.photos[0].thumbUrl));
    assert.ok(!await inTrash(y.id));
    assert.equal((await post(`/api/yoyos/${y.id}/restore`)).status, 404);
    const c = await change(y.uuid);
    assert.ok(c.deleted_at, 'devices still hear that it is gone');
    assert.equal(c.seller, '');
    assert.equal(c.paid, null);
  });

  test('emptying the trash leaves live yoyos alone', async () => {
    const keep = await addYoyo({ model: 'Keeper' }, 1);
    const a = await addYoyo({}, 1);
    await del(`/api/yoyos/${a.id}`);
    const { deleted } = await body(await del('/api/yoyos/trash'));
    assert.ok(deleted >= 1);
    assert.deepEqual(await trash(), []);
    assert.ok(await gone(a.photos[0].url));
    assert.equal((await s.api(keep.photos[0].url)).status, 200);
  });

  describe('with a syncing device', () => {
    test('a delete, then a restore made in the same second, both reach it as newer', async () => {
      const y = await addYoyo();
      await del(`/api/yoyos/${y.id}`);
      const gone1 = await change(y.uuid);
      assert.ok(gone1.deleted_at);
      assert.deepEqual(gone1.photos, [], 'the feed never lists a deleted yoyo’s photos');
      await post(`/api/yoyos/${y.id}/restore`);
      const back = await change(y.uuid);
      assert.equal(back.deleted_at, null);
      assert.equal(back.photos.length, 2);
      assert.ok(back.rev > gone1.rev);
      assert.ok(back.updated_at > gone1.updated_at, 'strictly newer, so last-writer-wins picks the restore');
      const r = await push({ uuid: y.uuid, brand: 'Trash', model: 'Can', updated_at: gone1.updated_at, deleted_at: gone1.deleted_at });
      assert.equal(r.applied, false, 'the device re-sending its old delete loses');
    });

    test('a delete made on the device can be undone here, even if it sent no details', async () => {
      const y = await addYoyo();
      assert.ok((await push({ uuid: y.uuid, updated_at: ts(5), deleted_at: ts(5) })).applied);
      assert.ok(onDisk(y.photos[0].url));
      const back = await body(await post(`/api/yoyos/${y.id}/restore`));
      assert.equal(back.model, 'Can');
      assert.equal(back.photos.length, 2);
    });

    test('a blank record for a yoyo already deleted means deleted forever', async () => {
      const y = await addYoyo();
      await del(`/api/yoyos/${y.id}`);
      assert.ok((await push({ uuid: y.uuid, updated_at: ts(5), deleted_at: ts() })).applied);
      assert.ok(!await inTrash(y.id));
      assert.ok(await gone(y.photos[0].url));
    });

    test('a device that brings a deleted yoyo back keeps the photos it lists', async () => {
      const y = await addYoyo();
      await del(`/api/yoyos/${y.id}`);
      const r = await push({ uuid: y.uuid, brand: 'Trash', model: 'Can', updated_at: ts(5), deleted_at: null,
        photos: [{ uuid: y.photos[1].uuid, sort_order: 0, ext: 'jpg' }] });
      assert.deepEqual(r.missingPhotos, [], 'its file is still here, so nothing to upload');
      const back = (await live()).find((x) => x.id === y.id);
      assert.deepEqual(back.photos.map((p) => p.url), [y.photos[1].url]);
      assert.ok(await gone(y.photos[0].url));
    });
  });

  describe('when the collection is replaced', () => {
    test('an Apple app publish that does not mention it leaves it in the trash, photos and all', async () => {
      const y = await addYoyo({ model: 'Web only' });
      await body(await own(`/api/yoyos/${y.id}/videos`, json({ url: 'https://youtu.be/dQw4w9WgXcQ', title: 'Review' })));
      await del(`/api/yoyos/${y.id}`);
      const zip = await makeAppleBackup(tempDir(), [{ uuid: 'A1B2C3D4-0000-4000-8000-000000000001', brand: 'Apple', model: 'Kept' }]);
      await body(await own('/api/restore', zipForm(zip)));
      const t = (await trash()).find((x) => x.uuid === y.uuid);
      assert.equal(t.model, 'Web only');
      const back = await body(await post(`/api/yoyos/${t.id}/restore`));
      assert.deepEqual(back.photos.map((p) => p.url), y.photos.map((p) => p.url));
      assert.equal(back.videos.length, 1);
    });

    test('yoyos on the site that a publish drops are not added to the trash', async () => {
      const y = await addYoyo({ model: 'Replaced' }, 0);
      await body(await own('/api/restore', zipForm(await makeBackup(tempDir()))));
      assert.ok(!(await trash()).some((x) => x.uuid === y.uuid));
      assert.ok((await change(y.uuid)).deleted_at);
    });

    test('a backup taken on this site carries the trash with it', async () => {
      const y = await addYoyo({ model: 'In backup' }, 1);
      await del(`/api/yoyos/${y.id}`);
      const zip = Buffer.from(await (await own('/api/backup.zip')).arrayBuffer());
      await body(await del('/api/yoyos/trash'));
      assert.ok(await gone(y.photos[0].url));
      const fd = new FormData();
      fd.append('file', new Blob([zip], { type: 'application/zip' }), 'b.zip');
      await body(await own('/api/restore', { method: 'POST', body: fd }));
      const t = (await trash()).find((x) => x.uuid === y.uuid);
      const back = await body(await post(`/api/yoyos/${t.id}/restore`));
      assert.equal((await s.api(back.photos[0].url)).status, 200);
    });
  });
});
