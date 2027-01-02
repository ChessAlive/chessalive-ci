// What a release changed, for the mail the admins get when it is live (owner, 2 Jan 2027).
//
// The release checkout holds only its newest commit, so the list comes from a small copy of the
// history beside it: commits without files, about 10 MB, brought up to date at each release.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const isCommit = value => /^[0-9a-f]{40}$/.test(String(value || ""));
const GROUPS = [["New", ["feat"]], ["Fixed", ["fix"]], ["Other", null]];
export const MAX_LISTED = 100;

/** "fix(play): align the gear" becomes { group: "Fixed", area: "play", text: "Align the gear" }. */
export function describeChange(hash, subject) {
  const parts = subject.match(/^([a-z]+)(?:\(([^)]*)\))?!?:\s*(.+)$/i);
  const type = parts?.[1].toLowerCase(), text = parts ? parts[3] : subject;
  const [group] = GROUPS.find(([, types]) => !types || types.includes(type));
  return { hash, group, area: parts?.[2] || "", text: text.charAt(0).toUpperCase() + text.slice(1) };
}

/** Every change that is in `to` and was not in `from`, newest first. Throws when it cannot be read. */
export async function changesBetween({ historyDir, sourceUrl, ref = "main", from, to, env = process.env }) {
  if (!isCommit(from) || !isCommit(to)) throw new Error("the version before or after this release is unknown");
  const git = async (...args) => (await execFileAsync("git", ["-C", historyDir, ...args], { env, timeout: 90_000, maxBuffer: 20_000_000 })).stdout;
  if (!existsSync(join(historyDir, "HEAD"))) {
    mkdirSync(historyDir, { recursive: true });
    await git("init", "--quiet", "--bare");
  }
  await git("fetch", "--quiet", "--no-tags", "--filter=tree:0", sourceUrl, `+refs/heads/${ref}:refs/heads/${ref}`);
  const log = await git("log", "--no-merges", "--format=%H%x09%s", `${from}..${to}`);
  return log.split("\n").filter(Boolean).map(line => describeChange(line.slice(0, 40), line.slice(41)));
}

/** The list as plain text and as items for the mail's <ul>, grouped into New, Fixed and Other. */
export function renderChanges(changes, { gitUrl, escapeHtml }) {
  const shown = changes.slice(0, MAX_LISTED), hidden = changes.length - shown.length;
  const text = [], html = [];
  for (const [group] of GROUPS) {
    const items = shown.filter(change => change.group === group);
    if (!items.length) continue;
    const line = change => `${change.text}${change.area ? ` (${change.area})` : ""}`;
    text.push(`${group}\n${items.map(change => `- ${line(change)}`).join("\n")}`);
    html.push(`<li><strong>${group}</strong><ul style="padding-left:18px">${items.map(change => `<li>${escapeHtml(line(change))} <a href="${escapeHtml(`${gitUrl}/commit/${change.hash}`)}" style="color:#8cc2ff">${change.hash.slice(0, 8)}</a></li>`).join("")}</ul></li>`);
  }
  if (hidden) { text.push(`and ${hidden} more`); html.push(`<li>and ${hidden} more</li>`); }
  return { text: text.join("\n\n"), html: html.join("") };
}
