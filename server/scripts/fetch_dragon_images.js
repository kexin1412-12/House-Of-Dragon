#!/usr/bin/env node
/**
 * Fetch show-configured entity images from a MediaWiki-compatible source.
 * The historical filename remains for compatibility, but the script itself
 * does not assume a show or entity type.
 *
 * Usage: node scripts/fetch_dragon_images.js --show <show_id> [--only id1,id2]
 */
const fs = require('fs');
const path = require('path');
const https = require('https');
const kbPaths = require('../lib/kb-paths');
const { loadShowProfile } = require('../prompts/prompt-compiler');

const SERVER_DIR = path.join(__dirname, '..');
const UA = 'video-kb-entity-images/1.0 (configured source)';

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

function printHelp() {
  console.log('Usage: node scripts/fetch_dragon_images.js --show <show_id> [--only id1,id2]');
}

function loadConfig(showId) {
  const profile = loadShowProfile(showId);
  if (!profile.asset_imports) throw new Error(`Show Profile has no asset_imports: ${showId}`);
  const showDir = path.resolve(kbPaths.showDir(showId));
  const manifestPath = path.resolve(showDir, profile.asset_imports);
  if (!manifestPath.startsWith(`${showDir}${path.sep}`)) throw new Error('asset_imports escapes show directory');
  const config = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).entity_images;
  if (!config?.api || !Array.isArray(config.entities)) throw new Error('No valid entity_images configuration');
  const outputDirectory = path.resolve(SERVER_DIR, config.output_directory || `kb/shows/${showId}/entity_refs`);
  if (!outputDirectory.startsWith(`${path.resolve(SERVER_DIR)}${path.sep}`)) throw new Error('Output escapes server directory');
  return { ...config, outputDirectory };
}

function fetchJson(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': UA } }, response => {
      let body = '';
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => { try { resolve(JSON.parse(body)); } catch (error) { reject(error); } });
    }).on('error', reject);
  });
}

function fetchBuffer(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': UA } }, response => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode) && response.headers.location) {
        response.resume();
        return resolve(fetchBuffer(response.headers.location));
      }
      if (response.statusCode !== 200) return reject(new Error(`HTTP ${response.statusCode}`));
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => resolve(Buffer.concat(chunks)));
    }).on('error', reject);
  });
}

async function main() {
  const opts = parseArgs(process.argv);
  if (opts.help) return printHelp();
  if (!opts.showId) throw new Error('--show <show_id> is required; there is no global show default');
  const config = loadConfig(opts.showId);
  fs.mkdirSync(config.outputDirectory, { recursive: true });
  for (const entity of config.entities) {
    if (opts.only && !opts.only.has(entity.id)) continue;
    try {
      const apiUrl = new URL(config.api);
      for (const [key, value] of Object.entries({ action: 'query', prop: 'pageimages', titles: entity.page, piprop: 'original', format: 'json' })) {
        apiUrl.searchParams.set(key, value);
      }
      const data = await fetchJson(apiUrl);
      const source = Object.values(data?.query?.pages || {})[0]?.original?.source;
      if (!source) { console.log(`${entity.id}: no page image found`); continue; }
      const extension = (source.split('?')[0].match(/\.(jpg|jpeg|png|webp|gif)$/i) || [, 'png'])[1].toLowerCase();
      const outputFile = path.join(config.outputDirectory, `${entity.id}.${extension}`);
      const buffer = await fetchBuffer(source);
      fs.writeFileSync(outputFile, buffer);
      console.log(`${entity.id} (${buffer.length}B) -> ${path.relative(process.cwd(), outputFile)}`);
    } catch (error) {
      console.log(`${entity.id}: ${error.message}`);
    }
  }
}

main().catch(error => { console.error(`ERROR: ${error.message}`); process.exitCode = 1; });
