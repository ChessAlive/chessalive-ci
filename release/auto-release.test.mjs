import assert from 'node:assert/strict';
import test from 'node:test';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApprovalManager } from './approvals.mjs';
import { createHourlySwitch, decideHourlyRun, untilNextHour } from './auto-release.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const LAKSHMI = 'lakshminathanlaky@gmail.com', VINOTH = 'vinoth121022@gmail.com';

test('what an hourly check does', () => {
  const base = { running: false, mainCommit: B, liveCommit: A, preprod: { commitHash: A, promotable: false }, switchedOn: true, vetoed: false, failedCommit: null };
  const act = patch => decideHourlyRun({ ...base, ...patch }).action;
  assert.equal(act({}), 'build');
  assert.equal(act({ switchedOn: false }), 'build', 'Pre-Prod is built even while the switch is off');
  assert.equal(act({ mainCommit: A }), 'none', 'nothing new on main');
  assert.equal(act({ running: true }), 'none');
  assert.equal(act({ mainCommit: '' }), 'none', 'main could not be read');
  assert.equal(act({ liveCommit: 'unknown' }), 'none', 'never guess what is live');
  assert.equal(act({ failedCommit: B }), 'none', 'a failed commit is not built every hour');
  const ready = { preprod: { commitHash: B, promotable: true } };
  assert.equal(act(ready), 'promote');
  assert.equal(act({ ...ready, switchedOn: false }), 'none');
  assert.equal(act({ ...ready, vetoed: true }), 'none');
  assert.equal(untilNextHour(Date.parse('2027-01-02T10:59:00Z')), 60_000);
});

