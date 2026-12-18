#!/usr/bin/env python3
"""Atomic single-slot production release controller for Mumbai (no blue/green, no chessgate).

Runs on the Mumbai production host as root:
  single_slot_controller.py deploy --stage /tmp/chessd-deploy-XXXX
  single_slot_controller.py rollback
  single_slot_controller.py status
"""
import argparse
import fcntl
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

ROOT = Path(os.environ.get("REMOTE_ROOT", "/opt/chessalive"))
RELEASES = ROOT / "releases"
CLIENT_RELEASES = ROOT / "client-releases"
STATE_FILE = RELEASES / "deployment.json"
LOCK_FILE = RELEASES / "transaction.lock"
ACTIVE_FILE = ROOT / "data" / "release" / "active.json"
SERVICE = os.environ.get("SERVICE", "chessd")
HEALTH_URL = os.environ.get("HEALTH_URL", "http://127.0.0.1:8080/health")
UNIX_SOCK = Path(os.environ.get("CHESSALIVE_LISTEN_UNIX", "/run/chessalive/chessd.sock"))
HEALTH_RETRIES = int(os.environ.get("HEALTH_RETRIES", "30"))
HEALTH_INTERVAL = float(os.environ.get("HEALTH_INTERVAL", "1"))
KEEP_CLIENT_ARCHIVES = int(os.environ.get("KEEP_CLIENT_ARCHIVES", "10"))


def mark(step, status):
    if os.environ.get("CHESSALIVE_PROGRESS") == "yes":
        print(f"CHESSALIVE_STEP {step} {status}", flush=True)


def run(*args, check=True, capture=False):
    return subprocess.run(
        list(args),
        check=check,
        text=True,
        stdout=subprocess.PIPE if capture else None,
        stderr=subprocess.PIPE if capture else None,
    )


def read_json(path):
    try:
        return json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return {}


def write_json_atomic(path, data, mode=0o644):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2) + "\n")
    os.chmod(tmp, mode)
    os.replace(tmp, path)


def atomic_symlink(target, link_path):
    link_path = Path(link_path)
    link_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = link_path.with_name(f".{link_path.name}.new.{os.getpid()}")
    if tmp.exists() or tmp.is_symlink():
        tmp.unlink()
    os.symlink(str(target), str(tmp))
    os.replace(tmp, link_path)


def http_json(url, token=None, timeout=3):
    req = urllib.request.Request(url)
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def wait_healthy():
    for _ in range(max(HEALTH_RETRIES, 1)):
        try:
            body = http_json(HEALTH_URL, timeout=2)
            if body.get("ok") is True:
                return True, body
        except Exception:
            pass
        time.sleep(HEALTH_INTERVAL)
    return False, None


def read_metrics_token():
    for env_path in (Path("/etc/chessalive.env"), Path("/etc/chessalive/prod.env")):
        if not env_path.is_file():
            continue
        try:
            for line in env_path.read_text().splitlines():
                if line.startswith("CHESSALIVE_METRICS_TOKEN="):
                    val = line.split("=", 1)[1].strip().strip('"').strip("'")
                    if val:
                        return val
        except OSError:
            pass
    return None


