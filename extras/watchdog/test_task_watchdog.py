#!/usr/bin/env python3
import fcntl
import json
import os
import tempfile
import unittest
from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import task_watchdog as wd


class TaskWatchdogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.prep = self.root / "prep"
        self.prep.mkdir()

    def tearDown(self):
        self.tmp.cleanup()

    def test_no_findings_for_fresh_in_progress_or_waiting(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-1", "seq": 344, "title": "Fresh active", "status": "in_progress", "updatedAt": (now - 300) * 1000},
            {"id": "item-2", "seq": 143, "title": "Recent waiting", "status": "waiting", "updatedAt": (now - 86400) * 1000},
        ]
        self.assertEqual(wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=[]), [])

    def test_detects_dropped_artifact_and_silences_same_fingerprint(self):
        now = 1_800_000_000.0
        d = self.prep / "task344-muse-test"
        d.mkdir()
        done = d / "DONE.json"
        done.write_text(json.dumps({"status": "completed", "integrationCommit": "abcdef123456"}), encoding="utf-8")
        os.utime(done, (now - 120, now - 120))

        items = [
            {"id": "item-344", "seq": 344, "title": "Muse", "status": "in_progress", "updatedAt": (now - 600) * 1000},
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now)
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["kind"], "artifact_drop")

        known = {f1[0]["fingerprint"]: {"at": int(now)}}
        f2 = wd.evaluate_tasks(items, self.prep, known, now + 600)
        self.assertEqual(f2, [])

    def test_detects_stalled_task_and_silences_until_updated(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-351", "seq": 351, "title": "Stalled", "status": "in_progress", "updatedAt": (now - 3000) * 1000},
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now)
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["kind"], "stalled")

        known = {f1[0]["fingerprint"]: {"at": int(now)}}
        self.assertEqual(wd.evaluate_tasks(items, self.prep, known, now + 3600), [])

    def test_detects_dot_popup_and_silences_same_fingerprint(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-351", "seq": 351, "title": "Tiered Memory", "status": "in_progress", "updatedAt": (now - 180) * 1000},
        ]
        ego_hits = [
            {
                "spaceId": 164,
                "seq": "351",
                "site": "dot",
                "kind": "dot_confirm",
                "options": ["允许集成树最小接线", "保持原文件范围"],
                "snippet": "这 3 个文件不在分工清单里。可以只在集成工作树补这 3 处吗？",
            }
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=ego_hits)
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["kind"], "dot_confirm")
        self.assertIn("EGO 空间 164", f1[0]["detail"])

        known = {f1[0]["fingerprint"]: {"at": int(now)}}
        self.assertEqual(wd.evaluate_tasks(items, self.prep, known, now + 120, ego_findings=ego_hits), [])

    def test_detects_gemini_approval_and_ignores_non_active_tasks(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-351", "seq": 351, "title": "Active", "status": "in_progress", "updatedAt": (now - 180) * 1000},
            {"id": "item-349", "seq": 349, "title": "Done", "status": "done", "updatedAt": (now - 180) * 1000},
        ]
        ego_hits = [
            {"spaceId": 169, "seq": "351", "site": "gemini", "kind": "gemini_approval", "options": ["允许"], "snippet": "请求运行命令"},
            {"spaceId": 163, "seq": "349", "site": "gemini", "kind": "gemini_approval", "options": ["允许"], "snippet": "已结单忽略"},
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=ego_hits)
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["seq"], "351")
        self.assertEqual(f1[0]["kind"], "gemini_approval")

    def test_popup_suppressed_when_artifact_already_dropped(self):
        now = 1_800_000_000.0
        d = self.prep / "task344-muse"
        d.mkdir()
        rev = d / "review1-gemini.json"
        rev.write_text(json.dumps({"verdict": "PASS", "blockers": []}), encoding="utf-8")
        os.utime(rev, (now - 120, now - 120))
        items = [{"id": "item-344", "seq": 344, "title": "Muse", "status": "in_progress", "updatedAt": (now - 600) * 1000}]
        ego_hits = [{"spaceId": 167, "seq": "344", "site": "gemini", "kind": "gemini_done_no_file", "options": [], "snippet": "PASS"}]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=ego_hits)
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["kind"], "artifact_drop")

    def test_lock_busy_returns_none(self):
        lock_path = self.root / "w.lock"
        f = open(lock_path, "a+", encoding="utf-8")
        fcntl.flock(f.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        try:
            self.assertIsNone(wd.try_lock(lock_path))
        finally:
            fcntl.flock(f.fileno(), fcntl.LOCK_UN)
            f.close()

    def test_corrupt_state_falls_back_safely(self):
        bad = self.root / "state.json"
        bad.write_text("{bad json", encoding="utf-8")
        loaded = wd.load_state(bad)
        self.assertEqual(loaded, {"version": 1, "fingerprints": {}})

    def test_detects_unblocked_planned_and_silences_same_fingerprint(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-455", "seq": 455, "title": "T1a", "status": "done", "updatedAt": (now - 1200) * 1000},
            {"id": "item-456", "seq": 456, "title": "T1b", "status": "planned", "summary": "排在 #455 上线后推进。", "updatedAt": (now - 900) * 1000},
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=[])
        self.assertEqual(len(f1), 1)
        self.assertEqual(f1[0]["kind"], "unblocked_planned")
        self.assertIn("#455", f1[0]["detail"])

        known = {f1[0]["fingerprint"]: {"at": int(now)}}
        self.assertEqual(wd.evaluate_tasks(items, self.prep, known, now + 3600, ego_findings=[]), [])

    def test_does_not_flag_planned_with_open_dependency(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-451", "seq": 451, "title": "Parent audit", "status": "done", "updatedAt": (now - 1200) * 1000},
            {"id": "item-473", "seq": 473, "title": "Fix", "status": "in_progress", "updatedAt": (now - 1200) * 1000},
            {"id": "item-457", "seq": 457, "title": "T1c", "status": "planned", "summary": "依赖 #473 合并后再启动。", "updatedAt": (now - 900) * 1000},
            {"id": "item-458", "seq": 458, "title": "T2a", "status": "planned", "summary": "排在 #451-T1c 之后。", "updatedAt": (now - 900) * 1000},
        ]
        self.assertEqual(wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=[]), [])

    def test_detects_stale_backlog_after_7_days_and_silences(self):
        now = 1_800_000_000.0
        items = [
            {"id": "item-145", "seq": 145, "title": "Old planned", "status": "planned", "summary": "旧单", "updatedAt": (now - 8 * 86400) * 1000},
            {"id": "item-143", "seq": 143, "title": "Old waiting", "status": "waiting", "summary": "旧设计", "updatedAt": (now - 9 * 86400) * 1000},
        ]
        f1 = wd.evaluate_tasks(items, self.prep, {}, now, ego_findings=[])
        self.assertEqual(len(f1), 2)
        self.assertEqual({f["kind"] for f in f1}, {"stale_backlog"})
        known = {f["fingerprint"]: {"at": int(now)} for f in f1}
        self.assertEqual(wd.evaluate_tasks(items, self.prep, known, now + 86400, ego_findings=[]), [])

    def test_dispatch_wakeup_omits_task_flag_for_backlog_findings(self):
        from unittest import mock

        calls = []

        def fake_run(cmd, **kwargs):
            calls.append(cmd)
            return mock.Mock(returncode=0, stderr="")

        bot_tid = "11111111-1111-4111-8111-111111111111"
        with mock.patch.object(wd.subprocess, "run", side_effect=fake_run):
            wd.dispatch_wakeup(
                "workbench",
                Path("/tmp"),
                [{"kind": "unblocked_planned", "taskId": "item-479", "detail": "nudge", "fingerprint": "fp1"}],
                bot_thread_id=bot_tid,
            )
            wd.dispatch_wakeup(
                "workbench",
                Path("/tmp"),
                [{"kind": "stalled", "taskId": "item-457", "detail": "stall", "fingerprint": "fp2"}],
                bot_thread_id=bot_tid,
            )

        self.assertNotIn("--task", calls[0])
        self.assertNotIn("--task", calls[1])
        self.assertIn("--task", calls[2])
        self.assertIn("item-457", calls[2])
        self.assertIn("--task", calls[3])
        self.assertIn("item-457", calls[3])

    def test_dispatch_wakeup_fails_if_watch_fails_and_rejects_placeholder_bot(self):
        from unittest import mock

        with self.assertRaises(ValueError):
            wd.dispatch_wakeup("workbench", Path("/tmp"), [{"kind": "stalled", "detail": "x"}], bot_thread_id="00000000-0000-7000-8000-000000000001")

        bot_tid = "11111111-1111-4111-8111-111111111111"
        with mock.patch.object(wd.subprocess, "run", return_value=mock.Mock(returncode=1, stderr="watch boom")):
            with self.assertRaises(RuntimeError):
                wd.dispatch_wakeup("workbench", Path("/tmp"), [{"kind": "stalled", "detail": "x"}], bot_thread_id=bot_tid)

    def test_default_dry_run_does_not_persist_fingerprints(self):
        from unittest import mock

        office_dir = self.root / "office"
        office_dir.mkdir()
        state_file = office_dir / "watchdog" / "state.json"
        now = 1_800_000_000.0
        stalled_item = [{"id": "item-99", "seq": 99, "title": "Stalled", "status": "in_progress", "updatedAt": (now - 3600) * 1000}]

        with mock.patch.object(wd, "fetch_active_tasks", return_value=stalled_item), mock.patch.object(wd.time, "time", return_value=now):
            code1 = wd.main(["--office-dir", str(office_dir), "--skip-ego-probe"])
            code2 = wd.main(["--office-dir", str(office_dir), "--skip-ego-probe"])

        self.assertEqual(code1, 0)
        self.assertEqual(code2, 0)
        self.assertFalse(state_file.exists())

    def test_rejects_second_placeholder_and_env_example_default(self):
        from unittest import mock
        import re

        with self.assertRaises(ValueError):
            wd.dispatch_wakeup("workbench", Path("/tmp"), [{"kind": "stalled", "detail": "x"}], bot_thread_id="00000000-0000-7000-8000-000000000002")

        env_example = Path(__file__).resolve().parents[1] / "examples" / "workbench-dispatch.env.example"
        text = env_example.read_text(encoding="utf-8")
        m = re.search(r"^\s*#?\s*WATCHDOG_BOT_THREAD_ID=(.*)$", text, re.MULTILINE)
        self.assertIsNotNone(m)
        raw_val = m.group(1).strip().strip('"').strip("'")

        office_dir = self.root / "office-env"
        office_dir.mkdir()
        state_file = office_dir / "watchdog" / "state.json"
        now = 1_800_000_000.0
        stalled_item = [{"id": "item-77", "seq": 77, "title": "Stalled", "status": "in_progress", "updatedAt": (now - 3600) * 1000}]
        with mock.patch.object(wd, "fetch_active_tasks", return_value=stalled_item), \
                mock.patch.object(wd.time, "time", return_value=now), \
                mock.patch.object(wd.subprocess, "run") as mock_run:
            code = wd.main(["--office-dir", str(office_dir), "--skip-ego-probe", "--notify", "--bot-thread-id", raw_val])

        self.assertEqual(code, 2)
        mock_run.assert_not_called()
        self.assertFalse(state_file.exists())


if __name__ == "__main__":
    unittest.main()
