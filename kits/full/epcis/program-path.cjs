'use strict';

// Programs that receive a password are started by absolute path.
//
// Windows looks in the current folder before it looks at PATH, so a file
// named psql.exe in a downloaded folder would run instead of PostgreSQL's own
// psql. PATH entries that are relative, empty or the current folder have the
// same effect on every system and are skipped.
const fs = require('node:fs');
const path = require('node:path');
const { ProfileError } = require('./profile.cjs');

function real(folder) {
  try { return fs.realpathSync.native(folder); } catch { return null; }
}

function isProgram(file, windows) {
  try {
    if (!fs.statSync(file).isFile()) return false;
    if (!windows) fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch { return false; }
}

function findProgram(name, { search = process.env.PATH || '', cwd = process.cwd(), windows = process.platform === 'win32',
  option = null } = {}) {
  const file = windows ? name + '.exe' : name;
  const here = real(cwd);
  for (const entry of search.split(path.delimiter)) {
    const folder = windows ? entry.replace(/^"(.*)"$/, '$1') : entry;
    // On Windows "\tools" is relative to the current drive.
    if (!path.isAbsolute(folder) || (windows && !/^(?:[a-z]:|[\\/]{2})/i.test(folder))) continue;
    const place = real(folder);
    if (place === null || place === here) continue;
    if (isProgram(path.join(folder, file), windows)) return path.join(folder, file);
  }
  throw new ProfileError(option || 'PATH', file + ' was not found in an absolute PATH folder; the current folder is never searched' +
    (option ? '. Name its folder with --' + option : ''));
}

module.exports = { findProgram };