def scrape_metrics(port=8080, token=None):
    if not token:
        return {}
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/metrics")
    req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=2) as resp:
            text = resp.read().decode("utf-8", errors="replace")
    except Exception:
        return {}
    out = {}
    http_req = 0.0
    http_bytes = 0.0
    for line in text.splitlines():
        if not line or line.startswith("#"):
            continue
        parts = line.split()
        if len(parts) < 2:
            continue
        name, raw_val = parts[0], parts[-1]
        try:
            val = float(raw_val)
        except ValueError:
            continue
        if name == "chessalive_ws_connections":
            out["webSockets"] = int(val)
        elif name == "chessalive_chat_sockets":
            out["chatSockets"] = int(val)
        elif name == "chessalive_rooms_resident":
            out["residentRooms"] = int(val)
        elif name == "chessalive_rooms_live":
            out["liveRooms"] = int(val)
        elif name == "process_resident_memory_bytes":
            out["memoryBytes"] = int(val)
        elif name == "process_cpu_seconds_total":
            out["cpuSeconds"] = round(val, 2)
        elif name == "chessalive_db_pool_in_use":
            out["dbPoolInUse"] = int(val)
        elif name == "chessalive_db_pool_idle":
            out["dbPoolIdle"] = int(val)
        elif name == "chessalive_db_pool_open_max":
            out["dbPoolMax"] = int(val)
        elif name == "chessalive_db_pool_wait_count":
            out["dbWaitCount"] = int(val)
        elif name == "chessalive_db_pool_wait_seconds":
            out["dbWaitSeconds"] = round(val, 3)
        elif name.startswith("chessalive_http_requests_total"):
            http_req += val
        elif name.startswith("chessalive_http_response_bytes_total"):
            http_bytes += val
    if http_req > 0:
        out["httpRequestsTotal"] = int(http_req)
    if http_bytes > 0:
        out["httpResponseBytesTotal"] = int(http_bytes)
    return out


def systemd_props(unit):
    try:
        res = run(
            "systemctl",
            "show",
            unit,
            "--property=ActiveState,SubState,MemoryCurrent,MemoryPeak,CPUUsageNSec",
            capture=True,
        )
    except Exception:
        return {}
    props = {}
    for line in res.stdout.splitlines():
        if "=" in line:
            k, v = line.split("=", 1)
            props[k] = v
    return props


def parse_uint(val):
    try:
        n = int(val)
        return n if 0 <= n < (1 << 62) else None
    except (TypeError, ValueError):
        return None


def release_info(item):
    if not isinstance(item, dict) or not item.get("id"):
        return None
    rel_dir = RELEASES / item["id"]
    manifest = read_json(rel_dir / "manifest.json")
    rel_meta = read_json(rel_dir / "release.json")
    build = manifest.get("build") if isinstance(manifest.get("build"), dict) and manifest.get("build") else (manifest if manifest.get("commitHash") or manifest.get("version") else rel_meta or {})
    return {
        "releaseId": item["id"],
        "version": manifest.get("clientVersion") or manifest.get("version") or build.get("version") or rel_meta.get("version") or item["id"],
        "commitHash": build.get("commitHash") or manifest.get("commitHash") or rel_meta.get("commitHash") or "unknown",
        "commitMessage": build.get("commitMessage") or manifest.get("commitMessage") or rel_meta.get("commitMessage") or "",
        "commitDate": build.get("commitDate") or manifest.get("commitDate") or rel_meta.get("commitDate"),
        "createdAt": manifest.get("createdAt"),
        "complete": manifest.get("complete") is True or (rel_dir / "chessd").is_file(),
    }


def archive_client_assets(rel_dir):
    web_dir = rel_dir / "web"
    manifest_file = web_dir / "asset-manifest.json"
    if not manifest_file.is_file():
        return
    try:
        manifest = json.loads(manifest_file.read_text())
        version = str(manifest.get("version") or "").lower()
    except Exception:
        return
    if not re.fullmatch(r"[0-9a-f]{16}", version):
        return
    CLIENT_RELEASES.mkdir(parents=True, exist_ok=True)
    dest = CLIENT_RELEASES / version / "web"
    if not dest.exists():
        tmp = CLIENT_RELEASES / f".{version}.tmp.{os.getpid()}"
        if tmp.exists():
            shutil.rmtree(tmp)
        (tmp / "web").mkdir(parents=True, exist_ok=True)
        for root_str, _, files in os.walk(web_dir):
            rel_root = Path(root_str).relative_to(web_dir)
            for fname in files:
                if fname.endswith(".html") or fname.endswith(".htm"):
                    continue
                src_file = Path(root_str) / fname
                dst_file = tmp / "web" / rel_root / fname
                dst_file.parent.mkdir(parents=True, exist_ok=True)
                try:
                    os.link(src_file, dst_file)
                except OSError:
                    shutil.copy2(src_file, dst_file)
        os.replace(tmp, CLIENT_RELEASES / version)
    # Prune old client-releases archives beyond KEEP_CLIENT_ARCHIVES to protect disk space.
    archives = [
        d for d in CLIENT_RELEASES.iterdir()
        if d.is_dir() and re.fullmatch(r"[0-9a-f]{16}", d.name)
    ]
    archives.sort(key=lambda p: p.stat().st_mtime, reverse=True)
    for stale in archives[KEEP_CLIENT_ARCHIVES:]:
        if stale.name != version:
            shutil.rmtree(stale, ignore_errors=True)


