#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');

const charactersLib = require('../lib/characters');

function parseArgs(argv) {
  const opts = { videoId: null, dryRun: false, append: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') { opts.dryRun = true; continue; }
    if (arg === '--append') { opts.append = true; continue; }
    if (arg === '-h' || arg === '--help') { opts.help = true; continue; }
    if (!opts.videoId && !arg.startsWith('--')) opts.videoId = arg;
  }
  return opts;
}

function printHelp() {
  console.log(`
Usage: node scripts/backfill_scene_characters_from_text.js <video_id> [options]

Options:
  --dry-run   Print planned changes without writing.
  --append    Add inferred characters even when characters[] already has entries.

By default, only scenes with empty characters[] are modified.
`);
}

function collectSceneText(scene) {
  const parts = [];
  const push = value => {
    if (value == null) return;
    if (typeof value === 'string') parts.push(value);
    else if (Array.isArray(value)) value.forEach(push);
    else if (typeof value === 'object') Object.values(value).forEach(push);
  };

  push(scene.title);
  push(scene.location);
  push(scene.plot);
  push(scene.narrative);
  push(scene.tags);
  return parts.join('\n');
}

function buildCharacterTerms(characterDb) {
  return (characterDb?.characters || []).map(character => {
    const names = [
      character.display_name_zh,
      character.canonical_name,
      ...(Array.isArray(character.aliases) ? character.aliases : []),
    ].filter(Boolean);
    const personalNames = names.map(name => String(name).split(/[·・\s_-]+/)[0]);
    return {
      id: character.character_id,
      display_name: character.display_name_zh || character.canonical_name || character.character_id,
      terms: [...new Set([...names, ...personalNames].filter(term => String(term).length >= 2))],
    };
  }).filter(entry => entry.id && entry.terms.length > 0);
}

function inferCharacters(scene, characterTerms) {
  const text = collectSceneText(scene);
  const found = [];
  const seen = new Set();
  for (const entry of characterTerms) {
    if (entry.terms.some(term => text.includes(term)) && !seen.has(entry.id)) {
      seen.add(entry.id);
      found.push({
        id: entry.id,
        display_name: entry.display_name,
        emotion: '未明确',
        motivation_shift: '未明确',
        dramatic_position: 'participant',
        inferred_from_text: true,
      });
    }
  }
  return found;
}

function mergeCharacters(existing, inferred) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const ids = new Set(out.map(c => c && c.id).filter(Boolean));
  for (const c of inferred) {
    if (!ids.has(c.id)) {
      out.push(c);
      ids.add(c.id);
    }
  }
  return out;
}

function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) return printHelp();
  if (!opts.videoId) throw new Error('Usage: node scripts/backfill_scene_characters_from_text.js <video_id>');

  const kbPath = kbPaths.sceneKb(opts.videoId);
  if (!fs.existsSync(kbPath)) throw new Error(`KB not found: ${kbPath}`);
  const kb = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
  const showId = kb.show_id;
  if (!showId) throw new Error(`KB has no show_id: ${kbPath}`);
  const characterTerms = buildCharacterTerms(charactersLib.loadCharacterDb(showId));
  if (characterTerms.length === 0) throw new Error(`Character DB is empty for show: ${showId}`);
  const changes = [];

  for (const scene of kb.scenes || []) {
    const existing = Array.isArray(scene.characters) ? scene.characters : [];
    if (!opts.append && existing.length > 0) continue;
    const inferred = inferCharacters(scene, characterTerms);
    if (inferred.length === 0) continue;
    scene.characters = mergeCharacters(existing, inferred);
    changes.push({
      scene_id: scene.scene_id,
      added: inferred.map(c => c.id),
    });
  }

  if (opts.dryRun) {
    for (const change of changes) {
      console.log(`${change.scene_id}: ${change.added.join(', ')}`);
    }
    console.log(`Planned changes: ${changes.length}`);
    return;
  }

  kb.characters_text_backfilled_at = new Date().toISOString();
  fs.writeFileSync(kbPath, `${JSON.stringify(kb, null, 2)}\n`, 'utf8');
  console.log(`Backfilled ${changes.length} scenes in ${path.relative(process.cwd(), kbPath)}`);
  for (const change of changes) {
    console.log(`  ${change.scene_id}: ${change.added.join(', ')}`);
  }
}

try {
  main();
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exit(1);
}
