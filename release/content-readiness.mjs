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

/**
 * For a build that will not publish (Pre-Prod): every file the content needs is either served by
 * production already, or is in object storage with the committed checksum, ready for Promote.
 */
export async function verifyPublishable({ sourceRoot, publicUrl, assetsOrigin = ASSETS_ORIGIN, fetchImpl = fetch }) {
  const { slices, movements } = await loadSource(sourceRoot);
  const base = new URL(publicUrl);
  const prod = await liveCatalog(base, fetchImpl);
  const { issues, uploads } = requiredContent(prod, slices, movements);
  const manifest = await readFile(resolve(sourceRoot, 'content/uploads/SHA256SUMS'), 'utf8');
  const sums = new Map(manifest.split('\n').filter(Boolean).map(line => {
    const match = /^([0-9a-f]{64})  ([A-Za-z0-9][A-Za-z0-9._\/-]*)$/.exec(line);
    if (!match || match[2].includes('..')) throw new Error(`Malformed SHA256SUMS line: ${line}`);
    return [`/uploads/${match[2]}`, match[1]];
  }));
  const pending = [];
  await eachOf([...new Set([...uploads, ...sums.keys()])].sort(), 4, async path => {
    if ((await served(base, path, fetchImpl)).ok) return;
    if (!sums.has(path)) throw new Error(`${path} is not live and not listed in SHA256SUMS, so it cannot be published`);
    const stored = await fetchImpl(`${assetsOrigin}${path}`, { signal: AbortSignal.timeout(120000) });
    if (!stored.ok) throw new Error(`${path} is not live and not in object storage (HTTP ${stored.status}). Upload it first.`);
    const digest = createHash('sha256').update(Buffer.from(await stored.arrayBuffer())).digest('hex');
    if (digest !== sums.get(path)) throw new Error(`${path} in object storage differs from SHA256SUMS`);
    pending.push(path);
  });
  return { revision: prod.appStateRevision, mismatches: issues.length, pending: pending.sort() };
}

/** True when the publisher itself would write nothing: its own merge of this content is a no-op. */
export async function isPublished({ sourceRoot, publicUrl, fetchImpl = fetch }) {
  const { slices, movements } = await loadSource(sourceRoot);
  const prod = await liveCatalog(new URL(publicUrl), fetchImpl);
  const { issues, uploads } = requiredContent(prod, slices, movements);
  if (issues.length) return false;
  const base = new URL(publicUrl);
  let missing = false;
  await eachOf(uploads, 6, async path => { if (!(await served(base, path, fetchImpl)).ok) missing = true; });
  if (missing) return false;
  const work = await mkdtemp(join(tmpdir(), 'chessalive-merge-'));
  try {
    const catalog = join(work, 'prod.json');
    const inventory = join(work, 'inventory.txt');
    await writeFile(catalog, JSON.stringify(prod));
    await writeFile(inventory, uploads.map(path => path.replace(/^\/uploads\//, '')).join('\n'));
    await promisify(execFile)(process.execPath,
      [resolve(sourceRoot, 'scripts/content/merge-catalog.mjs'), catalog, inventory, join(work, 'merged.json')],
      { env: { ...process.env, CA_ROOT: resolve(sourceRoot) }, maxBuffer: 16 * 1024 * 1024 });
    return false; // exit 0: the merge would change the live catalog
  } catch (error) {
    if (error.code === 3) return true;
    throw error;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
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
      await promisify(execFile)(process.execPath, [resolve(sourceRoot, 'scripts/content/verify.mjs')], { maxBuffer: 16 * 1024 * 1024 });
      const result = await verifyPublishable(options);
      console.log(result.mismatches || result.pending.length
        ? `Content is ready to publish: ${result.pending.length} new files in storage, ${result.mismatches} catalog entries change at Promote. Pre-Prod still shows the current pieces.`
        : `Content readiness passed: revision ${result.revision} already live`);
    } else {
      const result = await verifyContent(options);
      console.log(`Content readiness passed: revision ${result.revision}, ${result.worlds} worlds, ${result.models} required models publicly available`);
    }
  } catch (error) {
    console.error(error.stderr || error.message);
    process.exitCode = 1;
  }
}
