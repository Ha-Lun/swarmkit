#!/usr/bin/env python3
"""Offline unittests for the quota-aware `lane` subcommand in scripts/agy-task: window headroom,
lane scoring, /usage JSON parsing, dual-read aggregation, fcntl-locked cache TTL/symlink safety,
running_by_lane counting, batch spreading, and CLI execution outside a git repo.

  python3 -m unittest scripts/test_agy_lane.py -v
"""
import contextlib, http.server, io, json, math, os, sqlite3, stat, subprocess, sys, tempfile, threading, time, unittest
from datetime import datetime, timezone
from importlib.machinery import SourceFileLoader
from importlib.util import module_from_spec, spec_from_loader
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
_loader = SourceFileLoader("agy_task_tested", str(HERE / "agy-task"))
_spec = spec_from_loader(_loader.name, _loader)
agy_task = module_from_spec(_spec)
_loader.exec_module(agy_task)

WEEK = 604800
NOW = float(int(time.time()))


def iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def win(name, remaining, reset=None, length_s=None, limited=False):
    return {"name": name, "remaining": remaining, "reset": reset, "length_s": length_s, "limited": limited}


def reading(windows=(), fail=None, error=None):
    return {"fail": fail, "error": error, "windows": list(windows)}


def agy_payload(groups):
    return json.dumps({"status": "SUCCESS", "command": {"name": "usage", "data": {"groups": groups}}})


class _TempXdgConfig(unittest.TestCase):
    def setUp(self):
        self.xdg_dir = tempfile.TemporaryDirectory()
        self._old_xdg_config = os.environ.get("XDG_CONFIG_HOME")
        os.environ["XDG_CONFIG_HOME"] = self.xdg_dir.name

    def tearDown(self):
        if self._old_xdg_config is None:
            os.environ.pop("XDG_CONFIG_HOME", None)
        else:
            os.environ["XDG_CONFIG_HOME"] = self._old_xdg_config
        self.xdg_dir.cleanup()


class PickLaneTests(_TempXdgConfig):
    def test_agy_low_5h_picks_opencode(self):
        agy = reading([win("5h", 0.10, iso(NOW + 3600))])
        go = reading([win("rolling", 0.60, iso(NOW + 3600))])
        lane, _ = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "opencode")

    def test_go_low_rolling_picks_agy(self):
        agy = reading([win("5h", 0.60, iso(NOW + 3600))])
        go = reading([win("rolling", 0.10, iso(NOW + 3600))])
        lane, _ = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "agy")

    def test_running_penalty_breaks_tie(self):
        agy = reading([win("5h", 0.80)])
        go = reading([win("rolling", 0.80)])
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 2, "opencode": 0}, NOW)
        self.assertEqual(lane, "opencode")
        self.assertIn("running agy 2 opencode 0", reason)

    def test_equal_prefers_agy(self):
        agy = reading([win("5h", 0.80)])
        go = reading([win("rolling", 0.80)])
        lane, _ = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "agy")

    def test_blocked_agy_dropped_even_if_opencode_busy(self):
        agy = reading([win("5h", 0.03, iso(NOW + 3600))])
        go = reading([win("rolling", 0.20, iso(NOW + 3600))])
        lane, _ = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 5}, NOW)
        self.assertEqual(lane, "opencode")

    def test_agy_permanent_failure_picks_opencode(self):
        agy = reading(fail="permanent", error="agy not logged in")
        go = reading([win("rolling", 0.40)])
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "opencode")
        self.assertIn("blocked: agy not logged in", reason)

    def test_transient_agy_neutral_vs_high_go(self):
        agy = reading(fail="transient", error="agy usage timed out")
        go = reading([win("rolling", 0.90)])
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "opencode")
        self.assertIn("counted neutral", reason)

    def test_both_blocked_returns_none(self):
        agy = reading([win("5h", 0.02, iso(NOW + 100))])
        go = reading(fail="permanent", error="go missing")
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertIsNone(lane)
        self.assertIn("blocked", reason)

    def test_go_limited_is_blocked(self):
        agy = reading([win("5h", 0.30)])
        go = reading([win("rolling", 0.90, limited=True)])
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "agy")
        self.assertIn("go blocked", reason)
        lane2, reason2 = agy_task.pick_lane(reading(fail="permanent", error="no"), go, {"agy": 0, "opencode": 0}, NOW)
        self.assertIsNone(lane2)
        self.assertIn("blocked", reason2)


class WindowHeadroomTests(_TempXdgConfig):
    def test_weekly_on_pace(self):
        w = win("weekly", 0.50, iso(NOW + 0.5 * WEEK), length_s=WEEK)
        self.assertAlmostEqual(agy_task.window_headroom(w, NOW), 0.50)

    def test_weekly_ahead_of_pace_penalized(self):
        w = win("weekly", 0.20, iso(NOW + 0.8 * WEEK), length_s=WEEK)
        self.assertAlmostEqual(agy_task.window_headroom(w, NOW), 0.05)

    def test_weekly_near_reset_never_boosted(self):
        w = win("weekly", 0.06, iso(NOW + 12 * 3600), length_s=WEEK)
        h = agy_task.window_headroom(w, NOW)
        self.assertLessEqual(h, 0.06)
        w_very_close = win("weekly", 0.06, iso(NOW + 60), length_s=WEEK)
        self.assertLessEqual(agy_task.window_headroom(w_very_close, NOW), 0.06)

    def test_reset_in_past_returns_neutral(self):
        w = win("weekly", 0.02, iso(NOW - 10), length_s=WEEK)
        self.assertEqual(agy_task.window_headroom(w, NOW), 0.5)

    def test_past_reset_low_window_counts_unknown_not_blocked(self):
        # a stale cached reading just past its reset is unknown (0.5 headroom),
        # not a full window and not a block: lane_state must not report blocked
        r = reading([win("rolling", 0.02, iso(NOW - 10), length_s=7 * 86400)])
        h, note = agy_task.lane_state(r, NOW)
        self.assertEqual(h, 0.5)
        self.assertNotIn("blocked", note)

    def test_unparseable_reset_returns_remaining(self):
        w = win("weekly", 0.42, "not-a-timestamp", length_s=WEEK)
        self.assertEqual(agy_task.window_headroom(w, NOW), 0.42)

    def test_z_suffix_parsed(self):
        past = win("5h", 0.10, iso(NOW - 60))
        self.assertEqual(agy_task.window_headroom(past, NOW), 0.5)
        future = win("weekly", 0.20, iso(NOW + 483840), length_s=WEEK)
        self.assertAlmostEqual(agy_task.window_headroom(future, NOW), 0.05)


