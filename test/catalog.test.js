// The printable insurance catalog (public/app.js) and what makes the site
// installable on a phone. The catalog's functions are lifted out of the plain
// browser script by name, the same way insights.test.js does it.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import sharp from 'sharp';
import { startServer } from './helpers.js';

const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function lift(name) {
  const at = src.search(new RegExp(`^(function|const|let) ${name}\\b`, 'm'));
  assert.ok(at >= 0, `${name} is in app.js`);
  const first = src.slice(at, src.indexOf('\n', at));
  if (/[;}]\s*(\/\/.*)?$/.test(first)) return first;
  return src.slice(at, at + src.slice(at).search(/^[}\]]\)?;?$/m)) + src.slice(at).match(/^[}\]]\)?;?$/m)[0];
}
const catalog = () => {
  const names = ['esc', 'money', 'plural', 'estValueOf', 'catalogItems', 'catalogTotals', 'catalogHTML'];
  return vm.runInNewContext(`${names.map(lift).join('\n')}\n({ ${names.join(', ')} })`);
};
const yoyo = (o) => ({ id: 1, brand: 'B', model: 'M', color: '', in_hand: 1, photos: [], ...o });

describe('insurance catalog', () => {
  test('lists what is in hand by brand and model, and on-order yoyos only when asked', () => {
    const owned = [yoyo({ id: 1, brand: 'YYF', model: 'Shutter' }), yoyo({ id: 2, brand: 'clyw', model: 'Peak' }),
      yoyo({ id: 3, brand: 'CLYW', model: 'Akita' }), yoyo({ id: 4, brand: 'A', in_hand: 0 })];
    const ids = (on) => [...catalog().catalogItems(owned, on).map((y) => y.id)];
    assert.deepEqual(ids(false), [3, 2, 1]);
    assert.deepEqual(ids(true), [4, 3, 2, 1]);
  });

  test('totals count a zero as a price, and report the yoyos with no value', () => {
    const t = catalog().catalogTotals([yoyo({ paid: 50, market_value: 80 }), yoyo({ retail: 100 }), yoyo({ paid: 0 }), yoyo({})]);
    assert.deepEqual({ ...t }, { count: 4, paid: 50, value: 180, unvalued: 1, unpaid: 2 });
    const html = catalog().catalogHTML([yoyo({ paid: 5 }), yoyo({ retail: 9 }), yoyo({})], {});
    assert.match(html, /Total value leaves out 1 yoyo with no price on record\. Total paid leaves out 2 yoyos with no price paid\./);
  });

  test('each value says what it is based on', () => {
    const html = catalog().catalogHTML([yoyo({ market_value: 80, retail: 60 }), yoyo({ retail: 100, paid: 70 }), yoyo({ paid: 30 }), yoyo({})], {});
    const cells = [...html.matchAll(/<td class="cat-num cat-value">(.*?)<\/td>/g)].map((m) => m[1].replace(/<[^>]+>/g, ' ').trim());
    assert.deepEqual(cells, ['$80.00  Estimate', '$100.00  Retail', '$30.00  Price paid', '—']);
  });

  test('shows the details that identify and prove a yoyo, escaped', () => {
    const html = catalog().catalogHTML([yoyo({ brand: '<b>X', color: 'Blue', serial_number: 'SN7', edition: '1 of 50', condition: 'MiB',
      purchase_date: '2025-03-01', seller: 'A & B', paid: 10, in_hand: 0 })], { owner: '<i>Me', date: 'January 2, 2027' });
    for (const s of ['&lt;b&gt;X M', 'Blue', 'Serial SN7', '1 of 50', 'MiB', '2025-03-01', 'A &amp; B', '&lt;i&gt;Me', 'January 2, 2027', 'On order']) {
      assert.ok(html.includes(s), s);
    }
    assert.ok(!html.includes('<b>X') && !html.includes('<i>Me'));
  });

  test('photos load at once (a lazy image prints blank) and can be left out', () => {
    const items = [yoyo({ photos: [{ url: '/uploads/a.jpg', thumbUrl: '/uploads/a-t.webp' }] })];
    const html = catalog().catalogHTML(items, { photos: true });
    assert.match(html, /<img[^>]+src="\/uploads\/a-t\.webp"[^>]+data-fallback="\/uploads\/a\.jpg"/);
    assert.ok(!html.includes('loading="lazy"'));
    assert.ok(!catalog().catalogHTML(items, { photos: false }).includes('<img'));
  });
});

describe('phone install', () => {
  let s;
  before(async () => { s = await startServer(); });
  after(() => s.stop());

  test('the page links a manifest with icons of the sizes it claims', async () => {
    const html = await (await s.api('/')).text();
    const link = html.match(/<link rel="manifest"[^>]*>/)?.[0] || '';
    // Without credentials a browser asks for the manifest with no password, so
    // an AUTH_USER site would answer 401 and never be installable.
    assert.match(link, /crossorigin="use-credentials"/);
    const r = await s.api(link.match(/href="([^"]+)"/)[1]);
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /manifest\+json/);
    const m = await r.json();
    assert.equal(m.display, 'standalone');
    assert.equal(m.start_url, '/');
    assert.ok(m.icons.some((i) => i.sizes === '192x192') && m.icons.some((i) => i.sizes === '512x512') && m.icons.some((i) => i.purpose === 'maskable'));
    const apple = html.match(/<link rel="apple-touch-icon" href="([^"]+)"/)[1];
    for (const { src: url, sizes } of [...m.icons, { src: apple, sizes: '180x180' }]) {
      const meta = await sharp(Buffer.from(await (await s.api(url)).arrayBuffer())).metadata();
      assert.equal(`${meta.width}x${meta.height}`, sizes, url);
      assert.equal(meta.hasAlpha, false, `${url}: iOS paints transparent corners black`);
    }
  });
});
