// Display cases: which yoyo sits in which slot. The Apple apps publish through
// /api/restore and Android syncs through /api/sync/*, and neither knows cases
// exist, so neither may wipe them or leave them pointing at the wrong yoyo.
import { test, describe, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { startServer, json } from './helpers.js';
import { tempDir, makeAppleBackup, makeBackup, zipForm } from './fixtures.js';

const send = (method, body, headers = {}) => ({ ...json(body, headers), method });

describe('display cases', () => {
  let s;
  beforeEach(async () => { s = await startServer(); });
  afterEach(() => s.stop());

  const addYoyo = async (model, more = {}) =>
    (await s.api('/api/yoyos', json({ brand: 'Case', model, in_hand: true, ...more }))).json();
  const addCase = async (body = { name: 'Shelf', slots: 12 }) => {
    const res = await s.api('/api/cases', json(body));
    assert.equal(res.status, 201, await res.clone().text());
    return res.json();
  };
  const place = (c, slot, y) => s.api(`/api/cases/${c.id}/slots/${slot}`, send('PUT', { yoyo_id: y.id }));
  // { 'Shelf': { 0: 'Alpha' } } — what is where, by name.
  const layout = async () => {
    const names = new Map((await (await s.api('/api/yoyos')).json()).map((y) => [y.id, y.model]));
    const cases = await (await s.api('/api/cases')).json();
    return Object.fromEntries(cases.map((c) => [c.name, Object.fromEntries(c.items.map((i) => [i.slot, names.get(i.yoyo_id)]))]));
  };

  test('a yoyo goes into an empty slot', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    assert.equal((await place(c, 3, a)).status, 200);
    assert.deepEqual(await layout(), { Shelf: { 3: 'Alpha' } });
  });

  test('a yoyo is only ever in one slot, across all cases', async () => {
    const c = await addCase(), d = await addCase({ name: 'Travel', slots: 24 }), a = await addYoyo('Alpha');
    await place(c, 0, a);
    await place(d, 23, a);
    assert.deepEqual(await layout(), { Shelf: {}, Travel: { 23: 'Alpha' } });
  });

  test('moving onto a taken slot swaps the two', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), b = await addYoyo('Beta');
    await place(c, 0, a); await place(c, 1, b);
    await place(c, 1, a);
    assert.deepEqual(await layout(), { Shelf: { 0: 'Beta', 1: 'Alpha' } });
  });

  test('a yoyo from outside takes over the slot', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), b = await addYoyo('Beta');
    await place(c, 0, a);
    await place(c, 0, b);
    assert.deepEqual(await layout(), { Shelf: { 0: 'Beta' } });
  });

  test('taking a yoyo out empties the slot and keeps the yoyo', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    await place(c, 0, a);
    assert.equal((await s.api(`/api/cases/${c.id}/slots/0`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await layout(), { Shelf: {} });
    assert.equal((await s.api(`/api/yoyos/${a.id}`)).status, 200);
  });

  test('a yoyo moved to the wishlist leaves its slot, and a wanted one can not take one', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    await place(c, 0, a);
    await s.api(`/api/yoyos/${a.id}`, send('PUT', { wishlist: true }));
    assert.deepEqual(await layout(), { Shelf: {} });
    assert.equal((await place(c, 1, a)).status, 404);
  });

  test('a deleted yoyo gets its slot back on undo, and gives it up when deleted forever', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    await place(c, 0, a);
    await s.api(`/api/yoyos/${a.id}`, { method: 'DELETE' });
    assert.deepEqual(await layout(), { Shelf: {} });
    await s.api(`/api/yoyos/${a.id}/restore`, { method: 'POST' });
    assert.deepEqual(await layout(), { Shelf: { 0: 'Alpha' } });
    await s.api(`/api/yoyos/${a.id}`, { method: 'DELETE' });
    assert.equal((await s.api(`/api/yoyos/trash/${a.id}`, { method: 'DELETE' })).status, 200);
    const db = new DatabaseSync(path.join(s.dir, 'yoyos.db'), { readOnly: true });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM case_items').get().n, 0);
    db.close();
  });

  test('an Apple app publish keeps the wishlist, the trash and the slots, each once', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), binned = await addYoyo('Binned');
    await addYoyo('Wanted', { in_hand: false, wishlist: true });
    await place(c, 0, a); await place(c, 1, binned);
    await s.api(`/api/yoyos/${binned.id}`, { method: 'DELETE' });
    const zip = await makeAppleBackup(tempDir(), [{ uuid: a.uuid.toUpperCase(), brand: 'Case', model: 'Alpha', in_hand: 1 }]);
    const res = await s.api('/api/restore', zipForm(zip));
    assert.equal(res.status, 200, await res.clone().text());
    const now = await (await s.api('/api/yoyos')).json();
    assert.deepEqual(now.map((y) => [y.model, y.wishlist]).sort(), [['Alpha', 0], ['Wanted', 1]]);
    const [trashed] = await (await s.api('/api/yoyos/trash')).json();
    assert.equal(trashed.model, 'Binned');
    await s.api(`/api/yoyos/${trashed.id}/restore`, { method: 'POST' });
    assert.deepEqual(await layout(), { Shelf: { 0: 'Alpha', 1: 'Binned' } });
  });

  test('bad names, sizes, slots and yoyos are refused', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), sold = await addYoyo('Gone', { sale_status: 'Sold' });
    assert.equal((await s.api('/api/cases', json({ name: '  ', slots: 12 }))).status, 400);
    assert.equal((await s.api('/api/cases', json({ name: 'Odd', slots: 13 }))).status, 400);
    for (const slot of ['12', '-1', '1.5', 'x']) assert.equal((await place(c, slot, a)).status, 400, `slot ${slot}`);
    assert.equal((await place(c, 0, { id: 9999 })).status, 404);
    assert.equal((await place(c, 0, sold)).status, 404);
    assert.equal((await place({ id: 9999 }, 0, a)).status, 404);
  });

  test('a case can be renamed, and resized unless that would drop a yoyo', async () => {
    const c = await addCase({ name: 'Big', slots: 24 }), a = await addYoyo('Alpha');
    await place(c, 20, a);
    const shrink = await s.api(`/api/cases/${c.id}`, send('PUT', { slots: 12 }));
    assert.equal(shrink.status, 409);
    await place(c, 2, a);
    const ok = await (await s.api(`/api/cases/${c.id}`, send('PUT', { name: 'Small', slots: 12 }))).json();
    assert.equal(ok.slots, 12);
    assert.deepEqual(await layout(), { Small: { 2: 'Alpha' } });
  });

  test('deleting a case keeps its yoyos', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    await place(c, 0, a);
    assert.equal((await s.api(`/api/cases/${c.id}`, { method: 'DELETE' })).status, 200);
    assert.deepEqual(await layout(), {});
    assert.equal((await s.api(`/api/yoyos/${a.id}`)).status, 200);
    const again = await addCase();
    assert.equal((await place(again, 0, a)).status, 200);
  });

  test('a deleted or sold yoyo leaves its slot free to use', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), b = await addYoyo('Beta'), d = await addYoyo('Gamma');
    await place(c, 0, a); await place(c, 1, b); await place(c, 2, d);
    await s.api(`/api/yoyos/${a.id}`, { method: 'DELETE' });
    await s.api(`/api/yoyos/${b.id}`, send('PUT', { sale_status: 'Sold' }));
    assert.deepEqual(await layout(), { Shelf: { 2: 'Gamma' } });
    await place(c, 0, d);
    assert.deepEqual(await layout(), { Shelf: { 0: 'Gamma' } });
  });

  test('an Apple publish keeps every case, matched to the republished yoyos', async () => {
    const c = await addCase(), a = await addYoyo('Alpha'), b = await addYoyo('Beta');
    await place(c, 0, a); await place(c, 5, b);
    // The app's ids are its own and its uuids are upper-case; Alpha is no longer on the phone.
    const zip = await makeAppleBackup(tempDir(), [
      { uuid: crypto.randomUUID().toUpperCase(), brand: 'Case', model: 'New first' },
      { uuid: b.uuid.toUpperCase(), brand: 'Case', model: 'Beta' },
    ]);
    assert.equal((await s.api('/api/restore', zipForm(zip))).status, 200);
    assert.deepEqual(await layout(), { Shelf: { 5: 'Beta' } });
  });

  test('a web backup brings its cases back and replaces the current ones', async () => {
    const c = await addCase(), a = await addYoyo('Alpha');
    await place(c, 7, a);
    const zip = Buffer.from(await (await s.api('/api/backup.zip')).arrayBuffer());
    await s.api(`/api/cases/${c.id}`, { method: 'DELETE' });
    await addCase({ name: 'Later', slots: 24 });
    const fd = new FormData();
    fd.append('file', new Blob([zip]), 'backup.zip');
    assert.equal((await s.api('/api/restore', { method: 'POST', body: fd })).status, 200);
    assert.deepEqual(await layout(), { Shelf: { 7: 'Alpha' } });
  });

  test('bad case rows in a backup are dropped, not restored', async () => {
    const zip = await makeBackup(tempDir(), { setup: (db) => {
      const y = '11111111-1111-4111-8111-111111111111';
      db.exec("INSERT INTO cases (id, name, slots) VALUES (1, 'Fine', 12), (2, 'Huge', 100000)");
      db.prepare('INSERT INTO case_items (case_id, slot, yoyo_uuid) VALUES (1, 99, ?), (2, 0, ?)').run(y, 'x');
    } });
    assert.equal((await s.api('/api/restore', zipForm(zip))).status, 200);
    assert.deepEqual(await layout(), { Fine: {} });
  });

  test('a yoyo edited through Android sync stays in its slot', async () => {
    await s.stop();
    s = await startServer({ ADMIN_PASSWORD: 'pw' });
    const { token } = await (await s.api('/api/login', json({ password: 'pw' }))).json();
    const auth = { Authorization: `Bearer ${token}` };
    const a = await (await s.api('/api/yoyos', json({ brand: 'Case', model: 'Alpha' }, auth))).json();
    const c = await (await s.api('/api/cases', json({ name: 'Shelf', slots: 12 }, auth))).json();
    await s.api(`/api/cases/${c.id}/slots/4`, send('PUT', { yoyo_id: a.id }, auth));
    const later = new Date(Date.now() + 60_000).toISOString().slice(0, 19).replace('T', ' ');
    const push = await s.api('/api/sync/push', json({ yoyos: [{ uuid: a.uuid.toUpperCase(), brand: 'Case', model: 'Renamed', updated_at: later }] }, auth));
    assert.equal((await push.json()).results[0].applied, true);
    const [got] = await (await s.api('/api/cases', { headers: auth })).json();
    assert.deepEqual(got.items, [{ slot: 4, yoyo_id: a.id }]);
  });
});