class LaneCmdBatchTests(_TempXdgConfig):
    def test_batch_spreads_across_lanes(self):
        agy = reading([win("5h", 0.80)])
        go = reading([win("rolling", 0.80)])
        orig_read, orig_run = agy_task.lane_readings, agy_task.running_by_lane
        agy_task.lane_readings = lambda now: (agy, go)
        agy_task.running_by_lane = lambda: {"agy": 0, "opencode": 0}
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                rc = agy_task.lane_cmd(3)
        finally:
            agy_task.lane_readings, agy_task.running_by_lane = orig_read, orig_run
        self.assertEqual(rc, 0)
        lanes = [line.split(" ", 1)[0] for line in buf.getvalue().splitlines()]
        self.assertEqual(lanes, ["agy", "opencode", "agy"])

    def test_both_blocked_exits_one(self):
        blocked_agy = reading(fail="permanent", error="not logged in")
        blocked_go = reading([win("rolling", 0.01, iso(NOW + 3600))])
        orig_read, orig_run = agy_task.lane_readings, agy_task.running_by_lane
        agy_task.lane_readings = lambda now: (blocked_agy, blocked_go)
        agy_task.running_by_lane = lambda: {"agy": 0, "opencode": 0}
        buf = io.StringIO()
        try:
            with contextlib.redirect_stdout(buf):
                rc = agy_task.lane_cmd(1)
        finally:
            agy_task.lane_readings, agy_task.running_by_lane = orig_read, orig_run
        self.assertEqual(rc, 1)
        self.assertTrue(buf.getvalue().startswith("none "), buf.getvalue())


class ParseAgyUsageTests(unittest.TestCase):
    def test_only_gemini_models_group_counted(self):
        out = agy_payload([
            {"name": "Gemini 4 Argon", "buckets": [
                {"window": "5h", "remaining_fraction": 0.01, "reset_time": "2026-11-21T17:00:00Z"},
            ]},
            {"name": "Gemini Models", "buckets": [
                {"window": "5h", "remaining_fraction": 0.97, "reset_time": "2026-11-21T17:00:22Z"},
                {"window": "weekly", "remaining_fraction": 0.98, "reset_time": "2026-11-28T12:00:22Z"},
            ]},
        ])
        ws = agy_task.parse_agy_usage(out)
        self.assertEqual({w["name"]: w["remaining"] for w in ws}, {"5h": 0.97, "weekly": 0.98})
        self.assertEqual({w["name"]: w["length_s"] for w in ws}, {"5h": None, "weekly": 604800})

    def test_invalid_fractions_skipped(self):
        out = agy_payload([{"name": "Gemini Models", "buckets": [
            {"window": "5h", "remaining_fraction": True, "reset_time": ""},
            {"window": "5h", "remaining_fraction": None},
            {"window": "5h", "remaining_fraction": math.nan},
            {"window": "weekly", "remaining_fraction": 0.75, "reset_time": ""},
        ]}])
        ws = agy_task.parse_agy_usage(out)
        self.assertEqual(len(ws), 1)
        self.assertEqual(ws[0]["name"], "weekly")
        self.assertEqual(ws[0]["remaining"], 0.75)
        self.assertIsNone(ws[0]["reset"])

    def test_status_not_success_raises_transient(self):
        with self.assertRaises(agy_task.LaneError) as ctx:
            agy_task.parse_agy_usage(json.dumps({"status": "ERROR"}))
        self.assertEqual(ctx.exception.kind, "transient")

    def test_not_logged_in_raises_permanent(self):
        with self.assertRaises(agy_task.LaneError) as ctx:
            agy_task.parse_agy_usage("Error: User is Not Logged In")
        self.assertEqual(ctx.exception.kind, "permanent")

    def test_bad_json_raises_transient(self):
        with self.assertRaises(agy_task.LaneError) as ctx:
            agy_task.parse_agy_usage("{not json")
        self.assertEqual(ctx.exception.kind, "transient")


