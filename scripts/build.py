#!/usr/bin/env python3
"""Compile core/agents/*.md (CLI-neutral) into per-CLI agent files.

  claude/agents/<name>.md                          Claude Code subagents (pack: core)
  claude/packs/<pack>/agents/<name>.md             Claude Code project packs
                                                   (install.sh --pack)
  opencode/agents/<name>.md                        OpenCode agents
  antigravity/plugins/swarmkit/agents/<name>.md    Antigravity plugin agents
                                                   (invoke_subagent types)
  antigravity/plugins/swarmkit/hooks.json          Antigravity plugin hook registration
  antigravity/plugins/swarmkit/hooks/swarmkit-dash-hook.py
                                                   copy of dashboard/server/runtimes/agy-hook.py

Outputs are committed. Run after editing anything in core/agents.

Per-CLI overrides: `claude.description` / `antigravity.description` in an
agent's frontmatter, and a body file at core/agents/<cli>/<name>.md (claude or
opencode) that replaces the shared body. Antigravity always uses the shared body.

Every agent sets `pack:` (one of PACKS). It only decides where the Claude build
goes; it is not emitted. OpenCode and Antigravity get every agent.
"""
import glob
import json
import os
import shutil
import sys
import tempfile

import yaml

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

# Model per tier, per CLI. An agent's own `claude.model` / `opencode.model`
# overrides this.
TIER_MODELS = {
    'claude': {'fast': 'haiku', 'standard': 'sonnet', 'deep': 'opus'},
    'opencode': {
        'fast': 'opencode-go/muse-spark-1.3-contributor',
        'standard': 'opencode-go/glm-5.3-flash',
        'deep': 'opencode-go/mimo-v2.6-pro',
    },
}
# OpenCode models that accept a `#high` variant; others (both mimo models) reject every variant.
# probed 2026-10-29 on opencode 2.1.3; keep in sync with EFFORT_DEFAULTS in scripts/agy-task
OPENCODE_EFFORT = {m: 'high' for m in (
    'opencode-go/glm-5.3-flash', 'opencode-go/deepseek-v4.1-flash',
    'opencode-go/muse-spark-1.3-contributor', 'opencode-go/beam-free')}
# Reasoning effort for every Claude agent; `claude.effort` in an agent overrides it. The main-thread
# orchestrator (claude.model: inherit) keeps the session's effort.
CLAUDE_EFFORT = 'high'

PACKS = ('core', 'web', 'ops', 'mobile', 'n8n', 'backend', 'creative', 'swarm')

CLAUDE_TOOLS = {
    'read': ['Read', 'Glob', 'Grep'],
    'edit': ['Edit', 'Write'],
    'bash': ['Bash'],
    'web': ['WebFetch', 'WebSearch'],
    'delegate': ['Agent'],
}

# Names must exist in agy's registry: one unknown name fails the whole agent load.
# MCP tools (call_mcp_tool, ...) are inherited without being listed.
AGY_TOOLS = {
    'read': ['read_file', 'view_file', 'list_dir', 'grep_search', 'find_by_name'],
    'edit': ['write_file', 'edit_file'],
    'bash': ['run_command'],
    'web': ['search_web', 'read_url_content'],
    'delegate': ['invoke_subagent', 'manage_subagents'],
}
AGY_ALWAYS = ['ask_question', 'manage_task']


def load_agents():
    agents = []
    for path in sorted(glob.glob(os.path.join(ROOT, 'core/agents/*.md'))):
        _, fm, body = open(path).read().split('---\n', 2)
        agents.append((yaml.safe_load(fm), body))
    return agents