def point_symlinks(rel_dir):
    atomic_symlink(rel_dir / "chessd", ROOT / "bin" / "chessd")
    if (rel_dir / "chessd-migrate").is_file():
        atomic_symlink(rel_dir / "chessd-migrate", ROOT / "bin" / "chessd-migrate")
    if (rel_dir / "web").is_dir():
        atomic_symlink(rel_dir / "web", ROOT / "web")
    if (rel_dir / "packages").is_dir():
        pkg_dir = ROOT / "packages"
        if pkg_dir.is_symlink() or pkg_dir.is_file():
            pkg_dir.unlink()
        pkg_dir.mkdir(parents=True, exist_ok=True)
        if (rel_dir / "packages" / "data").is_dir():
            data_link = pkg_dir / "data"
            if data_link.exists() and not data_link.is_symlink() and data_link.is_dir():
                shutil.rmtree(data_link)
            atomic_symlink(rel_dir / "packages" / "data", data_link)
    sub_dir = Path("/etc/chessalive-subdomains")
    if sub_dir.is_dir():
        for html in ("academies.html", "academies-demo.html"):
            src = rel_dir / "web" / html
            if src.is_file():
                atomic_symlink(src, sub_dir / html)


def prune_old_releases(keep_ids):
    if not RELEASES.is_dir():
        return
    for entry in RELEASES.iterdir():
        if entry.is_dir() and entry.name.startswith("release-") and entry.name not in keep_ids:
            shutil.rmtree(entry, ignore_errors=True)