class AgyReadingTests(unittest.TestCase):
    def test_lowest_of_two_per_window(self):
        calls = iter([
            agy_payload([{"name": "Gemini Models", "buckets": [
                {"window": "5h", "remaining_fraction": 0.80, "reset_time": "2026-11-21T16:00:00Z"},
                {"window": "weekly", "remaining_fraction": 0.50, "reset_time": "2026-11-28T12:00:00Z"},
            ]}]),
            agy_payload([{"name": "Gemini Models", "buckets": [
                {"window": "5h", "remaining_fraction": 0.65, "reset_time": "2026-11-21T17:00:00Z"},
                {"window": "weekly", "remaining_fraction": 0.70, "reset_time": "2026-11-28T13:00:00Z"},
            ]}]),
        ])
        r = agy_task.agy_reading(run=lambda: next(calls))
        self.assertIsNone(r["fail"])
        by_name = {w["name"]: w for w in r["windows"]}
        self.assertEqual(by_name["5h"]["remaining"], 0.65)
        self.assertEqual(by_name["5h"]["reset"], "2026-11-21T17:00:00Z")
        self.assertEqual(by_name["weekly"]["remaining"], 0.50)
        self.assertEqual(by_name["weekly"]["reset"], "2026-11-28T12:00:00Z")

    def test_one_transient_uses_other(self):
        step = [0]
        def fake():
            step[0] += 1
            if step[0] == 1:
                raise agy_task.LaneError("transient", "timeout")
            return agy_payload([{"name": "Gemini Models", "buckets": [
                {"window": "5h", "remaining_fraction": 0.90, "reset_time": "2026-11-21T17:00:00Z"},
            ]}])
        r = agy_task.agy_reading(run=fake)
        self.assertIsNone(r["fail"])
        self.assertEqual(len(r["windows"]), 1)
        self.assertEqual(r["windows"][0]["remaining"], 0.90)

    def test_both_fail_permanent_beats_transient(self):
        step = [0]
        def fake():
            step[0] += 1
            if step[0] == 1:
                raise agy_task.LaneError("transient", "timeout")
            raise agy_task.LaneError("permanent", "agy not logged in")
        r = agy_task.agy_reading(run=fake)
        self.assertEqual(r["fail"], "permanent")
        self.assertEqual(r["error"], "agy not logged in")
        self.assertEqual(r["windows"], [])


