#!/usr/bin/env node
// Usage: node scripts/build_retrieval_index.js <showId> [videoId ...]
// Full rebuild if no existing index; otherwise incremental sync by id+content_hash.
const fs = require('fs');
const path = require('path');
const kbPaths = require('../lib/kb-paths');
const {
  chunkScenes, chunkCharacters, chunkLore, chunkRecap, chunkNarrative, timeCharacterChunks, overlaySceneFloors,
} = require('../lib/retrieval/chunkers');
const { epToNum } = require('../lib/retrieval/temporal-filter');
const { syncIndex, embedMissing } = require('../lib/retrieval/index-builder');
const { EMBEDDING_MODEL } = require('../lib/retrieval/vector-store');

function readJson(p) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

// Narrative chunks for one episode; [] when the episode has no narrative.json.
function gatherNarrativeChunks(vid, charDb) {
  const p = kbPaths.narrativeKb(vid);
  if (!fs.existsSync(p)) return [];
  return chunkNarrative(readJson(p), readJson(kbPaths.sceneKb(vid)), charDb);
}

// episode -> { sceneKb, floors } for the processed videos, used to time same-episode character
// chunks (timeCharacterChunks). A video whose scene KB has no single valid episode is skipped;
// if two videos claim the same episode, the first one wins.
function gatherEpisodeTimes(videoIds, charDb) {
  const out = new Map();
  for (const vid of videoIds) {
    const sceneKb = readJson(kbPaths.sceneKb(vid));
    const ep = sceneKb.episode;
    if (epToNum(ep) == null || out.has(ep)) continue;
    const np = kbPaths.narrativeKb(vid);
    const floors = fs.existsSync(np) ? overlaySceneFloors(readJson(np), charDb) : new Map();
    out.set(ep, { sceneKb, floors });
  }
  return out;
}

async function main() {
  const [showId, ...videoIds] = process.argv.slice(2);
  if (!showId) { console.error('args: <showId> [videoId ...]'); process.exit(1); }
  const SERVER = path.join(__dirname, '..');
  const fresh = [];

  for (const vid of videoIds) {
    const kb = readJson(kbPaths.sceneKb(vid));
    fresh.push(...chunkScenes(kb));
  }
  const charPath = kbPaths.charactersDb(showId);
  const charDb = fs.existsSync(charPath) ? readJson(charPath) : null;
  for (const vid of videoIds) fresh.push(...gatherNarrativeChunks(vid, charDb));
  if (charDb) {
    const charChunks = chunkCharacters(charDb, { show_id: showId, video_id: null, season: 1 });
    fresh.push(...timeCharacterChunks(charChunks, gatherEpisodeTimes(videoIds, charDb)));
  }
  const refsDir = path.join(SERVER, 'references');
  for (const f of fs.readdirSync(refsDir)) {
    if (f.startsWith('wiki-') && f.endsWith('.knowledge.json')) {
      fresh.push(...chunkLore(readJson(path.join(refsDir, f)), { show_id: showId, video_id: null, season: 1 }));
    }
  }
  const taggedRecap = kbPaths.vectors(showId).replace('.vectors.json', '.recap-tagged.json');
  if (fs.existsSync(taggedRecap)) {
    fresh.push(...chunkRecap(readJson(taggedRecap), { show_id: showId, video_id: null, season: 1 }));
  }

  const outDir = path.dirname(kbPaths.vectors(showId));
  fs.mkdirSync(outDir, { recursive: true });
  const outPath = kbPaths.vectors(showId);
  const existing = fs.existsSync(outPath) ? readJson(outPath) : [];

  const { merged, added, updated, deleted } = syncIndex(existing, fresh);

  const { createOpenAIClient } = require('../lib/ai/openai-client');
  const client = createOpenAIClient();
  const embedBatchFn = async (texts) => {
    const response = await client.embeddings.create({ model: EMBEDDING_MODEL, input: texts });
    return response.data.sort((a, b) => a.index - b.index).map(item => item.embedding);
  };
  await embedMissing(merged, { embedBatchFn, batchSize: 64 });

  fs.writeFileSync(outPath, JSON.stringify(merged));
  console.error(`index: +${added.length} ~${updated.length} -${deleted.length}, total ${merged.length} → ${outPath}`);
}
if (require.main === module) main();
module.exports = { gatherNarrativeChunks, gatherEpisodeTimes };
