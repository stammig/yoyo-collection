// The BST post builder in public/app.js.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liftFromApp } from './helpers.js';

const { bstPostText, isPrivateHost } = liftFromApp(['money', 'trimNum', 'mdText', 'bstPrice', 'bstPostText', 'isPrivateHost']);
const A = { id: 7, brand: 'CLYW', model: 'Chief', color: 'Blue | *Gold*', condition: 'NMTBS', composition: 'MN', weight_g: 66.5, diameter_mm: 56, sale_status: 'For Sale', sale_price: 80 };
const B = { id: 9, brand: 'YYF', model: 'Shutter [v2]\nnew', color: '', condition: '', sale_status: 'For Trade', sale_price: null };
const base = 'https://yoyos.example';

test('Reddit: a table with a link per yoyo, safe against Markdown in the data', () => {
  assert.equal(bstPostText([A, B], { base }), [
    '| Yoyo | Color | Condition | Specs | Price |',
    '|:--|:--|:--|:--|:--|',
    '| [CLYW Chief](https://yoyos.example/y/7) | Blue \\| \\*Gold\\* | NMTBS | MN · 66.5 g · 56 mm | $80.00 |',
    '| [YYF Shutter \\[v2\\] new](https://yoyos.example/y/9) |  |  |  | Open to trade |',
  ].join('\n'));
});

test('Discord and forums: one block per yoyo, no table', () => {
  assert.equal(bstPostText([A, { ...B, sale_status: 'For Sale or Trade', sale_price: 25 }], { format: 'discord', base }), [
    '**CLYW Chief** – $80.00\nBlue \\| \\*Gold\\* · NMTBS · MN · 66.5 g · 56 mm\nhttps://yoyos.example/y/7',
    '**YYF Shutter \\[v2\\] new** – $25.00 or trade\nhttps://yoyos.example/y/9',
  ].join('\n\n'));
});

test('links, notes and wishlist are optional; the wishlist is never linked', () => {
  assert.doesNotMatch(bstPostText([A]), /\/y\/|Looking for/);
  const text = bstPostText([A], { base, notes: 'Ships from US\nPayPal G&S\n\nDM me\n', wanted: [{ id: 3, brand: 'G2', model: 'Jackal', color: 'Nebula' }] });
  assert.match(text, /\*\*Looking for \(ISO\)\*\*\n\n- G2 Jackal \(Nebula\)/);
  assert.doesNotMatch(text, /\/y\/3/);
  assert.ok(text.endsWith('Ships from US  \nPayPal G&S\n\nDM me'));
});

test('addresses other people cannot open are recognised', () => {
  for (const h of ['localhost', '127.0.0.1', '192.168.1.5', '172.20.0.2', 'nas', 'nas.local']) assert.ok(isPrivateHost(h), h);
  for (const h of ['yoyos.example.com', '172.64.1.1', '10downing.example']) assert.ok(!isPrivateHost(h), h);
});
