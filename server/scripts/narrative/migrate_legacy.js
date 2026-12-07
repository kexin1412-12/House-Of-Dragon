#!/usr/bin/env node
// Usage: node scripts/narrative/migrate_legacy.js <videoId>
// Writes narrative.json. If it already exists, only source==='legacy' records are replaced;
// model / human records are kept.
const fs = require('fs');
const kbPaths = require('../../lib/kb-paths');
const { buildLegacyNarrative } = require('../../lib/narrative-legacy');

const videoId = process.argv[2];
if (!videoId) {
  console.error('Usage: node scripts/narrative/migrate_legacy.js <videoId>');
  process.exit(1);
}
const readJson = (p) => JSON.parse(fs.readFileSync(p, 'utf8'));
const sceneKb = readJson(kbPaths.sceneKb(videoId));
const doc = buildLegacyNarrative({
  sceneKb,
  storyline: readJson(kbPaths.storylineKb(videoId)),
  stance: readJson(kbPaths.stanceKb(videoId)),
  charDb: readJson(kbPaths.charactersDb(sceneKb.show_id)),
});

const out = kbPaths.narrativeKb(videoId);
if (fs.existsSync(out)) {
  const old = readJson(out);
  for (const key of ['events', 'claims', 'links', 'beliefs', 'questions', 'character_overlays']) {
    const kept = (Array.isArray(old[key]) ? old[key] : []).filter(r => r && r.source !== 'legacy');
    doc[key] = [...doc[key], ...kept];
  }
}
fs.writeFileSync(out, JSON.stringify(doc, null, 2) + '\n');
console.log(`${videoId}: wrote ${out} (events ${doc.events.length}, links ${doc.links.length}, overlays ${doc.character_overlays.length})`);
