import assert from 'node:assert/strict';
import test from 'node:test';
import { createVerify, generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildMime, createMailer } from './mailer.mjs';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' } });
const message = { to: ['admin@example.invalid'], subject: 'Sign-in code: 123456', text: 'Code 123456', html: '<b>123456</b>' };

// A stand-in for Google and Resend. `answers` says what each one replies.
async function setup(t, answers = {}, extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), 'ci-mailer-test-'));
  const calls = { token: [], gmail: [], resend: [] };
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const name = req.url.slice(1);
    calls[name].push({ raw, authorization: req.headers.authorization });
    const defaults = { token: [200, { access_token: `token-${calls.token.length}`, expires_in: 3600 }], gmail: [200, { id: 'sent' }], resend: [200, { id: 'sent' }] };
    const [status, body] = answers[name]?.(calls[name].length) || defaults[name];
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => { server.close(); await rm(root, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const keyFile = join(root, 'key.json');
  await writeFile(keyFile, JSON.stringify({ client_email: 'mailer@project.example.invalid', private_key: privateKey }));
  const logs = [];
  const clock = { value: 1_800_000_000_000 };
  const env = {
    BUILD_GMAIL_SENDER: 'box@example.invalid', BUILD_GMAIL_KEY_FILE: keyFile, GOOGLE_TOKEN_URL: `${base}/token`, GMAIL_API_URL: `${base}/gmail`,
    CHESSALIVE_RESEND_API_KEY: 're_test', CHESSALIVE_OTP_FROM: '"ChessAlive <box@example.invalid>"', RESEND_API_URL: `${base}/resend`, ...extraEnv,
  };
  return { mailer: createMailer({ env, log: line => logs.push(line), now: () => clock.value }), calls, logs, clock, root };
}

test('Gmail sends first, with a request signed for sending only, and Resend is not used', async t => {
  const { mailer, calls, clock } = await setup(t);
  assert.deepEqual(mailer.providers, ['Gmail', 'Resend']);
  assert.equal(await mailer.send(message), 'Gmail');
  assert.equal(calls.resend.length, 0);
  assert.equal(calls.gmail[0].authorization, 'Bearer token-1');

  const [header, claims, signature] = new URLSearchParams(calls.token[0].raw).get('assertion').split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${header}.${claims}`).verify(publicKey, signature, 'base64url'));
  const claim = JSON.parse(Buffer.from(claims, 'base64url'));
  assert.equal(claim.scope, 'https://www.googleapis.com/auth/gmail.send');
  assert.equal(claim.sub, 'box@example.invalid');
  assert.equal(claim.aud, 'https://oauth2.googleapis.com/token');

  const mime = Buffer.from(JSON.parse(calls.gmail[0].raw).raw, 'base64url').toString();
  assert.match(mime, /^From: ChessAlive Releases <box@example\.invalid>\r\nTo: admin@example\.invalid\r\nSubject: Sign-in code: 123456\r\n/);
  assert.ok(mime.includes(Buffer.from('<b>123456</b>').toString('base64')));

  await mailer.send(message);
  assert.equal(calls.token.length, 1, 'the token is kept while it is valid');
  clock.value += 56 * 60_000;
  await mailer.send(message);
  assert.equal(calls.token.length, 2, 'and renewed before it runs out');
});

test('Resend takes over whenever Gmail does not send', async t => {
  const cases = {
    'over the daily limit': { gmail: () => [429, { error: { errors: [{ reason: 'userRateLimitExceeded' }] } }] },
    'Gmail down': { gmail: () => [503, {}] },
    'permission taken away': { token: () => [401, { error: 'unauthorized_client' }] },
  };
  for (const [name, answers] of Object.entries(cases)) {
    await t.test(name, async t => {
      const { mailer, calls, logs } = await setup(t, answers);
      assert.equal(await mailer.send(message), 'Resend');
      assert.equal(JSON.parse(calls.resend[0].raw).subject, message.subject);
      assert.match(logs.join('\n'), /Gmail did not send/);
      assert.ok(!/123456|admin@|box@/.test(logs.join('\n')), 'no code or address in the log');
    });
  }
  await t.test('Gmail unreachable', async t => {
    const { mailer } = await setup(t, {}, { GMAIL_API_URL: 'http://127.0.0.1:1/' });
    assert.equal(await mailer.send(message), 'Resend');
  });
});

test('a token Google stopped accepting is replaced on the next email', async t => {
  const { mailer, calls } = await setup(t, { gmail: call => call === 1 ? [401, {}] : null });
  assert.equal(await mailer.send(message), 'Resend');
  assert.equal(await mailer.send(message), 'Gmail');
  assert.equal(calls.gmail[1].authorization, 'Bearer token-2');
});

test('a missing or damaged key leaves the backup working and never prints the key', async t => {
  const { root } = await setup(t);
  const damaged = join(root, 'damaged.json');
  await writeFile(damaged, '{"client_email":"a@b","private_key":"SECRET-PART"}');
  for (const file of [join(root, 'absent.json'), damaged, '']) {
    const { mailer, logs } = await setup(t, {}, { BUILD_GMAIL_KEY_FILE: file });
    assert.deepEqual(mailer.providers, ['Resend']);
    assert.match(logs[0], /Gmail is not usable/);
    assert.ok(!logs[0].includes('SECRET-PART'));
    assert.equal(await mailer.send(message), 'Resend');
  }
});

test('the console works on Gmail alone, and says so when nothing can send', async t => {
  const alone = await setup(t, { gmail: call => call === 1 ? null : [500, {}] }, { CHESSALIVE_RESEND_API_KEY: '' });
  assert.deepEqual(alone.mailer.providers, ['Gmail']);
  assert.equal(await alone.mailer.send(message), 'Gmail');
  await assert.rejects(alone.mailer.send(message), /Email delivery failed \(Gmail 500\)/);
  await assert.rejects(createMailer({ env: {} }).send(message), /No email provider is configured/);
});

test('SMTP stays the last backup', async t => {
  const sent = [];
  const nodemailer = { createTransport: url => ({ sendMail: async mail => sent.push([url, mail.to]) }) };
  const mailer = createMailer({ env: { BUILD_SMTP_URL: 'smtp://mail.invalid' }, nodemailer });
  assert.deepEqual(mailer.providers, ['SMTP']);
  assert.equal(await mailer.send({ ...message, to: ['a@example.invalid', 'b@example.invalid'] }), 'SMTP');
  assert.deepEqual(sent, [['smtp://mail.invalid', 'a@example.invalid,b@example.invalid']]);
});

test('the email is well formed: long and non-English subjects, no header injection, short lines', () => {
  const subject = `Pre-Prod → Production — ${'வெளியீடு '.repeat(12)}\r\nBcc: thief@example.invalid`;
  const mime = buildMime({ from: 'A <a@example.invalid>', to: ['b@example.invalid', 'c@example.invalid'], subject, text: 'x'.repeat(500), html: '<p>é</p>' });
  assert.ok(!/^Bcc:/m.test(mime));
  assert.ok(mime.split('\r\n').every(line => line.length <= 78), 'every line is short enough');
  const encoded = mime.match(/^Subject: ((?:.*\r\n )*.*)\r\n/m)[1];
  const decoded = encoded.split('\r\n ').map(word => Buffer.from(word.match(/^=\?UTF-8\?B\?(.*)\?=$/)[1], 'base64').toString()).join('');
  assert.equal(decoded, subject.replace('\r\n', ' ').trim());
});
