#!/usr/bin/env node
/**
 * CLI: read a query-index.json feed of used equipment and ingest it into the
 * Helix Product Bus.
 *
 *   node index.js --dry-run            # preview mapped output, no API calls
 *   node index.js                      # live ingest (requires credentials)
 *
 * Flags:
 *   --dry-run            Map + print output, write dry-run-output.json, no API calls
 *   --source <url|file>  Override source feed (URL or local JSON file)
 *   --source-prefix <p>  Leading source path segment to replace (default /used-equipment)
 *   --target-prefix <p>  Replacement Product Bus path prefix (default /used)
 *   --limit <n>          Only process the first n rows
 *   --batch-size <n>     Products per bulk request (max 50)
 *   --concurrency <n>    Concurrent requests in flight (default 2)
 *   --delay <ms>         Min delay between dispatching requests (default 250)
 *   --out <file>         Where to write dry-run output (default dry-run-output.json)
 */

import { readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { mapRows } from './src/mapper.js';
import { ProductBusClient, chunk } from './src/client.js';

/** Minimal .env loader (no dependency). */
async function loadEnv() {
  if (!existsSync('.env')) return;
  const text = await readFile('.env', 'utf8');
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const value = trimmed.slice(eq + 1).trim();
    if (!(key in process.env)) process.env[key] = value;
  }
}

/** Parse CLI flags into an object. */
function parseArgs(argv) {
  const args = { dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    switch (a) {
      case '--dry-run': args.dryRun = true; break;
      case '--source': args.source = argv[++i]; break;
      case '--source-prefix': args.sourcePrefix = argv[++i]; break;
      case '--target-prefix': args.targetPrefix = argv[++i]; break;
      case '--limit': args.limit = Number(argv[++i]); break;
      case '--batch-size': args.batchSize = Number(argv[++i]); break;
      case '--concurrency': args.concurrency = Number(argv[++i]); break;
      case '--delay': args.delayMs = Number(argv[++i]); break;
      case '--out': args.out = argv[++i]; break;
      case '--help': case '-h': args.help = true; break;
      default:
        console.warn(`Unknown argument: ${a}`);
    }
  }
  return args;
}

/** Load source rows from a URL or a local file. */
async function loadSource(source) {
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source);
    if (!res.ok) throw new Error(`Failed to fetch source: ${res.status} ${res.statusText}`);
    return res.json();
  }
  const text = await readFile(source, 'utf8');
  return JSON.parse(text);
}

const HELP = `wheelercat-productbus-ingest

Usage:
  node index.js --dry-run          Preview mapped Product Bus entries (no API calls)
  node index.js                    Live ingest into the Product Bus

See --help output header in index.js for all flags.`;

async function main() {
  await loadEnv();
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    console.log(HELP);
    return;
  }

  const source = args.source
    || process.env.SOURCE_URL
    || 'https://main--wheelercat--aemsites.aem.live/used-equipment/query-index.json';
  const sourcePrefix = args.sourcePrefix || process.env.SOURCE_PREFIX || '/used-equipment';
  const targetPrefix = args.targetPrefix || process.env.TARGET_PREFIX || '/used';

  console.log(`Source:      ${source}`);
  console.log(`Path remap:  ${sourcePrefix} -> ${targetPrefix}`);
  console.log(`Mode:        ${args.dryRun ? 'DRY RUN (no API calls)' : 'LIVE'}`);

  const feed = await loadSource(source);
  let rows = Array.isArray(feed) ? feed : feed.data;
  if (!Array.isArray(rows)) throw new Error('Source feed has no "data" array');
  if (Number.isFinite(args.limit)) rows = rows.slice(0, args.limit);

  const mapped = mapRows(rows, { sourcePrefix, targetPrefix });

  // Drop non-product rows: the section root ("/used") and category landing
  // pages ("/used/air-compressors"). Real products live under a category, so
  // they always have at least one derived category segment.
  const entries = mapped.filter((e) => Array.isArray(e.custom.categories) && e.custom.categories.length >= 1);
  const skipped = mapped.length - entries.length;
  if (skipped > 0) {
    console.log(`Skipped ${skipped} non-product row(s) (section root / category landing pages).`);
  }
  console.log(`Mapped ${entries.length} product(s).`);

  // Warn on duplicate SKUs / paths (paths must be unique).
  const seen = new Map();
  for (const e of entries) {
    seen.set(e.path, (seen.get(e.path) || 0) + 1);
  }
  const dupes = [...seen.entries()].filter(([, n]) => n > 1);
  if (dupes.length) {
    console.warn(`WARNING: ${dupes.length} duplicate path(s) detected:`);
    for (const [p, n] of dupes) console.warn(`  ${p} (x${n})`);
  }

  const batchSize = args.batchSize || 50;
  const batches = chunk(entries, batchSize);

  if (args.dryRun) {
    const outFile = args.out || 'dry-run-output.json';
    await writeFile(outFile, JSON.stringify(entries, null, 2));
    console.log('\n--- Sample entry (first product) ---');
    console.log(JSON.stringify(entries[0], null, 2));
    console.log(`\nWould send ${entries.length} product(s) in ${batches.length} batch(es) of up to ${Math.min(batchSize, 50)}.`);
    console.log(`Full mapped output written to ${outFile}`);
    return;
  }

  // Live mode — require credentials.
  const client = new ProductBusClient({
    baseUrl: process.env.PRODUCT_BUS_BASE_URL || 'https://api.adobecommerce.live',
    org: process.env.PRODUCT_BUS_ORG,
    site: process.env.PRODUCT_BUS_SITE,
    apiKey: process.env.PRODUCT_BUS_API_KEY,
    batchSize,
    concurrency: Number.isFinite(args.concurrency) ? args.concurrency : 2,
    delayMs: Number.isFinite(args.delayMs) ? args.delayMs : 250,
  });

  console.log(`Sending ${entries.length} product(s) in ${batches.length} batch(es)...\n`);

  const { ok, failed, results } = await client.ingest(entries, (evt) => {
    const label = evt.success ? 'OK ' : 'ERR';
    console.log(`[${label}] batch ${evt.batch}/${batches.length} (${evt.size} items) -> ${evt.status}`);
    if (!evt.success) {
      console.log(`      ${JSON.stringify(evt.body)}`);
    }
  });

  console.log(`\nDone. ${ok} succeeded, ${failed} failed.`);
  if (failed > 0) {
    const failedBatches = results.filter((r) => !r.success).map((r) => r.batch);
    console.error(`Failed batches: ${failedBatches.join(', ')}`);
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal:', err.message);
  process.exitCode = 1;
});
