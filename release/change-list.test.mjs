import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { changesBetween, describeChange, MAX_LISTED, renderChanges } from './change-list.mjs';

const escapeHtml = value => value.replaceAll('<', '&lt;');

test('a commit title becomes a plain line in the right group', () => {
  assert.deepEqual(describeChange('a', 'fix(play): align the gear'), { hash: 'a', group: 'Fixed', area: 'play', text: 'Align the gear' });
  assert.equal(describeChange('a', 'feat!: new board').group, 'New');
  assert.deepEqual(describeChange('a', 'Merge the posters: all'), { hash: 'a', group: 'Other', area: '', text: 'Merge the posters: all' });
});

test('the list holds what is new since the last release, also after the history copy exists, and never guesses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'change-list-'));
  const git = (...args) => execFileSync('git', ['-C', root, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  const commit = name => { git('commit', '-q', '--allow-empty', '-m', name); return git('rev-parse', 'HEAD'); };
  try {
    git('init', '-q', '-b', 'main');
    const a = commit('feat: a'), b = commit('fix: b');
    const list = (from, to) => changesBetween({ historyDir: join(root, 'state/history.git'), sourceUrl: root, from, to });
    assert.deepEqual((await list(a, b)).map(change => change.text), ['B']);
    const c = commit('feat: c');
    assert.deepEqual((await list(a, c)).map(change => change.text), ['C', 'B']);
    assert.deepEqual(await list(c, a), [], 'an older version brings nothing new');
    await assert.rejects(list('unknown', c), /unknown/);
    await assert.rejects(list(a, 'f'.repeat(40)));
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a very long list is cut and says so', () => {
  const many = Array.from({ length: MAX_LISTED + 7 }, (_, i) => describeChange('a'.repeat(40), `fix: <${i}>`));
  const { text, html } = renderChanges(many, { gitUrl: 'https://example.com/r', escapeHtml });
  assert.equal(text.match(/^- /gm).length, MAX_LISTED);
  assert.match(text, /and 7 more$/);
  assert.ok(!html.includes('<0>') && html.includes('&lt;0>'));
});