test('only an override holder can switch it on, any admin can switch it off, and a hand-made file grants nothing', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'hourly-switch-'));
  try {
    const stateFile = join(dir, 'hourly.json'), approvals = createApprovalManager();
    const sw = createHourlySwitch({ stateFile, approvals });
    assert.equal(sw.isOn(), false);
    assert.throws(() => sw.turnOn({ email: VINOTH }), /Only Lakshmi/);
    assert.throws(() => sw.turnOn({ email: 'stranger@example.com' }), /Only Lakshmi/);
    sw.turnOn({ email: LAKSHMI });
    assert.equal(createHourlySwitch({ stateFile, approvals }).isOn(), true, 'survives a restart');
    sw.turnOff({ email: VINOTH });
    assert.equal(createHourlySwitch({ stateFile, approvals }).isOn(), false);
    await writeFile(stateFile, JSON.stringify({ schemaVersion: 1, on: true, grantedBy: { id: 'vinoth', email: VINOTH }, grantedAt: '2027-01-01T00:00:00Z' }));
    assert.equal(createHourlySwitch({ stateFile, approvals }).isOn(), false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('the signed proof names the standing authority, and a veto or anybody else stops it', () => {
  const approvals = createApprovalManager(), secret = 's'.repeat(40), rel = 'release-20270102t110000z-1';
  const grant = { id: 'lakshmi', grantedAt: '2027-01-01T00:00:00.000Z' };
  const proof = JSON.parse(Buffer.from(approvals.buildSignedProof(rel, secret, { commitHash: B, standingGrant: grant }), 'base64'));
  assert.equal(proof.mode, 'standing_override');
  assert.equal(proof.overrideBy.overriddenAt, grant.grantedAt);
  assert.equal(approvals.getStatus(rel).approvedCount, 0, 'no personal approval is made up');
  assert.throws(() => approvals.buildSignedProof(rel, secret, { standingGrant: { id: 'vinoth', grantedAt: grant.grantedAt } }), /Only Lakshmi/);
  approvals.veto(rel, { id: 'lakshmi' });
  assert.throws(() => approvals.buildSignedProof(rel, secret, { standingGrant: grant }), /vetoed/);
});

test('the console builds main every hour, goes live only while switched on, and stops after a failure or a rollback', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'hourly-console-'));
  const mails = [];
  const mail = createServer(async (req, res) => { let raw = ''; for await (const part of req) raw += part; mails.push(JSON.parse(raw)); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"id":"1"}'); });
  const site = createServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end('{"ok":true,"version":{"displayVersion":"1"}}'); });
  mail.listen(0, '127.0.0.1'); site.listen(0, '127.0.0.1'); await Promise.all([once(mail, 'listening'), once(site, 'listening')]);
  const git = (...args) => execFileSync('git', ['-C', join(root, 'main'), '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { encoding: 'utf8' }).trim();
  const status = join(root, 'status.json');
  let child;
  try {
    await mkdir(join(root, 'release/branding'), { recursive: true }); await mkdir(join(root, 'main'));
    for (const file of ['chessalive-logo.png', 'favicon.png']) await copyFile(new URL('branding/' + file, import.meta.url), join(root, 'release/branding', file));
    for (const file of ['approvals.mjs', 'auto-release.mjs', 'build-trigger.mjs', 'build-metrics.mjs', 'change-list.mjs', 'dashboard.mjs', 'mailer.mjs', 'monitor-policy.mjs', 'resource-monitor.mjs', 'resource-snapshot.py', 'cloud-resource-snapshot.py', 'runtime_transaction.py', 'release_store.py', 'handoff.py']) await copyFile(new URL(file, import.meta.url), join(root, 'release', file));
    git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'live'); const live = git('rev-parse', 'HEAD');
    const key = join(root, 'key'); await writeFile(key, 'f'.repeat(64));
    const edit = body => `python3 - <<'PY'\nimport json,os,subprocess,sys\np='${status}'; d=json.load(open(p))\nmain=subprocess.check_output(['git','-C','${join(root, 'main')}','rev-parse','HEAD'],text=True).strip()\n${body}\njson.dump(d,open(p,'w'))\nPY\n`;
    await writeFile(join(root, 'release/rollback-chessd.sh'), `#!/usr/bin/env bash\nset -eu\nif [[ "\${1:-}" == --status ]]; then cat '${status}'; exit 0; fi\n${edit("d['current']={'commitHash':'" + live + "'}; d['available']=False")}`);
    await writeFile(join(root, 'release/local-release.sh'), `#!/usr/bin/env bash\nset -eu\necho build >> '${root}/ran'\n[[ ! -f '${root}/break-build' ]] || exit 1\n${edit("d['preprod']={'releaseId':'release-'+main[:8],'commitHash':main,'promotable':True,'version':'v'}")}`);
    // The real host-side check reads the proof, as it does on the release server.
    await writeFile(join(root, 'release/promote-chessd.sh'), `#!/usr/bin/env bash\nset -eu\necho promote >> '${root}/ran'\n${edit(`sys.path.insert(0,'${join(root, 'release')}')\nimport runtime_transaction as rt\nopen('${root}/proof','w').write(' '.join(rt.verify_promote_approval(d['preprod']['releaseId'],os.environ['CHESSALIVE_APPROVAL_PROOF'],key_file='${key}')))\nd['current']={'commitHash':main}; d['available']=True; d['preprod']['promotable']=False`)}`);
    await writeFile(status, JSON.stringify({ available: false, current: { commitHash: live }, preprod: {} }));
    child = spawn(process.execPath, [join(root, 'release/build-trigger.mjs')], { stdio: ['ignore', 'pipe', 'inherit'], env: {
      PATH: process.env.PATH, HOURLY_RELEASE: 'yes', HOURLY_RELEASE_TEST_MS: '250', SOURCE_GIT_URL: join(root, 'main'), BUILD_RESOURCE_MONITOR_ENABLED: 'no',
      BUILD_TRIGGER_HOST: '127.0.0.1', BUILD_TRIGGER_PORT: '0', BUILD_TRIGGER_TOKEN: 'x', CHESSALIVE_RESEND_API_KEY: 'test', CHESSALIVE_OTP_FROM: '"ChessAlive <contact@chessalive.com>"',
      RESEND_API_URL: `http://127.0.0.1:${mail.address().port}/emails`, PROMOTE_APPROVAL_SECRET_FILE: key, PUBLIC_URL: `http://127.0.0.1:${site.address().port}`, SOURCE_DIR: root, BUILD_STATE_FILE: join(root, '.state/latest.json') } });
    let out = ''; child.stdout.setEncoding('utf8'); child.stdout.on('data', part => { out += part; });
    const until = async (what, check) => { for (let i = 0; i < 300; i++) { if (await check()) return; await pause(40); } assert.fail(`${what}\n${out.slice(-600)}`); };
    await until('started', () => /listening on/.test(out));
    const base = out.match(/listening on (http:\/\/[\d.:]+)/)[1];
    const post = (path, body, cookie = '') => fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify(body) });
    const signIn = async email => {
      const { challengeId } = await (await post('/api/login/request-otp', { email, password: 'x' })).json();
      const code = mails.filter(m => m.to.includes(email) && /sign-in code/i.test(m.subject)).at(-1).subject.match(/\d{6}/)[0];
      const res = await post('/api/login/verify-otp', { challengeId, email, code }); assert.equal(res.status, 200);
      return res.headers.get('set-cookie').split(';')[0];
    };
    const ran = async () => (existsSync(join(root, 'ran')) ? (await readFile(join(root, 'ran'), 'utf8')).trim().split('\n') : []);
    const commit = name => { git('commit', '-q', '--allow-empty', '-m', name); return git('rev-parse', 'HEAD'); };
    const liveNow = async () => JSON.parse(await readFile(status, 'utf8')).current.commitHash;
    const lakshmi = await signIn(LAKSHMI), vinoth = await signIn(VINOTH);
    const view = async () => (await fetch(base + '/api/status', { headers: { cookie: lakshmi } })).json();

    await until('a check finds nothing new', () => /nothing new on main/.test(out));
    assert.deepEqual(await ran(), []);

    commit('one');
    await until('built, but not live while the switch is off', () => /the hourly release to production is off/.test(out));
    assert.deepEqual(await ran(), ['build']);
    assert.equal(await liveNow(), live);

    assert.equal((await post('/api/hourly', { on: true })).status, 401);
    assert.equal((await post('/api/hourly', { on: true }, vinoth)).status, 403);
    assert.equal((await post('/api/hourly', { on: 'yes' }, lakshmi)).status, 400);
    assert.equal((await post('/api/hourly', { on: true }, lakshmi)).status, 200);
    await until('the admins are told', () => mails.some(m => /switched ON by Lakshmi/.test(m.subject)));
    await until('live', async () => await liveNow() === git('rev-parse', 'HEAD'));
    assert.equal(await readFile(join(root, 'proof'), 'utf8'), 'lakshmi', 'the host accepted the standing proof');

    commit('feat(play): two <b>'); commit('fix: three'); commit('docs: four');
    await until('built and live in one go', async () => await liveNow() === git('rev-parse', 'HEAD'));
    await until('the admins get the list of changes', () => mails.some(m => m.subject.startsWith('ChessAlive is live with 3 changes')));
    const told = mails.find(m => m.subject.startsWith('ChessAlive is live with 3 changes'));
    assert.equal(told.to.length, 3, 'all three admins');
    assert.match(told.text, /started by Hourly release[\s\S]*New\n- Two <b> \(play\)\n\nFixed\n- Three\n\nOther\n- Four\n/);
    assert.match(told.html, /Two &lt;b&gt; \(play\)/);
    assert.ok(!/- One/.test(told.text), 'only what is new since the last release');
    assert.ok(mails.some(m => m.subject.startsWith('ChessAlive is live with 1 change (') && /- One/.test(m.text)));
    await until('idle', async () => (await view()).release.status === 'succeeded');
    assert.deepEqual(await ran(), ['build', 'promote', 'build', 'promote']);

    await writeFile(join(root, 'break-build'), ''); const before = await liveNow(); commit('broken');
    await until('a failed commit is left alone', () => /this commit failed before/.test(out));
    assert.equal((await ran()).length, 5, 'tried once');
    assert.equal(await liveNow(), before);

    await rm(join(root, 'break-build'));
    assert.equal((await post('/api/rollback', {}, vinoth)).status, 202);
    assert.equal((await view()).hourly.on, false, 'a rollback switches it off');
    await until('rolled back', async () => await liveNow() === live);
    commit('three'); await until('Pre-Prod only again', async () => (await ran()).length === 6); await pause(700);
    assert.equal(await liveNow(), live);
  } finally {
    if (child && child.exitCode === null) { child.kill(); await once(child, 'exit'); }
    mail.close(); site.close(); await rm(root, { recursive: true, force: true });
  }
});
