// The sizes a display case can have, and that the page offers the same ones.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { CASE_SIZES } from '../cases.js';
import { startServer, json } from './helpers.js';

const SIZES = [1, 2, 3, 6, 7, 9, 12, 24, 28, 40, 56];

test('a case can be made, and resized, to each size', async () => {
  const s = await startServer();
  try {
    for (const slots of SIZES) {
      const res = await s.api('/api/cases', json({ name: `${slots} slots`, slots }));
      assert.equal(res.status, 201, `${slots} slots`);
      assert.equal((await res.json()).slots, slots);
    }
    const [c] = await (await s.api('/api/cases')).json();
    for (const slots of SIZES) {
      const res = await s.api(`/api/cases/${c.id}`, { ...json({ slots }), method: 'PUT' });
      assert.equal((await res.json()).slots, slots);
    }
    const bad = await s.api('/api/cases', json({ name: 'Odd', slots: 5 }));
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /1, 2, 3, 6, 7, 9, 12, 24, 28, 40 or 56/);
  } finally { await s.stop(); }
});

test('the page offers the sizes the server takes, each in full rows', () => {
  const src = fs.readFileSync(new URL('../public/cases.js', import.meta.url), 'utf8');
  const cols = vm.runInNewContext(`${src}\nCASE_COLS`, { document: { addEventListener() {} } });
  assert.deepEqual(Object.keys(cols).map(Number), CASE_SIZES);
  for (const [slots, n] of Object.entries(cols)) assert.equal(slots % n, 0, `${slots} slots in rows of ${n}`);
});
