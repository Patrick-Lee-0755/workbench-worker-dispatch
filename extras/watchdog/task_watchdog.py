#!/usr/bin/env python3
"""Zero-token active-task, artifact-drop & EGO popup probe watchdog for Dev Assistant BOT.

Follows low-token-automation L0/L1 engineering rules:
- Zero AI / zero external dependencies (stdlib Python only).
- Independent fcntl.flock non-blocking lock acquired BEFORE reading state.
- Atomic fsync + os.replace state writes.
- Permanent silence per unique fingerprint (never re-wakes on unchanged alerts).
- Read-only EGO browser popup probe ONLY runs when active in_progress tasks exist (0 cost when idle).
- Only wakes BOT via `workbench watch` + `workbench report-done` on real actionable drops/popups/stalls.

Exit codes:
  0 -> [STATUS=WAKE]  Real actionable finding (unhandled artifact drop, EGO popup/approval, or stall).
  1 -> [STATUS=CLEAR] Nothing new / already notified fingerprint / lock busy (0 Token).
  2 -> [STATUS=RETRY] Transient command/IO failure; state left untouched.
"""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import time
import uuid
from pathlib import Path
from typing import Any

SCRIPT_DIR = Path(__file__).resolve().parent
PLACEHOLDER_THREAD_IDS = {
    "00000000-0000-7000-8000-000000000001",
    "00000000-0000-7000-8000-000000000002",
    "00000000-0000-0000-0000-000000000000",
}
PLACEHOLDER_PREFIX = "00000000-0000-"
UUID_RE = re.compile(r"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$", re.IGNORECASE)
BOT_THREAD_ID = os.environ.get("WATCHDOG_BOT_THREAD_ID", "").strip()
BOT_OFFICE_DIR = Path(os.environ.get("WATCHDOG_OFFICE_DIR", ".")).expanduser()
WATCHDOG_DIR = BOT_OFFICE_DIR / "watchdog"
STATE_FILE = WATCHDOG_DIR / "state.json"
LOCK_FILE = WATCHDOG_DIR / "watchdog.lock"
EGO_PROBE_SCRIPT = SCRIPT_DIR / "probe_ego_prompts.mjs"
PREP_ROOT = Path(os.environ.get("WATCHDOG_PREP_ROOT", str(BOT_OFFICE_DIR / "ReleasePreparation"))).expanduser()

ARTIFACT_GRACE_SECONDS = 90        # Give primary watcher 90s before watchdog steps in
ARTIFACT_MAX_AGE_SECONDS = 86400   # Ignore artifacts older than 24h
STALL_THRESHOLD_SECONDS = 2700     # 45 minutes with no update and no recent artifact activity
UNBLOCKED_PLANNED_GRACE_SECONDS = 600   # 10 minutes before nudging an unblocked planned task
STALE_BACKLOG_SECONDS = 7 * 86400  # 7 days with no update for planned/waiting backlog items
MAX_FINGERPRINTS = 512

DEP_BEFORE_RE = re.compile(r"(?:依赖|排在|等待|待|之后|合入后|上线后)[^。；\n]{0,24}#(\d{3,4})\b(?!-[A-Za-z0-9])")
DEP_AFTER_RE = re.compile(r"#(\d{3,4})\b(?!-[A-Za-z0-9])[^。；\n]{0,16}(?:合入后|上线后|完成后|收口后|之后)")

ARTIFACT_PATTERNS = (
    "DONE.json",
    "DIAGNOSIS.json",
    "review1-*.json",
    "review2-*.json",
)


def atomic_write_json(path: Path, payload: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=str(path.parent), prefix=f".{path.name}.", suffix=".tmp")
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f, ensure_ascii=False, indent=2)
            f.flush()
            os.fsync(f.fileno())
        os.chmod(tmp, 0o600)
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def try_lock(lock_path: Path):
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    f = open(lock_path, "a+", encoding="utf-8")
    try:
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        return f
    except BlockingIOError:
        f.close()
        return None


