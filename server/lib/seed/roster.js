// Character roster for one episode: only characters with an actor version active at that
// episode, plus subtitle aliases. Deliberately NO identity / state text: state_timeline entries
// that cover the episode describe its END ("已故符文谷夫人" for a character who dies in it),
// which would leak in-episode outcomes to the model.

function episodeOrdinal(code) {
  const m = /S(\d+)E(\d+)/i.exec(code || '');
  return m ? Number(m[1]) * 100 + Number(m[2]) : null;
}

function activeAt(range, ord) {
  const from = episodeOrdinal(range && range.from);
  const to = episodeOrdinal(range && range.to);
  return from != null && from <= ord && (to == null || to >= ord);
}

function buildRoster(charDb, { episode, aliases = {} } = {}) {
  const ord = episodeOrdinal(episode);
  if (ord == null) throw new Error(`buildRoster: bad episode code ${episode}`);
  const out = [];
  for (const c of charDb.characters || []) {
    const actor = (c.actor_versions || []).find(a => activeAt(a.active_range, ord));
    if (!actor) continue;
    out.push({
      id: c.character_id,
      name_zh: c.display_name_zh,
      name_en: c.canonical_name,
      actor: actor.actor_name,
      aliases: aliases[c.character_id] || [],
    });
  }
  const unknownAlias = Object.keys(aliases).filter(id => !out.some(r => r.id === id));
  if (unknownAlias.length) throw new Error(`buildRoster: aliases for characters not in roster: ${unknownAlias.join(', ')}`);
  return out;
}

function rosterText(roster) {
  return roster.map((r) => {
    const names = [r.name_zh, r.name_en, ...r.aliases].filter(Boolean).join(' / ');
    return `- ${r.id}：${names}；演员 ${r.actor}`;
  }).join('\n');
}

module.exports = { buildRoster, rosterText, episodeOrdinal };
