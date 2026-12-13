#!/usr/bin/env node
// fill-specs.mjs — crawl manufacturer and retailer shops (plus the yoyo wiki)
// for the specs an export is missing, and write two CSVs:
//   review.csv  one row per yoyo: current value, found value and source URL per field
//   import.csv  rows that gained at least one value, in the app's CSV_MAP column
//               names, existing values preserved, ready for POST /api/import
//
// No API keys, no LLM. Plain HTTP against public catalog endpoints:
//   Shopify      /products.json?limit=250&page=N
//   BigCartel    /products.json
//   WooCommerce  /wp-json/wc/store/v1/products?per_page=100&page=N
//   Squarespace  /<shop-path>?format=json
//   Wix/other    sitemap.xml -> store-products sitemap -> product pages
//   yoyo.fandom.com MediaWiki API (infobox) as a last resort for vintage throws
//
// Usage:
//   node tools/fill-specs.mjs --csv export.csv --cache .cache --out out [--only 1,2,3] [--refresh]
//                             [--no-amazon] [--no-retail] [--no-archives] [--no-wiki] [--verbose]
//
// The app's Audit view runs this through server.js (POST /api/audit/fill) and reads out/review.json.
//
// Everything fetched is cached under --cache so reruns are free; --refresh ignores the cache.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { parse } from 'csv-parse/sync';
import { stringify } from 'csv-stringify/sync';

// ---------- CLI ----------
const args = Object.fromEntries(
  process.argv.slice(2).reduce((acc, a, i, arr) => {
    if (!a.startsWith('--')) return acc;
    const k = a.slice(2);
    const v = arr[i + 1] && !arr[i + 1].startsWith('--') ? arr[i + 1] : true;
    acc.push([k, v]);
    return acc;
  }, []),
);
if (!args.csv && !args.sources) {
  console.error('usage: node tools/fill-specs.mjs --csv export.csv [--cache dir] [--out dir] [--only ids] [--refresh] [--no-wiki]');
  process.exit(2);
}
const CACHE = path.resolve(args.cache || '.fill-specs-cache');
const OUT = path.resolve(args.out || 'fill-specs-out');
const ONLY = args.only ? new Set(String(args.only).split(',').map((s) => s.trim())) : null;
const REFRESH = !!args.refresh;
const USE_WIKI = !args['no-wiki'];
const USE_AMAZON = !args['no-amazon'];
const USE_RETAIL = !args['no-retail'];
const USE_ARCHIVES = !args['no-archives'];
const EXTRA = args.extra ? String(args.extra).split(/[,\s]+/).map((u) => u.trim()).filter(Boolean) : [];
const VERBOSE = !!args.verbose;
const UA = 'Mozilla/5.0 (compatible; yoyo-collection fill-specs; +https://github.com/stammig/yoyo-collection)';
if (!args.sources) {
  fs.mkdirSync(CACHE, { recursive: true });
  fs.mkdirSync(OUT, { recursive: true });
}

// ---------- sources ----------
function SOURCES_LIST() {
  return SOURCES.map((s) => ({ host: s.host, platform: s.platform, brands: s.brands || [], role: s.archive ? 'archive' : s.platform === 'amazon' ? 'amazon' : s.retailer ? 'retailer' : 'maker', path: s.path || '' }))
    .concat([{ host: 'yoyo.fandom.com', platform: 'wiki', brands: [], role: 'wiki', path: '' }]);
}
function BRAND_ALIASES_LIST() { return BRAND_ALIASES; }
// brands: CSV Brand values this shop is the maker for. retailer: carries many brands.
// page: fetch the product page too (specs live there, not in the catalog description).
const SOURCES = [
  { host: 'cariboulodge.store', platform: 'shopify', brands: ['Caribou Lodge'] },
  { host: 'duncantoys.com', platform: 'shopify', brands: ['Duncan', 'Playmaxx'], page: true },
  { host: 'ensoyoyo.com', platform: 'shopify', brands: ['Enso Yoyo'] },
  { host: 'spintektoys.com', platform: 'shopify', brands: ['Spintek'] },
  { host: 'w1ldyoyo.com', platform: 'shopify', brands: ['W1LD'], page: true },
  { host: 'yoyofactory.com', platform: 'shopify', brands: ['YoYoFactory'], page: true },
  { host: 'yoyofriends.store', platform: 'shopify', brands: ['Yoyofriends'] },
  { host: 'yozean.com', platform: 'shopify', brands: ['Yozean', 'R2FG', 'R2FG x Yozean'] },
  { host: 'dresseldesigns.bigcartel.com', platform: 'bigcartel', brands: ['Dressel Designs'] },
  { host: 'timcorproductions.bigcartel.com', platform: 'bigcartel', brands: ['TimCor Productions'] },
  { host: 'www.layerinfinity.com', platform: 'bigcartel', brands: ['Layer Infinity'] },
  { host: 'www.recessintl.com', platform: 'squarespace', path: '/shop', brands: ['Recess', 'Recess x Jake Bullock'], page: true },
  { host: 'www.unprld.com', platform: 'squarespace', path: '/store', brands: ['unprld'], page: true },
  { host: 'www.wickedyoyos.com', platform: 'squarespace', path: '/shop', brands: ['Wicked Yoyos'], page: true },
  { host: 'www.gsquaredyoyos.com', platform: 'woocommerce', brands: ['G Squared Yoyos'] },
  { host: 'www.c3yoyodesign.com', platform: 'woocommerce', brands: ['C3yoyodesign'] },
  { host: 'www.gomagicyoyo.com', platform: 'sitemap', brands: ['Magicyoyo'], page: true },
  // archive: structured specs + release year for current and vintage throws, every brand
  { host: 'yoyoarchive.org', platform: 'archive', retailer: true, archive: true },
  // museum: per-yoyo search (POST form), exhibit pages carry specs, shape, finish and year
  { host: 'www.yoyomuseum.com', platform: 'museum', retailer: true, archive: true, lookup: true },
  // retailers, in order of preference
  { host: 'yoyoexpert.com', platform: 'shopify', retailer: true, page: true },
  { host: 'www.yoyosam.com', platform: 'shopify', retailer: true },
  { host: 'yoyoloco.com', platform: 'shopify', retailer: true },
  { host: 'usa.yoyostorerewind.com', platform: 'shopify', retailer: true, page: true },
  { host: 'modernyoyos.com', platform: 'shopify', retailer: true },
  { host: 'yo-yoshop.com', platform: 'shopify', retailer: true },
  { host: 'topsyo.com', platform: 'shopify', retailer: true },
  // amazon: only for yoyos bought there (Seller column). Searches the listing title Ben pasted into
  // Description when there is one, else "<brand> <model> yoyo"; specs come from the listing's bullets.
  { host: 'www.amazon.com', platform: 'amazon', retailer: true, lookup: true, gate: (row) => /amazon/i.test(row.Seller || '') },
];

