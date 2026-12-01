// Yoyo Collection — Audit: a filtered Ledger of yoyos that are missing details.
// Loaded by index.html BEFORE app.js; everything here is a function or a piece
// of state that app.js calls into.
//
// It is reached from the Ledger's own "Views" menu, as built-in views listed
// above the owner's saved ones, and from a note on Insights. Unlike a saved
// view it doesn't overwrite the owner's columns or sort: it borrows the Ledger
// and "Done" hands it back.
//
// Owner-only. The point is the Insights page: its totals, averages and charts
// quietly skip any yoyo that has no price, weight or brand, so a collection
// with gaps reads as smaller, lighter or cheaper than it is. Audit lists the
// yoyos with gaps, shows which cells are empty, and lets them be filled in
// place with the Ledger's own cell editing.

// What counts as a "key detail", grouped the way the detail sheet groups them.
// `why` names what in the app goes without the value; it shows as a tooltip.
// `when` limits a field to the yoyos it applies to.
const AUDIT_GROUPS = [
  { key: 'overview', label: 'Overview', fields: [
    { key: 'brand', label: 'Brand', why: 'Top brands, Spend by brand, and the Shelf’s maker groups' },
    { key: 'model', label: 'Model', why: 'The yoyo’s name everywhere' },
    { key: 'color', why: 'Tells colorways of the same model apart' },
    { key: 'composition', why: 'The Composition chart' },
    { key: 'body_material', why: 'The Material filter' },
    { key: 'condition', why: 'The Condition filter and the For Sale listing', when: (y) => !!y.in_hand },
  ] },
  { key: 'specs', label: 'Specs', fields: [
    { key: 'weight_g', why: 'Heaviest, Lightest, Average weight, and the Weight filter' },
    { key: 'diameter_mm', why: 'Average diameter' },
    { key: 'width_mm', why: 'Average width' },
    { key: 'gap_mm', why: 'Average gap' },
    { key: 'bearing_size', why: 'Shown on the detail sheet and listings' },
    { key: 'response_type', why: 'Shown on the detail sheet and listings' },
  ] },
  { key: 'pricing', label: 'Pricing', fields: [
    { key: 'retail', why: 'Retail value, Most valuable, By price, and % off' },
    { key: 'paid', why: 'Total paid, Spend by brand, Saved vs retail, and % off' },
  ] },
  { key: 'acquisition', label: 'Acquisition', fields: [
    { key: 'purchase_date', why: 'When you got it — the purchase history' },
    { key: 'seller', why: 'Who you bought it from' },
    { key: 'release_date', why: 'Shown on the detail sheet' },
    { key: 'eta', why: 'The Arrivals calendar', when: (y) => !y.in_hand },
  ] },
  { key: 'photo', label: 'Photo', fields: [
    { key: 'photo', label: 'Photo', why: 'The Gallery, the Shelf, and Yoyo of the day', has: (y) => !!(y.photos && y.photos[0]) },
  ] },
];
const AUDIT_FIELD = Object.fromEntries(AUDIT_GROUPS.flatMap((g) => g.fields.map((f) => [f.key, f])));
const auditLabel = (key) => AUDIT_FIELD[key]?.label || FIELD_BY_KEY[key]?.label || key;
const auditScopeLabel = (scope) => (scope === 'any' ? 'All gaps' : AUDIT_GROUPS.find((g) => g.key === scope)?.label || scope);

// What the Ledger looked like before Audit took it over, to put back on exit.
let auditBefore = null;

// The audited fields in a scope: 'any', or one group's key.
function auditFields(scope) {
  return scope === 'any' || !scope ? AUDIT_GROUPS.flatMap((g) => g.fields)
    : (AUDIT_GROUPS.find((g) => g.key === scope)?.fields || []);
}
// 0 is a real value (a free yoyo was paid 0); only blank counts as missing.
function auditHas(y, f) {
  if (f.has) return f.has(y);
  const v = y[f.key];
  return !(v == null || String(v).trim() === '');
}
// Keys of the audited fields this yoyo is missing, within a scope.
function auditMissing(y, scope = 'any') {
  return auditFields(scope).filter((f) => (!f.when || f.when(y)) && !auditHas(y, f)).map((f) => f.key);
}
// The Ledger columns Audit shows for a scope. Brand and Model are always there
// as the identity columns, and a missing photo shows in the thumbnail.
function auditColumnKeys(scope) {
  return auditFields(scope).map((f) => f.key).filter((k) => !['brand', 'model', 'photo'].includes(k));
}
// Counts across the active collection: yoyos with a gap (overall and per
// group), and how complete the audited details are as a whole.
function auditSummary() {
  const owned = ownedYoyos();
  const out = { total: owned.length, any: 0, groups: {}, slots: 0, filled: 0 };
  for (const g of AUDIT_GROUPS) out.groups[g.key] = 0;
  for (const y of owned) {
    let gap = false;
    for (const g of AUDIT_GROUPS) {
      let groupGap = false;
      for (const f of g.fields) {
        if (f.when && !f.when(y)) continue;
        out.slots++;
        if (auditHas(y, f)) out.filled++; else groupGap = true;
      }
      if (groupGap) { out.groups[g.key]++; gap = true; }
    }
    if (gap) out.any++;
  }
  out.percent = out.slots ? Math.floor(out.filled / out.slots * 100) : 100;
  return out;
}

