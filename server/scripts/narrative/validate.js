#!/usr/bin/env node
// Usage: node scripts/narrative/validate.js <videoId>
const fs = require('fs');
const kbPaths = require('../../lib/kb-paths');
const { validateNarrative } = require('../../lib/narrative-validate');

const videoId = process.argv[2];
if (!videoId) {
  console.error('Usage: node scripts/narrative/validate.js <videoId>');
  process.exit(1);
}

const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const narrativePath = kbPaths.narrativeKb(videoId);
if (!fs.existsSync(narrativePath)) {
  console.error(`narrative file not found: ${narrativePath}`);
  process.exit(1);
}

const doc = readJson(narrativePath);
const sceneKb = readJson(kbPaths.sceneKb(videoId));
const charDb = readJson(kbPaths.charactersDb(doc.show_id));
const { errors, warnings } = validateNarrative(doc, { sceneKb, charDb });

for (const w of warnings) console.warn(`WARN  ${w}`);
for (const e of errors) console.error(`ERROR ${e}`);
console.log(`${videoId}: ${errors.length} error(s), ${warnings.length} warning(s)`);
process.exit(errors.length ? 1 : 0);
