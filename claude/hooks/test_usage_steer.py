"""Tests for usage-steer.py. Run: python3 -I claude/hooks/test_usage_steer.py"""
import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

HOOK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "usage-steer.py")
spec = importlib.util.spec_from_file_location("usage_steer", HOOK)
steer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(steer)

import importlib.machinery
AGY_TASK = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "..", "scripts", "agy-task")
ago_loader = importlib.machinery.SourceFileLoader("agy_task_for_steer", AGY_TASK)
ago_spec = importlib.util.spec_from_loader(ago_loader.name, ago_loader)
agy_task = importlib.util.module_from_spec(ago_spec)
ago_loader.exec_module(agy_task)
TOKEN = "t" * 40

import time
from datetime import datetime, timezone


def iso(ts):
    return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def report(five=None, week=None, agy=0, oc=0, oc_limited=False):
    return {
        "claude": {"available": True, "fiveHour": {"utilization": five}, "sevenDay": {"utilization": week}},
        "agy": {"limits": [{"group": "Gemini", "window": "5h", "utilization": agy},
                           {"group": "Claude/GPT", "window": "5h", "utilization": 99}]},
        "opencode": {"limits": [{"window": "rolling", "utilization": oc, "limited": oc_limited}]},
    }


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        srv = self.server
        srv.seen.append((self.path, self.headers.get("x-fleet-token")))
        body = srv.body if isinstance(srv.body, bytes) else json.dumps(srv.body).encode()
        self.send_response(srv.status)
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *a):
        pass


class HookTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        os.makedirs(os.path.join(self.tmp.name, "swarmkit"))
        with open(os.path.join(self.tmp.name, "swarmkit", "token"), "w") as f:
            f.write(TOKEN + "\n")
        self.srv = HTTPServer(("127.0.0.1", 0), Handler)
        self.srv.seen, self.srv.status, self.srv.body = [], 200, report()
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()

    def tearDown(self):
        self.srv.shutdown()
        self.srv.server_close()
        self.tmp.cleanup()

    def run_hook(self, port=None):
        env = {**os.environ, "XDG_CONFIG_HOME": self.tmp.name,
               "SWARMKIT_PORT": str(port or self.srv.server_address[1])}
        p = subprocess.run([sys.executable, "-I", HOOK], input='{"prompt":"hi"}', capture_output=True,
                           text=True, env=env, timeout=10)
        self.assertEqual(p.returncode, 0)
        return json.loads(p.stdout)["hookSpecificOutput"]["additionalContext"] if p.stdout.strip() else None

    def test_below_threshold_is_silent(self):
        self.srv.body = report(five=69, week=40)
        self.assertIsNone(self.run_hook())
        self.assertEqual(self.srv.seen, [("/api/usage", TOKEN)])

    def test_steer_band(self):
        self.srv.body = report(five=30, week=75, agy=10, oc=5)
        text = self.run_hook()
        self.assertIn("75%", text)
        self.assertIn("Send all implementation, tests, surveys and second-opinion reviews to workers "
                      "(the lane `agy-task lane` prints)", text)
        self.assertNotIn("agy/opencode", text)
        self.assertIn("agy 10%", text)
        self.assertIn("OpenCode 5%", text)

    def test_handoff_band_and_full_lane(self):
        self.srv.body = report(five=93, week=60, agy=97, oc=20)
        text = self.run_hook()
        self.assertIn("Hand the rest of this task", text)
        self.assertIn("agy is near its limit: use OpenCode", text)

    def test_both_lanes_full(self):
        self.srv.body = report(five=80, agy=96, oc_limited=True)
        self.assertIn("Both worker lanes", self.run_hook())

    def test_single_lane_full(self):
        r = report(five=80, agy=96)
        r["opencode"] = None
        self.srv.body = r
        text = self.run_hook()
        self.assertIn("agy is near its limit: tell the user before starting large work.", text)
        self.assertNotIn("Both worker lanes", text)

        r2 = report(five=80, oc_limited=True)
        r2["agy"] = None
        self.srv.body = r2
        text2 = self.run_hook()
        self.assertIn("OpenCode is near its limit: tell the user before starting large work.", text2)
        self.assertNotIn("Both worker lanes", text2)

    def test_fails_open(self):
        for status, body in ((500, report(five=95)), (200, b"not json"), (200, {"claude": None})):
            self.srv.status, self.srv.body = status, body
            self.assertIsNone(self.run_hook())
        self.srv.status = 200
        self.srv.body = report(five=95)
        os.remove(os.path.join(self.tmp.name, "swarmkit", "token"))
        self.assertIsNone(self.run_hook())

    def test_dashboard_down(self):
        port = self.srv.server_address[1]
        self.srv.shutdown()
        self.srv.server_close()
        self.srv = HTTPServer(("127.0.0.1", 0), Handler)  # replaced so tearDown has something to stop
        threading.Thread(target=self.srv.serve_forever, daemon=True).start()
        self.assertIsNone(self.run_hook(port=port))

    def test_note_ignores_bad_numbers(self):
        self.assertIsNone(steer.note({"claude": {"fiveHour": {"utilization": True}}}))
        self.assertIsNone(steer.note({}))

    def test_null_lanes_do_not_crash(self):
        self.assertEqual(steer.worker_lanes({"agy": None, "opencode": None}), [])
        self.assertEqual(steer.worker_lanes({"agy": None, "opencode": None}, now=0), [])
        text = steer.note({"claude": {"fiveHour": {"utilization": 95}, "sevenDay": {"utilization": 95}},
                           "agy": None, "opencode": None})
        self.assertIsNotNone(text)


