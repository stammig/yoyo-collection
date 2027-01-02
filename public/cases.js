// Display cases: a picture of each real case or shelf, showing which yoyo sits
// in which slot. Owner-only. Loaded before app.js, whose helpers ($, esc, api,
// openDetail…) it uses once the page is running.
//
// Everything can be done two ways. Drag a yoyo to a slot, or pick one thing and
// then the other: a yoyo and a slot, in either order. The second is what works
// with a keyboard and on a touch screen, where dragging isn't available.

let displayCases = [];     // [{ id, name, slots, items: [{ slot, yoyo_id }] }]
let casesError = '';
let casePick = null;       // { yoyo: id } or { caseId, slot } for an empty slot
let caseTraySearch = '';
let newCaseSlots = 12;     // the size picked for the next new case

// Each size a case can have (the server's are CASE_SIZES in cases.js), and how
// many slots it shows side by side.
const CASE_COLS = { 1: 1, 2: 2, 3: 3, 6: 3, 7: 7, 9: 3, 12: 4, 24: 6, 28: 7, 40: 8, 56: 8 };
const caseSizeOptions = (current) => Object.keys(CASE_COLS).map((n) =>
  `<option value="${n}"${Number(n) === current ? ' selected' : ''}>${n} ${n === '1' ? 'slot' : 'slots'}</option>`).join('');

async function loadCases() {
  if (!isOwnerState) { displayCases = []; return; }
  try { displayCases = await api('/api/cases'); casesError = ''; }
  catch (err) { displayCases = []; casesError = err.message; }
}

// Where a yoyo is kept: { c, slot }, or null when it isn't in a case.
function caseSpot(yoyoId, cases = displayCases) {
  for (const c of cases) {
    const item = c.items.find((i) => i.yoyo_id === yoyoId);
    if (item) return { c, slot: item.slot };
  }
  return null;
}
// What can still be put in a case: in hand, unsold, and not in one already.
function uncasedYoyos(owned, cases = displayCases) {
  const placed = new Set(cases.flatMap((c) => c.items.map((i) => i.yoyo_id)));
  return owned.filter((y) => y.in_hand && !placed.has(y.id));
}
// What a click on `hit` means while `pick` is picked. `hit` is { yoyo } for one
// in the tray, { caseId, slot } for an empty slot, or both for a filled slot.
// Returns { place: { yoyo, caseId, slot } } or { pick }.
function caseClick(pick, hit) {
  const hitSlot = hit.caseId != null;
  if (pick?.yoyo && hitSlot && pick.yoyo !== hit.yoyo) return { place: { yoyo: pick.yoyo, caseId: hit.caseId, slot: hit.slot } };
  if (pick?.caseId != null && hit.yoyo) return { place: { yoyo: hit.yoyo, caseId: pick.caseId, slot: pick.slot } };
  const same = pick && (hit.yoyo ? pick.yoyo === hit.yoyo : pick.caseId === hit.caseId && pick.slot === hit.slot);
  if (same) return { pick: null };
  return { pick: hit.yoyo ? { yoyo: hit.yoyo } : { caseId: hit.caseId, slot: hit.slot } };
}

const caseYoyoName = (y) => `${y.brand} ${y.model}`.trim() || 'Unnamed yoyo';

function caseSlotHTML(c, slot, y) {
  const picked = y ? casePick?.yoyo === y.id : casePick?.caseId === c.id && casePick?.slot === slot;
  const label = `Slot ${slot + 1}: ${y ? caseYoyoName(y) + (y.color ? `, ${y.color}` : '') : 'empty'}`;
  const live = y || canEditState; // an empty slot does nothing in a read-only view
  return `<div class="case-slot${y ? ' filled' : ''}${picked ? ' picked' : ''}" data-case="${c.id}" data-slot="${slot}"${y ? ` data-yoyo="${y.id}"` : ''}
      ${live ? 'role="button" tabindex="0"' : 'role="img"'} aria-label="${esc(label)}"${canEditState ? ` aria-pressed="${picked}"` : ''}${y && canEditState ? ' draggable="true"' : ''}>
      ${y ? `${thumbHTML(y, 'case-thumb')}<span class="case-cap">${esc(y.model || y.brand)}</span>` : `<span class="case-num" aria-hidden="true">${slot + 1}</span>`}
    </div>`;
}

function caseHTML(c) {
  const bySlot = new Map(c.items.map((i) => [i.slot, yoyos.find((y) => y.id === i.yoyo_id)]));
  const slots = Array.from({ length: c.slots }, (_, n) => caseSlotHTML(c, n, bySlot.get(n))).join('');
  const tools = canEditState ? `<div class="case-tools">
      <button type="button" class="btn btn-ghost btn-sm" data-case-act="rename" data-id="${c.id}">Rename</button>
      <select class="select select-sm" data-case-size="${c.id}" aria-label="Size of ${esc(c.name)}">${caseSizeOptions(c.slots)}</select>
      <button type="button" class="btn btn-danger btn-sm" data-case-act="delete" data-id="${c.id}">Delete</button>
    </div>` : '';
  return `<section class="case" aria-label="${esc(c.name)}">
      <header class="case-head"><h2>${esc(c.name)}</h2><span class="case-count">${c.items.length} of ${c.slots} filled</span>${tools}</header>
      <div class="case-grid${CASE_COLS[c.slots] > 4 ? ' small-slots' : ''}" style="--cols: ${CASE_COLS[c.slots]}">${slots}</div>
    </section>`;
}

