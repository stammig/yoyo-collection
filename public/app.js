// Yoyo Collection — front end. Plain vanilla JS, no framework, no build step;
// loaded directly by index.html as a single <script>. Architecture:
//   - `yoyos` (below) is the one in-memory copy of the collection, loaded via
//     loadAll() and re-rendered on every change — there's no client-side cache
//     invalidation beyond "re-fetch and re-render".
//   - `render()` is the single entry point for the Collection view: it re-runs
//     filteredYoyos() and delegates to renderTiles()/renderRows(). The other
//     top-level views (renderArrivals/renderSale/renderInsights) are peers,
//     switched between by setView().
//   - Every server write goes through api(), a fetch() wrapper that adds the
//     bearer-token auth header and throws on non-2xx.
//   - The file is organized into "---- section ----" comment banners in
//     dependency order (state → helpers → each view → shared dialogs/settings);
//     search for a banner name to jump to that feature.
// ---- State ----
let yoyos = [];
let filters = {
  q: '', sort: 'brand', sortDir: 'asc',
  brands: [], compositions: [], conditions: [],
  material: '', status: '', retiredOnly: false, listed: false, favOnly: false, lentOut: false,
  paidMin: null, paidMax: null, retailMin: null, retailMax: null, weightMin: null, weightMax: null,
};
let editingId = null;
let formGen = 0;             // bumped whenever the add/edit form's target changes (open/close/switch);
                             // an in-flight submit checks this to avoid clobbering UI state the user has since moved on from
let detailId = null;        // id currently shown in the read-only detail modal
let shareMode = false;      // arrived via a /y/:id share link (focused single-yoyo view)
let cameFromDetail = false; // whether the edit form was opened from the detail view
let editList = [];          // ordered ids the edit form's Save & prev/next steps through (snapshot of the view it opened from)
let canEditState = true;    // whether the current viewer can edit (false = public view)
// Ownership is a different question from edit permission, and read-only mode is
// where they part: the owner still sees prices, Arrivals and Sold with every
// edit control gone. Anything owner-ONLY hangs off this, not off canEditState.
let isOwnerState = true;
let readOnlyState = false;
let trackingEnabledState = false; // whether any carrier tracking API is configured
let demoModeState = false;  // public demo: login works but writes are blocked server-side
let publicInsights = false;  // the owner shares the playful Insights sections with visitors
let publicWishlist = false;  // the owner shows the wishlist on the public For Sale page
let saleNotes = '';         // owner-editable shipping/sale notes shown on the For Sale page
let currentView = 'collection'; // 'collection' | 'arrivals' | 'insights'

// Lightweight toast notifications (replaces jarring alert() popups).
// `action` ({ label, run }) adds a button, such as Undo.
function toast(message, kind = '', ttl = kind === 'error' ? 5200 : 3200, action = null) {
  const wrap = document.getElementById('toastWrap');
  if (!wrap) { console.warn(message); return; }
  // Announce toasts to screen readers — they're the app's only feedback for
  // most actions (saves, copies, bulk edits), so they can't be sight-only.
  if (!wrap.hasAttribute('aria-live')) { wrap.setAttribute('aria-live', 'polite'); wrap.setAttribute('role', 'status'); }
  const el = document.createElement('div');
  el.className = `toast ${kind}`;
  el.innerHTML = `<span class="toast-dot"></span><span></span>`;
  el.lastChild.textContent = message;
  const leave = () => { el.classList.add('leaving'); setTimeout(() => el.remove(), 220); };
  if (action) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action';
    btn.textContent = action.label;
    btn.addEventListener('click', () => { btn.disabled = true; leave(); action.run(); });
    el.appendChild(btn);
  }
  wrap.appendChild(el);
  // Don't take a button away from someone who is about to press it.
  const expire = () => { if (action && el.matches(':hover, :focus-within')) setTimeout(expire, 1000); else leave(); };
  setTimeout(expire, ttl);
}

// A toast that stays up until done() — for long operations that report progress.
function progressToast(message) {
  const wrap = document.getElementById('toastWrap');
  if (!wrap) return { update() {}, done() {} };
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span class="toast-dot"></span><span></span>`;
  el.lastChild.textContent = message;
  wrap.appendChild(el);
  return {
    update(m) { el.lastChild.textContent = m; },
    done() { el.classList.add('leaving'); setTimeout(() => el.remove(), 220); },
  };
}

// Promise-based styled confirm dialog (replaces native confirm()).
// `focusCancel` starts on Cancel, for questions where a stray Enter would lose work.
function confirmDialog({ title = 'Are you sure?', message = '', confirmText = 'Confirm', cancelText = 'Cancel', danger = false, focusCancel = false } = {}) {
  return new Promise((resolve) => {
    const opener = document.activeElement;
    const overlay = document.createElement('div');
    overlay.className = 'modal confirm-modal';
    const card = document.createElement('div');
    card.className = 'modal-card modal-confirm';
    card.setAttribute('role', 'dialog');
    card.setAttribute('aria-modal', 'true');
    card.innerHTML =
      `<div class="confirm-body"><h2></h2>${message ? '<p></p>' : ''}</div>` +
      `<div class="modal-foot"><span class="spacer"></span>` +
      `<button class="btn btn-ghost" data-act="cancel"></button>` +
      `<button class="btn ${danger ? 'btn-danger-solid' : 'btn-primary'}" data-act="ok"></button></div>`;
    card.querySelector('h2').textContent = title;
    if (message) card.querySelector('p').textContent = message;
    card.querySelector('[data-act="cancel"]').textContent = cancelText;
    card.querySelector('[data-act="ok"]').textContent = confirmText;
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    overlay.appendChild(backdrop);
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    const close = (val) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); focusIfVisible(opener); resolve(val); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(false); }
      // Enter does what the focused button says: on Cancel it cancels.
      else if (e.key === 'Enter') { e.preventDefault(); close(document.activeElement !== card.querySelector('[data-act="cancel"]')); }
    };
    document.addEventListener('keydown', onKey, true);
    backdrop.addEventListener('click', () => close(false));
    card.querySelector('[data-act="cancel"]').addEventListener('click', () => close(false));
    card.querySelector('[data-act="ok"]').addEventListener('click', () => close(true));
    card.querySelector(focusCancel ? '[data-act="cancel"]' : '[data-act="ok"]').focus();
  });
}

// A dialog built on the fly: a title, a body element and a Close button. Escape
// closes it unless another dialog (a confirm, say) is on top. Returns its card.
function openDialog({ title, body, className = '', onClose = () => {} }) {
  const opener = document.activeElement;
  const overlay = document.createElement('div');
  overlay.className = 'modal';
  overlay.innerHTML = `<div class="modal-backdrop"></div><div class="modal-card ${className}" role="dialog" aria-modal="true" tabindex="-1">` +
    '<div class="modal-head"><h2></h2><button type="button" class="icon-btn" aria-label="Close">✕</button></div></div>';
  const card = overlay.querySelector('.modal-card');
  card.setAttribute('aria-label', title);
  card.querySelector('h2').textContent = title;
  card.appendChild(body);
  const onKey = (e) => {
    if (e.key !== 'Escape' || lightboxOpen() || [...document.querySelectorAll('body > .modal')].pop() !== overlay) return;
    e.stopPropagation();
    close();
  };
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); focusIfVisible(opener); onClose(); };
  document.addEventListener('keydown', onKey, true);
  overlay.querySelector('.modal-backdrop').addEventListener('click', close);
  card.querySelector('.icon-btn').addEventListener('click', close);
  document.body.appendChild(overlay);
  card.focus({ preventScroll: true });
  return card;
}

// ---- Keyboard focus around sheets ----
// Opening a sheet (detail, add/edit, settings, login) moves focus into it, and
// closing the last one puts focus back on whatever opened the first. The chain
// detail → edit → detail counts as one: `sheetOpener` is set by the first and
// cleared when none is left.
const SHEETS = ['#modal', '#detailModal', '#settingsModal', '#loginModal', '#catalogModal'];
let sheetOpener = null; // { el, id }: the element, and the yoyo it stood for
function focusIfVisible(el) {
  if (!el || el === document.body || !el.isConnected || !el.getClientRects().length) return false;
  el.focus({ preventScroll: true });
  return true;
}
function noteOpener(id = null) {
  if (sheetOpener) return;
  const el = document.activeElement === document.body ? null : document.activeElement;
  sheetOpener = { el, id };
}
function focusSheet(sel) {
  const card = $(`${sel} .modal-card`);
  card.tabIndex = -1;
  if (!card.contains(document.activeElement)) card.focus({ preventScroll: true });
}
function restoreOpener() {
  if (!sheetOpener || SHEETS.some((sel) => !$(sel).classList.contains('hidden'))) return;
  const { el, id } = sheetOpener;
  sheetOpener = null;
  // Saving re-renders the list, so the card that was clicked may be a new element.
  if (!focusIfVisible(el) && id != null) {
    // The same yoyo can be on the page twice (e.g. the featured panel): prefer its own kind.
    const all = [...document.querySelectorAll(`[data-open="${id}"], [data-id="${id}"][tabindex]`)];
    if (!all.some((c) => c.className === el?.className && focusIfVisible(c))) all.some(focusIfVisible);
  }
}

// Page-wide handlers that replace inline on*="" attributes, which the
// Content-Security-Policy doesn't allow:
//   · <img data-fallback="url">: if the thumbnail fails, load the full image
//   · <img data-fallback-remove>: if it fails, remove it
//   · [data-stop-propagation]: a link inside a clickable row opens on its own
document.addEventListener('error', (e) => {
  const img = e.target;
  if (!(img instanceof HTMLImageElement)) return;
  if (img.dataset.fallback && !img.dataset.fellBack) { img.dataset.fellBack = '1'; img.src = img.dataset.fallback; }
  else if (img.hasAttribute('data-fallback-remove')) img.remove();
}, true);
document.addEventListener('click', (e) => {
  if (e.target instanceof Element && e.target.closest('[data-stop-propagation]')) e.stopPropagation();
}, true);

// Inline line-icon set (no emoji anywhere in the chrome).
const SVG = {
  star: '<svg viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z" /></svg>',
  starOutline: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.123 2.123 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.123 2.123 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.122 2.122 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.122 2.122 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.122 2.122 0 0 0 1.597-1.16z" /></svg>',
  copyPlus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 12v6" /><path d="M12 15h6" /><rect width="14" height="14" x="8" y="8" rx="2" ry="2" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" /></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21.174 6.812a1 1 0 0 0-3.986-3.987L3.842 16.174a2 2 0 0 0-.5.83l-1.321 4.352a.5.5 0 0 0 .623.622l4.353-1.32a2 2 0 0 0 .83-.497z" /> <path d="m15 5 4 4" /></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 11v6" /> <path d="M14 11v6" /> <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /> <path d="M3 6h18" /> <path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /></svg>',
  box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 21.73a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16V8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73z" /> <path d="M12 22V12" /> <polyline points="3.29 7 12 12 20.71 7" /> <path d="m7.5 4.27 9 5.15" /></svg>',
  lock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="18" height="11" x="3" y="11" rx="2" ry="2" /> <path d="M7 11V7a5 5 0 0 1 10 0v4" /></svg>',
  gem: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.5 3 8 9l4 13 4-13-2.5-6" /> <path d="M17 3a2 2 0 0 1 1.6.8l3 4a2 2 0 0 1 .013 2.382l-7.99 10.986a2 2 0 0 1-3.247 0l-7.99-10.986A2 2 0 0 1 2.4 7.8l2.998-3.997A2 2 0 0 1 7 3z" /> <path d="M2 9h20" /></svg>',
  tag: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z" /> <circle cx="7.5" cy="7.5" r=".5" fill="currentColor" /></svg>',
  scale: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v18" /> <path d="m19 8 3 8a5 5 0 0 1-6 0zV7" /> <path d="M3 7h1a17 17 0 0 0 8-2 17 17 0 0 0 8 2h1" /> <path d="m5 8 3 8a5 5 0 0 1-6 0zV7" /> <path d="M7 21h10" /></svg>',
  feather: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.086 18.412A2 2 0 0112.67 19H5v-7.672a2 2 0 01.586-1.414L11.75 3.75a6 6 0 118.49 8.49z" /> <path d="M16 8 2 22" /> <path d="M17.488 15H9" /></svg>',
  shuffle: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 14 4 4-4 4" /><path d="m18 2 4 4-4 4" /><path d="M2 18h1.973a4 4 0 0 0 3.3-1.7l5.454-8.6a4 4 0 0 1 3.3-1.7H22" /><path d="M2 6h1.972a4 4 0 0 1 3.6 2.2" /><path d="M22 18h-6.041a4 4 0 0 1-3.3-1.8l-.359-.45" /></svg>',
  camera: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14.5 4h-5L7 7H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2h-3l-2.5-3z" /><circle cx="12" cy="13" r="3" /></svg>',
  width: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m18 8 4 4-4 4" /><path d="M2 12h20" /><path d="m6 8-4 4 4 4" /></svg>',
  diameter: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9.5" /><path d="M7 12h10" /></svg>',
  layers: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 2 2 7l10 5 10-5-10-5z" /><path d="m2 12 10 5 10-5" /><path d="m2 17 10 5 10-5" /></svg>',
  leaf: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M11 20A7 7 0 0 1 9.8 6.1C15.5 5 17 4.48 19 2c1 2 2 4.18 2 8 0 5.5-4.78 10-10 10Z" /><path d="M2 21c0-3 1.85-5.36 5.08-6C9.5 14.52 12 13 13 12" /></svg>',
  heart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z" /></svg>',
  shrink: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h6v6" /><path d="M20 10h-6V4" /><path d="m14 10 7-7" /><path d="m3 21 7-7" /></svg>',
  award: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="8" r="6" /><path d="M15.477 12.89 17 22l-5-3-5 3 1.523-9.11" /></svg>',
  globe: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><path d="M2 12h20" /><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" /></svg>',
  dots: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="1" /> <circle cx="19" cy="12" r="1" /> <circle cx="5" cy="12" r="1" /></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5" /></svg>',
  external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6" /> <path d="M10 14 21 3" /> <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>',
};

// Guesses the carrier from a tracking number's shape (same patterns as
// detectCarrier in carriers.js) and returns a link to that carrier's public
// tracking page — no API key needed, since it's the same page anyone gets by
// typing a tracking number into the carrier's own site. Falls back to USPS
// for anything unrecognized, since that's what most sellers ship with.
function carrierTrackingURL(tracking) {
  const s = String(tracking || '').replace(/\s+/g, '').toUpperCase();
  if (!s) return null;
  if (/^1Z[0-9A-Z]{16}$/.test(s)) return `https://www.ups.com/track?tracknum=${encodeURIComponent(s)}`;
  if (/^\d{12}$/.test(s) || /^\d{15}$/.test(s)) return `https://www.fedex.com/fedextrack/?trknbr=${encodeURIComponent(s)}`;
  return `https://tools.usps.com/go/TrackConfirmAction?tLabels=${encodeURIComponent(s)}`;
}

// Hidden from public viewers (financial, shipping, ownership status).
const SENSITIVE = new Set(['retail', 'paid', 'percent_off', 'tracking', 'eta', 'in_hand', 'purchase_date', 'sold_date', 'seller', 'buyer', 'market_value', 'trade_value']);

// View prefs (persisted to localStorage).
const DEFAULT_VIEW = {
  mode: 'tile',          // 'tile' | 'row'
  size: 'md',            // 'sm' | 'md' | 'lg'
  pageSize: 24,          // number or 'all'
  page: 1,
  fields: ['color', 'composition', 'condition', 'weight_g', 'diameter_mm', 'paid', 'percent_off', 'in_hand'],
};
let view = loadView();

// ---- Field registry (brand + model are always shown as the identity) ----
const money = (n) => (n == null ? '' : '$' + Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
const money0 = (n) => '$' + Number(n || 0).toLocaleString(undefined, { maximumFractionDigits: 0 });

const FIELD_DEFS = [
  { key: 'color', label: 'Color' },
  { key: 'composition', label: 'Composition' },
  { key: 'body_material', label: 'Body Material' },
  { key: 'condition', label: 'Condition' },
  { key: 'in_hand', label: 'In Hand', fmt: (v) => (v ? '✓' : '') },
  { key: 'retail', label: 'Retail', fmt: money, num: true },
  { key: 'paid', label: 'Paid', fmt: money, num: true },
  { key: 'market_value', label: 'Est. Value', fmt: money, num: true },
  { key: 'purchase_date', label: 'Purchase Date' },
  { key: 'seller', label: 'Seller' },
  { key: 'percent_off', label: '% Off', fmt: (v) => (v == null ? '' : v + '%'), num: true },
  { key: 'sale_status', label: 'Sale' },
  { key: 'sale_price', label: 'Asking', fmt: money, num: true },
  { key: 'trade_value', label: 'Trade Value', fmt: money, num: true },
  { key: 'sold_date', label: 'Sold Date' },
  { key: 'buyer', label: 'Buyer' },
  { key: 'weight_g', label: 'Weight', fmt: (v) => (v == null || v === '' ? '' : v + ' g'), num: true },
  { key: 'diameter_mm', label: 'Diameter', fmt: (v) => (v == null || v === '' ? '' : v + ' mm'), num: true },
  { key: 'width_mm', label: 'Width', fmt: (v) => (v == null || v === '' ? '' : v + ' mm'), num: true },
  { key: 'gap_mm', label: 'Gap', fmt: (v) => (v == null || v === '' ? '' : v + ' mm'), num: true },
  { key: 'bearing_size', label: 'Bearing' },
  { key: 'response_type', label: 'Response' },
  { key: 'finish', label: 'Finish' },
  { key: 'shape', label: 'Shape' },
  { key: 'edition', label: 'Edition' },
  { key: 'serial_number', label: 'Serial #' },
  { key: 'signature', label: 'Signature / Collab' },
  { key: 'release_date', label: 'Release' },
  { key: 'tracking', label: 'Tracking' },
  { key: 'eta', label: 'ETA' },
  { key: 'description', label: 'Description' },
  { key: 'favorite', label: 'Favorite', fmt: (v) => (v ? '★' : '') },
  { key: 'retired', label: 'Retired', fmt: (v) => (v ? '✓' : '') },
];
// Custom field definitions (loaded from the server) merged with the built-ins.
let customDefs = [];
let ALL_FIELDS = FIELD_DEFS.slice();
let FIELD_BY_KEY = Object.fromEntries(ALL_FIELDS.map((f) => [f.key, f]));

// Adapts a server-side custom field definition into the same shape as a
// built-in FIELD_DEFS entry, so both can live in one ALL_FIELDS registry.
function customToDef(d) {
  return {
    key: d.key, label: d.label, custom: true, type: d.type, options: d.options || [],
    num: d.type === 'number',
    fmt: d.type === 'boolean' ? (v) => (v ? '✓' : '') : (v) => (v == null ? '' : String(v)),
  };
}
// Recomputes ALL_FIELDS/FIELD_BY_KEY after customDefs changes (loaded from the
// server, or a field added/edited/deleted in Settings).
function rebuildRegistry() {
  ALL_FIELDS = [...FIELD_DEFS, ...customDefs.map(customToDef)];
  FIELD_BY_KEY = Object.fromEntries(ALL_FIELDS.map((f) => [f.key, f]));
}

const fmtField = (key, val) => (FIELD_BY_KEY[key]?.fmt ? FIELD_BY_KEY[key].fmt(val) : (val ?? ''));
// Read a field's value whether it's a built-in column or a custom field.
const valueOf = (y, key) => (FIELD_BY_KEY[key]?.custom ? (y.custom ? y.custom[key] : undefined) : y[key]);

const NUMERIC_KEYS = new Set(['retail', 'paid', 'percent_off', 'weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'sale_price']);
const defaultDir = (key) => (NUMERIC_KEYS.has(key) || FIELD_BY_KEY[key]?.num || key === 'favorite' || key === 'in_hand' ? 'desc' : 'asc');

// Field groups for the read-only detail view.
const DETAIL_GROUPS = [
  ['Overview', ['color', 'composition', 'body_material', 'condition']],
  ['Pricing', ['retail', 'paid', 'percent_off']],
  ['Sale', ['sale_status', 'sale_price', 'trade_value', 'sold_date', 'buyer']],
  ['Specs', ['weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'bearing_size', 'response_type']],
  ['Edition & Finish', ['finish', 'shape', 'edition', 'serial_number', 'signature']],
  ['Acquisition', ['release_date', 'purchase_date', 'seller', 'tracking', 'eta']],
];

// ---- DOM ----
const $ = (sel) => document.querySelector(sel);
const grid = $('#grid');
const emptyMsg = $('#empty');
const modal = $('#modal');
const form = $('#yoyoForm');
const photoStrip = $('#photoStrip');
const photoInput = $('#photoInput');

// ---- View prefs persistence ----
function loadView() {
  try {
    const saved = JSON.parse(localStorage.getItem('yoyoView') || '{}');
    return { ...DEFAULT_VIEW, ...saved, page: 1 };
  } catch { return { ...DEFAULT_VIEW }; }
}
function saveView() {
  const { page, ...rest } = view; // don't persist the page number
  localStorage.setItem('yoyoView', JSON.stringify(rest));
}

// Runs `fn` once things have been quiet for `ms`. Used for re-rendering while
// typing in a search box.
function debounce(fn, ms) {
  let timer;
  return (...args) => { clearTimeout(timer); timer = setTimeout(() => fn(...args), ms); };
}
const SEARCH_DELAY_MS = 120;

// ---- API helpers ----
// Token auth survives iframes/mobile where third-party cookies are blocked.
function authHeaders(extra = {}) {
  const headers = { ...extra };
  let token = null;
  try { token = localStorage.getItem('yoyoToken'); } catch { /* ignore */ }
  if (token) headers.Authorization = 'Bearer ' + token;
  return headers;
}
async function api(url, opts = {}) {
  const res = await fetch(url, { ...opts, headers: authHeaders(opts.headers) });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    throw new Error(body.error || `Request failed (${res.status})`);
  }
  return res.status === 204 ? null : res.json();
}

// ---- Load + render ----
let loadGen = 0; // guards against out-of-order responses: only the latest in-flight call may apply its result
// Fetches the full collection and re-renders whichever view is current.
async function loadAll() {
  const gen = ++loadGen;
  // The owner's event log (throws, loans, cleans — see events.js) loads with
  // the collection so every view renders from one consistent snapshot.
  const [data, events] = await Promise.all([api('/api/yoyos'), loadEventData(), loadCases()]);
  if (gen !== loadGen) return; // a newer loadAll() has since started — this one is stale, drop it
  yoyos = data;
  applyEventData(events);
  loanReminder(); // once a day: a loaned yoyo is due back or overdue
  refreshDatalists();
  refreshCurrentView();
}


// ---- Delight: count-up numbers + grow-in bars ----
// These fire only when a view is (re)entered — never on every keystroke
// re-render — and the markup always holds the final value, so the page is
// correct without JS and under reduced motion.
function prefersReducedMotion() {
  return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
}
function groupThousands(s) {
  const neg = s.startsWith('-'); if (neg) s = s.slice(1);
  const [int, frac] = s.split('.');
  const g = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return (neg ? '-' : '') + (frac != null ? g + '.' + frac : g);
}
// Count a stat/metric value up from 0 to its rendered number, preserving any
// prefix ($, +) and suffix (%, d, g) and thousands grouping.
function animateCounters(root) {
  if (!root || prefersReducedMotion()) return;
  root.querySelectorAll('.stat-num, .metric-value, .idial-val, .band-num').forEach((el) => {
    if (el.dataset.counting === '1') return;
    const raw = el.textContent;
    const m = raw.match(/[\d,]*\.?\d+/);
    if (!m) return;
    const numStr = m[0];
    const target = parseFloat(numStr.replace(/,/g, ''));
    if (!isFinite(target) || target === 0) return;
    const decimals = (numStr.split('.')[1] || '').length;
    const grouped = numStr.includes(',');
    const prefix = raw.slice(0, m.index);
    const suffix = raw.slice(m.index + numStr.length);
    const dur = 620;
    let startT = 0;
    el.dataset.counting = '1';
    const step = (t) => {
      if (!startT) startT = t;
      const p = Math.min(1, (t - startT) / dur);
      const eased = 1 - Math.pow(1 - p, 3); // easeOutCubic
      let s = decimals ? (target * eased).toFixed(decimals) : String(Math.round(target * eased));
      if (grouped) s = groupThousands(s);
      el.textContent = prefix + s + suffix;
      if (p < 1) requestAnimationFrame(step);
      else { el.textContent = raw; delete el.dataset.counting; }
    };
    el.textContent = prefix + (decimals ? (0).toFixed(decimals) : '0') + suffix;
    requestAnimationFrame(step);
  });
}
// Grow the Insights bars from 0 to their final width (held in data-w), with a
// gentle stagger so the chart "draws" itself.
function animateBars(root) {
  if (!root || prefersReducedMotion()) return;
  root.querySelectorAll('.bar-fill[data-w]').forEach((el, i) => {
    const w = el.dataset.w;
    el.style.width = '0%';
    requestAnimationFrame(() => requestAnimationFrame(() => {
      el.style.transitionDelay = (i * 45) + 'ms';
      el.style.width = w + '%';
    }));
  });
}
function playViewIntro(v) {
  if (v === 'collection') animateCounters($('#stats'));
  else if (v === 'insights') { const el = $('#viewInsights'); animateCounters(el); animateBars(el); }
  else if (v === 'sold') animateCounters($('#viewSold'));
  else if (v === 'sale') animateCounters($('#saleStats'));
}
let introPending = true; // fire the entrance animation once, after first data load

// "Saved vs retail" counts only yoyos with both a price paid and a retail
// price; one missing either would otherwise count its whole retail as saved
// (or its whole price as a loss). The server's /api/stats uses the same rule.
function savingsOf(list) {
  let saved = 0, base = 0;
  for (const y of list) {
    if (y.retail == null || y.paid == null) continue;
    saved += y.retail - y.paid;
    base += y.retail;
  }
  return { saved, pct: base > 0 ? Math.round((saved / base) * 100) : 0 };
}

// Stats reflect whatever is currently filtered/shown.
function renderStats(list) {
  let inHand = 0, paid = 0, retail = 0;
  for (const y of list) {
    if (y.in_hand) inHand++;
    paid += y.paid || 0;
    retail += y.retail || 0;
  }
  const ownedCount = ownedYoyos().length;
  const count = list.length;
  const filtered = count !== ownedCount;
  const countLabel = filtered ? `of ${ownedCount} shown` : 'Yoyos';

  // Public viewers don't see financial / ownership stats. Read-only mode is
  // different: the owner's own numbers stay whole there, so gate on ownership.
  if (!isOwnerState) {
    const brands = new Set(list.map((y) => y.brand).filter(Boolean)).size;
    $('#stats').innerHTML = `
      <div class="stat-card ${filtered ? 'filtered' : ''}"><div class="stat-num">${count}</div><div class="stat-label">${countLabel}</div></div>
      <div class="stat-card"><div class="stat-num">${brands}</div><div class="stat-label">Brands</div></div>`;
    return;
  }

  const { saved, pct: pctSaved } = savingsOf(list);
  $('#stats').innerHTML = `
    <div class="stat-card ${filtered ? 'filtered' : ''}"><div class="stat-num">${count}</div><div class="stat-label">${countLabel}</div></div>
    <div class="stat-card"><div class="stat-num">${inHand}</div><div class="stat-label">In hand</div></div>
    <div class="stat-card"><div class="stat-num">${count - inHand}</div><div class="stat-label">On order</div></div>
    <div class="stat-card"><div class="stat-num">${money0(retail)}</div><div class="stat-label">Total retail</div></div>
    <div class="stat-card"><div class="stat-num">${money0(paid)}</div><div class="stat-label">Total paid</div></div>
    <div class="stat-card"><div class="stat-num">${money0(saved)}</div><div class="stat-label">Saved vs retail</div></div>
    <div class="stat-card"><div class="stat-num">${pctSaved}%</div><div class="stat-label">Percent saved</div></div>
  `;
}

// Each of these built-in fields was a dropdown in the spreadsheet. We populate
// the options from the values already in the collection (plus a few seeds), so
// the lists grow automatically — type a new value in the form and it's added.
const DATALIST_FIELD = {
  brandList: 'brand',
  materialList: 'body_material',
  compositionList: 'composition',
  conditionList: 'condition',
  bearingList: 'bearing_size',
  responseList: 'response_type',
  sellerList: 'seller',
  buyerList: 'buyer',
  finishList: 'finish',
  shapeList: 'shape',
};
const DATALIST_SEEDS = {
  compositionList: ['BI', 'MN', 'TRI'],
  conditionList: ['MiB', 'NMTBS', 'Used', 'Beat'],
  bearingList: ['Size C', 'Size D'],
  finishList: ['Blasted', 'Polished', 'Pyramatte', 'Matte', 'Satin', 'Raw'],
  shapeList: ['Organic', 'H-Shape', 'V-Shape', 'W-Shape', 'Step Round'],
};

// Rebuilds the <datalist> autocomplete options for text fields like brand,
// material, and finish from whatever values already exist in the collection.
function refreshDatalists() {
  for (const [listId, field] of Object.entries(DATALIST_FIELD)) {
    const el = document.getElementById(listId);
    if (!el) continue;
    const values = [...new Set([...(DATALIST_SEEDS[listId] || []), ...yoyos.map((y) => y[field]).filter(Boolean)])]
      .sort((a, b) => String(a).localeCompare(String(b)));
    el.innerHTML = values.map((v) => `<option value="${esc(v)}"></option>`).join('');
  }
  buildFilterPanel();
}

// Sold yoyos are history — they live on the Sold page, not in the active
// collection. Everything that means "the collection" starts from ownedYoyos().
function isSold(y) { return y.sale_status === 'Sold'; }
// Wishlist yoyos aren't owned at all: they live on the Wishlist page (and, if
// shared, the public For Sale page), and count toward nothing else.
function isWishlist(y) { return !!y.wishlist; }
function isOnOrder(y) { return !y.in_hand && !isWishlist(y); }
function everOwnedYoyos() { return yoyos.filter((y) => !isWishlist(y)); } // includes Sold: lifetime spending
function ownedYoyos() { return everOwnedYoyos().filter((y) => !isSold(y)); }

// Applies the current `filters` (search, checkboxes, ranges) and sort order to
// the owned (non-sold, non-wishlist) yoyos. This is the single source of truth for "what's
// currently visible" — every render function (tiles, rows, stats, insights)
// starts from its result.
function filteredYoyos() {
  let list = ownedYoyos();
  const q = filters.q.toLowerCase();
  if (q) {
    list = list.filter((y) =>
      [y.brand, y.model, y.color, y.body_material, y.composition, y.description, y.response_type]
        .join(' ').toLowerCase().includes(q)
    );
  }
  // Yoyos with no brand are tallied under the "—" chip, so match that too.
  if (filters.brands.length) list = list.filter((y) => filters.brands.includes(y.brand || '—'));
  if (filters.compositions.length) list = list.filter((y) => filters.compositions.includes(y.composition));
  if (filters.conditions.length) list = list.filter((y) => filters.conditions.includes(y.condition));
  if (filters.material) {
    const m = filters.material.toLowerCase();
    list = list.filter((y) => String(y.body_material || '').toLowerCase().includes(m));
  }
  if (filters.status === 'in') list = list.filter((y) => y.in_hand);
  else if (filters.status === 'order') list = list.filter((y) => !y.in_hand);
  if (filters.retiredOnly) list = list.filter((y) => y.retired);
  if (filters.listed) list = list.filter((y) => isForSale(y.sale_status));
  if (filters.favOnly) list = list.filter((y) => y.favorite);
  if (filters.lentOut) list = list.filter((y) => lentTo(y));
  const inRange = (val, min, max) =>
    (min == null || (val != null && val >= min)) && (max == null || (val != null && val <= max));
  if (filters.paidMin != null || filters.paidMax != null) list = list.filter((y) => inRange(y.paid, filters.paidMin, filters.paidMax));
  if (filters.retailMin != null || filters.retailMax != null) list = list.filter((y) => inRange(y.retail, filters.retailMin, filters.retailMax));
  if (filters.weightMin != null || filters.weightMax != null) list = list.filter((y) => inRange(y.weight_g, filters.weightMin, filters.weightMax));

  const key = filters.sort;
  const flip = filters.sortDir === 'desc' ? -1 : 1;
  const numeric = NUMERIC_KEYS.has(key) || FIELD_BY_KEY[key]?.num;
  list.sort((a, b) => {
    const av = valueOf(a, key), bv = valueOf(b, key);
    let r;
    if (DAY_KEYS.has(key)) { if ((r = cmpDays(av, bv, flip))) return r; }
    else if (key === 'favorite' || key === 'in_hand') r = (av ? 1 : 0) - (bv ? 1 : 0);
    else if (numeric) r = cmpNum(av ?? -Infinity, bv ?? -Infinity); // -Infinity - -Infinity would be NaN
    else r = String(av || '').localeCompare(String(bv || ''));
    if (r === 0 && key !== 'brand') r = String(a.brand || '').localeCompare(String(b.brand || ''));
    return r * flip;
  });
  return list;
}

// Clicking a column header: sort by it, or flip direction if it's already the
// active sort column.
function setSort(key) {
  if (filters.sort === key) filters.sortDir = filters.sortDir === 'asc' ? 'desc' : 'asc';
  else { filters.sort = key; filters.sortDir = defaultDir(key); }
  const dd = $('#sort');
  if ([...dd.options].some((o) => o.value === key)) dd.value = key;
  render();
}

// ---- Master render ----
function filtersActive() {
  return !!(filters.q || filters.brands.length || filters.compositions.length || filters.conditions.length ||
    filters.material || filters.status || filters.retiredOnly || filters.listed || filters.favOnly || filters.lentOut ||
    filters.paidMin != null || filters.paidMax != null || filters.retailMin != null || filters.retailMax != null ||
    filters.weightMin != null || filters.weightMax != null);
}
// Number of distinct filters currently applied, shown as a badge on the
// filter toggle button.
function activeFilterCount() {
  let n = 0;
  n += filters.brands.length + filters.compositions.length + filters.conditions.length;
  if (filters.material) n++;
  if (filters.status) n++;
  if (filters.retiredOnly) n++;
  if (filters.listed) n++;
  if (filters.favOnly) n++;
  if (filters.lentOut) n++;
  if (filters.paidMin != null || filters.paidMax != null) n++;
  if (filters.retailMin != null || filters.retailMax != null) n++;
  if (filters.weightMin != null || filters.weightMax != null) n++;
  return n;
}

// The main re-render entry point: recomputes the filtered/sorted list, updates
// the stats bar and filter chips, paginates, and delegates to renderTiles or
// renderRows depending on the current view mode. Call this after any change
// to `filters`, `view`, or the underlying `yoyos` data.
function render() {
  const all = filteredYoyos();
  renderStats(all);
  $('#clearFilters').classList.toggle('hidden', !filtersActive());
  renderActiveFilters();
  updateFilterCount();
  emptyMsg.classList.toggle('hidden', all.length > 0);

  // Pagination math
  const size = view.pageSize === 'all' ? all.length || 1 : view.pageSize;
  const totalPages = Math.max(1, Math.ceil(all.length / size));
  if (view.page > totalPages) view.page = totalPages;
  const start = (view.page - 1) * size;
  const pageItems = view.pageSize === 'all' ? all : all.slice(start, start + size);

  renderMakerChips(all);
  applyModeChrome(all);
  if (view.mode === 'row') {
    renderRows(pageItems);
    renderPager(all.length, start, pageItems.length, totalPages);
  } else {
    renderShelf(all);
    $('#pager').classList.add('hidden');
  }
  syncViewControls();
}

// Shelf/Ledger share one Collection header; toggle the chrome that only makes
// sense in one mode (stat cards, tile-size, column picker are Ledger-only).
function applyModeChrome(all) {
  const ledger = view.mode === 'row';
  $('#stats').classList.add('hidden');                 // replaced by the teal band in Ledger
  $('#ledgerBand').classList.toggle('hidden', !ledger || !isOwnerState);
  $('#ledgerFilters').classList.toggle('hidden', !ledger);
  $('#collectionFieldsMenu')?.classList.toggle('hidden', !ledger);
  $('#collectionViewsMenu')?.classList.toggle('hidden', !ledger);
  $('#pageSize')?.closest('.inline-label')?.classList.toggle('hidden', !ledger);
  if (ledger) { renderLedgerBand(all); syncStatusSeg(); }
}

// The Ledger's teal stat band: lifetime paid / savings / retail value / recovered.
function renderLedgerBand(list) {
  const band = $('#ledgerBand'); if (!band || !isOwnerState) return;
  let paid = 0, retail = 0;
  for (const y of list) { paid += y.paid || 0; retail += y.retail || 0; }
  const recovered = yoyos.filter(isSold).reduce((a, y) => a + recoveredAmount(y), 0);
  const fig = (val, label, tone = '') => `<div class="band-fig ${tone}"><span class="band-num">${esc(val)}</span><span class="band-label">${esc(label)}</span></div>`;
  band.innerHTML = `<div class="band-figs">${
    fig(money0(paid), 'Total paid')
    + fig(money0(savingsOf(list).saved), 'Saved vs retail')
    + fig(money0(retail), 'Retail value')
    + fig(money0(recovered), 'Recovered on sales', 'gold')
  }</div><div class="band-actions">
      <button type="button" class="btn band-bulk" id="bandBulk">Bulk edit</button>
      <a class="btn band-export" href="/api/export.csv">Export CSV</a>
    </div>`;
  $('#bandBulk')?.addEventListener('click', () => $('#selectBtn')?.click());
}

// Status seg (All · In hand · On order · Listed · Retired) → the filters object.
function syncStatusSeg() {
  const cur = filters.retiredOnly ? 'retired' : filters.listed ? 'listed' : (filters.status || '');
  $('#statusSeg')?.querySelectorAll('[data-status]').forEach((b) => b.classList.toggle('active', b.dataset.status === cur));
}
function applyStatusFilter(s) {
  filters.status = (s === 'in' || s === 'order') ? s : '';
  filters.retiredOnly = s === 'retired';
  filters.listed = s === 'listed';
  view.page = 1;
  render();
}

// Maker filter chips (All makers + each maker with its count, most first). The
// tally is over the whole owned collection so every maker stays reachable
// regardless of the active brand filter.
function makerTally(list) {
  const m = new Map();
  for (const y of list) { const b = y.brand || '—'; m.set(b, (m.get(b) || 0) + 1); }
  return [...m.entries()].map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}
let makerChipsExpanded = false;
const MAKER_CHIP_LIMIT = 8; // collapsed: show the busiest makers, hide the long tail behind a caret
function renderMakerChips(all) {
  const wrap = $('#makerChips'); if (!wrap) return;
  const makers = makerTally(ownedYoyos());
  const active = filters.brands;
  const chip = (name, label, on) => `<button class="maker-chip${on ? ' active' : ''}" data-maker="${esc(name)}">${esc(label)}</button>`;

  // Collapsed: the top MAKER_CHIP_LIMIT by count, always keeping any active maker visible.
  let visible = makers, hidden = 0;
  if (!makerChipsExpanded && makers.length > MAKER_CHIP_LIMIT) {
    visible = makers.slice(0, MAKER_CHIP_LIMIT);
    for (const mk of makers.slice(MAKER_CHIP_LIMIT)) if (active.includes(mk.name)) visible.push(mk);
    hidden = makers.length - MAKER_CHIP_LIMIT;
  }
  let html = chip('', 'All makers', !active.length) +
    visible.map((mk) => chip(mk.name, `${mk.name} ${mk.count}`, active.includes(mk.name))).join('');
  if (makers.length > MAKER_CHIP_LIMIT) {
    html += makerChipsExpanded
      ? `<button class="maker-chip maker-more" data-more="1">Show less ▲</button>`
      : `<button class="maker-chip maker-more" data-more="1">+${hidden} more ▾</button>`;
  }
  wrap.innerHTML = html;

  wrap.querySelectorAll('[data-maker]').forEach((el) => el.addEventListener('click', () => {
    filters.brands = el.dataset.maker ? [el.dataset.maker] : [];
    view.page = 1; render();
  }));
  wrap.querySelector('[data-more]')?.addEventListener('click', () => { makerChipsExpanded = !makerChipsExpanded; renderMakerChips(all); });
  const n = all.length;
  const tc = $('#throwsCount'); if (tc) tc.textContent = `${n} ${n === 1 ? 'throw' : 'throws'} shown`;
}

// ── Shelf view (photo-led): a featured throw, then circular thumbnails
// grouped by maker. Replaces the old tile grid. ──
function renderShelf(all) {
  grid.className = 'shelf';
  if (!all.length) { grid.innerHTML = ''; return; }
  const featured = all.find((y) => y.favorite && y.in_hand) || all.find((y) => y.favorite) || all[0];
  const byMaker = new Map();
  for (const y of all) { const b = y.brand || '—'; (byMaker.get(b) || byMaker.set(b, []).get(b)).push(y); }
  const groups = [...byMaker.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const ids = all.map((y) => y.id);

  grid.innerHTML = shelfHeroHTML(featured) + groups.map(([maker, items]) => shelfGroupHTML(maker, items, featured)).join('');

  grid.querySelectorAll('[data-open]').forEach((el) =>
    el.addEventListener('click', (e) => { if (e.target.closest('[data-editid]')) return; openDetail(Number(el.dataset.open), ids); }));
  grid.querySelectorAll('[data-editid]').forEach((el) =>
    el.addEventListener('click', (e) => { e.stopPropagation(); openEdit(Number(el.dataset.editid), false); }));
  grid.querySelectorAll('[data-addmaker]').forEach((el) =>
    el.addEventListener('click', () => {
      openAdd();
      const bf = document.querySelector('#yoyoForm [name="brand"]');
      if (bf) { bf.value = el.dataset.addmaker; bf.dispatchEvent(new Event('input', { bubbles: true })); }
    }));
}

function dialHTML(value, label, tone = '') {
  return `<div class="dial ${tone}"><span class="dial-val">${esc(String(value))}</span><span class="dial-label">${esc(label)}</span></div>`;
}
function shelfHeroHTML(y) {
  const p = y.photos && y.photos[0];
  const media = p
    ? `<img src="${esc(p.thumbUrl || p.url)}" alt="${esc(y.brand)} ${esc(y.model)}" loading="lazy" data-fallback="${esc(p.url)}">`
    : '<span class="placeholder"></span>';
  const sub = [y.brand, y.color, y.edition].filter(Boolean).join(' · ');
  const estVal = y.market_value != null ? money0(y.market_value) : (y.retail != null ? money0(y.retail) : '—');
  const dials = dialHTML(y.weight_g != null ? trimNum(y.weight_g) : '—', 'grams')
    + dialHTML(y.diameter_mm != null ? trimNum(y.diameter_mm) : '—', 'mm')
    + dialHTML(estVal, 'est. value', 'gold')
    + dialHTML(y.condition || '—', 'condition', 'accent');
  const desc = y.description ? `<p class="hero-desc">${esc(String(y.description).slice(0, 220))}</p>` : '';
  return `<section class="shelf-hero">
    <div class="hero-media">${media}<span class="hero-deco deco-a"></span><span class="hero-deco deco-b"></span></div>
    <div class="hero-body">
      <div class="kicker">On the stand this month</div>
      <h2 class="hero-name">${esc(y.brand)} ${esc(y.model)}</h2>
      ${sub ? `<div class="hero-sub">${esc(sub)}</div>` : ''}
      ${desc}
      <div class="hero-dials">${dials}</div>
      <div class="hero-actions">
        <button class="btn btn-primary" data-open="${y.id}">See full details</button>
        ${canEditState ? `<button class="btn" data-editid="${y.id}">Edit</button>` : ''}
      </div>
    </div>
  </section>`;
}
function shelfSub(y) {
  // "On order" is owner-only logistics — the server strips in_hand from public
  // responses, so only owners (isOwnerState) ever see this state. For public
  // viewers we fall through to the sale status / colorway instead of wrongly
  // flagging everything "on order".
  if (isOwnerState && !y.in_hand) return { cls: 'state', text: 'on order' };
  if (isForSale(y.sale_status)) return { cls: 'state', text: y.sale_status };
  if (y.sale_status === 'Sold') return { cls: 'muted', text: 'sold' };
  // A loan or a throw-log ranking (owner-only; see events.js) outranks the colorway.
  const ev = shelfEventText(y);
  if (ev) return { cls: 'state', text: ev };
  return { cls: 'muted', text: y.color || '' };
}
function shelfGroupHTML(maker, items, featured) {
  const paid = items.reduce((a, y) => a + (y.paid || 0), 0);
  const meta = `${items.length} ${items.length === 1 ? 'throw' : 'throws'}${paid ? ` · ${money0(paid)} paid` : ''}`;
  const tiles = items.map((y) => {
    const p = y.photos && y.photos[0];
    const feat = y.id === featured.id ? ' featured' : '';
    const media = p
      ? `<img src="${esc(p.thumbUrl || p.url)}" alt="" loading="lazy" data-fallback="${esc(p.url)}">`
      : '<span class="placeholder"></span>';
    const sub = shelfSub(y);
    const editBtn = canEditState
      ? `<span class="shelf-edit" data-editid="${y.id}" role="button" tabindex="-1" title="Edit ${esc(y.brand)} ${esc(y.model)}" aria-label="Edit">${SVG.edit}</span>` : '';
    return `<button class="shelf-tile" data-open="${y.id}">
      <span class="shelf-thumb${feat}">${media}${editBtn}</span>
      <span class="shelf-name">${esc(y.model)}</span>
      <span class="shelf-subline ${sub.cls}">${esc(sub.text)}</span>
    </button>`;
  }).join('');
  const addBtn = canEditState
    ? `<button class="shelf-add" data-addmaker="${esc(maker)}" title="Add to ${esc(maker)}" aria-label="Add to ${esc(maker)}">＋</button>` : '';
  return `<section class="maker-group">
    <header class="maker-head"><span class="kicker maker-name">${esc(maker)}</span><span class="maker-meta">${esc(meta)}</span></header>
    <div class="shelf-grid">${tiles}${addBtn}</div>
  </section>`;
}

// Placeholder cards shown while the initial /api/yoyos request is in flight.
function renderSkeleton(n = 10) {
  if (!grid) return;
  grid.className = `grid size-${view.size}`;
  grid.innerHTML = Array.from({ length: n }, () =>
    '<div class="skel-card"><div class="skel-photo"></div><div class="skel-lines">' +
    '<div class="skel-line w40"></div><div class="skel-line w80"></div><div class="skel-line w60"></div>' +
    '</div></div>').join('');
  emptyMsg.classList.add('hidden');
}

// Renders the card-grid view and wires up each card's click (open detail),
// double-click (jump to edit), right-click (context menu), favorite star, and
// selection checkbox.
function renderTiles(items) {
  grid.className = `grid size-${view.size}`;
  grid.innerHTML = items.map(tileHTML).join('');
  grid.querySelectorAll('.card[data-id]').forEach((el) => {
    const id = Number(el.dataset.id);
    if (selectedIds.has(id)) el.classList.add('selected');
    el.addEventListener('click', (e) => {
      if (e.target.closest('[data-fav], [data-more], [data-filt], .sel-box')) return; // handled below
      if (selectMode) { toggleSelect(id); return; }
      openDetail(id);
    });
    el.addEventListener('dblclick', (e) => {
      if (e.target.closest('[data-fav], [data-more], [data-filt], .sel-box')) return;
      if (!selectMode && canEditState) openEdit(id); // jump straight to the editor
    });
    el.addEventListener('keydown', (e) => {
      if (e.target !== el) return;
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); selectMode ? toggleSelect(id) : openDetail(id); }
    });
    el.addEventListener('contextmenu', (e) => { e.preventDefault(); showCardMenu(e, id); });
  });
  grid.querySelectorAll('.sel-box[data-sel]').forEach(wireSelBox);
  grid.querySelectorAll('[data-fav]').forEach((btn) =>
    btn.addEventListener('click', (e) => { e.stopPropagation(); toggleFavorite(Number(btn.dataset.fav)); })
  );
  grid.querySelectorAll('[data-more]').forEach((btn) =>
    btn.addEventListener('click', (e) => { e.stopPropagation(); const r = btn.getBoundingClientRect(); showCardMenu({ clientX: r.right, clientY: r.bottom }, Number(btn.dataset.more)); })
  );
  grid.querySelectorAll('[data-filt]').forEach((el) =>
    el.addEventListener('click', (e) => { e.stopPropagation(); applyQuickFilter(el.dataset.filt); })
  );
}

// Builds the markup for one collection card: photo, brand/model, the fields
// chosen in view.fields (as tags/meta text), price line, and sale/retired badges.
function tileHTML(y) {
  const photo = y.photos[0]
    ? `<img src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
    : '<span class="placeholder"></span>';

  // Selected fields shown as meta; price fields handled specially.
  const tags = [];
  const metas = [];
  let priceLine = '';
  for (const key of view.fields) {
    const v = valueOf(y, key);
    if (key === 'paid' || key === 'retail' || key === 'percent_off') continue; // handled below
    if (key === 'description') continue; // too long for a tile; shown in row/detail views
    if (v == null || v === '') continue;
    if (key === 'composition' || key === 'condition') {
      const grp = key === 'composition' ? 'compositions' : 'conditions';
      tags.push(`<span class="tag clickable" data-filt="${grp}:${esc(v)}" title="Filter by ${esc(v)}">${esc(fmtField(key, v))}</span>`);
    } else if (key === 'color') tags.push(`<span class="tag">${esc(fmtField(key, v))}</span>`);
    else if (key === 'in_hand') { if (v) metas.push('in hand'); }
    else if (key === 'favorite') { /* shown as corner star */ }
    else metas.push(esc(fmtField(key, v)));
  }
  const price = [];
  if (view.fields.includes('paid') && y.paid != null) price.push(`<strong>${money(y.paid)}</strong>`);
  if (view.fields.includes('retail') && y.retail != null) price.push(`<span class="muted-sm">${money(y.retail)} retail</span>`);
  if (view.fields.includes('percent_off') && y.percent_off != null && y.percent_off > 0) price.push(`<span class="off">${y.percent_off}% off</span>`);
  if (price.length) priceLine = `<div class="card-price">${price.join(' ')}</div>`;
  if (y.retired) tags.unshift('<span class="tag tag-retired clickable" data-filt="retiredOnly:1" title="Show retired">Retired</span>');
  if (isForSale(y.sale_status)) tags.unshift(`<span class="tag tag-sale">${esc(y.sale_status)}</span>`);
  else if (y.sale_status === 'Sold') tags.unshift('<span class="tag tag-sold">Sold</span>');
  const evTags = eventTagsHTML(y);
  if (evTags) tags.push(evTags);
  const brandHTML = y.brand
    ? `<div class="card-brand clickable" data-filt="brands:${esc(y.brand)}" title="Filter by ${esc(y.brand)}">${esc(y.brand)}</div>`
    : '<div class="card-brand">—</div>';

  return `
    <article class="card" data-id="${y.id}" role="button" tabindex="0" aria-label="${esc(y.brand)} ${esc(y.model)}">
      <span class="sel-box ${selectedIds.has(y.id) ? 'checked' : ''}" data-sel="${y.id}"></span>
      ${(!isOwnerState && y.favorite) ? `<span class="card-fav">${SVG.star}</span>` : ''}
      ${canEditState ? `<div class="card-actions">
        <button type="button" class="card-fav-btn ${y.favorite ? 'on' : ''}" data-fav="${y.id}" title="${y.favorite ? 'Unfavorite' : 'Favorite'}">${y.favorite ? SVG.star : SVG.starOutline}</button>
        <button type="button" class="card-more-btn" data-more="${y.id}" title="More actions" aria-label="More actions">${SVG.dots}</button>
      </div>` : ''}
      ${isOwnerState && !y.in_hand ? '<span class="card-order">On order</span>' : ''}
      <div class="card-photo">${photo}</div>
      <div class="card-body">
        ${brandHTML}
        <div class="card-model">${esc(y.model) || 'Untitled'}</div>
        <div class="card-meta">
          ${tags.join('')}
          ${metas.map((m) => `<span>${m}</span>`).join('')}
        </div>
        ${priceLine}
      </div>
    </article>`;
}

// Renders the spreadsheet-style table view, with sortable column headers and
// (when "Edit cells" is on) inline-editable cells.
function renderRows(items) {
  grid.className = 'table-wrap';
  const cols = view.fields
    .filter((k) => isOwnerState || !SENSITIVE.has(k))
    .map((k) => FIELD_BY_KEY[k]).filter(Boolean);
  const editable = listEditMode && canEditState;
  const arrow = (key) => (filters.sort === key ? (filters.sortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const th = (key, label, extra = '') =>
    `<th class="sortable ${extra} ${filters.sort === key ? 'sorted' : ''}" data-sort="${key}">${esc(label)}${arrow(key)}</th>`;
  // Configurable columns also carry data-colkey + col-th so they can be dragged
  // to reorder (brand/model stay pinned as the identity columns).
  const thCol = (c) =>
    `<th class="sortable col-th ${c.num ? 'num' : ''} ${filters.sort === c.key ? 'sorted' : ''}" data-sort="${c.key}" data-colkey="${c.key}">${esc(c.label)}${arrow(c.key)}</th>`;
  const head =
    (canEditState ? '<th class="col-sel"></th>' : '') +
    '<th class="col-photo"></th>' +
    th('brand', 'Brand') +
    th('model', 'Model') +
    cols.map(thCol).join('');

  // Built-in cells carry data-edit whenever the owner can edit, so they're
  // double-click-editable any time; single-click editing only in "Edit cells".
  const cell = (y, key, content, extraClass = '') => {
    const canEditCell = canEditState && editableKeys().has(key) && !FIELD_BY_KEY[key]?.custom;
    return `<td class="${extraClass}${canEditCell ? ' editable' : ''}"${canEditCell ? ` data-edit="${key}"` : ''}>${content}</td>`;
  };

  const rows = items.map((y) => {
    const thumb = y.photos[0]
      ? `<img class="row-thumb" src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
      : '<span class="row-thumb placeholder"></span>';
    const cells = cols.map((c) => cell(y, c.key, esc(fmtField(c.key, valueOf(y, c.key))), c.num ? 'num' : '')).join('');
    const selCell = canEditState ? `<td class="col-sel"><span class="sel-box ${selectedIds.has(y.id) ? 'checked' : ''}" data-sel="${y.id}"></span></td>` : '';
    return `
      <tr data-id="${y.id}" class="${selectedIds.has(y.id) ? 'selected' : ''}">
        ${selCell}
        <td class="col-photo">${thumb}</td>
        ${cell(y, 'brand', `${esc(y.brand)}${y.favorite ? ` <span class="row-fav">${SVG.star}</span>` : ''}`)}
        ${cell(y, 'model', `${esc(y.model)}${isOwnerState && !y.in_hand ? ' <span class="row-order">on order</span>' : ''}`)}
        ${cells}
      </tr>`;
  }).join('');

  grid.innerHTML = `
    <table class="data-table${editable ? ' editing' : ''}">
      <thead><tr>${head}</tr></thead>
      <tbody>${rows}</tbody>
    </table>`;

  grid.querySelectorAll('tr[data-id]').forEach((el) => {
    const id = Number(el.dataset.id);
    el.addEventListener('click', (e) => {
      if (e.target.closest('.cell-editor')) return;
      const cellEl = e.target.closest('td.editable');
      if (selectMode) { toggleSelect(id); return; }
      if (editable) { if (cellEl) startCellEdit(cellEl, id, cellEl.dataset.edit); return; }
      openDetail(id);
    });
    // Double-click a cell to edit it inline even without "Edit cells" mode.
    el.addEventListener('dblclick', (e) => {
      const cellEl = e.target.closest('td.editable');
      if (cellEl && canEditState) { closeDetail(); startCellEdit(cellEl, id, cellEl.dataset.edit); }
    });
  });
  grid.querySelectorAll('.sel-box[data-sel]').forEach(wireSelBox);
  grid.querySelectorAll('th[data-sort]').forEach((el) =>
    el.addEventListener('click', () => setSort(el.dataset.sort))
  );
  // Drag a configurable header to reorder columns (desktop). Hidden (SENSITIVE)
  // keys aren't shown as columns, so keep them parked after the visible order.
  const visibleKeys = cols.map((c) => c.key);
  wireHeaderReorder([...grid.querySelectorAll('th.col-th')], {
    fields: visibleKeys,
    onChange: (nextVisible) => {
      const hidden = view.fields.filter((k) => !visibleKeys.includes(k));
      view.fields = [...nextVisible, ...hidden];
      saveView();
      render();
    },
  });
}

// Renders the "Showing X-Y of Z" summary and a compact page-number strip
// (current page ± 2, plus first/last, with "…" gaps).
function renderPager(total, start, shown, totalPages) {
  const pager = $('#pager');
  if (total === 0) { pager.classList.add('hidden'); return; }
  pager.classList.remove('hidden');
  const from = total === 0 ? 0 : start + 1;
  $('#pagerInfo').textContent = `Showing ${from}–${start + shown} of ${total}`;

  $('#prevPage').disabled = view.page <= 1;
  $('#nextPage').disabled = view.page >= totalPages;

  // Compact page numbers (current ± 2, with first/last).
  const nums = [];
  const add = (n) => nums.push(n);
  const win = new Set([1, totalPages, view.page, view.page - 1, view.page + 1, view.page - 2, view.page + 2]);
  let prev = 0;
  for (let n = 1; n <= totalPages; n++) {
    if (!win.has(n)) continue;
    if (n - prev > 1) add('…');
    add(n);
    prev = n;
  }
  $('#pageNums').innerHTML = nums.map((n) =>
    n === '…' ? '<span class="ellipsis">…</span>'
      : `<button class="page-num ${n === view.page ? 'active' : ''}" data-page="${n}">${n}</button>`
  ).join('');
  $('#pageNums').querySelectorAll('[data-page]').forEach((b) =>
    b.addEventListener('click', () => { view.page = Number(b.dataset.page); render(); window.scrollTo({ top: 0, behavior: 'smooth' }); })
  );
}

// ---- View controls ----
function syncViewControls() {
  $('#viewTile').classList.toggle('active', view.mode === 'tile');
  $('#viewRow').classList.toggle('active', view.mode === 'row');
  $('#sizeWrap').classList.add('hidden'); // tile-size is obsolete under Shelf/Ledger
  $('#tileSize').value = view.size;
  $('#pageSize').value = String(view.pageSize);
  $('#sort').value = filters.sort;
  $('#sortDirBtn').textContent = filters.sortDir === 'asc' ? '↑' : '↓';
  $('#sortDirBtn').title = filters.sortDir === 'asc' ? 'Ascending' : 'Descending';
  $('#selectBtn').classList.toggle('hidden', !canEditState || view.mode !== 'row');
  $('#selectBtn').classList.toggle('active', selectMode);
  // Inline cell editing only makes sense in the list view.
  const showEdit = canEditState && view.mode === 'row';
  $('#listEditBtn').classList.toggle('hidden', !showEdit);
  $('#listEditBtn').classList.toggle('active', listEditMode);
  if (!showEdit && listEditMode) setListEdit(false);
}

// ---- Shared column ordering (Collection Ledger + For Sale table) ----
// Both ledgers keep their visible columns as an ordered array of field keys.
// These helpers give both the same reorderable "Columns" popover and the same
// drag-to-reorder table headers, so the two pages behave identically.

// Move `fromKey` to sit before/after `toKey` in an ordered key array.
function reorderKeys(keys, fromKey, toKey, after) {
  if (fromKey === toKey) return keys.slice();
  const out = keys.filter((k) => k !== fromKey);
  const at = out.indexOf(toKey);
  if (at < 0) return keys.slice();
  out.splice(after ? at + 1 : at, 0, fromKey);
  return out;
}

// Renders a reorderable columns popover into `panel`.
//   fields   — current ordered array of shown keys
//   choices  — field defs the viewer may pick from
//   defaults — the Reset order
//   onChange — called with the new ordered array after any edit
// Reorder by dragging a row (mouse) or the ↑/↓ buttons (touch/keyboard) —
// the same two-path approach the photo strip uses.
function buildColumnPanel(panel, { fields, choices, defaults, onChange }) {
  const byKey = Object.fromEntries(choices.map((c) => [c.key, c]));
  const shown = fields.filter((k) => byKey[k]);
  const hidden = choices.filter((c) => !fields.includes(c.key));
  const rebuild = (next) => { onChange(next); buildColumnPanel(panel, { fields: next, choices, defaults, onChange }); };

  panel.innerHTML =
    `<div class="popover-head">Columns — drag or ↑↓ to reorder</div>` +
    `<div class="col-order">` +
      shown.map((k, i) => {
        const f = byKey[k];
        return `<div class="col-item" draggable="true" data-key="${esc(k)}">
          <span class="col-grip" aria-hidden="true">${SVG.dots}</span>
          <span class="col-label">${esc(f.label)}</span>
          <button type="button" class="col-move" data-move="up" data-key="${esc(k)}" ${i === 0 ? 'disabled' : ''} aria-label="Move ${esc(f.label)} left">↑</button>
          <button type="button" class="col-move" data-move="down" data-key="${esc(k)}" ${i === shown.length - 1 ? 'disabled' : ''} aria-label="Move ${esc(f.label)} right">↓</button>
          <button type="button" class="col-remove" data-remove="${esc(k)}" aria-label="Hide ${esc(f.label)}">✕</button>
        </div>`;
      }).join('') +
    `</div>` +
    (hidden.length
      ? `<div class="popover-head">Add a column</div><div class="col-add">` +
        hidden.map((f) => `<button type="button" class="pop-item col-addbtn" data-add="${esc(f.key)}">＋ ${esc(f.label)}</button>`).join('') +
        `</div>`
      : '') +
    `<div class="popover-foot"><button type="button" class="link-btn" data-cols-reset>Reset</button></div>`;

  panel.querySelectorAll('.col-move').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    const k = b.dataset.key, i = shown.indexOf(k), j = i + (b.dataset.move === 'up' ? -1 : 1);
    if (j < 0 || j >= shown.length) return;
    const next = shown.slice(); [next[i], next[j]] = [next[j], next[i]];
    rebuild(next);
  }));
  panel.querySelectorAll('.col-remove').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation(); rebuild(fields.filter((k) => k !== b.dataset.remove));
  }));
  panel.querySelectorAll('.col-addbtn').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation(); rebuild([...fields, b.dataset.add]);
  }));
  panel.querySelector('[data-cols-reset]').addEventListener('click', (e) => {
    e.stopPropagation(); rebuild(defaults.slice());
  });

  // Mouse drag-to-reorder within the shown list (HTML5 DnD, like the photos).
  const list = panel.querySelector('.col-order');
  list.querySelectorAll('.col-item').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', el.dataset.key); } catch { /* ignore */ }
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      rebuild([...list.querySelectorAll('.col-item')].map((n) => n.dataset.key));
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      const dragging = list.querySelector('.col-item.dragging');
      if (!dragging || dragging === el) return;
      const rect = el.getBoundingClientRect();
      list.insertBefore(dragging, (e.clientY - rect.top) > rect.height / 2 ? el.nextSibling : el);
    });
  });
}

// Drag-to-reorder the configurable table headers (desktop). `ths` are the
// draggable <th> (data-colkey); dropping recomputes the order and re-renders.
function wireHeaderReorder(ths, { fields, onChange }) {
  let dragKey = null;
  ths.forEach((th) => {
    th.setAttribute('draggable', 'true');
    th.addEventListener('dragstart', (e) => {
      dragKey = th.dataset.colkey; th.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', dragKey); } catch { /* ignore */ }
    });
    th.addEventListener('dragend', () => { th.classList.remove('dragging'); dragKey = null; });
    th.addEventListener('dragover', (e) => { e.preventDefault(); th.classList.add('drop-target'); });
    th.addEventListener('dragleave', () => th.classList.remove('drop-target'));
    th.addEventListener('drop', (e) => {
      e.preventDefault(); e.stopPropagation();
      th.classList.remove('drop-target');
      const toKey = th.dataset.colkey;
      if (!dragKey || dragKey === toKey) return;
      const rect = th.getBoundingClientRect();
      onChange(reorderKeys(fields, dragKey, toKey, (e.clientX - rect.left) > rect.width / 2));
    });
  });
}

// Collection Ledger's "Fields ▾" popover (public viewers don't get SENSITIVE
// fields). Delegates to the shared reorderable column panel.
function buildFieldsPanel() {
  buildColumnPanel($('#fieldsPanel'), {
    fields: view.fields,
    choices: ALL_FIELDS.filter((f) => isOwnerState || !SENSITIVE.has(f.key)),
    defaults: DEFAULT_VIEW.fields,
    onChange: (next) => { view.fields = next; saveView(); render(); },
  });
}

// Generic open/close for a "Fields ▾" / "Views ▾" popover button.
function wirePopoverToggle(btnSel, panelSel) {
  const btn = $(btnSel), panel = $(panelSel);
  if (!btn || !panel) return;
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    const open = panel.classList.toggle('hidden');
    btn.setAttribute('aria-expanded', String(!open));
  });
}

// ============================================================
//  Saved views (full presets: columns + sort + filters, per page)
// ============================================================
// One store, keyed by page. Each view is { name, state }, where `state` is the
// page's captured layout. Migrates the old Collection-only "smart views"
// (filters-only) into collection on first run.
function loadSavedViews() {
  let store = null;
  try { store = JSON.parse(localStorage.getItem('yoyoSavedViews') || 'null'); } catch { store = null; }
  if (!store) {
    store = { collection: [], sale: [], arrivals: [], sold: [] };
    try {
      const legacy = JSON.parse(localStorage.getItem('yoyoSmartViews') || '[]');
      store.collection = legacy.map((v) => ({ name: v.name, state: { filters: v.filters } }));
    } catch { /* ignore */ }
  }
  for (const k of ['collection', 'sale', 'arrivals', 'sold']) if (!Array.isArray(store[k])) store[k] = [];
  return store;
}
let savedViews = loadSavedViews();
function saveSavedViews() { try { localStorage.setItem('yoyoSavedViews', JSON.stringify(savedViews)); } catch { /* ignore */ } }

// Per-page capture (current layout → state) and apply (state → UI). `apply`
// tolerates partial state so legacy filters-only views still work.
const LEDGER_PAGES = {
  collection: {
    capture: () => ({ fields: view.fields.slice(), sort: filters.sort, sortDir: filters.sortDir, filters: filterSnapshot() }),
    apply: (s) => {
      if (s.fields) view.fields = s.fields.slice();
      if (s.sort) filters.sort = s.sort;
      if (s.sortDir) filters.sortDir = s.sortDir;
      if (s.filters) Object.assign(filters, JSON.parse(JSON.stringify(s.filters)));
      if (currentView !== 'collection') setView('collection');
      view.page = 1;
      saveView();
      $('#search').value = filters.q || '';
      buildFilterPanel(); buildFieldsPanel(); syncViewControls(); render();
    },
  },
  sale: {
    capture: () => ({ fields: saleView.fields.slice(), sort: saleView.sort, sortDir: saleView.sortDir, status: saleView.status, q: saleView.q, mode: saleView.mode }),
    apply: (s) => {
      if (s.fields) saleView.fields = s.fields.slice();
      if (s.sort) saleView.sort = s.sort;
      if (s.sortDir) saleView.sortDir = s.sortDir;
      if ('status' in s) saleView.status = s.status || '';
      if ('q' in s) saleView.q = s.q || '';
      if (s.mode) saleView.mode = s.mode;
      saveSaleView(); syncSaleControls(); renderSaleBody();
    },
  },
  sold: {
    capture: () => ({ fields: soldView.fields.slice(), sort: soldView.sort, sortDir: soldView.sortDir, mode: soldView.mode }),
    apply: (s) => {
      if (s.fields) soldView.fields = s.fields.slice();
      if (s.sort) soldView.sort = s.sort;
      if (s.sortDir) soldView.sortDir = s.sortDir;
      if (s.mode) soldView.mode = s.mode;
      saveSoldView(); renderSold();
    },
  },
  arrivals: {
    capture: () => ({ fields: arrivalsView.fields.slice(), sort: arrivalsView.sort, sortDir: arrivalsView.sortDir, mode: arrivalsView.mode }),
    apply: (s) => {
      if (s.fields) arrivalsView.fields = s.fields.slice();
      if (s.sort) arrivalsView.sort = s.sort;
      if (s.sortDir) arrivalsView.sortDir = s.sortDir;
      if (s.mode) arrivalsView.mode = s.mode;
      saveArrivalsView(); renderArrivals();
    },
  },
};

// The "Views ▾" toolbar control markup (JS-built toolbars inject this).
function ledgerViewsControlHTML(page) {
  return `<div class="fields-menu" id="${page}ViewsMenu">
      <button id="${page}ViewsBtn" class="btn btn-ghost" aria-expanded="false">Views ▾</button>
      <div id="${page}ViewsPanel" class="popover popover-menu hidden"></div>
    </div>`;
}
function buildViewsPanel(page) {
  const panel = $(`#${page}ViewsPanel`);
  if (!panel) return;
  const list = savedViews[page] || [];
  panel.innerHTML =
    `<div class="popover-head">Saved views</div>` +
    (list.length
      ? list.map((v, i) => `<div class="view-item">
          <button type="button" class="pop-action view-apply" data-viewapply="${i}">${esc(v.name)}</button>
          <button type="button" class="col-remove" data-viewdel="${i}" aria-label="Delete ${esc(v.name)}">✕</button>
        </div>`).join('')
      : `<div class="pop-empty">No saved views yet.</div>`) +
    `<div class="popover-foot"><button type="button" class="link-btn" data-viewsave>＋ Save current view…</button></div>`;
  panel.querySelectorAll('[data-viewapply]').forEach((b) => b.addEventListener('click', () => {
    panel.classList.add('hidden');
    LEDGER_PAGES[page].apply(list[Number(b.dataset.viewapply)].state);
  }));
  panel.querySelectorAll('[data-viewdel]').forEach((b) => b.addEventListener('click', (e) => {
    e.stopPropagation();
    savedViews[page].splice(Number(b.dataset.viewdel), 1);
    saveSavedViews(); buildViewsPanel(page); renderSmartViews();
  }));
  panel.querySelector('[data-viewsave]').addEventListener('click', async (e) => {
    e.stopPropagation();
    panel.classList.add('hidden');
    await saveCurrentLedgerView(page);
  });
}
async function saveCurrentLedgerView(page) {
  const name = await promptDialog({ title: 'Save view', placeholder: 'e.g. Bi-materials by weight', confirmText: 'Save' });
  if (!name) return;
  savedViews[page].push({ name: name.trim(), state: LEDGER_PAGES[page].capture() });
  saveSavedViews();
  buildViewsPanel(page);
  renderSmartViews();
  toast(`Saved view “${name.trim()}”.`, 'ok');
}
function wireLedgerViewsControl(page) {
  buildViewsPanel(page);
  wirePopoverToggle(`#${page}ViewsBtn`, `#${page}ViewsPanel`);
}

// ============================================================
//  View router (Collection / Arrivals / Insights)
// ============================================================
// Switches between the Collection / Arrivals / For Sale / Sold / Insights
// views, remembering the choice and rendering the newly-active one.
const OWNER_VIEWS = ['arrivals', 'wishlist', 'sold', 'cases'];
function setView(v) {
  if (OWNER_VIEWS.includes(v) && !isOwnerState) v = 'collection';
  currentView = v;
  try { localStorage.setItem('yoyoTab', v); } catch { /* ignore */ }
  document.querySelectorAll('#sidebarNav .nav-item').forEach((b) =>
    b.classList.toggle('active', b.dataset.view === v));
  $('#viewCollection').classList.toggle('hidden', v !== 'collection');
  $('#viewGallery').classList.toggle('hidden', v !== 'gallery');
  $('#viewArrivals').classList.toggle('hidden', v !== 'arrivals');
  $('#viewWishlist').classList.toggle('hidden', v !== 'wishlist');
  $('#viewSale').classList.toggle('hidden', v !== 'sale');
  $('#viewSold').classList.toggle('hidden', v !== 'sold');
  $('#viewInsights').classList.toggle('hidden', v !== 'insights');
  $('#viewCases').classList.toggle('hidden', v !== 'cases');
  $('#viewTitle').textContent = v === 'gallery' ? 'Gallery' : v === 'arrivals' ? 'Arrivals' : v === 'wishlist' ? 'Wishlist' : v === 'sale' ? 'For Sale' : v === 'sold' ? 'Sold' : v === 'insights' ? 'Insights' : v === 'cases' ? 'Display cases' : 'Collection';
  updateToolbar();
  if (v === 'gallery') renderGallery();
  else if (v === 'arrivals') renderArrivals();
  else if (v === 'wishlist') renderWishlist();
  else if (v === 'sale') renderSale();
  else if (v === 'sold') renderSold();
  else if (v === 'insights') renderInsights();
  else if (v === 'cases') renderCases();
  else render();
  playViewIntro(v); // count-up / grow-in on each tab entry (no-op if data not loaded yet)
}
function updateToolbar() {
  $('#collectionActions').classList.toggle('hidden', !(currentView === 'collection' && canEditState));
}
function refreshCurrentView() {
  if (currentView === 'gallery') renderGallery();
  else if (currentView === 'arrivals') renderArrivals();
  else if (currentView === 'wishlist') renderWishlist();
  else if (currentView === 'sale') renderSale();
  else if (currentView === 'sold') renderSold();
  else if (currentView === 'insights') renderInsights();
  else if (currentView === 'cases') renderCases();
  else render();
  // Play the entrance animation once — after the first load populates the
  // view (setView on boot ran before data arrived, so its intro was a no-op).
  if (introPending) { introPending = false; playViewIntro(currentView); }
}

// ---- Quick actions (favorite / delete / context menu) ----
// Turns a loaded yoyo record back into a full PUT-able payload. Needed because
// the server's update endpoint overwrites every WRITE_COLS column from the
// body — a partial payload would blank out fields the caller didn't mean to touch.
function buildPayload(y) {
  const p = {};
  ['brand', 'model', 'color', 'body_material', 'composition', 'condition',
    'bearing_size', 'response_type', 'description', 'release_date', 'tracking', 'eta',
    'sale_status', 'purchase_date', 'sold_date', 'seller', 'buyer',
    'finish', 'shape', 'edition', 'serial_number', 'signature']
    .forEach((k) => { p[k] = y[k] ?? ''; });
  ['retail', 'paid', 'weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'sale_price', 'trade_value', 'market_value']
    .forEach((k) => { p[k] = y[k] ?? ''; });
  p.in_hand = !!y.in_hand;
  p.favorite = !!y.favorite;
  p.retired = !!y.retired;
  p.wishlist = !!y.wishlist;
  p.custom = y.custom || {};
  return p;
}
// Flips a yoyo's favorite star from the card/detail view.
async function toggleFavorite(id) {
  if (demoGuard()) return;
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  const p = buildPayload(y);
  p.favorite = !y.favorite;
  try {
    await api(`/api/yoyos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
    await loadAll();
  } catch (err) { toast(err.message, 'error'); }
}
// Delete a single yoyo from a card's context menu, after a confirm dialog.
async function deleteYoyoQuick(id) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  if (!await confirmDelete([id])) return;
  const r = await deleteYoyos([id]);
  await loadAll();
  deletedToast(r);
}

// ---- Deleting, undo and Recently deleted ----
const countYoyos = (n) => `${n} yoyo${n === 1 ? '' : 's'}`;
const yoyoName = (y) => `${y.brand || ''} ${y.model || ''}`.trim() || 'Untitled yoyo';
function confirmDelete(ids) {
  const one = ids.length === 1 && yoyos.find((y) => y.id === ids[0]);
  return confirmDialog({
    title: `Delete ${one ? yoyoName(one) : countYoyos(ids.length)}?`,
    message: `You can restore ${ids.length === 1 ? 'it' : 'them'} later from Recently deleted, in the ••• menu.`,
    confirmText: 'Delete', danger: true,
  });
}
// Returns what happened, for deletedToast() once the lists are up to date.
async function deleteYoyos(ids) {
  const r = { done: [], failed: 0, error: '', name: ids.length === 1 ? yoyoName(yoyos.find((y) => y.id === ids[0]) || {}) : '' };
  for (const id of ids) {
    try { await api(`/api/yoyos/${id}`, { method: 'DELETE' }); r.done.push(id); }
    catch (err) { r.failed++; r.error = err.message; }
  }
  return r;
}
function deletedToast({ done, failed, error, name }) {
  if (!done.length) { toast(error, 'error'); return; }
  toast(`Deleted ${name || countYoyos(done.length)}${failed ? `, ${failed} failed` : ''}.`, failed ? 'error' : 'ok', 10000,
    { label: 'Undo', run: () => restoreYoyos(done) });
}
// An Undo still on screen is out of date once the trash itself has changed.
function dropUndoToasts() { document.querySelectorAll('.toast').forEach((el) => { if (el.querySelector('.toast-action')) el.remove(); }); }
async function restoreYoyos(ids) {
  let ok = 0, error = '';
  for (const id of ids) {
    try { await api(`/api/yoyos/${id}/restore`, { method: 'POST' }); ok++; } catch (err) { error = err.message; }
  }
  try { await loadAll(); } catch (err) { error = err.message; }
  toast(error ? `Restored ${ok} of ${ids.length}: ${error}` : `Restored ${countYoyos(ok)}.`, error ? 'error' : 'ok');
}

function trashRowHTML(y) {
  const p = y.photos[0];
  const when = new Date(`${y.deleted_at.replace(' ', 'T')}Z`);
  const date = Number.isNaN(when.getTime()) ? '' : `Deleted ${when.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' })}`;
  const facts = [y.color, date, y.photos.length ? plural(y.photos.length, 'photo') : ''].filter(Boolean).join(' · ');
  return `<li class="trash-row">
      <span class="trash-thumb">${p ? `<img src="${esc(p.thumbUrl)}" alt="" loading="lazy" data-fallback-remove />` : ''}</span>
      <span class="trash-main"><strong>${esc(yoyoName(y))}</strong><span class="hint">${esc(facts)}</span></span>
      <button type="button" class="btn btn-sm" data-restore="${y.id}" aria-label="Restore ${esc(yoyoName(y))}">Restore</button>
      <button type="button" class="btn btn-ghost btn-sm" data-purge="${y.id}" aria-label="Delete ${esc(yoyoName(y))} forever">Delete forever</button>
    </li>`;
}
async function openTrash() {
  const body = document.createElement('div');
  body.className = 'trash-body';
  let items = [];
  const refresh = async () => {
    items = await api('/api/yoyos/trash');
    body.innerHTML = items.length
      ? `<div class="trash-head"><p class="hint">Deleted yoyos keep their details and photos here until you delete them forever.</p>
          <button type="button" class="btn btn-danger btn-sm" data-empty>Empty</button></div>
         <ul class="trash-list">${items.map(trashRowHTML).join('')}</ul>`
      : '<p class="hint trash-none">Nothing here. Yoyos you delete wait here until you restore them or delete them forever.</p>';
  };
  try { await refresh(); } catch (err) { toast(err.message, 'error'); return; }
  const card = openDialog({ title: 'Recently deleted', body, className: 'trash-card' });
  body.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (demoGuard()) return;
    const { restore, purge } = btn.dataset;
    try {
      if (restore) {
        btn.disabled = true;
        dropUndoToasts();
        await restoreYoyos([Number(restore)]);
      } else {
        const n = items.length;
        const y = items.find((x) => x.id === Number(purge));
        if (!await confirmDialog({
          title: y ? `Delete ${yoyoName(y)} forever?` : `Delete ${countYoyos(n)} forever?`,
          message: 'The details and photos are removed for good. This can’t be undone.',
          confirmText: 'Delete forever', danger: true, focusCancel: true,
        })) return;
        dropUndoToasts();
        await api(`/api/yoyos/trash${y ? `/${y.id}` : ''}`, { method: 'DELETE' });
        toast(y ? `${yoyoName(y)} is gone for good.` : 'Recently deleted is empty.', 'ok');
      }
    } catch (err) { toast(err.message, 'error'); }
    await refresh().catch((err) => toast(err.message, 'error'));
    if (card.isConnected) card.focus({ preventScroll: true });
  });
}
$('#trashBtn').addEventListener('click', openTrash);

function dismissCardMenu() { document.querySelectorAll('.context-menu').forEach((m) => m.remove()); }
// Right-click / "⋮" context menu for a card: favorite, in-hand, retired,
// edit, delete — positioned near the click so it never runs off-screen.
function showCardMenu(e, id) {
  if (!canEditState) return;
  dismissCardMenu();
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  const menu = document.createElement('div');
  menu.className = 'context-menu';
  menu.innerHTML =
    `<button data-act="fav">${y.favorite ? SVG.starOutline : SVG.star}<span>${y.favorite ? 'Unfavorite' : 'Favorite'}</span></button>` +
    `<button data-act="inhand">${SVG.box}<span>${y.in_hand ? 'Mark on order' : 'Mark in hand'}</span></button>` +
    (isOnOrder(y) ? `<button data-act="wish">${SVG.starOutline}<span>Move to wishlist</span></button>` : '') +
    `<button data-act="retired">${SVG.check}<span>${y.retired ? 'Unmark retired' : 'Mark retired'}</span></button>` +
    (isWishlist(y) ? '' : `<button data-act="thrown">${EV_SVG.yoyo}<span>${isThrown(y) ? 'Not used today' : 'Used today'}</span></button>`) +
    `<button data-act="edit">${SVG.edit}<span>Edit…</span></button>` +
    `<button data-act="colorway">${SVG.copyPlus}<span>New colorway…</span></button>` +
    `<div class="cm-sep"></div>` +
    `<button class="danger" data-act="del">${SVG.trash}<span>Delete</span></button>`;
  document.body.appendChild(menu);
  const mw = 180, mh = menu.offsetHeight || 160;
  const x = Math.min(e.clientX, window.innerWidth - mw - 8);
  const top = Math.min(e.clientY, window.innerHeight - mh - 8);
  menu.style.left = Math.max(8, x) + 'px';
  menu.style.top = Math.max(8, top) + 'px';
  const quick = (changes) => { dismissCardMenu(); patchYoyo(id, changes).then(loadAll).catch((err) => toast(err.message, 'error')); };
  menu.querySelector('[data-act="fav"]').onclick = () => { dismissCardMenu(); toggleFavorite(id); };
  menu.querySelector('[data-act="inhand"]').onclick = () => quick({ in_hand: !y.in_hand });
  menu.querySelector('[data-act="wish"]')?.addEventListener('click', () => quick({ wishlist: true }));
  menu.querySelector('[data-act="retired"]').onclick = () => quick({ retired: !y.retired });
  menu.querySelector('[data-act="thrown"]')?.addEventListener('click', () => { dismissCardMenu(); setThrown(id); });
  menu.querySelector('[data-act="edit"]').onclick = () => { dismissCardMenu(); openEdit(id); };
  menu.querySelector('[data-act="colorway"]').onclick = () => { dismissCardMenu(); openColorway(id); };
  menu.querySelector('[data-act="del"]').onclick = () => { dismissCardMenu(); deleteYoyoQuick(id); };
}

// Quick filter from clicking a brand/tag on a card or in the detail view.
function applyQuickFilter(spec) {
  const i = spec.indexOf(':');
  const type = spec.slice(0, i), val = spec.slice(i + 1);
  if (type === 'brands' || type === 'compositions' || type === 'conditions') filters[type] = [val];
  else if (type === 'retiredOnly') filters.retiredOnly = true;
  if (currentView !== 'collection') setView('collection');
  view.page = 1;
  buildFilterPanel();
  render();
  toast('Filtered — “Clear all” to reset.', 'ok');
}
document.addEventListener('click', dismissCardMenu);
document.addEventListener('scroll', dismissCardMenu, true);

// Update one yoyo's fields (full-payload PUT, since the server blanks omitted cols).
// Applies a partial change (e.g. { retired: true }) to one yoyo via a full
// PUT built from its current record (see buildPayload).
async function patchYoyo(id, changes) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  const p = buildPayload(y);
  Object.assign(p, changes);
  return api(`/api/yoyos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(p) });
}

// Distinct existing values for a field (+ seeds), for editors/bulk pickers.
function optionsFor(key, seeds = []) {
  return [...new Set([...seeds, ...yoyos.map((y) => y[key]).filter(Boolean)])]
    .sort((a, b) => String(a).localeCompare(String(b)));
}

// ============================================================
//  Bulk selection + bulk edit
// ============================================================
let selectMode = false;
const selectedIds = new Set();

const BULK_FIELDS = [
  { key: 'in_hand', label: 'In hand', type: 'bool' },
  { key: 'wishlist', label: 'On wishlist', type: 'bool' },
  { key: 'favorite', label: 'Favorite', type: 'bool' },
  { key: 'retired', label: 'Retired', type: 'bool' },
  { key: 'composition', label: 'Composition', type: 'select', seeds: ['BI', 'MN', 'TRI'] },
  { key: 'condition', label: 'Condition', type: 'select', seeds: ['MiB', 'NMTBS', 'Used', 'Beat'] },
  { key: 'bearing_size', label: 'Bearing', type: 'select', seeds: ['Size C', 'Size D'] },
  { key: 'sale_status', label: 'Sale status', type: 'select', seeds: ['For Sale', 'For Trade', 'For Sale or Trade', 'Sold'] },
];

// Enters/exits multi-select mode (the checkbox-driven bulk actions bar).
function setSelectMode(on) {
  selectMode = on;
  if (!on) selectedIds.clear();
  if (on) setListEdit(false);
  document.body.classList.toggle('select-mode', on);
  const btn = $('#selectBtn');
  if (btn) { btn.classList.toggle('active', on); btn.setAttribute('aria-pressed', String(on)); }
  renderSelectionBar();
  render();
}
// Adds/removes one yoyo from the bulk-selection set and updates its checkbox
// in place (cheaper than a full re-render).
function toggleSelect(id) {
  if (selectedIds.has(id)) selectedIds.delete(id); else selectedIds.add(id);
  document.querySelectorAll(`.card[data-id="${id}"], tr[data-id="${id}"]`).forEach((el) => el.classList.toggle('selected', selectedIds.has(id)));
  document.querySelectorAll(`.sel-box[data-sel="${id}"]`).forEach((el) => el.classList.toggle('checked', selectedIds.has(id)));
  renderSelectionBar();
}
// Boxes are always visible; clicking one selects the item, entering select mode
// on the first pick so the action bar appears. We flip the flag in place rather
// than calling setSelectMode() — that does a full grid re-render, which is both
// unnecessary (boxes already show) and was dropping clicks mid-interaction.
function wireSelBox(box) {
  box.addEventListener('click', (e) => {
    e.stopPropagation();
    if (!selectMode) {
      if (listEditMode) setListEdit(false); // the two modes are mutually exclusive
      selectMode = true;
      document.body.classList.add('select-mode');
      const btn = $('#selectBtn');
      if (btn) { btn.classList.add('active'); btn.setAttribute('aria-pressed', 'true'); }
    }
    toggleSelect(Number(box.dataset.sel));
  });
}
// Renders (or removes) the floating bulk-actions bar shown while selectMode is on.
function renderSelectionBar() {
  let bar = $('#selectionBar');
  if (!selectMode) { if (bar) bar.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'selectionBar'; bar.className = 'selection-bar'; document.body.appendChild(bar); }
  const n = selectedIds.size;
  bar.innerHTML =
    `<span class="sel-count">${n} selected</span>` +
    `<button class="btn btn-ghost btn-sm" data-act="all">Select all</button>` +
    `<button class="btn btn-ghost btn-sm" data-act="none" ${n ? '' : 'disabled'}>Clear</button>` +
    `<span class="spacer"></span>` +
    `<button class="btn btn-ghost btn-sm" data-act="thrown" ${n ? '' : 'disabled'} title="Mark every selected yoyo as thrown today">Used today</button>` +
    `<button class="btn btn-primary btn-sm" data-act="edit" ${n ? '' : 'disabled'}>Edit fields…</button>` +
    `<button class="btn btn-ghost btn-sm" data-act="compare" ${n >= 2 && n <= COMPARE_MAX ? '' : 'disabled'} title="Compare 2 to ${COMPARE_MAX} yoyos side by side">Compare</button>` +
    `<button class="btn btn-ghost btn-sm" data-act="dup" ${n ? '' : 'disabled'}>Duplicate</button>` +
    `<button class="btn btn-danger btn-sm" data-act="del" ${n ? '' : 'disabled'}>Delete</button>` +
    `<button class="btn btn-ghost btn-sm" data-act="done">Done</button>`;
  bar.querySelector('[data-act="all"]').onclick = () => { filteredYoyos().forEach((y) => selectedIds.add(y.id)); render(); renderSelectionBar(); };
  bar.querySelector('[data-act="none"]').onclick = () => { selectedIds.clear(); render(); renderSelectionBar(); };
  bar.querySelector('[data-act="thrown"]').onclick = bulkUsedToday;
  bar.querySelector('[data-act="edit"]').onclick = openBulkEdit;
  bar.querySelector('[data-act="compare"]').onclick = () => openCompare([...selectedIds]);
  bar.querySelector('[data-act="dup"]').onclick = bulkDuplicate;
  bar.querySelector('[data-act="del"]').onclick = bulkDelete;
  bar.querySelector('[data-act="done"]').onclick = () => setSelectMode(false);
}

// ---- Side-by-side comparison ----
const COMPARE_MAX = 4;
const COMPARE_GROUPS = [
  ['Specs', DETAIL_GROUPS.find(([title]) => title === 'Specs')[1]],
  ['Overview', [...DETAIL_GROUPS.find(([title]) => title === 'Overview')[1], 'in_hand', 'retired']],
  ...DETAIL_GROUPS.filter(([title]) => title === 'Edition & Finish'),
  ['Pricing', ['retail', 'paid', 'percent_off', 'market_value']],
  ...DETAIL_GROUPS.filter(([title]) => title === 'Sale' || title === 'Acquisition'),
];
// [{ title, rows: [{ label, cells, differs }] }], leaving out fields that none
// of them has. A field only some of them have counts as a difference.
function compareRows(items, isOwner, defs) {
  const row = (label, cells) => {
    const same = cells.map((c) => c.trim().toLowerCase().replace(/\s+/g, ' '));
    return { label, cells, differs: same.some((c) => c !== same[0]) };
  };
  const yesNo = (v) => (v ? 'Yes' : 'No');
  const groups = COMPARE_GROUPS.map(([title, keys]) => ({
    title,
    rows: keys.filter((k) => isOwner || !SENSITIVE.has(k)).map((k) => row(FIELD_BY_KEY[k].label, items.map((y) =>
      (k === 'in_hand' || k === 'retired' ? yesNo(y[k]) : String(fmtField(k, y[k])))))),
  }));
  groups.push({
    title: 'More',
    rows: defs.map((d) => row(d.label, items.map((y) => {
      const v = y.custom?.[d.key];
      return d.type === 'boolean' ? yesNo(v) : String(v ?? '');
    }))),
  });
  return groups.map((g) => ({ ...g, rows: g.rows.filter((r) => r.cells.some(Boolean)) })).filter((g) => g.rows.length);
}
function compareHTML(items, groups) {
  const heads = items.map((y) => {
    const p = y.photos[0];
    return `<th scope="col"><span class="cmp-thumb">${p ? `<img src="${esc(p.thumbUrl || p.url)}" alt="" data-fallback="${esc(p.url)}" />` : ''}</span>` +
      `<span class="cmp-brand">${esc(y.brand)}</span><span class="cmp-model">${esc(y.model || y.brand)}</span></th>`;
  }).join('');
  const body = groups.map((g) =>
    `<tbody><tr class="cmp-group"><th scope="colgroup" colspan="${items.length + 1}"><span>${esc(g.title)}</span></th></tr>` +
    g.rows.map((r) => `<tr class="${r.differs ? 'differs' : 'same'}"><th scope="row">${esc(r.label)}${r.differs ? '<span class="sr-only"> (differs)</span>' : ''}</th>` +
      r.cells.map((c) => `<td>${c ? esc(c) : '<span class="cmp-none" aria-label="not recorded">–</span>'}</td>`).join('') + '</tr>').join('') +
    '</tbody>').join('');
  return `<label class="switch cmp-only"><input type="checkbox" /><span class="track"></span><span class="switch-label">Only show differences</span></label>
    <div class="cmp-scroll" tabindex="0" role="region" aria-label="Comparison table"><table class="cmp-table"><thead><tr><td></td>${heads}</tr></thead>${body}</table></div>`;
}
function openCompare(ids) {
  const items = ids.map((id) => yoyos.find((y) => y.id === id)).filter(Boolean);
  if (items.length < 2 || items.length > COMPARE_MAX) { toast(`Select 2 to ${COMPARE_MAX} yoyos to compare.`, 'error'); return; }
  const body = document.createElement('div');
  body.className = 'cmp-body';
  body.innerHTML = compareHTML(items, compareRows(items, isOwnerState, customDefs));
  body.querySelector('.cmp-only input').addEventListener('change', (e) => body.classList.toggle('only-differs', e.target.checked));
  // A group with nothing different has only its heading left: hide that as well.
  body.querySelectorAll('tbody').forEach((g) => g.classList.toggle('all-same', !g.querySelector('.differs')));
  openDialog({ title: `Compare ${items.length} yoyos`, body, className: 'cmp-card' });
}
// Duplicates every selected yoyo (all fields except identity/derived ones;
// photos aren't copied), tagging each copy's model with "(copy)".
async function bulkDuplicate() {
  const ids = selectedShownIds();
  if (!ids.length) return;
  if (demoGuard()) return;
  let ok = 0, fail = 0;
  for (const id of ids) {
    const y = yoyos.find((x) => x.id === id);
    if (!y) { fail++; continue; }
    // Copy every field except identity/derived ones; photos are per-yoyo files
    // and don't carry over. Tag the model so the copy is easy to spot.
    //
    // uuid is dropped explicitly. The server mints a fresh one on POST and
    // ignores whatever arrives, so this is belt-and-braces — but a duplicate
    // that carries the original's uuid is exactly the payload that would break
    // the unique index and every client keyed on that id, and it should not be
    // travelling at all.
    const { id: _id, uuid, created_at, updated_at, percent_off, photos, ...copy } = y;
    copy.model = `${(y.model || '').trim()} (copy)`.trim();
    try {
      await api('/api/yoyos', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(copy),
      });
      ok++;
    } catch { fail++; }
  }
  setSelectMode(false);
  await loadAll();
  toast(`Duplicated ${ok} yoyo${ok === 1 ? '' : 's'}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'ok');
}
// Deletes every selected yoyo, after one confirm dialog for the whole batch.
// What's selected AND still shown in the Collection (see the sale bar's shown()).
function selectedShownIds() {
  const v = new Set(filteredYoyos().map((y) => y.id));
  return [...selectedIds].filter((id) => v.has(id));
}
async function bulkDelete() {
  const ids = selectedShownIds();
  if (!ids.length) return;
  if (demoGuard()) return;
  if (!await confirmDelete(ids)) return;
  const r = await deleteYoyos(ids);
  setSelectMode(false);
  await loadAll();
  deletedToast(r);
}
// Opens the "Edit N yoyos" dialog (BULK_FIELDS only) — every control defaults
// to "No change" so the apply step only touches fields the user actually set.
function openBulkEdit() {
  // Count what the edit will actually touch: selected AND still shown.
  const shownCount = selectedShownIds().length;
  if (!shownCount) return;
  if (demoGuard()) return;
  const rows = BULK_FIELDS.map((f) => {
    let control;
    if (f.type === 'bool') {
      control = `<select data-be="${f.key}" data-type="bool"><option value="">No change</option><option value="1">Yes</option><option value="0">No</option></select>`;
    } else {
      const opts = optionsFor(f.key, f.seeds).map((o) => `<option value="${esc(o)}">${esc(o)}</option>`).join('');
      control = `<select data-be="${f.key}" data-type="select"><option value="">No change</option><option value="__clear__">— Clear —</option>${opts}</select>`;
    }
    return `<div class="be-row"><label>${esc(f.label)}</label>${control}</div>`;
  }).join('');
  const overlay = document.createElement('div');
  overlay.className = 'modal';
  const card = document.createElement('div');
  card.className = 'modal-card modal-sm';
  card.innerHTML =
    `<div class="modal-head"><h2>Edit ${shownCount} yoyo${shownCount === 1 ? '' : 's'}</h2></div>` +
    `<div class="form"><div class="form-section"><div class="be-grid">${rows}</div>` +
    `<p class="hint">Only fields you change are applied; the rest are left as-is.</p></div></div>` +
    `<div class="modal-foot"><span class="spacer"></span><button class="btn btn-ghost" data-act="cancel">Cancel</button><button class="btn btn-primary" data-act="apply">Apply</button></div>`;
  const bd = document.createElement('div'); bd.className = 'modal-backdrop';
  overlay.appendChild(bd); overlay.appendChild(card); document.body.appendChild(overlay);
  const close = () => overlay.remove();
  bd.onclick = close;
  card.querySelector('[data-act="cancel"]').onclick = close;
  card.querySelector('[data-act="apply"]').onclick = async () => {
    const changes = {};
    card.querySelectorAll('[data-be]').forEach((sel) => {
      if (sel.value === '') return;
      const k = sel.dataset.be;
      if (sel.dataset.type === 'bool') changes[k] = sel.value === '1';
      else changes[k] = sel.value === '__clear__' ? '' : sel.value;
    });
    if (!Object.keys(changes).length) { toast('Choose at least one field to change.', 'error'); return; }
    close();
    const ids = selectedShownIds();
    let ok = 0, fail = 0;
    for (const id of ids) { try { await patchYoyo(id, changes); ok++; } catch { fail++; } }
    setSelectMode(false);
    await loadAll();
    toast(`Updated ${ok} yoyo${ok === 1 ? '' : 's'}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'ok');
  };
}

// ============================================================
//  Smart views (saved filter sets, persisted per browser)
// ============================================================
// Deep-copies the current filter criteria (excluding sort) — the filter half
// of a Collection saved view's captured state.
function filterSnapshot() {
  const { sort, sortDir, ...rest } = filters; // sort is captured separately
  return JSON.parse(JSON.stringify(rest));
}
// Apply a Collection saved view (tolerates the legacy filters-only shape).
function applySmartView(v) {
  LEDGER_PAGES.collection.apply(v.state || { filters: v.filters });
}
// The "＋ Save view" chip button — saves the current Collection layout+filters.
async function saveCurrentAsView() {
  await saveCurrentLedgerView('collection');
}
function deleteSmartView(i) {
  savedViews.collection.splice(i, 1);
  saveSavedViews();
  renderSmartViews();
  buildViewsPanel('collection');
}
// The sidebar's saved-views list for Collection (owner-only, hidden when
// empty) — mirrors the toolbar Views ▾ so both stay in sync.
function renderSmartViews() {
  buildViewsPanel('collection');   // keep the toolbar popover current
  const wrap = $('#smartViews');
  if (!wrap) return;
  const list = savedViews.collection;
  wrap.classList.toggle('hidden', !(canEditState && list.length));
  wrap.innerHTML = '<div class="nav-section">Saved Views</div>' + list.map((v, i) =>
    `<div class="sv-item"><button class="nav-item sv-apply" data-sv="${i}"><svg class="nav-icon" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"><path d="M2 3.5h12l-4.6 5.2v4.3l-2.8 1.5V8.7z"/></svg><span>${esc(v.name)}</span></button><button class="sv-del" data-svdel="${i}" title="Delete view">✕</button></div>`
  ).join('');
  wrap.querySelectorAll('[data-sv]').forEach((b) => b.addEventListener('click', () => applySmartView(list[Number(b.dataset.sv)])));
  wrap.querySelectorAll('[data-svdel]').forEach((b) => b.addEventListener('click', (e) => { e.stopPropagation(); deleteSmartView(Number(b.dataset.svdel)); }));
}

// Promise-based text prompt dialog (styled, replaces native prompt()).
function promptDialog({ title = '', placeholder = '', confirmText = 'Save', value = '' } = {}) {
  return new Promise((resolve) => {
    const overlay = document.createElement('div');
    overlay.className = 'modal confirm-modal';
    const opener = document.activeElement;
    const card = document.createElement('div');
    card.className = 'modal-card modal-confirm';
    card.innerHTML =
      `<div class="confirm-body"><h2></h2><input type="text" class="prompt-input" /></div>` +
      `<div class="modal-foot"><span class="spacer"></span><button class="btn btn-ghost" data-act="cancel">Cancel</button><button class="btn btn-primary" data-act="ok"></button></div>`;
    card.querySelector('h2').textContent = title;
    const input = card.querySelector('.prompt-input');
    input.placeholder = placeholder; input.value = value;
    card.querySelector('[data-act="ok"]').textContent = confirmText;
    const bd = document.createElement('div'); bd.className = 'modal-backdrop';
    overlay.appendChild(bd); overlay.appendChild(card); document.body.appendChild(overlay);
    const close = (val) => { overlay.remove(); document.removeEventListener('keydown', onKey, true); focusIfVisible(opener); resolve(val); };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(null); }
      // Enter does what the focused button says: on Cancel it cancels.
      else if (e.key === 'Enter') {
        e.preventDefault();
        close(document.activeElement === card.querySelector('[data-act="cancel"]') ? null : (input.value.trim() || null));
      }
    };
    document.addEventListener('keydown', onKey, true);
    bd.onclick = () => close(null);
    card.querySelector('[data-act="cancel"]').onclick = () => close(null);
    card.querySelector('[data-act="ok"]').onclick = () => close(input.value.trim() || null);
    input.focus();
  });
}

// ============================================================
//  Inline cell editing (list view edit mode)
// ============================================================
let listEditMode = false;
const INLINE_SELECTS = {
  composition: ['BI', 'MN', 'TRI'],
  condition: ['MiB', 'NMTBS', 'Used', 'Beat'],
  bearing_size: ['Size C', 'Size D'],
  sale_status: ['Not listed', 'For Sale', 'For Trade', 'For Sale or Trade', 'Sold'],
};
// Toggles list-view inline cell editing (mutually exclusive with select mode).
function setListEdit(on) {
  listEditMode = on;
  if (on) setSelectMode(false);
  document.body.classList.toggle('list-edit', on);
  const btn = $('#listEditBtn');
  if (btn) { btn.classList.toggle('active', on); btn.setAttribute('aria-pressed', String(on)); }
  render();
}
// Built-in fields safe to edit inline in the list view (no photos or custom
// fields — those need the full edit form).
function editableKeys() {
  return new Set(['brand', 'model', 'color', 'body_material', 'composition', 'condition',
    'bearing_size', 'response_type', 'release_date', 'tracking', 'eta',
    'retail', 'paid', 'weight_g', 'diameter_mm', 'width_mm', 'gap_mm',
    'in_hand', 'favorite', 'retired']);
}
// Commit one cell WITHOUT a full reload — update local state + re-render in place
// so editing stays snappy and you don't lose your spot. Returns when done.
async function commitCell(id, key, raw) {
  try {
    const updated = await patchYoyo(id, { [key]: raw });
    const idx = yoyos.findIndex((y) => y.id === id);
    if (idx >= 0 && updated) yoyos[idx] = updated;
    refreshCurrentView();
  } catch (err) { toast(err.message, 'error'); refreshCurrentView(); }
}
// After a commit + re-render, move the editor to the next/prev editable cell in the row.
function focusAdjacentCell(id, key, dir) {
  const tr = document.querySelector(`tr[data-id="${id}"]`);
  if (!tr) return;
  const cells = [...tr.querySelectorAll('td[data-edit]')];
  const idx = cells.findIndex((c) => c.dataset.edit === key);
  const target = cells[idx + dir];
  if (target) startCellEdit(target, id, target.dataset.edit);
}
const BOOL_KEYS = new Set(['in_hand', 'favorite', 'retired']);
// Swaps a table cell's static text for an input/select, wires Enter/Escape/Tab
// (Tab commits and moves to the next editable cell) and blur-to-save.
function startCellEdit(td, id, key) {
  if (td.querySelector('input, select')) return;
  if (demoGuard()) return;
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  if (BOOL_KEYS.has(key)) { commitCell(id, key, !y[key]); return; } // boolean → toggle
  const cur = y[key] == null ? '' : y[key];
  let editor;
  if (INLINE_SELECTS[key]) {
    editor = document.createElement('select');
    editor.innerHTML = '<option value=""></option>' +
      [...new Set([...INLINE_SELECTS[key], ...yoyos.map((v) => v[key]).filter(Boolean)])]
        .map((o) => `<option value="${esc(o)}" ${String(o) === String(cur) ? 'selected' : ''}>${esc(o)}</option>`).join('');
  } else {
    editor = document.createElement('input');
    editor.type = NUMERIC_KEYS.has(key) || FIELD_BY_KEY[key]?.num ? 'number' : 'text';
    editor.value = cur;
  }
  editor.className = 'cell-editor';
  td.innerHTML = '';
  td.appendChild(editor);
  editor.focus();
  if (editor.select) editor.select();
  let done = false;
  const finish = (save, moveDir = 0) => {
    if (done) return; done = true;
    const go = () => { if (moveDir) focusAdjacentCell(id, key, moveDir); };
    if (save && String(editor.value) !== String(cur)) commitCell(id, key, editor.value).then(go);
    else { render(); go(); } // unchanged or cancelled — restore, then maybe move
  };
  editor.addEventListener('blur', () => finish(true));
  editor.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    else if (e.key === 'Tab') { e.preventDefault(); finish(true, e.shiftKey ? -1 : 1); }
  });
}

// ---- Shared little helpers for Arrivals / Insights ----
function trimNum(d) { d = Number(d); return d === Math.round(d) ? String(Math.round(d)) : String(d); }
// Small thumbnail (or a blank placeholder) for a yoyo, used in Arrivals/Insights rows.
function thumbHTML(y, cls) {
  const p = (y.photos && y.photos[0]) ? y.photos[0] : null;
  if (p) return `<img class="${cls}" src="${esc(p.thumbUrl || p.url)}" alt="" loading="lazy" data-fallback="${esc(p.url)}">`;
  return `<div class="${cls}"></div>`;
}
// Simple horizontal bar chart (used on Insights) from [{ name, value, display, filt }].
// A row with `filt` (an applyQuickFilter spec) is a button that filters Collection.
function barChart(rows, color) {
  if (!rows.length) return '';
  const max = Math.max(...rows.map((r) => r.value)) || 1;
  // The bar colour rides on a --bc custom property so each design language
  // decides how to render it (Classic paints a leading-edge sheen gradient +
  // gloss; Precision paints a flat ticked bar). data-w carries the final width
  // so animateBars() can grow it in on entry while the markup stays correct.
  return `<div class="barchart">` + rows.map((r) => {
    const w = Math.max(2, r.value / max * 100).toFixed(1);
    const link = r.filt ? ` data-filt="${esc(r.filt)}" role="button" tabindex="0" aria-label="${esc(r.name)}: ${esc(r.display)}. Show in Collection"` : '';
    return `<div class="bar-row"${link}><span class="bar-name" title="${esc(r.name)}">${esc(r.name)}</span>` +
      `<div class="bar-track"><div class="bar-fill" data-w="${w}" style="width:${w}%;--bc:${color}"></div></div>` +
      `<span class="bar-val">${esc(r.display)}</span></div>`;
  }).join('') + `</div>`;
}

// A crafted SVG donut for small categorical breakdowns (composition). Segments
// are stroke-dashed arcs on concentric circles; the hole shows the total. Colours
// ride CSS custom props so both design languages theme it. rows: [{name, value,
// display, color}].
function donutSVG(rows) {
  const live = rows.filter((r) => r.value > 0);
  const total = live.reduce((a, r) => a + r.value, 0) || 1;
  const R = 42, C = 2 * Math.PI * R, GAP = 2.5;
  let acc = 0;
  const segs = live.map((r) => {
    const frac = r.value / total;
    const len = Math.max(0.5, frac * C - GAP);
    const off = -acc * C;
    acc += frac;
    return `<circle cx="60" cy="60" r="${R}" fill="none" stroke="${r.color}" stroke-width="15" ` +
      `stroke-dasharray="${len.toFixed(2)} ${(C - len).toFixed(2)}" stroke-dashoffset="${off.toFixed(2)}" ` +
      `transform="rotate(-90 60 60)"/>`;
  }).join('');
  const legend = live.map((r) =>
    `<div class="dleg-row"><span class="dleg-dot" style="background:${r.color}"></span>` +
    `<span class="dleg-name">${esc(r.name)}</span>` +
    `<span class="dleg-val">${esc(r.display)} · ${Math.round(r.value / total * 100)}%</span></div>`).join('');
  const aria = live.map((r) => `${r.name} ${r.display}`).join(', ');
  return `<div class="donut"><svg viewBox="0 0 120 120" class="donut-svg" role="img" aria-label="${esc(aria)}">` +
    `<circle cx="60" cy="60" r="42" fill="none" class="donut-bg" stroke-width="15"/>${segs}` +
    `<text x="60" y="57" class="donut-total" text-anchor="middle">${total}</text>` +
    `<text x="60" y="73" class="donut-cap" text-anchor="middle">TOTAL</text></svg>` +
    `<div class="donut-legend">${legend}</div></div>`;
}

// A vertical distribution histogram (HTML/CSS bars, so it stays responsive and
// picks up the design-language tick styling). buckets: [{label, count}].
function histogramSVG(buckets, color) {
  const max = Math.max(...buckets.map((b) => b.count), 1);
  const cols = buckets.map((b) =>
    `<div class="histo-col"><div class="histo-track">` +
    `<div class="histo-bar" data-h="${(b.count / max * 100).toFixed(1)}" style="height:${(b.count / max * 100).toFixed(1)}%;--bc:${color}">` +
    `<span class="histo-count">${b.count || ''}</span></div></div>` +
    `<span class="histo-x">${esc(b.label)}</span></div>`).join('');
  return `<div class="histo"><div class="histo-bars">${cols}</div></div>`;
}

// Bucket the owned collection into price bands (by retail; the shape of a
// collection by price is one of the more telling views of a collector).
function priceBuckets(owned) {
  const bands = [
    { label: '<$50', lo: 0, hi: 50 },
    { label: '$50–99', lo: 50, hi: 100 },
    { label: '$100–149', lo: 100, hi: 150 },
    { label: '$150–199', lo: 150, hi: 200 },
    { label: '$200+', lo: 200, hi: Infinity },
  ].map((b) => ({ ...b, count: 0 }));
  for (const y of owned) {
    const v = y.retail != null ? y.retail : y.paid;
    if (v == null) continue;
    const band = bands.find((b) => v >= b.lo && v < b.hi);
    if (band) band.count++;
  }
  return bands.map((b) => ({ label: b.label, count: b.count }));
}

// ============================================================
//  Arrivals (calendar of incoming on-order yoyos) — admin only
// ============================================================
let calMonth = firstOfMonth(new Date());
let calSelected = null;
function firstOfMonth(d) { return new Date(d.getFullYear(), d.getMonth(), 1); }
function sameDay(a, b) { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
// ---- Calendar days ----
// Day fields (purchase_date, sold_date, eta) are local calendar days stored as
// "YYYY-MM-DD" — produced here from the user's clock, never sliced off a UTC
// instant (toISOString() gives tomorrow's date to anyone in the Americas after
// ~5pm). Instants (created_at, updated_at, sale_listed_at) stay UTC. Same rules
// as the server's dates.js.

// Today (or `d`) as a local "YYYY-MM-DD".
function localDay(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}
// A local-midnight Date for (y, m, d), or null if that day doesn't exist —
// new Date() would silently roll 2026-14-06 over into March 2027.
function realDay(y, m, d) {
  const t = new Date(y, m - 1, d);
  return t.getFullYear() === y && t.getMonth() === m - 1 && t.getDate() === d ? t : null;
}
// Parses a stored day (ISO "YYYY-MM-DD", "M/D/YYYY", or dated free text that
// Date() can handle) into a local midnight Date, or null if unparseable. a/b/yyyy reads
// as month/day unless a > 12, which can only be day/month.
function parseDay(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  let m;
  if ((m = t.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) return realDay(+m[1], +m[2], +m[3]);
  if ((m = t.match(/^(\d{1,2})[\/.-](\d{1,2})[\/.-](\d{2}|\d{4})$/))) {
    let yr = +m[3]; if (m[3].length === 2) yr += 2000;
    const [a, b] = [+m[1], +m[2]];
    return a > 12 ? realDay(yr, b, a) : realDay(yr, a, b);
  }
  // Free text ("Sep 30, 2026") only counts if it names a day of the month —
  // Date() reads "Spring 2024" or "March 2024" as the 1st, and the edit form
  // would then save that invented day over the original text.
  if (!/(^|\D)\d{1,2}(\D|$)/.test(t)) return null;
  const d = new Date(t);
  return isNaN(d) ? null : new Date(d.getFullYear(), d.getMonth(), d.getDate());
}
// Format any stored day (free-text or ISO) to YYYY-MM-DD for an <input type="date">.
function toDateInputValue(s) {
  const d = parseDay(s);
  return d ? localDay(d) : '';
}
// Whole calendar days from today to `d` (negative = past). Counted on dates,
// not elapsed milliseconds, so DST and the time of day can't shift it.
function daysFromToday(d) {
  const now = new Date();
  return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) -
    Date.UTC(now.getFullYear(), now.getMonth(), now.getDate())) / 86400000);
}
// Chronological compare of two stored days for a ledger sort. Blank or
// unparseable days sort last in either direction, so `flip` is applied here.
const DAY_KEYS = new Set(['purchase_date', 'sold_date', 'eta']);
function cmpDays(a, b, flip) {
  const x = parseDay(a), y = parseDay(b);
  if (!x || !y) return (x ? 0 : 1) - (y ? 0 : 1);
  return (x - y) * flip;
}
// "Arrives in 3 days" / "Was due 2 days ago" style label for an arrival date.
function relativeETA(d) {
  const days = daysFromToday(d);
  if (days === 0) return 'Arrives today';
  if (days === 1) return 'Arrives tomorrow';
  if (days > 1) return `Arrives in ${days} days`;
  if (days === -1) return 'Was due yesterday';
  return `Was due ${-days} days ago`;
}
// Groups on-order yoyos (in_hand = false) with a parseable ETA by calendar
// day, sorted earliest first — the data the Arrivals calendar dots are drawn from.
function arrivalGroups() {
  const map = new Map();
  for (const y of yoyos) {
    if (!isOnOrder(y)) continue;
    const d = parseDay(y.eta);
    if (!d) continue;
    const key = d.getTime();
    if (!map.has(key)) map.set(key, { day: d, items: [] });
    map.get(key).items.push(y);
  }
  return [...map.values()].sort((a, b) => a.day - b.day);
}
// One row in the Arrivals list: thumbnail, editable tracking/ETA inputs, an
// optional "Query ETA" button, and a "mark as arrived" action.
function arrivalRow(y, sub) {
  const queryBtn = trackingEnabledState
    ? `<button class="btn btn-ghost btn-sm arr-query" data-track-query="${y.id}" title="Look up ETA from the carrier">${SVG.box}<span>Query ETA</span></button>`
    : '';
  const trackURL = carrierTrackingURL(y.tracking);
  const trackLink = trackURL
    ? `<a class="btn btn-ghost btn-sm" href="${esc(trackURL)}" target="_blank" rel="noopener" title="Open this tracking number on the carrier's site">${SVG.external}<span>Track</span></a>`
    : '';
  return `<div class="arrival-row" data-arr="${y.id}">${thumbHTML(y, 'arrival-thumb')}` +
    `<div class="arrival-main">` +
      `<div class="arrival-name">${esc(y.brand)} ${esc(y.model)}</div>` +
      `<div class="arrival-sub">${esc(sub)}</div>` +
      `<div class="arrival-edit">` +
        (y.tracking ? `<span class="arr-track-text">${esc(y.tracking)}</span>` : '') +
        `<input class="arr-field arr-track" data-track-input="${y.id}" value="${esc(y.tracking || '')}" placeholder="Tracking number" />` +
        `<input class="arr-field arr-eta" type="date" data-eta-input="${y.id}" value="${toDateInputValue(y.eta)}" />` +
        queryBtn +
        trackLink +
      `</div>` +
    `</div>` +
    `<button class="arrival-mark" data-arrived="${y.id}" title="Mark as in hand">${SVG.check}<span>Arrived</span></button></div>`;
}
// Look up a yoyo's ETA from the carrier (UPS/USPS/FedEx) using its tracking number.
async function queryTracking(id, btn) {
  const y = yoyos.find((x) => x.id === id);
  const tn = (y?.tracking || '').trim();
  if (!tn) { toast('Add a tracking number first.', 'error'); return; }
  const orig = btn.innerHTML;
  btn.disabled = true; btn.textContent = 'Querying…';
  try {
    const r = await api('/api/track', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ tracking: tn }),
    });
    if (r.eta) {
      await patchYoyo(id, { eta: r.eta });
      await loadAll(); // re-renders Arrivals so the row lands on the new date
      toast(`${(r.carrier || 'Carrier').toUpperCase()}: arrives ${r.eta}${r.delivered ? ' (delivered)' : ''}.`, 'ok');
    } else {
      btn.disabled = false; btn.innerHTML = orig;
      toast(`No ETA available yet${r.status ? ` — ${r.status}` : ''}.`);
    }
  } catch (err) {
    btn.disabled = false; btn.innerHTML = orig;
    toast(err.message || 'Tracking lookup failed.', 'error');
  }
}
// ---- Arrivals: Calendar (default) + a configurable Table, at parity with the
// other ledgers. Table defaults lead with the shipment-tracking essentials. ----
const ARRIVALS_DEFAULT_FIELDS = ['eta', 'arrives_in', 'tracking', 'seller', 'paid'];
let arrivalsView = loadArrivalsView();
function loadArrivalsView() {
  const defaults = { mode: 'calendar', sort: 'arrives_in', sortDir: 'asc', fields: ARRIVALS_DEFAULT_FIELDS.slice() };
  try {
    const v = { ...defaults, ...JSON.parse(localStorage.getItem('yoyoArrivalsView') || '{}') };
    if (!Array.isArray(v.fields) || !v.fields.length) v.fields = ARRIVALS_DEFAULT_FIELDS.slice();
    return v;
  } catch { return defaults; }
}
function saveArrivalsView() { try { localStorage.setItem('yoyoArrivalsView', JSON.stringify(arrivalsView)); } catch { /* ignore */ } }
function arrivalsFieldChoices() {
  return [{ key: 'arrives_in', label: 'Arrives in', synthetic: true }, ...ALL_FIELDS];
}
function arrivalsColumns() {
  const byKey = Object.fromEntries(arrivalsFieldChoices().map((c) => [c.key, c]));
  return arrivalsView.fields.map((k) => byKey[k]).filter(Boolean);
}
const cmpNum = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
function arrivalsFilteredSorted() {
  const items = yoyos.filter(isOnOrder);
  const key = arrivalsView.sort;
  const numeric = FIELD_BY_KEY[key]?.num || NUMERIC_KEYS.has(key);
  const flip = arrivalsView.sortDir === 'desc' ? -1 : 1;
  const etaTime = (y) => { const d = parseDay(y.eta); return d ? d.getTime() : Infinity; };
  items.sort((a, b) => {
    let r;
    if (DAY_KEYS.has(key)) { if ((r = cmpDays(valueOf(a, key), valueOf(b, key), flip))) return r; }
    else if (key === 'arrives_in') r = cmpNum(etaTime(a), etaTime(b));
    else if (numeric) r = cmpNum(valueOf(a, key) ?? -Infinity, valueOf(b, key) ?? -Infinity);
    else r = String(valueOf(a, key) ?? '').localeCompare(String(valueOf(b, key) ?? ''));
    if (r === 0) r = cmpNum(etaTime(a), etaTime(b));   // soonest-arriving tiebreak
    return r * flip;
  });
  return items;
}
function arrivalsCellHTML(y, c) {
  if (c.key === 'arrives_in') {
    const d = parseDay(y.eta);
    return `<td>${d ? esc(relativeETA(d)) : '<span class="muted-sm">No date</span>'}</td>`;
  }
  if (c.key === 'eta') {
    const d = parseDay(y.eta);
    return `<td>${d ? esc(d.toLocaleDateString()) : '—'}</td>`;
  }
  if (c.key === 'tracking') {
    const url = carrierTrackingURL(y.tracking);
    const inner = y.tracking
      ? (url ? `<a href="${esc(url)}" target="_blank" rel="noopener" data-stop-propagation>${esc(y.tracking)}</a>` : esc(y.tracking))
      : '—';
    return `<td>${inner}</td>`;
  }
  return `<td class="${c.num ? 'num' : ''}">${esc(fmtField(c.key, valueOf(y, c.key)))}</td>`;
}
function arrivalsTableHTML(items) {
  const cols = arrivalsColumns();
  const arrow = (key) => (arrivalsView.sort === key ? (arrivalsView.sortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const th = (key, label, extra = '') => `<th class="sortable ${extra} ${arrivalsView.sort === key ? 'sorted' : ''}" data-arr-sort="${key}">${esc(label)}${arrow(key)}</th>`;
  const thCol = (c) => `<th class="sortable col-th ${c.num ? 'num' : ''} ${arrivalsView.sort === c.key ? 'sorted' : ''}" data-arr-sort="${c.key}" data-colkey="${c.key}">${esc(c.label)}${arrow(c.key)}</th>`;
  const head = '<th class="col-photo"></th>' + th('brand', 'Brand') + th('model', 'Model') + cols.map(thCol).join('') + '<th></th>';
  const rows = items.map((y) => {
    const queryBtn = trackingEnabledState
      ? `<button type="button" class="btn btn-ghost btn-sm arr-query" data-track-query="${y.id}" title="Look up ETA from the carrier">${SVG.box}<span>Query</span></button>` : '';
    return `<tr data-id="${y.id}">
        ${`<td class="col-photo">${thumbHTML(y, 'row-thumb')}</td>`}
        <td>${esc(y.brand)}</td><td>${esc(y.model)}</td>
        ${cols.map((c) => arrivalsCellHTML(y, c)).join('')}
        <td class="arr-actions">${queryBtn}<button type="button" class="btn btn-ghost btn-sm" data-arrived="${y.id}" title="Mark as in hand">${SVG.check}<span>Arrived</span></button></td>
      </tr>`;
  }).join('');
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
function buildArrivalsFieldsPanel() {
  buildColumnPanel($('#arrivalsFieldsPanel'), {
    fields: arrivalsView.fields,
    choices: arrivalsFieldChoices(),
    defaults: ARRIVALS_DEFAULT_FIELDS,
    onChange: (next) => { arrivalsView.fields = next; saveArrivalsView(); renderArrivals(); },
  });
}
function arrivalsToolbarHTML() {
  return `<div class="controls ledger-controls">
      <span class="spacer"></span>
      ${ledgerViewsControlHTML('arrivals')}
      <div class="fields-menu ${arrivalsView.mode === 'table' ? '' : 'hidden'}" id="arrivalsFieldsMenu">
        <button id="arrivalsFieldsBtn" class="btn btn-ghost" aria-expanded="false">Fields ▾</button>
        <div id="arrivalsFieldsPanel" class="popover hidden"></div>
      </div>
      <div class="seg" id="arrivalsViewSeg" role="group" aria-label="Arrivals view mode">
        <button type="button" class="seg-btn ${arrivalsView.mode === 'calendar' ? 'active' : ''}" data-arr-view="calendar">Calendar</button>
        <button type="button" class="seg-btn ${arrivalsView.mode === 'table' ? 'active' : ''}" data-arr-view="table">Table</button>
      </div>
    </div>`;
}
// Shared toolbar wiring for both Arrivals modes (view toggle + Fields + Views).
function wireArrivalsToolbar(wrap) {
  wrap.querySelectorAll('#arrivalsViewSeg .seg-btn').forEach((b) => b.addEventListener('click', () => {
    arrivalsView.mode = b.dataset.arrView; saveArrivalsView(); renderArrivals();
  }));
  if (arrivalsView.mode === 'table') {
    buildArrivalsFieldsPanel();
    wirePopoverToggle('#arrivalsFieldsBtn', '#arrivalsFieldsPanel');
  }
  wireLedgerViewsControl('arrivals');
}
// The Arrivals table (on-order yoyos as configurable rows + per-row actions).
function renderArrivalsTable(wrap, toolbar) {
  const items = arrivalsFilteredSorted();
  const intro = items.length
    ? `<p class="arrivals-intro">${items.length} on the way. Sort or choose columns; mark one arrived and it moves onto the shelf.</p>`
    : '<div class="insight-note">Nothing on order right now.</div>';
  wrap.innerHTML = toolbar + intro + (items.length ? arrivalsTableHTML(items) : '');
  wrap.querySelectorAll('tr[data-id]').forEach((el) => el.addEventListener('click', (e) => {
    if (e.target.closest('a, button')) return;
    openDetail(Number(el.dataset.id));
  }));
  wrap.querySelectorAll('[data-arr-sort]').forEach((thEl) => thEl.addEventListener('click', () => {
    const k = thEl.dataset.arrSort;
    if (arrivalsView.sort === k) arrivalsView.sortDir = arrivalsView.sortDir === 'asc' ? 'desc' : 'asc';
    else { arrivalsView.sort = k; arrivalsView.sortDir = 'asc'; }
    saveArrivalsView(); renderArrivals();
  }));
  wireHeaderReorder([...wrap.querySelectorAll('th.col-th')], {
    fields: arrivalsView.fields,
    onChange: (next) => { arrivalsView.fields = next; saveArrivalsView(); renderArrivals(); },
  });
  wrap.querySelectorAll('[data-arrived]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    try { await patchYoyo(Number(b.dataset.arrived), { in_hand: true }); await loadAll(); toast('Marked in hand.', 'ok'); }
    catch (err) { toast(err.message, 'error'); }
  }));
  wrap.querySelectorAll('[data-track-query]').forEach((b) =>
    b.addEventListener('click', (e) => { e.stopPropagation(); queryTracking(Number(b.dataset.trackQuery), b); }));
  wireArrivalsToolbar(wrap);
}
// Renders the Arrivals view: month calendar (with a dot on days that have an
// arrival), plus a list for the selected day or all upcoming arrivals, and a
// separate "no date yet" section.
function renderArrivals() {
  const wrap = $('#viewArrivals');
  if (!isOwnerState) { wrap.innerHTML = `<div class="insight-note">${SVG.lock}<span>Log in to track incoming yoyos.</span></div>`; return; }
  const toolbar = arrivalsToolbarHTML();
  if (arrivalsView.mode === 'table') { renderArrivalsTable(wrap, toolbar); return; }
  const groups = arrivalGroups();
  const monthDays = new Set(groups
    .filter((g) => g.day.getMonth() === calMonth.getMonth() && g.day.getFullYear() === calMonth.getFullYear())
    .map((g) => g.day.getDate()));

  const lead = firstOfMonth(calMonth).getDay();
  const dim = new Date(calMonth.getFullYear(), calMonth.getMonth() + 1, 0).getDate();
  const today = new Date();
  let cells = '';
  for (let i = 0; i < lead; i++) cells += `<div class="cal-day cal-empty"></div>`;
  for (let d = 1; d <= dim; d++) {
    const date = new Date(calMonth.getFullYear(), calMonth.getMonth(), d);
    const cls = [sameDay(date, today) ? 'today' : '', (calSelected && sameDay(date, calSelected)) ? 'selected' : ''].join(' ').trim();
    const dot = monthDays.has(d) ? '<span class="cal-dot"></span>' : '';
    cells += `<button class="cal-day ${cls}" data-day="${d}"><span>${d}</span>${dot}</button>`;
  }
  const weekdays = ['S', 'M', 'T', 'W', 'T', 'F', 'S'].map((w) => `<div class="cal-weekday">${w}</div>`).join('');
  const monthTitle = calMonth.toLocaleDateString(undefined, { month: 'long', year: 'numeric' });

  let listHTML;
  if (calSelected) {
    const g = groups.find((gr) => sameDay(gr.day, calSelected));
    const head = calSelected.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
    listHTML = `<div class="arrivals-block"><h3>${esc(head)}</h3>` +
      (g ? g.items.map((y) => arrivalRow(y, relativeETA(g.day))).join('') : '<p class="hint">No arrivals this day.</p>') + `</div>`;
  } else {
    const start = new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime();
    const upcoming = groups.filter((g) => g.day.getTime() >= start);
    // Still on order but past its ETA: these used to fall out of the list
    // entirely, which is exactly when they need chasing.
    const overdue = groups.filter((g) => g.day.getTime() < start);
    listHTML = (overdue.length
      ? `<div class="arrivals-block"><h3>Overdue</h3>` + overdue.flatMap((g) => g.items.map((y) => arrivalRow(y, relativeETA(g.day)))).join('') + `</div>`
      : '') +
      `<div class="arrivals-block"><h3>Upcoming arrivals</h3>` +
      (upcoming.length ? upcoming.flatMap((g) => g.items.map((y) => arrivalRow(y, relativeETA(g.day)))).join('') : '<p class="hint">Nothing scheduled.</p>') + `</div>`;
  }
  const nd = yoyos.filter((y) => isOnOrder(y) && !parseDay(y.eta));
  const ndHTML = nd.length ? `<div class="arrivals-block"><h3>On order · no date</h3>` + nd.map((y) => arrivalRow(y, 'Awaiting ship date')).join('') + `</div>` : '';

  const onWay = yoyos.filter(isOnOrder).length;
  const intro = onWay
    ? `<p class="arrivals-intro">${onWay} on the way. Edit tracking or an ETA inline; mark one arrived and it moves onto the shelf.</p>`
    : '';
  wrap.innerHTML = toolbar + intro +
    `<div class="arrivals-layout">
      <div class="cal-card">
        <div class="cal-head"><button class="cal-nav" data-cal="-1">‹</button><span class="cal-title">${esc(monthTitle)}</span><button class="cal-nav" data-cal="1">›</button></div>
        <div class="cal-weekdays">${weekdays}</div>
        <div class="cal-grid">${cells}</div>
      </div>
      <div class="arrivals-list">${listHTML}${ndHTML}</div>
    </div>`;

  wrap.querySelectorAll('[data-cal]').forEach((b) => b.addEventListener('click', () => {
    calMonth = new Date(calMonth.getFullYear(), calMonth.getMonth() + Number(b.dataset.cal), 1);
    renderArrivals();
  }));
  wrap.querySelectorAll('[data-day]').forEach((b) => b.addEventListener('click', () => {
    const date = new Date(calMonth.getFullYear(), calMonth.getMonth(), Number(b.dataset.day));
    calSelected = (calSelected && sameDay(calSelected, date)) ? null : date;
    renderArrivals();
  }));
  wrap.querySelectorAll('.arrival-row[data-arr]').forEach((el) => el.addEventListener('click', (e) => {
    if (e.target.closest('[data-arrived]') || e.target.closest('.arrival-edit')) return;
    openDetail(Number(el.dataset.arr));
  }));
  // Inline edit: save tracking on blur (keep memory in sync, no full re-render).
  wrap.querySelectorAll('[data-track-input]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const id = Number(inp.dataset.trackInput);
      const val = inp.value.trim();
      const y = yoyos.find((x) => x.id === id); if (y) y.tracking = val;
      try { await patchYoyo(id, { tracking: val }); }
      catch (err) { toast(err.message, 'error'); }
    });
  });
  // Inline edit: save ETA, then reload so the calendar/groups reflect the new date.
  wrap.querySelectorAll('[data-eta-input]').forEach((inp) => {
    inp.addEventListener('change', async () => {
      const id = Number(inp.dataset.etaInput);
      try { await patchYoyo(id, { eta: inp.value }); await loadAll(); }
      catch (err) { toast(err.message, 'error'); }
    });
  });
  wrap.querySelectorAll('[data-track-query]').forEach((btn) =>
    btn.addEventListener('click', (e) => { e.stopPropagation(); queryTracking(Number(btn.dataset.trackQuery), btn); })
  );
  wrap.querySelectorAll('[data-arrived]').forEach((b) => b.addEventListener('click', async (e) => {
    e.stopPropagation();
    const id = Number(b.dataset.arrived);
    try { await patchYoyo(id, { in_hand: true }); await loadAll(); toast('Marked in hand.', 'ok'); }
    catch (err) { toast(err.message, 'error'); }
  }));
  wireArrivalsToolbar(wrap);
}

// ============================================================
//  Wishlist (yoyos wanted, not owned; private unless shared in Settings)
// ============================================================
function wishlistYoyos() {
  return yoyos.filter(isWishlist).sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0)
    || String(a.brand || '').localeCompare(String(b.brand || '')) || String(a.model || '').localeCompare(String(b.model || '')));
}
// One wanted yoyo, for the owner's Wishlist page and the public "Looking for" list.
function wishCardHTML(y) {
  const sub = [y.color, y.edition].filter(Boolean).map(esc).join(' · ');
  const actions = canEditState ? `<div class="sale-actions">
      <button type="button" class="btn btn-primary btn-sm" data-wish-got="${y.id}">Got it</button>
      <button type="button" class="btn btn-ghost btn-sm" data-wish-ordered="${y.id}">Ordered it</button>
    </div>` : '';
  return `<article class="sale-card" data-id="${y.id}" role="button" tabindex="0" aria-label="${esc(y.brand)} ${esc(y.model)}">
      <div class="sale-photo">${y.photos[0]
        ? `<img src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
        : '<span class="placeholder"></span>'}</div>
      <div class="sale-body">
        <div class="sale-brand">${esc(y.brand)}</div>
        <div class="sale-model">${esc(y.model)}${y.favorite ? ` <span class="card-fav-inline">${SVG.star}</span>` : ''}</div>
        ${sub ? `<div class="sale-sub">${sub}</div>` : ''}
        ${isOwnerState && y.retail != null ? `<div class="sale-price">${money(y.retail)} <span class="sale-or">retail</span></div>` : ''}
        ${actions}
      </div>
    </article>`;
}
function renderWishlist() {
  const wrap = $('#viewWishlist');
  const items = wishlistYoyos();
  const add = canEditState ? '<button type="button" class="btn btn-primary btn-sm" data-wish-add>Add to wishlist</button>' : '';
  const shared = publicWishlist ? 'Visitors see this list on your For Sale page.' : 'Only you can see this list. You can share it in Settings.';
  wrap.innerHTML = `<div class="wish-bar"><p class="sale-intro">${items.length ? `${plural(items.length, 'yoyo')} on the hunt. ` : ''}${shared}</p>${add}</div>`
    + (items.length ? `<div class="sale-grid">${items.map(wishCardHTML).join('')}</div>`
      : '<div class="insight-note">Nothing on your wishlist yet. Add a yoyo you’re after, or open one that’s on order and choose “Move to wishlist”.</div>');
  wrap.querySelector('[data-wish-add]')?.addEventListener('click', () => {
    openAdd();
    form.wishlist.checked = true;
    $('#modalTitle').textContent = 'Add to wishlist';
    $('#saveBtn').textContent = 'Add to wishlist';
    markFormClean(); // the preset isn't the user's own edit
  });
  const ids = items.map((y) => y.id);
  wrap.querySelectorAll('.sale-card[data-id]').forEach((el) => {
    const open = (e) => { if (!e.target.closest('button')) openDetail(Number(el.dataset.id), ids); };
    el.addEventListener('click', open);
    el.addEventListener('keydown', (e) => {
      if ((e.key !== 'Enter' && e.key !== ' ') || e.target !== el) return;
      e.preventDefault(); open(e);
    });
  });
  const wire = (attr, changes, done) => wrap.querySelectorAll(`[data-wish-${attr}]`).forEach((b) => b.addEventListener('click', async () => {
    if (demoGuard()) return;
    b.disabled = true;
    try { await patchYoyo(Number(b.getAttribute(`data-wish-${attr}`)), changes); await loadAll(); toast(done, 'ok'); }
    catch (err) { b.disabled = false; toast(err.message, 'error'); }
  }));
  wire('got', { in_hand: true }, 'Moved to your collection, in hand.');
  wire('ordered', { wishlist: false }, 'Moved to Arrivals.');
}

// ============================================================
//  For Sale (public marketplace of items listed for sale / trade)
// ============================================================
const FOR_SALE_STATUSES = new Set(['For Sale', 'For Trade', 'For Sale or Trade']);
function isForSale(status) { return FOR_SALE_STATUSES.has(String(status || '').trim()); }
function saleBadgeClass(status) {
  return status === 'For Trade' ? 'trade' : status === 'For Sale or Trade' ? 'both' : 'sale';
}
// Builds one card for the public For Sale grid: photo, sale-status badge, and
// price (or "Open to trade" when there's no asking price).
function saleCardHTML(y) {
  const thumb = y.photos[0]
    ? `<img src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
    : '<span class="placeholder"></span>';
  const price = y.sale_price != null && y.sale_price !== '' ? money(y.sale_price) : '';
  const wantsTrade = y.sale_status !== 'For Sale'; // Trade or Both
  const priceLine = price
    ? `<div class="sale-price">${price}${wantsTrade ? ' <span class="sale-or">or trade</span>' : ''}</div>`
    : `<div class="sale-price">${wantsTrade ? 'Open to trade' : '—'}</div>`;
  const sub = [y.color, y.condition].filter(Boolean).map(esc).join(' · ');
  return `<article class="sale-card" data-id="${y.id}" role="button" tabindex="0" aria-label="${esc(y.brand)} ${esc(y.model)}">
      <div class="sale-photo">${thumb}<span class="sale-badge ${saleBadgeClass(y.sale_status)}">${esc(y.sale_status)}</span></div>
      <div class="sale-body">
        <div class="sale-brand">${esc(y.brand)}</div>
        <div class="sale-model">${esc(y.model)}</div>
        ${sub ? `<div class="sale-sub">${sub}</div>` : ''}
        ${priceLine}
        <div class="sale-actions">
          <button type="button" class="btn btn-primary btn-sm">Details</button>
          <button type="button" class="btn btn-ghost btn-sm sale-copy-btn" data-copy="${y.id}">Copy listing</button>
        </div>
      </div>
    </article>`;
}
// Fetches the site-wide settings. If that fails, the Insights extras and the wishlist stay private.
async function loadSettings() {
  let s = {};
  try { s = await api('/api/settings'); } catch { /* defaults */ }
  saleNotes = s.sale_notes || '';
  publicInsights = s.public_insights === '1';
  publicWishlist = s.public_wishlist === '1';
  cleanAfterDays = parseInt(s.clean_after_throw_days, 10) || 0; // "Due for a clean" threshold (events.js)
}
// Notes block: an editable textarea for the owner (not in demo), read-only text
// for visitors. Only renders for visitors when there's something to show.
function saleNotesHTML() {
  if (canEditState && !demoModeState) {
    return `<div class="sale-notes-edit">
        <label for="saleNotesInput">Shipping &amp; sale notes <span class="muted-sm">(shown to buyers)</span></label>
        <textarea id="saleNotesInput" rows="3" placeholder="e.g. Ships from US · buyer pays shipping · PayPal G&amp;S · DM to buy…">${esc(saleNotes)}</textarea>
        <div><button type="button" id="saveSaleNotes" class="btn btn-primary btn-sm">Save notes</button></div>
      </div>`;
  }
  return saleNotes ? `<div class="sale-notes">${esc(saleNotes).replace(/\n/g, '<br>')}</div>` : '';
}
function wireSaleNotesSave() {
  const saveBtn = $('#saveSaleNotes');
  if (!saveBtn) return;
  saveBtn.addEventListener('click', async () => {
    const val = $('#saleNotesInput').value;
    saveBtn.disabled = true;
    try {
      await api('/api/settings/sale_notes', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: val }) });
      saleNotes = val;
      toast('Notes saved.', 'ok');
    } catch (err) { toast(err.message, 'error'); }
    saveBtn.disabled = false;
  });
}

// ---- Seller tools (owner-only: bulk actions, sort/filter/views, listing text) ----
// Independent of the Collection tab's `filters`/`selectMode` so browsing one
// page never disturbs the other's state.
// The For Sale table's own configurable, reorderable columns (independent of
// the Collection Ledger's view.fields). Brand/Model are the pinned identity
// columns and Copy is a fixed trailing action, so these are the middle columns.
const SALE_DEFAULT_FIELDS = ['sale_status', 'sale_price', 'days_listed', 'condition', 'percent_off'];
let saleView = loadSaleView();
function loadSaleView() {
  const defaults = { mode: 'tile', sort: 'days_listed', sortDir: 'desc', status: '', q: '', fields: SALE_DEFAULT_FIELDS.slice() };
  try {
    const v = { ...defaults, ...JSON.parse(localStorage.getItem('yoyoSaleView') || '{}') };
    if (!Array.isArray(v.fields) || !v.fields.length) v.fields = SALE_DEFAULT_FIELDS.slice();
    if (v.sort === 'listed') v.sort = 'days_listed';   // migrate legacy sort keys
    if (v.sort === 'price') v.sort = 'sale_price';
    return v;
  } catch { return defaults; }
}
// Choices for the For Sale column picker: the full field registry plus a
// synthetic "Days listed" column (computed, not a stored field).
function saleFieldChoices() {
  return [{ key: 'days_listed', label: 'Days listed', num: true, synthetic: true }, ...ALL_FIELDS];
}
function saleColumns() {
  const byKey = Object.fromEntries(saleFieldChoices().map((c) => [c.key, c]));
  return saleView.fields.map((k) => byKey[k]).filter(Boolean);
}
function saveSaleView() { try { localStorage.setItem('yoyoSaleView', JSON.stringify(saleView)); } catch { /* ignore */ } }
let saleSelectMode = false;
const saleSelectedIds = new Set();

// Days since a listing first went live (sale_listed_at is stamped server-side
// — see server.js — the moment sale_status first becomes a for-sale value).
// Null when never listed or the timestamp predates this feature.
function daysListed(y) {
  if (!y.sale_listed_at) return null;
  const ms = Date.now() - new Date(y.sale_listed_at).getTime();
  return Math.max(0, Math.floor(ms / 86400000));
}
const STALE_DAYS = 30; // flagged in the UI as a candidate for a price drop

function saleFilteredSorted() {
  let list = yoyos.filter((y) => isForSale(y.sale_status));
  const q = saleView.q.trim().toLowerCase();
  if (q) list = list.filter((y) => [y.brand, y.model, y.color, y.composition].join(' ').toLowerCase().includes(q));
  if (saleView.status) list = list.filter((y) => y.sale_status === saleView.status);
  const flip = saleView.sortDir === 'desc' ? -1 : 1;
  const key = saleView.sort;
  const numeric = key === 'days_listed' || FIELD_BY_KEY[key]?.num || NUMERIC_KEYS.has(key);
  const cellVal = (y) => (key === 'days_listed' ? daysListed(y) : valueOf(y, key));
  list.sort((a, b) => {
    let r;
    if (DAY_KEYS.has(key)) { if ((r = cmpDays(cellVal(a), cellVal(b), flip))) return r; }
    else if (numeric) r = cmpNum(cellVal(a) ?? -Infinity, cellVal(b) ?? -Infinity); // -Infinity - -Infinity would be NaN
    else r = String(cellVal(a) ?? '').localeCompare(String(cellVal(b) ?? ''));
    if (r === 0) r = String(a.brand || '').localeCompare(String(b.brand || ''));
    return r * flip;
  });
  return list;
}

// A copy-paste-ready block for one listing: title, specs, price, description.
function listingText(y) {
  const lines = [`${y.brand} ${y.model}`.trim()];
  const specs = [y.color, y.composition, y.condition].filter(Boolean).join(' · ');
  if (specs) lines.push(specs);
  const dims = [y.weight_g ? `${y.weight_g}g` : null, y.diameter_mm ? `${y.diameter_mm}mm` : null].filter(Boolean).join(' / ');
  if (dims) lines.push(dims);
  const wantsTrade = y.sale_status !== 'For Sale';
  lines.push(y.sale_price != null
    ? `${money(y.sale_price)}${wantsTrade ? ' (or trade)' : ''}`
    : (wantsTrade ? 'Open to trade' : 'Price: ask'));
  if (y.description) lines.push(y.description.trim());
  return lines.join('\n');
}
async function copyListingText(ids) {
  const items = ids.map((id) => yoyos.find((y) => y.id === id)).filter(Boolean);
  if (!items.length) return false;
  const text = items.map(listingText).join('\n\n---\n\n');
  try {
    await navigator.clipboard.writeText(text);
    toast(`Copied listing text for ${items.length} yoyo${items.length === 1 ? '' : 's'}.`, 'ok');
    return true;
  } catch {
    toast('Could not copy to clipboard.', 'error');
    return false;
  }
}

// ---- BST post (buy/sell/trade): every listing in one post, for Reddit or Discord ----
// Text from the collection goes into Markdown, so characters that mean something
// there are escaped, and line breaks (which would end a table row) become spaces.
function mdText(v) {
  return String(v ?? '').replace(/\s+/g, ' ').trim().replace(/[\\`*_~|[\]<>^]/g, '\\$&');
}
function bstPrice(y) {
  const wantsTrade = y.sale_status !== 'For Sale';
  if (y.sale_price == null) return wantsTrade ? 'Open to trade' : 'Ask';
  return `${money(y.sale_price)}${wantsTrade ? ' or trade' : ''}`;
}
// format: 'reddit' (a Markdown table) or 'discord' (one short block each, also
// right for forums, which don't all draw tables). `base` is the site's address,
// or '' to leave links out. `wanted` is the wishlist, when it should be included.
function bstPostText(items, { format = 'reddit', base = '', notes = '', wanted = [] } = {}) {
  const reddit = format === 'reddit';
  const name = (y) => mdText(`${y.brand || ''} ${y.model || ''}`) || 'Yoyo';
  const specs = (y) => [
    y.composition, y.body_material,
    y.weight_g ? `${trimNum(y.weight_g)} g` : '', y.diameter_mm ? `${trimNum(y.diameter_mm)} mm` : '',
  ].filter(Boolean).map(mdText).join(' · ');
  const parts = [];
  if (reddit && items.length) {
    const rows = items.map((y) => {
      const title = base ? `[${name(y)}](${base}/y/${y.id})` : name(y);
      return `| ${[title, mdText(y.color), mdText(y.condition), specs(y), bstPrice(y)].join(' | ')} |`;
    });
    parts.push(['| Yoyo | Color | Condition | Specs | Price |', '|:--|:--|:--|:--|:--|', ...rows].join('\n'));
  } else {
    parts.push(...items.map((y) => [
      `**${name(y)}** – ${bstPrice(y)}`,
      [mdText(y.color), mdText(y.condition), specs(y)].filter(Boolean).join(' · '),
      base ? `${base}/y/${y.id}` : '',
    ].filter(Boolean).join('\n')));
  }
  if (wanted.length) {
    parts.push(`**Looking for (ISO)**\n${reddit ? '\n' : ''}` // Reddit needs a blank line before a list
      + wanted.map((y) => `- ${name(y)}${y.color ? ` (${mdText(y.color)})` : ''}`).join('\n'));
  }
  // The owner's own words, kept as typed. Reddit joins single line breaks unless a line ends in two spaces.
  const note = notes.trim();
  if (note) parts.push(reddit ? note.replace(/([^\n])\n(?!\n)/g, '$1  \n') : note);
  return parts.join('\n\n');
}
const DISCORD_LIMIT = 2000;
// An address only this computer or home network can open makes useless links.
const isPrivateHost = (h) => /^(localhost|127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[)/.test(h)
  || /\.(local|lan|home|internal)$/.test(h) || !h.includes('.');

function openBstDialog(ids) {
  const items = ids.map((id) => yoyos.find((y) => y.id === id)).filter(Boolean);
  if (!items.length) return;
  const wanted = wishlistYoyos();
  const localOnly = isPrivateHost(location.hostname);
  let format = 'reddit';
  try { if (localStorage.getItem('yoyoBstFormat') === 'discord') format = 'discord'; } catch { /* ignore */ }
  const check = (id, label, on) => `<label class="bst-check"><input type="checkbox" id="${id}" ${on ? 'checked' : ''} /> ${label}</label>`;
  const card = saleDialog(
    `BST post · ${items.length} yoyo${items.length === 1 ? '' : 's'}`,
    `<div class="be-row"><label for="bstFormat">Post to</label><select id="bstFormat">
        <option value="reddit">Reddit</option><option value="discord">Discord or a forum</option></select></div>
      <div class="bst-checks">
        ${check('bstLinks', 'Link each yoyo to its page', !localOnly)}
        ${saleNotes.trim() ? check('bstNotes', 'Shipping &amp; sale notes', true) : ''}
        ${wanted.length ? check('bstWanted', `My wishlist (${wanted.length})`, false) : ''}
      </div>
      <textarea id="bstText" rows="12" aria-label="Post text, editable before copying" spellcheck="false"></textarea>
      <p class="hint" id="bstHint" aria-live="polite"></p>`,
    async (c, close) => {
      const box = c.querySelector('#bstText');
      try {
        await navigator.clipboard.writeText(box.value);
        close();
        toast('BST post copied.', 'ok');
      } catch {
        // No clipboard access (a plain http address, say): leave it ready to copy by hand.
        box.focus(); box.select();
        toast('Your browser blocked copying. The text is selected, so press Ctrl+C or ⌘C.', 'error');
      }
    },
  );
  card.classList.remove('modal-sm');
  card.classList.add('bst-card');
  card.querySelector('[data-act="apply"]').textContent = 'Copy post';
  const el = (id) => card.querySelector('#' + id);
  el('bstFormat').value = format;
  const hint = () => {
    const n = el('bstText').value.length;
    const tips = [];
    if (el('bstFormat').value === 'reddit') tips.push('Paste it with Reddit’s editor in Markdown mode, or the table shows as plain text.');
    else if (n > DISCORD_LIMIT) tips.push(`${n.toLocaleString()} characters. Discord allows ${DISCORD_LIMIT.toLocaleString()} in one message, so send it in parts or select fewer yoyos.`);
    if (localOnly && el('bstLinks').checked) tips.push('You opened this site at a private address, so other people can’t open these links.');
    el('bstHint').textContent = tips.join(' ');
  };
  const build = () => {
    el('bstText').value = bstPostText(items, {
      format: el('bstFormat').value,
      base: el('bstLinks').checked ? location.origin : '',
      notes: el('bstNotes')?.checked ? saleNotes : '',
      wanted: el('bstWanted')?.checked ? wanted : [],
    });
    hint();
  };
  el('bstFormat').addEventListener('change', () => {
    try { localStorage.setItem('yoyoBstFormat', el('bstFormat').value); } catch { /* ignore */ }
  });
  card.querySelectorAll('select, input').forEach((c) => c.addEventListener('change', build));
  el('bstText').addEventListener('input', hint);
  build();
}

function saleStatsHTML(items) {
  const withPrice = items.filter((y) => y.sale_price != null);
  const total = withPrice.reduce((s, y) => s + y.sale_price, 0);
  const days = items.map(daysListed).filter((d) => d != null);
  const avgDays = days.length ? Math.round(days.reduce((s, d) => s + d, 0) / days.length) : null;
  const stale = items.filter((y) => (daysListed(y) ?? -1) >= STALE_DAYS).length;
  return `
    <div class="stat-card"><div class="stat-num">${items.length}</div><div class="stat-label">Listed</div></div>
    <div class="stat-card"><div class="stat-num">${money0(total)}</div><div class="stat-label">Total asking</div></div>
    ${avgDays != null ? `<div class="stat-card"><div class="stat-num">${avgDays}d</div><div class="stat-label">Avg days listed</div></div>` : ''}
    ${items.length - withPrice.length ? `<div class="stat-card"><div class="stat-num">${items.length - withPrice.length}</div><div class="stat-label">No price set</div></div>` : ''}
    ${stale ? `<div class="stat-card filtered"><div class="stat-num">${stale}</div><div class="stat-label">Stale (${STALE_DAYS}+ days)</div></div>` : ''}`;
}

function saleDaysBadge(y) {
  const d = daysListed(y);
  if (d == null) return '';
  const stale = d >= STALE_DAYS;
  // Stale carries a glyph + title, not just a color — color alone isn't a
  // signal everyone can read, and the tooltip explains what the pill means.
  return `<span class="sale-days ${stale ? 'stale' : ''}" title="Listed ${d} day${d === 1 ? '' : 's'}${stale ? ' — stale' : ''}" aria-label="Listed ${d} days${stale ? ', stale' : ''}">${stale ? '⚠ ' : ''}${d}d</span>`;
}
// Selection checkbox markup shared by the three owner sale views. Always
// visible (matching the Collection tab's always-visible checkboxes) — the
// first click on one enters selection mode implicitly, so bulk actions are
// discoverable without hunting for the Bulk edit button first. Real checkbox
// semantics (role/aria-checked/tabindex) so it works from the keyboard too.
function saleSelBoxHTML(y) {
  const sel = saleSelectedIds.has(y.id);
  return `<span class="sel-box ${sel ? 'checked' : ''}" data-sale-sel="${y.id}" role="checkbox" aria-checked="${sel}" tabindex="0" aria-label="Select ${esc(y.brand)} ${esc(y.model)}"></span>`;
}
function ownerSaleCardHTML(y) {
  const thumb = y.photos[0]
    ? `<img src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
    : '<span class="placeholder"></span>';
  const wantsTrade = y.sale_status !== 'For Sale';
  const price = y.sale_price != null ? money(y.sale_price) : (wantsTrade ? 'Open to trade' : 'No price set');
  const selBox = saleSelBoxHTML(y);
  return `<article class="sale-card${saleSelectedIds.has(y.id) ? ' selected' : ''}" data-id="${y.id}">
      <div class="sale-photo">${thumb}<span class="sale-badge ${saleBadgeClass(y.sale_status)}">${esc(y.sale_status)}</span>${saleDaysBadge(y)}${selBox}</div>
      <div class="sale-body">
        <div class="sale-brand">${esc(y.brand)}</div>
        <div class="sale-model">${esc(y.model)}</div>
        <div class="sale-price">${price}</div>
        <div class="sale-actions">
          <button type="button" class="btn btn-primary btn-sm">Details</button>
          <button type="button" class="btn btn-ghost btn-sm sale-copy-btn" data-copy="${y.id}">Copy listing</button>
        </div>
      </div>
    </article>`;
}
function ownerSaleRowsHTML(items) {
  const rows = items.map((y) => {
    const thumb = y.photos[0]
      ? `<img class="row-thumb" src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
      : '<span class="row-thumb placeholder"></span>';
    const selCell = saleSelBoxHTML(y);
    const d = daysListed(y);
    const staleR = d != null && d >= STALE_DAYS;
    return `<div class="sale-row${saleSelectedIds.has(y.id) ? ' selected' : ''}" data-id="${y.id}">
        ${selCell}${thumb}
        <div class="sale-row-main">
          <div class="sale-row-name">${esc(y.brand)} ${esc(y.model)}</div>
          <div class="sale-row-sub"><span class="sale-editable" data-edit="sale_status">${esc(y.sale_status)}</span>${d != null ? ` · <span class="${staleR ? 'stale' : ''}" ${staleR ? `title="Listed ${d} days — stale"` : ''}>${staleR ? '⚠ ' : ''}${d}d listed</span>` : ''}</div>
        </div>
        <div class="sale-row-price sale-editable" data-edit="sale_price">${y.sale_price != null ? money(y.sale_price) : '—'}</div>
        <button type="button" class="btn btn-ghost btn-sm sale-copy-btn" data-copy="${y.id}">Copy</button>
      </div>`;
  }).join('');
  return `<div class="sale-rows">${rows}</div>`;
}
// One <td> for a configurable For Sale column. sale_status/sale_price stay
// inline-editable (the seller's quick-edit workflow); days_listed is the
// computed stale-aware badge; everything else is the standard read-only cell.
function saleCellHTML(y, c) {
  if (c.key === 'days_listed') {
    const d = daysListed(y);
    const stale = d != null && d >= STALE_DAYS;
    return `<td class="num${stale ? ' stale' : ''}" ${stale ? `title="Listed ${d} days — stale"` : ''}>${d != null ? `${stale ? '⚠ ' : ''}${d}d` : '—'}</td>`;
  }
  if (c.key === 'sale_status') return `<td class="sale-editable" data-edit="sale_status">${esc(y.sale_status)}</td>`;
  if (c.key === 'sale_price') return `<td class="num sale-editable" data-edit="sale_price">${y.sale_price != null ? money(y.sale_price) : '—'}</td>`;
  return `<td class="${c.num ? 'num' : ''}">${esc(fmtField(c.key, valueOf(y, c.key)))}</td>`;
}
function ownerSaleTableHTML(items) {
  const cols = saleColumns();
  const arrow = (key) => (saleView.sort === key ? (saleView.sortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const th = (key, label, extra = '') => `<th class="sortable ${extra} ${saleView.sort === key ? 'sorted' : ''}" data-sale-sort="${key}">${esc(label)}${arrow(key)}</th>`;
  const thCol = (c) => `<th class="sortable col-th ${c.num ? 'num' : ''} ${saleView.sort === c.key ? 'sorted' : ''}" data-sale-sort="${c.key}" data-colkey="${c.key}">${esc(c.label)}${arrow(c.key)}</th>`;
  const head = '<th class="col-sel"></th>' +
    '<th class="col-photo"></th>' + th('brand', 'Brand') + th('model', 'Model') +
    cols.map(thCol).join('') + '<th></th>';
  const rows = items.map((y) => {
    const thumb = y.photos[0]
      ? `<img class="row-thumb" src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
      : '<span class="row-thumb placeholder"></span>';
    const selCell = `<td class="col-sel">${saleSelBoxHTML(y)}</td>`;
    return `<tr data-id="${y.id}" class="${saleSelectedIds.has(y.id) ? 'selected' : ''}">
        ${selCell}<td class="col-photo">${thumb}</td>
        <td>${esc(y.brand)}</td><td>${esc(y.model)}</td>
        ${cols.map((c) => saleCellHTML(y, c)).join('')}
        <td><button type="button" class="btn btn-ghost btn-sm sale-copy-btn" data-copy="${y.id}">Copy</button></td>
      </tr>`;
  }).join('');
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
// The For Sale column picker (reuses the shared reorderable panel).
function buildSaleFieldsPanel() {
  buildColumnPanel($('#saleFieldsPanel'), {
    fields: saleView.fields,
    choices: saleFieldChoices(),
    defaults: SALE_DEFAULT_FIELDS,
    onChange: (next) => { saleView.fields = next; saveSaleView(); renderSaleBody(); },
  });
}

function setSaleSelectMode(on) {
  saleSelectMode = on;
  if (!on) saleSelectedIds.clear();
  syncSaleControls();
  renderSaleBody();
}
function toggleSaleSelect(id) {
  // Checking a box outside selection mode enters it implicitly — the boxes
  // are always visible, so the first click IS the intent to bulk-edit.
  if (!saleSelectMode) { saleSelectMode = true; syncSaleControls(); }
  if (saleSelectedIds.has(id)) saleSelectedIds.delete(id); else saleSelectedIds.add(id);
  const hadFocus = document.activeElement?.dataset?.saleSel != null;
  renderSaleBody();
  // The re-render replaced the DOM node that had keyboard focus — put focus
  // back on the same checkbox so arrowing/tabbing through the list survives.
  if (hadFocus) document.querySelector(`.sel-box[data-sale-sel="${id}"]`)?.focus();
}
function renderSaleSelectionBar() {
  let bar = $('#saleSelectionBar');
  if (!saleSelectMode) { if (bar) bar.remove(); return; }
  if (!bar) { bar = document.createElement('div'); bar.id = 'saleSelectionBar'; bar.className = 'selection-bar'; document.body.appendChild(bar); }
  const n = saleSelectedIds.size;
  bar.innerHTML =
    `<span class="sel-count" aria-live="polite">${n} selected</span>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="all">Select all</button>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="none" ${n ? '' : 'disabled'}>Clear</button>` +
    `<span class="spacer"></span>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="price" ${n ? '' : 'disabled'}>Adjust price…</button>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="status" ${n ? '' : 'disabled'}>Change status…</button>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="copy" ${n ? '' : 'disabled'}>Copy listing text</button>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="bst" ${n ? '' : 'disabled'}>BST post…</button>` +
    `<button type="button" class="btn btn-danger btn-sm" data-act="del" ${n ? '' : 'disabled'}>Delete</button>` +
    `<button type="button" class="btn btn-ghost btn-sm" data-act="done">Done</button>`;
  bar.querySelector('[data-act="all"]').onclick = () => { saleFilteredSorted().forEach((y) => saleSelectedIds.add(y.id)); renderSaleBody(); };
  bar.querySelector('[data-act="none"]').onclick = () => { saleSelectedIds.clear(); renderSaleBody(); };
  // Bulk actions act on what's selected AND still shown: a filter change can
  // hide selected items, and acting on what you can't see is a surprise.
  const shown = () => { const v = new Set(saleFilteredSorted().map((y) => y.id)); return [...saleSelectedIds].filter((id) => v.has(id)); };
  bar.querySelector('[data-act="price"]').onclick = () => openSaleDiscountDialog(shown());
  bar.querySelector('[data-act="status"]').onclick = () => openSaleStatusDialog(shown());
  bar.querySelector('[data-act="copy"]').onclick = () => copyListingText(shown());
  bar.querySelector('[data-act="bst"]').onclick = () => openBstDialog(shown());
  bar.querySelector('[data-act="del"]').onclick = () => bulkDeleteSale(shown());
  bar.querySelector('[data-act="done"]').onclick = () => setSaleSelectMode(false);
}
async function bulkDeleteSale(ids) {
  if (!ids.length || demoGuard()) return;
  if (!await confirmDelete(ids)) return;
  const r = await deleteYoyos(ids);
  setSaleSelectMode(false);
  await loadAll();
  deletedToast(r);
}

// Simple modal scaffold shared by the two bulk dialogs below (mirrors openBulkEdit's pattern).
// Keyboard-complete: first field autofocused, Enter applies, Escape cancels.
function saleDialog(titleHTML, bodyHTML, onApply) {
  const overlay = document.createElement('div');
  overlay.className = 'modal';
  const card = document.createElement('div');
  card.className = 'modal-card modal-sm';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  card.innerHTML =
    `<div class="modal-head"><h2>${titleHTML}</h2></div>` +
    `<div class="form"><div class="form-section">${bodyHTML}</div></div>` +
    `<div class="modal-foot"><span class="spacer"></span><button type="button" class="btn btn-ghost" data-act="cancel">Cancel</button><button type="button" class="btn btn-primary" data-act="apply">Apply</button></div>`;
  // Accessible name from the rendered heading's text (no regex tag-stripping).
  card.setAttribute('aria-label', card.querySelector('.modal-head h2')?.textContent || '');
  const bd = document.createElement('div'); bd.className = 'modal-backdrop';
  const opener = document.activeElement;
  overlay.appendChild(bd); overlay.appendChild(card); document.body.appendChild(overlay);
  const close = () => { overlay.remove(); document.removeEventListener('keydown', onKey, true); focusIfVisible(opener); };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); }
    else if (e.key === 'Enter' && e.target.tagName !== 'TEXTAREA' && e.target.dataset?.act !== 'cancel') {
      e.preventDefault(); onApply(card, close);
    }
  };
  document.addEventListener('keydown', onKey, true);
  bd.onclick = close;
  card.querySelector('[data-act="cancel"]').onclick = close;
  card.querySelector('[data-act="apply"]').onclick = () => onApply(card, close);
  card.querySelector('input, select')?.focus();
  return card;
}
function openSaleDiscountDialog(ids) {
  if (!ids.length || demoGuard()) return;
  saleDialog(
    `Adjust price for ${ids.length} yoyo${ids.length === 1 ? '' : 's'}`,
    `<div class="be-row"><label>Action</label><select id="discAction">` +
      `<option value="pct-off-current">% off current price</option>` +
      `<option value="pct-off-retail">% off retail</option>` +
      `<option value="fixed">Set fixed price</option></select></div>` +
    `<div class="be-row"><label>Value</label><input type="number" id="discValue" step="0.01" placeholder="e.g. 10" /></div>` +
    `<p class="form-error hidden" id="discMsg" role="alert"></p>` +
    `<p class="hint">"% off retail" only applies to items with a retail price on file; others are skipped.</p>`,
    async (card, close) => {
      const action = card.querySelector('#discAction').value;
      const rawVal = card.querySelector('#discValue').value.trim();
      // An empty box is not 0: Number('') is 0, which set every price to $0.
      if (rawVal === '') {
        const msg = card.querySelector('#discMsg');
        msg.textContent = action === 'fixed' ? 'Enter a price first.' : 'Enter a percentage first.';
        msg.classList.remove('hidden');
        card.querySelector('#discValue').focus();
        return;
      }
      const val = Number(rawVal);
      const validPct = action !== 'fixed' && val >= 0 && val <= 100;
      const validFixed = action === 'fixed' && val >= 0;
      if (!isFinite(val) || (!validPct && !validFixed)) {
        toast(action === 'fixed' ? 'Enter a valid price.' : 'Enter a percentage between 0 and 100.', 'error');
        return;
      }
      close();
      let ok = 0, skip = 0;
      for (const id of ids) {
        const y = yoyos.find((x) => x.id === id);
        if (!y) { skip++; continue; }
        let newPrice;
        if (action === 'fixed') newPrice = val;
        else if (action === 'pct-off-current') {
          if (y.sale_price == null) { skip++; continue; }
          newPrice = Math.round(y.sale_price * (1 - val / 100) * 100) / 100;
        } else {
          if (y.retail == null) { skip++; continue; }
          newPrice = Math.round(y.retail * (1 - val / 100) * 100) / 100;
        }
        try { await patchYoyo(id, { sale_price: newPrice }); ok++; } catch { skip++; }
      }
      setSaleSelectMode(false);
      await loadAll();
      toast(`Updated price on ${ok} yoyo${ok === 1 ? '' : 's'}${skip ? `, skipped ${skip}` : ''}.`, skip ? 'error' : 'ok');
    },
  );
}
function openSaleStatusDialog(ids) {
  if (!ids.length || demoGuard()) return;
  saleDialog(
    `Change status for ${ids.length} yoyo${ids.length === 1 ? '' : 's'}`,
    `<div class="be-row"><label>New status</label><select id="statusNew">` +
      `<option value="For Sale">For Sale</option>` +
      `<option value="For Trade">For Trade</option>` +
      `<option value="For Sale or Trade">For Sale or Trade</option>` +
      `<option value="Sold">Sold</option>` +
      `<option value="">Unlist (not for sale)</option></select></div>`,
    async (card, close) => {
      const status = card.querySelector('#statusNew').value;
      close();
      const changes = { sale_status: status };
      if (status === 'Sold') changes.sold_date = localDay();
      let ok = 0, fail = 0;
      for (const id of ids) { try { await patchYoyo(id, changes); ok++; } catch { fail++; } }
      setSaleSelectMode(false);
      await loadAll();
      toast(`Updated ${ok} yoyo${ok === 1 ? '' : 's'}${fail ? `, ${fail} failed` : ''}.`, fail ? 'error' : 'ok');
    },
  );
}

// Syncs the persistent toolbar controls' visible state from `saleView` — called
// after any interaction, never rebuilds the controls themselves (they're static
// markup in index.html) so focus/cursor position in the search box survives
// every re-render.
function syncSaleControls() {
  $('#saleStats').classList.toggle('hidden', !isOwnerState);
  $('#saleBst').classList.toggle('hidden', !isOwnerState); // works in read-only mode too: it changes nothing
  $('#saleControls').classList.toggle('hidden', !canEditState);
  if (!canEditState) return;
  $('#saleSearch').value = saleView.q;
  $('#saleStatusFilter').value = saleView.status;
  $('#saleSort').value = saleView.sort;
  $('#saleSortDir').textContent = saleView.sortDir === 'asc' ? '↑' : '↓';
  document.querySelectorAll('#saleViewSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.saleView === saleView.mode));
  $('#saleSelectBtn').classList.toggle('active', saleSelectMode);
  // The column picker only applies to the Table view (like the Ledger's).
  $('#saleFieldsMenu').classList.toggle('hidden', saleView.mode !== 'table');
  if (saleView.mode === 'table') buildSaleFieldsPanel();
  buildViewsPanel('sale');
}
// "Copy listing" buttons, for the owner's views and the public grid alike.
function wireCopyButtons(body) {
  body.querySelectorAll('[data-copy]').forEach((btn) => btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    if (!await copyListingText([Number(btn.dataset.copy)])) return;
    // Feedback right where the eye already is, not just in the far-corner toast.
    const prev = btn.textContent;
    btn.textContent = '✓ Copied';
    btn.disabled = true;
    setTimeout(() => { btn.textContent = prev; btn.disabled = false; }, 1200);
  }));
}
// Re-renders just the stats + item list + selection bar (never the toolbar
// itself) — the function every seller-tools interaction calls.
function renderSaleBody() {
  const body = $('#saleBody');
  // Read-only owners keep their sale view (the card's own Edit buttons hide
  // themselves via canEditState); only true public viewers get the intro grid.
  if (!isOwnerState) {
    const items = yoyos.filter((y) => isForSale(y.sale_status))
      .sort((a, b) => String(a.brand || '').localeCompare(String(b.brand || '')) || String(a.model || '').localeCompare(String(b.model || '')));
    body.innerHTML = items.length
      ? `<p class="sale-intro">${items.length} yoyo${items.length === 1 ? '' : 's'} available — tap any for full specs and photos.</p>`
        + `<div class="sale-grid">${items.map(saleCardHTML).join('')}</div>`
      : '<div class="insight-note">Nothing listed for sale or trade right now — check back soon.</div>';
    const wanted = wishlistYoyos(); // empty unless the owner shares it
    if (wanted.length) {
      body.innerHTML += `<h2 class="wish-heading">Looking for</h2>
        <p class="sale-intro">Have one of these to sell or trade? Get in touch.</p>
        <div class="sale-grid">${wanted.map(wishCardHTML).join('')}</div>`;
    }
    wireCopyButtons(body);
    const publicList = [...items, ...wanted].map((y) => y.id);
    body.querySelectorAll('.sale-card[data-id]').forEach((el) => {
      const id = Number(el.dataset.id);
      el.addEventListener('click', () => openDetail(id, publicList));
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(id, publicList); } });
    });
    return;
  }

  const items = saleFilteredSorted();
  $('#saleStats').innerHTML = saleStatsHTML(items);
  $('#saleBstBtn').disabled = !items.length;
  if (!yoyos.some((y) => isForSale(y.sale_status))) {
    body.innerHTML = '<div class="insight-note">Nothing listed yet. Mark a yoyo For Sale or For Trade to see it here.</div>';
  } else if (!items.length) {
    body.innerHTML = '<div class="insight-note">No listings match your search/filter.</div>';
  } else if (saleView.mode === 'row') {
    body.innerHTML = ownerSaleRowsHTML(items);
  } else if (saleView.mode === 'table') {
    body.innerHTML = ownerSaleTableHTML(items);
  } else {
    body.innerHTML = `<div class="sale-grid">${items.map(ownerSaleCardHTML).join('')}</div>`;
  }
  wireCopyButtons(body);
  const saleList = items.map((y) => y.id);
  body.querySelectorAll('.sale-card[data-id], .sale-row[data-id], tr[data-id]').forEach((el) => {
    const id = Number(el.dataset.id);
    el.addEventListener('click', (e) => {
      if (e.target.closest('.cell-editor')) return;
      if (e.target.closest('[data-copy], .sel-box')) return;
      if (saleSelectMode) { toggleSaleSelect(id); return; }
      // Price/status quick-edit (List and Table only — Grid cards carry no
      // .sale-editable elements, so this is a no-op there and falls through below).
      const editEl = e.target.closest('.sale-editable');
      if (editEl) { startCellEdit(editEl, id, editEl.dataset.edit); return; }
      openDetail(id, saleList);
    });
  });
  body.querySelectorAll('.sel-box[data-sale-sel]').forEach((box) => {
    box.addEventListener('click', (e) => { e.stopPropagation(); toggleSaleSelect(Number(box.dataset.saleSel)); });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); toggleSaleSelect(Number(box.dataset.saleSel)); }
    });
  });
  body.querySelectorAll('[data-sale-sort]').forEach((th) => th.addEventListener('click', () => {
    const key = th.dataset.saleSort;
    if (saleView.sort === key) saleView.sortDir = saleView.sortDir === 'asc' ? 'desc' : 'asc';
    else { saleView.sort = key; saleView.sortDir = 'asc'; }
    saveSaleView(); syncSaleControls(); renderSaleBody();
  }));
  // Drag a configurable header to reorder the sale table's columns (desktop);
  // the Fields ▾ picker covers touch. Brand/Model stay pinned.
  if (saleView.mode === 'table') {
    wireHeaderReorder([...body.querySelectorAll('th.col-th')], {
      fields: saleView.fields,
      onChange: (next) => { saleView.fields = next; saveSaleView(); renderSaleBody(); },
    });
  }
  renderSaleSelectionBar();
}
// One-time wiring for the persistent toolbar controls (mirrors the top-level
// `$('#search').addEventListener(...)` pattern for the Collection tab) — see
// the bottom of this file where it's invoked alongside that.
function wireSaleControlsOnce() {
  const renderSoon = debounce(() => { if (currentView === 'sale') renderSaleBody(); }, SEARCH_DELAY_MS);
  $('#saleSearch').addEventListener('input', (e) => { saleView.q = e.target.value; saveSaleView(); renderSoon(); });
  $('#saleStatusFilter').addEventListener('change', (e) => { saleView.status = e.target.value; saveSaleView(); renderSaleBody(); });
  $('#saleSort').addEventListener('change', (e) => { saleView.sort = e.target.value; saveSaleView(); renderSaleBody(); syncSaleControls(); });
  $('#saleSortDir').addEventListener('click', () => { saleView.sortDir = saleView.sortDir === 'asc' ? 'desc' : 'asc'; saveSaleView(); syncSaleControls(); renderSaleBody(); });
  document.querySelectorAll('#saleViewSeg .seg-btn').forEach((btn) => btn.addEventListener('click', () => {
    saleView.mode = btn.dataset.saleView; saveSaleView(); syncSaleControls(); renderSaleBody();
  }));
  $('#saleSelectBtn').addEventListener('click', () => setSaleSelectMode(!saleSelectMode));
  $('#saleBstBtn').addEventListener('click', () => openBstDialog(saleFilteredSorted().map((y) => y.id)));
}
// Renders the For Sale page: shipping/sale notes, then either the public
// storefront grid (visitors) or the full seller toolset (owner) — see
// renderSaleBody() for the item list itself; this handles the toolbar/notes
// and is only called on tab switch / full data reload, never per-keystroke.
function renderSale() {
  $('#saleNotesWrap').innerHTML = saleNotesHTML();
  wireSaleNotesSave();
  syncSaleControls();
  renderSaleBody();
}

// ============================================================
//  Sold (owner-only history of completed sales/trades)
// ============================================================
// How much a completed sale actually brought in. A trade takes precedence
// over an asking price left over from when the yoyo was listed — a yoyo
// can't be both a cash sale and a trade.
function recoveredAmount(y) {
  if (y.sale_status !== 'Sold') return 0;
  return y.trade_value != null ? y.trade_value : (y.sale_price != null ? y.sale_price : 0);
}
// Profit/loss on a completed sale: proceeds minus what was paid. Null when
// the original cost is unknown (can't compute a real P&L without it).
function saleNet(y) {
  if (y.sale_status !== 'Sold' || y.paid == null) return null;
  return recoveredAmount(y) - y.paid;
}
// One row in the Sold list: photo, sold date/buyer, and either the cash
// amount or the trade's valuation.
function soldCardHTML(y) {
  const thumb = y.photos[0]
    ? `<img src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
    : '<span class="placeholder"></span>';
  const isTrade = y.trade_value != null;
  const amount = recoveredAmount(y);
  const net = saleNet(y);
  // Economics line: paid → proceeds with the net colored by sign, or just the
  // proceeds when the original cost was never recorded.
  let priceLine;
  if (net != null) {
    const netTxt = `${net >= 0 ? '+' : '−'}${money0(Math.abs(net))}`;
    priceLine = `<div class="sale-price">${money0(y.paid)} → ${money0(amount)}`
      + ` <span class="sale-net ${net >= 0 ? 'pos' : 'neg'}">${netTxt}</span></div>`;
  } else if (amount > 0) {
    priceLine = `<div class="sale-price">${money(amount)} <span class="sale-or">cost unknown</span></div>`;
  } else {
    priceLine = `<div class="sale-price">${isTrade ? 'Traded' : '—'}</div>`;
  }
  const sub = [y.sold_date, y.buyer].filter(Boolean).join(' · ');
  return `<article class="sale-card" data-id="${y.id}" role="button" tabindex="0" aria-label="${esc(y.brand)} ${esc(y.model)}">
      <div class="sale-photo">${thumb}<span class="sale-badge ${isTrade ? 'trade' : 'sale'}">${isTrade ? 'Traded' : 'Sold'}</span></div>
      <div class="sale-body">
        <div class="sale-brand">${esc(y.brand)}</div>
        <div class="sale-model">${esc(y.model)}</div>
        ${sub ? `<div class="sale-sub">${esc(sub)}</div>` : ''}
        ${priceLine}
      </div>
    </article>`;
}
// Renders the owner-only Sold view: every yoyo marked Sold, most recent
// first, with a ledger in logical order — how many sold, what they brought
// in, what they cost, and the net profit/loss (only over sales whose cost
// is known, noted when that's a subset).
// ---- Sold view: Cards (default) + a configurable Table, at parity with the
// other ledgers. Tailored default columns lead with the economics that matter
// for a completed sale (when, to whom, cost → proceeds → net). ----
const SOLD_DEFAULT_FIELDS = ['sold_date', 'buyer', 'paid', 'proceeds', 'net'];
let soldView = loadSoldView();
function loadSoldView() {
  const defaults = { mode: 'cards', sort: 'sold_date', sortDir: 'desc', fields: SOLD_DEFAULT_FIELDS.slice() };
  try {
    const v = { ...defaults, ...JSON.parse(localStorage.getItem('yoyoSoldView') || '{}') };
    if (!Array.isArray(v.fields) || !v.fields.length) v.fields = SOLD_DEFAULT_FIELDS.slice();
    return v;
  } catch { return defaults; }
}
function saveSoldView() { try { localStorage.setItem('yoyoSoldView', JSON.stringify(soldView)); } catch { /* ignore */ } }
// Proceeds and net are computed, not stored — expose them as synthetic columns.
function soldFieldChoices() {
  return [
    { key: 'proceeds', label: 'Proceeds', num: true, synthetic: true },
    { key: 'net', label: 'Net P&L', num: true, synthetic: true },
    ...ALL_FIELDS,
  ];
}
function soldColumns() {
  const byKey = Object.fromEntries(soldFieldChoices().map((c) => [c.key, c]));
  return soldView.fields.map((k) => byKey[k]).filter(Boolean);
}
function soldSortValue(y, key) {
  if (key === 'proceeds') return recoveredAmount(y);
  if (key === 'net') return saleNet(y);
  return valueOf(y, key);
}
function soldFilteredSorted() {
  const items = yoyos.filter(isSold);
  const key = soldView.sort;
  const numeric = key === 'proceeds' || key === 'net' || FIELD_BY_KEY[key]?.num || NUMERIC_KEYS.has(key);
  const flip = soldView.sortDir === 'desc' ? -1 : 1;
  items.sort((a, b) => {
    let r;
    if (DAY_KEYS.has(key)) { if ((r = cmpDays(soldSortValue(a, key), soldSortValue(b, key), flip))) return r; }
    else if (numeric) r = cmpNum(soldSortValue(a, key) ?? -Infinity, soldSortValue(b, key) ?? -Infinity); // -Infinity - -Infinity would be NaN
    else r = String(soldSortValue(a, key) ?? '').localeCompare(String(soldSortValue(b, key) ?? ''));
    if (r) return r * flip;
    return cmpDays(b.sold_date, a.sold_date, 1);   // tiebreak: most recent sale first
  });
  return items;
}
function soldCellHTML(y, c) {
  if (c.key === 'proceeds') return `<td class="num">${money0(recoveredAmount(y))}</td>`;
  if (c.key === 'net') {
    const n = saleNet(y);
    if (n == null) return `<td class="num muted-sm">—</td>`;
    return `<td class="num sale-net ${n >= 0 ? 'pos' : 'neg'}">${n >= 0 ? '+' : '−'}${money0(Math.abs(n))}</td>`;
  }
  return `<td class="${c.num ? 'num' : ''}">${esc(fmtField(c.key, valueOf(y, c.key)))}</td>`;
}
function soldTableHTML(items) {
  const cols = soldColumns();
  const arrow = (key) => (soldView.sort === key ? (soldView.sortDir === 'asc' ? ' ▲' : ' ▼') : '');
  const th = (key, label, extra = '') => `<th class="sortable ${extra} ${soldView.sort === key ? 'sorted' : ''}" data-sold-sort="${key}">${esc(label)}${arrow(key)}</th>`;
  const thCol = (c) => `<th class="sortable col-th ${c.num ? 'num' : ''} ${soldView.sort === c.key ? 'sorted' : ''}" data-sold-sort="${c.key}" data-colkey="${c.key}">${esc(c.label)}${arrow(c.key)}</th>`;
  const head = '<th class="col-photo"></th>' + th('brand', 'Brand') + th('model', 'Model') + cols.map(thCol).join('');
  const rows = items.map((y) => {
    const thumb = y.photos[0]
      ? `<img class="row-thumb" src="${esc(y.photos[0].thumbUrl || y.photos[0].url)}" alt="" loading="lazy" decoding="async" data-fallback="${esc(y.photos[0].url)}" />`
      : '<span class="row-thumb placeholder"></span>';
    return `<tr data-id="${y.id}">
        <td class="col-photo">${thumb}</td>
        <td>${esc(y.brand)}</td><td>${esc(y.model)}</td>
        ${cols.map((c) => soldCellHTML(y, c)).join('')}
      </tr>`;
  }).join('');
  return `<div class="table-wrap"><table class="data-table"><thead><tr>${head}</tr></thead><tbody>${rows}</tbody></table></div>`;
}
function buildSoldFieldsPanel() {
  buildColumnPanel($('#soldFieldsPanel'), {
    fields: soldView.fields,
    choices: soldFieldChoices(),
    defaults: SOLD_DEFAULT_FIELDS,
    onChange: (next) => { soldView.fields = next; saveSoldView(); renderSold(); },
  });
}
function renderSold() {
  const wrap = $('#viewSold');
  const items = soldFilteredSorted();
  const proceeds = items.reduce((a, y) => a + recoveredAmount(y), 0);
  const withCost = items.filter((y) => y.paid != null);
  const cost = withCost.reduce((a, y) => a + y.paid, 0);
  const net = withCost.reduce((a, y) => a + saleNet(y), 0);
  const netTxt = `${net >= 0 ? '+' : '−'}${money0(Math.abs(net))}`;
  const netLabel = withCost.length === items.length ? 'Net' : `Net (${withCost.length} with cost)`;
  const summary = `<div class="metrics-grid sold-summary">`
    + metricCard(String(items.length), 'Sold')
    + metricCard(money0(proceeds), 'Proceeds', 'green')
    + metricCard(money0(cost), 'Cost')
    + metricCard(netTxt, netLabel, net >= 0 ? 'green' : 'red')
    + `</div>`;

  if (!items.length) {
    wrap.innerHTML = '<div class="insight-note">Nothing marked as sold yet.</div>';
    return;
  }

  const toolbar = `<div class="controls ledger-controls">
      <span class="spacer"></span>
      ${ledgerViewsControlHTML('sold')}
      <div class="fields-menu ${soldView.mode === 'table' ? '' : 'hidden'}" id="soldFieldsMenu">
        <button id="soldFieldsBtn" class="btn btn-ghost" aria-expanded="false">Fields ▾</button>
        <div id="soldFieldsPanel" class="popover hidden"></div>
      </div>
      <div class="seg" id="soldViewSeg" role="group" aria-label="Sold view mode">
        <button type="button" class="seg-btn ${soldView.mode === 'cards' ? 'active' : ''}" data-sold-view="cards">Cards</button>
        <button type="button" class="seg-btn ${soldView.mode === 'table' ? 'active' : ''}" data-sold-view="table">Table</button>
      </div>
    </div>`;
  const body = soldView.mode === 'table'
    ? soldTableHTML(items)
    : `<div class="sale-grid">${items.map(soldCardHTML).join('')}</div>`;
  wrap.innerHTML = summary + toolbar + body;

  const soldList = items.map((y) => y.id);
  wrap.querySelectorAll('[data-id]').forEach((el) => {
    const id = Number(el.dataset.id);
    el.addEventListener('click', () => openDetail(id, soldList));
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openDetail(id, soldList); } });
  });
  wrap.querySelectorAll('#soldViewSeg .seg-btn').forEach((b) => b.addEventListener('click', () => {
    soldView.mode = b.dataset.soldView; saveSoldView(); renderSold();
  }));
  wrap.querySelectorAll('[data-sold-sort]').forEach((th) => th.addEventListener('click', () => {
    const key = th.dataset.soldSort;
    if (soldView.sort === key) soldView.sortDir = soldView.sortDir === 'asc' ? 'desc' : 'asc';
    else { soldView.sort = key; soldView.sortDir = key === 'sold_date' ? 'desc' : 'asc'; }
    saveSoldView(); renderSold();
  }));
  if (soldView.mode === 'table') {
    buildSoldFieldsPanel();
    wirePopoverToggle('#soldFieldsBtn', '#soldFieldsPanel', '#soldFieldsMenu');
    wireHeaderReorder([...wrap.querySelectorAll('th.col-th')], {
      fields: soldView.fields,
      onChange: (next) => { soldView.fields = next; saveSoldView(); renderSold(); },
    });
  }
  wireLedgerViewsControl('sold', wrap);
}

// ============================================================
//  Insights (metrics, standouts, charts)
// ============================================================
function maxBy(arr, key) { let best = null; for (const y of arr) { const v = y[key]; if (v == null) continue; if (!best || v > best[key]) best = y; } return best; }
function minBy(arr, key) { let best = null; for (const y of arr) { const v = y[key]; if (v == null) continue; if (!best || v < best[key]) best = y; } return best; }
// Counts occurrences of `key` across `arr` and returns the top `n`, most-common first.
function tallyTop(arr, key, n) {
  const m = {};
  for (const y of arr) { const k = y[key]; if (!k) continue; m[k] = (m[k] || 0) + 1; }
  return Object.entries(m).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count).slice(0, n);
}
// Total `paid` per brand, top `n` by spend descending — for the Insights "Spend by brand" chart.
function spendByBrand(n) {
  const m = {};
  for (const y of everOwnedYoyos()) { if (y.paid == null || !y.brand) continue; m[y.brand] = (m[y.brand] || 0) + y.paid; }
  return Object.entries(m).map(([name, amount]) => ({ name, amount })).sort((a, b) => b.amount - a.amount).slice(0, n);
}
// Yoyo counts by composition (mono/bi/tri-material) across the owned
// collection, omitting compositions with none.
function compositionTally() {
  const owned = ownedYoyos();
  return ['BI', 'MN', 'TRI'].map((c) => ({ name: COMP_STYLE[c].name, color: COMP_STYLE[c].color, count: owned.filter((y) => y.composition === c).length })).filter((t) => t.count > 0);
}
function metricCard(value, label, cls = '') {
  return `<div class="metric-card"><div class="metric-value ${cls}">${esc(value)}</div><div class="metric-label">${esc(label)}</div></div>`;
}
// Circular readout dial for the Insights headline metrics.
function insightDial(value, label, tone = '') {
  return `<div class="idial ${tone}"><span class="idial-val">${esc(String(value))}</span><span class="idial-label">${esc(label)}</span></div>`;
}
function insightCard(title, inner) { return inner ? `<div class="insight-card"><h3>${esc(title)}</h3>${inner}</div>` : ''; }

// ---- Gallery (image wall) ----
// A dense wall of lead photos. Captions (brand/model + status) fade in on
// hover, or can be pinned on for every tile via the toolbar toggle. Photo-less
// yoyos are omitted — this view is about the images. Clicking a tile opens the
// detail modal, stepping through the gallery's own ordered list.
let galleryShowInfo = false;
let gallerySize = 'md';

// Owned yoyos that actually have a photo, favourites surfaced first so the wall
// opens on the good stuff (otherwise the collection's brand order is kept).
function galleryYoyos() {
  return ownedYoyos()
    .filter((y) => y.photos && y.photos[0])
    .sort((a, b) => (b.favorite ? 1 : 0) - (a.favorite ? 1 : 0));
}

function renderGallery() {
  const wrap = $('#viewGallery');
  const list = galleryYoyos();
  const total = ownedYoyos().length;
  const missing = total - list.length;
  const bar = `<section class="gallery-bar">
      <button id="galInfoBtn" class="btn btn-ghost" aria-pressed="${galleryShowInfo}" title="Pin brand & model on every tile">${SVG.tag} Info</button>
      <label class="inline-label">Size
        <select id="galSize" class="select select-sm">
          <option value="sm"${gallerySize === 'sm' ? ' selected' : ''}>Small</option>
          <option value="md"${gallerySize === 'md' ? ' selected' : ''}>Medium</option>
          <option value="lg"${gallerySize === 'lg' ? ' selected' : ''}>Large</option>
        </select>
      </label>
      <span class="ctrl-spacer"></span>
      <span class="gallery-count">${list.length} photo${list.length === 1 ? '' : 's'}${missing > 0 ? ` · ${missing} without` : ''}</span>
    </section>`;

  if (!list.length) {
    wrap.innerHTML = bar + '<div class="empty"><strong>No photos yet</strong><span>Add photos to your yoyos and they’ll appear here as a wall.</span></div>';
    wireGalleryBar();
    return;
  }

  const ids = list.map((y) => y.id);
  const tiles = list.map((y) => {
    const p = y.photos[0];
    const badge = isForSale(y.sale_status) ? `<span class="gal-badge sale">${esc(y.sale_status)}</span>`
      : y.sale_status === 'Sold' ? '<span class="gal-badge sold">Sold</span>' : '';
    const fav = y.favorite ? `<span class="gal-fav">${SVG.star}</span>` : '';
    return `<button class="gallery-tile" data-gal="${y.id}" aria-label="${esc(y.brand)} ${esc(y.model)}">
        <img src="${esc(p.thumbUrl || p.url)}" alt="${esc(y.brand)} ${esc(y.model)}" loading="lazy" decoding="async" data-fallback="${esc(p.url)}" />
        ${fav}${badge}
        <span class="gal-cap"><span class="gal-brand">${esc(y.brand) || '—'}</span><span class="gal-model">${esc(y.model)}</span></span>
      </button>`;
  }).join('');

  wrap.innerHTML = bar + `<section class="gallery-grid ${galleryShowInfo ? 'show-info' : ''}" data-size="${gallerySize}">${tiles}</section>`;
  wrap.querySelectorAll('[data-gal]').forEach((el) =>
    el.addEventListener('click', () => openDetail(Number(el.dataset.gal), ids)));
  wireGalleryBar();
}

// Toggle info-pin and size in place (no full re-render → no image reflow flash).
function wireGalleryBar() {
  const info = $('#galInfoBtn');
  if (info) info.addEventListener('click', () => {
    galleryShowInfo = !galleryShowInfo;
    info.setAttribute('aria-pressed', String(galleryShowInfo));
    const g = $('#viewGallery .gallery-grid'); if (g) g.classList.toggle('show-info', galleryShowInfo);
  });
  const size = $('#galSize');
  if (size) size.addEventListener('change', () => {
    // Coerce to the known set so the value can never be anything but sm/md/lg
    // when it's interpolated into markup (data-size).
    gallerySize = ['sm', 'md', 'lg'].includes(size.value) ? size.value : 'md';
    const g = $('#viewGallery .gallery-grid'); if (g) g.setAttribute('data-size', gallerySize);
  });
}

// ---- Insights helpers: yoyo of the day + spec averages ----
// Deterministic pick that's stable for a calendar day and rotates daily.
// Prefers photographed yoyos so the feature always has an image; orders the
// pool by id so the choice doesn't jump around when the collection's sort does.
function yoyoOfTheDay(list) {
  if (!list.length) return null;
  const withPhoto = list.filter((y) => y.photos && y.photos[0]);
  const pool = (withPhoto.length ? withPhoto : list).slice().sort((a, b) => a.id - b.id);
  const now = new Date();
  const dayNum = Math.floor(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()) / 86400000);
  return pool[dayNum % pool.length];
}

function avgSpec(list, key) {
  const vals = list.map((y) => y[key]).filter((v) => v != null && !Number.isNaN(Number(v)));
  return vals.length ? vals.reduce((a, b) => a + Number(b), 0) / vals.length : null;
}

function yotdHTML(list) {
  // For the owner the pick leans toward neglected yoyos (see yotdPool).
  const y = yoyoOfTheDay(yotdPool(list));
  if (!y) return '';
  const p = y.photos && y.photos[0];
  const media = p
    ? `<img src="${esc(p.thumbUrl || p.url)}" alt="${esc(y.brand)} ${esc(y.model)}" loading="lazy" data-fallback="${esc(p.url)}" />`
    : '<span class="placeholder"></span>';
  const chips = [];
  if (y.composition) chips.push(esc(fmtField('composition', y.composition)));
  if (y.condition) chips.push(esc(y.condition));
  if (y.color) chips.push(esc(y.color));
  const specs = [];
  if (y.weight_g != null) specs.push(`${trimNum(y.weight_g)} g`);
  if (y.diameter_mm != null) specs.push(`${trimNum(y.diameter_mm)} mm`);
  if (y.width_mm != null) specs.push(`${trimNum(y.width_mm)} mm wide`);
  return `<div class="yotd" data-arr="${y.id}" role="button" tabindex="0" aria-label="Yoyo of the day: ${esc(y.brand)} ${esc(y.model)}">
      <div class="yotd-media">${media}</div>
      <div class="yotd-body">
        <div class="yotd-eyebrow">${SVG.star}<span>Yoyo of the day</span></div>
        <div class="yotd-name">${esc(y.brand)} ${esc(y.model)}</div>
        ${chips.length ? `<div class="yotd-chips">${chips.map((c) => `<span class="tag">${c}</span>`).join('')}</div>` : ''}
        ${specs.length ? `<div class="yotd-specs">${specs.join(' · ')}</div>` : ''}
      </div>
    </div>`;
}

function avgSpecsHTML(list) {
  const defs = [
    { key: 'weight_g', label: 'Avg weight', unit: ' g' },
    { key: 'diameter_mm', label: 'Avg diameter', unit: ' mm' },
    { key: 'width_mm', label: 'Avg width', unit: ' mm' },
    { key: 'gap_mm', label: 'Avg gap', unit: ' mm' },
  ];
  const cards = defs.map((d) => {
    const v = avgSpec(list, d.key);
    return v == null ? '' : metricCard(v.toFixed(1) + d.unit, d.label);
  }).join('');
  return cards ? insightCard('Average specs', `<div class="metrics-grid">${cards}</div>`) : '';
}

// ---- Insights: archetype, roulette, real-life trivia, milestones ----
// Private to the owner unless they turn on "Share the fun Insights sections"
// in Settings (publicInsights). Visitors' data has no prices and no in_hand
// (see PUBLIC_KEYS in server.js), so each of these copes with fields missing.
const pctOf = (n, total) => Math.round((n / total) * 100);
// The usable (positive) values of a numeric spec. 0 means "not filled in".
function specValues(list, key) { return list.map((y) => Number(y[key])).filter((v) => v > 0); }
const meanOf = (vals) => (vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null);

// Names the collector's style. The first rule that fits wins, so the result
// depends only on the collection. A spec has to be filled in on at least a third
// of the collection to count, or one measured yoyo could speak for all of them.
// `badgeIcon` is a key of SVG.
function collectorArchetype(owned, isOwner) {
  const n = owned.length;
  const enough = (known) => known > 0 && known >= n / 3;

  const comp = owned.filter((y) => y.composition);
  const metal = comp.filter((y) => y.composition === 'BI' || y.composition === 'TRI').length;
  if (enough(comp.length) && metal > comp.length / 2) {
    return { title: 'Bimetal Maximalist', subtitle: `${pctOf(metal, comp.length)}% bi-material or tri-material. Rim weight is a way of life.`, badgeIcon: 'layers' };
  }
  const shaped = owned.filter((y) => y.shape);
  const [top, next] = tallyTop(shaped, 'shape', 2);
  if (enough(shaped.length) && /^organic$/i.test(top.name.trim()) && (!next || top.count > next.count)) {
    return { title: 'Organic Purist', subtitle: `Organic is the most common shape here, at ${pctOf(top.count, shaped.length)}%. Curves over corners.`, badgeIcon: 'leaf' };
  }
  const diameters = specValues(owned, 'diameter_mm');
  if (enough(diameters.length) && meanOf(diameters) < 53) {
    return { title: 'Pocket & Undersized', subtitle: `The average throw is just ${meanOf(diameters).toFixed(1)} mm across. Small yoyo, big tricks.`, badgeIcon: 'shrink' };
  }
  const widths = specValues(owned, 'width_mm');
  if (enough(widths.length) && meanOf(widths) >= 46) {
    return { title: 'Wide-Body Shredder', subtitle: `The average throw is ${meanOf(widths).toFixed(1)} mm wide. Hard to miss the string.`, badgeIcon: 'width' };
  }
  const [brand] = tallyTop(owned, 'brand', 1);
  if (brand && brand.count > 1 && brand.count / n > 0.4) {
    return { title: 'Brand Loyalist', subtitle: `${pctOf(brand.count, n)}% of the collection is ${brand.name}. They know what they like.`, badgeIcon: 'heart' };
  }
  const discounts = isOwner ? owned.map((y) => y.percent_off).filter((v) => v != null) : [];
  if (enough(discounts.length) && meanOf(discounts) >= 20) {
    return { title: 'Deal Sniper', subtitle: `${Math.round(meanOf(discounts))}% off retail on average. Patience pays.`, badgeIcon: 'tag' };
  }
  return { title: 'Balanced Connoisseur', subtitle: 'A little of everything, and no single style in charge.', badgeIcon: 'scale' };
}
function archetypeHTML(owned, isOwner) {
  if (!owned.length) return '';
  const a = collectorArchetype(owned, isOwner);
  return `<section class="archetype" aria-label="Throw archetype"><span class="archetype-badge">${SVG[a.badgeIcon]}</span>
      <div><div class="yotd-eyebrow">${isOwner ? 'Your throw archetype' : 'Throw archetype'}</div>
      <h3 class="archetype-title">${esc(a.title)}</h3><p class="archetype-sub">${esc(a.subtitle)}</p></div></section>`;
}

const ROULETTE_MOODS = [
  { key: 'any', label: 'Surprise me', none: 'Nothing in hand to pick from yet.' },
  { key: 'light', label: 'Light & floaty', none: 'Add some weights first, then spin for a light one.' },
  { key: 'heavy', label: 'Heavy hitter', none: 'Add some weights first, then spin for a heavy one.' },
  { key: 'fav', label: 'Favorites', none: 'No favorites in hand yet. Star a few, then spin.' },
];
const ROULETTE_PROMPTS = [
  'Give this one 10 minutes today.', 'Fresh string, then see what happens.',
  'Land your favorite trick on this one.', 'Take it along today.', 'Try something new with it.',
];
// The yoyos a mood can land on. Light and heavy are relative: the lightest or
// heaviest third of what's in hand (plus ties), so they suit any collection.
function roulettePool(owned, mood) {
  const pool = owned.filter((y) => y.in_hand === undefined || y.in_hand); // visitors aren't told in_hand
  if (mood === 'fav') return pool.filter((y) => y.favorite);
  if (mood !== 'light' && mood !== 'heavy') return pool;
  const dir = mood === 'light' ? 1 : -1;
  const weighed = pool.filter((y) => y.weight_g > 0).sort((a, b) => dir * (a.weight_g - b.weight_g));
  if (!weighed.length) return [];
  const cut = weighed[Math.ceil(weighed.length / 3) - 1].weight_g;
  return weighed.filter((y) => dir * (y.weight_g - cut) <= 0);
}
// A random match, or null. Skips `lastId` when there's anything else to land on.
function pickRouletteYoyo(owned, mood, lastId = null, rand = Math.random) {
  const pool = roulettePool(owned, mood);
  const fresh = pool.filter((y) => y.id !== lastId);
  const from = fresh.length ? fresh : pool;
  return from.length ? from[Math.floor(rand() * from.length)] : null;
}
// Kept outside the view so a re-render (a save, a sync) doesn't lose the result.
const roulette = { mood: 'any', id: null, prompt: '' };
function rouletteFaceHTML(y) {
  return `${thumbHTML(y, 'roulette-thumb')}<span class="roulette-name">${esc(y.brand)} ${esc(y.model)}</span>`;
}
function rouletteHTML(owned) {
  const landed = owned.find((y) => y.id === roulette.id);
  return `<section class="roulette" id="roulette" aria-label="Throw Roulette">
      <div class="yotd-eyebrow">${SVG.shuffle}<span>Throw Roulette</span></div>
      <div class="roulette-moods" role="group" aria-label="Mood">${ROULETTE_MOODS.map((m) =>
        `<button type="button" class="filter-chip${m.key === roulette.mood ? ' active' : ''}" data-mood="${m.key}" aria-pressed="${m.key === roulette.mood}">${esc(m.label)}</button>`).join('')}</div>
      <div class="roulette-face">${landed ? rouletteFaceHTML(landed) : '<span class="roulette-thumb"></span><span class="roulette-name">What should I throw?</span>'}</div>
      <p class="roulette-prompt" aria-live="polite">${landed ? esc(roulette.prompt) : 'Choose a mood and spin.'}</p>
      <div class="roulette-actions">
        <button type="button" class="btn btn-primary btn-sm" data-spin>${landed ? 'Spin again' : 'Pick a throw for me'}</button>
        <button type="button" class="btn btn-ghost btn-sm${landed ? '' : ' hidden'}" data-open>See details</button>
      </div>
    </section>`;
}
function wireRoulette(wrap) {
  const box = wrap.querySelector('#roulette');
  if (!box) return;
  const face = box.querySelector('.roulette-face');
  const prompt = box.querySelector('.roulette-prompt');
  const spin = box.querySelector('[data-spin]');
  const open = box.querySelector('[data-open]');
  box.querySelectorAll('[data-mood]').forEach((b) => b.addEventListener('click', () => {
    roulette.mood = b.dataset.mood;
    box.querySelectorAll('[data-mood]').forEach((o) => {
      o.classList.toggle('active', o === b);
      o.setAttribute('aria-pressed', String(o === b));
    });
  }));
  open.addEventListener('click', () => { if (roulette.id != null) openDetail(roulette.id); });
  spin.addEventListener('click', () => {
    if (box.classList.contains('spinning')) return;
    const owned = ownedYoyos();
    const mood = ROULETTE_MOODS.find((m) => m.key === roulette.mood);
    const y = pickRouletteYoyo(owned, mood.key, roulette.id);
    if (!y) { prompt.textContent = mood.none; return; }
    const land = () => {
      if (!box.isConnected) return; // the view was re-rendered or left mid-spin
      box.classList.remove('spinning');
      roulette.id = y.id;
      roulette.prompt = `${`${y.brand} ${y.model}`.trim()}: ${ROULETTE_PROMPTS[Math.floor(Math.random() * ROULETTE_PROMPTS.length)]}`;
      face.innerHTML = rouletteFaceHTML(y);
      prompt.textContent = roulette.prompt;
      spin.textContent = 'Spin again';
      open.classList.remove('hidden');
    };
    const pool = roulettePool(owned, mood.key);
    if (prefersReducedMotion() || pool.length < 2) { land(); return; }
    box.classList.add('spinning');
    open.classList.add('hidden');
    prompt.textContent = 'Spinning…';
    // Flick through a few candidates, each a little slower than the last.
    const STEPS = 9;
    let i = 0;
    const tick = () => {
      if (!box.isConnected) return;
      if (i === STEPS) { land(); return; }
      face.innerHTML = rouletteFaceHTML(pool[Math.floor(Math.random() * pool.length)]);
      i += 1;
      setTimeout(tick, 50 + i * 16);
    };
    tick();
  });
}

const QUARTER_G = 5.67;         // US quarter
const BOWLING_BALL_G = 3629;    // an 8 lb ball
// Heights to measure the stack against, shortest first.
const LANDMARKS = [
  { m: 0.38, name: 'a bowling pin' },
  { m: 2.03, name: 'a standard door' },
  { m: 3.05, name: 'a regulation basketball hoop' },
  { m: 4.38, name: 'a London double-decker bus' },
  { m: 5.5, name: 'a tall giraffe' },
  { m: 13.7, name: 'a Hollywood Sign letter' },
];
const plural = (n, one, many = `${one}s`) => `${Number(n).toLocaleString()} ${n === 1 ? one : many}`;
// Aggregate specs as everyday comparisons. Each tile is left out when there's
// nothing to add up, and says how many yoyos it covers when some have no value.
function collectionTriviaHTML(owned) {
  const sum = (key) => specValues(owned, key).reduce((a, b) => a + b, 0);
  const coverage = (key) => {
    const known = specValues(owned, key).length;
    return known < owned.length ? ` Counting the ${known} of ${owned.length} with a ${key === 'weight_g' ? 'weight' : 'diameter'}.` : '';
  };
  const tiles = [];
  const grams = sum('weight_g');
  if (grams) {
    const quarters = plural(Math.round(grams / QUARTER_G), 'US quarter');
    const balls = (grams / BOWLING_BALL_G).toFixed(1);
    tiles.push({
      label: 'Total weight', value: grams >= 1000 ? `${(grams / 1000).toFixed(2)} kg` : `${Math.round(grams)} g`,
      text: (grams >= BOWLING_BALL_G ? `About as heavy as ${balls} eight-pound bowling balls, or ${quarters}.` : `About as heavy as ${quarters}.`) + coverage('weight_g'),
    });
  }
  const metres = sum('diameter_mm') / 1000;
  if (metres) {
    const beaten = LANDMARKS.filter((l) => metres > l.m).pop();
    tiles.push({
      label: 'Stacked edge to edge', value: metres >= 1 ? `${metres.toFixed(2)} m` : `${Math.round(metres * 100)} cm`,
      text: (beaten ? `Taller than ${beaten.name} (${beaten.m} m).` : `Not yet as tall as ${LANDMARKS[0].name} (${LANDMARKS[0].m} m).`) + coverage('diameter_mm'),
    });
  }
  // body_material lists several at once ("6061 AL, SS"), so count each one.
  const distinct = (key) => new Set(owned.flatMap((y) => String(y[key] || '').split(key === 'body_material' ? /[,/+&]/ : /$^/))
    .map((s) => s.trim().toLowerCase()).filter(Boolean)).size;
  const brands = distinct('brand'), finishes = distinct('finish'), materials = distinct('body_material');
  const rest = [finishes && plural(finishes, 'finish', 'finishes'), materials && plural(materials, 'material')].filter(Boolean);
  if (brands) {
    tiles.push({
      label: 'On the shelf', value: plural(brands, 'brand'),
      text: rest.length ? `In ${rest.join(' and ')}, all ready to spin.` : 'All ready to spin.',
    });
  }
  return tiles.length ? insightCard('The collection in real life', `<div class="trivia">${tiles.map((t) =>
    `<div class="trivia-tile"><div class="trivia-label">${esc(t.label)}</div><div class="trivia-value">${esc(t.value)}</div><div class="trivia-text">${esc(t.text)}</div></div>`).join('')}</div>`) : '';
}

// Badges as { name, icon, have, need, hint }; earned once have >= need. The size
// badges are a ladder, so only the next rung up is listed as still locked.
function collectorMilestones(owned, isOwner) {
  const count = (fn) => owned.filter(fn).length;
  const ladder = [['First Throw', 1], ["Baker's Dozen", 13], ['Quarter Century', 25], ['Half Century', 50], ['Century Club', 100]]
    .map(([name, need]) => ({ name, icon: 'award', have: owned.length, need, hint: need === 1 ? 'Own a yoyo' : `Own ${need} yoyos` }));
  const nextRung = ladder.findIndex((b) => b.have < b.need);
  const list = nextRung < 0 ? ladder : ladder.slice(0, nextRung + 1);
  list.push(
    { name: 'Tri-Metal Club', icon: 'layers', have: count((y) => y.composition === 'TRI'), need: 1, hint: 'Own a tri-material yoyo' },
    { name: 'Mono-Metal Loyalist', icon: 'heart', have: count((y) => y.composition === 'MN'), need: 10, hint: 'Own 10 mono-material yoyos' },
    { name: 'Globe Trotter', icon: 'globe', have: new Set(owned.map((y) => y.brand).filter(Boolean)).size, need: 5, hint: 'Own 5 different brands' },
    { name: 'Shutterbug', icon: 'camera', have: owned.reduce((a, y) => a + (y.photos || []).length, 0), need: 25, hint: 'Add 25 photos' },
  );
  if (isOwner) list.push({ name: 'Bargain Hunter', icon: 'tag', have: count((y) => y.percent_off >= 25), need: 1, hint: 'Buy a yoyo at 25% off or better' });
  return list;
}
function milestonesHTML(owned, isOwner) {
  const all = collectorMilestones(owned, isOwner).map((b) => ({ ...b, earned: b.have >= b.need }));
  const sorted = [...all.filter((b) => b.earned), ...all.filter((b) => !b.earned)];
  return insightCard('Collector milestones', `<ul class="milestones">${sorted.map((b) =>
    `<li class="milestone${b.earned ? ' earned' : ''}" title="${esc(b.hint)}"><span class="milestone-icon">${SVG[b.icon]}</span>` +
    `<span class="milestone-name">${esc(b.name)}</span>` +
    `<span class="milestone-state">${b.earned ? 'Earned' : `${b.have} / ${b.need}`}</span></li>`).join('')}</ul>`);
}

// ---- Insights: geometry map (weight against diameter or width) ----
// Composition colours, shared with the Composition donut. The map also gives
// each one its own marker shape, because two of the greens sit close together.
const COMP_STYLE = {
  BI: { name: 'Bi-material', color: 'var(--accent)', mark: '<circle r="5.5"/>' },
  MN: { name: 'Mono-material', color: 'var(--gold)', mark: '<rect x="-5" y="-5" width="10" height="10" rx="1.5"/>' },
  TRI: { name: 'Tri-material', color: 'var(--green)', mark: '<path d="M0-6.5 6.2 5h-12.4z"/>' },
  Other: { name: 'Other', color: 'var(--muted)', mark: '<path d="M0-6.5 6.5 0 0 6.5-6.5 0z"/>' },
};
const compKey = (y) => (['BI', 'MN', 'TRI'].includes(y.composition) ? y.composition : 'Other');
const GEO_AXES = { diameter_mm: 'Diameter', width_mm: 'Width' };
let geoAxis = 'diameter_mm';

// Round tick values covering lo..hi, about `want` of them.
function niceTicks(lo, hi, want) {
  const step = [0.5, 1, 2, 5, 10, 20, 50, 100, 200].find((s) => (hi - lo) / s <= want) || 500;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) out.push(v);
  return out;
}
function geometryMapHTML(owned, axis = geoAxis, narrow = false) {
  const plotted = (key) => owned.filter((y) => y.weight_g > 0 && y[key] > 0);
  const axes = Object.keys(GEO_AXES).filter((k) => plotted(k).length > 1);
  if (!axes.length) return '';
  const key = axes.includes(axis) ? axis : axes[0];
  const pts = plotted(key).sort((a, b) => a[key] - b[key] || a.weight_g - b.weight_g);

  const W = narrow ? 360 : 720, H = narrow ? 300 : 360;
  const box = { l: 40, r: W - 14, t: 22, b: H - 40 };
  const avgX = meanOf(specValues(owned, key)), avgY = meanOf(specValues(owned, 'weight_g'));
  const range = (vals) => {
    const lo = Math.min(...vals), hi = Math.max(...vals), pad = Math.max((hi - lo) * 0.08, 0.5);
    return [lo - pad, hi + pad];
  };
  const [x0, x1] = range([...pts.map((y) => y[key]), avgX]);
  const [y0, y1] = range([...pts.map((y) => y.weight_g), avgY]);
  const sx = (v) => box.l + ((v - x0) / (x1 - x0)) * (box.r - box.l);
  const sy = (v) => box.b - ((v - y0) / (y1 - y0)) * (box.b - box.t);
  const f = (n) => n.toFixed(1);

  const grid = niceTicks(y0, y1, 6).map((v) =>
    `<line class="scatter-grid" x1="${box.l}" x2="${box.r}" y1="${f(sy(v))}" y2="${f(sy(v))}"/><text class="scatter-tick" x="${box.l - 7}" y="${f(sy(v) + 3.5)}" text-anchor="end">${v}</text>`).join('') +
    niceTicks(x0, x1, narrow ? 6 : 10).map((v) =>
      `<text class="scatter-tick" x="${f(sx(v))}" y="${box.b + 16}" text-anchor="middle">${v}</text>`).join('');
  const ax = sx(avgX), ay = sy(avgY);
  const nearRight = ax > box.r - 80;
  const cross = `<line class="scatter-avg" x1="${f(ax)}" x2="${f(ax)}" y1="${box.t}" y2="${box.b}"/><line class="scatter-avg" x1="${box.l}" x2="${box.r}" y1="${f(ay)}" y2="${f(ay)}"/>` +
    `<text class="scatter-avg-label" x="${f(ax + (nearRight ? -5 : 5))}" y="${box.t - 7}" text-anchor="${nearRight ? 'end' : 'start'}">avg ${avgX.toFixed(1)} mm</text>` +
    `<text class="scatter-avg-label" x="${box.r}" y="${f(ay - 5)}" text-anchor="end">avg ${avgY.toFixed(1)} g</text>`;

  // Yoyos with the same measurements fan out around the spot, so each can be reached.
  const stacked = {};
  const marks = pts.map((y, i) => {
    const c = COMP_STYLE[compKey(y)];
    const spot = `${y[key]}|${y.weight_g}`;
    const k = stacked[spot] = (stacked[spot] ?? -1) + 1;
    const px = sx(y[key]) + 10 * Math.sqrt(k) * Math.cos(k * 2.4), py = sy(y.weight_g) + 10 * Math.sqrt(k) * Math.sin(k * 2.4);
    const name = `${y.brand} ${y.model}`.trim();
    const meta = [`${trimNum(y.weight_g)} g`, `${trimNum(y[key])} mm`, y.color].filter(Boolean).join(' · ');
    return `<g class="scatter-pt" transform="translate(${f(px)} ${f(py)})" fill="${c.color}" data-id="${y.id}" data-x="${f(px)}" data-y="${f(py)}" data-name="${esc(name)}" data-meta="${esc(meta)}" ` +
      `role="button" tabindex="${i ? -1 : 0}" aria-label="${esc(`${name}, ${meta}, ${c.name}`)}">${c.mark}</g>`;
  }).join('');
  const legend = Object.keys(COMP_STYLE).filter((k) => pts.some((y) => compKey(y) === k)).map((k) =>
    `<span class="scatter-key"><svg viewBox="-8 -8 16 16" fill="${COMP_STYLE[k].color}" aria-hidden="true">${COMP_STYLE[k].mark}</svg>${COMP_STYLE[k].name}</span>`).join('');
  const seg = axes.length > 1 ? `<div class="seg" role="group" aria-label="Compare weight with">${axes.map((k) =>
    `<button type="button" class="seg-btn${k === key ? ' active' : ''}" data-geo="${k}" aria-pressed="${k === key}">${GEO_AXES[k]}</button>`).join('')}</div>` : '';
  const left = owned.length - pts.length;
  return `<div class="insight-card" id="geoMap"><div class="scatter-head"><h3>Geometry sweet spot</h3>${seg}</div>
      <div class="scatter-plot"><svg class="scatter-svg" viewBox="0 0 ${W} ${H}" role="group" aria-label="Weight against ${GEO_AXES[key].toLowerCase()} for ${pts.length} yoyos. Use the arrow keys to move between them.">
        ${grid}<text class="scatter-axis" x="${box.l - 7}" y="${box.t - 7}" text-anchor="end">g</text>
        <text class="scatter-axis" x="${(box.l + box.r) / 2}" y="${H - 6}" text-anchor="middle">${GEO_AXES[key]} (mm)</text>
        ${cross}${marks}</svg><div class="scatter-tip hidden" aria-hidden="true"><strong></strong><span></span></div></div>
      <div class="scatter-foot">${legend}${left ? `<span class="scatter-left">${left} not shown, missing ${left === 1 ? 'a measurement' : 'measurements'}</span>` : ''}</div></div>`;
}
function wireGeometryMap(wrap) {
  const card = wrap.querySelector('#geoMap');
  if (!card) return;
  const svg = card.querySelector('.scatter-svg');
  const tip = card.querySelector('.scatter-tip');
  const pts = [...card.querySelectorAll('.scatter-pt')];
  const { width: W, height: H } = svg.viewBox.baseVal;
  let hot = null;
  const show = (p) => {
    if (p === hot) return;
    hot?.classList.remove('hot');
    hot = p;
    tip.classList.toggle('hidden', !p);
    svg.classList.toggle('on-point', !!p);
    if (!p) return;
    p.classList.add('hot');
    tip.firstChild.textContent = p.dataset.name;
    tip.lastChild.textContent = p.dataset.meta;
    const x = p.dataset.x / W, y = p.dataset.y / H;
    tip.style.left = `${x * 100}%`;
    tip.style.top = `${y * 100}%`;
    tip.style.transform = `translate(${-Math.round(x * 100)}%, ${y < 0.3 ? '14px' : 'calc(-100% - 12px)'})`;
  };
  // The closest marker within reach, so small or crowded ones are easy to hit.
  const nearest = (e) => {
    const r = svg.getBoundingClientRect();
    let best = null, bestD = 22;
    for (const p of pts) {
      const d = Math.hypot((p.dataset.x / W) * r.width - (e.clientX - r.left), (p.dataset.y / H) * r.height - (e.clientY - r.top));
      if (d < bestD) { best = p; bestD = d; }
    }
    return best;
  };
  const list = pts.map((p) => Number(p.dataset.id));
  const open = (p) => openDetail(Number(p.dataset.id), list);
  svg.addEventListener('pointermove', (e) => show(nearest(e)));
  svg.addEventListener('pointerleave', () => show(null));
  svg.addEventListener('click', (e) => { const p = nearest(e); if (p) open(p); });
  // One tab stop for the whole map; arrow keys step through it left to right.
  pts.forEach((p, i) => {
    p.addEventListener('focus', () => show(p));
    p.addEventListener('blur', () => show(null));
    p.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(p); return; }
      const step = { ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 }[e.key];
      const to = step && pts[i + step];
      if (!step) return;
      e.preventDefault();
      if (!to) return;
      p.setAttribute('tabindex', '-1');
      to.setAttribute('tabindex', '0');
      to.focus();
    });
  });
  card.querySelectorAll('[data-geo]').forEach((b) => b.addEventListener('click', () => {
    geoAxis = b.dataset.geo;
    card.outerHTML = geometryMapHTML(ownedYoyos(), geoAxis, narrowScreen());
    wireGeometryMap(wrap);
    wrap.querySelector(`[data-geo="${geoAxis}"]`)?.focus();
  }));
}
const narrowScreen = () => window.matchMedia('(max-width: 620px)').matches;

// ---- Insights: money and acquisitions (owner only) ----
// What a yoyo is worth now: market value, else retail, else what it cost.
const estValueOf = (y) => y.market_value ?? y.retail ?? y.paid ?? null;
// `gain` covers only yoyos with a price paid. One without would otherwise count
// its whole value as profit (the same rule as savingsOf).
function portfolioTotals(owned, totalPaid, recovered) {
  const sum = (list, fn) => list.reduce((a, y) => a + fn(y), 0);
  const priced = owned.filter((y) => y.paid != null);
  const discounts = owned.map((y) => y.percent_off).filter((v) => v != null);
  return {
    value: sum(owned, (y) => estValueOf(y) ?? 0),
    gain: priced.length ? sum(priced, (y) => estValueOf(y) - y.paid) : null,
    net: totalPaid - recovered,
    avgPaid: priced.length ? sum(priced, (y) => y.paid) / priced.length : null,
    saved: discounts.length ? savingsOf(owned).saved : null,
    avgDiscount: meanOf(discounts),
  };
}
function portfolioHTML(owned, soldYoyos, totalPaid, recovered) {
  if (![...owned, ...soldYoyos].some((y) => estValueOf(y) != null)) return '';
  const t = portfolioTotals(owned, totalPaid, recovered);
  const signed = (n) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${money0(Math.abs(n))}`;
  const tone = (n) => (n > 0 ? 'green' : n < 0 ? 'red' : '');
  const cards = [
    metricCard(money0(t.value), 'Est. portfolio value', 'accent'),
    t.gain == null ? '' : metricCard(signed(t.gain), 'Value vs. paid', tone(t.gain)),
    metricCard(t.net < 0 ? signed(t.net) : money0(t.net), 'Net hobby spend'),
    t.avgPaid == null ? '' : metricCard(money0(t.avgPaid), 'Avg paid / throw'),
    t.saved == null ? '' : metricCard(signed(t.saved), 'Saved vs. retail', tone(t.saved)),
    t.avgDiscount == null ? '' : metricCard(`${t.avgDiscount < 0 ? '−' : ''}${Math.abs(t.avgDiscount).toFixed(1)}%`, 'Avg discount'),
  ].join('');
  const unpaid = owned.filter((y) => y.paid == null && estValueOf(y) != null).length;
  const notes = ['Value uses market value when set, then retail, then price paid.'];
  if (unpaid) notes.push(`Value vs. paid leaves out ${plural(unpaid, 'yoyo')} with no price paid.`);
  if (soldYoyos.length) notes.push(`Net spend is after ${money0(recovered)} back from ${plural(soldYoyos.length, 'sale')}.`);
  return insightCard('Portfolio & net spend', `<div class="metrics-grid">${cards}</div><p class="insight-foot">${esc(notes.join(' '))}</p>` +
    '<button type="button" class="btn btn-ghost btn-sm catalog-open-btn" data-catalog>Insurance catalog…</button>');
}
// Yoyos still owned, by the year they were bought. Empty years in between stay
// in, so gaps show as gaps.
function acquisitionYears(owned) {
  const tally = {};
  for (const y of owned) {
    const year = (String(y.purchase_date || '').match(/\b(?:19|20)\d{2}\b/) || [])[0];
    if (year) tally[year] = (tally[year] || 0) + 1;
  }
  const years = Object.keys(tally).map(Number);
  const out = [];
  for (let y = Math.min(...years); y <= Math.max(...years); y++) out.push({ label: String(y), count: tally[y] || 0 });
  return out;
}
function acquisitionHTML(owned) {
  const years = acquisitionYears(owned);
  if (!years.length) return '';
  const undated = owned.length - years.reduce((a, b) => a + b.count, 0);
  return insightCard('Acquisitions by year', histogramSVG(years, 'var(--accent)') +
    (undated ? `<p class="insight-foot">${plural(undated, 'yoyo')} with no purchase date ${undated === 1 ? 'is' : 'are'} not counted.</p>` : ''));
}

// Renders the Insights view: the playful sections, headline metrics, the
// geometry map, standout yoyos and the charts. Financial metrics (portfolio,
// spend, savings, best deal, acquisitions) are always owner-only, whatever
// publicInsights says.
function renderInsights() {
  const wrap = $('#viewInsights');
  if (!everOwnedYoyos().length) { wrap.innerHTML = '<div class="insight-note">Add some yoyos to see insights.</div>'; return; }
  const admin = isOwnerState;
  // Owned = the active collection. Sold yoyos still count toward lifetime
  // spend (Total paid / Recovered / Net spent) but not collection metrics.
  const owned = ownedYoyos();
  const count = owned.length;
  const inHand = owned.filter((y) => y.in_hand).length;
  const totalRetail = owned.reduce((a, y) => a + (y.retail || 0), 0);
  const totalPaid = everOwnedYoyos().reduce((a, y) => a + (y.paid || 0), 0);
  const soldYoyos = yoyos.filter(isSold);
  const recovered = soldYoyos.reduce((a, y) => a + recoveredAmount(y), 0);
  const nets = soldYoyos.map(saleNet).filter((v) => v != null);
  const totalNet = nets.length ? nets.reduce((a, b) => a + b, 0) : null;

  let metrics = insightDial(String(count), 'Throws');
  if (admin) {
    metrics += insightDial(String(inHand), 'In hand');
    metrics += insightDial(String(count - inHand), 'On the way', 'soft');
    metrics += insightDial(money0(totalRetail), 'Retail value', 'accent');
    metrics += insightDial(money0(totalPaid), 'Total paid');
    metrics += insightDial(money0(recovered), 'Recovered', 'gold');
    if (soldYoyos.length && totalNet != null) {
      metrics += insightDial(`${totalNet >= 0 ? '+' : '−'}${money0(Math.abs(totalNet))}`, 'Sale net', totalNet >= 0 ? 'soft' : '');
    }
  } else {
    metrics += insightDial(String(new Set(owned.map((y) => y.brand).filter(Boolean)).size), 'Brands');
  }

  const standouts = [];
  if (admin) { const y = maxBy(owned, 'retail'); if (y) standouts.push({ icon: SVG.gem, label: 'Most valuable', y, value: money(y.retail) }); }
  if (admin) { const y = maxBy(owned.filter((x) => (x.percent_off || 0) > 0), 'percent_off'); if (y) standouts.push({ icon: SVG.tag, label: 'Best deal', y, value: `${y.percent_off}% off` }); }
  { const y = maxBy(owned, 'weight_g'); if (y) standouts.push({ icon: SVG.scale, label: 'Heaviest', y, value: `${trimNum(y.weight_g)} g` }); }
  { const y = minBy(owned, 'weight_g'); if (y) standouts.push({ icon: SVG.feather, label: 'Lightest', y, value: `${trimNum(y.weight_g)} g` }); }
  { const y = maxBy(owned, 'width_mm'); if (y) standouts.push({ icon: SVG.width, label: 'Widest', y, value: `${trimNum(y.width_mm)} mm` }); }
  { const y = maxBy(owned, 'diameter_mm'); if (y) standouts.push({ icon: SVG.diameter, label: 'Largest diameter', y, value: `${trimNum(y.diameter_mm)} mm` }); }
  {
    const shots = (y) => (y.photos || []).length;
    const y = owned.reduce((best, x) => (shots(x) > (best ? shots(best) : 1) ? x : best), null); // one photo isn't a standout
    if (y) standouts.push({ icon: SVG.camera, label: 'Most photographed', y, value: `${shots(y)} photos` });
  }
  // From the throw log: most thrown, and the current streak (which has no yoyo).
  standouts.push(...throwStandouts(owned));
  const standoutsHTML = standouts.length ? insightCard('Standouts',
    `<div class="standouts">${standouts.map((s) =>
      `<div class="standout-row${s.y ? '' : ' static'}"${s.y ? ` data-arr="${s.y.id}" role="button" tabindex="0"` : ''}><span class="standout-icon">${s.icon}</span>${s.y ? thumbHTML(s.y, 'standout-thumb') : ''}` +
      `<div class="standout-main"><div class="standout-label">${esc(s.label)}</div><div class="standout-name">${s.y ? `${esc(s.y.brand)} ${esc(s.y.model)}` : esc(s.name)}</div></div>` +
      `<span class="standout-value">${esc(s.value)}</span></div>`).join('')}</div>`) : '';

  const brandRows = tallyTop(owned.filter((y) => y.brand), 'brand', 8).map((t) => ({ name: t.name, value: t.count, display: String(t.count), filt: `brands:${t.name}` }));
  const brandChart = insightCard('Top brands', barChart(brandRows, 'var(--accent)'));
  let spendChart = '';
  if (admin) {
    const spend = spendByBrand(6).map((t) => ({ name: t.name, value: t.amount, display: money0(t.amount), filt: `brands:${t.name}` }));
    spendChart = insightCard('Spend by brand', barChart(spend, 'var(--green)'));
  }
  // Composition as a donut (categorical breakdown reads better as a ring than
  // bars) and the collection's price-band shape as a distribution histogram —
  // the two most telling "at a glance" views. Colours ride design tokens so
  // both design languages theme them.
  const compData = compositionTally().map((t) => ({ name: t.name, value: t.count, display: String(t.count), color: t.color }));
  const compCard = compData.length ? insightCard('Composition', donutSVG(compData)) : '';
  const priceCard = admin && owned.some((y) => y.retail != null || y.paid != null)
    ? insightCard('By price', histogramSVG(priceBuckets(owned), 'var(--accent)')) : '';
  const chartGrid = (compCard || priceCard) ? `<div class="chart-grid">${compCard}${priceCard}</div>` : '';

  const tallyCard = (title, key) => insightCard(title, barChart(
    tallyTop(owned, key, 8).map((t) => ({ name: t.name, value: t.count, display: String(t.count) })), 'var(--accent)'));
  const shapeCard = tallyCard('By shape', 'shape');
  const bearingCard = tallyCard('By bearing', 'bearing_size');
  const specGrid = (shapeCard || bearingCard) ? `<div class="chart-grid">${shapeCard}${bearingCard}</div>` : '';

  const note = !admin ? `<div class="insight-note">${SVG.lock}<span>Log in to see value, savings, and spending insights.</span></div>` : '';
  // The playful sections are the owner's own unless they chose to share them.
  const fun = admin || publicInsights;
  const yotd = yotdHTML(owned);
  wrap.innerHTML = [
    fun ? archetypeHTML(owned, admin) : '',
    fun && owned.length ? `<div class="insight-duo">${yotd}${rouletteHTML(owned)}</div>` : yotd,
    `<div class="metric-dials">${metrics}</div>`,
    note,
    admin ? portfolioHTML(owned, soldYoyos, totalPaid, recovered) : '',
    fun ? collectionTriviaHTML(owned) + milestonesHTML(owned, admin) : '',
    geometryMapHTML(owned, geoAxis, narrowScreen()),
    avgSpecsHTML(owned), standoutsHTML, throwInsightsHTML(owned), chartGrid, specGrid,
    admin ? acquisitionHTML(owned) : '',
    brandChart, spendChart,
  ].join('');
  const onActivate = (el, fn) => {
    el.addEventListener('click', fn);
    el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } });
  };
  wrap.querySelectorAll('[data-arr]').forEach((el) => onActivate(el, () => openDetail(Number(el.dataset.arr))));
  wrap.querySelectorAll('[data-filt]').forEach((el) => onActivate(el, () => applyQuickFilter(el.dataset.filt)));
  wrap.querySelector('[data-catalog]')?.addEventListener('click', openCatalog);
  wireRoulette(wrap);
  wireGeometryMap(wrap);
  wireThrowInsights(wrap);
}

// ---- Insurance catalog (owner only) ----
// A printable record of what is owned and what it is worth. The sheet shows the
// page itself; the @media print rules in styles.css print only that page. The
// server never sends prices to a visitor, whatever this view does.
function catalogItems(owned, withOnOrder) {
  const name = (y) => `${y.brand} ${y.model} ${y.color}`;
  return owned.filter((y) => y.in_hand || withOnOrder)
    .sort((a, b) => name(a).localeCompare(name(b), undefined, { sensitivity: 'base', numeric: true }));
}
function catalogTotals(items) {
  return {
    count: items.length,
    paid: items.reduce((a, y) => a + (y.paid ?? 0), 0),
    value: items.reduce((a, y) => a + (estValueOf(y) ?? 0), 0),
    unvalued: items.filter((y) => estValueOf(y) == null).length,
    unpaid: items.filter((y) => y.paid == null).length,
  };
}
function catalogHTML(items, { owner = '', date = '', photos = true } = {}) {
  const t = catalogTotals(items);
  const line = (parts) => { const s = parts.filter(Boolean).map(esc).join(' · '); return s ? `<div>${s}</div>` : ''; };
  const rows = items.map((y, i) => {
    const p = y.photos?.[0];
    // Not loading="lazy": a photo that was never scrolled to would print blank.
    const img = p ? `<img src="${esc(p.thumbUrl || p.url)}" alt="" data-fallback="${esc(p.url)}">` : '';
    const value = estValueOf(y);
    const basis = y.market_value != null ? 'Estimate' : y.retail != null ? 'Retail' : 'Price paid';
    return `<tr>
      <td class="cat-n">${i + 1}</td>
      ${photos ? `<td class="cat-photo">${img}</td>` : ''}
      <td><strong>${esc(`${y.brand} ${y.model}`.trim() || 'Unnamed yoyo')}</strong>
        ${line([y.color])}${line([y.body_material, y.edition, y.serial_number && `Serial ${y.serial_number}`, y.signature])}</td>
      <td>${esc(y.condition)}${y.in_hand ? '' : '<div>On order</div>'}</td>
      <td>${esc(y.purchase_date)}${line([y.seller])}</td>
      <td class="cat-num">${y.paid == null ? '—' : money(y.paid)}</td>
      <td class="cat-num cat-value">${value == null ? '—' : `${money(value)} <small>${basis}</small>`}</td>
    </tr>`;
  }).join('');
  const notes = [
    'Value is the owner’s estimate when there is one, then the retail price, then the price paid. It is not an appraisal.',
    t.unvalued ? `Total value leaves out ${plural(t.unvalued, 'yoyo')} with no price on record.` : '',
    t.unpaid ? `Total paid leaves out ${plural(t.unpaid, 'yoyo')} with no price paid.` : '',
  ].filter(Boolean).join(' ');
  return `<header class="cat-head">
      <div><h1>Yoyo collection</h1><p>${[owner, date && `Prepared ${date}`].filter(Boolean).map(esc).join(' · ')}</p></div>
      <dl><div><dt>Yoyos</dt><dd>${t.count}</dd></div><div><dt>Total paid</dt><dd>${money(t.paid)}</dd></div><div><dt>Total value</dt><dd>${money(t.value)}</dd></div></dl>
    </header>
    <table class="cat-table">
      <thead><tr><th>#</th>${photos ? '<th>Photo</th>' : ''}<th>Yoyo</th><th>Condition</th><th>Purchased</th><th class="cat-num">Paid</th><th class="cat-num">Value</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
    <p class="cat-note">${notes}</p>`;
}
let titleBeforeCatalog = '';
function renderCatalog() {
  $('#catalogPaper').innerHTML = catalogHTML(catalogItems(ownedYoyos(), $('#catalogOnOrder').checked), {
    owner: $('#catalogOwner').value.trim(),
    date: new Date().toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }),
    photos: $('#catalogPhotos').checked,
  });
}
function openCatalog() {
  if (!isOwnerState) return;
  noteOpener();
  closePopovers();
  renderCatalog();
  // Browsers offer the page's title as the PDF's file name.
  titleBeforeCatalog = document.title;
  document.title = `Yoyo insurance catalog ${localDay()}`;
  document.body.classList.add('catalog-open');
  $('#catalogModal').classList.remove('hidden');
  focusSheet('#catalogModal');
}
function closeCatalog() {
  $('#catalogModal').classList.add('hidden');
  document.body.classList.remove('catalog-open');
  document.title = titleBeforeCatalog;
  restoreOpener();
}
// Prints once every photo has loaded or failed for good (its full-size fallback
// too), but doesn't wait forever for one that never arrives.
async function printCatalog() {
  const btn = $('#catalogPrint');
  btn.disabled = true;
  const settled = (img) => img.complete && (img.naturalWidth || img.dataset.fellBack);
  const giveUp = Date.now() + 15_000;
  while (Date.now() < giveUp && ![...document.querySelectorAll('#catalogPaper img')].every(settled)) {
    await new Promise((r) => setTimeout(r, 100));
  }
  btn.disabled = false;
  if (!$('#catalogModal').classList.contains('hidden')) window.print();
}

// ---- Detail (read-only) modal ----
let detailList = [];
// Opens the read-only detail modal for one yoyo, wiring prev/next navigation
// (within the currently filtered/sorted list), the hero quick-action buttons,
// and chip-click-to-filter. `list` is the ordered array of ids prev/next
// should step through — pass it explicitly from any view whose filter/sort
// isn't Collection's (Sale, Sold, the public storefront), since without it
// this used to silently fall back to Collection's own filteredYoyos(), which
// stepped through the wrong list entirely when opened from those views.
// Omit `list` when re-opening/stepping within an already-open detail (edit
// save, prev/next) so the existing context is preserved instead of reset.
function openDetail(id, list) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  detailId = id;
  if (list) {
    detailList = list;
  } else if (!detailList.includes(id)) {
    detailList = filteredYoyos().map((x) => x.id); // fresh open, no explicit context — default to Collection's
  }
  const i = detailList.indexOf(id);
  $('#detailPrev').disabled = i <= 0;
  $('#detailNext').disabled = i < 0 || i >= detailList.length - 1;
  $('#detailTitle').innerHTML =
    `${esc(y.brand)} ${esc(y.model)}`.trim() +
    (y.favorite ? ` <span class="card-fav-inline">${SVG.star}</span>` : '');
  $('#detailBody').innerHTML = detailHTML(y);
  // Every gallery entry opens the lightbox on the whole set, by index, so a
  // spin or video reopens interactive rather than as the still the strip showed.
  $('#detailBody').querySelectorAll('.detail-hero-media img[data-full]').forEach((img) =>
    img.addEventListener('click', () => openLightbox(y.photos[0], y.photos))
  );
  $('#detailBody').querySelectorAll('.gallery-item').forEach((el) =>
    el.addEventListener('click', () => openLightbox(y.photos[Number(el.dataset.mi)], y.photos))
  );
  wireSpins($('#detailBody'));
  wireVideoCards($('#detailBody'));
  wireDetailEvents(y); // throw panel, "Used today" / "Log event", and the timeline (events.js)
  // Quick actions in the hero (owner only)
  $('#detailBody').querySelectorAll('[data-da]').forEach((b) => b.addEventListener('click', () => {
    const act = b.dataset.da;
    if (act === 'edit') { openEdit(id, true); return; }
    const changes = act === 'favorite' ? { favorite: !y.favorite }
      : act === 'in_hand' ? { in_hand: !y.in_hand }
      : act === 'wishlist' ? { wishlist: !y.wishlist } : { retired: !y.retired };
    patchYoyo(id, changes).then(loadAll).then(() => { if (detailId === id) openDetail(id); }).catch((err) => toast(err.message, 'error'));
  }));
  // Click a chip to filter by it
  $('#detailBody').querySelectorAll('[data-filt]').forEach((el) => el.addEventListener('click', () => { closeDetail(); applyQuickFilter(el.dataset.filt); }));
  noteOpener(id);
  $('#detailModal').classList.remove('hidden');
  focusSheet('#detailModal');
}

// Builds the detail modal's markup: a hero (lead photo, chips, price, quick
// actions), the rest of the photo gallery, grouped spec sections (DETAIL_GROUPS),
// custom fields, and the description.
function detailHTML(y) {
  // ---- Hero summary (lead media + key facts) ----
  // The lead is the one place a spin or video plays in the page itself; the
  // rest of the gallery stays still until opened in the lightbox.
  const lead = y.photos[0] ? mediaHTML(y.photos[0], 'detail-lead') : '<span class="placeholder"></span>';

  const chips = [];
  if (y.composition) chips.push(`<span class="tag clickable" data-filt="compositions:${esc(y.composition)}">${esc(fmtField('composition', y.composition))}</span>`);
  if (y.condition) chips.push(`<span class="tag clickable" data-filt="conditions:${esc(y.condition)}">${esc(y.condition)}</span>`);
  if (y.color) chips.push(`<span class="tag">${esc(y.color)}</span>`);
  const chipHTML = chips.join('');
  const statusBadge = isWishlist(y) ? `<span class="status-badge order">${isOwnerState ? 'Wishlist' : 'Looking for'}</span>` : isOwnerState
    ? `<span class="status-badge ${y.in_hand ? 'in' : 'order'}">${y.in_hand ? 'In hand' : 'On order'}</span>` : '';
  const retiredBadge = (y.retired ? '<span class="status-badge retired">Retired</span>' : '') + detailEventBadgesHTML(y);

  let priceRow = '';
  if (isOwnerState && (y.paid != null || y.retail != null || y.market_value != null)) {
    const parts = [];
    if (y.paid != null) parts.push(`<span class="dh-paid">${money(y.paid)}</span>`);
    if (y.retail != null) parts.push(`<span class="dh-retail">${money(y.retail)} retail</span>`);
    if (y.percent_off != null && y.percent_off > 0) parts.push(`<span class="off">${y.percent_off}% off</span>`);
    if (y.market_value != null) parts.push(`<span class="dh-retail">${money(y.market_value)} est. value</span>`);
    priceRow = `<div class="detail-hero-price">${parts.join('')}</div>`;
  }

  // One-tap actions (owner only) — avoids opening the editor for a single toggle.
  const heroActions = canEditState ? `<div class="detail-hero-actions">
      <button class="hero-act ${y.favorite ? 'on' : ''}" data-da="favorite">${y.favorite ? SVG.star : SVG.starOutline}<span>${y.favorite ? 'Favorited' : 'Favorite'}</span></button>
      <button class="hero-act ${y.in_hand ? 'on' : ''}" data-da="in_hand">${SVG.box}<span>${y.in_hand ? 'In hand' : isWishlist(y) ? 'Got it' : 'Mark in hand'}</span></button>
      ${y.in_hand || y.sale_status ? '' : `<button class="hero-act" data-da="wishlist">${isWishlist(y) ? SVG.check : SVG.starOutline}<span>${isWishlist(y) ? 'Ordered it' : 'Move to wishlist'}</span></button>`}
      <button class="hero-act ${y.retired ? 'on' : ''}" data-da="retired">${SVG.check}<span>${y.retired ? 'Retired' : 'Mark retired'}</span></button>
      ${detailEventActionsHTML(y)}
      <button class="hero-act" data-da="edit">${SVG.edit}<span>Edit</span></button>
    </div>` : '';

  // An interactive lead needs room — a 360 is unusable at thumbnail size.
  const leadKind = y.photos[0] ? y.photos[0].kind : 'photo';
  const leadMotion = (leadKind === 'spin' || leadKind === 'video') ? ' motion' : '';
  const hero = `<div class="detail-hero">
      <div class="detail-hero-media${leadMotion}">${lead}</div>
      <div class="detail-hero-info">
        ${(statusBadge || retiredBadge || chipHTML) ? `<div class="detail-hero-chips">${statusBadge}${retiredBadge}${chipHTML}</div>` : ''}
        ${priceRow}
        ${heroActions}
      </div>
    </div>`;

  // Remaining photos (the first is the hero lead).
  const rest = y.photos.slice(1);
  const gallery = rest.length
    ? `<div class="detail-gallery">${rest.map((p, i) =>
        `<button type="button" class="gallery-item" data-mi="${i + 1}">${mediaStillHTML(p)}</button>`).join('')}</div>`
    : '';

  // Pricing + status live in the hero, so omit those groups here.
  const groups = DETAIL_GROUPS.filter(([title]) => title !== 'Pricing').map(([title, keys]) => {
    const rows = keys
      .map((k) => [FIELD_BY_KEY[k].label, fmtField(k, y[k]), y[k]])
      .filter(([, , raw]) => raw != null && raw !== '')
      .map(([label, val]) => `<div class="dl-row"><dt>${esc(label)}</dt><dd>${esc(val)}</dd></div>`)
      .join('');
    return rows ? `<section class="detail-group"><h3>${title}</h3><dl>${rows}</dl></section>` : '';
  }).join('');

  const customRows = customDefs
    .map((d) => [d.label, fmtField(d.key, y.custom ? y.custom[d.key] : undefined), y.custom ? y.custom[d.key] : undefined])
    .filter(([, , raw]) => raw != null && raw !== '')
    .map(([label, val]) => `<div class="dl-row"><dt>${esc(label)}</dt><dd>${esc(val)}</dd></div>`)
    .join('');
  const customGroup = customRows ? `<section class="detail-group"><h3>More</h3><dl>${customRows}</dl></section>` : '';

  const desc = y.description
    ? `<section class="detail-group full"><h3>Description</h3><p class="detail-desc">${esc(y.description)}</p></section>`
    : '';

  return hero + throwPanelHTML(y) + gallery + `<div class="detail-grid">${groups}${customGroup}${caseDetailHTML(y)}</div>` + desc
    + videosSectionHTML(y.videos) + timelineSectionHTML();
}

// Open a yoyo from a /y/:id share link: a focused, read-only single-yoyo view
// (the rest of the app's chrome is hidden until the visitor closes it).
function openShareView(id) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) { toast('That yoyo could not be found.', 'error'); return; }
  shareMode = true;
  document.body.classList.add('share-mode');
  openDetail(id);
}
// Closes the detail modal. When it was opened from a /y/:id share link, also
// drops back to the app's normal "/" path and exits share mode.
function closeDetail() {
  $('#detailModal').classList.add('hidden');
  detailId = null;
  resetDetailEvents();
  if (shareMode) {
    // Closing a shared view drops the /y/:id path and reveals the full collection.
    shareMode = false;
    document.body.classList.remove('share-mode');
    try { history.replaceState(null, '', '/'); } catch { /* ignore */ }
  }
  restoreOpener();
}
// Moves the detail modal to the previous (-1) or next (1) yoyo in detailList.
function detailStep(dir) {
  const i = detailList.indexOf(detailId);
  if (i < 0) return;
  const j = i + dir;
  if (j >= 0 && j < detailList.length) openDetail(detailList[j]);
}
$('#detailPrev').addEventListener('click', () => detailStep(-1));
$('#detailNext').addEventListener('click', () => detailStep(1));

$('#detailEdit').addEventListener('click', () => { if (detailId) openEdit(detailId, true); });
$('#detailColorway').addEventListener('click', () => { if (detailId) openColorway(detailId); });
$('#detailDelete').addEventListener('click', async () => {
  if (!detailId) return;
  if (demoGuard()) return;
  const id = detailId;
  if (!await confirmDelete([id])) return;
  const r = await deleteYoyos([id]);
  if (r.done.length) closeDetail();
  await loadAll();
  deletedToast(r);
});

// ---- Share card (downloadable PNG) ----
// Renders a self-contained image of one yoyo (photo + key specs) on a canvas so
// it can be saved and posted/messaged anywhere. Entirely client-side — no server
// route needed. Available to everyone, including public read-only viewers.

const cssVar = (name, fallback) =>
  (getComputedStyle(document.body).getPropertyValue(name).trim() || fallback);

// Promise-wraps Image loading so the share-card canvas can `await` a photo.
function loadImage(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    // Photos are same-origin, so the canvas stays untainted without crossOrigin.
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error('photo failed to load'));
    img.src = src;
  });
}

// Traces a rounded-rectangle path on the canvas context (no native roundRect
// fallback needed across the browsers this targets).
function roundRectPath(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}

// The share card mirrors the collection's visible-field selection (`view.fields`).
// Identity (brand + model) and the lead photo are always shown; everything else
// follows whatever fields the user has chosen to display. These groupings decide
// how each visible field is rendered, matching the tile-card conventions.
const CARD_CHIP_KEYS = ['composition', 'condition', 'color'];   // rendered as pills
const CARD_PRICE_KEYS = ['paid', 'retail', 'percent_off'];      // rendered as a price line
// Keys handled specially — never rendered as a generic spec row.
const CARD_SPECIAL_KEYS = new Set([
  ...CARD_CHIP_KEYS, ...CARD_PRICE_KEYS,
  'favorite', 'retired', 'sale_status', 'sale_price', 'trade_value', 'in_hand', 'description',
]);

// Wrap a string to at most maxLines lines for the (already-set) ctx font,
// adding an ellipsis to the final line when truncated.
function wrapToLines(ctx, str, maxW, maxLines) {
  const out = []; let line = ''; let truncated = false;
  for (const w of String(str).split(/\s+/).filter(Boolean)) {
    const test = line ? line + ' ' + w : w;
    if (ctx.measureText(test).width > maxW && line) {
      out.push(line); line = w;
      if (out.length === maxLines) { truncated = true; line = ''; break; }
    } else line = test;
  }
  if (line && out.length < maxLines) out.push(line);
  if (truncated && out.length) {
    let last = out[out.length - 1];
    while (ctx.measureText(last + '…').width > maxW && last.length > 1) last = last.slice(0, -1);
    out[out.length - 1] = last + '…';
  }
  return out;
}

// Draws one yoyo's share card on an off-screen <canvas> and resolves the
// finished image. Runs a measure pass first (title/chip/spec layout) so the
// canvas height exactly fits whatever fields are visible, then a draw pass.
// Everything here is already commented inline section-by-section; see
// shareCard() below for how the resulting canvas becomes a downloadable PNG.
async function renderCardBlob(y) {
  const W = 1080, M = 48, PAD = 56;
  const innerX = M + PAD, innerR = W - M - PAD, maxW = innerR - innerX;

  const bg = cssVar('--bg', '#f5f5f7');
  const surface = cssVar('--surface', '#ffffff');
  const surface2 = cssVar('--surface-2', '#f5f5f7');
  const surface3 = cssVar('--surface-3', '#ececed');
  const text = cssVar('--text', '#1d1d1f');
  const muted = cssVar('--muted', '#86868b');
  const accent = cssVar('--accent', '#5e5ce6');
  const onAccent = cssVar('--on-accent', '#ffffff');
  const accentSoft = cssVar('--accent-soft', 'rgba(94,92,230,0.12)');
  const border = cssVar('--border', 'rgba(0,0,0,0.08)');
  const font = cssVar('--font', '-apple-system, BlinkMacSystemFont, sans-serif');

  // Visible fields = the collection's current selection, filtered by the same
  // public-sensitivity rule the rest of the UI uses.
  // Price paid (and the % off worked out from it) is left off a card unless the
  // owner has chosen to include it: a card is made to be posted publicly.
  const withPaid = isOwnerState && shareCardIncludesPaid();
  const visible = (Array.isArray(view?.fields) ? view.fields : [])
    .filter((k) => isOwnerState || !SENSITIVE.has(k))
    .filter((k) => withPaid || (k !== 'paid' && k !== 'percent_off'));
  const seen = (k) => visible.includes(k);
  const has = (k) => { const v = valueOf(y, k); return v != null && v !== ''; };

  // ---- Measure pass ----------------------------------------------------------
  // Positions are anchored from the top; the card's total height is derived from
  // the actual content so nothing can overlap or overflow, whatever the field
  // selection is. A throwaway context is used purely for text measurement.
  const mc = document.createElement('canvas').getContext('2d');
  const imgX = M + 40, imgW = W - 2 * M - 80, imgTop = M + 40, imgH = 660;

  // Title (+ favorite star), wrapped to at most 2 lines.
  const fav = !!y.favorite;
  mc.font = `600 62px ${font}`;
  const title = `${y.brand || ''} ${y.model || ''}`.trim() || 'Untitled';
  const titleLines = wrapToLines(mc, title, maxW - (fav ? 56 : 0), 2);

  // Chips: always-on Retired status, then visible composition/condition/color,
  // then In hand (when that field is shown and true). Wrapped across rows.
  const chipDefs = [];
  if (y.retired) chipDefs.push({ text: 'Retired', tone: 'muted' });
  for (const k of visible) {
    if (CARD_CHIP_KEYS.includes(k) && has(k)) chipDefs.push({ text: String(fmtField(k, valueOf(y, k))), tone: 'accent' });
  }
  if (seen('in_hand') && y.in_hand) chipDefs.push({ text: 'In hand', tone: 'accent' });
  const chipH = 56, chipPad = 26, chipGap = 14, chipRowGap = 14;
  mc.font = `500 30px ${font}`;
  for (const c of chipDefs) c.w = mc.measureText(c.text).width + chipPad * 2;
  const chipRows = [];
  let crow = [], crowW = 0;
  for (const c of chipDefs) {
    if (crow.length && crowW + chipGap + c.w > maxW) { chipRows.push(crow); crow = []; crowW = 0; }
    crow.push(c); crowW += (crow.length > 1 ? chipGap : 0) + c.w;
  }
  if (crow.length) chipRows.push(crow);
  for (const r of chipRows) { let x = innerX; for (const c of r) { c.x = x; x += c.w + chipGap; } }

  // Sale badge: always shown when a yoyo has a sale status (mirrors the tile / For
  // Sale views, which surface it independent of the field picker).
  let sale = null;
  if (y.sale_status) {
    const label = has('sale_price') ? `${y.sale_status} · ${money(y.sale_price)}` : y.sale_status;
    mc.font = `600 32px ${font}`;
    sale = { label, w: mc.measureText(label).width + 60, h: 64, sold: y.sale_status === 'Sold' };
  }

  // Price line: whichever of paid / retail / % off are visible and present.
  const priceParts = [];
  if (seen('paid') && has('paid')) priceParts.push({ text: money(y.paid), kind: 'main' });
  if (seen('retail') && has('retail')) priceParts.push({ text: money(y.retail) + ' retail', kind: 'muted' });
  if (seen('percent_off') && y.percent_off != null && y.percent_off > 0) priceParts.push({ text: y.percent_off + '% off', kind: 'accent' });

  // Spec grid: every other visible field that has a value, in selection order.
  const specs = visible
    .filter((k) => !CARD_SPECIAL_KEYS.has(k) && has(k))
    .map((k) => [FIELD_BY_KEY[k]?.label || k, String(fmtField(k, valueOf(y, k)))]);
  const rowH = 96, colGap = 40;
  const colW = (maxW - colGap) / 2;
  const specRows = Math.ceil(specs.length / 2);

  // Description (wrapped), when that field is shown.
  let descLines = null;
  if (seen('description') && has('description')) {
    mc.font = `400 32px ${font}`;
    descLines = wrapToLines(mc, String(valueOf(y, 'description')), maxW, 4);
  }

  // ---- Vertical layout -------------------------------------------------------
  // Each optional block advances `cy` only when present, so the card is exactly
  // as tall as its content.
  let cy = imgTop + imgH + 78;                          // first title baseline
  const titleBaselines = titleLines.map((_, i) => cy + i * 74);
  cy = titleBaselines[titleBaselines.length - 1] ?? cy; // baseline of last title line

  let chipsTop = 0;
  if (chipRows.length) {
    chipsTop = cy + 28;
    cy = chipsTop + chipRows.length * chipH + (chipRows.length - 1) * chipRowGap;
  }
  let saleY = 0;
  if (sale) { saleY = cy + 24; cy = saleY + sale.h; }
  let priceBaseline = 0;
  if (priceParts.length) { priceBaseline = cy + 60; cy = priceBaseline + 8; }
  let specStartY = 0;
  if (specs.length) {
    specStartY = cy + 56;                                // label baseline of first row
    cy = specStartY + (specRows - 1) * rowH + 46;        // value baseline of last row
  }
  let descTop = 0;
  if (descLines) {
    descTop = cy + 48;                                   // baseline of first description line
    cy = descTop + (descLines.length - 1) * 44;
  }
  const dividerY = cy + 40;
  const footerY = dividerY + 44;
  const H = Math.round(footerY + 52);

  // ---- Draw pass -------------------------------------------------------------
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d');

  // Page background, then a rounded surface "card" with a soft shadow.
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.shadowColor = 'rgba(0,0,0,0.18)';
  ctx.shadowBlur = 40;
  ctx.shadowOffsetY = 16;
  roundRectPath(ctx, M, M, W - 2 * M, H - 2 * M, 40);
  ctx.fillStyle = surface;
  ctx.fill();
  ctx.restore();

  // Photo (cover-fit into a rounded box).
  ctx.save();
  roundRectPath(ctx, imgX, imgTop, imgW, imgH, 28);
  ctx.clip();
  const photo = y.photos && y.photos[0];
  let img = null;
  if (photo) { try { img = await loadImage(photo.url); } catch { img = null; } }
  if (img) {
    const s = Math.max(imgW / img.width, imgH / img.height);
    const dw = img.width * s, dh = img.height * s;
    ctx.drawImage(img, imgX + (imgW - dw) / 2, imgTop + (imgH - dh) / 2, dw, dh);
  } else {
    // Placeholder: brand initial on a soft fill.
    ctx.fillStyle = surface2;
    ctx.fillRect(imgX, imgTop, imgW, imgH);
    ctx.fillStyle = muted;
    ctx.font = `600 200px ${font}`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText((y.brand || y.model || '?').trim().charAt(0).toUpperCase(), imgX + imgW / 2, imgTop + imgH / 2);
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  }
  ctx.restore();

  // Title (+ favorite star).
  ctx.fillStyle = text; ctx.font = `600 62px ${font}`;
  ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
  titleLines.forEach((l, i) => ctx.fillText(l, innerX, titleBaselines[i]));
  if (fav && titleLines.length) {
    const lastLine = titleLines[titleLines.length - 1];
    const lastBase = titleBaselines[titleBaselines.length - 1];
    const lw = ctx.measureText(lastLine).width;
    ctx.fillStyle = accent; ctx.font = `600 46px ${font}`;
    ctx.fillText('★', innerX + lw + 18, lastBase);
  }

  // Chips (wrapped rows).
  if (chipRows.length) {
    ctx.font = `500 30px ${font}`;
    chipRows.forEach((r, ri) => {
      const ry = chipsTop + ri * (chipH + chipRowGap);
      for (const c of r) {
        roundRectPath(ctx, c.x, ry, c.w, chipH, chipH / 2);
        ctx.fillStyle = c.tone === 'muted' ? surface3 : accentSoft; ctx.fill();
        ctx.fillStyle = c.tone === 'muted' ? muted : accent;
        ctx.textBaseline = 'middle';
        ctx.fillText(c.text, c.x + chipPad, ry + chipH / 2 + 1);
      }
    });
    ctx.textBaseline = 'alphabetic';
  }

  // Sale badge.
  if (sale) {
    ctx.font = `600 32px ${font}`;
    roundRectPath(ctx, innerX, saleY, sale.w, sale.h, sale.h / 2);
    ctx.fillStyle = sale.sold ? surface3 : accent; ctx.fill();
    ctx.fillStyle = sale.sold ? muted : onAccent;
    ctx.textBaseline = 'middle';
    ctx.fillText(sale.label, innerX + 30, saleY + sale.h / 2 + 1);
    ctx.textBaseline = 'alphabetic';
  }

  // Price line.
  if (priceParts.length) {
    let px = innerX;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    for (const p of priceParts) {
      if (p.kind === 'main') { ctx.font = `600 46px ${font}`; ctx.fillStyle = text; }
      else if (p.kind === 'muted') { ctx.font = `500 30px ${font}`; ctx.fillStyle = muted; }
      else { ctx.font = `600 30px ${font}`; ctx.fillStyle = accent; }
      ctx.fillText(p.text, px, priceBaseline);
      px += ctx.measureText(p.text).width + 20;
    }
  }

  // Spec grid (2 columns).
  specs.forEach(([label, val], i) => {
    const col = i % 2, row = Math.floor(i / 2);
    const x = innerX + col * (colW + colGap);
    const ry = specStartY + row * rowH;
    ctx.fillStyle = muted;
    ctx.font = `600 24px ${font}`;
    ctx.fillText(String(label).toUpperCase(), x, ry);
    ctx.fillStyle = text;
    ctx.font = `500 40px ${font}`;
    let v = String(val);
    while (ctx.measureText(v).width > colW && v.length > 1) v = v.slice(0, -2) + '…';
    ctx.fillText(v, x, ry + 46);
  });

  // Description.
  if (descLines) {
    ctx.fillStyle = text; ctx.font = `400 32px ${font}`;
    ctx.textAlign = 'left'; ctx.textBaseline = 'alphabetic';
    descLines.forEach((l, i) => ctx.fillText(l, innerX, descTop + i * 44));
  }

  // Footer attribution.
  ctx.strokeStyle = border;
  ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(innerX, dividerY); ctx.lineTo(innerR, dividerY); ctx.stroke();
  const siteName = (document.querySelector('.brand-name')?.textContent || 'Yoyo Collection').trim();
  ctx.fillStyle = muted;
  ctx.font = `500 26px ${font}`;
  ctx.textAlign = 'left'; ctx.fillText('🪀 ' + siteName, innerX, footerY);
  ctx.textAlign = 'right'; ctx.fillText(location.host, innerR, footerY);
  ctx.textAlign = 'left';

  return new Promise((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('canvas export failed'))), 'image/png'));
}

// The owner's choice to show price paid on share cards. Off unless chosen, and
// remembered on this device.
function shareCardIncludesPaid() {
  try { return localStorage.getItem('shareCardPaid') === '1'; } catch { return false; }
}
const sharePaidBox = $('#sharePaidToggle');
if (sharePaidBox) {
  sharePaidBox.checked = shareCardIncludesPaid();
  sharePaidBox.addEventListener('change', () => {
    try { localStorage.setItem('shareCardPaid', sharePaidBox.checked ? '1' : '0'); } catch { /* ignore */ }
  });
}

// Renders and triggers a browser download of one yoyo's share card PNG.
async function shareCard(id) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  const btn = $('#detailShare');
  const original = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = 'Rendering…'; }
  try {
    const blob = await renderCardBlob(y);
    const slug = `${y.brand || ''}-${y.model || ''}`.trim()
      .replace(/[^\w]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'yoyo';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = `${slug}.png`;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast('Card image downloaded', 'success');
  } catch (err) {
    toast('Could not create card: ' + err.message, 'error');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = original; }
  }
}
$('#detailShare').addEventListener('click', () => { if (detailId) shareCard(detailId); });
$('#detailCopyLink').addEventListener('click', async () => {
  if (!detailId) return;
  const url = `${location.origin}/y/${detailId}`;
  try {
    await navigator.clipboard.writeText(url);
    toast('Share link copied', 'success');
  } catch {
    // Clipboard API blocked (e.g. insecure context) — show the link to copy by hand.
    toast(url, 'success');
  }
});

// ---- Modal: add / edit ----
let addAnother = false;   // set by "Save & add another"
// Opens the add/edit form in "add" mode: always a fully blank form.
function openAdd() {
  editingId = null;
  formGen++;
  cameFromDetail = false;
  $('#modalTitle').textContent = 'Add a yoyo';
  $('#saveBtn').textContent = 'Add to collection';
  form.reset();
  // form.reset() can't blank the tile-picker fields (composition, condition):
  // for a hidden <input>, the `value` IDL attribute IS the default value, so
  // the tile click handler's `input.value = ...` permanently overwrites what
  // reset() would restore. Clear them explicitly instead.
  document.querySelectorAll('#yoyoForm .tile-group').forEach((group) => {
    const input = form.elements[group.dataset.for];
    if (input) input.value = '';
  });
  form.querySelectorAll('input[type="date"]').forEach((el) => { el.dataset.raw = ''; });
  $('#deleteBtn').classList.add('hidden');
  $('#saveAddAnotherBtn').classList.remove('hidden'); // only meaningful when adding
  $('#editNav').classList.add('hidden'); // no prev/next while adding a brand-new one
  pendingVideos = [];
  clearPendingPhotos();
  renderPhotoStrip([]);
  renderVideoList([]);
  renderCustomFields({});
  updatePercentOff();
  syncTiles();
  setSaleType('cash');
  updateHero();
  markFormClean();
  showModal();
}

// The fields that describe the MODEL rather than one particular throw: what a
// new colorway of it shares. Color, condition, photos, edition, serial,
// purchase, sale and shipping fields stay blank, since copying those would
// record a purchase or listing that never happened. Keep in step with
// Yoyo.newColorway() in the native app.
const COLORWAY_FIELDS = ['brand', 'model', 'body_material', 'composition', 'weight_g', 'diameter_mm',
  'width_mm', 'gap_mm', 'bearing_size', 'response_type', 'finish', 'shape', 'signature', 'retail',
  'retired', 'description', 'release_date'];

// Opens the Add form pre-filled from an existing yoyo's model, for logging
// another colorway of it. Nothing is saved until Add, and it's a plain POST,
// so the new yoyo gets its own id and uuid.
function openColorway(id) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  openAdd();
  $('#detailModal').classList.add('hidden');
  $('#modalTitle').textContent = 'New colorway';
  for (const k of COLORWAY_FIELDS) {
    const field = form.elements[k];
    const v = y[k];
    if (!field || field.tagName === undefined || v == null || v === '') continue;
    if (field.type === 'checkbox') field.checked = !!v;
    else if (field.type === 'date') {
      field.value = toDateInputValue(v);
      field.dataset.raw = field.value ? '' : String(v);
    } else field.value = v;
  }
  syncTiles();
  updatePercentOff();
  updateHero();
  markFormClean(); // the copied values aren't the user's own edits
  form.elements.color?.focus();
}

// Opens the add/edit form pre-filled with an existing yoyo's data. `fromDetail`
// tracks whether Cancel/Save should return to the detail modal.
function openEdit(id, fromDetail = false, list) {
  const y = yoyos.find((x) => x.id === id);
  if (!y) return;
  editingId = id;
  formGen++;
  cameFromDetail = fromDetail;
  // The ordered ids Save & prev/next step through. Set it explicitly when given
  // a list, or when opening fresh (id not already in the current editList — so
  // stepping, which re-enters openEdit with the neighbour, keeps the snapshot
  // stable instead of re-deriving it from a possibly-reordered live view).
  if (list) editList = list;
  else if (!editList.includes(id)) {
    editList = (fromDetail && detailList.length) ? detailList.slice() : filteredYoyos().map((x) => x.id);
  }
  syncEditNav(id);
  $('#detailModal').classList.add('hidden'); // hide detail while editing
  $('#modalTitle').textContent = `${y.brand} ${y.model}`.trim() || 'Edit Yoyo';
  $('#saveBtn').textContent = 'Save changes';
  form.reset();
  for (const [k, v] of Object.entries(y)) {
    const field = form.elements[k];
    if (!field || field.tagName === undefined) continue;
    if (field.type === 'checkbox') field.checked = !!v;
    else if (field.type === 'date') {
      field.value = toDateInputValue(v); // date inputs need YYYY-MM-DD
      // A stored day the picker can't show ("Spring 2024", "TBD") would be
      // saved back as blank — keep the original unless the user edits the field.
      field.dataset.raw = field.value ? '' : (v == null ? '' : String(v));
    }
    else field.value = v == null ? '' : v;
  }
  $('#deleteBtn').classList.remove('hidden');
  $('#saveAddAnotherBtn').classList.add('hidden'); // editing an existing one
  pendingVideos = [];
  clearPendingPhotos();
  renderPhotoStrip(y.photos);
  renderVideoList(y.videos);
  renderCustomFields(y.custom || {});
  updatePercentOff();
  syncTiles();
  setSaleType(y.trade_value != null ? 'trade' : 'cash');
  updateHero();
  markFormClean();
  showModal(id);
}

// Live-updates the "% off" readout in the form as retail/paid change.
function updatePercentOff() {
  const retail = parseFloat(form.retail.value);
  const paid = parseFloat(form.paid.value);
  const out = $('#percentOff');
  if (retail > 0 && !isNaN(paid)) {
    const pct = Math.round(((retail - paid) / retail) * 10000) / 100;
    const save = retail - paid;
    out.textContent = save > 0 ? `${pct}% off · save ${money(save)}` : `${pct}%`;
    out.classList.toggle('has', save > 0);
  } else {
    out.textContent = '—';
    out.classList.remove('has');
  }
}

// ---- Live preview hero + tile pickers (Add/Edit form) ----
// Live preview card at the top of the add/edit form, reflecting the fields as
// they're typed (brand/model/color/composition/condition) before saving.
function updateHero() {
  const hero = $('#editHero');
  if (!hero) return;
  const brand = form.brand.value.trim();
  const model = form.model.value.trim();
  const color = form.color.value.trim();
  const comp = form.composition.value.trim();
  const cond = form.condition.value.trim();
  const y = editingId ? yoyos.find((x) => x.id === editingId) : null;
  const photo = (y && y.photos && y.photos[0]) ? y.photos[0].url : null;
  const shown = photo || (!editingId && pendingPhotos[0]?.url);
  const thumb = shown ? `<img src="${esc(shown)}" alt="">` : '<span class="placeholder"></span>';
  const chips = [color, comp, cond].filter(Boolean).map((c) => `<span class="tag">${esc(c)}</span>`).join('');
  hero.innerHTML =
    `<div class="hero-thumb">${thumb}</div>` +
    `<div class="hero-main">` +
      (brand ? `<div class="hero-brand">${esc(brand)}</div>` : '') +
      `<div class="hero-title">${esc(model || brand || 'New yoyo')}</div>` +
      (chips ? `<div class="hero-meta">${chips}</div>` : '') +
    `</div>`;
  updateDuplicateHint(brand, model, y);
}

// ---- "Already in your collection" ----
// Only ever a hint: owning two of something, or two colorways, is normal.
const sameText = (a, b) => String(a || '').trim().replace(/\s+/g, ' ').toLowerCase() === String(b || '').trim().replace(/\s+/g, ' ').toLowerCase();
function duplicatesOf(list, brand, model, exceptId = null) {
  if (!String(brand || '').trim() || !String(model || '').trim()) return [];
  return list.filter((y) => y.id !== exceptId && y.sale_status !== 'Sold' && !y.wishlist && sameText(y.brand, brand) && sameText(y.model, model));
}
function updateDuplicateHint(brand, model, editing) {
  const el = $('#duplicateHint');
  // Opening a yoyo to edit it isn't the moment to point out its other colorways.
  const unchanged = editing && sameText(editing.brand, brand) && sameText(editing.model, model);
  const dupes = unchanged ? [] : duplicatesOf(yoyos, brand, model, editingId);
  const which = dupes.slice(0, 4).map((y) => [y.color, y.in_hand ? '' : '(not in hand)'].filter(Boolean).join(' ')).filter(Boolean).join(', ');
  const text = !dupes.length ? ''
    : `Already in your collection${dupes.length > 1 ? ` ${dupes.length} times` : ''}${which ? `: ${which}${dupes.length > 4 ? '…' : ''}` : '.'}`;
  if (el.textContent !== text) el.textContent = text; // it's announced, so only when it changes
  el.classList.toggle('hidden', !text);
}

// Shows the Cash/Trade toggle only once Sale Status is "Sold", and the Trade
// Value field only when "Trade" is the selected type.
function syncSaleType() {
  const isSold = form.sale_status.value === 'Sold';
  $('#saleTypeRow').classList.toggle('hidden', !isSold);
  const isTrade = $('#saleTypeSeg').querySelector('.seg-btn.active')?.dataset.saleType === 'trade';
  $('#tradeValueField').classList.toggle('hidden', !(isSold && isTrade));
}
// Sets which Cash/Trade segment is active and refreshes field visibility.
function setSaleType(type) {
  $('#saleTypeSeg').querySelectorAll('.seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.saleType === type));
  syncSaleType();
}

// Highlights the active tile-picker option (e.g. composition/shape) to match
// its hidden form field's current value.
function syncTiles() {
  document.querySelectorAll('#yoyoForm .tile-group').forEach((group) => {
    const input = form.elements[group.dataset.for];
    const val = input ? input.value : '';
    group.querySelectorAll('.tile').forEach((t) => t.classList.toggle('active', t.dataset.val === val));
  });
}

// Tile click sets the hidden field (re-click clears it), then refreshes UI.
$('#yoyoForm').addEventListener('click', (e) => {
  const tile = e.target.closest('.tile');
  if (!tile) return;
  const group = tile.closest('.tile-group');
  const input = group && form.elements[group.dataset.for];
  if (!input) return;
  input.value = (input.value === tile.dataset.val) ? '' : tile.dataset.val;
  syncTiles();
  updateHero();
});

// Sale-type toggle (Cash sale / Trade) — only relevant once Sale Status is
// Sold; picking Trade reveals the Trade Value field.
$('#saleTypeSeg').addEventListener('click', (e) => {
  const btn = e.target.closest('.seg-btn');
  if (!btn) return;
  setSaleType(btn.dataset.saleType);
});
form.sale_status.addEventListener('change', syncSaleType);

// A yoyo is either on the wishlist or owned, so choosing one turns off the other.
form.wishlist.addEventListener('change', () => {
  if (!form.wishlist.checked) return;
  form.in_hand.checked = false;
  form.sale_status.value = '';
  syncSaleType();
});
form.in_hand.addEventListener('change', () => { if (form.in_hand.checked) form.wishlist.checked = false; });
form.sale_status.addEventListener('change', () => { if (form.sale_status.value) form.wishlist.checked = false; });

// Renders the form's photo thumbnail strip, with per-photo remove/reorder
// controls and a "cover" badge on the first one.
function renderPhotoStrip(photos) {
  if (!editingId) { renderPendingPhotos(); return; }
  const hint = photos.length > 1
    ? '<p class="hint photo-hint">Drag to reorder — the first photo is the cover.</p>' : '';
  photoStrip.innerHTML =
    photos.map((p, i) => `
      <div class="photo-thumb" draggable="true" data-pid="${p.id}" data-mi="${i}">
        ${mediaStillHTML(p)}
        ${i === 0 ? '<span class="cover-badge">Cover</span>' : ''}
        <button type="button" class="photo-del" data-photo="${p.id}" title="${p.kind === 'spin' ? 'Remove 360 spin (all frames)' : p.kind === 'video' ? 'Remove video' : 'Remove photo'}">✕</button>
        <div class="photo-move">
          <button type="button" data-pmove="${p.id}:-1" ${i === 0 ? 'disabled' : ''} title="Move earlier">‹</button>
          <button type="button" data-pmove="${p.id}:1" ${i === photos.length - 1 ? 'disabled' : ''} title="Move later">›</button>
        </div>
      </div>`).join('') + hint;

  photoStrip.querySelectorAll('.photo-del').forEach((btn) =>
    btn.addEventListener('click', () => deletePhoto(Number(btn.dataset.photo)))
  );
  photoStrip.querySelectorAll('[data-pmove]').forEach((btn) =>
    btn.addEventListener('click', (e) => {
      e.preventDefault(); e.stopPropagation();
      const [pid, dir] = btn.dataset.pmove.split(':').map(Number);
      movePhoto(pid, dir);
    })
  );
  photoStrip.querySelectorAll('.photo-thumb img').forEach((img) =>
    img.addEventListener('click', () => openLightbox(photos[Number(img.closest('.photo-thumb').dataset.mi)], photos))
  );
  wirePhotoDragDrop();
}

// Drag-to-reorder photos; first = cover. Persists order on drop.
function wirePhotoDragDrop() {
  photoStrip.querySelectorAll('.photo-thumb').forEach((el) => {
    el.addEventListener('dragstart', (e) => {
      el.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', el.dataset.pid); } catch { /* ignore */ }
    });
    el.addEventListener('dragend', () => {
      el.classList.remove('dragging');
      savePhotoOrder();
    });
    el.addEventListener('dragover', (e) => {
      e.preventDefault();
      const dragging = photoStrip.querySelector('.photo-thumb.dragging');
      if (!dragging || dragging === el) return;
      const rect = el.getBoundingClientRect();
      const after = (e.clientX - rect.left) > rect.width / 2;
      photoStrip.insertBefore(dragging, after ? el.nextSibling : el);
    });
  });
}

// Saves a new photo order to the server and refreshes the strip + collection.
// A drop that changes nothing doesn't save. Saves run one at a time, in order,
// and only the newest one redraws the strip, so a slow earlier response can't
// put back an order the user has already changed.
let photoOrderQueue = Promise.resolve();
let photoOrderSeq = 0;
function currentPhotoOrder() {
  const y = yoyos.find((x) => x.id === editingId);
  return y ? y.photos.map((p) => p.id) : [];
}
function persistPhotoOrder(ids) {
  if (!editingId || ids.length < 2) return;
  if (ids.join(',') === currentPhotoOrder().join(',')) return;
  const target = editingId;
  const seq = ++photoOrderSeq;
  photoOrderQueue = photoOrderQueue.then(async () => {
    try {
      const updated = await api(`/api/yoyos/${target}/photos/order`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
      });
      const y = yoyos.find((x) => x.id === target);
      if (y) y.photos = updated.photos;
      if (seq === photoOrderSeq && editingId === target) {
        renderPhotoStrip(updated.photos);
        renderVideoList(updated.videos);
        updateHero();
      }
      if (seq === photoOrderSeq) await loadAll();
    } catch (err) { toast('Could not save photo order: ' + err.message, 'error'); }
  });
  return photoOrderQueue;
}
function savePhotoOrder() {
  const ids = [...photoStrip.querySelectorAll('.photo-thumb')].map((el) => Number(el.dataset.pid));
  persistPhotoOrder(ids);
}
// Touch-friendly reorder (the drag version is mouse-only).
function movePhoto(pid, dir) {
  const ids = [...photoStrip.querySelectorAll('.photo-thumb')].map((el) => Number(el.dataset.pid));
  const i = ids.indexOf(pid), j = i + dir;
  if (i < 0 || j < 0 || j >= ids.length) return;
  [ids[i], ids[j]] = [ids[j], ids[i]];
  persistPhotoOrder(ids);
}

// Renders the add/edit form's custom-fields section, one input per field
// definition (select fields use a datalist so a new value can be typed in).
function renderCustomFields(values) {
  const wrap = $('#customFields');
  $('#customSection').hidden = customDefs.length === 0;
  const v = values || {};
  wrap.innerHTML = customDefs.map((d) => {
    const cur = v[d.key] != null ? v[d.key] : '';
    let input;
    if (d.type === 'select') {
      // datalist input: pick an existing option or type a new one (auto-added on save)
      input = `<input list="cflist_${esc(d.key)}" data-cf="${esc(d.key)}" value="${esc(cur)}" placeholder="Choose or type new…">` +
        `<datalist id="cflist_${esc(d.key)}">${d.options.map((o) => `<option value="${esc(o)}"></option>`).join('')}</datalist>`;
    } else if (d.type === 'boolean') {
      input = `<label class="switch"><input type="checkbox" data-cf="${esc(d.key)}" ${cur ? 'checked' : ''}><span class="track"></span></label>`;
    } else if (d.type === 'number') {
      input = `<input type="number" step="any" data-cf="${esc(d.key)}" value="${cur === '' ? '' : esc(cur)}">`;
    } else {
      input = `<input type="text" data-cf="${esc(d.key)}" value="${esc(cur)}">`;
    }
    return `<div class="field"><label>${esc(d.label)}</label>${input}</div>`;
  }).join('');
}

// Reads the custom-fields section back into a { key: value } object for submit.
function collectCustom() {
  const out = {};
  $('#customFields').querySelectorAll('[data-cf]').forEach((el) => {
    out[el.dataset.cf] = el.type === 'checkbox' ? el.checked : el.value;
  });
  return out;
}

function showModal(id) {
  noteOpener(id);
  modal.classList.remove('hidden');
  focusSheet('#modal');
}

// ---- Unsaved changes ----
// The form is compared with how it looked when it opened, rather than flagged on
// every input event: tile picks don't fire one, and typing something and then
// taking it back isn't a change. Photos and videos on an existing yoyo save the
// moment they're added, so there is nothing of theirs to lose here.
let formBaseline = '';
function formSnapshot() {
  return JSON.stringify([collectFormData(), $('#videoUrl').value.trim(), $('#videoTitle').value.trim(), pendingVideos, pendingPhotos.map((p) => p.url)]);
}
function markFormClean() { formBaseline = formSnapshot(); }

// Every way the user can dismiss the form comes through here. closeModal()
// itself never asks: it's also how the app closes the form after a delete or
// a sign-out.
async function requestCloseModal() {
  // While a save is running the edits are already on their way.
  if (!formSaving && formSnapshot() !== formBaseline) {
    const gen = formGen;
    const discard = await confirmDialog({
      title: 'Discard your changes?', message: 'What you changed here hasn’t been saved.',
      confirmText: 'Discard', cancelText: 'Keep editing', danger: true, focusCancel: true,
    });
    if (!discard || gen !== formGen) return;
  }
  closeModal();
}
function closeModal() {
  modal.classList.add('hidden');
  const id = editingId;
  editingId = null;
  formGen++;
  editList = []; // next open re-derives the step list from its originating view
  clearPendingPhotos();
  // If the form was opened from the detail view, return to it.
  if (id && cameFromDetail) { cameFromDetail = false; openDetail(id); }
  restoreOpener();
}

// ---- Form submit ----
form.addEventListener('input', (e) => {
  if (e.target.name === 'retail' || e.target.name === 'paid') updatePercentOff();
  updateHero();
});

// Snapshots the current form state into the API payload shape. Shared by the
// normal submit and by Save & prev/next (editStep).
// Touching a date field means the user has taken it over: drop the
// unreadable original that openEdit stashed (see collectFormData).
form.addEventListener('input', (e) => { if (e.target.type === 'date') e.target.dataset.raw = ''; });
function collectFormData() {
  const data = Object.fromEntries(new FormData(form).entries());
  form.querySelectorAll('input[type="date"]').forEach((el) => {
    if (!el.value && el.dataset.raw) data[el.name] = el.dataset.raw;
  });
  data.in_hand = form.in_hand.checked;
  data.favorite = form.favorite.checked;
  data.retired = form.retired.checked;
  data.wishlist = form.wishlist.checked;
  data.custom = collectCustom();
  // The trade value only means something for a yoyo sold by trade. Switching
  // to Cash (or un-selling) hides the box, so clear it rather than keep a
  // stale number the user can no longer see.
  const isTrade = $('#saleTypeSeg')?.querySelector('.seg-btn.active')?.dataset.saleType === 'trade';
  if (!(data.sale_status === 'Sold' && isTrade)) data.trade_value = '';
  delete data.id;
  return data;
}

let formSaving = false; // one save at a time: a double click must not create two yoyos
function setFormSaving(on) {
  formSaving = on;
  for (const sel of ['#saveBtn', '#saveAddAnotherBtn']) { const b = $(sel); if (b) b.disabled = on; }
}
form.addEventListener('submit', async (e) => {
  e.preventDefault();
  // Read and reset "Save & add another" before any early return, so it can
  // never stay armed for a later, ordinary save.
  const another = addAnother; addAnother = false;
  if (formSaving) return;
  if (demoGuard()) return;
  setFormSaving(true);
  try {
  // A link left in the Videos box would otherwise vanish when the modal closes
  // — fold it into the save. If it's a bad link, stop here with the form (and
  // all its edits) intact, rather than silently discarding what was pasted.
  if ($('#videoUrl').value.trim()) {
    const added = await addVideo();
    if (!added) {
      toast('Fix or clear the video link, then save again — nothing was lost.', 'error');
      return;
    }
  }
  const myGen = formGen; // snapshot: detects if the form's target changes while this save is in flight
  const data = collectFormData();

  const targetId = editingId; // capture now — editingId may be reassigned while we await below
  const isNew = !targetId;
  const queued = pendingVideos;
  const queuedPhotos = pendingPhotos.map((p) => p.file);
  let failedVideos = [];
  let photoError = '';
  try {
    let saved;
    if (targetId) {
      saved = await api(`/api/yoyos/${targetId}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
    } else {
      saved = await api('/api/yoyos', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data),
      });
      // Only claim editingId if nothing else has taken over the form in the
      // meantime (e.g. the user closed this form and opened a different yoyo's
      // edit while this POST was in flight) — otherwise we'd silently redirect
      // that other, currently-open edit session onto this new yoyo's id.
      if (formGen === myGen) editingId = saved.id;
      failedVideos = await sendQueuedVideos(saved.id, queued);
      if (formGen === myGen) pendingVideos = [];
      try { await sendPhotos(saved.id, queuedPhotos); } catch (err) { photoError = err.message; }
    }
    await loadAll();
    // The user may have closed this form, or moved on to editing something else,
    // while the save was in flight. The data's already saved either way — just
    // don't yank their current screen back to reflect this stale submission.
    if (failedVideos.length) {
      toast(`The yoyo is saved, but ${failedVideos.length === 1 ? 'a video link' : `${failedVideos.length} video links`} couldn’t be added: ${failedVideos[0].error}`, 'error');
    }
    if (photoError) toast(`The yoyo is saved, but not all its photos could be added: ${photoError}`, 'error');
    if (formGen !== myGen) return;
    if (isNew && another) {
      editingId = null;
      openAdd(); // straight into a fresh, fully blank form
      if (!photoError) toast('Saved. Add the next one…', 'ok');
    } else if (isNew) {
      openEdit(editingId); // new yoyo: stay in the form to add photos right away
      if (failedVideos.length) { // leave it in the box to fix
        $('#videoUrl').value = failedVideos[0].url;
        $('#videoTitle').value = failedVideos[0].title;
      } else if (!photoError) toast(queuedPhotos.length ? 'Saved with its photos.' : 'Saved — add photos below, or close.', 'ok');
    } else {
      modal.classList.add('hidden');
      editingId = null;
      cameFromDetail = false;
      editList = [];
      openDetail(targetId); // edited existing: show the updated detail view
    }
  } catch (err) {
    toast(err.message, 'error');
  }
  } finally {
    setFormSaving(false);
  }
});

$('#saveAddAnotherBtn').addEventListener('click', () => { addAnother = true; form.requestSubmit(); });

// ---- Edit form: Save & prev/next ----
// Shows the prev/next arrows in the edit head only when there's a real
// neighbour to step to, and enables/disables each end.
function syncEditNav(id) {
  const nav = $('#editNav');
  if (!nav) return;
  const i = editList.indexOf(id);
  const canNav = i >= 0 && editList.length > 1;
  nav.classList.toggle('hidden', !canNav);
  $('#editPrev').disabled = i <= 0;
  $('#editNext').disabled = i < 0 || i >= editList.length - 1;
}
// Saves the current edits, then re-opens the neighbouring yoyo already in edit
// mode. Only reachable for existing yoyos (the nav is hidden while adding), so
// this is always a straightforward PUT.
async function editStep(dir) {
  if (!editingId) return;
  const i = editList.indexOf(editingId);
  if (i < 0) return;
  const j = i + dir;
  if (j < 0 || j >= editList.length) return;
  if (demoGuard()) return;
  const targetId = editingId;
  const myGen = formGen;
  try {
    await api(`/api/yoyos/${targetId}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(collectFormData()),
    });
    await loadAll();
    if (formGen !== myGen) return; // form moved on while saving — leave it be
    openEdit(editList[j], cameFromDetail); // editList unchanged → snapshot preserved
    toast('Saved', 'ok');
  } catch (err) {
    toast(err.message, 'error');
  }
}
$('#editPrev').addEventListener('click', () => editStep(-1));
$('#editNext').addEventListener('click', () => editStep(1));

// ---- Delete yoyo ----
$('#deleteBtn').addEventListener('click', async () => {
  if (!editingId) return;
  if (demoGuard()) return;
  const id = editingId;
  if (!await confirmDelete([id])) return;
  const r = await deleteYoyos([id]);
  if (r.done.length) {
    cameFromDetail = false; // there's no detail view to go back to: it's gone
    closeModal();
  }
  await loadAll();
  deletedToast(r);
});

// ---- Photos ----
const PHOTO_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
const PHOTO_MAX_BYTES = 10 * 1024 * 1024; // the same limits as the server (see `upload` in server.js)
const PHOTOS_PER_UPLOAD = 12;
// Splits picked files into those the server will take and a reason for the rest.
function usablePhotos(files) {
  const good = files.filter((f) => PHOTO_TYPES.includes(f.type) && f.size <= PHOTO_MAX_BYTES);
  const wrongType = files.some((f) => !PHOTO_TYPES.includes(f.type));
  const problem = good.length === files.length ? ''
    : wrongType ? 'Photos must be JPG, PNG, WebP or GIF.' : 'Photos can be up to 10 MB each.';
  return { good, problem };
}
// Returns the yoyo as it is after the last batch (null when there were no files).
async function sendPhotos(id, files) {
  let updated = null;
  for (let i = 0; i < files.length; i += PHOTOS_PER_UPLOAD) {
    const fd = new FormData();
    for (const f of files.slice(i, i + PHOTOS_PER_UPLOAD)) fd.append('photos', f);
    updated = await api(`/api/yoyos/${id}/photos`, { method: 'POST', body: fd });
  }
  return updated;
}

// A new yoyo has no id to attach photos to, so they wait here until Save has
// created it. Each is { file, url }, the url being a local preview.
let pendingPhotos = [];
function clearPendingPhotos() {
  for (const p of pendingPhotos) URL.revokeObjectURL(p.url);
  pendingPhotos = [];
}
function renderPendingPhotos() {
  photoStrip.innerHTML = pendingPhotos.map((p, i) => `
      <div class="photo-thumb pending">
        <img src="${esc(p.url)}" alt="" data-full="${esc(p.url)}" draggable="false" />
        ${i === 0 ? '<span class="cover-badge">Cover</span>' : ''}
        <button type="button" class="photo-del" data-pending-photo="${i}" title="Remove photo" aria-label="Remove photo">✕</button>
      </div>`).join('') + (pendingPhotos.length ? '<p class="hint photo-hint">Added when you save.</p>' : '');
  photoStrip.querySelectorAll('[data-pending-photo]').forEach((btn) => btn.addEventListener('click', () => {
    const [removed] = pendingPhotos.splice(Number(btn.dataset.pendingPhoto), 1);
    URL.revokeObjectURL(removed.url);
    renderPendingPhotos();
    updateHero();
  }));
  wireLightbox(photoStrip);
}

// Dropped, picked or pasted pictures: uploaded at once to the yoyo being
// edited, or kept with the form while it is a new one.
async function uploadFiles(fileList) {
  const images = [...(fileList || [])].filter((f) => f.type.startsWith('image/'));
  if (!images.length || demoGuard()) return;
  const { good, problem } = usablePhotos(images);
  if (problem) toast(problem, 'error');
  if (!good.length) return;
  if (!editingId) {
    // The save has already taken its list of photos; a late one would be lost.
    if (formSaving) { toast('Still saving. Add that photo again in a moment.', 'error'); return; }
    pendingPhotos = [...pendingPhotos, ...good.map((file) => ({ file, url: URL.createObjectURL(file) }))];
    renderPendingPhotos();
    updateHero();
    return;
  }
  const target = editingId; // the sheet may move to another yoyo while this uploads
  try {
    const updated = await sendPhotos(target, good);
    if (editingId === target) { renderPhotoStrip(updated.photos); renderVideoList(updated.videos); }
    await loadAll();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ⌘V / Ctrl+V anywhere in the add/edit form adds a copied picture. Copying from
// a spreadsheet or document puts both text and a picture of it on the
// clipboard: in a text box, the text is what was meant.
function pastedImages(clipboard, inTextBox) {
  if (!clipboard || (inTextBox && clipboard.getData('text/plain'))) return [];
  return [...clipboard.files].filter((f) => f.type.startsWith('image/'));
}
document.addEventListener('paste', async (e) => {
  if (modal.classList.contains('hidden') || lightboxOpen() || document.querySelector('.confirm-modal')) return;
  const images = pastedImages(e.clipboardData, !!e.target.closest?.('input, textarea'));
  if (!images.length) return;
  e.preventDefault();
  const before = photoStrip.querySelectorAll('.photo-thumb').length;
  await uploadFiles(images);
  // The strip is near the end of a long form, so say that it worked.
  if (photoStrip.querySelectorAll('.photo-thumb').length > before) toast(images.length === 1 ? 'Photo added.' : 'Photos added.', 'ok');
});

photoInput.addEventListener('change', async () => {
  await uploadFiles(photoInput.files);
  photoInput.value = '';
});

// Drag & drop onto the dropzone
const dropzone = $('#dropzone');
['dragenter', 'dragover'].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.add('drag'); })
);
['dragleave', 'drop'].forEach((ev) =>
  dropzone.addEventListener(ev, (e) => { e.preventDefault(); dropzone.classList.remove('drag'); })
);
dropzone.addEventListener('drop', (e) => { uploadFiles(e.dataTransfer.files); });

// ---- 360 spin / video uploads ----
// Both post to their own endpoint rather than the photo one, because a spin is
// many files that form a single gallery item and a video needs a poster frame
// alongside it.

const isZip = (f) => /\.zip$/i.test(f.name) || /zip/i.test(f.type);

async function uploadSpin(fileList) {
  if (demoGuard()) return;
  if (!editingId) { toast('Save the yoyo first, then add a 360 spin.', 'error'); return; }
  const picked = [...(fileList || [])];

  // A zip of the sequence goes up as one file and is unpacked server-side —
  // turntable software usually hands you a folder, not 36 loose images.
  const zip = picked.find(isZip);
  if (zip) {
    const fd = new FormData();
    fd.append('archive', zip);
    try {
      toast('Unpacking the sequence…');
      const updated = await api(`/api/yoyos/${editingId}/spin-archive`, { method: 'POST', body: fd });
      renderPhotoStrip(updated.photos);
      updateHero();
      await loadAll();
      const spin = updated.photos.find((p) => p.kind === 'spin');
      toast(`360° spin added${spin ? ` — ${spin.frames.length} frames` : ''}.`);
    } catch (err) {
      toast(err.message, 'error');
    }
    return;
  }

  // Sort numerically so spin_2 lands before spin_10 — the order the frames are
  // sent in is the order the spin rotates.
  const frames = picked
    .filter((f) => f.type.startsWith('image/'))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
  if (frames.length < 2) { toast('Pick at least 2 frames, or a .zip of the sequence.', 'error'); return; }

  const fd = new FormData();
  for (const f of frames) fd.append('frames', f);
  try {
    toast(`Uploading ${frames.length} frames…`);
    const updated = await api(`/api/yoyos/${editingId}/spin`, { method: 'POST', body: fd });
    renderPhotoStrip(updated.photos);
    updateHero();
    await loadAll();
    toast('360 spin added.');
  } catch (err) {
    toast(err.message, 'error');
  }
}

async function uploadVideo(file) {
  if (demoGuard()) return;
  if (!editingId) { toast('Save the yoyo first, then add a video.', 'error'); return; }
  if (!file) return;

  const poster = await posterFromVideo(file);
  if (!poster) { toast('Could not read a frame from that video — try an .mp4 (H.264).', 'error'); return; }

  const fd = new FormData();
  fd.append('video', file);
  fd.append('poster', poster, 'poster.jpg');
  try {
    const updated = await api(`/api/yoyos/${editingId}/video`, { method: 'POST', body: fd });
    renderPhotoStrip(updated.photos);
    updateHero();
    await loadAll();
    toast('Video added.');
  } catch (err) {
    toast(err.message, 'error');
  }
}

// Grabs a still out of a video in the browser, so the server needs no decoder
// (no ffmpeg). Resolves null if the browser can't decode the file.
function posterFromVideo(file) {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const v = document.createElement('video');
    let settled = false;
    const done = (blob) => {
      if (settled) return;
      settled = true;
      URL.revokeObjectURL(url);
      resolve(blob);
    };
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    v.addEventListener('error', () => done(null));
    v.addEventListener('loadeddata', () => {
      // Nudge past 0 — plenty of encoders open on a blank or half-decoded frame.
      v.currentTime = Math.min(0.1, (v.duration || 1) / 10);
    });
    v.addEventListener('seeked', () => {
      const c = document.createElement('canvas');
      c.width = v.videoWidth; c.height = v.videoHeight;
      if (!c.width || !c.height) return done(null);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob((b) => done(b), 'image/jpeg', 0.82);
    }, { once: true });
    // A codec the browser half-supports can stall without ever firing `error`.
    setTimeout(() => done(null), 15000);
  });
}

const spinInput = $('#spinInput');
spinInput.addEventListener('change', async () => {
  await uploadSpin(spinInput.files);
  spinInput.value = '';
});
const videoInput = $('#videoInput');
videoInput.addEventListener('change', async () => {
  await uploadVideo(videoInput.files[0]);
  videoInput.value = '';
});

async function deletePhoto(photoId) {
  try {
    await api(`/api/photos/${photoId}`, { method: 'DELETE' });
    const y = await api(`/api/yoyos/${editingId}`);
    renderPhotoStrip(y.photos);
    renderVideoList(y.videos);
    await loadAll();
  } catch (err) {
    toast(err.message, 'error');
  }
}

// ---- External video embeds (YouTube / Instagram) ----
// Reference material — reviews, trick videos — kept out of the photo gallery so
// they never take the cover slot.
//
// Nothing third-party is requested until the viewer presses play: the card is
// local markup, and the <iframe> is created on click. That matters most on a
// public showcase page, where otherwise every visitor would hand Google or Meta
// a request (and cookies) whether or not they watched anything.

const PROVIDER_ICON = {
  youtube: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M21.6 7.2s-.2-1.4-.8-2c-.8-.8-1.7-.8-2.1-.9C17.2 4.1 12 4.1 12 4.1h-.1s-5.2 0-6.7.2c-.4 0-1.3.1-2.1.9-.6.6-.8 2-.8 2S2.1 8.8 2.1 10.5v1.6c0 1.6.2 3.3.2 3.3s.2 1.4.8 2c.8.8 1.8.8 2.2.9 1.6.1 6.7.2 6.7.2s5.2 0 6.7-.2c.4 0 1.3-.1 2.1-.9.6-.6.8-2 .8-2s.2-1.6.2-3.3v-1.6c0-1.7-.2-3.3-.2-3.3M9.9 14.2V8.6l6.1 2.8z"/></svg>',
  instagram: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="17.2" cy="6.8" r="1.1" fill="currentColor" stroke="none"/></svg>',
};

// One click-to-play card. `embedUrl` is built server-side from a validated
// provider + id pair, so it's never assembled from raw pasted text.
function videoCardHTML(v) {
  const label = v.providerLabel || v.provider;
  const icon = PROVIDER_ICON[v.provider] || '';
  const title = v.title || `${label} video`;
  // posterUrl is the server's locally-cached copy of the provider thumbnail —
  // same-origin, so the "nothing loads from them until play" promise holds.
  const poster = v.posterUrl ? `<img class="vid-thumb" src="${esc(v.posterUrl)}" alt="" loading="lazy" data-fallback-remove />` : '';
  return `<div class="vid-card${v.vertical ? ' vertical' : ''}" data-provider="${esc(v.provider)}">
      <button type="button" class="vid-poster${v.posterUrl ? ' has-thumb' : ''}" data-embed="${esc(v.embedUrl)}" data-title="${esc(title)}"
        aria-label="Play ${esc(title)} on ${esc(label)}">
        ${poster}<span class="vid-play"><svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5.5v13l11-6.5z"/></svg></span>
        <span class="vid-chip">${icon}<span>${esc(label)}</span></span>
      </button>
      <div class="vid-meta">
        <span class="vid-title">${esc(title)}</span>
        <a href="${esc(v.url)}" target="_blank" rel="noopener noreferrer nofollow" class="vid-out">Open on ${esc(label)}</a>
      </div>
    </div>`;
}

function videosSectionHTML(videos) {
  if (!videos || !videos.length) return '';
  return `<div class="detail-videos">
      <h4 class="dv-head">${videos.length > 1 ? 'Videos' : 'Video'}</h4>
      <div class="vid-list">${videos.map(videoCardHTML).join('')}</div>
      <p class="hint dv-note">Videos are hosted on YouTube and Instagram — nothing loads from them until you press play.</p>
    </div>`;
}

// Swaps a card's poster for the real player. Only ever called from a click.
function wireVideoCards(root) {
  root.querySelectorAll('.vid-poster').forEach((btn) => {
    if (btn.dataset.wired) return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', () => {
      const card = btn.closest('.vid-card');
      const frame = document.createElement('iframe');
      frame.src = btn.dataset.embed;
      frame.title = btn.dataset.title;
      frame.loading = 'lazy';
      frame.allow = 'accelerometer; autoplay; clipboard-write; encrypted-media; picture-in-picture; web-share';
      frame.referrerPolicy = 'strict-origin-when-cross-origin';
      frame.allowFullscreen = true;
      frame.setAttribute('frameborder', '0');
      card.classList.add('playing');
      btn.replaceWith(frame);
    });
  });
}

// ---- Media (360 spins, looping video) ----
// The API hands every gallery entry a still `url`/`thumbUrl` whatever its kind,
// so list views render plain <img> tags and never know spins or video exist.
// Only the detail hero and the lightbox call into here.

// A 360 spin: the frames preload, then a horizontal drag maps travel to frame
// index. Roughly one element-width of drag makes one full rotation.
function spinHTML(p, cls) {
  return `<div class="spin-viewer ${cls || ''}" data-spin="${esc(JSON.stringify(p.frames))}"
      tabindex="0" role="img" aria-label="360-degree view — drag, or use the arrow keys, to rotate">
      <img src="${esc(p.frames[0])}" alt="" draggable="false" />
      <span class="spin-badge">360°</span>
      <span class="spin-hint">Drag to rotate</span>
    </div>`;
}

function videoHTML(p, cls) {
  // muted + playsinline are both required for iOS to autoplay at all.
  return `<video class="media-video ${cls || ''}" src="${esc(p.videoUrl)}" poster="${esc(p.url)}"
    autoplay loop muted playsinline preload="metadata"></video>`;
}

// Interactive rendering of one gallery entry, for the detail hero / lightbox.
function mediaHTML(p, cls) {
  if (p.kind === 'spin' && p.frames && p.frames.length > 1) return spinHTML(p, cls);
  if (p.kind === 'video' && p.videoUrl) return videoHTML(p, cls);
  return `<img src="${esc(p.thumbUrl || p.url)}" data-full="${esc(p.url)}" alt="" loading="lazy" data-fallback="${esc(p.url)}" />`;
}

// A still with a corner badge, for grid-like strips where a spin or video
// shouldn't play but should be recognisable as one.
function mediaStillHTML(p, extra = '') {
  const badge = p.kind === 'spin' ? `<span class="media-badge">360° · ${p.frames ? p.frames.length : 0}</span>`
    : p.kind === 'video' ? '<span class="media-badge">Video</span>' : '';
  return `<img src="${esc(p.thumbUrl || p.url)}" alt="" loading="lazy" decoding="async" data-fallback="${esc(p.url)}" />${badge}${extra}`;
}

function wireSpins(root) {
  root.querySelectorAll('.spin-viewer').forEach((el) => {
    if (el.dataset.wired) return;
    el.dataset.wired = '1';
    let frames;
    try { frames = JSON.parse(el.dataset.spin); } catch { return; }
    if (!Array.isArray(frames) || frames.length < 2) return;

    const img = el.querySelector('img');
    // Warm the cache up front: swapping to an unloaded frame mid-drag is what
    // makes a spin feel like it's stuttering rather than rotating.
    frames.forEach((src) => { const pre = new Image(); pre.src = src; });

    let idx = 0, dragging = false, lastX = 0, carry = 0;
    const show = (i) => {
      idx = ((i % frames.length) + frames.length) % frames.length;
      img.src = frames[idx];
    };
    // Pixels of drag per frame — a full sweep of the element is one rotation,
    // floored so a long sequence in a small box still tracks the finger.
    const pxPerFrame = () => Math.max((el.clientWidth || 320) / frames.length, 3);

    el.addEventListener('pointerdown', (e) => {
      dragging = true; lastX = e.clientX; carry = 0;
      el.classList.add('dragging', 'touched');
      try { el.setPointerCapture(e.pointerId); } catch { /* not captureable */ }
      e.preventDefault();
    });
    el.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      carry += e.clientX - lastX;
      lastX = e.clientX;
      const stepPx = pxPerFrame();
      while (Math.abs(carry) >= stepPx) {
        const dir = carry > 0 ? 1 : -1;
        show(idx + dir);
        carry -= dir * stepPx;
      }
    });
    const stop = (e) => {
      dragging = false;
      el.classList.remove('dragging');
      try { el.releasePointerCapture(e.pointerId); } catch { /* already released */ }
    };
    el.addEventListener('pointerup', stop);
    el.addEventListener('pointercancel', stop);
    el.addEventListener('keydown', (e) => {
      if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
      e.preventDefault();
      // The detail modal steps to the previous/next yoyo on arrow keys. While
      // the spin has focus the arrows mean "rotate", so keep them from bubbling
      // up and navigating away mid-turn.
      e.stopPropagation();
      el.classList.add('touched');
      show(idx + (e.key === 'ArrowRight' ? 1 : -1));
    });
  });
}

// ---- Videos (external embeds) in the editor ----

// Rows in the edit form's Videos section: provider, label, and a remove button.
// Deliberately no embedded players here — the editor shouldn't pull third-party
// frames while you're filling in a form.
function renderVideoList(videos) {
  const wrap = $('#videoList');
  if (!wrap) return;
  const list = videos || [];
  if (!editingId) { renderPendingVideos(wrap); return; }
  wrap.innerHTML = list.length
    ? list.map((v) => `
      <div class="video-row" data-vid="${v.id}">
        <span class="vr-icon ${esc(v.provider)}">${PROVIDER_ICON[v.provider] || ''}</span>
        <span class="vr-main">
          <span class="vr-title">${esc(v.title || `${v.providerLabel} video`)}</span>
          <a class="vr-url" href="${esc(v.url)}" target="_blank" rel="noopener noreferrer nofollow">${esc(v.url)}</a>
        </span>
        <button type="button" class="video-del" data-video="${v.id}" title="Remove video">✕</button>
      </div>`).join('')
    : '<p class="hint">No videos yet — paste a YouTube or Instagram link below.</p>';

  wrap.querySelectorAll('.video-del').forEach((btn) =>
    btn.addEventListener('click', () => deleteVideo(Number(btn.dataset.video)))
  );
}

// A new yoyo has no id to attach videos to, so its links wait here until Save
// has created it. Each is { url, title }.
let pendingVideos = [];
function renderPendingVideos(wrap) {
  wrap.innerHTML = pendingVideos.length
    ? pendingVideos.map((v, i) => `
      <div class="video-row">
        <span class="vr-main">
          <span class="vr-title">${esc(v.title || 'Video link')}</span>
          <span class="vr-url">${esc(v.url)}</span>
        </span>
        <button type="button" class="video-del" data-pending="${i}" title="Remove video" aria-label="Remove video">✕</button>
      </div>`).join('') + '<p class="hint">Added when you save.</p>'
    : '<p class="hint">Paste a YouTube or Instagram link below. It’s added when you save.</p>';
  wrap.querySelectorAll('[data-pending]').forEach((btn) => btn.addEventListener('click', () => {
    pendingVideos = pendingVideos.filter((_, i) => i !== Number(btn.dataset.pending));
    renderPendingVideos(wrap);
  }));
}
// A quick look at the address, so an obvious mistake shows up before saving. The
// server still has the final say (parseVideoUrl in server.js).
function isVideoSite(url) {
  try {
    const { hostname } = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return /(^|\.)(youtube\.com|youtube-nocookie\.com|youtu\.be|instagram\.com)$/i.test(hostname);
  } catch { return false; }
}
function queueVideo() {
  const url = $('#videoUrl').value.trim();
  if (!url) { toast('Paste a YouTube or Instagram link first.', 'error'); return false; }
  if (!isVideoSite(url)) { toast('That isn’t a YouTube or Instagram link.', 'error'); return false; }
  if (!pendingVideos.some((v) => v.url === url)) pendingVideos = [...pendingVideos, { url, title: $('#videoTitle').value.trim() }];
  $('#videoUrl').value = '';
  $('#videoTitle').value = '';
  renderVideoList([]);
  return true;
}
// Attaches queued links to a yoyo that now exists. Returns the ones that failed.
async function sendQueuedVideos(id, videos) {
  const failed = [];
  for (const v of videos) {
    try {
      await api(`/api/yoyos/${id}/videos`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(v) });
    } catch (err) { failed.push({ ...v, error: err.message }); }
  }
  return failed;
}

// Returns true when the link was added (or there was nothing to add) — the
// form's submit handler uses this to fold a pending link into Save.
async function addVideo() {
  if (demoGuard()) return false;
  if (!editingId) return queueVideo();
  const url = $('#videoUrl').value.trim();
  if (!url) { toast('Paste a YouTube or Instagram link first.', 'error'); return false; }
  const target = editingId; // the sheet may move to another yoyo while this saves
  try {
    const updated = await api(`/api/yoyos/${target}/videos`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, title: $('#videoTitle').value.trim() }),
    });
    if (editingId === target) {
      $('#videoUrl').value = '';
      $('#videoTitle').value = '';
      renderVideoList(updated.videos);
    }
    await loadAll();
    toast('Video added.');
    return true;
  } catch (err) {
    toast(err.message, 'error');
    return false;
  }
}

async function deleteVideo(videoId) {
  if (demoGuard()) return;
  try {
    await api(`/api/videos/${videoId}`, { method: 'DELETE' });
    const y = await api(`/api/yoyos/${editingId}`);
    renderVideoList(y.videos);
    await loadAll();
  } catch (err) {
    toast(err.message, 'error');
  }
}

$('#videoAddBtn').addEventListener('click', addVideo);
// Enter in either field adds, rather than submitting (and closing) the whole form.
['#videoUrl', '#videoTitle'].forEach((sel) =>
  $(sel).addEventListener('keydown', (e) => {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    addVideo();
  })
);

// ---- Lightbox ----
// Shows one gallery entry full size: a photo, a looping video, or a draggable
// 360 spin. `list` is the set it belongs to, for ←/→ and the Previous/Next
// buttons, which wrap around at the ends. Entries are gallery objects; a bare
// URL is accepted too, for the plain-image callers.
let lightboxList = [];
let lightboxAt = 0;
let lightboxOpener = null;
const lightboxEntry = (m) => (typeof m === 'string' ? { kind: 'photo', url: m } : m);
function openLightbox(media, list = [media]) {
  const item = lightboxEntry(media);
  lightboxList = list.map(lightboxEntry);
  lightboxAt = Math.max(0, lightboxList.findIndex((p) => p === item || (p.url && p.url === item.url)));
  lightboxOpener = document.activeElement;
  showLightboxItem();
  $('#lightbox').classList.remove('hidden');
  $('#lightboxClose').focus({ preventScroll: true });
}
function showLightboxItem() {
  const item = lightboxList[lightboxAt];
  const many = lightboxList.length > 1;
  const place = `${lightboxAt + 1} of ${lightboxList.length}`;
  const body = $('#lightboxBody');
  body.innerHTML = item.kind === 'spin' && item.frames && item.frames.length > 1
    ? spinHTML(item, 'spin-lightbox')
    : item.kind === 'video' && item.videoUrl
      ? `<video class="media-video" src="${esc(item.videoUrl)}" poster="${esc(item.url)}" autoplay loop muted playsinline controls></video>`
      : `<img src="${esc(item.url)}" alt="${many ? `Photo ${place}` : 'Photo'}" />`;
  wireSpins(body);
  $('#lightboxCount').textContent = many ? place : '';
  for (const sel of ['#lightboxPrev', '#lightboxNext', '#lightboxCount']) $(sel).classList.toggle('hidden', !many);
}
function lightboxStep(dir) {
  const n = lightboxList.length;
  if (n < 2) return;
  lightboxAt = (lightboxAt + dir + n) % n;
  showLightboxItem();
}
const lightboxOpen = () => !$('#lightbox').classList.contains('hidden');
function closeLightbox() {
  $('#lightbox').classList.add('hidden');
  $('#lightboxBody').innerHTML = ''; // stop playback / release frames
  focusIfVisible(lightboxOpener);
}
// Makes every full-size photo inside `root` open the lightbox on that set.
function wireLightbox(root) {
  const imgs = [...root.querySelectorAll('img[data-full]')];
  const list = imgs.map((img) => img.dataset.full);
  imgs.forEach((img) => img.addEventListener('click', () => openLightbox(img.dataset.full, list)));
}
// Clicking anywhere on the lightbox (including the image) closes it, except on
// Previous/Next, a drag that started on a spin, or the video's own controls,
// which would close it out from under you.
$('#lightbox').addEventListener('click', (e) => {
  if (e.target.closest('.spin-viewer, video')) return;
  closeLightbox();
});
$('#lightboxPrev').addEventListener('click', (e) => { e.stopPropagation(); lightboxStep(-1); });
$('#lightboxNext').addEventListener('click', (e) => { e.stopPropagation(); lightboxStep(1); });

// ---- CSV import ----
$('#importBtn').addEventListener('click', () => $('#importInput').click());
$('#importInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const fd = new FormData();
  fd.append('file', file);
  try {
    const r = await api('/api/import', { method: 'POST', body: fd });
    await loadAll();
    toast(`Import complete — added ${r.created}, updated ${r.updated}${r.skipped ? `, skipped ${r.skipped}` : ''}.`, 'ok');
    const ignored = r.ignoredColumns || [];
    if (ignored.length) {
      const names = ignored.slice(0, 5).join(', ') + (ignored.length > 5 ? ` and ${ignored.length - 5} more` : '');
      toast(`Not imported, because there is no matching field: ${names}. To keep a column, add a field with that name in Settings and import again.`, '', 9000);
    }
  } catch (err) {
    toast('Import failed: ' + err.message, 'error');
  } finally {
    e.target.value = '';
  }
});

// ---- Events: filters ----
// The filter itself changes at once; only the redraw waits. So anything else
// that renders meanwhile (clearing, a saved view) is never undone by it.
const renderSearchSoon = debounce(() => { if (currentView === 'collection') render(); }, SEARCH_DELAY_MS);
$('#search').addEventListener('input', (e) => { filters.q = e.target.value; view.page = 1; renderSearchSoon(); });
$('#sort').addEventListener('change', (e) => { filters.sort = e.target.value; filters.sortDir = defaultDir(e.target.value); render(); });
$('#sortDirBtn').addEventListener('click', () => { filters.sortDir = filters.sortDir === 'asc' ? 'desc' : 'asc'; render(); });
$('#clearFilters').addEventListener('click', clearAllFilters);
wireSaleControlsOnce();

// Resets every filter (search, checkboxes, ranges) back to defaults.
function clearAllFilters() {
  filters.q = '';
  filters.brands = []; filters.compositions = []; filters.conditions = [];
  filters.material = ''; filters.status = ''; filters.retiredOnly = false; filters.listed = false; filters.favOnly = false; filters.lentOut = false;
  filters.paidMin = filters.paidMax = filters.retailMin = filters.retailMax = filters.weightMin = filters.weightMax = null;
  $('#search').value = '';
  view.page = 1;
  buildFilterPanel();
  render();
}

// ---- Advanced filter panel ----
function num(v) { const n = parseFloat(v); return isNaN(n) ? null : n; }

// Rebuilds the advanced filter popover (brand checklist with counts,
// composition/condition chips, material text, status, ranges) and wires each
// control to mutate `filters` and re-render — not rebuilt on every keystroke,
// so focus isn't lost while typing in a range input.
function buildFilterPanel() {
  const panel = $('#filterPanel');
  if (!panel) return;
  const brands = [...new Set(everOwnedYoyos().map((y) => y.brand).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const conds = [...new Set([...(DATALIST_SEEDS.conditionList || []), ...yoyos.map((y) => y.condition).filter(Boolean)])];
  const comps = ['BI', 'MN', 'TRI'];
  const chip = (group, val, label) =>
    `<button type="button" class="filter-chip ${filters[group].includes(val) ? 'active' : ''}" data-group="${group}" data-val="${esc(val)}">${esc(label)}</button>`;
  const money$ = isOwnerState;

  panel.innerHTML =
    `<div class="filter-section"><div class="filter-label">Brand</div>
       <div class="filter-checks">${brands.map((b) => {
         const n = everOwnedYoyos().filter((y) => y.brand === b).length;
         return `<label class="filter-check"><input type="checkbox" data-brand="${esc(b)}" ${filters.brands.includes(b) ? 'checked' : ''}><span>${esc(b)}</span><span class="filter-num">${n}</span></label>`;
       }).join('') || '<span class="hint">No brands yet.</span>'}</div>
     </div>` +
    `<div class="filter-section"><div class="filter-label">Composition</div>
       <div class="filter-chip-row">${comps.map((c) => chip('compositions', c, c)).join('')}</div></div>` +
    `<div class="filter-section"><div class="filter-label">Condition</div>
       <div class="filter-chip-row">${conds.map((c) => chip('conditions', c, c)).join('')}</div></div>` +
    `<div class="filter-section"><div class="filter-label">Material contains</div>
       <input type="text" id="fMaterial" placeholder="e.g. AL, Ti, SS" value="${esc(filters.material)}"></div>` +
    (money$ ? `<div class="filter-section"><div class="filter-label">Status</div>
       <div class="seg" id="fStatus">
         <button type="button" class="seg-btn ${!filters.status ? 'active' : ''}" data-status="">All</button>
         <button type="button" class="seg-btn ${filters.status === 'in' ? 'active' : ''}" data-status="in">In hand</button>
         <button type="button" class="seg-btn ${filters.status === 'order' ? 'active' : ''}" data-status="order">On order</button>
       </div></div>` : '') +
    `<div class="filter-section filter-toggles">
       <label class="filter-check"><input type="checkbox" id="fRetired" ${filters.retiredOnly ? 'checked' : ''}><span>Retired only</span></label>
       <label class="filter-check"><input type="checkbox" id="fFav" ${filters.favOnly ? 'checked' : ''}><span>Favorites only</span></label>
       ${money$ ? `<label class="filter-check"><input type="checkbox" id="fLent" ${filters.lentOut ? 'checked' : ''}><span>Lent out</span></label>` : ''}
     </div>` +
    (money$ ? `<div class="filter-section"><div class="filter-label">Paid ($)</div>
       <div class="filter-range"><input type="number" id="fPaidMin" placeholder="min" value="${filters.paidMin ?? ''}"><span>–</span><input type="number" id="fPaidMax" placeholder="max" value="${filters.paidMax ?? ''}"></div></div>` : '') +
    (money$ ? `<div class="filter-section"><div class="filter-label">Retail ($)</div>
       <div class="filter-range"><input type="number" id="fRetailMin" placeholder="min" value="${filters.retailMin ?? ''}"><span>–</span><input type="number" id="fRetailMax" placeholder="max" value="${filters.retailMax ?? ''}"></div></div>` : '') +
    `<div class="filter-section"><div class="filter-label">Weight (g)</div>
       <div class="filter-range"><input type="number" id="fWeightMin" placeholder="min" value="${filters.weightMin ?? ''}"><span>–</span><input type="number" id="fWeightMax" placeholder="max" value="${filters.weightMax ?? ''}"></div></div>`;

  // Wire interactions (mutate state, re-render; don't rebuild to keep focus).
  panel.querySelectorAll('[data-brand]').forEach((cb) => cb.addEventListener('change', () => {
    const b = cb.dataset.brand;
    if (cb.checked) { if (!filters.brands.includes(b)) filters.brands.push(b); }
    else filters.brands = filters.brands.filter((x) => x !== b);
    view.page = 1; render();
  }));
  panel.querySelectorAll('.filter-chip').forEach((btn) => btn.addEventListener('click', () => {
    const g = btn.dataset.group, v = btn.dataset.val;
    if (filters[g].includes(v)) filters[g] = filters[g].filter((x) => x !== v);
    else filters[g].push(v);
    btn.classList.toggle('active');
    view.page = 1; render();
  }));
  const onInput = (id, fn) => { const el = panel.querySelector(id); if (el) el.addEventListener('input', () => { fn(el.value); view.page = 1; render(); }); };
  onInput('#fMaterial', (v) => { filters.material = v.trim(); });
  onInput('#fPaidMin', (v) => { filters.paidMin = num(v); });
  onInput('#fPaidMax', (v) => { filters.paidMax = num(v); });
  onInput('#fRetailMin', (v) => { filters.retailMin = num(v); });
  onInput('#fRetailMax', (v) => { filters.retailMax = num(v); });
  onInput('#fWeightMin', (v) => { filters.weightMin = num(v); });
  onInput('#fWeightMax', (v) => { filters.weightMax = num(v); });
  panel.querySelectorAll('#fStatus [data-status]').forEach((b) => b.addEventListener('click', () => {
    filters.status = b.dataset.status;
    panel.querySelectorAll('#fStatus .seg-btn').forEach((x) => x.classList.toggle('active', x === b));
    view.page = 1; render();
  }));
  const fRet = panel.querySelector('#fRetired'); if (fRet) fRet.addEventListener('change', () => { filters.retiredOnly = fRet.checked; view.page = 1; render(); });
  const fFav = panel.querySelector('#fFav'); if (fFav) fFav.addEventListener('change', () => { filters.favOnly = fFav.checked; view.page = 1; render(); });
  const fLent = panel.querySelector('#fLent'); if (fLent) fLent.addEventListener('change', () => { filters.lentOut = fLent.checked; view.page = 1; render(); });
}

// Updates the numeric badge on the filter toggle button.
function updateFilterCount() {
  const badge = $('#filterCount');
  if (!badge) return;
  const n = activeFilterCount();
  badge.textContent = n;
  badge.classList.toggle('hidden', n === 0);
}

// Renders the row of removable "chips" below the toolbar summarizing every
// active filter, plus a "Save view" button when the owner has any filters set.
function renderActiveFilters() {
  const wrap = $('#activeFilters');
  if (!wrap) return;
  const chips = [];
  const add = (label, onRemove) => chips.push({ label, onRemove });
  filters.brands.forEach((b) => add(b, () => { filters.brands = filters.brands.filter((x) => x !== b); }));
  filters.compositions.forEach((c) => add(c, () => { filters.compositions = filters.compositions.filter((x) => x !== c); }));
  filters.conditions.forEach((c) => add(c, () => { filters.conditions = filters.conditions.filter((x) => x !== c); }));
  if (filters.material) add(`Material: ${filters.material}`, () => { filters.material = ''; });
  if (filters.status === 'in') add('In hand', () => { filters.status = ''; });
  if (filters.status === 'order') add('On order', () => { filters.status = ''; });
  if (filters.retiredOnly) add('Retired', () => { filters.retiredOnly = false; });
  if (filters.listed) add('Listed', () => { filters.listed = false; });
  if (filters.favOnly) add('Favorites', () => { filters.favOnly = false; });
  if (filters.lentOut) add('Lent out', () => { filters.lentOut = false; });
  const rangeLabel = (name, min, max, fmt = (v) => v) =>
    min != null && max != null ? `${name} ${fmt(min)}–${fmt(max)}` : min != null ? `${name} ≥ ${fmt(min)}` : `${name} ≤ ${fmt(max)}`;
  if (filters.paidMin != null || filters.paidMax != null) add(rangeLabel('Paid', filters.paidMin, filters.paidMax, (v) => '$' + v), () => { filters.paidMin = filters.paidMax = null; });
  if (filters.retailMin != null || filters.retailMax != null) add(rangeLabel('Retail', filters.retailMin, filters.retailMax, (v) => '$' + v), () => { filters.retailMin = filters.retailMax = null; });
  if (filters.weightMin != null || filters.weightMax != null) add(rangeLabel('Weight', filters.weightMin, filters.weightMax, (v) => v + 'g'), () => { filters.weightMin = filters.weightMax = null; });

  wrap.classList.toggle('hidden', chips.length === 0);
  const saveBtn = (canEditState && chips.length) ? '<button type="button" class="btn btn-ghost btn-sm save-view-btn">＋ Save view</button>' : '';
  wrap.innerHTML = chips.map((c, i) => `<button type="button" class="chip-remove" data-i="${i}">${esc(c.label)}<span class="x">✕</span></button>`).join('') + saveBtn;
  wrap.querySelectorAll('[data-i]').forEach((btn) => btn.addEventListener('click', () => {
    chips[Number(btn.dataset.i)].onRemove();
    view.page = 1;
    buildFilterPanel();
    render();
  }));
  const sb = wrap.querySelector('.save-view-btn');
  if (sb) sb.addEventListener('click', saveCurrentAsView);
}

// Filter panel open/close
$('#filterBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const open = $('#filterPanel').classList.toggle('hidden');
  $('#filterBtn').setAttribute('aria-expanded', String(!open));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.filter-menu')) $('#filterPanel').classList.add('hidden');
});

// ---- Events: view ----
$('#viewTile').addEventListener('click', () => { view.mode = 'tile'; saveView(); render(); });
$('#viewRow').addEventListener('click', () => { view.mode = 'row'; saveView(); render(); });
$('#statusSeg')?.addEventListener('click', (e) => {
  const b = e.target.closest('[data-status]'); if (b) applyStatusFilter(b.dataset.status);
});
$('#selectBtn').addEventListener('click', () => setSelectMode(!selectMode));
$('#listEditBtn').addEventListener('click', () => setListEdit(!listEditMode));
$('#tileSize').addEventListener('change', (e) => { view.size = e.target.value; saveView(); render(); });
$('#pageSize').addEventListener('change', (e) => {
  view.pageSize = e.target.value === 'all' ? 'all' : Number(e.target.value);
  view.page = 1; saveView(); render();
});
$('#prevPage').addEventListener('click', () => { if (view.page > 1) { view.page--; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); } });
$('#nextPage').addEventListener('click', () => { view.page++; render(); window.scrollTo({ top: 0, behavior: 'smooth' }); });

// Fields / Views popovers. Toggles are wired per button; a single generic
// outside-click closes any open popover whose own .fields-menu wasn't clicked.
wirePopoverToggle('#fieldsBtn', '#fieldsPanel');
wirePopoverToggle('#collectionViewsBtn', '#collectionViewsPanel');
wirePopoverToggle('#saleFieldsBtn', '#saleFieldsPanel');
wirePopoverToggle('#saleViewsBtn', '#saleViewsPanel');
document.addEventListener('click', (e) => {
  if (e.target.closest('.fields-menu')) return;
  document.querySelectorAll('.fields-menu .popover').forEach((p) => p.classList.add('hidden'));
});

$('#addBtn').addEventListener('click', () => openAdd());

// ---- Sidebar navigation ----
document.querySelectorAll('#sidebarNav .nav-item').forEach((b) =>
  b.addEventListener('click', () => setView(b.dataset.view))
);

// ---- Toolbar data menu (Import / Export / Backup / Restore) ----
$('#dataMenuBtn').addEventListener('click', (e) => {
  e.stopPropagation();
  const panel = $('#dataPanel');
  const open = panel.classList.toggle('hidden');
  $('#dataMenuBtn').setAttribute('aria-expanded', String(!open));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.data-menu')) $('#dataPanel').classList.add('hidden');
});
$('#dataPanel').addEventListener('click', () => $('#dataPanel').classList.add('hidden'));

document.querySelectorAll('[data-close]').forEach((el) =>
  el.addEventListener('click', (e) => {
    if (e.target !== el) return;
    if (el.closest('#settingsModal')) closeSettings();
    else if (el.closest('#loginModal')) closeLogin();
    else if (el.closest('#detailModal')) closeDetail();
    else requestCloseModal();
  })
);
document.addEventListener('keydown', (e) => {
  // ⌘K / Ctrl+K → jump to search
  if ((e.metaKey || e.ctrlKey) && (e.key === 'k' || e.key === 'K')) {
    e.preventDefault();
    if (currentView !== 'collection') setView('collection');
    const s = $('#search'); if (s) { s.focus(); s.select(); }
    return;
  }
  const arrow = e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
  // A photo open full size takes ←/→ for itself; the yoyo behind it stays put.
  if (arrow && lightboxOpen()) {
    // A focused video keeps the arrows for its own controls (seek).
    if (document.activeElement?.closest?.('#lightbox video')) return;
    e.preventDefault(); lightboxStep(arrow); return;
  }
  // ←/→ steps through yoyos while the detail view is open (not while typing)
  const detailOpen = !$('#detailModal').classList.contains('hidden');
  if (detailOpen && arrow && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) {
    e.preventDefault();
    detailStep(arrow);
    return;
  }
  if (e.key !== 'Escape') return;
  // Topmost first: one Escape closes one thing.
  if (document.querySelector('.context-menu')) dismissCardMenu();
  else if (lightboxOpen()) closeLightbox();
  else if (!$('#settingsModal').classList.contains('hidden')) closeSettings();
  else if (!$('#loginModal').classList.contains('hidden')) closeLogin();
  else if (!$('#catalogModal').classList.contains('hidden')) closeCatalog();
  else if (!modal.classList.contains('hidden')) requestCloseModal();
  else if (detailOpen) closeDetail();
  else closePopovers();
});

// Closes any open toolbar popover and returns focus to the button that opened it.
function closePopovers() {
  document.querySelectorAll('.popover:not(.hidden)').forEach((panel) => {
    panel.classList.add('hidden');
    const btn = panel.parentElement.querySelector('[aria-expanded]');
    if (btn) { btn.setAttribute('aria-expanded', 'false'); focusIfVisible(btn); }
  });
}

// ---- Focus trap: keep Tab within the topmost open modal ----
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Tab') return;
  // getClientRects, not offsetParent: that is always null for a fixed-position
  // element, which every .modal is.
  const modals = [...document.querySelectorAll('.modal')].filter((m) => m.getClientRects().length);
  const top = lightboxOpen() ? $('#lightbox') : modals[modals.length - 1];
  if (!top) return;
  const f = [...top.querySelectorAll('button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])')]
    .filter((el) => !el.disabled && el.getClientRects().length);
  if (!f.length) return;
  const first = f[0], last = f[f.length - 1];
  const at = document.activeElement;
  // Focus sits on the sheet itself right after it opens.
  const outside = !top.contains(at) || at.classList.contains('modal-card');
  if (e.shiftKey && (at === first || outside)) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (at === last || outside)) { e.preventDefault(); first.focus(); }
});

// ---- Utils ----
function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])
  );
}

// ---- Access / login ----
// On a public demo, show a friendly "editing is disabled" message instead of
// letting a write hit the server and come back a 403. Returns true if blocked.
const DEMO_LOCK_MSG = 'This is a read-only demo — editing is disabled.';
function demoGuard() {
  if (!demoModeState) return false;
  toast(DEMO_LOCK_MSG, 'error');
  return true;
}

// Banner + tooltips for a public demo so visitors know what they're looking at
// and that editing is off. (Writes are also blocked server-side regardless.)
function renderDemoBanner(loggedIn) {
  document.body.classList.toggle('demo-mode', demoModeState);
  const tip = demoModeState ? 'Editing is disabled in this demo' : '';
  ['#addBtn', '#saveBtn', '#saveAddAnotherBtn', '#deleteBtn', '#detailEdit', '#detailColorway', '#detailDelete', '#selectBtn']
    .forEach((sel) => { const el = $(sel); if (el) el.title = tip; });

  let bar = document.getElementById('demoBanner');
  if (!demoModeState) { if (bar) bar.remove(); return; }
  const content = document.querySelector('.content');
  if (!content) return;
  if (!bar) {
    bar = document.createElement('div');
    bar.id = 'demoBanner';
    bar.className = 'demo-banner';
    content.prepend(bar);
  }
  bar.innerHTML = loggedIn
    ? '🪀 <strong>Demo</strong> — this is the owner view. Editing is disabled in the demo.'
    : '🪀 <strong>Live demo.</strong> Log in with password <strong>demo</strong> to see the owner view. Editing is disabled.';
}

// Fetches /api/config (edit permission, login/demo state, whether carrier
// tracking is configured) and updates the chrome accordingly — this runs once
// on load and again after login/logout.
async function loadConfig() {
  let c = { canEdit: true, loginEnabled: false, loggedIn: false };
  try { c = await api('/api/config'); } catch { /* default: editable */ }
  canEditState = !!c.canEdit;
  isOwnerState = c.isOwner === undefined ? !!c.canEdit : !!c.isOwner;
  readOnlyState = !!c.readOnly;
  trackingEnabledState = !!c.trackingEnabled;
  demoModeState = !!c.demoMode;
  if (c.version) { const v = $('#appVersion'); if (v) v.textContent = 'v' + c.version; }
  renderDemoBanner(!!c.loggedIn);
  document.body.classList.toggle('read-only', !c.canEdit);
  document.body.classList.toggle('owner', !!c.isOwner);
  $('#loginBtn').classList.toggle('hidden', !c.loginEnabled || c.loggedIn);
  $('#logoutBtn').classList.toggle('hidden', !c.loggedIn);
  $('#navArrivals').classList.toggle('hidden', !isOwnerState); // Arrivals is owner-only
  $('#navWishlist').classList.toggle('hidden', !isOwnerState); // visitors see a shared wishlist under For Sale
  $('#navSold').classList.toggle('hidden', !isOwnerState); // Sold history is owner-only
  $('#navCases').classList.toggle('hidden', !isOwnerState); // so are display cases
  if (!isOwnerState && OWNER_VIEWS.includes(currentView)) setView('collection');
  // The switch is owner-only, and must stay reachable WHILE read-only is on or
  // there would be no way back.
  const ro = $('#readOnlyAdmin');
  if (ro) ro.classList.toggle('hidden', !isOwnerState);
  const pub = $('#publicInsightsAdmin');
  if (pub) pub.classList.toggle('hidden', !isOwnerState);
  $('#publicWishlistAdmin')?.classList.toggle('hidden', !isOwnerState);
  const sess = $('#sessionsAdmin');
  if (sess) sess.classList.toggle('hidden', !c.loggedIn);
  const roBox = $('#readOnlyToggle');
  if (roBox) roBox.checked = readOnlyState;
  updateToolbar();
  renderSmartViews();
  applySortVisibility();
}

// In public view, the financial sort options would sort by hidden data, so hide them.
function applySortVisibility() {
  const sensitive = ['paid', 'retail', 'percent_off', 'purchase_date', 'sold_date', 'market_value'];
  [...$('#sort').options].forEach((o) => {
    const hide = !isOwnerState && sensitive.includes(o.value);
    o.hidden = hide;
    o.disabled = hide;
  });
  if (!isOwnerState && sensitive.includes(filters.sort)) {
    filters.sort = 'brand'; filters.sortDir = 'asc'; $('#sort').value = 'brand';
  }
}

$('#loginBtn').addEventListener('click', () => {
  $('#loginError').classList.add('hidden');
  $('#loginForm').reset();
  noteOpener();
  $('#loginModal').classList.remove('hidden');
  $('#loginForm').password.focus();
});
function closeLogin() { $('#loginModal').classList.add('hidden'); restoreOpener(); }

$('#loginForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const r = await api('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: $('#loginForm').password.value }),
    });
    if (r && r.token) { try { localStorage.setItem('yoyoToken', r.token); } catch { /* ignore */ } }
    closeLogin();
    await loadConfig();
    await loadAll();
  } catch (err) {
    $('#loginError').textContent = err.message || 'Incorrect password.';
    $('#loginError').classList.remove('hidden');
  }
});

$('#logoutAllBtn')?.addEventListener('click', async () => {
  if (!confirm('Sign out every browser and app? They will all need the password again.')) return;
  const status = $('#logoutAllStatus');
  try {
    await api('/api/logout-all', { method: 'POST' });
  } catch (err) {
    if (status) status.textContent = err.message || 'Could not sign out everywhere.';
    return;
  }
  try { localStorage.removeItem('yoyoToken'); } catch { /* ignore */ }
  closeModal(); closeDetail();
  await loadConfig();
  await loadAll();
});

$('#logoutBtn').addEventListener('click', async () => {
  try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
  try { localStorage.removeItem('yoyoToken'); } catch { /* ignore */ }
  closeModal(); closeDetail();
  await loadConfig();
  await loadAll();
});

// ---- CSV export / backup downloads ----
// A plain link can't send the sign-in token, so inside another site's frame,
// where the browser withholds the cookie, it gets "Log in to export". There the
// file is fetched with the token instead. Where the cookie works the link is
// left to the browser: it streams to disk, and a backup can be gigabytes.
function saveAs(href, filename) {
  const a = document.createElement('a');
  a.href = href;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}
async function downloadWithToken(url) {
  const res = await fetch(url, { headers: authHeaders() });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || `Download failed (${res.status})`);
  const name = (res.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] || url.split('/').pop();
  const blobUrl = URL.createObjectURL(await res.blob());
  saveAs(blobUrl, name);
  setTimeout(() => URL.revokeObjectURL(blobUrl), 60_000);
}
for (const sel of ['#exportBtn', '#backupBtn']) {
  $(sel).addEventListener('click', async (e) => {
    if (!authHeaders().Authorization) return; // not signed in with a token: an ordinary link
    e.preventDefault();
    const url = $(sel).getAttribute('href');
    const cookieWorks = await fetch('/api/config').then((r) => r.json()).then((c) => c.isOwner).catch(() => false);
    if (cookieWorks) { saveAs(url, ''); return; }
    const status = progressToast('Preparing your download…');
    try { await downloadWithToken(url); }
    catch (err) { toast(err.message, 'error'); }
    finally { status.done(); }
  });
}

// ---- Insurance catalog ----
$('#catalogBtn').addEventListener('click', openCatalog);
$('#catalogPrint').addEventListener('click', printCatalog);
$('#catalogModal').querySelectorAll('[data-close]').forEach((el) => el.addEventListener('click', closeCatalog));
for (const sel of ['#catalogOwner', '#catalogPhotos', '#catalogOnOrder']) $(sel).addEventListener('input', renderCatalog);

// ---- Backup / restore ----
$('#restoreBtn').addEventListener('click', () => $('#restoreInput').click());
$('#restoreInput').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  if (!await confirmDialog({ title: 'Restore from backup?', message: 'This REPLACES your entire collection — all yoyos and photos — with the contents of this backup.', confirmText: 'Restore', danger: true })) {
    e.target.value = '';
    return;
  }
  const status = progressToast('Uploading backup… 0%');
  try {
    const r = await uploadBackup(file, (frac) => {
      status.update(frac < 1 ? `Uploading backup… ${Math.floor(frac * 100)}%` : 'Restoring — unpacking photos…');
    });
    await loadAll();
    toast(`Restore complete — ${r.yoyos} yoyos, ${r.photoFiles} photos.`, 'ok');
  } catch (err) {
    toast('Restore failed: ' + err.message, 'error');
  } finally {
    status.done();
    e.target.value = '';
  }
});

// Sends a backup in chunks (see the chunked-restore routes in server.js): a
// full backup with photos can run past a gigabyte, more than the proxy in
// front of a shared host accepts in one request. Each chunk is retried on its
// own, so a flaky connection or the rate limiter costs seconds, not the upload.
async function uploadBackup(file, onProgress) {
  const json = { 'Content-Type': 'application/json' };
  const { id, chunkSize: maxChunk } = await api('/api/restore/uploads', {
    method: 'POST', headers: json, body: JSON.stringify({ size: file.size }),
  });
  // We can't know the proxy's body limit up front, so start modest and halve
  // on a 413 until chunks fit.
  let chunk = Math.min(maxChunk, 8 * 1024 * 1024);
  let offset = 0, failures = 0;
  try {
    while (offset < file.size) {
      const end = Math.min(offset + chunk, file.size);
      let res = null;
      try {
        res = await fetch(`/api/restore/uploads/${id}?offset=${offset}`, {
          method: 'PUT', headers: authHeaders({ 'Content-Type': 'application/octet-stream' }), body: file.slice(offset, end),
        });
      } catch { /* network drop — retried below */ }
      if (res && res.ok) {
        offset = (await res.json()).received;
        failures = 0;
        onProgress(offset / file.size);
        continue;
      }
      const body = res ? await res.json().catch(() => ({})) : {};
      if (res && res.status === 413 && chunk > 256 * 1024) { chunk = Math.floor(chunk / 2); continue; }
      if (res && res.status === 409 && Number.isSafeInteger(body.received)) { offset = body.received; continue; }
      const retryable = !res || res.status === 429 || res.status >= 500;
      if (!retryable || ++failures > 6) throw new Error(body.error || (res ? `Upload failed (${res.status})` : 'Connection lost'));
      const wait = res && res.status === 429 ? Number(res.headers.get('Retry-After')) || 10 : 2 ** failures;
      await new Promise((r) => setTimeout(r, wait * 1000));
    }
    return await api(`/api/restore/uploads/${id}/finish`, {
      method: 'POST', headers: json, body: JSON.stringify({ size: file.size }),
    });
  } catch (err) {
    fetch(`/api/restore/uploads/${id}`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
    throw err;
  }
}

// ---- Settings: design language ----
// (No light/dark control: both design languages are light-only, so the old
// Auto/Light/Dark segment did nothing. The boot script pins data-theme="light".)
function syncDesignSeg() {
  const cur = document.documentElement.dataset.design || 'organic';
  document.querySelectorAll('#designSeg .seg-btn').forEach((b) => b.classList.toggle('active', b.dataset.design === cur));
}
// Applies and persists a design language. Organic is the base token set in
// styles.css; Modernist re-tokens it via themes/modernist.css under
// [data-design="modernist"].
function applyDesign(d) {
  document.documentElement.dataset.design = d;
  try { localStorage.setItem('yoyoDesign', d); } catch { /* ignore */ }
  syncDesignSeg();
}
document.querySelectorAll('#designSeg .seg-btn').forEach((b) =>
  b.addEventListener('click', () => applyDesign(b.dataset.design))
);

// ---- Settings modal ----
$('#settingsBtn').addEventListener('click', () => {
  syncDesignSeg();
  renderFieldList();
  resetAddFieldForm();
  noteOpener();
  $('#publicInsightsToggle').checked = publicInsights;
  $('#publicInsightsToggle').disabled = !canEditState; // read-only mode refuses the save
  $('#publicWishlistToggle').checked = publicWishlist;
  $('#publicWishlistToggle').disabled = !canEditState;
  $('#settingsModal').classList.remove('hidden');
  focusSheet('#settingsModal');
});

function closeSettings() { $('#settingsModal').classList.add('hidden'); restoreOpener(); }

// Read-only mode. Saved server-side so it holds for every visitor and survives
// a restart, and re-read through loadConfig so the whole UI repaints at once.
const readOnlyBox = $('#readOnlyToggle');
if (readOnlyBox) {
  readOnlyBox.addEventListener('change', async () => {
    const on = readOnlyBox.checked;
    const status = $('#readOnlyStatus');
    if (status) status.textContent = 'Saving…';
    try {
      await api('/api/settings/read_only', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ value: on ? '1' : '' }),
      });
      await loadConfig();
      await loadAll();
      if (status) status.textContent = on ? 'Editing is off.' : 'Editing is on.';
      toast(on ? 'Read-only mode on — this site is now a mirror.' : 'Read-only mode off.', 'ok');
    } catch (e) {
      readOnlyBox.checked = !on;   // put the switch back where it was
      if (status) status.textContent = '';
      toast(e.message || 'Could not change read-only mode.', 'error');
    }
  });
}

// Settings switches that share something with visitors. Off until the owner says so.
function wirePublicSwitch(sel, key, apply, onText, offText) {
  $(sel).addEventListener('change', async (e) => {
    const box = e.target, on = box.checked;
    box.disabled = true;
    try {
      await api(`/api/settings/${key}`, {
        method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: on ? '1' : '' }),
      });
      apply(on);
      toast(on ? onText : offText, 'ok');
    } catch (err) {
      box.checked = !on;
      toast(err.message || 'Could not change that setting.', 'error');
    }
    box.disabled = !canEditState;
  });
}
wirePublicSwitch('#publicInsightsToggle', 'public_insights', (on) => { publicInsights = on; },
  'Visitors can now see your fun Insights sections.', 'Your fun Insights sections are private again.');
wirePublicSwitch('#publicWishlistToggle', 'public_wishlist', (on) => { publicWishlist = on; refreshCurrentView(); },
  'Your wishlist now shows on the public For Sale page.', 'Your wishlist is private again.');

// Check GitHub for a newer release. The app never updates itself (a container
// can't safely restart into a new image) — on a hit we show the exact command
// for this instance's setup, with a copy button.
$('#checkUpdateBtn')?.addEventListener('click', async () => {
  const btn = $('#checkUpdateBtn');
  const status = $('#updateStatus');
  btn.disabled = true;
  status.className = 'status-banner';
  status.classList.remove('hidden');
  status.textContent = 'Checking for updates…';
  try {
    const r = await api('/api/check-update');
    const cur = 'v' + (r.current || '?');
    if (r.error) {
      status.className = 'status-banner warn';
      status.textContent = `Couldn't check right now (${r.error}) You're on ${cur}.`;
    } else if (r.updateAvailable) {
      const cmd = r.updateCommand || '';
      status.className = 'status-banner';
      status.innerHTML =
        `<div class="update-head"><strong>Update available: v${esc(r.latest)}</strong>` +
        ` <span class="update-cur">you're on ${esc(cur)}</span></div>` +
        (r.releaseUrl ? `<a href="${esc(r.releaseUrl)}" target="_blank" rel="noopener" class="update-notes">Release notes ↗</a>` : '') +
        (cmd ? `<div class="update-cmd"><code id="updateCmd">${esc(cmd)}</code>` +
          `<button type="button" class="btn btn-ghost btn-sm" id="copyUpdateCmd">Copy</button></div>` +
          `<p class="hint">Run it where this app is installed, then reload.</p>` : '');
      $('#copyUpdateCmd')?.addEventListener('click', async () => {
        try { await navigator.clipboard.writeText(cmd); toast('Command copied.', 'ok'); }
        catch { toast('Could not copy — select and copy it manually.', 'error'); }
      });
    } else {
      status.className = 'status-banner ok';
      status.textContent = `You're up to date (${cur}).`;
    }
  } catch (err) {
    status.className = 'status-banner warn';
    status.textContent = 'Failed: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});

// Generate thumbnails for existing photos (one-time, cuts image bandwidth).
$('#optimizePhotosBtn').addEventListener('click', async () => {
  const btn = $('#optimizePhotosBtn');
  const status = $('#optimizeStatus');
  btn.disabled = true;
  status.className = 'status-banner';
  status.classList.remove('hidden');
  status.textContent = 'Generating thumbnails… this can take a minute.';
  try {
    const r = await api('/api/photos/optimize', { method: 'POST' });
    status.className = 'status-banner ok';
    status.textContent = `Done — ${r.processed} optimized, ${r.skipped} already done${r.failed ? `, ${r.failed} failed` : ''} (of ${r.total}).`;
    await loadAll();
  } catch (err) {
    status.className = 'status-banner warn';
    status.textContent = 'Failed: ' + err.message;
  } finally {
    btn.disabled = false;
  }
});

// ---- Settings: custom field management ----
// Fetches custom field definitions from the server and rebuilds ALL_FIELDS.
async function loadFields() {
  try { customDefs = await api('/api/fields'); } catch { customDefs = []; }
  rebuildRegistry();
}
// Drops any view.fields entries pointing at a custom field that's since been
// deleted, so a stale key doesn't linger in the field picker/localStorage.
function pruneViewFields() {
  const keys = new Set(ALL_FIELDS.map((f) => f.key));
  view.fields = view.fields.filter((k) => keys.has(k));
  saveView();
}
let editingFieldId = null;

// Renders the Settings → custom fields list, with reorder/edit/delete controls.
function renderFieldList() {
  const list = $('#fieldList');
  if (!customDefs.length) { list.innerHTML = '<p class="hint">No custom fields yet.</p>'; return; }
  const typeLabel = { text: 'Text', number: 'Number', select: 'Choice', boolean: 'Yes/No' };
  list.innerHTML = customDefs.map((d, i) => `
    <div class="field-row">
      <div class="field-row-main"><strong>${esc(d.label)}</strong>
        <span class="muted-sm">${typeLabel[d.type] || d.type}${d.type === 'select' ? ': ' + esc(d.options.join(', ')) : ''}</span>
      </div>
      <div class="field-row-actions">
        <button class="icon-btn" data-up="${d.id}" ${i === 0 ? 'disabled' : ''} title="Move up">↑</button>
        <button class="icon-btn" data-down="${d.id}" ${i === customDefs.length - 1 ? 'disabled' : ''} title="Move down">↓</button>
        <button class="icon-btn" data-edit-field="${d.id}" title="Edit field">✎</button>
        <button class="icon-btn" data-del-field="${d.id}" title="Delete field">✕</button>
      </div>
    </div>`).join('');
  list.querySelectorAll('[data-del-field]').forEach((b) => b.addEventListener('click', () => deleteField(Number(b.dataset.delField))));
  list.querySelectorAll('[data-edit-field]').forEach((b) => b.addEventListener('click', () => editField(Number(b.dataset.editField))));
  list.querySelectorAll('[data-up]').forEach((b) => b.addEventListener('click', () => reorderField(Number(b.dataset.up), -1)));
  list.querySelectorAll('[data-down]').forEach((b) => b.addEventListener('click', () => reorderField(Number(b.dataset.down), 1)));
}

// Deletes a custom field definition (after confirming) and strips its values
// out of every yoyo — the server does the same on its side.
async function deleteField(id) {
  const d = customDefs.find((x) => x.id === id);
  if (!await confirmDialog({ title: `Delete the “${d ? d.label : ''}” field?`, message: 'Its values will be removed from every yoyo.', confirmText: 'Delete', danger: true })) return;
  try {
    customDefs = await api('/api/fields/' + id, { method: 'DELETE' });
    rebuildRegistry(); pruneViewFields(); renderFieldList(); buildFieldsPanel();
    await loadAll();
  } catch (err) { toast(err.message, 'error'); }
}

// Swaps a custom field with its neighbor (up/down) and persists the new order.
async function reorderField(id, dir) {
  const idx = customDefs.findIndex((d) => d.id === id);
  const j = idx + dir;
  if (idx < 0 || j < 0 || j >= customDefs.length) return;
  const ids = customDefs.map((d) => d.id);
  [ids[idx], ids[j]] = [ids[j], ids[idx]];
  try {
    customDefs = await api('/api/fields/reorder', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids }),
    });
    rebuildRegistry(); renderFieldList(); buildFieldsPanel();
    await loadAll();
  } catch (err) { toast(err.message, 'error'); }
}

// Opens the add-field form pre-filled for editing an existing custom field
// (its type is locked — only text/select fields can add options after creation).
function editField(id) {
  const d = customDefs.find((x) => x.id === id);
  if (!d) return;
  editingFieldId = id;
  const f = $('#addFieldForm');
  f.classList.remove('hidden');
  $('#newFieldBtn').classList.add('hidden');
  f.label.value = d.label;
  f.type.value = d.type;
  f.type.disabled = true; // type can't change after creation
  $('#optionsWrap').hidden = d.type !== 'select';
  f.options.value = d.type === 'select' ? d.options.join(', ') : '';
  $('#fieldError').classList.add('hidden');
  $('#fieldSubmitBtn').textContent = 'Save changes';
  f.label.focus();
}

// Clears and hides the add/edit-field form, back to its "Add field" state.
function resetAddFieldForm() {
  const f = $('#addFieldForm');
  f.reset();
  f.classList.add('hidden');
  f.type.disabled = false;
  editingFieldId = null;
  $('#fieldSubmitBtn').textContent = 'Add field';
  $('#newFieldBtn').classList.remove('hidden');
  $('#optionsWrap').hidden = true;
  $('#fieldError').classList.add('hidden');
}
$('#newFieldBtn').addEventListener('click', () => {
  resetAddFieldForm();
  $('#addFieldForm').classList.remove('hidden');
  $('#newFieldBtn').classList.add('hidden');
  $('#addFieldForm').label.focus();
});
$('#cancelAddField').addEventListener('click', resetAddFieldForm);
$('#addFieldForm').type.addEventListener('change', (e) => {
  $('#optionsWrap').hidden = e.target.value !== 'select';
});
$('#addFieldForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = e.target;
  const editing = editingFieldId;
  const type = editing ? customDefs.find((d) => d.id === editing).type : f.type.value;
  const body = { label: f.label.value };
  if (!editing) body.type = type;
  if (type === 'select') body.options = f.options.value.split(',').map((s) => s.trim()).filter(Boolean);
  try {
    customDefs = await api(editing ? '/api/fields/' + editing : '/api/fields', {
      method: editing ? 'PUT' : 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    rebuildRegistry(); renderFieldList(); resetAddFieldForm(); buildFieldsPanel();
    await loadAll();
  } catch (err) {
    $('#fieldError').textContent = err.message;
    $('#fieldError').classList.remove('hidden');
  }
});

// ---- Iframe auto-resize: tell a parent page (e.g. WordPress) our height ----
// Tells an embedding parent page (e.g. WordPress via ?embed=1) our current
// content height, via postMessage, so the host iframe can resize to fit.
function postHeight() {
  try {
    if (window.parent !== window) {
      window.parent.postMessage({ type: 'yoyo-collection-height', height: document.documentElement.scrollHeight }, '*');
    }
  } catch { /* ignore */ }
}
if (window.ResizeObserver) new ResizeObserver(postHeight).observe(document.body);
window.addEventListener('load', postHeight);

// When embedded, the host page tells us which slice of the iframe is on screen,
// so modals/lightbox open where the user is looking (not at the iframe's top).
window.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'yoyo-host-viewport') return;
  if (typeof d.top === 'number') document.documentElement.style.setProperty('--host-top', Math.max(0, d.top) + 'px');
  if (typeof d.height === 'number') document.documentElement.style.setProperty('--host-height', d.height + 'px');
  document.body.classList.add('host-scroll');
});

// ---- Embed mode (?embed=1): hide the app's own title/login so it nests cleanly
//      as a section inside another page. Theme is set via ?theme= in the head. ----
if (new URLSearchParams(location.search).get('embed')) document.body.classList.add('embed');

// ---- Pinned headers: the view title sticks under the top bar, and the
//      Collection header under both. Those heights aren't constants — the top
//      bar wraps at narrower windows — so measure them into CSS variables for
//      the sticky offsets. ----
if ('ResizeObserver' in window) {
  for (const [prop, sel] of [['--topbar-h', '.topbar'], ['--toolbar-h', '.toolbar']]) {
    const el = document.querySelector(sel);
    if (!el) continue;
    new ResizeObserver(() => {
      document.documentElement.style.setProperty(prop, `${el.offsetHeight}px`);
    }).observe(el);
  }
}

// ---- Go ----
(async () => {
  await loadConfig();
  await Promise.all([loadFields(), loadSettings()]);
  buildFieldsPanel();
  // Deep link: /y/:id opens one yoyo as a focused, shareable read-only view.
  const shareId = Number((location.pathname.match(/^\/y\/(\d+)/) || [])[1]) || null;
  // Deep link: yoyo.example.com/#sale opens the For Sale page directly (shareable).
  const hash = (location.hash || '').replace('#', '').toLowerCase();
  if (shareId) {
    // Stay on the collection underneath; the share view opens once data loads.
  } else if (hash === 'sale' || hash === 'for-sale') {
    setView('sale');
  } else {
    try {
      const t = localStorage.getItem('yoyoTab');
      if (t && t !== 'collection') setView(t);
    } catch { /* ignore */ }
  }
  if (currentView === 'collection') renderSkeleton();
  loadAll()
    .then(() => { if (shareId) openShareView(shareId); })
    .catch((err) => toast('Failed to load: ' + err.message, 'error'));
})();