// how a brand shows up as a vendor / in a title at retailers
const BRAND_ALIASES = {
  'Caribou Lodge': ['caribou lodge', 'clyw'],
  Magicyoyo: ['magicyoyo', 'magic yoyo', 'magic yo-yo', 'magic yo yo'],
  YoYoFactory: ['yoyofactory', 'yoyo factory', 'yyf'],
  Yoyofriends: ['yoyofriends', 'yoyo friends'],
  W1LD: ['w1ld'],
  Yozean: ['yozean', 'yoyoofficer', 'r2fg'],
  R2FG: ['r2fg', 'yozean'],
  'R2FG x Yozean': ['r2fg', 'yozean'],
  Recess: ['recess'],
  'Recess x Jake Bullock': ['recess', 'jake bullock'],
  'G Squared Yoyos': ['g squared', 'gsquared', 'g2'],
  'BC Yoyos': ['bc', "what's next", 'whats next'],
  'Custom Products': ['custom products', 'custom yo', 'custom'],
  Playmaxx: ['playmaxx', 'proyo', 'duncan'],
  'Team Losi': ['team losi', 'losi'],
  'Yoyo King': ['yoyo king', 'yoyoking'],
  'Enso Yoyo': ['enso'],
  'Dressel Designs': ['dressel'],
  C3yoyodesign: ['c3yoyodesign', 'c3 yoyo', 'c3'],
  'Bandai Namco': ['bandai', 'hyper yo-yo', 'hyper yoyo'],
  YoyoJam: ['yoyojam', 'yyj'],
  'TimCor Productions': ['timcor'],
  'Layer Infinity': ['layer infinity'],
  unprld: ['unprld', 'unparalleled'],
  'Wicked Yoyos': ['wicked'],
  Spintek: ['spintek'],
  Duncan: ['duncan'],
  Henrys: ['henrys', "henry's"],
  Yomega: ['yomega'],
  Aerobie: ['aerobie'],
  Goliath: ['goliath'],
  Vosun: ['vosun'],
  '7YO': ['7yo'],
  Watieoboo: ['watieoboo'],
  Yoyostudio: ['yoyostudio', 'yoyo studio'],
  Fetesnice: ['fetesnice'],
  'Ace Yo': ['aceyo', 'ace yo'],
};
if (args.sources) {
  // the source table, for the app's "what gets searched" note (no network)
  process.stdout.write(JSON.stringify({ sources: SOURCES_LIST(), brands: Object.keys(BRAND_ALIASES_LIST()) }));
  process.exit(0);
}
const aliasesFor = (brand) => BRAND_ALIASES[brand] || [brand.toLowerCase()];

// ---------- fields ----------
// CSV header -> internal key
const FIELDS = [
  { key: 'weight', col: 'Weight', fmt: (v) => `${v.toFixed(2)} g` },
  { key: 'diameter', col: 'Diameter', fmt: (v) => `${v.toFixed(2)} mm` },
  { key: 'width', col: 'Width', fmt: (v) => `${v.toFixed(2)} mm` },
  { key: 'gap', col: 'Gap Width', fmt: (v) => `${v.toFixed(2)} mm` },
  { key: 'bearing', col: 'Bearing Size', fmt: (v) => v },
  { key: 'response', col: 'Reponse Type', fmt: (v) => v }, // sic: the app's header
  { key: 'retail', col: 'Retail', fmt: (v) => `$${v.toFixed(2)}` },
  { key: 'release', col: 'Release Date', fmt: (v) => v },
  // review.csv only: free-text in the app, so never written to import.csv and never a reason to look a yoyo up
  { key: 'shape', col: 'Shape', fmt: (v) => v, extra: true },
  { key: 'finish', col: 'Finish', fmt: (v) => v, extra: true },
];
const CORE = FIELDS.filter((f) => !f.extra);
// the app's own column names (what PUT /api/yoyos/:id takes)
const APP_KEY = { weight: 'weight_g', diameter: 'diameter_mm', width: 'width_mm', gap: 'gap_mm', bearing: 'bearing_size', response: 'response_type', retail: 'retail', release: 'release_date', shape: 'shape', finish: 'finish' };

// ---------- http with cache + per-host throttle ----------
const lastHit = new Map();
const hostQueue = new Map();
const MIN_GAP_MS = 1000;
const HOST_GAP_MS = { 'www.amazon.com': 4000 }; // be gentle with hosts that block crawlers
const HOST_UA = { 'www.amazon.com': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36' };
const MIN_SCORE = 70; // candidates below this are ignored
const SURE_SCORE = 90; // fills below this (or with conflicting alternatives) stay in review.csv only
function throttled(host, fn) {
  const prev = hostQueue.get(host) || Promise.resolve();
  const next = prev.then(async () => {
    const wait = (HOST_GAP_MS[host] || MIN_GAP_MS) - (Date.now() - (lastHit.get(host) || 0));
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastHit.set(host, Date.now());
    return fn();
  });
  hostQueue.set(host, next.catch(() => {}));
  return next;
}
const sha = (s) => crypto.createHash('sha1').update(s).digest('hex');
async function fetchText(url, { kind = 'page', form = null } = {}) {
  const body = form ? new URLSearchParams(form).toString() : null;
  const file = path.join(CACHE, kind, sha(url + (body ? '?' + body : '')) + (kind === 'page' ? '.html' : '.json'));
  if (!REFRESH && fs.existsSync(file)) return fs.readFileSync(file, 'utf8');
  const host = new URL(url).host;
  const text = await throttled(host, async () => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), 30000);
    try {
      const headers = { 'User-Agent': HOST_UA[host] || UA, Accept: '*/*', 'Accept-Language': 'en-US,en;q=0.9' };
      if (body) headers['Content-Type'] = 'application/x-www-form-urlencoded';
      const res = await fetch(url, { method: body ? 'POST' : 'GET', body, headers, signal: ctl.signal, redirect: 'follow' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } finally {
      clearTimeout(t);
    }
  });
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
  return text;
}
async function fetchJson(url) {
  return JSON.parse(await fetchText(url, { kind: 'json' }));
}

