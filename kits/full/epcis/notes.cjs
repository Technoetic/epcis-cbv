'use strict';

// What a reader has to know about input that was accepted.
//
// alert   something relevant was not read, or looks wrong, so that an answer
//         may be wrong or incomplete. reviewRequired follows from alerts only.
// notice  a normal fact.
//
// Equal entries are merged: count is exact, examples are the first five.
function notes() {
  const found = { alert: new Map(), notice: new Map() };
  function note(kind, reason, detail, example) {
    const key = reason + '\n' + detail;
    let entry = found[kind].get(key);
    if (!entry) found[kind].set(key, entry = { reason, detail, count: 0, examples: [] });
    entry.count++;
    if (example !== undefined && entry.examples.length < 5) entry.examples.push(example);
  }
  note.result = () => ({ alerts: [...found.alert.values()], notices: [...found.notice.values()] });
  return note;
}

const ignore = () => {};

module.exports = { notes, ignore };