def cmd_deploy(stage_path):
    stage = Path(stage_path)
    if stage.parent != Path("/tmp") or not stage.name.startswith("chessd-deploy-") or stage.is_symlink() or not stage.is_dir():
        raise ValueError(f"Invalid staging directory: {stage}")
    try:
        mark("promote_handoff", "running")
        rel_meta = read_json(stage / "release.json")
        manifest = read_json(stage / "manifest.json")
        rel_id = str(rel_meta.get("releaseId") or manifest.get("id") or f"release-{time.strftime('%Y%m%dt%H%M%Sz', time.gmtime())}")
        if not re.fullmatch(r"release-[a-z0-9._-]+", rel_id):
            rel_id = f"release-{time.strftime('%Y%m%dt%H%M%Sz', time.gmtime())}"

        rel_dir = RELEASES / rel_id
        tmp_dir = RELEASES / f".{rel_id}.staging.{os.getpid()}"
        if tmp_dir.exists():
            shutil.rmtree(tmp_dir)
        tmp_dir.mkdir(parents=True, exist_ok=True)

        chessd_src = stage / "chessd"
        if not chessd_src.is_file():
            raise RuntimeError("Staging directory missing chessd binary")
        shutil.copy2(chessd_src, tmp_dir / "chessd")
        os.chmod(tmp_dir / "chessd", 0o755)
        if (stage / "chessd-migrate").is_file():
            shutil.copy2(stage / "chessd-migrate", tmp_dir / "chessd-migrate")
            os.chmod(tmp_dir / "chessd-migrate", 0o755)
        if (stage / "web").is_dir():
            shutil.copytree(stage / "web", tmp_dir / "web", symlinks=False)
        if (stage / "packages").is_dir():
            shutil.copytree(stage / "packages", tmp_dir / "packages", symlinks=False)
        if (stage / "release.json").is_file():
            shutil.copy2(stage / "release.json", tmp_dir / "release.json")
        if (stage / "manifest.json").is_file():
            shutil.copy2(stage / "manifest.json", tmp_dir / "manifest.json")
        else:
            client_ver = read_json(tmp_dir / "web" / "asset-manifest.json").get("version")
            write_json_atomic(
                tmp_dir / "manifest.json",
                {
                    "id": rel_id,
                    "complete": True,
                    "createdAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                    "clientVersion": client_ver,
                    "build": rel_meta,
                },
            )

        if rel_dir.exists():
            shutil.rmtree(rel_dir)
        os.replace(tmp_dir, rel_dir)
        archive_client_assets(rel_dir)

        if (stage / "chessd.service").is_file():
            shutil.copy2(stage / "chessd.service", f"/etc/systemd/system/{SERVICE}.service")
            run("systemctl", "daemon-reload")

        state = read_json(STATE_FILE)
        prev = state.get("current") if isinstance(state.get("current"), dict) else None
        if prev and prev.get("id") == rel_id:
            prev = state.get("previous") if isinstance(state.get("previous"), dict) else None

        point_symlinks(rel_dir)
        run("systemctl", "enable", SERVICE)
        run("systemctl", "restart", SERVICE)
        mark("promote_handoff", "done")
        mark("promote_health", "running")

        ok, _ = wait_healthy()
        if not ok:
            # Automatic rollback to previous release if available
            if prev and (RELEASES / prev["id"] / "chessd").is_file():
                point_symlinks(RELEASES / prev["id"])
                run("systemctl", "restart", SERVICE, check=False)
                wait_healthy()
            raise RuntimeError(f"Health check failed on {HEALTH_URL} after restarting {SERVICE}; rolled back")

        new_current = {"id": rel_id, "slot": "prod", "port": 8080, "protocol": 2}
        new_state = {"schemaVersion": 1, "mode": "single", "current": new_current, "previous": prev}
        write_json_atomic(STATE_FILE, new_state, mode=0o600)
        write_json_atomic(ACTIVE_FILE, {"activeReleaseId": rel_id}, mode=0o644)
        keep = {rel_id}
        if prev and prev.get("id"):
            keep.add(prev["id"])
        prune_old_releases(keep)
        mark("promote_health", "done")
        print(f"Deployed single-slot release {rel_id} on {SERVICE}")
    finally:
        shutil.rmtree(stage, ignore_errors=True)


def cmd_rollback():
    mark("rollback_prepare", "running")
    state = read_json(STATE_FILE)
    current = state.get("current") if isinstance(state.get("current"), dict) else None
    previous = state.get("previous") if isinstance(state.get("previous"), dict) else None
    if not previous or not previous.get("id"):
        raise RuntimeError("No previous release available to roll back to")
    prev_dir = RELEASES / previous["id"]
    if not (prev_dir / "chessd").is_file():
        raise RuntimeError(f"Previous release directory incomplete: {prev_dir}")
    mark("rollback_prepare", "done")
    mark("rollback_restore", "running")

    point_symlinks(prev_dir)
    run("systemctl", "restart", SERVICE)
    mark("rollback_restore", "done")
    mark("rollback_health", "running")

    ok, _ = wait_healthy()
    if not ok:
        if current and (RELEASES / current["id"] / "chessd").is_file():
            point_symlinks(RELEASES / current["id"])
            run("systemctl", "restart", SERVICE, check=False)
        raise RuntimeError("Rollback health check failed; restored prior release")

    new_current = {"id": previous["id"], "slot": "prod", "port": 8080, "protocol": 2}
    new_prev = {"id": current["id"], "slot": "prod", "port": 8080, "protocol": 2} if current and current.get("id") else None
    write_json_atomic(STATE_FILE, {"schemaVersion": 1, "mode": "single", "current": new_current, "previous": new_prev}, mode=0o600)
    write_json_atomic(ACTIVE_FILE, {"activeReleaseId": new_current["id"]}, mode=0o644)
    mark("rollback_health", "done")
    print(f"Rolled back {SERVICE} to {new_current['id']}")


