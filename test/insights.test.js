// The Insights calculations live in public/app.js, a plain browser script, so
// the functions under test are lifted out of it by name and run on their own.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { startServer, json } from './helpers.js';

const src = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
// A top-level declaration: one line, or everything up to its closing line.
function lift(name) {
  const at = src.search(new RegExp(`^(function|const|let) ${name}\\b`, 'm'));
  assert.ok(at >= 0, `${name} is in app.js`);
  const first = src.slice(at, src.indexOf('\n', at));
  if (/[;}]\s*(\/\/.*)?$/.test(first)) return first;
  return src.slice(at, at + src.slice(at).search(/^[}\]]\)?;?$/m)) + src.slice(at).match(/^[}\]]\)?;?$/m)[0];
}
const names = ['esc', 'SVG', 'money0', 'trimNum', 'savingsOf', 'tallyTop', 'barChart', 'histogramSVG', 'metricCard', 'insightCard',
  'pctOf', 'specValues', 'meanOf', 'collectorArchetype', 'archetypeHTML', 'roulettePool', 'pickRouletteYoyo', 'QUARTER_G', 'BOWLING_BALL_G',
  'LANDMARKS', 'plural', 'collectionTriviaHTML', 'collectorMilestones', 'milestonesHTML', 'COMP_STYLE', 'compKey', 'GEO_AXES', 'geoAxis',
  'niceTicks', 'geometryMapHTML', 'estValueOf', 'portfolioTotals', 'portfolioHTML', 'acquisitionYears', 'acquisitionHTML'];
const app = vm.runInNewContext(`${names.map(lift).join('\n')}\n({ ${names.join(', ')} })`);
const plain = (v) => JSON.parse(JSON.stringify(v)); // objects from the vm have foreign prototypes
const many = (n, y) => Array.from({ length: n }, (_, i) => ({ id: i + 1, brand: `B${i}`, model: 'M', photos: [], ...y }));

test('archetype: each rule, in order, and the fallback', () => {
  const title = (owned, isOwner = true) => app.collectorArchetype(owned, isOwner).title;
  assert.equal(title([...many(2, { composition: 'BI' }), ...many(1, { composition: 'TRI' }), ...many(2, { composition: 'MN' })]), 'Bimetal Maximalist');
  assert.notEqual(title([...many(2, { composition: 'BI' }), ...many(2, { composition: 'MN' })]), 'Bimetal Maximalist', 'half is not a majority');
  assert.equal(title([...many(2, { shape: 'Organic' }), ...many(1, { shape: 'V-Shape' }), ...many(1, { shape: 'H-Shape' })]), 'Organic Purist');
  assert.notEqual(title([...many(1, { shape: 'Organic' }), ...many(1, { shape: 'V-Shape' })]), 'Organic Purist', 'a tie is not a plurality');
  assert.equal(title(many(3, { diameter_mm: 52.9 })), 'Pocket & Undersized');
  assert.equal(title(many(3, { diameter_mm: 53, width_mm: 46 })), 'Wide-Body Shredder');
  assert.equal(title([...many(3, { brand: 'CLYW' }), ...many(4)]), 'Brand Loyalist');
  assert.equal(title([...many(2, { brand: 'CLYW' }), ...many(3)]), 'Balanced Connoisseur', 'exactly 40% is not more than 40%');
  assert.equal(title(many(3, { percent_off: 20 })), 'Deal Sniper');
  assert.equal(title(many(3, { percent_off: 20 }), false), 'Balanced Connoisseur', 'discounts are never used for visitors');
  assert.equal(title(many(3)), 'Balanced Connoisseur');
  assert.equal(title([...many(9), ...many(1, { composition: 'BI' })]), 'Balanced Connoisseur', 'one filled-in spec cannot speak for ten');
});

test('roulette: moods, in-hand only, no repeats, nothing to pick', () => {
  const owned = [60, 62, 64, 66, 68, 70].map((weight_g, i) => ({ id: i + 1, weight_g, in_hand: i === 0 ? 0 : 1, favorite: i === 3 ? 1 : 0 }));
  const ids = (mood) => plain(app.roulettePool(owned, mood).map((y) => y.id).sort());
  assert.deepEqual(ids('any'), [2, 3, 4, 5, 6]);
  assert.deepEqual(ids('light'), [2, 3]);
  assert.deepEqual(ids('heavy'), [5, 6]);
  assert.deepEqual(ids('fav'), [4]);
  for (const r of [0, 0.5, 0.999]) assert.equal(app.pickRouletteYoyo(owned, 'light', 2, () => r).id, 3);
  assert.equal(app.pickRouletteYoyo(owned, 'fav', 4).id, 4, 'the only match can come up again');
  assert.equal(app.pickRouletteYoyo(many(3, { in_hand: 1 }), 'heavy'), null);
  assert.equal(app.roulettePool([{ id: 1 }], 'any').length, 1, 'visitors have no in_hand field');
});

