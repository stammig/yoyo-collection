// The page's classic scripts share one global scope, so a name declared at the
// top level of two of them stops the second from loading at all.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const read = (f) => fs.readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');

test('the scripts index.html loads can share one page', () => {
  const files = [...read('index.html').matchAll(/<script src="\/([^"?]+)/g)].map((m) => m[1]);
  assert.ok(files.includes('app.js') && files.includes('events.js') && files.includes('cases.js'), files.join());
  assert.doesNotThrow(() => new vm.Script(files.map(read).join('\n')));
});

test('yoyo rows in the usage cards can be reached by keyboard', () => {
  const html = vm.runInNewContext(`${read('events.js')}\nyoyoRowsHTML([{ y: { id: 7, brand: 'A', model: 'B' }, value: '3 days' }])`, {
    document: { getElementById: () => null }, esc: String, thumbHTML: () => '',
  });
  assert.match(html, /data-arr="7" role="button" tabindex="0"/);
});
