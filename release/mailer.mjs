// The console's emails: admin sign-in codes, release results and monitoring alerts.
//
// Gmail sends them. The console signs in as a Google service account that a Workspace admin has allowed
// to send (and only send) as our mailbox. Resend, then SMTP, are backups for when Gmail does not take an
// email, so that a mail problem cannot lock the admins out of a release. An unclear answer (a timeout)
// also moves on to the backup: the same code or notice arriving twice does no harm, a missing one does.
import { createPrivateKey, randomBytes, sign } from "node:crypto";
import { readFileSync } from "node:fs";

const gmailScope = "https://www.googleapis.com/auth/gmail.send";
const googleTokenUrl = "https://oauth2.googleapis.com/token";
const gmailSendUrl = "https://gmail.googleapis.com/gmail/v1/users/me/messages/send";
const timeoutMs = 10_000;

export const stripQuotes = value => String(value ?? "").trim().replace(/^["']|["']$/g, "").trim();
const base64url = value => Buffer.from(value).toString("base64url");
const oneLine = value => String(value ?? "").replace(/[\r\n]+/g, " ").trim();

// Plain text for a header: as it is when ASCII, else RFC 2047 words of at most 75 characters each.
function headerText(value) {
  const text = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words = [];
  let chunk = "";
  for (const character of text) {
    if (Buffer.byteLength(chunk + character) > 42) { words.push(chunk); chunk = ""; }
    chunk += character;
  }
  if (chunk) words.push(chunk);
  return words.map(word => `=?UTF-8?B?${Buffer.from(word).toString("base64")}?=`).join("\r\n ");
}

export function buildMime({ from, to, subject, text, html }) {
  const boundary = `ca-${randomBytes(12).toString("hex")}`;
  const part = (type, body) => `--${boundary}\r\nContent-Type: ${type}; charset=UTF-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(body).toString("base64").replace(/.{76}(?=.)/g, "$&\r\n")}\r\n`;
  return [
    `From: ${oneLine(from)}`,
    `To: ${to.map(oneLine).join(", ")}`,
    `Subject: ${headerText(subject)}`,
    "MIME-Version: 1.0",
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    "",
    `${part("text/plain", text)}${part("text/html", html)}--${boundary}--`,
    "",
  ].join("\r\n");
}

// Google's short reason word only, never its whole answer: that may name the mailbox.
const reason = answer => {
  const word = answer?.error?.errors?.[0]?.reason || answer?.error?.status || answer?.error;
  return typeof word === "string" && /^[\w.-]{1,60}$/.test(word) ? ` ${word}` : "";
};

function createGmail({ sender, keyFile, tokenUrl, sendUrl, now }) {
  if (!/^[^\s@<>]+@[^\s@<>]+$/.test(sender)) throw new Error("BUILD_GMAIL_SENDER is not an email address");
  let account;
  let key;
  try {
    const file = JSON.parse(readFileSync(keyFile, "utf8"));
    account = file.client_email;
    key = createPrivateKey(file.private_key);
  } catch (error) {
    throw new Error(`the key in BUILD_GMAIL_KEY_FILE cannot be read (${error.code || "not a Google service account key"})`);
  }
  if (!account) throw new Error("the key in BUILD_GMAIL_KEY_FILE has no client_email");
  let token = "";
  let tokenUntil = 0;

  async function accessToken() {
    if (token && now() < tokenUntil) return token;
    const issued = Math.floor(now() / 1000);
    const unsigned = `${base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64url(JSON.stringify({
      iss: account, sub: sender, scope: gmailScope, aud: googleTokenUrl, iat: issued, exp: issued + 3600,
    }))}`;
    const response = await fetch(tokenUrl, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      body: new URLSearchParams({
        grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
        assertion: `${unsigned}.${sign("RSA-SHA256", Buffer.from(unsigned), key).toString("base64url")}`,
      }),
    });
    const answer = await response.json().catch(() => ({}));
    if (!response.ok || !answer.access_token) throw new Error(`Google sign-in ${response.status}${reason(answer)}`);
    token = answer.access_token;
    tokenUntil = now() + (Number(answer.expires_in) || 0) * 1000 - 5 * 60_000;
    return token;
  }

  return async message => {
    const used = await accessToken();
    const response = await fetch(sendUrl, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${used}`, "Content-Type": "application/json" },
      body: JSON.stringify({ raw: base64url(buildMime({ ...message, from: `ChessAlive Releases <${sender}>` })) }),
    });
    if (response.ok) return;
    if (response.status === 401) token = "";
    throw new Error(`Gmail ${response.status}${reason(await response.json().catch(() => ({})))}`);
  };
}

function createResend({ apiKey, from, url }) {
  return async ({ to, subject, text, html }) => {
    const response = await fetch(url, {
      method: "POST",
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from, to, subject, html, text }),
    });
    if (!response.ok) throw new Error(`Resend ${response.status}`);
  };
}

// createMailer answers { providers, send }. send({ to: [..], subject, text, html }) tries each provider in
// turn and answers the name of the one that took the email; it throws when none did.
export function createMailer({ env = process.env, nodemailer = null, log = console.error, now = Date.now } = {}) {
  const providers = [];
  const sender = stripQuotes(env.BUILD_GMAIL_SENDER);
  const keyFile = stripQuotes(env.BUILD_GMAIL_KEY_FILE);
  if (sender || keyFile) {
    try {
      providers.push({ name: "Gmail", send: createGmail({
        sender, keyFile, now,
        tokenUrl: stripQuotes(env.GOOGLE_TOKEN_URL) || googleTokenUrl,
        sendUrl: stripQuotes(env.GMAIL_API_URL) || gmailSendUrl,
      }) });
    } catch (error) { log(`[mail] Gmail is not usable: ${error.message}`); }
  }
  const smtpUrl = stripQuotes(env.BUILD_SMTP_URL);
  const smtpFrom = stripQuotes(env.BUILD_SMTP_FROM) || "ChessAlive Releases <no-reply@chessalive.com>";
  const apiKey = stripQuotes(env.CHESSALIVE_RESEND_API_KEY);
  if (apiKey) {
    providers.push({ name: "Resend", send: createResend({
      apiKey, from: stripQuotes(env.CHESSALIVE_OTP_FROM) || smtpFrom,
      url: stripQuotes(env.RESEND_API_URL) || "https://api.resend.com/emails",
    }) });
  }
  if (smtpUrl && nodemailer) {
    const transport = nodemailer.createTransport(smtpUrl);
    providers.push({ name: "SMTP", send: ({ to, subject, text, html }) => transport.sendMail({ from: smtpFrom, to: to.join(","), subject, text, html }) });
  }

  return {
    providers: providers.map(provider => provider.name),
    async send(message) {
      const failures = [];
      for (const provider of providers) {
        try {
          await provider.send(message);
          return provider.name;
        } catch (error) {
          failures.push(error.message);
          log(`[mail] ${provider.name} did not send an email: ${error.message}`);
        }
      }
      throw new Error(failures.length ? `Email delivery failed (${failures.join("; ")})` : "No email provider is configured.");
    },
  };
}
