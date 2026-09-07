#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');

const SERVER_DIR = path.join(__dirname, '..');

// Legacy HotD terms kept as merge-fallback (covers nicknames not in the DB).
const HOTD_EXTRA_TERMS = {
  corlys_velaryon: ['海蛇'],
  aemond_targaryen: ['伊蒙德'],
  alicent_hightower: ['阿莉森'],
  helaena_targaryen: ['海伦娜'],
  jacaerys_velaryon: ['杰斯'],
};

function loadCharacterTerms(showId) {
  const dbPath = kbPaths.charactersDb(showId);
  if (!fs.existsSync(dbPath)) return [];
  const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
  return (db.characters || [])
    .filter(c => !(c.tags || []).includes('dragon'))
    .map(c => {
      const nameParts = (c.display_name_zh || '').split('·').filter(Boolean);
      const firstName = nameParts[0] || '';
      const terms = [firstName, ...(c.nicknames || [])].filter(Boolean);
      const extra = HOTD_EXTRA_TERMS[c.character_id];
      if (extra) terms.push(...extra);
      return {
        id: c.character_id,
        display_name: c.display_name_zh || c.canonical_name,
        terms: [...new Set(terms)],
      };
    })
    .filter(e => e.terms.length > 0);
}

function parseArgs(argv) {
  const opts = { videoId: null, showId: 'house-of-the-dragon', dryRun: false, append: false };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--show' && argv[i + 1]) { opts.showId = argv[++i]; continue; }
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

  const characterTerms = loadCharacterTerms(opts.showId);
  if (characterTerms.length === 0) {
    console.warn(`Warning: no characters loaded for show "${opts.showId}". Backfill will match nothing.`);
  } else {
    console.log(`Loaded ${characterTerms.length} character terms from ${opts.showId}`);
  }

  const kbPath = kbPaths.sceneKb(opts.videoId);
  if (!fs.existsSync(kbPath)) throw new Error(`KB not found: ${kbPath}`);
  const kb = JSON.parse(fs.readFileSync(kbPath, 'utf8'));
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
