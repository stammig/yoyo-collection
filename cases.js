// Display cases: named grids of slots, each holding at most one yoyo.
// Owner-only, like Arrivals: where things are kept is nobody else's business.
// Writes are covered by the write gate in server.js; the read checks isOwner
// itself, because GETs bypass that gate.

export const CASE_SIZES = [1, 2, 3, 6, 7, 9, 12, 24, 28, 40, 56]; // the page's are CASE_COLS in public/cases.js
const SIZE_ERROR = `A case has ${CASE_SIZES.slice(0, -1).join(', ')} or ${CASE_SIZES.at(-1)} slots.`;
const NAME_MAX = 80;
// A yoyo that can sit in a case: not deleted, not sold, and not just wished for.
const OWNED = "y.deleted_at IS NULL AND y.wishlist = 0 AND lower(trim(y.sale_status)) != 'sold'";

const cleanName = (v) => String(v ?? '').trim().slice(0, NAME_MAX);

function loadItems(db, caseId) {
  return db.prepare(`SELECT i.slot, y.id AS yoyo_id FROM case_items i
    JOIN yoyos y ON lower(y.uuid) = i.yoyo_uuid
    WHERE i.case_id = ? AND ${OWNED} ORDER BY i.slot`).all(caseId).map((r) => ({ ...r }));
}
const shape = (db, c) => ({ id: c.id, name: c.name, slots: c.slots, items: loadItems(db, c.id) });

export function mountCases(app, db, { isOwner }) {
  const getCase = (id) => db.prepare('SELECT * FROM cases WHERE id = ?').get(id);
  const put = (caseId, slot, uuid) =>
    db.prepare('INSERT INTO case_items (case_id, slot, yoyo_uuid) VALUES (?, ?, ?)').run(caseId, slot, uuid);

  // Finds the case and slot a request names, or answers it with the reason not.
  const target = (req, res) => {
    const c = getCase(req.params.id);
    if (!c) { res.status(404).json({ error: 'That case no longer exists.' }); return null; }
    const slot = /^\d+$/.test(req.params.slot) ? Number(req.params.slot) : -1;
    if (slot < 0 || slot >= c.slots) { res.status(400).json({ error: 'That case has no such slot.' }); return null; }
    return { c, slot };
  };

  app.get('/api/cases', (req, res) => {
    if (!isOwner(req)) return res.status(403).json({ error: 'Log in to see display cases.' });
    res.json(db.prepare('SELECT * FROM cases ORDER BY id').all().map((c) => shape(db, c)));
  });

  app.post('/api/cases', (req, res) => {
    const name = cleanName(req.body?.name);
    const slots = Number(req.body?.slots);
    if (!name) return res.status(400).json({ error: 'Give the case a name.' });
    if (!CASE_SIZES.includes(slots)) return res.status(400).json({ error: SIZE_ERROR });
    const { lastInsertRowid } = db.prepare('INSERT INTO cases (name, slots) VALUES (?, ?)').run(name, slots);
    res.status(201).json(shape(db, getCase(lastInsertRowid)));
  });

  // Changes only what it is sent.
  app.put('/api/cases/:id', (req, res) => {
    const c = getCase(req.params.id);
    if (!c) return res.status(404).json({ error: 'That case no longer exists.' });
    const name = req.body?.name === undefined ? c.name : cleanName(req.body.name);
    const slots = req.body?.slots === undefined ? c.slots : Number(req.body.slots);
    if (!name) return res.status(400).json({ error: 'Give the case a name.' });
    if (!CASE_SIZES.includes(slots)) return res.status(400).json({ error: SIZE_ERROR });
    if (loadItems(db, c.id).some((i) => i.slot >= slots)) {
      return res.status(409).json({ error: `Some yoyos are past slot ${slots}. Move them first.` });
    }
    db.transaction(() => {
      db.prepare('DELETE FROM case_items WHERE case_id = ? AND slot >= ?').run(c.id, slots);
      db.prepare('UPDATE cases SET name = ?, slots = ? WHERE id = ?').run(name, slots, c.id);
    })();
    res.json(shape(db, getCase(c.id)));
  });

  app.delete('/api/cases/:id', (req, res) => {
    const { changes } = db.prepare('DELETE FROM cases WHERE id = ?').run(req.params.id); // its slots cascade
    if (!changes) return res.status(404).json({ error: 'That case no longer exists.' });
    res.json({ ok: true });
  });

  // Puts a yoyo in a slot. If it came from another slot, whatever was here goes
  // there (a swap); if it came from outside, whatever was here comes out.
  app.put('/api/cases/:id/slots/:slot', (req, res) => {
    const t = target(req, res);
    if (!t) return;
    const yoyo = db.prepare(`SELECT lower(y.uuid) AS uuid FROM yoyos y WHERE y.id = ? AND ${OWNED}`).get(Number(req.body?.yoyo_id) || 0);
    if (!yoyo) return res.status(404).json({ error: 'That yoyo is no longer in the collection.' });
    db.transaction(() => {
      const from = db.prepare('SELECT case_id, slot FROM case_items WHERE yoyo_uuid = ?').get(yoyo.uuid);
      const there = db.prepare(`SELECT i.yoyo_uuid FROM case_items i JOIN yoyos y ON lower(y.uuid) = i.yoyo_uuid
        WHERE i.case_id = ? AND i.slot = ? AND ${OWNED}`).get(t.c.id, t.slot);
      db.prepare('DELETE FROM case_items WHERE yoyo_uuid = ? OR (case_id = ? AND slot = ?)').run(yoyo.uuid, t.c.id, t.slot);
      put(t.c.id, t.slot, yoyo.uuid);
      if (from && there && there.yoyo_uuid !== yoyo.uuid) put(from.case_id, from.slot, there.yoyo_uuid);
    })();
    res.json({ ok: true });
  });

  app.delete('/api/cases/:id/slots/:slot', (req, res) => {
    const t = target(req, res);
    if (!t) return;
    db.prepare('DELETE FROM case_items WHERE case_id = ? AND slot = ?').run(t.c.id, t.slot);
    res.json({ ok: true });
  });
}

// ---- Restore ----
// The cases in a backup, or null when it has none of the tables. A backup is
// untrusted, so anything the routes above would have refused is left out.
export function readCases(src, tables) {
  if (!tables.has('cases') || !tables.has('case_items')) return null;
  const cases = src.prepare('SELECT id, name, slots FROM cases ORDER BY id').all()
    .map((c) => ({ ...c, name: cleanName(c.name) }))
    .filter((c) => c.name && CASE_SIZES.includes(c.slots));
  const slotsOf = new Map(cases.map((c) => [c.id, c.slots]));
  const items = src.prepare('SELECT case_id, slot, yoyo_uuid FROM case_items').all()
    .filter((i) => Number.isInteger(i.slot) && i.slot >= 0 && i.slot < (slotsOf.get(i.case_id) ?? 0));
  return { cases, items };
}

// Call inside the restore's transaction.
export function replaceCases(db, { cases, items }) {
  db.prepare('DELETE FROM cases').run(); // cascades to case_items
  for (const c of cases) db.prepare('INSERT INTO cases (id, name, slots) VALUES (?, ?, ?)').run(c.id, c.name, c.slots);
  const put = db.prepare('INSERT OR IGNORE INTO case_items (case_id, slot, yoyo_uuid) VALUES (?, ?, ?)');
  for (const i of items) put.run(i.case_id, i.slot, String(i.yoyo_uuid).toLowerCase());
}
