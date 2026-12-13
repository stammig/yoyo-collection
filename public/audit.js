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
       ${canEditState ? '<button type="button" class="btn btn-sm" data-audit-fill title="Search maker shops, archives and stores for the missing details">Find missing details…</button>' : ''}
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
  bar.querySelector('[data-audit-fill]')?.addEventListener('click', () => openFillModal());
}

// ---- Find missing details ----
// A crawl of maker shops, two yo-yo archives, retailers, Amazon (for yoyos
// bought there) and the fandom wiki, run by the server from
// tools/fill-specs.mjs. Three steps in one modal: choose what to search, watch
// it run, then tick the values to store. Nothing is written until Apply, and
// then only the ticked values, through the same PUT the Ledger's cells use.
const FILL_KEYS = ['weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'bearing_size', 'response_type', 'retail', 'release_date', 'shape', 'finish'];
const FILL_NUMERIC = new Set(['weight_g', 'diameter_mm', 'width_mm', 'gap_mm', 'retail']);
let fillPoll = null;

async function openFillModal() {
  if (demoGuard()) return;
  const overlay = document.createElement('div');
  overlay.className = 'modal';
  overlay.innerHTML = `<div class="modal-backdrop"></div>
    <div class="modal-card fill-card" role="dialog" aria-modal="true" aria-labelledby="fillTitle">
      <div class="modal-head"><h2 id="fillTitle">Find missing details</h2><button type="button" class="btn btn-ghost btn-sm" data-act="close">Close</button></div>
      <div class="fill-body" id="fillBody"><p class="hint">Checking…</p></div>
      <div class="modal-foot" id="fillFoot"></div>
    </div>`;
  document.body.appendChild(overlay);
  const q = (sel) => overlay.querySelector(sel);
  const body = q('#fillBody');
  const foot = q('#fillFoot');
  const close = () => {
    if (fillPoll) { clearInterval(fillPoll); fillPoll = null; }
    document.removeEventListener('keydown', onKey, true);
    overlay.remove();
  };
  const onKey = (e) => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } };
  document.addEventListener('keydown', onKey, true);
  q('.modal-backdrop').addEventListener('click', close);
  q('[data-act="close"]').addEventListener('click', close);

  const yoyoOf = (id) => yoyos.find((y) => String(y.id) === String(id));
  const name = (y) => [y.brand, y.model, y.color ? `(${y.color})` : ''].filter(Boolean).join(' ');
  const host = (url) => { try { return new URL(url).host.replace(/^www\./, ''); } catch { return url; } };
  // Links in the results come from third-party pages; only render one as a link when it is a web address.
  const webUrl = (url) => (/^https?:\/\//i.test(String(url || '')) ? String(url) : '');
  const srcLink = (url, label, title) => (webUrl(url)
    ? `<a href="${esc(webUrl(url))}" target="_blank" rel="noopener noreferrer"${title ? ` title="${esc(title)}"` : ''}>${label}</a>`
    : `<span${title ? ` title="${esc(title)}"` : ''}>${label}</span>`);
  const blank = (v) => v == null || String(v).trim() === '';

  // ---- step 1: what to search ----
  async function showSetup(status) {
    body.classList.remove('fill-review');
    const inView = filteredYoyos().filter((y) => auditMissing(y, filters.audit || 'any').length);
    const withGaps = ownedYoyos().filter((y) => auditMissing(y, 'specs').length || auditMissing(y, 'pricing').length || blank(y.release_date));
    const amazonCount = ownedYoyos().filter((y) => /amazon/i.test(y.seller || '')).length;
    let sources = null;
    try { sources = await api('/api/audit/fill/sources'); } catch { /* the note below says so */ }
    const brands = new Set(ownedYoyos().map((y) => y.brand).filter(Boolean));
    const makers = (sources?.sources || []).filter((s) => s.role === 'maker' && s.brands.some((b) => brands.has(b)));
    const covered = new Set(makers.flatMap((s) => s.brands));
    const uncovered = [...brands].filter((b) => !covered.has(b)).sort();
    const list = (role) => (sources?.sources || []).filter((s) => s.role === role).map((s) => `<code>${esc(s.host)}</code>`).join(', ');
    body.innerHTML = `
      <div>
        <h3 class="fill-h">Which yoyos</h3>
        <div class="fill-scope">
          <label><input type="radio" name="fillScope" value="view" ${inView.length ? 'checked' : 'disabled'}> This Audit view <span class="audit-n">${inView.length}</span></label>
          <label><input type="radio" name="fillScope" value="all" ${inView.length ? '' : 'checked'}> Every yoyo missing a spec, price or release date <span class="audit-n">${withGaps.length}</span></label>
        </div>
        <p class="hint">Only empty cells are filled in. Brand, model and colour are never changed.</p>
      </div>
      <div>
        <h3 class="fill-h">Where to look</h3>
        <div class="fill-options">
          <label class="switch"><input type="checkbox" id="fillArchives" checked><span class="track"></span><span class="switch-label">Yo-yo archives<small>yoyoarchive.org and the Museum of Yo-Yo History: specs, release years, vintage models</small></span></label>
          <label class="switch"><input type="checkbox" id="fillRetail" checked><span class="track"></span><span class="switch-label">Retail stores<small>YoYoExpert, YoYoSam, YoYoLoco, Rewind and others</small></span></label>
          <label class="switch"><input type="checkbox" id="fillAmazon" checked><span class="track"></span><span class="switch-label">Search Amazon<small>Only for the ${amazonCount} yoyo${amazonCount === 1 ? '' : 's'} whose seller is amazon.com; slow, a few seconds each</small></span></label>
          <label class="switch"><input type="checkbox" id="fillWiki" checked><span class="track"></span><span class="switch-label">Yo-yo wiki<small>yoyo.fandom.com; a looser match, so its values are marked “check”</small></span></label>
        </div>
      </div>
      <div class="fill-extra">
        <h3 class="fill-h">Extra pages to search <span class="hint">(optional)</span></h3>
        <textarea id="fillExtra" placeholder="https://… one or more links, separated by commas"></textarea>
        <p class="hint">A shop’s home page is crawled whole (Shopify, Big Cartel, WooCommerce, Squarespace and Wix are recognised). A product page is matched to the yoyo it names. A link in a yoyo’s Seller field is always checked first.</p>
      </div>
      <details class="fill-sources">
        <summary>What is already searched for this collection</summary>
        ${sources ? `<dl>
          <dt>Maker shops</dt><dd>${makers.length ? makers.map((s) => `<code>${esc(s.host)}</code> <span class="hint">${esc(s.brands.filter((b) => brands.has(b)).join(', '))}</span>`).join('<br>') : 'none of your brands has a known shop'}</dd>
          <dt>No maker shop</dt><dd>${uncovered.length ? esc(uncovered.join(', ')) + ' <span class="hint">(archives, stores and the wiki still apply)</span>' : '—'}</dd>
          <dt>Archives</dt><dd>${list('archive')}</dd>
          <dt>Retail stores</dt><dd>${list('retailer')}</dd>
          <dt>Amazon</dt><dd>${amazonCount} yoyo${amazonCount === 1 ? '' : 's'} with amazon.com as the seller, searched by the listing title in Description</dd>
          <dt>Wiki</dt><dd>${list('wiki')}</dd>
          <dt>Cached pages</dt><dd id="fillCache">${cacheLine(sources.cache)}</dd>
          <dt>Order</dt><dd>Seller link → maker shop → extra pages → the store it was bought from → archives → other stores → wiki. The first source with a value wins; the rest are noted as alternatives.</dd>
        </dl>` : '<p class="hint">The crawler is not installed on this server, so nothing can be searched.</p>'}
      </details>
      <p class="login-error hidden" id="fillError"></p>`;
    foot.innerHTML = `${status?.results ? `<button type="button" class="btn btn-ghost" data-act="last">Last results${foundWhen(status) ? ` <small class="hint">${esc(foundWhen(status))}</small>` : ''}</button>` : ''}<span class="spacer"></span>
      <button type="button" class="btn btn-primary" data-act="run" ${sources ? '' : 'disabled'}>Search</button>`;
    foot.querySelector('[data-act="last"]')?.addEventListener('click', () => showReview(status));
    body.querySelector('[data-act="clearcache"]')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget; btn.disabled = true;
      try {
        const r = await api('/api/audit/fill/cache', { method: 'DELETE' });
        q('#fillCache').innerHTML = cacheLine(r.cache);
        toast('Cached pages cleared. The next search fetches everything fresh.');
      } catch (err) {
        btn.disabled = false;
        const el = q('#fillError'); el.textContent = err.message; el.classList.remove('hidden');
      }
    });
    foot.querySelector('[data-act="run"]').addEventListener('click', async () => {
      const scope = q('input[name="fillScope"]:checked')?.value || 'all';
      const ids = (scope === 'view' ? inView : withGaps).map((y) => y.id);
      const opts = { ids, archives: q('#fillArchives').checked, retail: q('#fillRetail').checked, amazon: q('#fillAmazon').checked, wiki: q('#fillWiki').checked, extra: q('#fillExtra').value };
      const err = q('#fillError');
      try {
        const st = await api('/api/audit/fill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(opts) });
        showRunning(st);
      } catch (e) {
        err.textContent = e.message; err.classList.remove('hidden');
      }
    });
  }

  // Every page the crawler fetched is kept on disk so a rerun is quick and the
  // shops aren't hit twice; Amazon pages are big, so the owner can clear it.
  function cacheLine(c) {
    if (!c || !c.files) return 'none yet';
    return `${esc(fmtBytes(c.bytes))} across ${c.files} page${c.files === 1 ? '' : 's'}, kept so reruns are quick ` +
      `<button type="button" class="btn btn-ghost btn-sm" data-act="clearcache">Clear</button>`;
  }
  function fmtBytes(n) {
    if (n >= 1 << 30) return `${(n / (1 << 30)).toFixed(1)} GB`;
    if (n >= 1 << 20) return `${Math.round(n / (1 << 20))} MB`;
    return `${Math.max(1, Math.round(n / 1024))} KB`;
  }

  // When the results were produced (the script stamps review.json in ISO time).
  function foundWhen(st) {
    const d = st?.results?.generated ? new Date(st.results.generated) : null;
    return d && !Number.isNaN(d.getTime()) ? d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '';
  }

  // ---- step 2: running ----
  function showRunning(status) {
    body.classList.remove('fill-review');
    body.innerHTML = `<div class="fill-run">
        <div class="fill-run-head"><span class="fill-spinner" aria-hidden="true"></span><h3 class="fill-h" id="fillRunHead">Searching…</h3><span class="fill-elapsed" id="fillElapsed">0:00</span></div>
        <div class="fill-progress indeterminate"><div id="fillBar" style="width:0%"></div></div>
        <p class="hint" id="fillCurrent"></p>
      </div>
      <pre class="fill-log" id="fillLog"></pre>`;
    foot.innerHTML = `<span class="hint">You can close this and come back; the search keeps going.</span><span class="spacer"></span>
      <button type="button" class="btn btn-ghost" data-act="stop">Stop</button>`;
    foot.querySelector('[data-act="stop"]').addEventListener('click', async () => {
      try { await api('/api/audit/fill', { method: 'DELETE' }); } catch (e) { toast(e.message, 'error'); }
    });
    // The server stamps the start in UTC ("YYYY-MM-DD HH:MM:SS"), so the clock
    // is right even when the modal is reopened mid-search.
    const startedAt = status.started ? Date.parse(status.started.replace(' ', 'T') + 'Z') : Date.now();
    const tick = () => {
      const el = q('#fillElapsed');
      if (!el) return;
      const s = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
      el.textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
    };
    const paint = (st) => {
      const pct = st.total ? Math.round((st.done / st.total) * 100) : 0;
      q('#fillBar').style.width = `${pct}%`;
      q('.fill-progress').classList.toggle('indeterminate', !st.done);
      const left = st.done && st.total > st.done ? ` · about ${Math.max(1, Math.round(((Date.now() - startedAt) / st.done) * (st.total - st.done) / 1000))} s left` : '';
      q('#fillRunHead').textContent = st.done ? `Searching… ${st.done} of ${st.total}${left}` : `Loading catalogs… (${st.total} yoyo${st.total === 1 ? '' : 's'} to search)`;
      q('#fillCurrent').textContent = st.current ? `Now: ${st.current}` : 'Fetching product lists from each shop and archive; this takes a minute the first time.';
      const log = q('#fillLog');
      log.textContent = (st.log || []).slice(-12).join('\n');
      log.scrollTop = log.scrollHeight;
      tick();
    };
    paint(status);
    if (fillPoll) clearInterval(fillPoll);
    let n = 0;
    fillPoll = setInterval(async () => {
      tick();
      if (++n % 3) return; // the clock every second, the server every three
      let st;
      try { st = await api('/api/audit/fill'); } catch { return; }
      if (st.running) { paint(st); return; }
      clearInterval(fillPoll); fillPoll = null;
      if (st.error && !st.results) showError(st);
      else showReview(st);
    }, 1000);
  }

  function showError(st) {
    body.classList.remove('fill-review');
    body.innerHTML = `<p class="login-error">${esc(st.error || 'The search failed.')}</p><pre class="fill-log">${esc((st.log || []).slice(-15).join('\n'))}</pre>`;
    foot.innerHTML = `<span class="spacer"></span><button type="button" class="btn btn-primary" data-act="again">Back</button>`;
    foot.querySelector('[data-act="again"]').addEventListener('click', () => showSetup(st));
  }

  // ---- step 3: review and store ----
  function showReview(st) {
    body.classList.add('fill-review'); // flush top so the sticky header row has no gap above it
    const results = st.results?.results || [];
    const rows = [];
    for (const r of results) {
      const y = yoyoOf(r.id);
      for (const f of r.fields) {
        if (!FILL_KEYS.includes(f.key)) continue;
        const already = y && !blank(y[f.key]); // filled by hand since the search
        rows.push({ r, f, y, already, on: !already && f.confidence === 'sure' && !f.review_only });
      }
    }
    const unmatched = results.filter((r) => r.status === 'none');
    const nothingNew = results.filter((r) => r.status !== 'none' && !r.fields.length);
    if (!rows.length) {
      body.innerHTML = `<p>Nothing new was found${results.length ? ` for the ${results.length} yoyo${results.length === 1 ? '' : 's'} searched` : ''}.</p>
        ${unmatched.length ? `<p class="hint">Not found anywhere: ${esc(unmatched.map((r) => `${r.brand} ${r.model}`).join(', '))}.</p>` : ''}`;
      foot.innerHTML = `<span class="spacer"></span><button type="button" class="btn btn-primary" data-act="again">Search again</button>`;
      foot.querySelector('[data-act="again"]').addEventListener('click', () => showSetup(st));
      return;
    }
    let lastId = null;
    const tr = (row, i) => {
      const { r, f, already } = row;
      const head = r.id !== lastId ? `<tr class="fill-yoyo"><td colspan="5">${esc([r.brand, r.model].join(' '))}<small>${esc(r.color || '')}</small>
          ${r.match_url ? `<small>${srcLink(r.match_url, `${esc(r.match_title || host(r.match_url))} · ${esc(host(r.match_url))}`)}</small>` : ''}</td></tr>` : '';
      lastId = r.id;
      const unit = f.key === 'weight_g' ? 'g' : f.key.endsWith('_mm') ? 'mm' : f.key === 'retail' ? '$' : '';
      return head + `<tr class="${already ? 'skip' : ''}">
        <td><input type="checkbox" data-row="${i}" ${row.on ? 'checked' : ''} ${already ? 'disabled' : ''}></td>
        <td>${esc(f.label)}</td>
        <td class="fill-found">${esc(f.display)}${already ? ` <span class="hint">already ${esc(String(row.y?.[f.key] ?? ''))}</span>` : ''}</td>
        <td><input type="text" class="fill-override" data-over="${i}" placeholder="${unit ? `or type a value (${unit})` : 'or type a value'}" aria-label="Value to store instead of ${esc(f.display)}"></td>
        <td class="fill-src">${srcLink(f.source, esc(host(f.source)), f.snippet || '')}</td>
        <td><span class="tag ${f.confidence === 'sure' ? 'fill-sure' : 'fill-check'}" title="${f.confidence === 'sure' ? 'An exact match with no disagreeing source' : 'A looser match, or sources disagree: check the link first'}">${f.confidence}</span></td>
      </tr>`;
    };
    body.innerHTML = `
      <div class="fill-select">
        <span><strong>${rows.length}</strong> value${rows.length === 1 ? '' : 's'} found for <strong>${new Set(rows.map((x) => x.r.id)).size}</strong> yoyos${foundWhen(st) ? ` on ${esc(foundWhen(st))}` : ''}. Tick what to store, or type your own value after checking the link.</span>
        <span class="fill-select-btns"><span class="hint">Select:</span>
          <button type="button" class="btn btn-ghost btn-sm" data-sel="sure">Sure only</button>
          <button type="button" class="btn btn-ghost btn-sm" data-sel="all">All</button>
          <button type="button" class="btn btn-ghost btn-sm" data-sel="none">None</button></span>
      </div>
      <table class="fill-table"><thead><tr><th></th><th>Detail</th><th>Found</th><th class="fill-th-over">Use instead</th><th>Source</th><th></th></tr></thead>
        <tbody>${rows.map(tr).join('')}</tbody></table>
      ${unmatched.length || nothingNew.length ? `<details class="fill-sources"><summary>Not found: ${unmatched.length + nothingNew.length} yoyo${unmatched.length + nothingNew.length === 1 ? '' : 's'}</summary>
        ${unmatched.length ? `<p class="hint">No listing matched: ${esc(unmatched.map((r) => `${r.brand} ${r.model}`).join(', '))}. A product link in the Seller field, or in “Extra pages”, lets the next search read it directly.</p>` : ''}
        ${nothingNew.length ? `<p class="hint">Matched, but the page had nothing the yoyo was missing: ${esc(nothingNew.map((r) => `${r.brand} ${r.model}`).join(', '))}.</p>` : ''}</details>` : ''}
      <p class="login-error hidden" id="fillError"></p>`;
    foot.innerHTML = `<button type="button" class="btn btn-ghost" data-act="again">Search again</button>
      ${typeof EVENT_TYPES !== 'undefined' ? '<label class="switch fill-foot-opts" title="Adds a “Details found online” entry with the link to each yoyo’s timeline"><input type="checkbox" id="fillLogSources" checked><span class="track"></span><span class="switch-label">Log the sources in each yoyo’s timeline</span></label>' : ''}
      <span class="spacer"></span>
      <button type="button" class="btn btn-primary" data-act="apply">Store selected</button>`;
    const boxes = () => [...body.querySelectorAll('input[data-row]')];
    const overrideOf = (i) => (body.querySelector(`input[data-over="${i}"]`)?.value || '').trim();
    // Typing a value of your own ticks the row (and re-enables one that was already filled in).
    body.addEventListener('input', (e) => {
      if (!e.target.matches('input[data-over]')) return;
      const box = body.querySelector(`input[data-row="${e.target.dataset.over}"]`);
      const v = e.target.value.trim();
      if (v) { box.disabled = false; box.checked = true; } else if (rows[box.dataset.row].already) { box.checked = false; box.disabled = true; }
      count();
    });
    const count = () => { const n = boxes().filter((b) => b.checked).length; foot.querySelector('[data-act="apply"]').textContent = n ? `Store ${n} value${n === 1 ? '' : 's'}` : 'Store selected'; foot.querySelector('[data-act="apply"]').disabled = !n; };
    body.querySelectorAll('[data-sel]').forEach((b) => b.addEventListener('click', () => {
      for (const box of boxes()) if (!box.disabled) box.checked = b.dataset.sel === 'all' || (b.dataset.sel === 'sure' && rows[box.dataset.row].f.confidence === 'sure');
      count();
    }));
    body.addEventListener('change', (e) => { if (e.target.matches('input[data-row]')) count(); });
    count();
    foot.querySelector('[data-act="again"]').addEventListener('click', () => showSetup(st));
    foot.querySelector('[data-act="apply"]').addEventListener('click', async () => {
      const picked = boxes().filter((b) => b.checked).map((b) => ({ ...rows[b.dataset.row], over: overrideOf(b.dataset.row) }));
      const err = q('#fillError');
      err.classList.add('hidden');
      const byId = new Map();   // id -> field patch
      const bySrc = new Map();  // id -> url -> [{label, value, over}] for the timeline entries
      for (const { r, f, over } of picked) {
        let value;
        if (over) {
          value = FILL_NUMERIC.has(f.key) ? Number(over.replace(/[^0-9.-]/g, '')) : over;
          if (FILL_NUMERIC.has(f.key) && !Number.isFinite(value)) { err.textContent = `“${over}” is not a number (${f.label}).`; err.classList.remove('hidden'); return; }
        } else value = FILL_NUMERIC.has(f.key) ? Number(f.value) : String(f.value);
        const patch = byId.get(r.id) || {};
        patch[f.key] = value;
        byId.set(r.id, patch);
        const srcs = bySrc.get(r.id) || new Map();
        (srcs.get(f.source) || srcs.set(f.source, []).get(f.source)).push({ label: f.label, display: f.display, over });
        bySrc.set(r.id, srcs);
      }
      const btn = foot.querySelector('[data-act="apply"]');
      btn.disabled = true;
      const logSources = q('#fillLogSources')?.checked;
      let stored = 0, failed = 0;
      for (const [id, patch] of byId) {
        try {
          await api(`/api/yoyos/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
          stored += Object.keys(patch).length;
        } catch (e) { failed++; err.textContent = e.message; err.classList.remove('hidden'); continue; }
        if (!logSources) continue;
        // One timeline entry per source page: what it gave, with the link, dated today
        // (a "source" event; the event log feature renders it with a clickable link).
        for (const [url, items] of bySrc.get(id)) {
          const found = items.map((it) => `${it.label} ${it.over ? `${it.over} (page said ${it.display})` : it.display}`).join(' · ');
          const data = { url, found: found.slice(0, 200) };
          const note = found.length > 200 ? found.slice(0, 1000) : '';
          try {
            await api(`/api/yoyos/${id}/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'source', occurred_on: localDay(), data, note }) });
          } catch (e) { err.textContent = `Stored, but could not log the source: ${e.message}`; err.classList.remove('hidden'); }
        }
      }
      await loadAll();
      toast(`Stored ${stored} value${stored === 1 ? '' : 's'} on ${byId.size - failed} yoyo${byId.size - failed === 1 ? '' : 's'}${failed ? `; ${failed} failed` : ''}.`, failed ? 'error' : 'ok');
      if (!failed) close(); else btn.disabled = false;
    });
  }

  let status = null;
  try { status = await api('/api/audit/fill'); } catch (e) { body.innerHTML = `<p class="login-error">${esc(e.message)}</p>`; return; }
  if (status.running) showRunning(status);
  else showSetup(status);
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
