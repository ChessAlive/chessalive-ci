# ChessAlive CI control plane

This repository is the private operations control plane for ChessAlive. It runs on the Hyderabad
OCI build instance and owns the release console, build orchestration, Mumbai deployment, release
monitoring, notifications, and the separated admin source snapshot.

## Architecture

```text
browser → Hyderabad :8787 (in-page password)
        → local release build/test on Hyderabad
        → SSH artifact deploy + health gate on Mumbai
        → chessalive.com
```

There is no Jenkins, Google Cloud Build, or second build service in this path. Mumbai is a
production-only host: it runs the persistent connection gateway and active application slot, serving the already-built web bundle. The
Hyderabad host is the only place that builds, releases, monitors, and sends operations mail.

The release lane publishes the committed animation files and catalog before its read-only content
readiness check and code deployment. Publishing verifies immutable hashes and preserves unowned
catalog records. Pruning defaults to report mode. Object-storage asset mirroring stays separate.
Before deployment, a read-only content readiness gate compares the source's required motion
names, model versions and ceremony bindings with the public production catalog, then checks every
required model URL. A code release fails when reviewed content has not been published; an app
health response alone is insufficient. Publish approved content separately with:

```sh
SOURCE_ROOT=/opt/chessalive OCI_HOST=161.118.175.12 OCI_USER=ubuntu \
  SSH_KEY=/home/opc/.ssh/chessalive-deploy MIGRATE_BIN=remote CONTENT_PRUNE=report \
  bash content/publish-content.sh --dry-run
# After reviewing the plan, run the same command without --dry-run.
```

The publisher installs immutable, checksum-verified model files before updating the catalog,
checks revision conflicts, and proves the public revision, ETag and a no-op re-merge. Report pruning
preserves previous model versions. Its inventory uses non-interactive sudo to traverse protected
upload subdirectories without changing their permissions. Code releases do not publish or prune.
The deploy still ships the read-only puzzle data files required by the running server.

The web build stages a production public subset while preserving the full source asset library.
The current Coach keeps its existing welcome recording; retired Coach artwork and animation
libraries are excluded. Image dependency scanning covers every exported tab, linked catalogs,
PWA icons, model textures and server previews, rather than relying on which screens a guest visits.
Source-keyed image validation and compression caches survive source synchronization.

Web transfer compares the candidate with the checksum manifest of one exact retained Mumbai
release. It streams changed files plus a complete inventory; installation verifies unchanged
bytes before linking them into the isolated candidate. Deleted files are omitted, and checksum
or missing-baseline failures stop preparation before traffic handoff. First installs and explicitly
provided full archives remain supported. Logs report transfer and install/health durations
separately; cached builds and small releases do not upload the entire media library again.

## Repository layout

- `release/` — authenticated web console, local build pipeline, atomic Mumbai deploy, and systemd unit
- `admin/` — admin UI source and admin operations documentation removed from the public app surface
- `production/` — the production runtime unit installed on Mumbai
- `content/` — committed animation publishing and separate object-storage asset tools
- `config/build.env.example` — non-secret configuration template

## Hyderabad installation

The source checkout being released lives at `/opt/chessalive`. This repository is installed beside
it at `/opt/chessalive-ci`:

```sh
cd /opt/chessalive-ci
npm ci --omit=optional
sudo install -m 0644 release/chessalive-build-trigger.service \
  /etc/systemd/system/chessalive-build-trigger.service
sudo chmod 0600 /etc/chessalive-build.env
sudo systemctl daemon-reload
sudo systemctl enable --now chessalive-build-trigger
```

Set the secret values only in `/etc/chessalive-build.env`, never in Git. At minimum configure
`BUILD_TRIGGER_TOKEN`, `SOURCE_DIR=/opt/chessalive`, the Mumbai SSH values, and
`BUILD_ADMIN_EMAILS`.

### Email

When a build goes live, all admins get the list of changes since the version before it, grouped into
New, Fixed and Other (`release/change-list.mjs`; its copy of the history is `.state/history.git`).

Sign-in codes, release results and monitoring alerts go out through Gmail (`release/mailer.mjs`):

