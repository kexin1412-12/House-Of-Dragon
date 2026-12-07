#!/usr/bin/env node
/**
 * Download actor portraits and optional character stills for one configured show.
 * Character ids and actor versions come from that show's character DB; source
 * endpoints and page overrides come from its Show Profile asset manifest.
 *
 * Usage: node scripts/download_face_refs.js --show <show_id> [--only id1,id2]
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const charactersLib = require('../lib/characters');
const kbPaths = require('../lib/kb-paths');
const { loadShowProfile } = require('../prompts/prompt-compiler');

const UA = 'video-kb-face-refs/1.0 (configured source)';
const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

function parseArgs(argv) {
  const opts = { showId: null, only: null };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i] === '--show' && argv[i + 1]) opts.showId = argv[++i];
    else if (argv[i] === '--only' && argv[i + 1]) {
      opts.only = new Set(argv[++i].split(',').map(value => value.trim()).filter(Boolean));
    } else if (argv[i] === '-h' || argv[i] === '--help') opts.help = true;
  }
  return opts;
}

function loadFaceConfig(showId) {
  const profile = loadShowProfile(showId);
  if (!profile.asset_imports) throw new Error(`Show Profile has no asset_imports: ${showId}`);
  const showDir = path.resolve(kbPaths.showDir(showId));
  const manifestPath = path.resolve(showDir, profile.asset_imports);
  if (!manifestPath.startsWith(`${showDir}${path.sep}`)) throw new Error('asset_imports escapes show directory');
  const config = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).face_references;
  if (!config?.wikipedia_api) throw new Error('No face_references.wikipedia_api configured');
  return config;
}

function buildTargets(showId, config) {
  const db = charactersLib.loadCharacterDb(showId);
  return (db.characters || []).map(character => ({
    characterId: character.character_id,
    versions: (character.actor_versions || []).filter(version => version.actor_name).map(version => ({
      version: version.version || 'default',
      actor: version.actor_name,
      wikipedia: config.wikipedia_page_overrides?.[version.actor_name] || version.actor_name,
      fandomPage: config.fandom_pages?.[`${character.character_id}:${version.version || 'default'}`]
        || config.fandom_pages?.[character.character_id]
        || null,
    })),
  })).filter(target => target.characterId && target.versions.length > 0);
}

function getBuffer(url, redirects = 0) {
  return new Promise((resolve, reject) => {
    if (redirects > 5) return reject(new Error('too many redirects'));
    https.get(url, { headers: { 'User-Agent': UA } }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400 && response.headers.location) {
        response.resume();
        return resolve(getBuffer(new URL(response.headers.location, url).href, redirects + 1));
      }
      if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function getJson(url) {
  return JSON.parse((await getBuffer(url)).toString('utf8'));
}

async function wikipediaImage(api, pageTitle) {
  const url = new URL(api);
  for (const [key, value] of Object.entries({ action: 'query', titles: pageTitle, prop: 'pageimages', piprop: 'original', format: 'json', formatversion: '2' })) {
    url.searchParams.set(key, value);
  }
  const json = await getJson(url);
  const pages = json.query?.pages || [];
  return (Array.isArray(pages) ? pages[0] : Object.values(pages)[0])?.original?.source || null;
}

async function fandomImages(api, pageTitle, take = 4) {
  if (!api || !pageTitle) return [];
  const listUrl = new URL(api);
  for (const [key, value] of Object.entries({ action: 'parse', page: pageTitle, prop: 'images', format: 'json', formatversion: '2' })) {
    listUrl.searchParams.set(key, value);
  }
  const list = await getJson(listUrl);
  const files = (list.parse?.images || [])
    .filter(file => !/\.svg$/i.test(file) && !/sigil|banner|coat|emblem|logo/i.test(file))
    .slice(0, take);
  const images = [];
  for (const file of files) {
    const imageUrl = new URL(api);
    for (const [key, value] of Object.entries({ action: 'query', titles: `File:${file}`, prop: 'imageinfo', iiprop: 'url', format: 'json', formatversion: '2' })) {
      imageUrl.searchParams.set(key, value);
    }
    const json = await getJson(imageUrl);
    const pages = json.query?.pages || [];
    const source = (Array.isArray(pages) ? pages[0] : Object.values(pages)[0])?.imageinfo?.[0]?.url;
    if (source) images.push({ filename: file, url: source });
    await sleep(120);
  }
  return images;
}

function safeName(value) {
  return String(value).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 80);
}

async function processVersion(characterId, version, config) {
  const outputDirectory = kbPaths.faceRefsDir(characterId, version.version);
  fs.mkdirSync(outputDirectory, { recursive: true });
  let saved = 0;
  const portrait = await wikipediaImage(config.wikipedia_api, version.wikipedia);
  if (portrait) {
    const extension = (portrait.match(/\.(jpg|jpeg|png|webp)/i) || [, 'jpg'])[1].toLowerCase();
    const filename = `wp_${safeName(version.actor)}.${extension === 'webp' ? 'jpg' : extension}`;
    fs.writeFileSync(path.join(outputDirectory, filename), await getBuffer(portrait));
    saved++;
  }
  await sleep(300);
  for (const [index, image] of (await fandomImages(config.fandom_api, version.fandomPage)).entries()) {
    const extension = (image.filename.match(/\.(jpg|jpeg|png|webp)/i) || [, 'jpg'])[1].toLowerCase();
    const filename = `fd_${String(index + 1).padStart(2, '0')}_${safeName(image.filename).slice(0, 30)}.${extension === 'webp' ? 'jpg' : extension}`;
    const buffer = await getBuffer(image.url);
    if (buffer.length >= 5000) { fs.writeFileSync(path.join(outputDirectory, filename), buffer); saved++; }
    await sleep(200);
  }
  console.log(`${characterId}/${version.version}: saved ${saved}`);
  return saved;
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) return console.log('Usage: node scripts/download_face_refs.js --show <show_id> [--only id1,id2]');
  if (!opts.showId) throw new Error('--show <show_id> is required; there is no global show default');
  const config = loadFaceConfig(opts.showId);
  let total = 0;
  for (const target of buildTargets(opts.showId, config)) {
    if (opts.only && !opts.only.has(target.characterId)) continue;
    for (const version of target.versions) total += await processVersion(target.characterId, version, config);
  }
  console.log(`Complete: saved ${total} reference images`);
}

main().catch(error => { console.error(`ERROR: ${error.message}`); process.exitCode = 1; });