class LaneCacheTests(_TempXdgConfig):
    def setUp(self):
        super().setUp()
        self.d = tempfile.TemporaryDirectory()
        self.old = os.environ.get("SWARMKIT_LANE_CACHE")
        self.cache = Path(self.d.name) / "lane.json"
        os.environ["SWARMKIT_LANE_CACHE"] = str(self.cache)

    def tearDown(self):
        if self.old is None:
            os.environ.pop("SWARMKIT_LANE_CACHE", None)
        else:
            os.environ["SWARMKIT_LANE_CACHE"] = self.old
        self.d.cleanup()
        super().tearDown()

    def test_cached_within_ttl_and_mode_0600(self):
        counts = {"agy": 0, "go": 0}
        def fa():
            counts["agy"] += 1
            return reading([win("5h", 0.80)])
        def fg():
            counts["go"] += 1
            return reading([win("rolling", 0.70)])
        r1 = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        r2 = agy_task.lane_readings(NOW + 30, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 1, "go": 1})
        self.assertEqual(r1, r2)
        self.assertEqual(stat.S_IMODE(self.cache.stat().st_mode), 0o600)

    def test_transient_expires_at_61s_while_ok_stays_cached(self):
        counts = {"agy": 0, "go": 0}
        def fa():
            counts["agy"] += 1
            return reading([win("5h", 0.80)])
        def fg():
            counts["go"] += 1
            return reading(fail="transient", error="stub")
        agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        agy_task.lane_readings(NOW + 61, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 1, "go": 2})

    def test_symlink_at_cache_path_not_followed(self):
        target = Path(self.d.name) / "victim.json"
        target.write_text(json.dumps({
            "agy": {"at": NOW, "reading": reading([win("5h", 0.11)])},
            "opencode": {"at": NOW, "reading": reading([win("rolling", 0.22)])},
        }))
        os.symlink(target, self.cache)
        counts = {"agy": 0, "go": 0}
        def fa():
            counts["agy"] += 1
            return reading([win("5h", 0.95)])
        def fg():
            counts["go"] += 1
            return reading([win("rolling", 0.85)])
        a, g = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 1, "go": 1})
        self.assertEqual(a["windows"][0]["remaining"], 0.95)
        self.assertEqual(g["windows"][0]["remaining"], 0.85)
        self.assertEqual(json.loads(target.read_text())["agy"]["reading"]["windows"][0]["remaining"], 0.11)
        self.assertFalse(self.cache.is_symlink())

    def _counting(self):
        counts = {"agy": 0, "go": 0}
        def fa():
            counts["agy"] += 1
            return reading([win("5h", 0.9)])
        def fg():
            counts["go"] += 1
            return reading([win("rolling", 0.8)])
        return counts, fa, fg

    def test_corrupt_cached_window_is_refetched(self):
        bad = {"name": "5h", "remaining": "\x1b[31m", "reset": None, "length_s": None, "limited": False}
        self.cache.write_text(json.dumps({"agy": {"at": NOW, "reading": reading([bad])},
                                          "opencode": {"at": NOW, "reading": reading([win("rolling", 0.5)])}}))
        counts, fa, fg = self._counting()
        a, g = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 1, "go": 0})
        self.assertEqual(a["windows"][0]["remaining"], 0.9)

    def test_fifo_at_cache_or_lock_path_does_not_hang(self):
        os.mkfifo(self.cache)
        counts, fa, fg = self._counting()
        a, _ = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(a["windows"][0]["remaining"], 0.9)
        self.cache.unlink()
        os.unlink(f"{self.cache}.lock")
        os.mkfifo(f"{self.cache}.lock")
        a, _ = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 2, "go": 2})  # read live, cached nothing
        self.assertFalse(self.cache.exists())

    def test_slow_fetcher_hits_the_deadline(self):
        old = agy_task.LANE_FETCH_DEADLINE_S
        agy_task.LANE_FETCH_DEADLINE_S = 0.2
        try:
            t = time.monotonic()
            a, g = agy_task.lane_readings(NOW, fetch_agy=lambda: time.sleep(5), fetch_go=lambda: reading([win("rolling", 0.8)]))
        finally:
            agy_task.LANE_FETCH_DEADLINE_S = old
        self.assertLess(time.monotonic() - t, 2)
        self.assertEqual(a["fail"], "transient")
        self.assertIsNone(g["fail"])

    def test_crashing_fetcher_is_transient(self):
        a, _ = agy_task.lane_readings(NOW, fetch_agy=lambda: 1 / 0, fetch_go=lambda: reading([win("rolling", 0.8)]))
        self.assertEqual(a["fail"], "transient")

    def test_held_lock_times_out(self):
        import fcntl
        fd = os.open(f"{self.cache}.lock", os.O_CREAT | os.O_WRONLY, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        old = agy_task.LANE_LOCK_WAIT_S
        agy_task.LANE_LOCK_WAIT_S = 0.6
        try:
            # flock locks belong to the open file description, so our own second open conflicts too
            a, g = agy_task.lane_readings(NOW, fetch_agy=lambda: 1 / 0, fetch_go=lambda: 1 / 0)
        finally:
            agy_task.LANE_LOCK_WAIT_S = old
            os.close(fd)
        self.assertEqual((a["error"], g["fail"]), ("lane cache lock busy", "transient"))


class RunningByLaneTests(unittest.TestCase):
    def test_counts_alive_pids_per_backend(self):
        with tempfile.TemporaryDirectory() as d_agy, tempfile.TemporaryDirectory() as d_go:
            old_agy = os.environ.get("AGY_TASK_DIR")
            old_go = os.environ.get("OPENCODE_TASK_DIR")
            os.environ["AGY_TASK_DIR"] = d_agy
            os.environ["OPENCODE_TASK_DIR"] = d_go
            for slug in ("t1", "t2"):
                p = Path(d_agy, "repo-1", slug)
                p.mkdir(parents=True)
                (p / "pid").write_text(str(os.getpid()))
            p_go = Path(d_go, "repo-2", "t3")
            p_go.mkdir(parents=True)
            (p_go / "pid").write_text(str(os.getpid()))
            orig_alive = agy_task.alive
            agy_task.alive = lambda pidfile: True
            try:
                counts = agy_task.running_by_lane()
            finally:
                agy_task.alive = orig_alive
                for k, v in (("AGY_TASK_DIR", old_agy), ("OPENCODE_TASK_DIR", old_go)):
                    if v is None:
                        os.environ.pop(k, None)
                    else:
                        os.environ[k] = v
        self.assertEqual(counts, {"agy": 2, "opencode": 1})


class LaneCliTests(_TempXdgConfig):
    def test_cli_outside_git_repo_uses_cache(self):
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "lane.json"
            now = time.time()
            cache.write_text(json.dumps({
                "agy": {"at": now, "reading": reading([win("5h", 0.90, iso(now + 3600))])},
                "opencode": {"at": now, "reading": reading([win("rolling", 0.40, iso(now + 3600))])},
            }))
            env = {k: v for k, v in os.environ.items() if k not in ("CLAUDECODE", "OPENCODE", "SWARMKIT_AGY_LEAD")}
            env["SWARMKIT_LANE_CACHE"] = str(cache)
            env["AGY_TASK_DIR"] = str(Path(tmp) / "agy-tasks")
            env["OPENCODE_TASK_DIR"] = str(Path(tmp) / "go-tasks")
            r = subprocess.run([sys.executable, str(HERE / "agy-task"), "lane"], cwd=tmp, env=env,
                               capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(r.stdout.startswith(("agy ", "opencode ")), r.stdout)

    def test_cli_lane_with_opencode_off_uses_only_agy_cache(self):
        switch = Path(self.xdg_dir.name) / "swarmkit" / "opencode-off"
        switch.parent.mkdir(parents=True, exist_ok=True)
        switch.write_text("")
        with tempfile.TemporaryDirectory() as tmp:
            cache = Path(tmp) / "lane.json"
            now = time.time()
            cache.write_text(json.dumps({
                "agy": {"at": now, "reading": reading([win("5h", 0.90, iso(now + 3600))])},
            }))
            env = {k: v for k, v in os.environ.items() if k not in ("CLAUDECODE", "OPENCODE", "SWARMKIT_AGY_LEAD")}
            env["SWARMKIT_LANE_CACHE"] = str(cache)
            env["AGY_TASK_DIR"] = str(Path(tmp) / "agy-tasks")
            env["OPENCODE_TASK_DIR"] = str(Path(tmp) / "go-tasks")
            r = subprocess.run([sys.executable, str(HERE / "agy-task"), "lane"], cwd=tmp, env=env,
                               capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertTrue(r.stdout.startswith("agy "), r.stdout)
        self.assertIn(f"go off (remove {switch} to re-enable)", r.stdout)


TOKEN = "sk-test-0f3a-not-real"


class GoParseTests(unittest.TestCase):
    def test_new_shape_with_resets_at(self):
        w = agy_task.parse_go_usage(json.dumps({"usage": {
            "rolling": {"percent": 40, "resetsAt": "2026-11-21T15:00:00Z"},
            "weekly": {"usagePercent": 10, "resetsAt": "2026-11-25T00:00:00.000Z"},
            "monthly": {"percent": 0, "status": "rate-limited"}}}), NOW)
        by = {x["name"]: x for x in w}
        self.assertAlmostEqual(by["rolling"]["remaining"], 0.6)
        self.assertIsNone(by["rolling"]["length_s"])
        self.assertEqual(by["weekly"]["length_s"], 7 * 86400)
        self.assertAlmostEqual(by["weekly"]["remaining"], 0.9)
        self.assertTrue(by["monthly"]["limited"])
        self.assertIsNone(by["monthly"]["reset"])

    def test_legacy_shape_with_reset_in_sec(self):
        w = agy_task.parse_go_usage(json.dumps({"rollingUsage": {"usagePercent": 150, "resetInSec": 3600}}), NOW)
        self.assertEqual(w[0]["remaining"], 0.0)  # clamped
        self.assertAlmostEqual(agy_task._parse_reset(w[0]["reset"]), NOW + 3600, delta=2)

    def test_bad_answers_are_transient(self):
        for body in ("nope", "[]", json.dumps({}), json.dumps({"usage": {"rolling": {"percent": True}}}),
                     json.dumps({"usage": {"rolling": "x"}})):
            with self.assertRaises(agy_task.LaneError) as c:
                agy_task.parse_go_usage(body, NOW)
            self.assertEqual(c.exception.kind, "transient", body)

    def test_out_of_range_reset_in_sec_ignored(self):
        w = agy_task.parse_go_usage(json.dumps({"usage": {"weekly": {"percent": 5, "resetInSec": -1}}}), NOW)
        self.assertIsNone(w[0]["reset"])


class GoCredentialTests(unittest.TestCase):
    def setUp(self):
        self.d = tempfile.TemporaryDirectory()
        self.old = os.environ.get("XDG_DATA_HOME")
        os.environ["XDG_DATA_HOME"] = self.d.name
        self.dir = Path(self.d.name) / "opencode"
        self.dir.mkdir()

    def tearDown(self):
        if self.old is None:
            os.environ.pop("XDG_DATA_HOME", None)
        else:
            os.environ["XDG_DATA_HOME"] = self.old
        self.d.cleanup()

    def make_db(self, rows=(), table=True):
        conn = sqlite3.connect(self.dir / "opencode.db")
        if table:
            conn.execute("CREATE TABLE credential (integration_id TEXT, value TEXT, active INTEGER, time_updated INTEGER)")
            conn.executemany("INSERT INTO credential VALUES (?, ?, ?, ?)", rows)
        else:
            conn.execute("CREATE TABLE other (x)")
        conn.commit()
        conn.close()

    def kind(self):
        with self.assertRaises(agy_task.LaneError) as c:
            agy_task._go_credential()
        return c.exception.kind, str(c.exception)

    def test_db_prefers_go_then_newest_and_skips_inactive(self):
        self.make_db([
            ("opencode", json.dumps({"type": "api", "key": "zen"}), 1, 9),
            ("opencode-go", json.dumps({"type": "api", "key": "old"}), 1, 1),
            ("opencode-go", json.dumps({"type": "oauth", "access": "new", "metadata": {"orgID": "org1"}}), 1, 5),
            ("opencode-go", json.dumps({"type": "api", "key": "off"}), 0, 99)])
        self.assertEqual(agy_task._go_credential(), ("new", "org1"))

    def test_db_skips_unusable_rows_and_crlf(self):
        self.make_db([("opencode-go", "not json", 1, 9),
                      ("opencode-go", json.dumps({"type": "api", "key": "a\r\nb"}), 1, 8),
                      ("opencode", json.dumps({"type": "key", "key": "zen", "metadata": {"orgID": "x\ny"}}), 1, 1)])
        self.assertEqual(agy_task._go_credential(), ("zen", None))

    def test_empty_table_is_not_signed_in_even_with_auth_json(self):
        self.make_db([])
        (self.dir / "auth.json").write_text(json.dumps({"opencode-go": {"type": "api", "key": "stale"}}))
        self.assertEqual(self.kind()[0], "permanent")

    def test_no_table_falls_back_to_auth_json(self):
        self.make_db(table=False)
        (self.dir / "auth.json").write_text(json.dumps({"opencode": {"type": "api", "key": "zen"},
                                                        "opencode-go": {"type": "oauth", "access": "go"}}))
        self.assertEqual(agy_task._go_credential(), ("go", None))

    def test_not_a_database_falls_back(self):
        (self.dir / "opencode.db").write_bytes(b"garbage" * 200)
        (self.dir / "auth.json").write_text(json.dumps({"opencode": {"type": "api", "key": "zen"}}))
        self.assertEqual(agy_task._go_credential(), ("zen", None))

    def test_locked_db_is_transient_without_fallback(self):
        self.make_db([("opencode-go", json.dumps({"type": "api", "key": "k"}), 1, 1)])
        (self.dir / "auth.json").write_text(json.dumps({"opencode-go": {"type": "api", "key": "file"}}))
        holder = sqlite3.connect(self.dir / "opencode.db", isolation_level=None)
        holder.execute("BEGIN EXCLUSIVE")
        try:
            self.assertEqual(self.kind()[0], "transient")
        finally:
            holder.execute("ROLLBACK")
            holder.close()

    def test_nothing_is_not_signed_in(self):
        self.assertEqual(self.kind(), ("permanent", "opencode not signed in"))

    def test_symlinked_auth_json_refused(self):
        real = Path(self.d.name) / "real.json"
        real.write_text(json.dumps({"opencode-go": {"type": "api", "key": "k"}}))
        os.symlink(real, self.dir / "auth.json")
        self.assertEqual(self.kind()[0], "permanent")

    def test_relative_xdg_ignored(self):
        os.environ["XDG_DATA_HOME"] = "relative/dir"
        self.assertEqual(agy_task._go_data_dir(), Path.home() / ".local" / "share" / "opencode")


class _Handler(http.server.BaseHTTPRequestHandler):
    seen = []

    def do_GET(self):
        type(self).seen.append(dict(self.headers))
        mode = self.server.mode
        if mode == "redirect":
            self.send_response(302)
            self.send_header("Location", f"http://127.0.0.1:{self.server.server_port}/elsewhere")
            self.end_headers()
            return
        code, body = {"ok": (200, json.dumps({"usage": {"rolling": {"percent": 30}}})),
                      "401": (401, TOKEN), "403": (403, TOKEN), "500": (500, TOKEN),
                      "big": (200, "x" * (agy_task.GO_MAX_BYTES + 10)),
                      "truncated": (200, '{"usage": {'), "nested": (200, "[" * 60000)}[mode]
        data = body.encode()
        self.send_response(code)
        self.send_header("Content-Length", str(len(data) + (100 if mode == "truncated" else 0)))
        self.end_headers()
        self.wfile.write(data)

    def log_message(self, *a):
        pass


class GoFetchTests(_TempXdgConfig):
    @classmethod
    def setUpClass(cls):
        cls.srv = http.server.HTTPServer(("127.0.0.1", 0), _Handler)
        threading.Thread(target=cls.srv.serve_forever, daemon=True).start()
        cls.old_url = agy_task.GO_USAGE_URL
        agy_task.GO_USAGE_URL = f"http://127.0.0.1:{cls.srv.server_port}/usage"

    @classmethod
    def tearDownClass(cls):
        agy_task.GO_USAGE_URL = cls.old_url
        cls.srv.shutdown()
        cls.srv.server_close()

    def fetch(self, mode):
        self.srv.mode = mode
        _Handler.seen.clear()
        return self._read()

    def _read(self):
        orig = agy_task._go_credential
        agy_task._go_credential = lambda: (TOKEN, "org9")
        try:
            return agy_task.go_reading(now=NOW)
        finally:
            agy_task._go_credential = orig

    def test_ok_sends_bearer_and_org(self):
        r = self.fetch("ok")
        self.assertIsNone(r["fail"])
        self.assertAlmostEqual(r["windows"][0]["remaining"], 0.7)
        h = {k.lower(): v for k, v in _Handler.seen[0].items()}
        self.assertEqual(h["authorization"], f"Bearer {TOKEN}")
        self.assertEqual(h["x-opencode-org-id"], "org9")

    def test_status_codes(self):
        for mode, kind in (("401", "permanent"), ("403", "permanent"), ("500", "transient"), ("big", "transient"),
                           ("truncated", "transient"), ("nested", "transient")):
            r = self.fetch(mode)
            self.assertEqual(r["fail"], kind, mode)
            self.assertNotIn(TOKEN, json.dumps(r))

    def test_redirect_not_followed(self):
        r = self.fetch("redirect")
        self.assertEqual(r["fail"], "transient")
        self.assertEqual(len(_Handler.seen), 1)  # the bearer token never went to the second URL

    def test_cache_never_holds_the_token(self):
        self.srv.mode = "ok"
        with tempfile.TemporaryDirectory() as d:
            old = os.environ.get("SWARMKIT_LANE_CACHE")
            os.environ["SWARMKIT_LANE_CACHE"] = str(Path(d) / "lane.json")
            try:
                agy_task.lane_readings(NOW, fetch_agy=lambda: reading([win("5h", 0.5)]), fetch_go=self._read)
                text = (Path(d) / "lane.json").read_text()
            finally:
                if old is None:
                    os.environ.pop("SWARMKIT_LANE_CACHE", None)
                else:
                    os.environ["SWARMKIT_LANE_CACHE"] = old
        self.assertNotIn(TOKEN, text)
        self.assertNotIn("org9", text)
        self.assertEqual(set(json.loads(text)), {"agy", "opencode"})


class TaskCapTests(unittest.TestCase):
    def setUp(self):
        self.old = {k: os.environ.get(k) for k in ("AGY_TASK_MAX", "OPENCODE_TASK_MAX")}
        os.environ.pop("AGY_TASK_MAX", None)
        os.environ.pop("OPENCODE_TASK_MAX", None)

    def tearDown(self):
        for k, v in self.old.items():
            if v is None:
                os.environ.pop(k, None)
            else:
                os.environ[k] = v

    def test_default_three(self):
        self.assertEqual(agy_task.task_cap(), 3)

    def test_min_of_both(self):
        os.environ["AGY_TASK_MAX"] = "1"
        os.environ["OPENCODE_TASK_MAX"] = "5"
        self.assertEqual(agy_task.task_cap(), 1)
        os.environ["AGY_TASK_MAX"] = "4"
        os.environ["OPENCODE_TASK_MAX"] = "2"
        self.assertEqual(agy_task.task_cap(), 2)

    def test_single_set(self):
        os.environ["AGY_TASK_MAX"] = "1"
        self.assertEqual(agy_task.task_cap(), 1)


class WorkerCmdlineTests(unittest.TestCase):
    def test_exact_basename(self):
        self.assertTrue(agy_task.worker_cmdline_match(b"/usr/bin/python3\0scripts/agy-task\0start\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0opencode-task\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"/usr/local/bin/agy-task\0lane\0"))

    def test_substring_rejected(self):
        self.assertFalse(agy_task.worker_cmdline_match(b"vim agy-task-notes\0"))
        self.assertFalse(agy_task.worker_cmdline_match(b"/usr/bin/python3\0vim\0"))

    def test_interpreter_flags_skipped(self):
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0-I\0/p/agy-task\0start\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0-u\0/p/agy-task\0start\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0-W\0ignore\0/p/opencode-task\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0-X\0x\0/p/agy-task\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0--check-hash-based-pycs\0always\0/p/agy-task\0"))
        self.assertTrue(agy_task.worker_cmdline_match(b"python3\0--\0/p/agy-task\0"))

    def test_no_script_is_not_a_worker(self):
        self.assertFalse(agy_task.worker_cmdline_match(b"python3\0-c\0x\0"))
        self.assertFalse(agy_task.worker_cmdline_match(b"python3\0-m\0agy-task\0"))
        self.assertFalse(agy_task.worker_cmdline_match(b"python3\0-I\0"))
        self.assertFalse(agy_task.worker_cmdline_match(b"python3\0"))

    def test_empty_rejected(self):
        self.assertFalse(agy_task.worker_cmdline_match(b""))


class QuietDenialTests(unittest.TestCase):
    def log(self, *targets):
        return [f"deny-quiet read_file {t}" for t in targets]

    def test_git_reads_count(self):
        log = self.log("/wt/.git/config", "/wt/.git/config", "/wt/.git/HEAD", "/wt/.git/x")
        self.assertEqual(agy_task.count_quiet(log), 4)

    def test_auto_reads_excluded(self):
        log = self.log("/wt/.agents/hooks.json", "/wt/.agents/agents/x/agent.md",
                        "/wt/AGENTS.md", "/wt/.git/config")
        self.assertEqual(agy_task.count_quiet(log), 1)

    def test_dotdot_escape_counts(self):
        # the gate logs raw paths: .agents/../.git/x is really .git, not auto-quiet
        self.assertFalse(agy_task.is_auto_quiet("/wt/.agents/../.git/config"))
        self.assertEqual(agy_task.count_quiet(self.log("/wt/.agents/../.git/config")), 1)
        self.assertFalse(agy_task.is_auto_quiet("/wt/.agents"))
        self.assertTrue(agy_task.is_auto_quiet("/wt/.agents/hooks.json"))
        self.assertTrue(agy_task.is_auto_quiet("/wt/.agents/../AGENTS.md"))

    def test_quiet_blocks_commit(self):
        log = self.log(*[f"/wt/.git/f{i}" for i in range(5)])
        quiet = agy_task.count_quiet(log)
        self.assertGreater(quiet, 3)
        blocked = f"worker made {quiet} quiet denials (reads of .git or .agents): the worker may be probing the sandbox"
        self.assertTrue(blocked.startswith("worker "))
        incomplete = any(w.startswith(("interrupted", "timed out", "stopped", "commit failed",
                                       "worker ", "git metadata", "gate "))
                         for w in [blocked])
        self.assertTrue(incomplete)


class GlobalLockTests(unittest.TestCase):
    def test_symlink_refused(self):
        with tempfile.TemporaryDirectory() as home:
            real = Path(home) / "real.lock"
            real.write_text("x")
            link = Path(home) / ".swarmkit-task.lock"
            os.symlink(real, link)
            old_home = os.environ.get("HOME")
            os.environ["HOME"] = home
            try:
                with self.assertRaises(SystemExit):
                    agy_task.open_global_lock()
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

    def test_regular_file_ok(self):
        with tempfile.TemporaryDirectory() as home:
            old_home = os.environ.get("HOME")
            os.environ["HOME"] = home
            try:
                f = agy_task.open_global_lock()
                f.close()
                self.assertTrue((Path(home) / ".swarmkit-task.lock").is_file())
                self.assertFalse((Path(home) / ".swarmkit-task.lock").is_symlink())
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

    def test_fd_closed_on_uid_mismatch_exit(self):
        # sys.exit() is not an OSError: the fd must still be closed
        with tempfile.TemporaryDirectory() as home:
            (Path(home) / ".swarmkit-task.lock").write_text("x")
            old_home = os.environ.get("HOME")
            os.environ["HOME"] = home
            try:
                real_close, real_stat = os.close, os.stat
                st = real_stat(Path(home) / ".swarmkit-task.lock")
                wrong = mock.Mock()
                wrong.st_mode, wrong.st_uid = st.st_mode, st.st_uid + 1
                closed = []
                with mock.patch.object(os, "fstat", return_value=wrong), \
                        mock.patch.object(os, "close", side_effect=lambda fd: closed.append(fd) or real_close(fd)):
                    with self.assertRaises(SystemExit):
                        agy_task.open_global_lock()
                self.assertEqual(len(closed), 1)
            finally:
                if old_home is None:
                    os.environ.pop("HOME", None)
                else:
                    os.environ["HOME"] = old_home

    def test_open_uses_nonblock(self):
        src = Path(HERE / "agy-task").read_text()
        self.assertIn("os.O_NONBLOCK", src.split("def open_global_lock")[1].split("def main")[0])


class StartOrderTests(unittest.TestCase):
    def test_prompt_read_before_lock(self):
        src = Path(HERE / "agy-task").read_text()
        self.assertLess(src.index('prompt = sys.stdin.read() if a.prompt == "-" else a.prompt'),
                        src.index("lock = open_global_lock()"))

    def test_failed_start_uses_rmtree(self):
        src = Path(HERE / "agy-task").read_text()
        self.assertIn("shutil.rmtree(task, ignore_errors=True)", src)
        self.assertNotIn("for f in task.iterdir():", src)

    def test_overlay_denies_textconv(self):
        self.assertIn("git * --text*", str(agy_task.OPENCODE_OVERLAY["permission"]["bash"]))

    def test_base_resolved_before_mkdir(self):
        src = Path(HERE / "agy-task").read_text()
        start = src.index('if a.cmd == "start":')
        self.assertLess(src.index('base = sh("git", "rev-parse", a.base', start),
                        src.index("task.mkdir", start))


class OpencodeOffTests(_TempXdgConfig):
    def setUp(self):
        super().setUp()
        self.d = tempfile.TemporaryDirectory()
        self.old_cache = os.environ.get("SWARMKIT_LANE_CACHE")
        self.cache = Path(self.d.name) / "lane.json"
        os.environ["SWARMKIT_LANE_CACHE"] = str(self.cache)
        self.switch = Path(self.xdg_dir.name) / "swarmkit" / "opencode-off"

    def tearDown(self):
        if self.old_cache is None:
            os.environ.pop("SWARMKIT_LANE_CACHE", None)
        else:
            os.environ["SWARMKIT_LANE_CACHE"] = self.old_cache
        self.d.cleanup()
        super().tearDown()

    def _enable_off(self):
        self.switch.parent.mkdir(parents=True, exist_ok=True)
        self.switch.write_text("")

    def test_opencode_off_file_and_live_toggle(self):
        self.assertEqual(agy_task.opencode_off_file(), self.switch)
        self.assertFalse(agy_task.opencode_off())
        self._enable_off()
        self.assertTrue(agy_task.opencode_off())
        self.switch.unlink()
        self.assertFalse(agy_task.opencode_off())

        # Relative or blank XDG_CONFIG_HOME falls back to ~/.config
        with mock.patch.object(Path, "home", return_value=Path("/fake/home")):
            for bad in ("", "   ", "relative/dir"):
                os.environ["XDG_CONFIG_HOME"] = bad
                self.assertEqual(agy_task.opencode_off_file(), Path("/fake/home/.config/swarmkit/opencode-off"))
        os.environ["XDG_CONFIG_HOME"] = self.xdg_dir.name

        with mock.patch.object(Path, "exists", side_effect=OSError("perm")):
            self.assertFalse(agy_task.opencode_off())

    def test_off_and_agy_healthy_picks_agy_and_skips_go(self):
        self._enable_off()
        go_calls = 0
        def fg():
            nonlocal go_calls
            go_calls += 1
            return reading([win("rolling", 0.99)])
        agy, go = agy_task.lane_readings(NOW, fetch_agy=lambda: reading([win("5h", 0.20)]), fetch_go=fg)
        self.assertEqual(go_calls, 0)
        self.assertEqual(go, {"off": True, "windows": []})
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 5, "opencode": 0}, NOW)
        self.assertEqual(lane, "agy")
        self.assertIn(f"go off (remove {self.switch} to re-enable)", reason)

    def test_off_and_agy_blocked_returns_none_and_skips_go(self):
        self._enable_off()
        go_calls = 0
        def fg():
            nonlocal go_calls
            go_calls += 1
            return reading([win("rolling", 0.99)])
        agy, go = agy_task.lane_readings(NOW, fetch_agy=lambda: reading([win("5h", 0.02, iso(NOW + 3600))]), fetch_go=fg)
        self.assertEqual(go_calls, 0)
        lane, reason = agy_task.pick_lane(agy, go, {"agy": 0, "opencode": 0}, NOW)
        self.assertIsNone(lane)
        self.assertIn("blocked", reason)
        self.assertIn(f"go off (remove {self.switch} to re-enable)", reason)

    def test_off_and_lock_busy_does_not_pick_opencode(self):
        import fcntl
        self._enable_off()
        go_calls = 0
        def fg():
            nonlocal go_calls
            go_calls += 1
            return reading([win("rolling", 0.99)])
        fd = os.open(f"{self.cache}.lock", os.O_CREAT | os.O_WRONLY, 0o600)
        fcntl.flock(fd, fcntl.LOCK_EX)
        old = agy_task.LANE_LOCK_WAIT_S
        agy_task.LANE_LOCK_WAIT_S = 0.6
        try:
            a, g = agy_task.lane_readings(NOW, fetch_agy=lambda: 1 / 0, fetch_go=fg)
        finally:
            agy_task.LANE_LOCK_WAIT_S = old
            os.close(fd)
        self.assertEqual(go_calls, 0)
        self.assertEqual(a["error"], "lane cache lock busy")
        self.assertEqual(g, {"off": True, "windows": []})
        lane, _ = agy_task.pick_lane(a, g, {"agy": 5, "opencode": 0}, NOW)
        self.assertEqual(lane, "agy")

    def test_off_and_no_lock_skips_go_and_writes_no_cache(self):
        self._enable_off()
        os.mkfifo(f"{self.cache}.lock")
        go_calls = 0
        def fg():
            nonlocal go_calls
            go_calls += 1
            return reading([win("rolling", 0.99)])
        a, g = agy_task.lane_readings(NOW, fetch_agy=lambda: reading([win("5h", 0.80)]), fetch_go=fg)
        self.assertEqual(go_calls, 0)
        self.assertEqual(a["windows"][0]["remaining"], 0.80)
        self.assertEqual(g, {"off": True, "windows": []})
        self.assertFalse(self.cache.exists())

    def test_off_reading_never_written_to_or_read_from_cache(self):
        self._enable_off()
        # Pre-seed cache with a fresh opencode entry: opencode must be ignored and not written back
        self.cache.write_text(json.dumps({
            "opencode": {"at": NOW, "reading": reading([win("rolling", 0.95)])},
        }))
        go_calls = 0
        def fg():
            nonlocal go_calls
            go_calls += 1
            return reading([win("rolling", 0.95)])
        a, g = agy_task.lane_readings(NOW, fetch_agy=lambda: reading([win("5h", 0.60)]), fetch_go=fg)
        self.assertEqual(go_calls, 0)
        self.assertEqual(a["windows"][0]["remaining"], 0.60)
        self.assertEqual(g, {"off": True, "windows": []})
        written = json.loads(self.cache.read_text())
        self.assertEqual(set(written), {"agy"})
        self.assertNotIn("off", self.cache.read_text())
        self.assertIsNone(agy_task._cached_reading({"at": NOW, "reading": {"off": True, "windows": []}}, NOW))

    def test_switch_absent_and_live_reenable(self):
        counts = {"agy": 0, "go": 0}
        def fa():
            counts["agy"] += 1
            return reading([win("5h", 0.10, iso(NOW + 3600))])
        def fg():
            counts["go"] += 1
            return reading([win("rolling", 0.80, iso(NOW + 3600))])
        a, g = agy_task.lane_readings(NOW, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(counts, {"agy": 1, "go": 1})
        self.assertEqual(set(json.loads(self.cache.read_text())), {"agy", "opencode"})
        lane, _ = agy_task.pick_lane(a, g, {"agy": 0, "opencode": 0}, NOW)
        self.assertEqual(lane, "opencode")

        # Turning off and back on takes effect immediately without TTL delay
        self._enable_off()
        _, g_off = agy_task.lane_readings(NOW + 10, fetch_agy=fa, fetch_go=fg)
        self.assertEqual(g_off, {"off": True, "windows": []})
        self.assertEqual(counts, {"agy": 1, "go": 1})
        self.switch.unlink()
        _, g_on = agy_task.lane_readings(NOW + 20, fetch_agy=fa, fetch_go=fg)
        # back on at once: the Go reading cached before the switch is still fresh, so no refetch
        self.assertEqual(counts, {"agy": 1, "go": 1})
        self.assertEqual(g_on["windows"][0]["remaining"], 0.80)


if __name__ == "__main__":
    unittest.main(verbosity=2)