test('real-life comparisons use true figures and say what they cover', () => {
  const html = app.collectionTriviaHTML([...many(73, { weight_g: 66, diameter_mm: 55, body_material: '6061 AL, SS' }), ...many(1)]);
  assert.match(html, /4\.82 kg/);
  assert.match(html, /1\.3 eight-pound bowling balls, or 850 US quarters/);
  assert.match(html, /4\.0[12] m/);
  assert.match(html, /basketball hoop \(3\.05 m\)/);
  assert.match(html, /73 of 74 with a weight/);
  assert.match(html, /In 2 materials/);
  assert.equal(app.collectionTriviaHTML([{ id: 1, brand: '' }]), '');
});

test('milestones: one locked rung, progress, and the owner-only badge', () => {
  const list = app.collectorMilestones(many(18, { percent_off: 30 }), true);
  const get = (n) => list.find((b) => b.name === n);
  assert.equal(get("Baker's Dozen").have >= 13, true);
  assert.deepEqual([get('Quarter Century').have, get('Quarter Century').need], [18, 25]);
  assert.equal(get('Half Century'), undefined);
  assert.equal(get('Bargain Hunter').have, 18);
  assert.match(app.milestonesHTML(many(18), false), /18 \/ 25/);
  assert.doesNotMatch(app.milestonesHTML(many(18, { percent_off: 30 }), false), /Bargain/);
  assert.equal(app.collectorMilestones(many(100), false).filter((b) => b.icon === 'award').length, 5);
});

test('portfolio: value falls back, gain needs a price paid', () => {
  const owned = [
    { market_value: 150, retail: 100, paid: 80, percent_off: 20 },
    { market_value: null, retail: 100, paid: 90, percent_off: 10 },
    { market_value: null, retail: null, paid: 40, percent_off: null },
    { market_value: null, retail: 200, paid: null, percent_off: null },
    { market_value: null, retail: null, paid: null, percent_off: null },
  ];
  assert.deepEqual(plain(app.portfolioTotals(owned, 300, 120)),
    { value: 490, gain: 80, net: 180, avgPaid: 70, saved: 30, avgDiscount: 15 });
  assert.match(app.portfolioHTML(owned, [], 300, 0), /leaves out 1 yoyo with no price paid/);
  assert.equal(app.portfolioHTML([{ paid: null }], [], 0, 0), '');
});

test('acquisitions by year keep the gaps and read free-text dates', () => {
  const owned = ['2022-05-01', '2022-06-01', 'Spring 2024', '', null].map((purchase_date) => ({ purchase_date }));
  assert.deepEqual(plain(app.acquisitionYears(owned)), [{ label: '2022', count: 2 }, { label: '2023', count: 0 }, { label: '2024', count: 1 }]);
  assert.equal(app.acquisitionHTML([{ purchase_date: '' }]), '');
});

test('geometry map: points, missing specs, overlaps, escaping', () => {
  const owned = [
    { id: 1, brand: '<b>', model: 'x"', color: 'Red', composition: 'BI', weight_g: 65, diameter_mm: 56, width_mm: 45 },
    { id: 2, brand: 'B', model: 'y', composition: 'Wood', weight_g: 65, diameter_mm: 56, width_mm: null },
    { id: 3, brand: 'B', model: 'z', composition: 'MN', weight_g: null, diameter_mm: 50 },
  ];
  const html = app.geometryMapHTML(owned, 'diameter_mm');
  assert.equal(html.match(/class="scatter-pt"/g).length, 2);
  assert.doesNotMatch(html, /NaN|<b>|data-geo/, 'width has one point, so there is no toggle');
  assert.match(html, /1 not shown/);
  const spots = [...html.matchAll(/data-x="([^"]+)" data-y="([^"]+)"/g)].map((m) => m[0]);
  assert.notEqual(spots[0], spots[1], 'same specs, different spots');
  assert.equal(app.geometryMapHTML(owned.slice(2)), '');
});

let s, auth;
before(async () => {
  s = await startServer({ ADMIN_PASSWORD: 'test-pw' });
  auth = { Authorization: 'Bearer ' + (await (await s.api('/api/login', json({ password: 'test-pw' }))).json()).token };
});
after(() => s.stop());

test('public_insights is off by default and only the owner can change it', async () => {
  const get = async () => (await (await s.api('/api/settings')).json()).public_insights;
  const put = (headers) => s.api('/api/settings/public_insights', { ...json({ value: '1' }, headers), method: 'PUT' });
  assert.equal(await get(), '');
  assert.equal((await put({})).ok, false);
  assert.equal(await get(), '');
  assert.equal((await put(auth)).status, 200);
  assert.equal(await get(), '1');
});
