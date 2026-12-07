#!/usr/bin/env node
/**
 * Pre-renders the deep-reading character profiles that the relationship-graph
 * sidebar shows.
 *
 *   node server/scripts/build-character-profiles.js
 *
 * Reads:
 *   - client/public/relationship-graph/_family-tree.json   (which characters)
 *   - server/kb/house_of_dragon_05.json                    (scene fact)
 *   - server/kb/characters/house-of-the-dragon.json        (state + relationships)
 *   - server/references/wiki-gameofthrones.knowledge.json  (house lore)
 *
 * Calls the LLM once per character (Gemini Flash via task=character_profile)
 * and writes the result to:
 *
 *   client/public/relationship-graph/_profiles-house_of_dragon_05.json
 *
 * The frontend reads that static file first; it only falls back to the live
 * /api/agent/character/profile endpoint if the static file is missing.
 *
 * Re-run when the character DB, scene KB, or the LLM prompt changes.
 *
 * Spoiler safety: we use the same end-of-season cursor (S01E10) as
 * build-graph-snapshots.js, since the demo video is a full-season recap.
 * The LLM prompt still bans events past the cursor — at S01E10 that means
 * the entire first season is fair game but nothing from book ch. that
 * follow Lucerys's death.
 */

require('dotenv').config({ override: true });
const fs = require('fs');
const path = require('path');
const charactersLib = require('../lib/characters');
const ai = require('../lib/ai');
const kbPaths = require('../lib/kb-paths');
const { compilePrompt } = require('../prompts/prompt-compiler');

const SHOW_ID = 'house-of-the-dragon';
const VIDEO_ID = 'house_of_dragon_05';
const CURSOR = 'S01E10';

const SERVER_DIR = path.join(__dirname, '..');
const KB_PATH = kbPaths.sceneKb(VIDEO_ID);
const WIKI_PATH = path.join(SERVER_DIR, 'references', 'wiki-gameofthrones.knowledge.json');

const CLIENT_PUBLIC = path.join(SERVER_DIR, '..', 'client', 'public');
const TREE_PATH = path.join(CLIENT_PUBLIC, 'relationship-graph', '_family-tree.json');
const OUT_PATH = path.join(CLIENT_PUBLIC, 'relationship-graph', `_profiles-${VIDEO_ID}.json`);