describe('who can see and change display cases', () => {
  let s;
  afterEach(() => s.stop());

  for (const [name, env] of [['a password is set', { ADMIN_PASSWORD: 'pw' }], ['READ_ONLY has no owner', { READ_ONLY: '1' }]]) {
    test(`visitors get nothing when ${name}`, async () => {
      s = await startServer(env);
      assert.equal((await s.api('/api/cases')).status, 403);
      assert.equal((await s.api('/api/cases', json({ name: 'X', slots: 12 }))).status, 403);
    });
  }

  test('with the read-only switch on, the owner sees cases but cannot change them', async () => {
    s = await startServer({ ADMIN_PASSWORD: 'pw' });
    const { token } = await (await s.api('/api/login', json({ password: 'pw' }))).json();
    const auth = { Authorization: `Bearer ${token}` };
    await s.api('/api/settings/read_only', send('PUT', { value: '1' }, auth));
    assert.equal((await s.api('/api/cases', { headers: auth })).status, 200);
    assert.equal((await s.api('/api/cases', json({ name: 'X', slots: 12 }, auth))).status, 403);
  });
});

// The page logic lives in public/cases.js, a plain browser script; its pure
// functions are run on their own here.
describe('picking on the cases page', async () => {
  const { default: fs } = await import('node:fs');
  const { default: vm } = await import('node:vm');
  const src = fs.readFileSync(new URL('../public/cases.js', import.meta.url), 'utf8');
  const page = vm.runInNewContext(`${src}\n({ caseClick, uncasedYoyos, caseSpot })`, { document: { addEventListener() {} } });
  const click = (pick, hit) => JSON.parse(JSON.stringify(page.caseClick(pick, hit)));

  test('a yoyo then a slot, or a slot then a yoyo, places it', () => {
    const place = { yoyo: 7, caseId: 1, slot: 0 };
    assert.deepEqual(click({ yoyo: 7 }, { caseId: 1, slot: 0 }), { place });
    assert.deepEqual(click({ yoyo: 7 }, { caseId: 1, slot: 0, yoyo: 9 }), { place });
    assert.deepEqual(click({ caseId: 1, slot: 0 }, { yoyo: 7 }), { place });
  });
  test('the first click picks, the same click again lets go, another moves the pick', () => {
    assert.deepEqual(click(null, { caseId: 1, slot: 0, yoyo: 7 }), { pick: { yoyo: 7 } });
    assert.deepEqual(click({ yoyo: 7 }, { caseId: 1, slot: 0, yoyo: 7 }), { pick: null });
    assert.deepEqual(click({ yoyo: 7 }, { yoyo: 8 }), { pick: { yoyo: 8 } });
    assert.deepEqual(click({ caseId: 1, slot: 0 }, { caseId: 1, slot: 0 }), { pick: null });
    assert.deepEqual(click({ caseId: 1, slot: 0 }, { caseId: 1, slot: 2 }), { pick: { caseId: 1, slot: 2 } });
  });
  test('only yoyos in hand and not in a case are offered', () => {
    const cases = [{ id: 1, items: [{ slot: 4, yoyo_id: 1 }] }];
    const owned = [{ id: 1, in_hand: 1 }, { id: 2, in_hand: 1 }, { id: 3, in_hand: 0 }];
    assert.deepEqual(page.uncasedYoyos(owned, cases).map((y) => y.id), [2]);
    assert.equal(page.caseSpot(1, cases).slot, 4);
  });
});