function caseTrayListHTML() {
  const q = caseTraySearch.trim().toLowerCase();
  const all = uncasedYoyos(ownedYoyos());
  const list = all.filter((y) => !q || `${y.brand} ${y.model} ${y.color}`.toLowerCase().includes(q));
  if (!list.length) return `<p class="hint">${all.length ? 'No match.' : 'Everything in hand is in a case.'}</p>`;
  return list.map((y) => `<div class="tray-item${casePick?.yoyo === y.id ? ' picked' : ''}" data-yoyo="${y.id}" role="button" tabindex="0"
      aria-pressed="${casePick?.yoyo === y.id}" draggable="true">${thumbHTML(y, 'case-thumb')}
      <span class="tray-name"><strong>${esc(y.model || 'Unnamed')}</strong><small>${esc([y.brand, y.color].filter(Boolean).join(' · '))}</small></span></div>`).join('');
}

function caseStatusHTML() {
  if (casePick?.yoyo) {
    const y = yoyos.find((x) => x.id === casePick.yoyo);
    return `<span><strong>${esc(y ? caseYoyoName(y) : '')}</strong> picked. Choose a slot.</span>
      <span class="tray-acts"><button type="button" class="btn btn-ghost btn-sm" data-case-act="open">Open</button>
      ${caseSpot(casePick.yoyo) ? '<button type="button" class="btn btn-ghost btn-sm" data-case-act="out">Take out</button>' : ''}
      <button type="button" class="btn btn-ghost btn-sm" data-case-act="cancel">Cancel</button></span>`;
  }
  if (casePick) {
    return `<span>Slot ${casePick.slot + 1} picked. Choose a yoyo.</span>
      <span class="tray-acts"><button type="button" class="btn btn-ghost btn-sm" data-case-act="cancel">Cancel</button></span>`;
  }
  return '<span>Pick a yoyo and a slot, in either order. Dragging works too.</span>';
}

function renderCases() {
  const wrap = $('#viewCases');
  if (casePick?.yoyo && !yoyos.some((y) => y.id === casePick.yoyo)) casePick = null;
  if (casePick?.caseId != null && !displayCases.some((c) => c.id === casePick.caseId && casePick.slot < c.slots)) casePick = null;
  const bar = canEditState ? `<div class="case-bar">
      <select class="select" id="newCaseSlots" aria-label="Size of the new case">${caseSizeOptions(newCaseSlots)}</select>
      <button type="button" class="btn" data-case-act="new">New case</button>
    </div>` : '';
  if (casesError || !displayCases.length) {
    wrap.innerHTML = bar + `<div class="empty"><strong>${casesError ? 'Could not load your cases' : 'No display cases yet'}</strong>
      <span>${casesError ? esc(casesError) : 'Make one for each case or shelf you keep yoyos in, then put them in their slots.'}</span></div>`;
    return;
  }
  const scroll = wrap.querySelector('.tray-list');
  const at = scroll ? [scroll.scrollTop, scroll.scrollLeft] : null;
  const tray = canEditState ? `<aside class="case-tray" aria-label="Not in a case">
      <div class="tray-status" aria-live="polite">${caseStatusHTML()}</div>
      <div class="tray-head"><h3>Not in a case</h3>
        <input type="search" id="caseTraySearch" aria-label="Search yoyos not in a case" placeholder="Search…" value="${esc(caseTraySearch)}" /></div>
      <div class="tray-list">${caseTrayListHTML()}</div>
    </aside>` : '';
  wrap.innerHTML = `${bar}<div class="case-layout${tray ? '' : ' no-tray'}"><div class="case-list">${displayCases.map(caseHTML).join('')}</div>${tray}</div>`;
  if (at) { const l = wrap.querySelector('.tray-list'); if (l) [l.scrollTop, l.scrollLeft] = at; }
}

// Re-render after a pick or a move without losing the keyboard's place.
function rerenderCases(focusSel) {
  renderCases();
  if (focusSel) $('#viewCases').querySelector(focusSel)?.focus({ preventScroll: true });
}

async function changeCases(url, method, body, focusSel) {
  if (demoGuard()) return;
  try {
    await api(url, { method, headers: { 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) });
  } catch (err) { toast(err.message, 'error'); }
  await loadCases();
  if (currentView === 'cases') rerenderCases(focusSel);
}
const slotSel = (caseId, slot) => `[data-case="${caseId}"][data-slot="${slot}"]`;
function placeInCase({ yoyo, caseId, slot }) {
  casePick = null;
  return changeCases(`/api/cases/${caseId}/slots/${slot}`, 'PUT', { yoyo_id: yoyo }, slotSel(caseId, slot));
}
function takeOutOfCase(yoyoId) {
  const spot = caseSpot(yoyoId);
  casePick = null;
  if (spot) return changeCases(`/api/cases/${spot.c.id}/slots/${spot.slot}`, 'DELETE', undefined, slotSel(spot.c.id, spot.slot));
}

