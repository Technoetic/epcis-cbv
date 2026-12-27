'use strict';

const { check, byTime } = require('./profile.cjs');
const { records, possibleCopies, typedTwice } = require('./eventid.cjs');
const { notes } = require('./notes.cjs');

// An eventID has one assertion and at most one error declaration. A filtered
// query response may contain just the declaration. Never fabricate its original.
// refused has the IDs of events that exist and could not be read: one that is
// named as a replacement is not missing.
function history(documents, { refused = new Set() } = {}) {
  const note = notes();
  const { rows, replayed, context } = records(documents, note);

  const raw = [], effective = [], absentOriginals = [], unresolved = new Set();
  const pending = new Map();
  const refs = row => row.declaration?.errorDeclaration.correctiveEventIDs || [];
  for (const [id, row] of rows) {
    if (row.original) raw.push(row.original);
    else absentOriginals.push(id);
    if (row.declaration) raw.push(row.declaration);
    else effective.push(row.original);
    for (const ref of refs(row)) {
      if (refused.has(ref)) continue;
      if (!rows.has(ref)) unresolved.add(ref);
      else pending.set(ref, (pending.get(ref) || 0) + 1);
    }
  }
  // Kahn's algorithm handles long chains and diamonds without recursion.
  const ready = [...rows.keys()].filter(id => !pending.has(id));
  for (const id of ready) {
    for (const ref of refs(rows.get(id))) {
      if (!pending.has(ref)) continue;
      pending.set(ref, pending.get(ref) - 1);
      if (pending.get(ref) === 0) ready.push(ref);
    }
  }
  check(ready.length === rows.size, 'correctiveEventIDs', 'cycle in corrections', 'Conflict');
  possibleCopies(rows, effective);
  typedTwice(rows, effective);
  return note.addTo({
    raw: raw.sort(byTime), effective: effective.sort(byTime), replayed, absentOriginals,
    unresolved: [...unresolved], context,
  });
}

module.exports = { history };