// ---------- text utils ----------
function htmlToText(html) {
  if (!html) return '';
  let t = String(html)
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>|<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<\/(?:p|div|li|tr|td|th|h\d|dd|dt|section|article|table|ul|ol|blockquote)>|<br\s*\/?>/gi, ' | ')
    .replace(/<[^>]+>/g, ' ');
  t = decodeEntities(t)
    .replace(/[：]/g, ':')
    .replace(/[（]/g, '(')
    .replace(/[）]/g, ')')
    .replace(/[–—−]/g, '-')
    .replace(/ /g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/(\s*\|\s*)+/g, ' | ');
  return t.trim();
}
function decodeEntities(s) {
  const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '-', mdash: '-', deg: '°', hellip: '...' };
  return s
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => map[n.toLowerCase()] ?? m);
}
const STOP = new Set(['yoyo', 'yoyos', 'yo', 'yos', 'the', 'a', 'an', 'by', 'and', 'of', 'edition', 'ed', 'return', 'top', 'tops', 'signature', 'model', 'new', 'kit', 'anniversary', 'gen', 'generation', 'ver', 'version']);
const ORDINAL = /^\d+(?:st|nd|rd|th)$/;
// a model code such as CK-01, D0301A, X032A, S02: letters+digits, or a bare number
const CODE = /^(?:(?=.*\d)[a-z0-9]{2,8}|[a-z])$/;
function lev1(a, b) {
  // true when a and b are within one edit (insert/delete/substitute)
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const ra = a.slice(i), rb = b.slice(i);
  return ra.slice(1) === rb.slice(1) || ra.slice(1) === rb || ra === rb.slice(1);
}
function tokens(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/yo-yos?|yo yos?/g, ' ')
    .replace(/\(.*?\)|（.*?）|\[.*?\]/g, ' ')
    .replace(/\b([a-z]{1,3})-(\d{1,4}[a-z]?)\b/g, '$1$2') // CK-01 -> ck01, one code token
    .replace(/[^a-z0-9]+/g, ' ')
    .split(' ')
    .filter((w) => w && !STOP.has(w) && !ORDINAL.test(w));
}
function stripBrand(s, brand) {
  let out = String(s || '').toLowerCase();
  for (const a of aliasesFor(brand)) out = out.split(a.toLowerCase()).join(' ');
  return out;
}
const ACCESSORY = /\b(string|strings|pads?|bearings?|case|holder|t-?shirt|shirt|sticker|hoodie|counterweight|counter weight|axle|glove|poster|pin|hat|bag)\b/i;
const QUALIFIER = new Set(['jr', 'junior', 'mini', 'metal', 'plastic', 'pc', 'al', 'ti', 'titanium', 'v2', 'v3', 'ii', 'iii', 'plus', 'lite', 'xl', 'max', 'pro', 'evo', 'se', 'mk2', 'mkii', 'bimetal', 'bi', 'mono', 'monometal', 'x', 'xp', 'hyper', 'power', 'stealth', 'wing', 'hd', 'og', 'retro', 'classic']);
const GRADE = /\b(b-?grade|open box|used|blem|second)\b/i;