def cmd_status():
    state = read_json(STATE_FILE)
    current = state.get("current") if isinstance(state.get("current"), dict) else None
    previous = state.get("previous") if isinstance(state.get("previous"), dict) else None
    cur_info = release_info(current)
    prev_info = release_info(previous)
    prev_complete = bool(prev_info and prev_info.get("complete") and previous and (RELEASES / previous["id"] / "chessd").is_file())

    props = systemd_props(f"{SERVICE}.service")
    active_state = props.get("ActiveState", "unknown")
    token = read_metrics_token()
    metrics = scrape_metrics(8080, token) if active_state == "active" else {}
    healthy = False
    if active_state == "active":
        try:
            healthy = http_json(HEALTH_URL, timeout=2).get("ok") is True
        except Exception:
            healthy = False

    mem_bytes = parse_uint(props.get("MemoryCurrent")) or metrics.get("memoryBytes")
    peak_bytes = parse_uint(props.get("MemoryPeak"))
    cpu_ns = parse_uint(props.get("CPUUsageNSec"))
    cpu_sec = metrics.get("cpuSeconds") if metrics.get("cpuSeconds") is not None else (round(cpu_ns / 1e9, 2) if cpu_ns is not None else None)

    pod = {
        "id": "pod-prod",
        "slot": "prod",
        "name": f"Mumbai Prod · {SERVICE}",
        "kind": "single-slot",
        "endpoint": str(UNIX_SOCK) if UNIX_SOCK.exists() else "127.0.0.1:8080",
        "port": 8080,
        "role": "active",
        "state": "active" if (active_state == "active" and healthy) else active_state,
        "systemdState": active_state,
        "writer": active_state == "active",
        "releaseId": current.get("id") if current else None,
        "build": {
            "commitHash": (cur_info or {}).get("commitHash"),
            "commitMessage": (cur_info or {}).get("commitMessage"),
            "commitDate": (cur_info or {}).get("commitDate"),
            "version": (cur_info or {}).get("version"),
        },
        "traffic": {
            "trafficSharePercent": 100.0 if active_state == "active" else 0.0,
            "webSockets": metrics.get("webSockets", 0),
            "chatSockets": metrics.get("chatSockets", 0),
            "activeRequests": 0,
            "residentRooms": metrics.get("residentRooms", 0),
            "liveRooms": metrics.get("liveRooms", 0),
            "httpRequestsTotal": metrics.get("httpRequestsTotal"),
            "httpResponseBytesTotal": metrics.get("httpResponseBytesTotal"),
        },
        "resources": {
            "memoryBytes": mem_bytes,
            "peakMemoryBytes": peak_bytes,
            "cpuSeconds": cpu_sec,
            "dbPoolInUse": metrics.get("dbPoolInUse"),
            "dbPoolIdle": metrics.get("dbPoolIdle"),
            "dbPoolMax": metrics.get("dbPoolMax") or 18,
            "dbBackgroundMax": 2,
            "dbWaitCount": metrics.get("dbWaitCount"),
            "dbWaitSeconds": metrics.get("dbWaitSeconds"),
        },
    }

    payload = {
        "available": prev_complete,
        "reason": "ready" if prev_complete else "no_complete_fallback",
        "requiresIdle": False,
        "current": cur_info,
        "previous": prev_info,
        "version": (prev_info or {}).get("version"),
        "topology": {
            "sampledAtMs": int(time.time() * 1000),
            "mode": "single-slot-unix",
            "autoDeployAllPods": True,
            "transactionPhase": None,
            "pods": [pod],
        },
    }
    print(json.dumps(payload))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("mode", choices=("deploy", "rollback", "status"))
    parser.add_argument("--stage")
    args = parser.parse_args()

    RELEASES.mkdir(parents=True, exist_ok=True)
    if args.mode == "status":
        cmd_status()
        return

    with open(LOCK_FILE, "w") as lf:
        fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        if args.mode == "deploy":
            if not args.stage:
                raise ValueError("--stage is required for deploy")
            cmd_deploy(args.stage)
        elif args.mode == "rollback":
            cmd_rollback()


if __name__ == "__main__":
    main()
