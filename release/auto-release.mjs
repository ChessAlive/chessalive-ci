// Hourly release (owner, 2 Jan 2027): once an hour, when main differs from what is live, build it on
// Pre-Prod and, only while the switch in the console is on, promote that same build to production.
//
// The switch is a standing release authorisation. Only an admin with release override power can turn
// it on, signed in with an emailed code; any admin can turn it off. A veto always wins. A commit whose
// scheduled release failed is not tried again: the next one waits for a new commit on main.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export const HOUR_MS = 60 * 60 * 1000;
const isCommit = value => /^[0-9a-f]{40}$/.test(String(value || ""));

/** What a scheduled check should do. Pure, so every rule below has a test. */
export function decideHourlyRun({ running, mainCommit, liveCommit, preprod, switchedOn, vetoed, failedCommit }) {
  if (running) return { action: "none", reason: "a release is already running" };
  if (!isCommit(mainCommit)) return { action: "none", reason: "main could not be read" };
  if (!isCommit(liveCommit)) return { action: "none", reason: "the live commit could not be read" };
  if (mainCommit === liveCommit) return { action: "none", reason: "nothing new on main" };
  if (failedCommit === mainCommit) return { action: "none", reason: "this commit failed before; waiting for a new one" };
  if (preprod?.commitHash === mainCommit && preprod.promotable) {
    if (vetoed) return { action: "none", reason: "the Pre-Prod build is vetoed" };
    if (!switchedOn) return { action: "none", reason: "on Pre-Prod already; the hourly release to production is off" };
    return { action: "promote", reason: "main is on Pre-Prod and tested" };
  }
  return { action: "build", reason: "main has changed" };
}

export function createHourlySwitch({ stateFile, approvals, now = () => Date.now() }) {
  let store = { schemaVersion: 1, on: false, grantedBy: null, grantedAt: null, changedBy: null, changedAt: null, failedCommit: null, lastCheck: null };
  try {
    const saved = JSON.parse(readFileSync(stateFile, "utf8"));
    if (saved?.schemaVersion === 1) store = { ...store, ...saved };
  } catch { /* never switched on yet */ }
  // A file edited by hand must not grant more than the console would have.
  if (store.on && !approvals.canOverride(store.grantedBy)) store = { ...store, on: false, grantedBy: null, grantedAt: null };

  function save(patch) {
    store = { ...store, ...patch };
    if (!stateFile) return;
    mkdirSync(dirname(stateFile), { recursive: true });
    const tmp = `${stateFile}.tmp.${process.pid}`;
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    renameSync(tmp, stateFile);
  }
  const person = admin => {
    const found = approvals.resolveApprover(admin);
    if (!found) throw new Error("Unauthorized admin");
    return { id: found.id, name: found.name, email: found.email };
  };

  return {
    isOn: () => store.on,
    grant: () => (store.on ? { ...store.grantedBy, grantedAt: store.grantedAt } : null),
    failedCommit: () => store.failedCommit,
    turnOn(admin) {
      if (!approvals.canOverride(admin)) throw new Error("Only Lakshmi can switch on the hourly release to production");
      const at = new Date(now()).toISOString(), by = person(admin);
      save({ on: true, grantedBy: by, grantedAt: at, changedBy: by, changedAt: at });
    },
    turnOff(admin) {
      save({ on: false, grantedBy: null, grantedAt: null, changedBy: person(admin), changedAt: new Date(now()).toISOString() });
    },
    noteFailure: commit => save({ failedCommit: commit }),
    noteCheck: (action, reason) => save({ lastCheck: { at: new Date(now()).toISOString(), action, reason } }),
    publicState: () => ({
      on: store.on, grantedBy: store.grantedBy?.name || null, grantedAt: store.grantedAt,
      changedBy: store.changedBy?.name || null, changedAt: store.changedAt, lastCheck: store.lastCheck,
    }),
  };
}

/** Milliseconds until the next full hour. */
export const untilNextHour = now => HOUR_MS - (now % HOUR_MS);