def atomic_write(path, data, mode=0o644):
    """Write DATA to PATH atomically: tmp file in the same dir, then os.replace.
    mkstemp creates 0600, so set the usual mode explicitly."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path) or ".", prefix=".build-", suffix=".tmp")
    try:
        with os.fdopen(fd, "w") as f:
            f.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def write(path, fm, body, model_note=''):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    text = yaml.safe_dump(fm, sort_keys=False, allow_unicode=True, width=10**6)
    if model_note:
        text = text.replace(f"\nmodel: {fm['model']}\n", f"\nmodel: {fm['model']}  # {model_note}\n", 1)
    yaml.safe_load(text)  # fail loudly on anything a CLI couldn't parse
    atomic_write(path, f'---\n{text}---\n{body}')


def body_for(cli, a, body):
    override = f"{ROOT}/core/agents/{cli}/{a['name']}.md"
    return open(override).read() if os.path.exists(override) else body


def model_for(cli, a):
    return a.get(cli, {}).get('model') or TIER_MODELS[cli][a['tier']]


def build_claude(a, body):
    c = a.get('claude', {})
    tools = c.get('tools') or [t for cap in a['capabilities'] for t in CLAUDE_TOOLS[cap]]
    model = model_for('claude', a)
    fm = {'name': a['name'], 'description': c.get('description') or a['description'],
          'model': model}
    if model != 'inherit':
        fm['effort'] = c.get('effort', CLAUDE_EFFORT)
    fm['tools'] = tools + c.get('extra_tools', [])
    if c.get('hooks'):
        fm['hooks'] = c['hooks']
    pack = a['pack']
    out = 'claude/agents' if pack == 'core' else f'claude/packs/{pack}/agents'
    write(f"{ROOT}/{out}/{a['name']}.md", fm, body_for('claude', a, body))


def build_opencode(a, body):
    fm = {'description': a['description'], **a['opencode']}
    effort = fm.pop('effort', None)  # '' = none; absent = the table
    if effort is None:
        effort = OPENCODE_EFFORT.get(model_for('opencode', a), '')
    fm['model'] = model_for('opencode', a) + (f'#{effort}' if effort else '')
    # A tier-derived model is marked with a YAML comment: agy-task gives opencode workers the lane default
    # unless the model is pinned (no comment). A comment, not a key, so OpenCode's schema never sees it.
    note = '' if a['opencode'].get('model') else f"tier {a['tier']}"
    write(f"{ROOT}/opencode/agents/{a['name']}.md", fm, body_for('opencode', a, body), note)


def capability_header(a):
    # agy enforces the frontmatter tool list; this header states the limits it can't express.
    caps = ', '.join(a['capabilities']) or 'none (conversation only)'
    kind = 'orchestrator' if a.get('role') == 'orchestrator' else 'subagent'
    return (f"> You are the **{a['name']}** {kind}. "
            f"Allowed capabilities: {caps}. Stay within them.\n\n")


def delegating_description(cli, a):
    # Claude's descriptions are written for a delegating main agent, which is what
    # agy's invoke_subagent needs too, so fall back to them before the shared one.
    return a.get(cli, {}).get('description') or a.get('claude', {}).get('description') or a['description']


def build_antigravity(a, body):
    c = a.get('antigravity', {})
    tools = c.get('tools') or [t for cap in a['capabilities'] for t in AGY_TOOLS[cap]] + AGY_ALWAYS
    tools = list(dict.fromkeys(tools + c.get('extra_tools', [])))
    known = {t for v in AGY_TOOLS.values() for t in v} | set(AGY_ALWAYS)
    if set(tools) - known:
        sys.exit(f"{a['name']}: unknown agy tool(s) {sorted(set(tools) - known)}; agy rejects the whole agent")
    cl = a.get('claude', {})
    mcp = any(t.startswith('mcp__') for t in cl.get('tools', []) + cl.get('extra_tools', []))
    write(f"{ROOT}/antigravity/plugins/swarmkit/agents/{a['name']}.md",
          {'name': a['name'], 'description': delegating_description('antigravity', a), 'tools': tools,
           'inheritMcp': mcp},
          capability_header(a) + body)


RULES_OUT = {
    'claude': 'claude/CLAUDE.md',
    'opencode': 'opencode/AGENTS.md',
    'antigravity': 'antigravity/plugins/swarmkit/rules/AGENTS.md',
}


def build_rules():
    # Shared rules + each CLI's addendum, concatenated (no import resolution needed).
    shared = open(f'{ROOT}/core/rules/AGENTS.md').read()
    for cli, out in RULES_OUT.items():
        addendum = open(f'{ROOT}/{cli}/rules.md').read()
        atomic_write(f'{ROOT}/{out}',
                     f'<!-- Generated by scripts/build.py from core/rules/AGENTS.md + {cli}/rules.md. Do not edit. -->\n\n'
                     f'{shared.rstrip()}\n\n{addendum}')


def build_agy_hook():
    # Dashboard permission hook; inert unless the dashboard sets its SWARMKIT_DASH_* env vars.
    plugin = f'{ROOT}/antigravity/plugins/swarmkit'
    os.makedirs(f'{plugin}/hooks', exist_ok=True)
    dest = f'{plugin}/hooks/swarmkit-dash-hook.py'
    fd, tmp = tempfile.mkstemp(dir=f'{plugin}/hooks', prefix='.swarmkit-dash-hook-', suffix='.tmp')
    os.close(fd)
    try:
        shutil.copyfile(f'{ROOT}/dashboard/server/runtimes/agy-hook.py', tmp)
        os.chmod(tmp, 0o755)
        os.replace(tmp, dest)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise
    # PLUGIN_ROOT is not set for symlinked plugins, so use the install.sh path ($GEMINI_DIR/plugins/swarmkit).
    hooks = {'swarmkit-dashboard': {'PreToolUse': [{'matcher': '*', 'hooks': [{
        'type': 'command', 'command': 'python3 -I ${HOME}/.gemini/config/plugins/swarmkit/hooks/swarmkit-dash-hook.py', 'timeout': 900}]}]}}
    atomic_write(f'{plugin}/hooks.json', json.dumps(hooks, indent=1) + '\n')


def main():
    agents = load_agents()
    seen = set()
    for a, _ in agents:  # check before anything is deleted
        if a.get('pack') not in PACKS:
            raise SystemExit(f"{a['name']}: unknown or missing pack {a.get('pack')!r} (expected one of {PACKS})")
        if a.get('name') in seen:
            raise SystemExit(f"duplicate agent name {a.get('name')!r}: two files in core/agents/*.md define it; rename one")
        seen.add(a['name'])
    # The swarmkit skills dir is from the old layout (specialists as skills); kept so it gets removed.
    for d in ('claude/agents', 'claude/packs', 'opencode/agents', 'antigravity/plugins/swarmkit/agents',
              'antigravity/plugins/swarmkit/hooks',
              'antigravity/plugins/swarmkit/skills'):
        shutil.rmtree(os.path.join(ROOT, d), ignore_errors=True)
    for a, body in agents:
        build_claude(a, body)
        build_opencode(a, body)
        build_antigravity(a, body)
    atomic_write(f'{ROOT}/antigravity/plugins/swarmkit/plugin.json', '{\n  "name": "swarmkit"\n}\n')
    build_agy_hook()
    build_rules()
    print(f'Built {len(agents)} agents for claude, opencode, antigravity.')


if __name__ == '__main__':
    main()
