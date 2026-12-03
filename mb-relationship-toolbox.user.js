// ==UserScript==
// @name         MusicBrainz: Relationship Toolbox
// @namespace    mb-relationship-toolbox
// @version      0.3.0
// @license      MIT
// @description  Copy and bulk-edit relationships of recordings/works in the release relationship editor
// @match        *://musicbrainz.org/release/*/edit-relationships*
// @match        *://*.musicbrainz.org/release/*/edit-relationships*
// @homepageURL  https://github.com/spoonkuh/musicbrainz-relationship-toolbox
// @supportURL   https://github.com/spoonkuh/musicbrainz-relationship-toolbox/issues
// @downloadURL  https://raw.githubusercontent.com/spoonkuh/musicbrainz-relationship-toolbox/master/mb-relationship-toolbox.user.js
// @updateURL    https://raw.githubusercontent.com/spoonkuh/musicbrainz-relationship-toolbox/master/mb-relationship-toolbox.user.js
// @grant        none
// @run-at       document-end
// ==/UserScript==

(function () {
  'use strict';

  const REL_STATUS_ADD = 1;
  const REL_STATUS_REMOVE = 3;

  // MB.tree is exposed by the relationship editor bundle.
  const tree = () => globalThis.MB.tree;
  const items = (t) => (t ? [...tree().iterate(t)] : []);

  const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
  const other = ({rel, backward}) => (backward ? rel.entity0 : rel.entity1);
  const entityOf = (s) => s.recording ?? s.work;
  const dateSig = (d) => (d ? [d.year, d.month, d.day].join('-') : '');
  const attrSig = (rel) => items(rel.attributes)
    .map((a) => [a.typeID, a.credited_as ?? '', a.text_value ?? ''].join(':'))
    .join(',');

  // Two rows with the same signature are the same relationship from the
  // point of view of one source entity.
  const sig = (row) => {
    const {rel, backward} = row;
    const o = other(row);
    return [
      rel.linkTypeID, backward, o.entityType, o.id, attrSig(rel),
      dateSig(rel.begin_date), dateSig(rel.end_date), rel.ended,
      rel.entity0_credit, rel.entity1_credit,
    ].join('|');
  };

  // Flattens a targetTypeGroups tree into rows, pending removals included.
  function allRows(groups) {
    const out = [];
    for (const [, linkTypeGroups] of items(groups)) {
      for (const g of items(linkTypeGroups)) {
        for (const pg of items(g.phraseGroups)) {
          for (const rel of items(pg.relationships)) {
            out.push({rel, backward: g.backward, phrase: pg.textPhrase});
          }
        }
      }
    }
    return out;
  }

  const isRemoved = (row) => row.rel._status === REL_STATUS_REMOVE;
  const rows = (groups) => allRows(groups).filter((r) => !isRemoved(r));

  // Maps entity id -> the editor's state for every recording/work on the page.
  function indexState(st) {
    const recording = new Map();
    const work = new Map();
    for (const [, recordingStates] of items(st.mediums)) {
      for (const rs of items(recordingStates)) {
        recording.set(rs.recording.id, rs);
        for (const ws of items(rs.relatedWorks)) work.set(ws.work.id, ws);
      }
    }
    return {recording, work};
  }

  // Rows of the source that can be copied. A work's own group also contains
  // the recordings linked to it; copying those would relink the recordings.
  const copyable = (type) => (r) =>
    !(type === 'work' && other(r).entityType === 'recording');
  const sourceRows = (type, state) =>
    rows(state.targetTypeGroups).filter(copyable(type));
  // Relationships the user has marked for removal on the source.
  const removedRows = (type, state) =>
    allRows(state.targetTypeGroups).filter(isRemoved).filter(copyable(type));

  // Linking a recording to a work is rarely what you want to clone.
  const defaultOn = (type, row) =>
    !(type === 'recording' && other(row).entityType === 'work');

  // Builds the dispatch actions that add `selectedRows` to each target and
  // remove the targets' copies of `removals`.
  function planClone(selectedRows, targets, newId, removals = []) {
    const actions = [];
    let skipped = 0;
    let removed = 0;
    for (const t of targets) {
      const entity = entityOf(t);
      const current = rows(t.targetTypeGroups);
      for (const row of removals) {
        const want = sig(row);
        // Also match edited relationships by what they were originally.
        const match = current.find((c) => sig(c) === want || (
          c.rel._original &&
          sig({rel: c.rel._original, backward: c.backward}) === want
        ));
        if (match) {
          actions.push({relationship: match.rel, sourceEntity: entity, type: 'remove-relationship'});
          removed++;
        }
      }
      const existing = new Set(current.map(sig));
      for (const row of selectedRows) {
        const o = other(row);
        const isSelf = o.entityType === entity.entityType && o.id === entity.id;
        if (isSelf || existing.has(sig(row))) {
          skipped++;
          continue;
        }
        const r = row.rel;
        actions.push({
          batchSelectionCount: undefined,
          creditsToChangeForSource: '',
          creditsToChangeForTarget: '',
          newRelationshipState: {
            ...r,
            [row.backward ? 'entity1' : 'entity0']: entity,
            _lineage: [...r._lineage, 'cloned by relationship toolbox'],
            _original: null,
            _status: REL_STATUS_ADD,
            editsPending: false,
            id: newId(),
          },
          oldRelationshipState: null,
          sourceEntity: entity,
          type: 'update-relationship-state',
        });
      }
    }
    return {actions, removed, skipped};
  }

  /* ------------------------------------------------------- bulk edit */

  const REL_STATUS_NOOP = 0;
  const REL_STATUS_EDIT = 2;
  const linked = () => globalThis.MB.linkedEntities;
  // MusicBrainz link type names are terse ("audio"); the link phrase reads
  // as the role ("audio engineer"). Placeholders are stripped; instrument
  // phrases are all placeholders, so those fall back to the name.
  const typeLabel = (lt) =>
    (lt.link_phrase ?? '').replace(/\{[^}]*\}/g, '').replace(/\s+/g, ' ').trim() || lt.name;
  const taskType = () =>
    Object.values(linked().link_attribute_type).find((x) => x.name === 'task' && x.root_id === x.id);
  const attrNoun = (id) => {
    const ats = linked().link_attribute_type;
    return ats[ats[id]?.root_id]?.name === 'vocal' ? 'vocal' : 'instrument';
  };
  const attrIds = (rel) => items(rel.attributes).map((a) => a.typeID);

  // Distinct link type / attribute combinations found on `targets`, as
  // {key, linkTypeID, attrID, otherID, otherName}. attrID is null for the bare
  // link type; otherID limits the entry to one related entity (e.g. one of two
  // electric guitarists).
  function bulkSources(targets) {
    const found = new Map();
    const add = (s, attrCredit, artistCredit) => {
      s.key = `${s.linkTypeID}:${s.attrID ?? ''}:${s.otherID ?? ''}`;
      if (!found.has(s.key)) found.set(s.key, {...s, attrCredits: new Set(), artistCredits: new Set()});
      const f = found.get(s.key);
      if (attrCredit) f.attrCredits.add(attrCredit);
      if (artistCredit) f.artistCredits.add(artistCredit);
    };
    for (const t of targets) {
      for (const row of rows(t.targetTypeGroups)) {
        const {rel} = row;
        const o = other(row);
        add({linkTypeID: rel.linkTypeID, attrID: null, otherID: null});
        const artistCredit = row.backward ? rel.entity0_credit : rel.entity1_credit;
        add({linkTypeID: rel.linkTypeID, attrID: null, otherID: o.id, otherName: o.name}, null, artistCredit);
        for (const a of items(rel.attributes)) {
          add({linkTypeID: rel.linkTypeID, attrID: a.typeID, otherID: null});
          add({linkTypeID: rel.linkTypeID, attrID: a.typeID, otherID: o.id, otherName: o.name}, a.credited_as, artistCredit);
        }
      }
    }
    return [...found.values()];
  }

  function buildAttrs(list) {
    const at = linked().link_attribute_type;
    const seen = new Set();
    const out = list.filter((a) => !seen.has(a.typeID) && seen.add(a.typeID));
    out.sort((a, b) => (at[a.typeID].root_id - at[b.typeID].root_id) || (a.typeID - b.typeID));
    return tree().fromDistinctAscArray(out);
  }

  // change: {remove: true} | {linkTypeID} | {attrID} | {artistCredit} | {attrCredit} | {task}.
  // attrCredit and task are strings; attrCredit needs from.attrID.
  function planBulk(targets, from, change) {
    const le = linked();
    const actions = [];
    const done = new Set();
    for (const t of targets) {
      const entity = entityOf(t);
      for (const row of rows(t.targetTypeGroups)) {
        const {rel} = row;
        if (done.has(rel.id) || rel.linkTypeID !== from.linkTypeID) continue;
        if (from.otherID != null && other(row).id !== from.otherID) continue;
        if (from.attrID != null && !attrIds(rel).includes(from.attrID)) continue;
        done.add(rel.id);
        if (change.remove) {
          actions.push({relationship: rel, sourceEntity: entity, type: 'remove-relationship'});
          continue;
        }
        let attrs = items(rel.attributes);
        let linkTypeID = rel.linkTypeID;
        let creditField = null;
        if (change.linkTypeID != null) {
          linkTypeID = change.linkTypeID;
          const allowed = le.link_type[linkTypeID].attributes ?? {};
          attrs = attrs.filter((a) => le.link_attribute_type[a.typeID].root_id in allowed);
        } else if (change.artistCredit != null) {
          creditField = row.backward ? 'entity0_credit' : 'entity1_credit';
        } else if (change.attrCredit != null) {
          attrs = attrs.map((a) => (a.typeID === from.attrID
            ? {...a, credited_as: change.attrCredit}
            : a));
        } else if (change.task != null) {
          const tt = taskType();
          attrs = attrs.filter((a) => a.typeID !== tt.id);
          if (change.task) {
            attrs.push({type: {gid: tt.gid}, typeID: tt.id, typeName: tt.name, text_value: change.task});
          }
        } else {
          const nt = le.link_attribute_type[change.attrID];
          attrs = attrs.map((a) => (a.typeID === from.attrID
            ? {...a, type: {gid: nt.gid}, typeID: nt.id, typeName: nt.name}
            : a));
        }
        const next = {
          ...rel,
          _lineage: [...rel._lineage, 'edited by bulk editor'],
          attributes: buildAttrs(attrs),
          linkTypeID,
          ...(creditField && {[creditField]: change.artistCredit}),
        };
        next._status = !rel._original
          ? REL_STATUS_ADD
          : sig({rel: next, backward: false}) === sig({rel: rel._original, backward: false})
            ? REL_STATUS_NOOP
            : REL_STATUS_EDIT;
        actions.push({
          batchSelectionCount: undefined,
          creditsToChangeForSource: '',
          creditsToChangeForTarget: '',
          newRelationshipState: next,
          oldRelationshipState: rel,
          sourceEntity: entity,
          type: 'update-relationship-state',
        });
      }
    }
    return actions;
  }

  /* ------------------------------------------------------------ undo */

  // The editor marks a loaded relationship as removed and deletes an added
  // one. Dispatching remove again on a marked one un-marks it; an
  // update-relationship-state to identical content is ignored by the editor.
  const inverseOf = (a) => {
    if (a.type === 'remove-relationship') {
      const rel = a.relationship;
      return rel._original
        ? {kind: 'unremove', id: rel.id}
        : {kind: 'readd', state: rel, source: a.sourceEntity};
    }
    return a.oldRelationshipState
      ? {kind: 'restore', id: a.newRelationshipState.id, state: a.oldRelationshipState, source: a.sourceEntity}
      : {kind: 'drop', id: a.newRelationshipState.id};
  };

  // `find(id)` returns the relationship currently in the editor, or null.
  function planUndo(inverses, find) {
    const actions = [];
    let skipped = 0;
    for (const inv of [...inverses].reverse()) {
      const cur = inv.kind === 'readd' ? null : find(inv.id);
      if (inv.kind !== 'readd' && !cur) {
        skipped++;
      } else if (inv.kind === 'unremove') {
        if (cur._status === REL_STATUS_REMOVE) actions.push({relationship: cur, type: 'remove-relationship'});
        else skipped++;
      } else if (inv.kind === 'drop') {
        actions.push({relationship: cur, type: 'remove-relationship'});
      } else {
        actions.push({
          batchSelectionCount: undefined,
          creditsToChangeForSource: '',
          creditsToChangeForTarget: '',
          newRelationshipState: inv.state,
          oldRelationshipState: cur,
          sourceEntity: inv.source,
          type: 'update-relationship-state',
        });
      }
    }
    return {actions, skipped};
  }

  if (typeof window === 'undefined') {
    module.exports = {inverseOf, planUndo, typeLabel, bulkSources, indexState, planBulk, planClone, removedRows, rows, sig, sourceRows};
    return;
  }

  /* ---------------------------------------------------------------- UI */

  const CSS = `
.mbrc{display:grid;gap:.5em;margin:0 0 1em;padding:.6em .8em;border:1px solid rgba(127,127,127,.45);border-radius:6px;background:#fff;background:Canvas;color:inherit;color:CanvasText;box-shadow:0 2px 8px rgba(0,0,0,.15);font-size:13px}
.mbrc-row{display:flex;flex-wrap:wrap;align-items:center;gap:.4em .75em}
.mbrc-title{font-weight:600}
.mbrc-muted{opacity:.75}
.mbrc-grow{flex:1 1 auto}
.mbrc-btn{padding:.35em .85em;border:1px solid rgba(127,127,127,.6);border-radius:4px;background:transparent;color:inherit;font:inherit;cursor:pointer}
.mbrc-btn:hover:not(:disabled){background:rgba(127,127,127,.18)}
.mbrc-btn:disabled{opacity:.5;cursor:not-allowed}
.mbrc-btn.primary{border-color:#2a6ebb;background:#2a6ebb;color:#fff}
.mbrc-btn.primary:hover:not(:disabled){background:#1f5a9c}
.mbrc-btn:focus-visible,.mbrc summary:focus-visible{outline:2px solid #2a6ebb;outline-offset:2px}
.mbrc summary{cursor:pointer}
.mbrc-bulk{margin-top:.4em}
.mbrc select{max-width:20em;font:inherit}
.mbrc-rels{display:grid;gap:.25em;max-height:30vh;margin-top:.4em;overflow:auto}
.mbrc-rels label{display:flex;align-items:baseline;gap:.5em}
.mbrc-status:empty,.mbrc-hint:empty{display:none}
.mbrc-body{display:grid;gap:.5em}
.mbrc-body[hidden],.mbrc-brief[hidden]{display:none}
.mbrc-brief{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.mbrc-toggle{display:inline-flex;align-items:center;padding:.25em}
.mbrc-toggle svg{width:16px;height:16px;fill:none;stroke:currentColor;stroke-width:2;stroke-linecap:round;stroke-linejoin:round}
.mbrc.mbrc-collapsed{padding:.3em .8em}
.mbrc.mbrc-collapsed .mbrc-head{flex-wrap:nowrap}
.mbrc.mbrc-collapsed .mbrc-counts{display:none}
`;

  // Icons from lucide.dev (ISC license), inlined to avoid a dependency.
  const ICON_UP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m18 15-6-6-6 6"/></svg>';
  const ICON_DOWN = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg>';
  const COLLAPSE_KEY = 'mbrt-collapsed';
  const REMOVALS_KEY = 'mbrt-clone-removals';

  const h = (tag, props = {}, ...kids) => {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(props)) {
      if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
      else if (k in el) el[k] = v;
      else el.setAttribute(k, v);
    }
    el.append(...kids);
    return el;
  };

  let source = null; // {type: 'recording' | 'work', id}
  const overrides = new Map(); // relationship id -> copy this one?
  let dirty = true;
  let lastState = null;
  let ui = null;
  let relListSig = '';
  const UNDO_LIMIT = 50;
  const undoStack = [];
  let collapsed = false;
  let cloneRemovals = false;
  try {
    collapsed = localStorage.getItem(COLLAPSE_KEY) === '1';
    cloneRemovals = localStorage.getItem(REMOVALS_KEY) === '1';
  } catch (e) { /* storage blocked: use defaults */ }

  const editor = () => globalThis.MB?.relationshipEditor;

  function compute() {
    const ed = editor();
    const st = ed.state;
    const idx = indexState(st);
    const selRec = items(st.selectedRecordings);
    const selWork = items(st.selectedWorks);

    const total = selRec.length + selWork.length;
    let cand = null;
    if (total === 1) {
      cand = selRec.length
        ? {type: 'recording', entity: selRec[0]}
        : {type: 'work', entity: selWork[0]};
    }

    const c = {ed, st, idx, selRec, selWork, total, cand, s: null, sr: [], on: [], rmAll: [], rm: [], allT: [], selT: []};
    if (source) {
      c.s = idx[source.type].get(source.id) ?? null;
      if (c.s) {
        c.sr = sourceRows(source.type, c.s);
        c.rmAll = removedRows(source.type, c.s);
        c.rm = cloneRemovals ? c.rmAll : [];
        c.on = c.sr.filter((r) =>
          overrides.has(r.rel.id) ? overrides.get(r.rel.id) : defaultOn(source.type, r));
        c.allT = [...idx[source.type].values()]
          .filter((x) => entityOf(x).id !== source.id);
        const selected = source.type === 'recording' ? selRec : selWork;
        c.selT = selected
          .map((e) => idx[source.type].get(e.id))
          .filter((x) => x && entityOf(x).id !== source.id);
      }
    }
    return c;
  }

  function findRel(st, id) {
    const idx = indexState(st);
    for (const m of [idx.recording, idx.work]) {
      for (const state of m.values()) {
        const hit = allRows(state.targetTypeGroups).find((r) => r.rel.id === id);
        if (hit) return hit.rel;
      }
    }
    return null;
  }

  function pushUndo(label, actions) {
    if (!actions.length) return;
    undoStack.push({label, inverses: actions.map(inverseOf)});
    if (undoStack.length > UNDO_LIMIT) undoStack.shift();
  }

  function undo() {
    const ed = editor();
    const entry = undoStack.pop();
    if (!entry || !ed?.dispatch) return;
    try {
      const {actions, skipped} = planUndo(entry.inverses, (id) => findRel(ed.state, id));
      actions.forEach((a) => ed.dispatch(a));
      setStatus(`Undid: ${entry.label}.${skipped ? ` ${plural(skipped, 'relationship', 'relationships')} no longer in the editor, skipped.` : ''}`);
    } catch (error) {
      console.error('[Relationship Toolbox]', error);
      setStatus(`Something went wrong: ${error.message}`);
    }
    render();
  }

  function setStatus(msg) {
    ui.status.textContent = msg;
  }

  function applyCollapsed() {
    const {panel, body, brief, toggle} = ui;
    // Not plain "collapsed": MusicBrainz's `.collapsed:after` draws a gradient overlay.
    panel.classList.toggle('mbrt-collapsed', collapsed);
    body.hidden = collapsed;
    brief.hidden = !collapsed;
    toggle.innerHTML = collapsed ? ICON_DOWN : ICON_UP;
    toggle.setAttribute('aria-expanded', String(!collapsed));
    const label = collapsed ? 'Expand relationship toolbox' : 'Collapse relationship toolbox';
    toggle.setAttribute('aria-label', label);
    toggle.title = label;
  }

  function toggleCollapsed() {
    collapsed = !collapsed;
    try {
      localStorage.setItem(COLLAPSE_KEY, collapsed ? '1' : '0');
    } catch (e) { /* ignore */ }
    applyCollapsed();
  }

  function setCloneRemovals(on) {
    cloneRemovals = on;
    try {
      localStorage.setItem(REMOVALS_KEY, on ? '1' : '0');
    } catch (e) { /* ignore */ }
    render();
  }

  function setSource() {
    const c = compute();
    if (!c.cand) return;
    source = {type: c.cand.type, id: c.cand.entity.id};
    overrides.clear();
    setStatus('');
    render();
  }

  function clearSource() {
    source = null;
    overrides.clear();
    setStatus('');
    render();
  }

  function paste(mode) {
    const c = compute();
    const ed = c.ed;
    if (!c.s || !ed.dispatch) return;
    const targets = mode === 'all' ? c.allT : c.selT;
    const label = source.type === 'recording' ? 'recording' : 'work';
    try {
      const {actions, removed, skipped} = planClone(
        c.on,
        targets,
        () => ed.getRelationshipStateId(null),
        c.rm,
      );
      actions.forEach((a) => ed.dispatch(a));
      pushUndo(`paste on ${plural(targets.length, label, label + 's')}`, actions);
      const added = actions.length - removed;
      const parts = [];
      if (added) parts.push(`added ${plural(added, 'relationship', 'relationships')}`);
      if (removed) parts.push(`removed ${plural(removed, 'relationship', 'relationships')}`);
      const skippedMsg = skipped ? ` Skipped ${skipped} already present.` : '';
      setStatus(parts.length
        ? `${parts.join(' and ').replace(/^./, (ch) => ch.toUpperCase())} across ${plural(targets.length, label, label + 's')}.${skippedMsg} Review below, then submit as usual.`
        : `Nothing to change.${skippedMsg}`);
    } catch (error) {
      console.error('[Relationship Toolbox]', error);
      setStatus(`Something went wrong: ${error.message}`);
    }
  }

  function bulkTargets(c, mode) {
    const type = ui.bulkType.value;
    if (mode === 'all') return [...c.idx[type].values()];
    const sel = type === 'recording' ? c.selRec : c.selWork;
    return sel.map((e) => c.idx[type].get(e.id)).filter(Boolean);
  }

  const optionsSig = (sel) => [...sel.options].map((o) => o.value).join(',');

  function setOptions(sel, groups) {
    const prev = sel.value;
    const kids = groups.filter((g) => g.options.length).map((g) => {
      const opts = g.options.map(([value, text]) => h('option', {value}, text));
      return g.label ? h('optgroup', {label: g.label}, ...opts) : opts;
    }).flat();
    const next = kids.flatMap((k) => (k.tagName === 'OPTGROUP' ? [...k.children] : [k]))
      .map((o) => o.value).join(',');
    if (next === optionsSig(sel)) return;
    sel.replaceChildren(...kids);
    if ([...sel.options].some((o) => o.value === prev)) sel.value = prev;
  }

  function bulkFrom() {
    const [lt, attr, o] = ui.bulkFrom.value.split(':');
    return lt ? {linkTypeID: Number(lt), attrID: attr ? Number(attr) : null, otherID: o ? Number(o) : null} : null;
  }

  // linkedEntities keys each type by both id and gid; keep one copy.
  const byId = (map) => Object.entries(map).filter(([k, x]) => k === String(x.id)).map(([, x]) => x);

  function renderBulk(c) {
    const le = linked();
    const {bulkFrom: fromSel, bulkTo, bulkAll, bulkSel} = ui;
    const lts = le.link_type;
    const ats = le.link_attribute_type;
    const all = bulkSources(bulkTargets(c, 'all')).filter((x) => lts[x.linkTypeID]);
    const credited = (set) => (set.size ? ` (credited as ${[...set].map((cr) => `“${cr}”`).join(', ')})` : '');
    const groupKey = (x) => `${x.linkTypeID}:${x.attrID ?? ''}`;
    const artistCount = new Map();
    for (const x of all) if (x.otherID != null) artistCount.set(groupKey(x), (artistCount.get(groupKey(x)) ?? 0) + 1);
    const sources = all
      .filter((x) => x.otherID != null || artistCount.get(groupKey(x)) !== 1)
      .map((x) => [x.key, [
        typeLabel(lts[x.linkTypeID]),
        x.attrID == null ? '' : `· ${ats[x.attrID]?.name ?? x.attrID}${credited(x.attrCredits)}`,
        x.otherID == null ? '(all)' : `· ${x.otherName}${credited(x.artistCredits)}`,
      ].filter(Boolean).join(' ')])
      .sort((a, b) => a[1].localeCompare(b[1]));
    setOptions(fromSel, [{options: sources}]);

    const from = bulkFrom();
    const groups = [{options: [['remove', 'Remove relationship']]}];
    if (from) {
      const lt = lts[from.linkTypeID];
      const sets = lt.type0 === 'recording' && lt.type1 === 'work' ? [] : [['artist-credit', 'Set credited artist as…']];
      if (from.attrID != null && ats[from.attrID]?.creditable) {
        sets.push(['attr-credit', `Set credited ${attrNoun(from.attrID)} as…`]);
      }
      const tt = taskType();
      if (tt && tt.id in (lts[from.linkTypeID].attributes ?? {})) sets.push(['task', 'Set task as…']);
      groups.push({options: sets});
    }
    if (from) {
      const lt = lts[from.linkTypeID];
      groups.push({label: 'Change type to', options: byId(lts)
        .filter((x) => x.id !== lt.id && x.type0 === lt.type0 && x.type1 === lt.type1 &&
          x.description && !x.deprecated)
        .map((x) => [`type:${x.id}`, typeLabel(x)])
        .sort((a, b) => a[1].localeCompare(b[1]))});
      if (from.attrID != null && ats[from.attrID]) {
        const root = ats[from.attrID].root_id;
        groups.push({label: 'Change attribute to', options: byId(ats)
          .filter((x) => x.root_id === root && x.id !== from.attrID && x.id !== root)
          .map((x) => [`attr:${x.id}`, x.name])
          .sort((a, b) => a[1].localeCompare(b[1]))});
      }
    }
    setOptions(bulkTo, groups);
    const from2 = bulkFrom();
    const textKinds = {'artist-credit': 'Credited artist as', 'attr-credit': `Credited ${from2?.attrID != null ? attrNoun(from2.attrID) : 'instrument'} as`, task: 'Task'};
    const textKind = textKinds[bulkTo.value];
    ui.bulkCredit.hidden = !textKind;
    if (textKind) ui.bulkCredit.setAttribute('aria-label', textKind);

    const label = ui.bulkType.value === 'recording' ? 'recordings' : 'works';
    const unloaded = document.querySelector('input.all-recordings')?.disabled === true;
    const nAll = bulkTargets(c, 'all').length;
    const nSel = bulkTargets(c, 'selected').length;
    bulkAll.textContent = `Apply to all ${label} (${nAll})`;
    bulkSel.textContent = `Apply to selected ${label} (${nSel})`;
    bulkAll.disabled = !from || !nAll || unloaded;
    bulkSel.disabled = !from || !nSel;
  }

  function applyBulk(mode) {
    const c = compute();
    const from = bulkFrom();
    if (!from || !c.ed.dispatch) return;
    const [kind, id] = ui.bulkTo.value.split(':');
    const change = kind === 'remove' ? {remove: true}
      : kind === 'artist-credit' ? {artistCredit: ui.bulkCredit.value.trim()}
      : kind === 'attr-credit' ? {attrCredit: ui.bulkCredit.value.trim()}
      : kind === 'task' ? {task: ui.bulkCredit.value.trim()}
      : kind === 'type' ? {linkTypeID: Number(id)} : {attrID: Number(id)};
    try {
      const actions = planBulk(bulkTargets(c, mode), from, change);
      actions.forEach((a) => c.ed.dispatch(a));
      pushUndo(ui.bulkTo.selectedOptions[0].textContent, actions);
      setStatus(actions.length
        ? `${change.remove ? 'Removed' : 'Changed'} ${plural(actions.length, 'relationship', 'relationships')}. Review below, then submit as usual.`
        : 'No matching relationships.');
    } catch (error) {
      console.error('[Relationship Toolbox]', error);
      setStatus(`Something went wrong: ${error.message}`);
    }
  }

  function renderRelList(c) {
    const next = c.sr.map((r) => r.rel.id).join(',');
    if (next === relListSig) return;
    relListSig = next;
    ui.relList.replaceChildren(...c.sr.map((r) => {
      const id = r.rel.id;
      const box = h('input', {
        type: 'checkbox',
        checked: overrides.has(id) ? overrides.get(id) : defaultOn(source.type, r),
        onchange: (e) => {
          overrides.set(id, e.target.checked);
          render();
        },
      });
      return h('label', {}, box, h('span', {className: 'mbrc-muted'}, r.phrase), h('span', {}, other(r).name));
    }));
    if (!c.sr.length) ui.relList.textContent = 'This source has no relationships to copy.';
  }

  function render() {
    if (!ui || !editor()?.state) return;
    const c = compute();
    const {counts, sourceText, brief, setBtn, clearBtn, allBtn, selBtn, hint, details, rmRow, rmBox, rmText} = ui;

    renderBulk(c);
    const last = undoStack[undoStack.length - 1];
    ui.undoBtn.disabled = !last;
    ui.undoBtn.textContent = last ? `Undo: ${last.label}` : 'Nothing to undo';
    counts.textContent = `${plural(c.selRec.length, 'recording', 'recordings')} · ${plural(c.selWork.length, 'work', 'works')} selected`;

    const sameAsSource = c.cand && source &&
      c.cand.type === source.type && c.cand.entity.id === source.id;
    setBtn.textContent = c.cand ? `Set “${c.cand.entity.name}” as source` : 'Set as source';
    setBtn.disabled = !c.cand || Boolean(sameAsSource);
    clearBtn.hidden = !source;

    if (source && !c.s) {
      // Source vanished from the editor state (e.g. its work was unlinked).
      source = null;
      return render();
    }

    if (!source) {
      sourceText.textContent = c.total > 1
        ? 'Select exactly one recording or work to use as the source.'
        : 'Select a recording or work with the checkboxes below, then set it as the source.';
      brief.textContent = `No source · ${c.selRec.length} rec, ${c.selWork.length} work selected`;
      allBtn.hidden = selBtn.hidden = details.hidden = rmRow.hidden = true;
      hint.textContent = '';
      return;
    }

    const label = source.type === 'recording' ? 'recordings' : 'works';
    const name = entityOf(c.s).name;
    sourceText.textContent =
      `Source: ${source.type} “${name}” · copying ${c.on.length} of ${plural(c.sr.length, 'relationship', 'relationships')}`;
    const rmBrief = c.rm.length ? ` · ${c.rm.length} removals` : '';
    brief.textContent = `Source: ${name} · ${c.on.length}/${c.sr.length} rels${rmBrief} · ${c.selT.length} selected targets`;
    details.hidden = false;
    rmRow.hidden = false;
    rmBox.checked = cloneRemovals;
    rmText.textContent = `Also clone removals (${c.rmAll.length} on source)`;
    renderRelList(c);

    const unloaded = document.querySelector('input.all-recordings')?.disabled === true;
    allBtn.hidden = selBtn.hidden = false;
    allBtn.textContent = `Paste on all other ${label} (${c.allT.length})`;
    selBtn.textContent = `Paste only on other selected ${label} (${c.selT.length})`;
    const hasWork = c.on.length > 0 || c.rm.length > 0;
    allBtn.disabled = !hasWork || !c.allT.length || unloaded;
    selBtn.disabled = !hasWork || !c.selT.length;

    if (!hasWork) hint.textContent = cloneRemovals
      ? 'Nothing to copy or remove.'
      : 'Pick at least one relationship to copy.';
    else if (unloaded) hint.textContent = 'Some mediums are not loaded yet. Load them all to paste on every track.';
    else if (!c.selT.length) hint.textContent = `Select other ${label} to paste only on those.`;
    else hint.textContent = '';
  }

  function mount() {
    const anchor = document.querySelector('div.release-relationship-editor');
    if (!anchor) return false;

    document.head.append(h('style', {}, CSS));

    const counts = h('span', {className: 'mbrc-muted mbrc-counts'});
    const sourceText = h('span', {className: 'mbrc-grow'});
    const setBtn = h('button', {type: 'button', className: 'mbrc-btn', onclick: setSource});
    const clearBtn = h('button', {type: 'button', className: 'mbrc-btn', onclick: clearSource}, 'Clear source');
    const allBtn = h('button', {type: 'button', className: 'mbrc-btn primary', onclick: () => paste('all')});
    const selBtn = h('button', {type: 'button', className: 'mbrc-btn primary', onclick: () => paste('selected')});
    const hint = h('span', {className: 'mbrc-hint mbrc-muted'});
    const relList = h('div', {className: 'mbrc-rels'});
    const details = h('details', {}, h('summary', {}, 'Choose relationships to copy'), relList);
    const status = h('div', {className: 'mbrc-status', role: 'status'});
    const brief = h('span', {className: 'mbrc-brief mbrc-grow', hidden: true});
    const toggle = h('button', {type: 'button', className: 'mbrc-btn mbrc-toggle', onclick: toggleCollapsed});
    const undoBtn = h('button', {type: 'button', className: 'mbrc-btn', onclick: undo});

    const rmBox = h('input', {type: 'checkbox', onchange: (e) => setCloneRemovals(e.target.checked)});
    const rmText = h('span');
    const rmRow = h('label', {
      className: 'mbrc-row',
      title: 'Relationships you removed from the source are also removed from the targets that have a matching one.',
    }, rmBox, rmText);

    const bulkType = h('select', {onchange: render},
      h('option', {value: 'recording'}, 'Recordings'), h('option', {value: 'work'}, 'Works'));
    const bulkFrom = h('select', {onchange: render});
    const bulkTo = h('select', {onchange: render});
    const bulkCredit = h('input', {type: 'text', hidden: true, placeholder: 'Empty clears'});
    const bulkAll = h('button', {type: 'button', className: 'mbrc-btn', onclick: () => applyBulk('all')});
    const bulkSel = h('button', {type: 'button', className: 'mbrc-btn', onclick: () => applyBulk('selected')});
    const bulk = h('details', {}, h('summary', {}, 'Bulk edit relationships'),
      h('div', {className: 'mbrc-row mbrc-bulk'},
        h('label', {}, 'On ', bulkType),
        h('label', {}, 'change ', bulkFrom),
        h('label', {}, 'to ', bulkTo), bulkCredit),
      h('div', {className: 'mbrc-row mbrc-bulk'}, bulkAll, bulkSel));

    const body = h('div', {className: 'mbrc-body', id: 'mbrc-body'},
      h('div', {className: 'mbrc-row'}, sourceText, setBtn, clearBtn),
      rmRow,
      h('div', {className: 'mbrc-row'}, allBtn, selBtn, hint),
      details,
      bulk,
      h('div', {className: 'mbrc-row'}, undoBtn),
      status);
    toggle.setAttribute('aria-controls', 'mbrc-body');

    const panel = h('section', {className: 'mbrc', 'aria-label': 'Relationship toolbox'},
      h('div', {className: 'mbrc-row mbrc-head'},
        h('span', {className: 'mbrc-title'}, 'Relationship toolbox'), counts, brief, toggle),
      body);
    anchor.before(panel);

    ui = {undoBtn, panel, body, brief, toggle, counts, sourceText, setBtn, clearBtn, allBtn, selBtn, hint, relList, details, status, rmRow, rmBox, rmText, bulkType, bulkFrom, bulkTo, bulkCredit, bulkAll, bulkSel};
    applyCollapsed();
    return true;
  }

  // The editor re-assigns MB.relationshipEditor.state on every change; poll
  // the reference instead of hooking into React.
  setInterval(() => {
    const st = editor()?.state;
    if (!st || !globalThis.MB.tree) return;
    if (!ui && !mount()) return;
    if (st !== lastState || dirty) {
      lastState = st;
      dirty = false;
      render();
    }
  }, 250);
})();
