// A code release must never advertise motions whose content was not published.
// This gate is read-only; publishing remains a separate, guarded operation.
import { readFile, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';

export function requiredContent(prod, slices, movements = []) {
  const issues = [];
  const uploads = new Set();
  const index = key => new Map((prod[key] ?? []).map(record => [record.id, record]));
  const clips = index('animationClips');
  const pieces = index('pieceSets');
  const animations = index('animationSets');
  const liveMovements = index('movementSets');
  for (const expected of movements) {
    const actual = liveMovements.get(expected.id);
    if (!actual || actual.name !== expected.name || actual.ceremonies?.checkmate?.story !== expected.ceremonies?.checkmate?.story)
      issues.push(`celebration ${expected.id}: required movement type not published`);
  }
  const requirePath = value => {
    if (typeof value === 'string' && value.startsWith('/uploads/')) uploads.add(value);
  };
  for (const slice of slices) {
    for (const expected of slice.animationClips ?? []) {
      const actual = clips.get(expected.id);
      if (!actual || actual.name !== expected.name || actual.sourceGlbPath !== expected.sourceGlbPath)
        issues.push(`clip ${expected.id}: required motion/body not published`);
      requirePath(expected.sourceGlbPath);
    }
    for (const expected of slice.pieceSets ?? []) {
      const actual = pieces.get(expected.id);
      for (const [piece, body] of Object.entries(expected.pieces ?? {})) {
        if (!actual || actual.pieces?.[piece]?.glbPath !== body.glbPath)
          issues.push(`piece ${expected.id}/${piece}: required body not published`);
        requirePath(body.glbPath);
      }
    }
    for (const expected of slice.animationSets ?? []) {
      const actual = animations.get(expected.id);
      if (!actual) issues.push(`animation set ${expected.id}: not published`);
      for (const [piece, roles] of Object.entries(expected.ceremonies?.clipRolesByPiece ?? {}))
        for (const [role, id] of Object.entries(roles))
          if (actual?.ceremonies?.clipRolesByPiece?.[piece]?.[role] !== id)
            issues.push(`cast ${expected.id}/${piece}/${role}: required binding not published`);
    }
  }
  return { issues, uploads: [...uploads].sort() };
}

const ASSETS_ORIGIN = 'https://objectstorage.ap-mumbai-1.oraclecloud.com/n/bmt2adcjgo0u/b/chessalive-assets/o';

async function loadSource(sourceRoot) {
  const config = JSON.parse(await readFile(resolve(sourceRoot, 'content/catalog.config.json'), 'utf8'));
  if (!Array.isArray(config.sets) || !config.sets.length) throw new Error('Content config has no owned sets');
  const slices = await Promise.all(config.sets.map(async entry => {
    if (!/^[a-zA-Z0-9_-]+$/.test(entry.animationSetId)) throw new Error('Invalid animation set id');
    return JSON.parse(await readFile(resolve(sourceRoot, 'content/catalog', `${entry.animationSetId}.json`), 'utf8'));
  }));
  const movements = await Promise.all((config.movementSetIds ?? []).map(async id => {
    if (!/^movement-set-[a-z0-9-]+$/.test(id)) throw new Error('Invalid movement set id');
    return JSON.parse(await readFile(resolve(sourceRoot, 'content/movement-sets', `${id}.json`), 'utf8'));
  }));
  return { slices, movements };
}

async function liveCatalog(base, fetchImpl) {
  const response = await fetchImpl(new URL('/catalog/state', base), {
    headers: { 'Cache-Control': 'no-cache' }, signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Public catalog returned HTTP ${response.status}`);
  const prod = await response.json();
  if (!Array.isArray(prod.animationClips) || !Array.isArray(prod.pieceSets) || !Array.isArray(prod.animationSets))
    throw new Error('Public catalog is not a complete catalog document');
  return prod;
}

async function served(base, path, fetchImpl) {
  const asset = await fetchImpl(new URL(path, base), { method: 'HEAD', signal: AbortSignal.timeout(30000) });
  const type = asset.headers.get('content-type') ?? '';
  const ok = asset.ok && !type.includes('text/html') && Number(asset.headers.get('content-length')) > 0;
  return { ok, status: asset.status, type };
}

async function eachOf(items, limit, work) {
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) await work(items[next++]);
  }));
}

export async function verifyContent({ sourceRoot, publicUrl, fetchImpl = fetch }) {
  const { slices, movements } = await loadSource(sourceRoot);
  const base = new URL(publicUrl);
  const prod = await liveCatalog(base, fetchImpl);
  const { issues, uploads } = requiredContent(prod, slices, movements);
  if (issues.length) throw new Error(`Required content is not live (${issues.length} mismatches):\n${issues.slice(0, 12).join('\n')}\nPublish the reviewed content with content/publish-content.sh before releasing this code.`);
  await eachOf(uploads, 6, async path => {
    const { ok, status, type } = await served(base, path, fetchImpl);
    if (!ok) throw new Error(`Required model ${path} is unavailable (HTTP ${status}, ${type})`);
  });
  return { revision: prod.appStateRevision, worlds: slices.length, models: uploads.length };
}

/** Every /uploads path written anywhere in a document. */
const uploadsIn = document => new Set(JSON.stringify(document).match(/\/uploads\/[A-Za-z0-9][A-Za-z0-9._\/-]*/g) ?? []);

/**
 * Run the release's own gate and catalog merge, the ones the publisher runs, against production
 * as it will look once every file in `files` is installed. Returns the merge report, or null when
 * publishing would write nothing.
 */
async function plannedPublish(sourceRoot, prod, files) {
  const root = resolve(sourceRoot);
  const work = await mkdtemp(join(tmpdir(), 'chessalive-merge-'));
  const run = (script, ...args) => promisify(execFile)(process.execPath, [join(root, 'scripts/content', script), ...args],
    { cwd: root, maxBuffer: 16 * 1024 * 1024 });
  try {
    const catalog = join(work, 'prod.json');
    const inventory = join(work, 'inventory.txt');
    await writeFile(catalog, JSON.stringify(prod));
    await writeFile(inventory, [...new Set([...files, ...uploadsIn(prod)])]
      .map(path => path.replace(/^\/uploads\//, '')).sort().join('\n') + '\n');
    await run('verify.mjs', '--inventory', inventory);
    try {
      return (await run('merge-catalog.mjs', catalog, inventory, join(work, 'merged.json'))).stdout || 'catalog changes';
    } catch (error) {
      if (error.code === 3) return null;
      throw error;
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

async function sha256Of(response) {
  const hash = createHash('sha256');
  for await (const chunk of response.body) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * For a build that will not publish (Pre-Prod): everything Promote's publisher will insist on.
 * Every listed or referenced file is live with the committed bytes, or is in object storage with
 * them, and the release's own gate and merge accept the result. Live names never change bytes,
 * so names already proven are remembered in `verifiedFile`.
 */
export async function verifyPublishable({ sourceRoot, publicUrl, assetsOrigin = ASSETS_ORIGIN, verifiedFile, fetchImpl = fetch }) {
  const { slices } = await loadSource(sourceRoot);
  const base = new URL(publicUrl);
  const prod = await liveCatalog(base, fetchImpl);
  const manifest = await readFile(resolve(sourceRoot, 'content/uploads/SHA256SUMS'), 'utf8');
  const sums = new Map(manifest.split('\n').filter(Boolean).map(line => {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._\/-]*)$/.exec(line);
    if (!match || match[2].includes('..')) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    return [`/uploads/${match[2]}`, match[1]];
  }));
  let proven = new Set();
  if (verifiedFile) {
    try { proven = new Set(JSON.parse(await readFile(verifiedFile, 'utf8'))); } catch { /* first run */ }
  }
  const available = [];
  const pending = [];
  const slow = () => AbortSignal.timeout(180000);
  await eachOf([...new Set([...uploadsIn(slices), ...sums.keys()])].sort(), 4, async path => {
    const want = sums.get(path);
    if ((await served(base, path, fetchImpl)).ok) {
      if (want && !proven.has(`${want} ${path}`)) {
        const live = await fetchImpl(new URL(path, base), { signal: slow() });
        if (!live.ok) throw new Error(`Cannot read the live file ${path} (HTTP ${live.status})`);
        if (await sha256Of(live) !== want)
          throw new Error(`${path} is already live with other bytes. File names never change content; ship it under a new version.`);
        proven.add(`${want} ${path}`);
      }
      available.push(path);
      return;
    }
    if (!want) throw new Error(`${path} is not live and not listed in SHA256SUMS, so it cannot be published`);
    const stored = await fetchImpl(`${assetsOrigin}${path}`, { signal: slow() });
    if (!stored.ok) throw new Error(`${path} is not live and not in object storage (HTTP ${stored.status}). Upload it first.`);
    if (await sha256Of(stored) !== want) throw new Error(`${path} in object storage differs from SHA256SUMS`);
    pending.push(path);
    available.push(path);
  });
  if (verifiedFile) {
    try { await writeFile(verifiedFile, JSON.stringify([...proven].sort())); } catch { /* only a cache */ }
  }
  const plan = await plannedPublish(sourceRoot, prod, available);
  return { revision: prod.appStateRevision, pending: pending.sort(), plan };
}

/** True when the publisher itself would write nothing: files live and its merge a no-op. */
export async function isPublished({ sourceRoot, publicUrl, fetchImpl = fetch }) {
  const { slices } = await loadSource(sourceRoot);
  const base = new URL(publicUrl);
  const prod = await liveCatalog(base, fetchImpl);
  const paths = [...uploadsIn(slices)];
  let missing = false;
  await eachOf(paths, 6, async path => { if (!(await served(base, path, fetchImpl)).ok) missing = true; });
  if (missing) return false;
  return await plannedPublish(sourceRoot, prod, paths) === null;
}

if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
  try {
    const options = { sourceRoot: process.env.SOURCE_ROOT ?? '/opt/chessalive', publicUrl: process.env.PUBLIC_URL ?? 'https://chessalive.com' };
    if (process.env.CONTENT_NOOP_CHECK === 'yes') {
      if (!(await isPublished(options))) {
        console.log('The live catalog differs from this content');
        process.exitCode = 3;
      }
    } else if (process.env.CONTENT_PENDING_OK === 'yes') {
      const sourceRoot = resolve(options.sourceRoot);
      const result = await verifyPublishable({ ...options, sourceRoot, verifiedFile: process.env.CONTENT_VERIFIED_FILE });
      if (!result.plan && !result.pending.length) {
        console.log(`Content readiness passed: revision ${result.revision} already live`);
      } else {
        const lines = (result.plan ?? '').split('\n').filter(Boolean);
        const detail = lines.filter(line => line.startsWith('  '));
        console.log([...lines.filter(line => !line.startsWith('  ')), ...detail.slice(0, 20),
          ...(detail.length > 20 ? [`  … ${detail.length - 20} more`] : [])].join('\n'));
        console.log(`PROMOTE WILL PUBLISH: ${result.pending.length} new files, and the catalog changes above. Pre-Prod still shows the current pieces.`);
      }
    } else {
      const result = await verifyContent(options);
      console.log(`Content readiness passed: revision ${result.revision}, ${result.worlds} worlds, ${result.models} required models publicly available`);
    }
  } catch (error) {
    console.error(error.stderr || error.message);
    process.exitCode = 1;
  }
}