class LaneAgreementTests(unittest.TestCase):
    """usage-steer's headroom math and group set must agree with agy-task's lane_state."""

    def test_headroom_agrees(self):
        now = time.time()
        limits = [
            {"group": "Gemini", "window": "5h", "utilization": 20, "resetsAt": iso(now + 3600)},
            {"group": "Gemini", "window": "weekly", "utilization": 80, "resetsAt": iso(now + 483840)},
        ]
        windows = [
            {"name": "5h", "remaining": 0.80, "reset": iso(now + 3600), "length_s": None, "limited": False},
            {"name": "weekly", "remaining": 0.20, "reset": iso(now + 483840),
             "length_s": 604800, "limited": False},
        ]
        h_steer, blocked_steer = steer.lane_headroom(limits, steer.AGY_LENGTHS, now, group="Gemini")
        h_lane, _ = agy_task.lane_state({"fail": None, "error": None, "windows": windows}, now)
        self.assertFalse(blocked_steer)
        self.assertIsNotNone(h_lane)
        self.assertAlmostEqual(h_steer, h_lane, places=6)

    def test_blocked_agrees(self):
        now = time.time()
        limits = [{"group": "Gemini", "window": "5h", "utilization": 98, "resetsAt": iso(now + 3600)}]
        windows = [{"name": "5h", "remaining": 0.02, "reset": iso(now + 3600),
                    "length_s": None, "limited": False}]
        h_steer, blocked_steer = steer.lane_headroom(limits, steer.AGY_LENGTHS, now, group="Gemini")
        h_lane, note = agy_task.lane_state({"fail": None, "error": None, "windows": windows}, now)
        self.assertTrue(blocked_steer)
        self.assertIsNone(h_lane)
        self.assertIn("blocked", note)

    def test_past_reset_unknown_agrees(self):
        now = time.time()
        limits = [{"group": "Gemini", "window": "5h", "utilization": 98, "resetsAt": iso(now - 10)}]
        windows = [{"name": "5h", "remaining": 0.02, "reset": iso(now - 10),
                    "length_s": None, "limited": False}]
        h_steer, blocked_steer = steer.lane_headroom(limits, steer.AGY_LENGTHS, now, group="Gemini")
        h_lane, _ = agy_task.lane_state({"fail": None, "error": None, "windows": windows}, now)
        self.assertFalse(blocked_steer)
        self.assertEqual(h_steer, 0.5)
        self.assertEqual(h_lane, 0.5)

    def test_argon_ignored(self):
        now = time.time()
        limits = [
            {"group": "Argon", "window": "5h", "utilization": 99, "resetsAt": iso(now + 3600)},
            {"group": "Gemini", "window": "5h", "utilization": 10, "resetsAt": iso(now + 3600)},
        ]
        lanes = steer.worker_lanes({"agy": {"limits": limits}, "opencode": {"limits": []}}, now)
        self.assertEqual(lanes, [("agy", 10)])

    def test_go_lengths_match_lane(self):
        self.assertEqual(set(steer.GO_LENGTHS), {"rolling", "weekly", "monthly"})
        self.assertEqual(steer.GO_LENGTHS["weekly"], agy_task.LANE_WINDOWS["weekly"])
        self.assertEqual(steer.GO_LENGTHS["monthly"], agy_task.LANE_WINDOWS["monthly"])


if __name__ == "__main__":
    unittest.main()