// ---- Entering and leaving ----
function enterAudit(scope = 'any') {
  if (!isOwnerState) return;
  if (!filters.audit) auditBefore = { mode: view.mode, sort: filters.sort, sortDir: filters.sortDir };
  filters.audit = scope;
  view.mode = 'row';               // Audit is a Ledger view
  filters.sort = 'audit_missing';  // most gaps first
  filters.sortDir = 'desc';
  view.page = 1;
  if (currentView !== 'collection') setView('collection'); else render();
}
// Puts the Ledger back as it was. `rerender` is false when the caller is about
// to render anyway (Clear all).
function leaveAudit(rerender = true) {
  if (!filters.audit) return;
  filters.audit = '';
  if (auditBefore) {
    view.mode = auditBefore.mode;
    if (filters.sort === 'audit_missing') { filters.sort = auditBefore.sort; filters.sortDir = auditBefore.sortDir; }
  }
  if (filters.sort === 'audit_missing') { filters.sort = 'brand'; filters.sortDir = 'asc'; }
  auditBefore = null;
  view.page = 1;
  if (rerender) render();
}

// ---- Rendering (called from app.js's render()) ----
// Keeps the Views menu's counts current and — while auditing — draws the bar
// of group chips above the table.
function renderAuditBar() {
  const bar = document.getElementById('auditBar');
  if (!bar) return;
  if (!isOwnerState) { bar.classList.add('hidden'); if (filters.audit) filters.audit = ''; return; }
  const s = auditSummary();
  // The menu is rebuilt on every render — open or closed — so its counts and
  // tick always match the table. (A chip in the bar can be clicked while the
  // menu is still open; skipping the rebuild then left the old tick showing.)
  buildViewsPanel('collection');

  bar.classList.toggle('hidden', !filters.audit);
  if (!filters.audit) return;
  const chip = (scope, label, n) =>
    `<button type="button" class="maker-chip ${filters.audit === scope ? 'active' : ''}" data-audit-scope="${scope}" ${n ? '' : 'disabled'}>${esc(label)} <span class="audit-n">${n}</span></button>`;
  bar.innerHTML =
    `<div class="audit-head">
       <div><strong>${s.any ? `${s.any} of ${s.total} yoyos are missing details` : 'Nothing missing — every yoyo has its key details'}</strong>
         <span class="audit-pct">${s.percent}% complete</span></div>
       <button type="button" class="btn btn-ghost btn-sm" data-audit-done>Done</button>
     </div>
     <div class="audit-chips">${chip('any', 'All gaps', s.any)}${AUDIT_GROUPS.map((g) => chip(g.key, g.label, s.groups[g.key])).join('')}</div>
     <p class="hint audit-hint">${canEditState
    ? 'Highlighted cells are empty. Double-click one to fill it in, or turn on “Edit cells”. A yoyo leaves the list once nothing is missing. Insights skips a yoyo wherever a value it needs is blank.'
    : 'Highlighted cells are empty. Editing is off (read-only mode).'}</p>`;
  bar.querySelectorAll('[data-audit-scope]').forEach((b) => b.addEventListener('click', () => {
    filters.audit = b.dataset.auditScope; view.page = 1; render();
  }));
  bar.querySelector('[data-audit-done]').addEventListener('click', () => leaveAudit());
}
// The built-in entries at the top of the Collection's Views menu: one per
// scope, each with how many yoyos it would list.
function auditViewsHTML() {
  if (!isOwnerState) return '';
  const s = auditSummary();
  const item = (scope, label, n) =>
    `<div class="view-item"><button type="button" class="pop-action view-apply audit-view ${filters.audit === scope ? 'active' : ''}" data-auditview="${scope}" ${n || filters.audit === scope ? '' : 'disabled'}>` +
    `<span>${filters.audit === scope ? '✓ ' : ''}${esc(label)}</span><span class="audit-n">${n}</span></button></div>`;
  return `<div class="popover-head">Audit · missing details</div>` +
    item('any', 'All gaps', s.any) + AUDIT_GROUPS.map((g) => item(g.key, g.label, s.groups[g.key])).join('') +
    `<div class="audit-views-sep"></div>`;
}

// The "Missing" cell for a Ledger row: one small tag per gap.
function auditTagsHTML(missing) {
  return missing.map((k) => `<span class="tag audit-tag" title="${esc(AUDIT_FIELD[k]?.why || '')}">${esc(auditLabel(k))}</span>`).join('');
}
// A note on Insights (owner only) while gaps are skewing its numbers: how many
// yoyos each Audit view would list, each one a button that opens that view.
function auditNoteHTML() {
  if (!isOwnerState) return '';
  const s = auditSummary();
  if (!s.any) return '';
  const chip = (scope, label, n) =>
    `<button type="button" class="maker-chip" data-audit-open="${scope}" title="Review in Audit">${esc(label)} <span class="audit-n">${n}</span></button>`;
  return `<div class="insight-note audit-note">
      <span>Some yoyos are missing details, and the figures below leave a yoyo out wherever a value it needs is blank. Review what’s missing in Audit:</span>
      <div class="audit-chips">${AUDIT_GROUPS.filter((g) => s.groups[g.key]).map((g) => chip(g.key, g.label, s.groups[g.key])).join('')}${chip('any', 'All gaps', s.any)}</div>
    </div>`;
}

// Any "review in Audit" control, wherever it is rendered, opens that view.
document.addEventListener('click', (e) => {
  const el = e.target.closest ? e.target.closest('[data-audit-open]') : null;
  if (el) enterAudit(el.dataset.auditOpen || 'any');
});