def load_state(state_path: Path) -> dict[str, Any]:
    if not state_path.exists():
        return {"version": 1, "fingerprints": {}}
    try:
        data = json.loads(state_path.read_text(encoding="utf-8"))
        if not isinstance(data, dict) or not isinstance(data.get("fingerprints"), dict):
            return {"version": 1, "fingerprints": {}}
        return data
    except Exception:
        return {"version": 1, "fingerprints": {}}


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def parse_terminal_artifact(path: Path) -> tuple[bool, str]:
    """Return (is_terminal, brief_label) if path is a valid completed/review JSON."""
    try:
        if not path.is_file() or path.stat().st_size < 16 or path.stat().st_size > 2_000_000:
            return False, ""
        raw = path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if not isinstance(data, dict):
            return False, ""
        verdict = data.get("verdict")
        if verdict in ("PASS", "BLOCK"):
            return True, f"{path.name}: verdict={verdict} blockers={len(data.get('blockers') or [])}"
        status = data.get("status")
        if status in ("completed", "blocked", "failed"):
            commit = str(data.get("integrationCommit") or data.get("commit") or "")[:8]
            extra = f" commit={commit}" if commit else ""
            return True, f"{path.name}: status={status}{extra}"
        return False, ""
    except Exception:
        return False, ""


def find_task_prep_dirs(prep_root: Path, seq: int) -> list[Path]:
    if not prep_root.is_dir():
        return []
    prefix = f"task{seq}-"
    matches: list[Path] = []
    for child in sorted(prep_root.iterdir()):
        if child.is_dir() and child.name.startswith(prefix):
            matches.append(child)
    return matches


def latest_dir_activity_ts(dirs: list[Path]) -> float:
    latest = 0.0
    for d in dirs:
        try:
            latest = max(latest, d.stat().st_mtime)
            for sub in d.iterdir():
                try:
                    latest = max(latest, sub.stat().st_mtime)
                except OSError:
                    continue
        except OSError:
            continue
    return latest


def run_ego_popup_probe(
    ego_bin: str,
    probe_script: Path,
    active_seqs: list[int],
) -> list[dict[str, Any]]:
    """Run zero-token read-only EGO browser probe for active task spaces."""
    if not active_seqs or not probe_script.is_file():
        return []
    try:
        script_src = probe_script.read_text(encoding="utf-8").replace(
            "__WATCHDOG_ACTIVE_SEQS__",
            json.dumps([str(s) for s in sorted(set(active_seqs))]),
        )
        proc = subprocess.run(
            [ego_bin, "nodejs"],
            input=script_src,
            capture_output=True,
            text=True,
            timeout=25,
            check=False,
        )
    except Exception:
        return []
    if proc.returncode != 0:
        return []
    for line in reversed(proc.stdout.splitlines()):
        if line.startswith("PROBE_JSON="):
            try:
                parsed = json.loads(line[len("PROBE_JSON="):])
                if isinstance(parsed, dict) and isinstance(parsed.get("findings"), list):
                    return parsed["findings"]
            except Exception:
                return []
    return []


def evaluate_ego_popups(
    items: list[dict[str, Any]],
    ego_findings: list[dict[str, Any]],
    known_fingerprints: dict[str, Any],
) -> list[dict[str, str]]:
    """Convert raw EGO popup probe hits into deduplicated watchdog findings."""
    seq_to_item: dict[str, dict[str, Any]] = {}
    for item in items:
        if str(item.get("status") or "") == "in_progress" and isinstance(item.get("seq"), int):
            seq_to_item[str(item["seq"])] = item

    out: list[dict[str, str]] = []
    kind_labels = {
        "dot_confirm": "Dot 网页弹出待确认选项",
        "gemini_approval": "Gemini 网页弹出权限审批按钮",
        "gemini_error": "Gemini 网页出现异常/额度提示",
        "gemini_done_no_file": "Gemini 网页似乎已回复完成但尚未落盘 JSON",
    }

    for hit in ego_findings:
        seq = str(hit.get("seq") or "")
        item = seq_to_item.get(seq)
        if not item:
            continue
        task_id = str(item.get("id") or "")
        title = str(item.get("title") or "").strip()[:60]
        kind = str(hit.get("kind") or "")
        space_id = hit.get("spaceId", "")
        options = hit.get("options") or []
        snippet = str(hit.get("snippet") or "").strip()[:180]
        if not kind or not task_id:
            continue

        # Normalize fingerprint on (task, kind, options, tail snippet) -> permanent silence if unchanged.
        fp_basis = f"ego:{task_id}:{kind}:{'|'.join(str(x) for x in options)}:{snippet[-100:]}"
        fp = sha256_text(fp_basis)
        if fp in known_fingerprints:
            continue

        label = kind_labels.get(kind, f"网页提醒({kind})")
        opt_str = f" 选项={options}" if options else ""
        out.append(
            {
                "kind": kind,
                "fingerprint": fp,
                "taskId": task_id,
                "seq": seq,
                "title": title,
                "artifact": "",
                "detail": f"#{seq}「{title}」在 EGO 空间 {space_id} 检测到：{label}{opt_str}（摘要：{snippet}）",
            }
        )
    return out


