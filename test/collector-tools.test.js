// Compare, the "already in your collection" hint and pasted pictures. The
// logic lives in public/app.js, a plain browser script, so the functions under
// test are lifted out of it by name and run on their own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// A top-level declaration: one line, or everything up to its closing line.
function lift(name) {
  const at = src.search(new RegExp(`^(function|const|let) ${name}\\b`, 'm'));
  assert.ok(at >= 0, `${name} is in app.js`);
  const first = src.slice(at, src.indexOf('\n', at));
  if (/[;}]\s*(\/\/.*)?$/.test(first)) return first;
  const end = src.slice(at).match(/^[}\]]\)?;?$/m);
  return src.slice(at, at + end.index + end[0].length);
}
function load(...names) {
  return vm.runInNewContext(`${names.map(lift).join('\n')}\n({ ${names.join(', ')} })`);
}
const plain = (v) => JSON.parse(JSON.stringify(v)); // objects from the vm have foreign prototypes

const { compareRows } = load('SENSITIVE', 'money', 'FIELD_DEFS', 'customDefs', 'ALL_FIELDS', 'FIELD_BY_KEY', 'fmtField', 'DETAIL_GROUPS', 'COMPARE_GROUPS', 'compareRows');
const rowsOf = (items, isOwner = true, defs = []) => Object.fromEntries(
  plain(compareRows(items, isOwner, defs)).flatMap((g) => g.rows).map((r) => [r.label, r]));

test('compare: values are formatted, and only rows that differ are marked', () => {
  const rows = rowsOf([
    { color: 'Blue', composition: 'BI', weight_g: 66, diameter_mm: 56, in_hand: 1 },
    { color: 'blue ', composition: 'MN', weight_g: 67.5, diameter_mm: 56, in_hand: 0 },
  ]);
  assert.deepEqual(rows.Weight, { label: 'Weight', cells: ['66 g', '67.5 g'], differs: true });
  assert.equal(rows.Composition.differs, true);
  assert.equal(rows.Diameter.differs, false);
  assert.equal(rows.Color.differs, false, 'case and stray spaces are not a difference');
  assert.deepEqual(rows['In Hand'].cells, ['Yes', 'No']);
});

test('compare: a field nobody has is left out; one only some have is a difference', () => {
  const rows = rowsOf([{ shape: 'Organic' }, { shape: '' }, {}]);
  assert.ok(!('Gap' in rows));
  assert.deepEqual(rows.Shape, { label: 'Shape', cells: ['Organic', '', ''], differs: true });
});

test('compare: custom fields come along, and a viewer who is not the owner sees no prices', () => {
  const items = [{ paid: 50, custom: { str: 'Kitty' } }, { paid: 60, custom: {} }];
  const rows = rowsOf(items, true, [{ key: 'str', label: 'String', type: 'text' }]);
  assert.deepEqual(rows.Paid.cells, ['$50.00', '$60.00']);
  assert.deepEqual(rows.String.cells, ['Kitty', '']);
  assert.ok(!('Paid' in rowsOf(items, false)));
});

const { duplicatesOf } = load('sameText', 'duplicatesOf');
test('duplicates: same brand and model, whatever the case and spacing', () => {
  const list = [
    { id: 1, brand: 'CLYW', model: 'Chief', color: 'Blue' },
    { id: 2, brand: 'clyw', model: ' chief ', color: 'Red' },
    { id: 3, brand: 'CLYW', model: 'Chief 2' },
    { id: 4, brand: 'CLYW', model: 'Chief', sale_status: 'Sold' },
    { id: 5, brand: 'CLYW', model: 'Chief', wishlist: 1 },
  ];
  const ids = (...a) => plain(duplicatesOf(list, ...a).map((y) => y.id));
  assert.deepEqual(ids('Clyw ', 'CHIEF'), [1, 2], 'sold and wished-for ones are not in the collection');
  assert.deepEqual(ids('CLYW', 'Chief', 1), [2], 'never the one being edited');
  assert.deepEqual(ids('CLYW', ''), []);
  assert.deepEqual(ids('', 'Chief'), []);
});

const { pastedImages } = load('pastedImages');
test('paste: pictures are taken, unless text is being pasted into a text box', () => {
  const png = { type: 'image/png', name: 'image.png' };
  const clip = (files, text = '') => ({ files, getData: () => text });
  assert.deepEqual(plain(pastedImages(clip([png]), true)), [png]);
  assert.deepEqual(plain(pastedImages(clip([png], 'A1\tB1'), true)), [], 'a copied spreadsheet cell carries a picture of itself too');
  assert.deepEqual(plain(pastedImages(clip([png], 'caption'), false)), [png]);
  assert.deepEqual(plain(pastedImages(clip([{ type: 'application/pdf' }]), false)), []);
  assert.deepEqual(plain(pastedImages(null, false)), []);
});

const { usablePhotos } = load('PHOTO_TYPES', 'PHOTO_MAX_BYTES', 'usablePhotos');
test('photos: the wrong kind or too large is turned away with a reason', () => {
  const ok = { type: 'image/png', size: 10 };
  assert.deepEqual(plain(usablePhotos([ok])), { good: [ok], problem: '' });
  const r = plain(usablePhotos([ok, { type: 'image/heic', size: 10 }]));
  assert.deepEqual(r.good, [ok]);
  assert.match(r.problem, /JPG, PNG, WebP or GIF/);
  assert.match(plain(usablePhotos([{ type: 'image/png', size: 11 * 1024 * 1024 }])).problem, /10 MB/);
});
