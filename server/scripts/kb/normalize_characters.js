#!/usr/bin/env node
// Usage: node scripts/kb/normalize_characters.js <showId> [--check]
// Stamps the character DB with normalised time points and codes (lib/character-time.js).
// Run it after editing states or relationships by hand. --check only reports.
const fs = require('fs');
const kbPaths = require('../../lib/kb-paths');
const T = require('../../lib/character-time');

const showId = process.argv[2];
if (!showId) { console.error('args: <showId> [--check]'); process.exit(1); }
const dbPath = kbPaths.charactersDb(showId);
const before = fs.readFileSync(dbPath, 'utf8');
const db = T.normalizeDb(JSON.parse(before), T.loadScenesByEpisode());
const errors = T.validateCodes(db);
for (const e of errors) console.error('ERROR ' + e);
if (errors.length) process.exit(1);
const after = JSON.stringify(db, null, 2) + '\n';
if (process.argv.includes('--check')) {
  console.log(after === before ? 'normalised' : 'NOT normalised: run without --check');
  process.exit(after === before ? 0 : 1);
}
fs.writeFileSync(dbPath, after);
console.log(after === before ? 'already normalised' : `wrote ${dbPath}`);