- `BUILD_GMAIL_SENDER`: the Workspace mailbox that sends.
- `BUILD_GMAIL_KEY_FILE`: the path of the Google service account key that may send as that mailbox,
  `/etc/chessalive/gmail-service-account.json`, owned by the console's user with mode `0600`.

Keep both out of `/etc/chessalive.env`: Pre-Prod loads that file too, and would start emailing real
people. Restart the console after a change; it reads the key once, when it starts.

If Gmail does not take an email, Resend sends it (`CHESSALIVE_RESEND_API_KEY` and
`CHESSALIVE_OTP_FROM` from `/etc/chessalive.env`), then SMTP (`BUILD_SMTP_URL`). Both are optional.
`journalctl -u chessalive-build-trigger | grep '\[mail\]'` says which one sent a sign-in code.

The emailed code is always asked for unless `BUILD_REQUIRE_EMAIL_OTP=no`. With no working mail
provider nobody can sign in, so keep one backup until Gmail has been seen to work.

Open `http://<hyderabad-public-ip>:8787/`. The console displays an in-page password screen; no
browser username/password alert is used. Enter `BUILD_TRIGGER_TOKEN` and the console creates a
short-lived HttpOnly session.

## Measurements

Each release records independent step start/end times, total elapsed time and sampled build
process memory. Skipped steps have no duration. Memory is sampled once a second from the build
process group and descendants; shared pages may be counted more than once, and brief peaks
between samples can be missed. The latest run survives a console restart in `.state/`.

The infrastructure panel samples Hyderabad locally and Mumbai through the existing deploy SSH
connection every ten seconds. It reports CPU counter deltas, `MemAvailable`, filesystem space,
default-route network counters and rates, and systemd cgroup memory. Service memory and process
RSS are separately labeled. A failed collection preserves its last timestamp and marks the data
unavailable rather than showing zero.

OCI information is collected independently on each host every five minutes using its instance
principal. The two servers belong to separate accounts; their allowances must never be combined.
Hyderabad uses `python3` and Mumbai uses `/opt/oci-cli-venv/bin/python3`, with the OCI SDK installed.
Provider measurements retain their own observation time and aggregation window. Consumption
covers completed UTC days and may lag; NIC traffic is not monthly billable traffic. Provisioning
quotas are not free-tier allowances. The dashboard only labels a database as free tier when OCI
reports that status, and does not invent unavailable entitlement balances.

## Safety boundary

**Pre-Prod and Promote.** A Pre-Prod build never writes to production, so it cannot publish.
Its content gate instead requires every file to be live already, or to be in the assets bucket
with the committed checksum (files already live must have those bytes too), and the app's own content
gate and catalog merge to accept the result; the log says what Promote will publish. Pre-Prod keeps
showing the current pieces. **Promote** publishes the content of the approved release's own commit
(`release/promote-content.sh`), before the site switches to the new code; when production already
carries it, nothing is written. If a promotion fails after publishing, the new content stays
published with the previous code; old files are never pruned there, and Rollback does not revert
the catalog.

`Release Now` performs code install, tests, ARM64 compilation, web build, a connection-preserving
application handoff, and Mumbai readiness checks. It does not publish content or run standalone
database migrations. One complete compatible previous release supports the console Rollback
button. Failed candidates recover through a fresh previous process with the latest transferred
game state. See [deployment and recovery](release/SEAMLESS_DEPLOYMENTS.md) for bootstrap,
retention, operational limits and interrupted-release recovery.

## Hourly release

With `HOURLY_RELEASE=yes` in `/etc/chessalive-build.env` the console looks at `main` at every full hour.
If it differs from what is live, it is built and tested on Pre-Prod. It goes on to production only while
"Hourly release to production" is switched on in the console.

- Only an admin with release override power (Lakshmi) can switch it on, signed in with an emailed code.
  Any admin can switch it off. Every change is emailed to all admins.
- While it is on, nobody approves these releases: the 2-of-3 rule holds for releases started by hand.
  The signed proof says `standing_override` and names who switched it on and when.
- A veto stops it. A rollback switches it off, because the next hour would put the same code live again.
- A commit whose scheduled release failed is not tried again until `main` has a new commit.
- When nothing on `main` is new, the check does nothing: no build, no mail.
- State: `.state/hourly-release.json`. To stop the schedule altogether, remove `HOURLY_RELEASE` and restart.
