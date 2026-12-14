#!/usr/bin/env python3
"""UserPromptSubmit hook: steer work to agy/OpenCode workers as the Claude plan limit nears.

Stdlib only, run as `python3 -I`. Reads GET /api/usage from the local SwarmKit dashboard
(loopback only, fleet token from <config>/swarmkit/token) and, when the Claude 5-hour or weekly
window is at STEER% or more, adds a short note to the prompt's context. Below that, or on any
problem (dashboard down, no token, timeout, bad reply), it prints nothing and exits 0.
"""
import datetime
import json
import math
import os
import sys
import urllib.request

STEER = 70     # send delegable work to workers
HANDOFF = 90   # hand the rest of the task to a worker now
WORKER_FULL = 95
TIMEOUT = 1.5
MAX_REPLY = 256 * 1024

# Window lengths in seconds, mirroring agy-task's lane_state (None = no pace
# adjustment). Copied here because this hook runs under `python3 -I` and so
# cannot import agy-task.
AGY_LENGTHS = {"5h": None, "weekly": 7 * 86400}
GO_LENGTHS = {"rolling": None, "weekly": 7 * 86400, "monthly": 30 * 86400}


def config_base():
    xdg = os.environ.get("XDG_CONFIG_HOME", "")
    return xdg if os.path.isabs(xdg) else os.path.join(os.path.expanduser("~"), ".config")


def fetch_usage():
    with open(os.path.join(config_base(), "swarmkit", "token")) as f:
        token = f.read(512).strip()
    if not token:
        raise ValueError("no token")
    port = int(os.environ.get("SWARMKIT_PORT", "4317"))
    req = urllib.request.Request(f"http://127.0.0.1:{port}/api/usage", headers={"x-fleet-token": token})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(req, timeout=TIMEOUT) as res:
        return json.loads(res.read(MAX_REPLY))


def pct(limit):
    v = limit.get("utilization") if isinstance(limit, dict) else None
    return round(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _num(v):
    return v if isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v) else None


def _parse_reset(reset):
    if not isinstance(reset, str) or not reset:
        return None
    try:
        dt = datetime.datetime.fromisoformat(reset[:-1] + "+00:00" if reset.endswith("Z") else reset)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        return dt.timestamp()
    except ValueError:
        return None


def window_headroom(remaining, reset, length_s, now):
    """Pace-adjusted headroom (0-1 free), mirroring agy-task's lane math: long
    windows scale by remaining/time-left, never boosted above remaining, and a
    reset already past means the reading is stale (unknown, 0.5)."""
    rt = _parse_reset(reset)
    if rt is not None and rt <= now:
        return 0.5
    if length_s is None or rt is None:
        return remaining
    tlf = max(0.05, min(1.0, (rt - now) / length_s))
    return remaining * min(1.0, remaining / tlf)


def lane_headroom(limits, lengths, now, group=None):
    """(headroom 0-1, blocked bool) for one lane's dashboard limits. Only the
    worker model group counts (agy: Gemini, i.e. lane's Gemini Models; Argon
    and Claude/GPT are separate quotas). A limited window or any window <5%
    left with its reset still ahead blocks the lane."""
    headrooms = []
    for lim in limits or []:
        if not isinstance(lim, dict):
            continue
        if group is not None and lim.get("group") != group:
            continue
        name = lim.get("window")
        if name not in lengths:
            continue
        if lim.get("limited"):
            return 0.0, True
        u = _num(lim.get("utilization"))
        if u is None:
            continue
        remaining = max(0.0, min(1.0, 1 - u / 100))
        if remaining < 0.05:
            rt = _parse_reset(lim.get("resetsAt"))
            if rt is None or rt > now:
                return remaining, True
        headrooms.append(window_headroom(remaining, lim.get("resetsAt"), lengths[name], now))
    if not headrooms:
        return None, False
    return min(headrooms), False


def worker_lanes(report, now=None):
    """('agy', worst %) and ('OpenCode', worst %) from the plan windows the dashboard reports."""
    import time as _time
    now = _time.time() if now is None else now
    lanes = []
    h, blocked = lane_headroom((report.get("agy") or {}).get("limits"), AGY_LENGTHS, now, group="Gemini")
    if h is not None:
        lanes.append(("agy", 100 if blocked else round((1 - h) * 100)))
    h, blocked = lane_headroom((report.get("opencode") or {}).get("limits"), GO_LENGTHS, now)
    if h is not None:
        lanes.append(("OpenCode", 100 if blocked else round((1 - h) * 100)))
    return lanes


def note(report, now=None):
    claude = report.get("claude") or {}
    five, week = pct(claude.get("fiveHour")), pct(claude.get("sevenDay"))
    level = max([v for v in (five, week) if v is not None], default=None)
    if level is None or level < STEER:
        return None
    lanes = worker_lanes(report, now)
    full = [n for n, v in lanes if v >= WORKER_FULL]
    open_lanes = [n for n, v in lanes if v < WORKER_FULL]
    parts = [f"Claude plan usage is at {level}% (5h {five if five is not None else '?'}%, "
             f"weekly {week if week is not None else '?'}%)."]
    if level >= HANDOFF:
        parts.append("Hand the rest of this task to a worker now: write a self-contained brief and start "
                     "the worker on the lane `agy-task lane` prints. Keep your own turns to review and merge.")
    else:
        parts.append("Send all implementation, tests, surveys and second-opinion reviews to workers "
                     "(the lane `agy-task lane` prints); spend your own turns on planning, security and final review only.")
    parts.append("Batch tool calls and avoid reading large files yourself.")
    if lanes:
        parts.append("Worker plans: " + ", ".join(f"{n} {v}%" for n, v in lanes) + ".")
    if full and open_lanes:
        parts.append(f"{' and '.join(full)} is near its limit: use {' or '.join(open_lanes)}.")
    elif len(full) == 1:
        parts.append(f"{full[0]} is near its limit: tell the user before starting large work.")
    elif full:
        parts.append("Both worker lanes are near their limits: tell the user before starting large work.")
    return " ".join(parts)


def main():
    try:
        sys.stdin.read(1024 * 1024)
        text = note(fetch_usage())
    except Exception:
        return
    if text:
        print(json.dumps({"hookSpecificOutput": {"hookEventName": "UserPromptSubmit", "additionalContext": text}}))


if __name__ == "__main__":
    main()