// ─── Helpers (mirroring the live endpoint) ───────────────────────────
function loadJson(p) {
  if (!fs.existsSync(p)) return null;
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

function buildSystemPrompt(cursor) {
  const compiled = compilePrompt({
    task: 'character_profile',
    showId: SHOW_ID,
    season: 1,
    episode: cursor,
    cursor,
  }).system;
  return `${compiled}

输出严格 JSON，字段固定为 headline、analysis、arc_so_far、book_note。headline 不超过 30 字；analysis 为 120-200 字；arc_so_far 按时间顺序给 3-5 条真实节点；book_note 无可靠资料时返回 null。`;
}

function parseProfileJson(txt) {
  try {
    const m = txt.match(/\{[\s\S]*\}/);
    return m ? JSON.parse(m[0]) : null;
  } catch { return null; }
}

async function buildOneProfile({ characterId, db, kb, cursor, wiki }) {
  const safe = charactersLib.lookupCharacter(db, characterId, cursor);
  if (!safe) return null;

  const ch = (db.characters || []).find(c => c.character_id === characterId);
  const pastStates = (ch?.state_timeline || []).filter(s => !s.from || s.from <= cursor);
  const arcRaw = pastStates.map(s => ({
    from: s.from, to: s.to,
    title: s.title_zh || s.title_en || null,
    role: s.political_role_zh || null,
    summary: s.safe_summary_zh || null,
  }));

  const allRels = charactersLib.lookupRelationships(db, characterId, cursor);
  const relsWithNames = allRels.map(r => {
    const other = charactersLib.findCharacter(db, r.with);
    return {
      ...r,
      with_name: other?.display_name_zh || other?.canonical_name || r.with,
    };
  }).sort((a, b) => Math.abs(b.intensity_delta || 0) - Math.abs(a.intensity_delta || 0));
  const topRels = relsWithNames.slice(0, 4);

  // No specific scene at this cursor — recap-mode, take the most recent fact
  const lastScene = (kb?.scenes || []).filter(s => s.plot?.fact).slice(-1)[0];
  const recentFact = lastScene?.plot?.fact || null;

  let houseLore = null;
  if (wiki && safe.house) {
    const points = (wiki.knowledge_points || []).filter(p =>
      p.title?.includes(safe.house) || p.source_entity === `House ${safe.house}`
    );
    if (points.length) {
      houseLore = points.slice(0, 2).map(p => p.summary).filter(Boolean).join(' ');
    }
  }

  const fallback = {
    character_id: characterId,
    display_name: safe.display_name,
    headline: safe.short_identity || safe.current?.title || '',
    analysis: safe.current?.summary || '',
    arc_so_far: arcRaw.map(a => a.summary).filter(Boolean).slice(0, 5),
    book_note: null,
    cursor_used: cursor,
    source: 'fallback_no_llm',
  };

  if (!ai.isAvailable('character_profile')) {
    return fallback;
  }

  const system = buildSystemPrompt(cursor);
  const userPayload = {
    cursor_used: cursor,
    character: {
      display_name: safe.display_name,
      canonical_name: safe.canonical_name,
      short_identity: safe.short_identity,
      house: safe.house,
      tags: safe.tags,
      current: safe.current,
    },
    past_states: arcRaw,
    relationships_top: topRels.map(r => ({
      with: r.with_name,
      relation: r.relation,
      kind: r.relation_kind,
      summary: r.summary,
    })),
    recent_event: recentFact ? { fact: recentFact } : null,
    house_lore: houseLore,
  };

  try {
    const result = await ai.chat({
      task: 'character_profile',
      system,
      messages: [{
        role: 'user',
        content: '以下是该角色的安全数据（cursor-filtered），请写档案：\n\n' +
          JSON.stringify(userPayload, null, 2),
      }],
      maxTokens: 900,
      temperature: 0.55,
    });
    const parsed = parseProfileJson(String(result?.text || ''));
    if (!parsed) return { ...fallback, source: 'fallback_parse_fail' };
    return {
      character_id: characterId,
      display_name: safe.display_name,
      headline: parsed.headline || fallback.headline,
      analysis: parsed.analysis || fallback.analysis,
      arc_so_far: Array.isArray(parsed.arc_so_far) ? parsed.arc_so_far.slice(0, 5) : fallback.arc_so_far,
      book_note: parsed.book_note || null,
      cursor_used: cursor,
      source: 'llm',
    };
  } catch (err) {
    console.warn(`[${characterId}] LLM error: ${err.message}`);
    return { ...fallback, source: 'fallback_error', error: err.message };
  }
}

// ─── Main ────────────────────────────────────────────────────────────
async function main() {
  const tree = loadJson(TREE_PATH);
  if (!tree) { console.error(`[err] tree not found at ${TREE_PATH}`); process.exit(1); }
  const db = charactersLib.loadCharacterDb(SHOW_ID);
  if (!db) { console.error(`[err] character db not loadable for ${SHOW_ID}`); process.exit(1); }
  const kb = loadJson(KB_PATH);
  const wiki = loadJson(WIKI_PATH);

  console.log(`[build] characters=${tree.characters.length} cursor=${CURSOR} ai=${ai.isAvailable('character_profile') ? 'on' : 'off (will use fallback)'}`);

  const profiles = {};
  for (const c of tree.characters) {
    if (!c.character_id) continue;
    process.stdout.write(`  · ${c.character_id} ... `);
    const t0 = Date.now();
    const p = await buildOneProfile({
      characterId: c.character_id,
      db, kb, cursor: CURSOR, wiki,
    });
    if (p) {
      profiles[c.character_id] = p;
      console.log(`${p.source} (${Date.now() - t0}ms)`);
    } else {
      console.log('skipped (not in db)');
    }
  }

  const out = {
    video_id: VIDEO_ID,
    cursor_used: CURSOR,
    generated_at: new Date().toISOString(),
    profiles,
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(out, null, 2));
  console.log(`[ok] wrote ${OUT_PATH}  (${Object.keys(profiles).length} profiles)`);
}

main().catch(err => { console.error('[fatal]', err); process.exit(1); });