// ---------- catalog adapters ----------
async function loadCatalog(src) {
  const file = path.join(CACHE, 'catalog', (src.url ? sha(src.url) : src.host.replace(/[^a-z0-9.-]/gi, '_')) + '.json');
  if (!REFRESH && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  let items = [];
  try {
    items = await ADAPTERS[src.platform](src);
  } catch (e) {
    console.error(`  ! ${src.host}: ${e.message}`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(items));
  return items;
}
const money = (v) => (v == null || v === '' ? null : Number(String(v).replace(/[^0-9.]/g, '')) || null);
const ADAPTERS = {
  async shopify(src) {
    const out = [];
    for (let page = 1; page <= 40; page++) {
      const d = await fetchJson(`https://${src.host}/products.json?limit=250&page=${page}`);
      const ps = d.products || [];
      if (!ps.length) break;
      for (const p of ps) {
        const prices = (p.variants || []).map((v) => money(v.price)).filter(Boolean);
        const cmp = (p.variants || []).map((v) => money(v.compare_at_price)).filter(Boolean);
        out.push({
          title: p.title,
          vendor: p.vendor || '',
          handle: p.handle,
          url: `https://${src.host}/products/${p.handle}`,
          price: prices.length ? Math.min(...prices) : null,
          compareAt: cmp.length ? Math.max(...cmp) : null,
          text: htmlToText(p.body_html),
          published: (p.published_at || '').slice(0, 10),
        });
      }
      if (ps.length < 250) break;
    }
    return out;
  },
  async bigcartel(src) {
    const d = await fetchJson(`https://${src.host}/products.json`);
    return (Array.isArray(d) ? d : []).map((p) => ({
      title: p.name,
      vendor: '',
      handle: p.permalink,
      url: `https://${src.host}${p.url}`,
      price: money(p.price ?? p.default_price),
      compareAt: null,
      text: htmlToText(p.description),
      published: (p.created_at || '').slice(0, 10),
    }));
  },
  async woocommerce(src) {
    const out = [];
    for (let page = 1; page <= 20; page++) {
      const d = await fetchJson(`https://${src.host}/wp-json/wc/store/v1/products?per_page=100&page=${page}`);
      if (!Array.isArray(d) || !d.length) break;
      for (const p of d) {
        const unit = 10 ** (p.prices?.currency_minor_unit ?? 2);
        out.push({
          title: decodeEntities(p.name),
          vendor: '',
          handle: p.slug,
          url: p.permalink,
          price: p.prices?.price ? Number(p.prices.price) / unit : null,
          compareAt: p.prices?.regular_price ? Number(p.prices.regular_price) / unit : null,
          text: htmlToText((p.short_description || '') + ' | ' + (p.description || '')),
          published: '',
        });
      }
      if (d.length < 100) break;
    }
    return out;
  },
  async squarespace(src) {
    const out = [];
    let url = `https://${src.host}${src.path || '/shop'}?format=json`;
    for (let n = 0; n < 20 && url; n++) {
      const d = await fetchJson(url);
      for (const i of d.items || []) {
        const variants = i.variants || [];
        const prices = variants.map((v) => money(v.price ?? v.priceMoney?.value)).filter(Boolean);
        out.push({
          title: i.title,
          vendor: '',
          handle: i.urlId,
          url: `https://${src.host}${i.fullUrl}`,
          price: prices.length ? Math.min(...prices) : i.priceCents ? i.priceCents / 100 : null,
          compareAt: null,
          text: htmlToText((i.excerpt || '') + ' | ' + (i.body || '')),
          published: i.publishOn ? new Date(i.publishOn).toISOString().slice(0, 10) : '',
        });
      }
      const next = d.pagination?.nextPageUrl;
      url = next ? `https://${src.host}${next}${next.includes('?') ? '&' : '?'}format=json` : null;
    }
    return out;
  },
  // Wix / Square / anything else: product URLs from the sitemap, text filled in later from the page
  async sitemap(src) {
    const locs = (xml) => [...xml.matchAll(/<loc>\s*([^<]+?)\s*<\/loc>/g)].map((m) => m[1]);
    const root = await fetchText(`https://${src.host}/sitemap.xml`);
    let urls = locs(root);
    const subs = urls.filter((u) => /sitemap.*\.xml$/i.test(u));
    if (subs.length) {
      urls = [];
      for (const s of subs.filter((u) => /product|store|shop/i.test(u))) urls.push(...locs(await fetchText(s)));
    }
    return urls
      .filter((u) => /product|shop|store/i.test(u))
      .map((u) => {
        const slug = u.replace(/\/+$/, '').split('/').pop();
        return { title: slug.replace(/[-_]+/g, ' '), vendor: '', handle: slug, url: u, price: null, compareAt: null, text: '', published: '', lazy: true };
      });
  },
  // an extra shop typed in by the owner: find out what runs it, then use that adapter
  async detect(src) {
    const tryJson = async (url) => { try { return await fetchJson(url); } catch { return null; } };
    const sh = await tryJson(`https://${src.host}/products.json?limit=1`);
    if (sh && Array.isArray(sh.products)) { src.platform = 'shopify'; return ADAPTERS.shopify(src); }
    if (Array.isArray(sh) && sh.length && sh[0].permalink !== undefined) { src.platform = 'bigcartel'; return ADAPTERS.bigcartel(src); }
    const woo = await tryJson(`https://${src.host}/wp-json/wc/store/v1/products?per_page=1`);
    if (Array.isArray(woo)) { src.platform = 'woocommerce'; return ADAPTERS.woocommerce(src); }
    for (const p of ['/shop', '/store', '/products', '/collection']) {
      const sq = await tryJson(`https://${src.host}${p}?format=json`);
      if (sq && Array.isArray(sq.items)) { src.platform = 'squarespace'; src.path = p; return ADAPTERS.squarespace(src); }
    }
    src.platform = 'sitemap';
    return ADAPTERS.sitemap(src);
  },
  // one product page typed in by the owner: its title decides which yoyo it belongs to
  async page(src) {
    const html = await fetchText(src.url);
    let title = '';
    for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
      try {
        const j = JSON.parse(m[1]);
        const list = Array.isArray(j) ? j : j['@graph'] || [j];
        for (const o of list) if (o && /Product/i.test(o['@type'] || '') && o.name) title ||= String(o.name);
      } catch {}
    }
    title ||= decodeEntities(html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').split(/\s[|–-]\s/)[0].trim();
    const p = /amazon\./.test(src.host) ? await amazonPage(src.url) : await pageText(src.url);
    return [{ title, vendor: '', handle: '', url: src.url, price: p.price, compareAt: null, text: p.text, published: '' }];
  },
  // yoyoarchive.org public API: structured specs per product, no key (CC BY-SA 4.0)
  async archive(src) {
    const base = `https://${src.host}/wp-json/yoyo-archive/v1/public/items`;
    const out = [];
    const num = (s, min, max) => {
      const m = String(s ?? '').match(/\d{1,3}(?:[.,]\d+)?/);
      if (!m) return null;
      const v = parseFloat(m[0].replace(',', '.'));
      return v >= min && v <= max ? v : null;
    };
    for (let page = 1; page <= 200; page++) {
      const d = await fetchJson(`${base}?type=product&per_page=100&page=${page}`);
      const items = d.items || [];
      for (const i of items) {
        const m = i.meta || {};
        const specs = {};
        const put = (k, v, snippet) => v != null && v !== '' && (specs[k] = { value: v, snippet });
        put('weight', num(m.yya_weight, 30, 120), `weight ${m.yya_weight}`);
        put('diameter', num(m.yya_diameter, 35, 80), `diameter ${m.yya_diameter}`);
        put('width', num(m.yya_width, 15, 75), `width ${m.yya_width}`);
        put('gap', num(m.yya_gap_width, 1, 8), `gap ${m.yya_gap_width}`);
        put('bearing', sizeName((m.yya_bearing_size || '').trim()) || null, `bearing ${m.yya_bearing_size}`);
        put('response', (m.yya_response || '').trim() || null, `response ${m.yya_response}`);
        const rel = String(m.yya_release || '').match(/\d{4}(?:-\d\d(?:-\d\d)?)?/);
        put('release', rel ? rel[0] : null, `release ${m.yya_release}`);
        out.push({
          title: decodeEntities(i.title || ''),
          vendor: (i.relations?.yya_company || []).map((c) => c.title).join(' / '),
          handle: i.slug,
          url: i.url,
          price: null,
          compareAt: null,
          text: htmlToText(i.content || ''),
          published: '',
          specs,
        });
      }
      if (items.length < 100 || page >= (d.total_pages || 1)) break;
    }
    return out;
  },
};

// product page -> text (JSON-LD product first, then the page body)
async function pageText(url) {
  let html;
  try {
    html = await fetchText(url);
  } catch (e) {
    if (VERBOSE) console.error(`      ! ${url}: ${e.message}`);
    return { text: '', price: null };
  }
  let ld = '';
  let price = null;
  for (const m of html.matchAll(/<script[^>]+application\/ld\+json[^>]*>([\s\S]*?)<\/script>/gi)) {
    try {
      const j = JSON.parse(m[1]);
      const list = Array.isArray(j) ? j : j['@graph'] || [j];
      for (const o of list) {
        if (o && /Product/i.test(o['@type'] || '')) {
          ld += ' | ' + (o.name || '') + ' | ' + (o.description || '');
          const offers = Array.isArray(o.offers) ? o.offers : o.offers ? [o.offers] : [];
          for (const of of offers) if (of.price && !price) price = money(of.price);
        }
      }
    } catch {}
  }
  // drop nav/footer: keep from <main> or the first product block when we can find one
  const main = html.match(/<main[\s\S]*?<\/main>/i)?.[0] || html.match(/<body[\s\S]*<\/body>/i)?.[0] || html;
  let text = htmlToText(main);
  const at = text.search(/\b(?:specifications?|specs|tech specs|product details|diameter\s*[:(|])/i);
  if (at > 300 && !/yoyomuseum\.com/.test(url)) text = text.slice(at - 300);
  return { text: htmlToText(ld) + ' | ' + text, price };
}

// ---------- spec extraction ----------
// label/value separator: ":", "=", "-", a table-cell pipe, or plain whitespace
const SEP = '(?:\\s*[:=|-]\\s*|\\s+)+';
const STOPLABEL = '(?=\\s*(?:\\||$)|\\s+(?:response|return|pads?|axle|material|weight|diameter|width|gap|finish|colou?r|level|string|body|shape|price|bearing|rim|hub|size)\\b)';
function numField(text, label, unit, min, max) {
  const re = new RegExp(`\\b(?:${label})\\s*(\\(\\s*(?:g|grams?|mm)\\s*\\))?${SEP}(\\d{1,3}(?:[.,]\\d+)?)\\s*(${unit})?`, 'gi');
  let fallback = null;
  for (const m of text.matchAll(re)) {
    if (!m[1] && !m[3]) continue; // need a unit somewhere
    const v = parseFloat(m[2].replace(',', '.'));
    if (v < min || v > max) continue;
    if (m[3]) return { value: v, snippet: m[0] }; // unit right after the number: strongest signal
    fallback ||= { value: v, snippet: m[0] }; // unit only in the label, e.g. "Diameter (mm) | 56"
  }
  return fallback;
}
const BADTEXT = /^(?:and|for|that|with|the|a|an|to|is|of|or|in|on|removal|kit|tool|system|distribution|included|replacement|upgrade|your|this|it|essentials|parts|all|shop|accessories|lube|type|n\/a|none|tbd)\b/i;
function textField(text, labels) {
  for (const label of labels) {
    const re = new RegExp(`\\b(?:${label})\\s*[:=|-]+\\s*([A-Za-z0-9][^|]{1,60}?)${STOPLABEL}`, 'gi');
    for (const m of text.matchAll(re)) {
      const v = m[1].replace(/[.,;:\s-]+$/, '').replace(/\s+/g, ' ').trim();
      if (v.length < 2 || v.length > 48 || BADTEXT.test(v)) continue;
      if (/removal|tool|kit|included|distribution|out of|sold|\$|:|\b(?:your|you|our|we|keeps|offers|makes|gives)\b/i.test(v)) continue;
      if (/^(?:response|release|bearing|weight|diameter|width|gap|axle|material|date|finish|shape|colou?r|body|size|type|style|system)s?\b/i.test(v)) continue;
      return { value: v, snippet: m[0] };
    }
  }
  return null;
}
const sizeName = (v) => v.replace(/^(?:size\s*)?([a-g])$/i, (_, l) => `Size ${l.toUpperCase()}`);
function extractSpecs(text) {
  // "55.2 | Diameter (mm)" (value before label, as in YoYoExpert's summary strip) -> "Diameter: 55.2 mm"
  const t = (text || '').replace(
    /(\d{1,3}(?:\.\d+)?)\s*\|\s*diameter\s*\(mm\)\s*\|\s*(\d{1,3}(?:\.\d+)?)\s*\|\s*width\s*\(mm\)\s*\|\s*(\d{1,3}(?:\.\d+)?)\s*\|\s*weight\s*\((?:grams?|g)\)/gi,
    'Diameter: $1 mm | Width: $2 mm | Weight: $3 g',
  );
  const out = {};
  const w = numField(t, '(?:total\\s+)?weight', 'g\\b|grams?', 30, 120);
  const d = numField(t, 'diameter|dia\\.?', 'mm|millimet\\w*', 35, 80);
  const wd = numField(t, '(?<!gap\\s)(?<!gap)width', 'mm|millimet\\w*', 15, 75);
  const g = numField(t, 'gap(?:\\s*width)?', 'mm|millimet\\w*', 1, 8);
  if (w) out.weight = w;
  if (d) out.diameter = d;
  if (wd) out.width = wd;
  if (g) out.gap = g;
  const b = textField(t, ['bearing\\s*(?:size|type)', 'bearing']);
  if (b) out.bearing = b;
  if (out.bearing) out.bearing.value = sizeName(out.bearing.value);
  const r = textField(t, ['response\\s*(?:system|pads?|type|style)', 'response', 'return\\s*style']);
  if (r) out.response = r;
  const rel = t.match(/\brelease\s*(?:year|date)d?\b\s*[:=|-]?\s*(\d{4}(?:[-/]\d{1,2}(?:[-/]\d{1,2})?)?)/i);
  if (rel) out.release = { value: rel[1], snippet: rel[0] };
  return out;
}

// ---------- matching ----------
function scoreCandidate(item, brand, modelToks, isRetailer) {
  if (!modelToks.length) return 0;
  if (isRetailer) {
    const hay = (item.vendor + ' ' + item.title).toLowerCase();
    if (!aliasesFor(brand).some((a) => hay.includes(a.toLowerCase()))) return 0;
  }
  const titleToks = tokens(stripBrand(item.title, brand));
  if (!titleToks.length) return 0;
  // words (not codes) carry the match; codes such as CK-01 only help when the title has them too
  const words = modelToks.filter((m) => !CODE.test(m));
  const need = words.length ? words : modelToks;
  const same = (m, t) => t === m || t === m + 's' || m === t + 's' || (m.length >= 5 && t.length >= 5 && lev1(m, t));
  const hit = need.filter((m) => titleToks.some((t) => same(m, t)));
  // "ONE Star" vs "OneStar", "Speedy Sailfish" vs "SpeedySailfish": the whole model run together inside the title
  const joinedM = need.join(''), joinedT = titleToks.join('');
  const joined = joinedM.length >= 5 && joinedT.includes(joinedM);
  if (!hit.length && !joined) return 0;
  const cov = joined ? 1 : hit.length / need.length;
  if (cov < 0.5) return 0;
  let s = cov * 100;
  const extras = titleToks.filter((t) => !need.some((m) => same(m, t)) && !modelToks.includes(t));
  // model codes (XX, MK2, S02): reward a title that carries them, nudge down one that lacks them
  const codes = modelToks.filter((m) => CODE.test(m));
  // a lone letter (Miracle Z, Barracuda X) is a variant marker: its absence means a different model
  for (const c of codes) s += titleToks.includes(c) ? 10 : c.length === 1 ? -70 : -5;
  s -= Math.min(extras.length, 10) * 2;
  // a short or variant-ish extra token usually means a different model (Barracuda X, Axolotl PC, X-Brain, Shutter v2)
  s -= extras.filter((w) => w.length <= 3 || QUALIFIER.has(w)).length * 40;
  // a model code in the title that the model lacks (Destroyer MK2 vs Destroyer Lite) also means a different model
  s -= extras.filter((w) => CODE.test(w)).length * 20;
  if (!extras.length && cov === 1) s += 30;
  if (ACCESSORY.test(item.title) && !modelToks.some((m) => ACCESSORY.test(m))) s -= 60;
  if (GRADE.test(item.title)) s -= 15;
  if (/\bmini\b/i.test(item.title) && !modelToks.includes('mini')) s -= 25;
  return s;
}

// ---------- per-yoyo lookups (no full catalog to download) ----------
// Museum of Yo-Yo History manufacturer names, where they differ from the Brand column
const MUSEUM_MAKER = {
  Magicyoyo: 'MagicYoYo',
  Playmaxx: 'Playmaxx/ProYo',
  'BC Yoyos': "BC/What's Next",
  'Custom Products': 'Custom Yo-Yo',
  'Bandai Namco': 'Bandai',
  YoyoJam: 'YoYoJam',
  Duncan: 'Duncan',
  Yomega: 'Yomega',
  YoYoFactory: 'YoYoFactory',
  'Team Losi': 'Team Losi',
  Henrys: 'Henrys',
  Aerobie: 'Aerobie',
  Vosun: 'Vosun',
  'Ace Yo': 'Ace Yo',
};
const LOOKUPS = {
  async museum(brand, model) {
    const q = stripBrand(model, brand).replace(/\(.*?\)/g, ' ').replace(/[^a-z0-9 ]+/gi, ' ').trim();
    if (!q) return [];
    const form = {
      action: 'view', subaction: 'all', search: '1', search_page: '1', page_change: '0', traits_open: '0',
      exhibit_model: q, exhibit_manufacturer: MUSEUM_MAKER[brand] || '',
    };
    let html;
    try {
      html = await fetchText('https://www.yoyomuseum.com/museum_view.php', { form });
    } catch (e) {
      if (VERBOSE) console.error(`      ! museum search ${q}: ${e.message}`);
      return [];
    }
    const out = [];
    for (const m of html.matchAll(/exhibitid=(\d+)"[^>]*>\s*([^<]*?)\s*<BR>\s*([^<]*?)\s*<\/a>/gi)) {
      out.push({
        title: decodeEntities(m[3]),
        vendor: decodeEntities(m[2]),
        handle: m[1],
        url: `https://www.yoyomuseum.com/museum_view.php?action=view&subaction=exhibit&exhibitid=${m[1]}`,
        price: null, compareAt: null, text: '', published: '', lazy: true, parse: 'museum',
      });
    }
    return out;
  },
};
// Amazon search: result cards carry data-asin, an <h2> title and an a-offscreen price
const AMAZON_SKIP = /\b(strings?|bearings?|pads?|case|bag|glove|holder|replacement|kit only|book|t-shirt)\b/i;
LOOKUPS.amazon = async (brand, model, row) => {
  const desc = String(row.Description || '').trim();
  const q = desc ? desc.split(/\s+/).slice(0, 14).join(' ') : `${brand} ${model} yoyo`;
  let html;
  try {
    html = await fetchText(`https://www.amazon.com/s?k=${encodeURIComponent(q)}`);
  } catch (e) {
    if (VERBOSE) console.error(`      ! amazon search ${q}: ${e.message}`);
    return [];
  }
  if (/captcha|robot check|automated access/i.test(html)) {
    console.error('  ! amazon served a robot check; try again later');
    return [];
  }
  // words every Amazon yoyo listing uses: they say nothing about which listing this is
  const GENERIC = /^(?:yoyo|yoyos|yo|professional|pro|responsive|unresponsive|trick|tricks|kids|kid|adults|adult|beginners|beginner|metal|aluminum|alloy|dual|purpose|mode|modes|strings|string|bearing|bearings|kit|bag|case|ball|finger|spin|fingerspin|children|teens|teen|black|green|blue|red|purple|gold|silver|white|pink|orange|yellow|gift|gifts|toy|toys|boys|girls|age|ages|\d+|up|above|extra|free|with|and|for|the|a|an|of|to|in|on|or)$/;
  const distinct = (str) => new Set(tokens(str).filter((w) => !GENERIC.test(w)));
  const want = distinct(desc);
  const need = tokens(stripBrand(model, brand));
  const out = [];
  for (const block of html.split(/(?=<div[^>]*data-asin="[A-Z0-9]{10}"[^>]*data-component-type="s-search-result")/).slice(1)) {
    const asin = block.match(/data-asin="([A-Z0-9]{10})"/)[1];
    const title = decodeEntities(block.match(/<h2[^>]*>[\s\S]*?<span[^>]*>([^<]{5,300})<\/span>/)?.[1] || block.match(/alt="([^"]{5,300})"/)?.[1] || '');
    if (!title) continue;
    const price = money(block.match(/class="a-offscreen">([^<]*)</)?.[1]);
    const have = new Set(tokens(title));
    const haveD = distinct(title);
    // the pasted listing title vs this result's title: share of distinctive words in common
    const hits = [...want].filter((w) => haveD.has(w)).length;
    const overlap = want.size && (hits >= 2 || want.size === 1) ? hits / Math.max(want.size, haveD.size) : 0;
    if (VERBOSE && want.size) console.error(`      amazon ${asin} overlap=${overlap.toFixed(2)} ${title.slice(0, 70)}`);
    let score;
    if (need.length) {
      // "S03", "D0301A", "Ghost": the model itself has to be in the listing title
      // ...or the title is all but identical to the pasted listing title (the model code is often only on the box)
      score = need.every((m) => have.has(m)) ? 100 + (overlap >= 0.8 ? 30 : overlap >= 0.6 ? 10 : 0) : overlap >= 0.85 ? 100 : 0;
    } else {
      score = overlap >= 0.8 ? 100 : 0; // no model (blank cell): only an unmistakable title match
    }
    if (!aliasesFor(brand).some((a) => title.toLowerCase().includes(a)) && overlap < 0.8) score = 0;
    if (AMAZON_SKIP.test(title) && !/yo-?yo/i.test(title.split(/,|-|\|/)[0])) score = 0;
    out.push({ title, vendor: '', handle: asin, url: `https://www.amazon.com/dp/${asin}`, price, compareAt: null, text: '', published: '', lazy: true, parse: 'amazon', ...(score != null ? { score } : {}) });
  }
  return out;
};
// Amazon product page: only the listing's own sections (title, bullets, A+ content, detail table),
// never the comparison widgets that list other products' weights
async function amazonPage(url) {
  let html;
  try {
    html = await fetchText(url);
  } catch (e) {
    if (VERBOSE) console.error(`      ! ${url}: ${e.message}`);
    return { text: '', price: null };
  }
  const part = (re) => html.match(re)?.[0] || '';
  const sections = [
    part(/<span[^>]*id="productTitle"[^>]*>[\s\S]*?<\/span>/),
    part(/<div[^>]*id="feature-bullets"[\s\S]*?<\/ul>/),
    part(/<div[^>]*id="productDescription"[\s\S]*?<\/div>\s*<\/div>/),
    part(/<div[^>]*id="aplus"[\s\S]*?<div[^>]*id="[a-zA-Z_]+_feature_div"/),
    part(/<div[^>]*id="prodDetails"[\s\S]*?<\/table>/),
    part(/<div[^>]*id="detailBullets_feature_div"[\s\S]*?<\/ul>/),
  ];
  const text = htmlToText(sections.join(' | '));
  const price = money(html.match(/id="corePrice[^"]*"[\s\S]{0,2000}?class="a-offscreen">([^<]*)</)?.[1]);
  return { text, price };
}
// exhibit page: "Shape | Concave )-( | ... | Response | Silicon Ring | Diameter | 54mm | Width | 40.4mm | Gap Width | 4.72mm | Weight | 68g | ... | Date | 2012"
function museumSpecs(text) {
  const specs = extractSpecs(text);
  const cell = (label) => text.match(new RegExp(`\\|\\s*${label}\\s*\\|\\s*([^|]{1,60}?)\\s*\\|`, 'i'))?.[1]?.trim();
  const date = cell('Date');
  if (date && /\d{4}/.test(date)) specs.release = { value: date.match(/\d{4}/)[0], snippet: `Date | ${date}` };
  const shape = cell('Shape');
  if (shape && !/^n\/?a$/i.test(shape)) specs.shape = { value: shape.replace(/\s*[)(|\\\/-]+\s*$/, '').trim(), snippet: `Shape | ${shape}` };
  const finish = cell('Finish');
  if (finish && !/^n\/?a$/i.test(finish)) specs.finish = { value: finish, snippet: `Finish | ${finish}` };
  // the museum has no bearing-size field ("Axle | Bearing" is the axle type) and Response is a table cell
  delete specs.bearing;
  delete specs.response;
  const resp = cell('Response');
  if (resp && !/^(?:n\/?a|none|view)$/i.test(resp)) specs.response = { value: resp, snippet: `Response | ${resp}` };
  delete specs.retail; // "Estimated Value" is not a retail price
  return specs;
}

// ---------- wiki ----------
async function wikiLookup(brand, model) {
  const q = `${brand} ${model}`.replace(/[^\w\s.'-]/g, ' ');
  const base = 'https://yoyo.fandom.com/api.php';
  const s = await fetchJson(`${base}?action=query&list=search&format=json&srlimit=5&srsearch=${encodeURIComponent(q)}`);
  const modelToks = tokens(stripBrand(model, brand));
  const pages = (s.query?.search || []).map((p) => p.title);
  if (VERBOSE) console.error(`    wiki "${q}": ${pages.join(' / ') || 'no results'}`);
  const words = modelToks.filter((m) => !CODE.test(m) && m.length >= 3);
  const pick = pages.find((t) => {
    const tl = t.toLowerCase();
    if (!aliasesFor(brand).some((a) => tl.includes(a.toLowerCase()))) return false;
    const tt = tokens(stripBrand(t, brand));
    const need = words.length ? words : modelToks;
    return need.every((m) => tt.some((x) => x === m || lev1(m, x)));
  });
  if (!pick) return null;
  const r = await fetchJson(`${base}?action=query&prop=revisions&rvprop=content&rvslots=main&format=json&titles=${encodeURIComponent(pick)}`);
  const page = Object.values(r.query?.pages || {})[0];
  const wt = page?.revisions?.[0]?.slots?.main?.['*'] || '';
  const box = wt.match(/\{\{Infobox[\s\S]*?\n\}\}/i)?.[0] || '';
  const field = (k) => {
    const m = box.match(new RegExp(`\\|\\s*${k}\\s*=\\s*([^\\n|]*)`, 'i'));
    return m ? m[1].replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2').replace(/<br\s*\/?>/gi, ' | ').trim() : '';
  };
  const parts = [];
  if (field('weight')) parts.push(`weight: ${field('weight')}`);
  if (field('dimensions')) parts.push(field('dimensions'));
  if (field('bearing')) parts.push(`bearing: ${field('bearing')}`);
  if (field('response_system')) parts.push(`response: ${field('response_system')}`);
  const text = htmlToText(parts.join(' | '));
  const specs = extractSpecs(text);
  const rel = field('release_date');
  if (rel && /\d{4}/.test(rel)) specs.release = { value: rel.match(/\d{4}(?:-\d\d(?:-\d\d)?)?/)[0], snippet: rel };
  return { url: `https://yoyo.fandom.com/wiki/${encodeURIComponent(pick.replace(/ /g, '_'))}`, title: pick, specs };
}

// ---------- main ----------
const rows = parse(fs.readFileSync(path.resolve(args.csv), 'utf8'), { columns: true, bom: true });
const blank = (v) => v == null || String(v).trim() === '';
const targets = rows.filter((r) => (!ONLY || ONLY.has(String(r.id))) && CORE.some((f) => blank(r[f.col])));
console.error(`${rows.length} rows, ${targets.length} with gaps`);

const catalogs = new Map();
const neededBrands = new Set(targets.map((r) => r.Brand));
let srcs = SOURCES.filter((s) => s.retailer || s.brands.some((b) => neededBrands.has(b)))
  .filter((s) => (s.platform === 'amazon' ? USE_AMAZON : s.archive ? USE_ARCHIVES : s.retailer ? USE_RETAIL : true));
for (const u of EXTRA) {
  // a shop's home page is crawled as a catalog (platform detected); any deeper URL is one product page
  try {
    const url = new URL(u);
    const single = url.pathname.replace(/\/+$/, '').length > 0 && !/^\/(?:shop|store|collections\/all|products)?$/.test(url.pathname.replace(/\/+$/, ''));
    srcs.push(single
      ? { host: url.host, platform: 'page', url: u, retailer: false, brands: [...neededBrands], extra: true, page: false }
      : { host: url.host, platform: 'detect', retailer: true, extra: true, page: true });
  } catch {
    console.error(`  ! not a URL, skipped: ${u}`);
  }
}
console.error(`loading ${srcs.filter((s) => !s.lookup).length} catalogs...`);
await Promise.all(
  srcs.filter((s) => !s.lookup).map(async (s) => {
    const items = await loadCatalog(s);
    catalogs.set(s.host, items);
    console.error(`  ${s.host}: ${items.length} products`);
  }),
);

const review = [];
const reviewJson = [];
const imports = [];
let n = 0;
for (const row of targets) {
  n++;
  const brand = row.Brand;
  const model = row.Model;
  const missing = FIELDS.filter((f) => blank(row[f.col]));
  const modelToks = tokens(stripBrand(model, brand));
  const found = {}; // key -> {value, url, snippet}
  const status = { match: 'none', source: '', title: '', url: '', alternatives: [], archive: '' };
  // Seller column: a full product URL is checked first, on its own; a bare host (yoyosam.com) moves
  // that store up to right after the maker's own shop.
  const seller = String(row.Seller || '').trim();
  const sellerUrl = /^https?:\/\/\S+\/\S+/.test(seller) ? seller : '';
  const sellerHost = seller.replace(/^https?:\/\//, '').split('/')[0].toLowerCase();
  const fromSeller = (s) => sellerHost && (s.host === sellerHost || s.host === 'www.' + sellerHost);
  const ordered = [
    ...(sellerUrl ? [{ host: new URL(sellerUrl).host, platform: 'link', retailer: false, brands: [brand], link: sellerUrl }] : []),
    ...srcs.filter((s) => !s.retailer && !s.extra && s.brands.includes(brand)),
    ...srcs.filter((s) => s.extra),
    ...srcs.filter((s) => s.retailer && !s.extra && fromSeller(s)),
    ...srcs.filter((s) => s.archive),
    ...srcs.filter((s) => s.retailer && !s.archive && !s.extra && !fromSeller(s)),
  ];

  if (modelToks.length) {
    for (const src of ordered) {
      if (missing.filter((f) => !f.extra).every((f) => found[f.key])) break;
      if (src.gate && !src.gate(row)) continue;
      const items = src.link
        ? [{ title: model, vendor: brand, handle: '', url: src.link, price: null, compareAt: null, text: '', published: '', lazy: true, parse: /amazon\./.test(src.host) ? 'amazon' : '', score: 130 }]
        : src.lookup ? await LOOKUPS[src.platform](brand, model, row) : catalogs.get(src.host) || [];
      const scored = items
        .map((it) => ({ it, s: it.score ?? scoreCandidate(it, brand, modelToks, !!src.retailer) }))
        .filter((x) => x.s >= MIN_SCORE)
        .sort((a, b) => b.s - a.s || a.it.title.length - b.it.title.length); // same score: plainest title first
      if (!scored.length) continue;
      const top = scored.filter((x) => x.s >= scored[0].s - 5).slice(0, src.lookup ? 2 : 3);
      const bestScore = scored[0].s;
      if (VERBOSE) console.error(`    ${src.host}: ` + scored.slice(0, 5).map((x) => `${x.it.title} [${x.s.toFixed(0)}]`).join(' / '));
      const results = [];
      for (const { it } of top) {
        let text = it.text;
        let price = it.compareAt || it.price;
        if (src.page || it.lazy) {
          const p = it.parse === 'amazon' ? await amazonPage(it.url) : await pageText(it.url);
          text = text + ' | ' + p.text;
          if (!price) price = p.price;
        }
        const specs = it.specs ? { ...extractSpecs(text), ...it.specs } : it.parse === 'museum' ? museumSpecs(text) : extractSpecs(text);
        if (it.parse === 'amazon' && !specs.weight) {
          const oz = text.match(/item weight\s*\|?\s*(\d+(?:\.\d+)?)\s*ounces?/i);
          if (oz) specs.weight = { value: Math.round(parseFloat(oz[1]) * 28.3495 * 10) / 10, snippet: oz[0] + ' (converted, may be package weight)', weak: true };
        }
        if (price) specs.retail = { value: price, snippet: `price ${price}` };
        if (specs.bearing) specs.bearing = { ...specs.bearing, value: sizeName(specs.bearing.value) };
        for (const k of Object.keys(specs)) if (specs[k].weak) specs[k].sure = false;
        if (VERBOSE) console.error(`      ${it.url} text=${text.length} specs=` + JSON.stringify(Object.fromEntries(Object.entries(specs).map(([k, v]) => [k, v.value]))));
        results.push({ it, specs });
      }
      const best = results[0];
      if (src.archive) status.archive = best.it.url;
      if (status.match === 'none') Object.assign(status, { match: 'matched', source: src.host, title: best.it.title, url: best.it.url });
      let gained = false;
      for (const f of missing) {
        if (found[f.key] || !best.specs[f.key]) continue;
        const others = results.slice(1).map((r) => r.specs[f.key]?.value).filter((v) => v != null && String(v) !== String(best.specs[f.key].value));
        found[f.key] = { value: best.specs[f.key].value, url: best.it.url, snippet: best.specs[f.key].snippet, sure: bestScore >= SURE_SCORE && !others.length && best.specs[f.key].sure !== false };
        gained = true;
        if (others.length) status.alternatives.push(`${f.key}: ${results.slice(1).map((r) => `${r.it.title} -> ${r.specs[f.key]?.value ?? '-'}`).join('; ')}`);
      }
      if (gained && status.match === 'matched') {
        status.match = top.length > 1 && status.alternatives.length ? 'ambiguous' : 'ok';
        status.source = src.host;
        status.title = best.it.title;
        status.url = best.it.url;
      } else if (gained) {
        status.alternatives.push(`also ${src.host}: ${best.it.title}`);
      }
    }
  }

  if (USE_WIKI && missing.some((f) => !found[f.key])) {
    try {
      const w = await wikiLookup(brand, model);
      if (w) {
        let gained = false;
        for (const f of missing) {
          if (found[f.key] || !w.specs[f.key]) continue;
          found[f.key] = { value: w.specs[f.key].value, url: w.url, snippet: w.specs[f.key].snippet, sure: false };
          gained = true;
        }
        if (gained && (status.match === 'none' || status.match === 'matched')) Object.assign(status, { match: 'ok', source: 'yoyo.fandom.com', title: w.title, url: w.url });
        else if (gained) status.alternatives.push(`wiki: ${w.title}`);
      }
    } catch (e) {
      console.error(`  ! wiki ${brand} ${model}: ${e.message}`);
    }
  }

  const filled = missing.filter((f) => found[f.key]);
  console.error(`[${n}/${targets.length}] #${row.id} ${brand} ${model}: ${status.match} ${status.source} ${filled.length ? '+' + filled.map((f) => f.key).join(',') : ''}`);

  const rv = { id: row.id, brand, model, color: row.Color, status: status.match, source: status.source, match_title: status.title, match_url: status.url, archive_url: status.archive, alternatives: status.alternatives.join(' || ') };
  for (const f of FIELDS) {
    rv[`${f.key}_current`] = row[f.col];
    rv[`${f.key}_found`] = found[f.key] ? f.fmt(found[f.key].value) : '';
    rv[`${f.key}_source`] = found[f.key]?.url || '';
    rv[`${f.key}_confidence`] = found[f.key] ? (found[f.key].sure ? 'sure' : 'check') : '';
    rv[`${f.key}_snippet`] = found[f.key]?.snippet || '';
  }
  review.push(rv);
  reviewJson.push({
    id: Number(row.id) || row.id, brand, model, color: row.Color, status: status.match, source: status.source, match_title: status.title, match_url: status.url, archive_url: status.archive,
    alternatives: status.alternatives,
    fields: filled.map((f) => ({
      key: APP_KEY[f.key], label: f.col === 'Reponse Type' ? 'Response Type' : f.col,
      current: row[f.col] || '', value: found[f.key].value, display: f.fmt(found[f.key].value),
      source: found[f.key].url, snippet: found[f.key].snippet, confidence: found[f.key].sure ? 'sure' : 'check', review_only: !!f.extra,
    })),
  });
  if (filled.some((f) => !f.extra && found[f.key].sure)) {
    const ir = { id: row.id, Brand: brand, Model: model, Color: row.Color };
    for (const f of CORE) ir[f.col] = found[f.key]?.sure && blank(row[f.col]) ? f.fmt(found[f.key].value) : row[f.col];
    imports.push(ir);
  }
}

fs.writeFileSync(path.join(OUT, 'review.csv'), stringify(review, { header: true }));
fs.writeFileSync(path.join(OUT, 'import.csv'), stringify(imports, { header: true }));
fs.writeFileSync(path.join(OUT, 'review.json'), JSON.stringify({ generated: new Date().toISOString(), rows: rows.length, targets: targets.length, results: reviewJson }));
const perField = FIELDS.map((f) => {
  const miss = targets.filter((r) => blank(r[f.col])).length;
  const got = review.filter((r) => r[`${f.key}_found`]).length;
  const sure = review.filter((r) => r[`${f.key}_confidence`] === 'sure').length;
  return `| ${f.col} | ${miss} | ${got} | ${sure} |`;
});
const report = [
  `# fill-specs report`,
  ``,
  `Rows: ${rows.length}. Rows with gaps: ${targets.length}. Rows in import.csv: ${imports.length}. Values marked "check" in review.csv are not in import.csv.`,
  ``,
  `| Field | missing | found | sure (in import.csv) |`,
  `|---|---|---|---|`,
  ...perField,
  ``,
  `Match status: ok ${review.filter((r) => r.status === 'ok').length}, ambiguous ${review.filter((r) => r.status === 'ambiguous').length}, matched but nothing new ${review.filter((r) => r.status === 'matched').length}, none ${review.filter((r) => r.status === 'none').length}.`,
  ``,
  `Unmatched:`,
  ...review.filter((r) => r.status === 'none').map((r) => `- #${r.id} ${r.brand} ${r.model}`),
].join('\n');
fs.writeFileSync(path.join(OUT, 'report.md'), report + '\n');
console.error(`\nwrote ${OUT}/review.csv, import.csv, review.json, report.md`);
console.log(report);
