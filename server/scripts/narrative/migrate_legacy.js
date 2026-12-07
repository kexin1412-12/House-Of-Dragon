#!/usr/bin/env node
// Usage: node scripts/narrative/migrate_legacy.js <videoId>
// Writes narrative.json. If it already exists, only source==='legacy' records are replaced;
// model / human records are kept. Nothing is written unless the validator reports 0 errors.
const fs = require('fs');
const kbPaths = require('../../lib/kb-paths');
const { buildLegacyNarrative } = require('../../lib/narrative-legacy');
const { validateNarrative } = require('../../lib/narrative-validate');

const videoId = process.argv[2];
if (!videoId) {
  console.error('Usage: node scripts/narrative/migrate_legacy.js <videoId>');
  process.exit(1);
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sceneKb = readJson(kbPaths.sceneKb(videoId));
const charDb = readJson(kbPaths.charactersDb(sceneKb.show_id));
const doc = buildLegacyNarrative({
  sceneKb,
  storyline: readJson(kbPaths.storylineKb(videoId)),
  stance: readJson(kbPaths.stanceKb(videoId)),
  charDb,
});

const out = kbPaths.narrativeKb(videoId);
if (fs.existsSync(out)) {
  const old = readJson(out);
  for (const key of ['events', 'claims', 'links', 'beliefs', 'questions', 'character_overlays']) {
    const kept = (Array.isArray(old[key]) ? old[key] : []).filter(r => r && r.source !== 'legacy');
    doc[key] = [...doc[key], ...kept];
  }
}
const { errors, warnings } = validateNarrative(doc, { sceneKb, charDb });
for (const w of warnings) console.warn(`WARN  ${w}`);
for (const e of errors) console.error(`ERROR ${e}`);
if (errors.length) {
  console.error(`${errors.length} validation error(s); ${out} not written`);
  process.exit(1);
}
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log(`${videoId}: wrote ${out} (events ${doc.events.length}, links ${doc.links.length}, overlays ${doc.character_overlays.length})`);
