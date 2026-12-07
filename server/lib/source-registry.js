const fs = require('fs');
const kbPaths = require('./kb-paths');

const CANON_LAYERS = Object.freeze([
  'screen_canon',
  'production_canon',
  'source_canon',
  'community',
]);

const DEFAULT_SOURCE_POLICY = Object.freeze({
  official_only: true,
  default_canon_layers: ['screen_canon', 'production_canon'],
  canon_layers: {
    screen_canon: { enabled: true, required: true },
    production_canon: { enabled: true, required: false },
    source_canon: { enabled: false, required: false, forbidden: true },
    community: { enabled: false, required: false, forbidden: true },
  },
  allowed_authority_classes: [
    'screen_content', 'official_show_site', 'official_network', 'official_studio', 'official_publisher',
  ],
});

function unique(values) {
  return [...new Set((Array.isArray(values) ? values : []).filter(Boolean).map(String))];
}

function normalizeSourcePolicy(value = {}) {
  const configuredLayers = value.canon_layers || {};
  const canonLayers = {};
  for (const layer of CANON_LAYERS) {
    canonLayers[layer] = {
      ...DEFAULT_SOURCE_POLICY.canon_layers[layer],
      ...(configuredLayers[layer] || {}),
    };
  }
  // Original-work and community material are outside the production knowledge
  // boundary. A bad show profile cannot enable either layer.
  canonLayers.source_canon.enabled = false;
  canonLayers.source_canon.required = false;
  canonLayers.source_canon.forbidden = true;
  canonLayers.community.enabled = false;
  canonLayers.community.required = false;
  canonLayers.community.forbidden = true;
  return {
    official_only: value.official_only !== false,
    default_canon_layers: unique(value.default_canon_layers || DEFAULT_SOURCE_POLICY.default_canon_layers),
    canon_layers: canonLayers,
    allowed_authority_classes: unique(
      value.allowed_authority_classes || DEFAULT_SOURCE_POLICY.allowed_authority_classes,
    ),
  };
}

function resolveSourcePolicy(profile = {}) {
  const configured = normalizeSourcePolicy(profile.knowledge_sources || {});
  const active = new Set();
  for (const layer of configured.default_canon_layers) {
    const rule = configured.canon_layers[layer];
    if (rule?.enabled !== false && rule?.forbidden !== true) active.add(layer);
  }

  return {
    ...configured,
    active_canon_layers: [...active],
    forbidden_canon_layers: CANON_LAYERS.filter(layer => configured.canon_layers[layer]?.forbidden),
  };
}

function inferCanonLayer(chunk = {}) {
  if (chunk.canon_layer) return chunk.canon_layer;
  if (chunk.source_type === 'wiki' || chunk.source_type === 'fandom') return 'community';
  if (chunk.source_type === 'source_material') return 'source_canon';
  if (chunk.source_type === 'official_site' || chunk.source_type === 'production_note') return 'production_canon';
  // Existing internal scene/character/recap chunks predate canon_layer. They are
  // derived from the uploaded episode and remain backward compatible.
  return 'screen_canon';
}

function isChunkAllowed(chunk, policy) {
  const resolved = policy?.active_canon_layers ? policy : resolveSourcePolicy({}, policy || {});
  const layer = inferCanonLayer(chunk);
  if (!resolved.active_canon_layers.includes(layer)) return false;
  if (!resolved.official_only || layer === 'screen_canon') return true;
  const authority = chunk.authority_class || (layer === 'screen_canon' ? 'screen_content' : null);
  return Boolean(authority && resolved.allowed_authority_classes.includes(authority));
}

function filterBySourcePolicy(chunks, policy) {
  return (chunks || []).filter(chunk => isChunkAllowed(chunk, policy));
}

function loadSourceRegistry(showId) {
  if (!showId) return { schema_version: 1, show_id: 'unknown-show', sources: [] };
  const filePath = kbPaths.sourceRegistry(showId);
  if (!fs.existsSync(filePath)) return { schema_version: 1, show_id: showId, sources: [] };
  const registry = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (registry.show_id && registry.show_id !== showId) {
    throw new Error(`Source registry show_id mismatch: expected ${showId}, got ${registry.show_id}`);
  }
  for (const source of registry.sources || []) {
    if (!CANON_LAYERS.includes(source.canon_layer)) {
      throw new Error(`Unsupported canon_layer for source ${source.source_id || '<unknown>'}`);
    }
    if (source.canon_layer === 'source_canon') {
      throw new Error(`source_canon is not accepted by this project: ${source.source_id || '<unknown>'}`);
    }
  }
  return registry;
}

module.exports = {
  CANON_LAYERS,
  DEFAULT_SOURCE_POLICY,
  normalizeSourcePolicy,
  resolveSourcePolicy,
  inferCanonLayer,
  isChunkAllowed,
  filterBySourcePolicy,
  loadSourceRegistry,
};
