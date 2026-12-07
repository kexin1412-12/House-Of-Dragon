#!/usr/bin/env node
/**
 * Build an initial, human-reviewable ontology proposal for one show.
 * This command never edits Show Profile or Season State.
 */
require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');
const charactersLib = require('../lib/characters');
const {
  createInitialOntologyProposal,
  reviewOntology,
} = require('../lib/ontology-planner');

function parseArgs(argv) {
  const opts = { showId: null, season: 1, episode: null, enableThreshold: 0.85 };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--show') opts.showId = argv[++i];
    else if (arg === '--season') opts.season = Number(argv[++i]);
    else if (arg === '--episode') opts.episode = argv[++i];
    else if (arg === '--description-file') opts.descriptionFile = argv[++i];
    else if (arg === '--subtitle') opts.subtitleFile = argv[++i];
    else if (arg === '--visual-notes') opts.visualNotesFile = argv[++i];
    else if (arg === '--review-observations') opts.reviewFile = argv[++i];
    else if (arg === '--enable-threshold') opts.enableThreshold = Number(argv[++i]);
    else if (arg === '--output') opts.output = argv[++i];
    else if (arg === '-h' || arg === '--help') opts.help = true;
  }
  return opts;
}

function printHelp() {
  console.log(`Usage:
  node scripts/propose_show_ontology.js --show <id> --season <n> \\
    [--description-file intro.txt] [--subtitle episode.srt] [--visual-notes notes.txt]

Review after more episodes:
  node scripts/propose_show_ontology.js --show <id> --season <n> \\
    --review-observations observations.json

The output is always status=proposed and is never applied automatically.`);
}

function readOptional(filename) {
  if (!filename) return '';
  return fs.readFileSync(path.resolve(filename), 'utf8');
}

function characterSummary(showId) {
  try {
    const db = charactersLib.loadCharacterDb(showId);
    return JSON.stringify((db.characters || []).map(character => ({
      character_id: character.character_id,
      name: character.display_name_zh || character.canonical_name,
      identity: character.short_identity_zh || null,
      tags: character.tags || [],
    })), null, 2);
  } catch {
    return '';
  }
}

function defaultOutput(opts, kind) {
  const directory = path.join(kbPaths.showDir(opts.showId), 'proposals');
  fs.mkdirSync(directory, { recursive: true });
  const season = `S${String(opts.season).padStart(2, '0')}`;
  return path.join(directory, `${kind}-${season}-${Date.now()}.json`);
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) return printHelp();
  if (!opts.showId) throw new Error('--show <show_id> is required');
  if (!Number.isInteger(opts.season) || opts.season < 1) throw new Error('--season must be a positive integer');
  if (!Number.isFinite(opts.enableThreshold) || opts.enableThreshold < 0 || opts.enableThreshold > 1) {
    throw new Error('--enable-threshold must be between 0 and 1');
  }

  const input = {
    showId: opts.showId,
    season: opts.season,
    episode: opts.episode,
    description: readOptional(opts.descriptionFile),
    subtitleSample: readOptional(opts.subtitleFile),
    visualObservations: readOptional(opts.visualNotesFile),
    characterSummary: characterSummary(opts.showId),
  };

  let result;
  let kind;
  if (opts.reviewFile) {
    const observations = JSON.parse(readOptional(opts.reviewFile));
    result = await reviewOntology(input, observations);
    kind = 'ontology-review';
  } else {
    result = await createInitialOntologyProposal(input, undefined, {
      enableThreshold: opts.enableThreshold,
    });
    kind = 'ontology-proposal';
  }

  const output = opts.output ? path.resolve(opts.output) : defaultOutput(opts, kind);
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `${JSON.stringify(result, null, 2)}\n`, 'utf8');
  console.log(`Wrote proposed ontology for human review: ${output}`);
}

main().catch(error => {
  console.error(`ERROR: ${error.stack || error.message}`);
  process.exitCode = 1;
});