def extract_dependency_seqs(item: dict[str, Any]) -> list[int]:
    """Extract explicit prerequisite #seq numbers from summary (preferred) or description."""
    self_seq = item.get("seq")
    summary_text = str(item.get("summary") or "")
    text = summary_text if summary_text.strip() else str(item.get("description") or "")
    found: set[int] = set()
    for pat in (DEP_BEFORE_RE, DEP_AFTER_RE):
        for match in pat.finditer(text):
            dep = int(match.group(1))
            if dep != self_seq:
                found.add(dep)
    return sorted(found)


def evaluate_tasks(
    items: list[dict[str, Any]],
    prep_root: Path,
    known_fingerprints: dict[str, Any],
    now: float,
    ego_findings: list[dict[str, Any]] | None = None,
    closed_seqs: set[int] | None = None,
) -> list[dict[str, str]]:
    findings: list[dict[str, str]] = []
    dropped_seqs: set[str] = set()
    resolved_closed = (
        set(closed_seqs)
        if closed_seqs is not None
        else {
            int(x["seq"])
            for x in items
            if str(x.get("status") or "") in ("done", "cancelled") and isinstance(x.get("seq"), int)
        }
    )

    for item in items:
        status = str(item.get("status") or "")
        task_id = str(item.get("id") or "")
        seq = item.get("seq")
        title = str(item.get("title") or "").strip()[:80]
        updated_ms = item.get("updatedAt") or item.get("createdAt") or 0
        updated_sec = float(updated_ms) / 1000.0 if isinstance(updated_ms, (int, float)) else 0.0
        if not task_id or not isinstance(seq, int):
            continue

        # Rule 4a/4b: Zero-token backlog hygiene for planned/waiting items.
        if status in ("planned", "waiting") and updated_sec > 0:
            idle_sec = now - updated_sec
            if status == "planned" and idle_sec >= UNBLOCKED_PLANNED_GRACE_SECONDS:
                deps = extract_dependency_seqs(item)
                if deps and all(dep in resolved_closed for dep in deps):
                    dep_key = ",".join(str(d) for d in deps)
                    fp = sha256_text(f"unblocked:{task_id}:{dep_key}:{int(updated_ms)}")
                    if fp not in known_fingerprints:
                        dep_label = "/".join(f"#{d}" for d in deps)
                        findings.append(
                            {
                                "kind": "unblocked_planned",
                                "fingerprint": fp,
                                "taskId": task_id,
                                "seq": str(seq),
                                "title": title,
                                "artifact": "",
                                "detail": f"#{seq}「{title}」标注的前置 {dep_label} 已全部结单，请立即评估开工或更新真实依赖",
                            }
                        )
                    continue
            if idle_sec >= STALE_BACKLOG_SECONDS:
                fp = sha256_text(f"stale_backlog:{task_id}:{int(updated_ms)}")
                if fp not in known_fingerprints:
                    days = int(idle_sec // 86400)
                    findings.append(
                        {
                            "kind": "stale_backlog",
                            "fingerprint": fp,
                            "taskId": task_id,
                            "seq": str(seq),
                            "title": title,
                            "artifact": "",
                            "detail": f"#{seq}「{title}」（{status}）已超过 {days} 天无更新，请归档清理、重启推进或汇总拍板",
                        }
                    )
            continue

        if status != "in_progress":
            continue

        prep_dirs = find_task_prep_dirs(prep_root, seq)
        found_drop = False

        # Rule 1: Terminal artifact dropped after task updatedAt (+ grace period) but task still not advanced.
        for d in prep_dirs:
            candidates: list[Path] = []
            for pat in ARTIFACT_PATTERNS:
                candidates.extend(sorted(d.glob(pat)))
            for art in candidates:
                try:
                    st = art.stat()
                except OSError:
                    continue
                age = now - st.st_mtime
                if age < ARTIFACT_GRACE_SECONDS or age > ARTIFACT_MAX_AGE_SECONDS:
                    continue
                if st.st_mtime <= updated_sec + 5:
                    continue
                is_term, label = parse_terminal_artifact(art)
                if not is_term:
                    continue
                content_hash = sha256_text(art.read_text(encoding="utf-8", errors="ignore"))
                fp = sha256_text(f"drop:{task_id}:{art.name}:{content_hash}")
                found_drop = True
                dropped_seqs.add(str(seq))
                if fp in known_fingerprints:
                    continue
                findings.append(
                    {
                        "kind": "artifact_drop",
                        "fingerprint": fp,
                        "taskId": task_id,
                        "seq": str(seq),
                        "title": title,
                        "artifact": str(art),
                        "detail": f"#{seq}「{title}」检测到新终态产物已落盘但任务尚未推进（{label}）",
                    }
                )

        if found_drop:
            continue

        # Rule 2: Stalled in_progress task (no task update & no prep-dir activity for >= 45 min).
        if updated_sec > 0:
            last_activity = max(updated_sec, latest_dir_activity_ts(prep_dirs))
            idle_sec = now - last_activity
            if idle_sec >= STALL_THRESHOLD_SECONDS:
                fp = sha256_text(f"stall:{task_id}:{int(updated_ms)}")
                if fp not in known_fingerprints:
                    mins = int(idle_sec // 60)
                    findings.append(
                        {
                            "kind": "stalled",
                            "fingerprint": fp,
                            "taskId": task_id,
                            "seq": str(seq),
                            "title": title,
                            "artifact": "",
                            "detail": f"#{seq}「{title}」处于进行中已超过 {mins} 分钟无更新或新产物，请核查是否卡住或遗漏回信",
                        }
                    )

    # Rule 3: Zero-token EGO popup / approval / error findings (skip seqs that already dropped files).
    if ego_findings:
        filtered = [h for h in ego_findings if str(h.get("seq") or "") not in dropped_seqs]
        findings.extend(evaluate_ego_popups(items, filtered, known_fingerprints))

    return findings


def fetch_active_tasks(workbench_bin: str, office_dir: Path) -> list[dict[str, Any]]:
    proc = subprocess.run(
        [workbench_bin, "task-list", "--status", "all", "--limit", "100", "--json"],
        cwd=str(office_dir),
        capture_output=True,
        text=True,
        timeout=25,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"workbench task-list failed ({proc.returncode}): {proc.stderr.strip()[:200]}")
    raw = proc.stdout.strip()
    match = re.search(r"(\{[\s\S]*\}|\[[\s\S]*\])\s*$", raw)
    if not match:
        raise RuntimeError("workbench task-list returned non-JSON output")
    parsed = json.loads(match.group(1))
    if isinstance(parsed, dict) and isinstance(parsed.get("items"), list):
        return parsed["items"]
    if isinstance(parsed, list):
        return parsed
    raise RuntimeError("unexpected task-list JSON schema")


def dispatch_wakeup(workbench_bin: str, office_dir: Path, findings: list[dict[str, str]], bot_thread_id: str | None = None) -> None:
    target_bot = (bot_thread_id or BOT_THREAD_ID).strip()
    if not target_bot or target_bot.lower() in PLACEHOLDER_THREAD_IDS or target_bot.lower().startswith(PLACEHOLDER_PREFIX) or not UUID_RE.match(target_bot):
        raise ValueError("WATCHDOG_BOT_THREAD_ID / --bot-thread-id must be a valid non-placeholder UUID")
    worker_id = str(uuid.uuid4())
    # Never pass --task for planned/waiting backlog nudges: workbench watch/report-done
    # auto-transitions linked tasks into in_progress, causing a self-triggered stall alert.
    linkable_task = next(
        (f["taskId"] for f in findings if f.get("taskId") and f.get("kind") not in ("unblocked_planned", "stale_backlog")),
        "",
    )
    lines = ["[零Token看门狗提醒] 检测到需要核查/放行的活跃任务："]
    for idx, f in enumerate(findings, 1):
        lines.append(f"{idx}. {f['detail']}")
    summary = " ".join(lines)[:950]

    watch_cmd = [
        workbench_bin,
        "watch",
        "--worker",
        worker_id,
        "--bot",
        target_bot,
        "--title",
        "零Token防漏单与网页弹窗探针提醒",
    ]
    if linkable_task:
        watch_cmd.extend(["--task", linkable_task])
    watch_res = subprocess.run(
        watch_cmd,
        cwd=str(office_dir),
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if watch_res.returncode != 0:
        raise RuntimeError(f"workbench watch failed ({watch_res.returncode}): {watch_res.stderr.strip()[:200]}")

    cmd = [
        workbench_bin,
        "report-done",
        "--worker",
        worker_id,
        "--bot",
        target_bot,
        "--status",
        "completed",
        "--summary",
        summary,
    ]
    if linkable_task:
        cmd.extend(["--task", linkable_task])
    for f in findings:
        if f.get("artifact"):
            cmd.extend(["--artifact", f["artifact"]])
            break

    res = subprocess.run(
        cmd,
        cwd=str(office_dir),
        capture_output=True,
        text=True,
        timeout=20,
        check=False,
    )
    if res.returncode != 0:
        raise RuntimeError(f"workbench report-done failed ({res.returncode}): {res.stderr.strip()[:200]}")


def resolve_bin(name: str) -> str:
    for cand in (
        f"/Users/example/.local/bin/{name}",
        f"/opt/homebrew/bin/{name}",
        f"/usr/local/bin/{name}",
        os.path.expanduser(f"~/.local/bin/{name}"),
    ):
        if os.path.isfile(cand) and os.access(cand, os.X_OK):
            return cand
    return name


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Zero-token task & EGO popup watchdog")
    parser.add_argument("--precheck-only", action="store_true", help="Evaluate without sending wakeup or mutating state")
    parser.add_argument("--notify", action="store_true", help="Send async wakeup to BOT when findings exist")
    parser.add_argument("--skip-ego-probe", action="store_true", help="Skip EGO browser popup probe")
    parser.add_argument("--state-file", type=Path, default=None)
    parser.add_argument("--lock-file", type=Path, default=None)
    parser.add_argument("--prep-root", type=Path, default=None)
    parser.add_argument("--office-dir", type=Path, default=BOT_OFFICE_DIR)
    parser.add_argument("--probe-script", type=Path, default=None)
    parser.add_argument("--bot-thread-id", type=str, default=BOT_THREAD_ID)
    args = parser.parse_args(argv)

    office_dir = args.office_dir.expanduser()
    derived_wd_dir = office_dir / "watchdog"
    state_file = args.state_file if args.state_file is not None else derived_wd_dir / "state.json"
    lock_file = args.lock_file if args.lock_file is not None else derived_wd_dir / "watchdog.lock"
    prep_root = args.prep_root if args.prep_root is not None else Path(os.environ.get("WATCHDOG_PREP_ROOT", str(office_dir / "ReleasePreparation"))).expanduser()
    probe_script = args.probe_script if args.probe_script is not None else (
        derived_wd_dir / "probe_ego_prompts.mjs" if (derived_wd_dir / "probe_ego_prompts.mjs").is_file() else EGO_PROBE_SCRIPT
    )

    lock = try_lock(lock_file)
    if lock is None:
        print("[STATUS=CLEAR] lock busy, skipping")
        return 1

    try:
        state = load_state(state_file)
        known = state.setdefault("fingerprints", {})
        wb = resolve_bin("workbench")
        try:
            items = fetch_active_tasks(wb, office_dir)
        except Exception as exc:
            print(f"[STATUS=RETRY] transient fetch error: {exc}", file=sys.stderr)
            return 2

        in_progress_seqs = [
            int(item["seq"])
            for item in items
            if str(item.get("status") or "") == "in_progress" and isinstance(item.get("seq"), int)
        ]

        ego_findings: list[dict[str, Any]] = []
        if in_progress_seqs and not args.skip_ego_probe:
            ego_bin = resolve_bin("ego-browser")
            ego_findings = run_ego_popup_probe(ego_bin, probe_script, in_progress_seqs)

        now = time.time()
        findings = evaluate_tasks(items, prep_root, known, now, ego_findings=ego_findings)
        if not findings:
            print("[STATUS=CLEAR] no unhandled drops, popups or stalls")
            return 1

        if args.precheck_only or not args.notify:
            mode_label = "precheck" if args.precheck_only else "dry-run (pass --notify to dispatch)"
            print(f"[STATUS=WAKE] {mode_label} {len(findings)} finding(s): " + "; ".join(f["detail"] for f in findings))
            return 0

        try:
            dispatch_wakeup(wb, office_dir, findings, bot_thread_id=args.bot_thread_id)
        except Exception as exc:
            print(f"[STATUS=RETRY] wakeup dispatch failed: {exc}", file=sys.stderr)
            return 2

        for f in findings:
            known[f["fingerprint"]] = {"at": int(now), "kind": f["kind"], "seq": f["seq"]}

        if len(known) > MAX_FINGERPRINTS:
            ordered = sorted(known.items(), key=lambda kv: kv[1].get("at", 0))
            for k, _ in ordered[: len(known) - MAX_FINGERPRINTS]:
                known.pop(k, None)

        state["lastWakeAt"] = int(now)
        atomic_write_json(state_file, state)
        print(f"[STATUS=WAKE] notified {len(findings)} finding(s)")
        return 0
    finally:
        try:
            fcntl.flock(lock.fileno(), fcntl.LOCK_UN)
        except OSError:
            pass
        lock.close()


if __name__ == "__main__":
    sys.exit(main())
