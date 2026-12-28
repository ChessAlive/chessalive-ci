import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm, readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { verifyPublishable } from './content-readiness.mjs';

const script = fileURLToPath(new URL('./promote-content.sh', import.meta.url));
const bytes = 'new model';
const sum = createHash('sha256').update(bytes).digest('hex');
const slice = {
  animationClips: [{ id: 'zap', name: 'RoyalZap', sourceGlbPath: '/uploads/king.v2.glb' }],
  pieceSets: [{ id: 'world', pieces: { wk: { glbPath: '/uploads/king.v2.glb' } } }],
  animationSets: [{ id: 'motions', ceremonies: { clipRolesByPiece: { wk: { strike: 'zap' } } } }],
};
const old = JSON.parse(JSON.stringify(slice).replaceAll('king.v2', 'king.v1'));

async function put(root, path, text) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), text);
}

async function source(t) {
  const root = await mkdtemp(join(tmpdir(), 'chessalive-promote-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await put(root, 'content/catalog.config.json', JSON.stringify({ sets: [{ animationSetId: 'motions' }] }));
  await put(root, 'content/catalog/motions.json', JSON.stringify(slice));
  await put(root, 'content/uploads/SHA256SUMS', `${sum}  king.v2.glb\n`);
  return root;
}

/** Production holds `live`; object storage answers with `stored`. */
const fetchFor = (live, stored) => async (url, options = {}) => {
  const href = String(url);
  if (href.startsWith('https://bucket.test/')) return stored === null ? new Response('', { status: 404 }) : new Response(stored);
  if (href.endsWith('/catalog/state')) return Response.json({ ...live, appStateRevision: 7 });
  return options.method === 'HEAD' && href.endsWith('king.v1.glb')
    ? new Response(null, { headers: { 'content-type': 'model/gltf-binary', 'content-length': '9' } })
    : new Response('', { status: 404 });
};
const publishable = (sourceRoot, stored) => verifyPublishable({
  sourceRoot, publicUrl: 'https://site.test', assetsOrigin: 'https://bucket.test', fetchImpl: fetchFor(old, stored),
});

test('Pre-Prod accepts unpublished content whose files are in storage with the committed checksum', async t => {
  assert.deepEqual(await publishable(await source(t), bytes), { revision: 7, mismatches: 2, pending: ['/uploads/king.v2.glb'] });
});

test('Pre-Prod rejects a file that was never uploaded, or uploaded with other bytes', async t => {
  const root = await source(t);
  await assert.rejects(publishable(root, null), /not in object storage/);
  await assert.rejects(publishable(root, 'something else'), /differs from SHA256SUMS/);
});

test('Pre-Prod rejects a model that is neither live nor listed for publishing', async t => {
  const root = await source(t);
  await writeFile(join(root, 'content/uploads/SHA256SUMS'), '');
  await assert.rejects(publishable(root, bytes), /cannot be published/);
});

// promote-content.sh with stand-ins for the publisher and the gate, over a real git checkout.
async function promote(t, { published = false, publisherFails = false, commitHash } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'chessalive-promote-sh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const repo = join(root, 'repo');
  const ci = join(root, 'ci');
  const log = join(root, 'log');
  const git = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t.test', ...args], { encoding: 'utf8' }).trim();
  await put(repo, 'content/marker', 'approved');
  await put(repo, 'scripts/content/x.mjs', '');
  await put(repo, 'scripts/publish-ivory-combos/run-migrate.sh', '');
  execFileSync('git', ['init', '-q', repo]);
  git('add', '.');
  git('commit', '-qm', 'approved');
  const approved = git('rev-parse', 'HEAD');
  await put(repo, 'content/marker', 'a later build');
  git('commit', '-qam', 'later');
  await put(root, 'release/manifest.json', JSON.stringify({ commitHash: commitHash ?? approved }));
  await put(ci, 'release/content-readiness.mjs', `
    import { appendFileSync, existsSync } from 'node:fs';
    if (process.env.CONTENT_NOOP_CHECK === 'yes' && !${published}) process.exit(3);
    appendFileSync(${JSON.stringify(log)}, 'gate\\n');`);
  await put(ci, 'content/publish-content.sh', `
    echo "publish $(cat "$SOURCE_ROOT/content/marker") prune=$CONTENT_PRUNE bin=$MIGRATE_BIN" >> ${JSON.stringify(log)}
    ${publisherFails ? 'exit 1' : ''}`);
  const result = spawnSync('bash', [script, join(root, 'release')], {
    encoding: 'utf8',
    env: { ...process.env, CI_ROOT: ci, SOURCE_ROOT: repo, OCI_HOST: 'host.test', OCI_USER: 'u' },
  });
  const lines = existsSync(log) ? (await readFile(log, 'utf8')).trim().split('\n') : [];
  return { result, lines, release: join(root, 'release') };
}

test('Promote publishes the approved commit, not what the checkout moved on to, and keeps old files', async t => {
  const { result, lines, release } = await promote(t);
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines, [`publish approved prune=report bin=${release}/chessd-migrate`, 'gate']);
});

test('Promote writes nothing when production already carries the content', async t => {
  const { result, lines } = await promote(t, { published: true });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(lines, ['gate']);
});

test('a failed publish, or a release without a commit, stops the promotion', async t => {
  assert.notEqual((await promote(t, { publisherFails: true })).result.status, 0);
  const unknown = await promote(t, { commitHash: '' });
  assert.notEqual(unknown.result.status, 0);
  assert.deepEqual(unknown.lines, []);
});