// Reads what an element stands for, in the form caseClick() takes.
function caseHit(el) {
  const hit = {};
  if (el.dataset.yoyo) hit.yoyo = Number(el.dataset.yoyo);
  if (el.dataset.case) { hit.caseId = Number(el.dataset.case); hit.slot = Number(el.dataset.slot); }
  return hit;
}

async function caseAction(btn) {
  const c = displayCases.find((x) => x.id === Number(btn.dataset.id));
  const act = btn.dataset.caseAct;
  if (act === 'cancel') { casePick = null; rerenderCases(); }
  else if (act === 'open') openDetail(casePick.yoyo);
  else if (act === 'out') takeOutOfCase(casePick.yoyo);
  else if (act === 'new') {
    const name = await promptDialog({ title: 'Name this case', placeholder: 'e.g. Living room shelf', confirmText: 'Create' });
    if (name) changeCases('/api/cases', 'POST', { name, slots: newCaseSlots });
  } else if (act === 'rename') {
    const name = await promptDialog({ title: 'Rename this case', value: c.name });
    if (name) changeCases(`/api/cases/${c.id}`, 'PUT', { name });
  } else if (act === 'delete') {
    const ok = await confirmDialog({ title: `Delete “${c.name}”?`, message: 'The yoyos in it stay in your collection.', confirmText: 'Delete', danger: true });
    if (ok) changeCases(`/api/cases/${c.id}`, 'DELETE');
  }
}

// One set of listeners on the view itself, so re-rendering never rewires.
document.addEventListener('DOMContentLoaded', () => {
  const wrap = document.getElementById('viewCases');
  const thing = (e) => (e.target instanceof Element ? e.target.closest('.case-slot[role="button"], .tray-item') : null);
  const activate = (el) => {
    const hit = caseHit(el);
    if (!canEditState) {
      const c = displayCases.find((x) => x.id === hit.caseId);
      openDetail(hit.yoyo, c.items.map((i) => i.yoyo_id));
      return;
    }
    const next = caseClick(casePick, hit);
    if (next.place) { placeInCase(next.place); return; }
    casePick = next.pick;
    rerenderCases(hit.caseId != null ? slotSel(hit.caseId, hit.slot) : `.tray-item[data-yoyo="${hit.yoyo}"]`);
  };
  wrap.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-case-act]');
    if (btn) { caseAction(btn); return; }
    const el = thing(e);
    if (el) activate(el);
  });
  wrap.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && casePick) { casePick = null; rerenderCases(); return; }
    const el = thing(e);
    if (el && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); activate(el); }
  });
  wrap.addEventListener('change', (e) => {
    if (e.target.id === 'newCaseSlots') newCaseSlots = Number(e.target.value);
    const id = e.target.dataset.caseSize;
    if (!id) return;
    if (demoModeState) renderCases(); // changeCases() refuses; show the real size again
    changeCases(`/api/cases/${id}`, 'PUT', { slots: Number(e.target.value) }, `[data-case-size="${id}"]`);
  });
  wrap.addEventListener('input', (e) => {
    if (e.target.id !== 'caseTraySearch') return;
    caseTraySearch = e.target.value;
    wrap.querySelector('.tray-list').innerHTML = caseTrayListHTML();
  });

  // Dragging. `dragging` rather than dataTransfer: dragover can't read the data.
  let dragging = null;
  const dropTarget = (e) => (dragging && e.target instanceof Element ? e.target.closest('.case-slot, .case-tray') : null);
  const unmark = () => wrap.querySelectorAll('.drop').forEach((el) => el.classList.remove('drop'));
  wrap.addEventListener('dragstart', (e) => {
    const el = thing(e);
    if (!el?.dataset.yoyo || !canEditState) return;
    dragging = Number(el.dataset.yoyo);
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', el.textContent.trim());
  });
  wrap.addEventListener('dragend', () => { dragging = null; unmark(); });
  wrap.addEventListener('dragover', (e) => {
    const el = dropTarget(e);
    unmark();
    if (!el) return;
    e.preventDefault();
    el.classList.add('drop');
  });
  wrap.addEventListener('drop', (e) => {
    const el = dropTarget(e);
    if (!el) return;
    e.preventDefault();
    const yoyo = dragging;
    dragging = null;
    unmark();
    if (el.classList.contains('case-tray')) takeOutOfCase(yoyo);
    else if (Number(el.dataset.yoyo) !== yoyo) placeInCase({ yoyo, caseId: Number(el.dataset.case), slot: Number(el.dataset.slot) });
  });
});

// The line in a yoyo's detail sheet that says where it is kept.
function caseDetailHTML(y) {
  const spot = isOwnerState && caseSpot(y.id);
  return spot ? `<section class="detail-group"><h3>Kept in</h3><dl><div class="dl-row"><dt>${esc(spot.c.name)}</dt><dd>Slot ${spot.slot + 1}</dd></div></dl></section>` : '';
}
