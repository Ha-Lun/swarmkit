"""PreToolUse guard for the restricted subagents (see core/agents/*.md `hooks:`).

Exit 0 allows the tool call, exit 2 blocks it. It is a speed bump, not a sandbox: a test runner can still
run any code in the project. It fails closed: an error while checking blocks the call for a guarded agent.
"""
import json
import os
import re
import shlex
import sys

READ_ONLY = [('git', 'diff'), ('git', 'log'), ('git', 'show'), ('git', 'status'),
             ('grep',), ('rg',), ('find',), ('cat',), ('ls',), ('head',), ('tail',), ('wc',)]

RUNNERS = [
    ('npm',), ('npx',), ('pnpm',), ('yarn',), ('bun',),
    ('pytest',), ('python', '-m', 'pytest'), ('python3', '-m', 'pytest'),
    ('python', '-m', 'unittest'), ('python3', '-m', 'unittest'),
    ('cargo', 'test'), ('cargo', 'check'), ('cargo', 'clippy'), ('cargo', 'build'),
    ('go', 'test'), ('go', 'vet'), ('go', 'build'),
    ('deno', 'test'), ('dotnet', 'test'), ('mvn', 'test'),
    ('tsc',), ('eslint',), ('prettier', '--check'), ('ruff',), ('mypy',),
    ('make', 'test'), ('make', 'lint'), ('make', 'build'), ('make', 'check'),
]

ALLOWED = {
    'code-proofreader': READ_ONLY,
    'security-auditor': READ_ONLY,
    'release-tester': [('git', 'status'), ('git', 'diff'), ('ls',), ('cat',)] + RUNNERS,
    'test-writer': READ_ONLY + RUNNERS,
}
PATH_RULES = ('test-writer', 'git-specialist', 'lead-dev-hybrid')  # agents whose Edit/Write paths are checked
GUARDED = set(ALLOWED) | set(PATH_RULES)

# Flags that make an allowed command write files, run another program or fetch code. Matched by exact name
# (value after `=` ignored); bundled short flags (-lw) are expanded for the tools in EXPAND_SHORT.
FORBIDDEN_ARGS = {
    'find': ('-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls'),
    'rg': ('--pre',),
    'git': ('--output', '--ext-diff'),
    'ruff': ('--fix', '--fix-only', '--unsafe-fixes'),
    'eslint': ('--fix', '--fix-type', '-o', '--output-file', '--cache-location'),
    'prettier': ('--write', '-w', '--cache-location'),
    'pytest': ('--basetemp', '--junitxml', '--junit-xml', '--log-file', '-o', '--override-ini'),
    'tsc': ('--outFile', '--outDir', '--tsBuildInfoFile', '--declarationDir'),
    'cargo': ('--config', '-Z', '--target-dir'),
    'go': ('-exec', '-toolexec', '-vettool', '-overlay', '-o', '-coverprofile', '-cpuprofile', '-memprofile', '-trace'),
    'mypy': ('--python-executable', '--cache-dir', '--junit-xml'),
    'deno': ('--config', '--import-map'),
}
EXPAND_SHORT = {'eslint', 'prettier', 'ruff', 'pytest'}

# npm, pnpm, yarn and bun: only a bare install (no package named), `test`, or a script that exists in package.json.
# Anything else (exec, dlx, add, create, node, ...) fetches or runs code that is not the project's own.
PKG_RUNNERS = ('npm', 'pnpm', 'yarn', 'bun')
PKG_BLOCKED_FLAGS = ('--registry', '--script-shell', '--node-options', '--userconfig', '--globalconfig', '--location',
                     '--eval', '-e', '--print', '-g', '--global')
PKG_BUILTINS = {
    'exec', 'dlx', 'x', 'create', 'init', 'publish', 'add', 'link', 'remove', 'rm', 'uninstall', 'un', 'unlink',
    'update', 'upgrade', 'up', 'pkg', 'config', 'login', 'adduser', 'logout', 'token', 'owner', 'access', 'deprecate',
    'unpublish', 'dist-tag', 'cache', 'node', 'explore', 'rebuild', 'patch', 'env', 'eval', 'install-test', 'it', 'cit',
}
NPX_TOOLS = {'tsc', 'eslint', 'prettier', 'vitest', 'jest', 'mocha', 'playwright', 'vue-tsc', 'svelte-check'}
NPX_TOOL = re.compile(r'([a-z0-9._-]+)(?:@[\w.^~<>=*-]+)?')  # a version or tag, never `@npm:other-package`

# Paths a test-writer may edit: a test or spec directory, or a test file by name (*.test.*, *.spec.*,
# *_test.*, test_*, conftest.py), but never a manifest that a runner would execute.
TEST_PATH = re.compile(
    r'(^|/)(tests?|__tests__|specs?)/|(^|/)(test_[^/]*|conftest\.py)$|[._-](test|spec)\.[^/]*$', re.I)
MANIFESTS = {'package.json', 'makefile', 'justfile', 'pyproject.toml', 'setup.py', 'setup.cfg', 'tox.ini',
             'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', '.npmrc', '.yarnrc', '.yarnrc.yml', '.pnpmrc'}


def check_expansions(cmd):
    """Raise ValueError on shell syntax that changes the words after they were checked ($'exec', $x, {a,b})."""
    state, i = None, 0
    while i < len(cmd):
        c, nxt = cmd[i], cmd[i + 1:i + 2]
        if state == "'":
            state = None if c == "'" else state
        elif c == '\\':
            i += 1
        elif c == '$' and nxt and re.match(r'[{(A-Za-z_0-9@*#?!$-]' if state == '"' else r'[{(\'"A-Za-z_0-9@*#?!$-]', nxt):
            raise ValueError('shell expansion')
        elif state == '"':
            state = None if c == '"' else state
        elif c in '\'"':
            state = c
        elif c == '{':
            raise ValueError('brace expansion')
        i += 1


def segments(cmd):
    """Split a command into word lists on ; && || | & and newlines, plus the directory of a leading `cd`.

    Raises ValueError on command substitution, expansion, subshells or redirection to a file.
    """
    if '`' in cmd or '$(' in cmd:
        raise ValueError('command substitution')
    check_expansions(cmd)
    lex = shlex.shlex(cmd.replace('\n', ' ; '), posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    lex.commenters = ''  # bash only starts a comment at the start of a word; shlex would drop `ls x#; rm y`
    tokens = list(lex)
    segs, cur, i = [], [], 0
    while i < len(tokens):
        t = tokens[i]
        if t and set(t) <= set('();<>|&'):
            if '(' in t or ')' in t:
                raise ValueError('subshell')
            if '>' in t or '<' in t:
                target = tokens[i + 1] if i + 1 < len(tokens) else ''
                if t.endswith('&') and target.isdigit():
                    if cur and cur[-1].isdigit():
                        cur.pop()  # the fd in 2>&1
                elif target != '/dev/null' and '>' in t:
                    raise ValueError('redirection to a file')
                i += 2
                continue
            segs.append(cur)
            cur = []
        else:
            cur.append(t)
        i += 1
    segs.append(cur)
    segs = [s for s in segs if s]
    cd = None
    if segs and segs[0][0] == 'cd' and len(segs[0]) == 2:
        cd, segs = segs[0][1], segs[1:]
    return segs, cd


def scripts(cwd):
    try:
        with open(os.path.join(cwd or '.', 'package.json')) as f:
            return set(json.load(f).get('scripts') or {})
    except (OSError, ValueError, AttributeError):
        return set()


def pkg_ok(words, cwd):
    cmd, args = words[0], words[1:]
    head = args[:args.index('--')] if '--' in args else args  # after `--` the words belong to the script
    if any(w.split('=')[0] in PKG_BLOCKED_FLAGS for w in head):
        return False
    if not head:
        return True
    sub, rest = head[0], [w for w in head[1:] if not w.startswith('-')]
    if sub.startswith('-'):
        return False  # a flag before the subcommand can hide it (--filter a add pkg)
    if sub in ('install', 'i', 'ci'):
        return not rest
    if sub in ('test', 't', 'tst'):
        return True
    if sub in ('run', 'run-script'):
        return bool(rest) and rest[0] in scripts(cwd)
    return sub not in PKG_BUILTINS and sub in scripts(cwd)


def npx_words(words):
    """[tool, *its args] for an allowed `npx tool ...`, else None. Flags before the tool can pull in another package."""
    args = words[1:]
    i = next((i for i, w in enumerate(args) if not w.startswith('-')), None)
    if i is None:
        return None
    for w in args[:i]:
        if w.split('=')[0] in PKG_BLOCKED_FLAGS + ('--package', '--call') or w[:2] in ('-p', '-c'):
            return None
    m = NPX_TOOL.fullmatch(args[i])
    return [m.group(1)] + args[i + 1:] if m and m.group(1) in NPX_TOOLS else None


def tool_ok(eff):
    name = 'pytest' if eff[0] in ('python', 'python3') and eff[1:3] == ['-m', 'pytest'] else eff[0]
    flags = {w.split('=')[0] for w in eff[1:]}
    if name in EXPAND_SHORT:
        flags |= {'-' + c for w in eff[1:] if re.fullmatch(r'-[A-Za-z]{2,}', w) for c in w[1:]}
    if flags & set(FORBIDDEN_ARGS.get(name, ())):
        return False
    if name == 'make':
        return len(eff) == 2  # a target, no -f / --eval / VAR=value
    if name == 'deno':
        return not any('://' in w for w in eff)
    if name == 'mypy':
        return not any(re.fullmatch(r'--[\w-]*-report', f) for f in flags)
    if name == 'ruff' and 'format' in eff[1:]:
        return bool({'--check', '--diff'} & flags)  # `ruff format` rewrites files unless it only checks
    return True


def allowed(words, allow, cwd):
    if not any(tuple(words[:len(a)]) == a for a in allow):
        return False
    if words[0] == 'npx':
        eff = npx_words(words)
    else:
        eff = words if words[0] not in PKG_RUNNERS or pkg_ok(words, cwd) else None
    return eff is not None and tool_ok(eff)


def check_command(agent_name, cmd, cwd=None):
    try:
        segs, cd = segments(cmd)
    except ValueError as e:
        return f"Command not allowed for {agent_name} ({e}): {cmd}"
    if cd:
        cwd = os.path.join(cwd or '.', cd)
    for words in segs:
        if not allowed(words, ALLOWED[agent_name], cwd):
            return f"Command not allowed for {agent_name}: {' '.join(words)}"
    return None


def project_root(cwd):
    d = cwd
    while d != os.path.dirname(d):
        if os.path.exists(os.path.join(d, '.git')):
            return d
        d = os.path.dirname(d)
    return cwd


def check_plan_path(path, cwd):
    """lead-dev-hybrid may write only a .md file directly inside the Claude plans dir (plan-mode plan file)."""
    plans = os.path.realpath(os.path.join(os.environ.get('CLAUDE_CONFIG_DIR') or os.path.expanduser('~/.claude'), 'plans'))
    target = os.path.realpath(os.path.join(cwd or '.', os.path.expanduser(path)))
    if os.path.dirname(target) == plans and target.endswith('.md') and os.path.basename(target) != '.md':
        return None
    return "lead-dev-hybrid can only write its plan file in ~/.claude/plans/; dispatch a subagent or worker for file changes: " + path


def check_path(agent_name, path, cwd):
    if agent_name == 'lead-dev-hybrid':
        return check_plan_path(path, cwd)
    if not cwd:
        return f"{agent_name}: the hook input has no cwd, so edits cannot be checked: {path}"
    cwd = os.path.realpath(cwd)
    rel = os.path.relpath(os.path.realpath(os.path.join(cwd, path)), project_root(cwd))
    if rel == '..' or rel.startswith('../'):
        return f"{agent_name} can only edit files inside the project: {path}"
    name = os.path.basename(rel)
    if agent_name == 'test-writer' and (not TEST_PATH.search(rel) or name.lower() in MANIFESTS):
        return f"test-writer can only modify test files: {path}"
    if agent_name == 'git-specialist' and name != '.gitignore':
        return f"git-specialist can only modify .gitignore: {path}"
    return None


# lead-dev-hybrid keeps a broad shell (wrappers, git, tests, read-only probes) but must not change files through it:
# that is how an Opus lead ends up doing all the work itself. Writes under /tmp stay allowed (logs, scratch files).
LEAD_WRAPPERS = {'env', 'time', 'nohup', 'command', 'sudo', 'xargs', 'nice', 'timeout', 'exec'}
LEAD_FILE_CMDS = {'cp', 'mv', 'rm', 'touch', 'mkdir', 'rmdir', 'ln', 'install', 'truncate', 'dd', 'patch', 'tee'}
LEAD_INTERPRETERS = {'python', 'python3', 'node', 'perl', 'ruby', 'bash', 'sh', 'zsh'}
WRITE_CODE = re.compile(
    r"""open\([^)]*['"][wax]\+?b?['"]|\.write_(?:text|bytes)\(|(?:write|append)FileSync|fs\.(?:promises\.)?"""
    r"""(?:writeFile|appendFile|rm|unlink|rename|mkdir|cp)\b|shutil\.(?:copy|move|rmtree)|os\.(?:remove|unlink|rename|"""
    r"""replace|makedirs|mkdir|rmdir|system|popen|exec\w*|spawn\w*)\(|subprocess|child_process|execSync|spawnSync|"""
    r"""File\.delete|\bunlink\b|(?<![.\w])system\s*\(|\.unlink\(|\.(?:rename|touch|mkdir)\(|\bsed\s+(?:-\w*i|--in-place)""")
HEREDOC = re.compile(r"(?<!<)<<(?!<)-?\s*(['\"]?)([A-Za-z_][\w-]*)\1[^\n]*\n(.*?)(?:\n[\t ]*\2[\t ]*(?:\n|$)|\Z)", re.S)


def scratch(path, cwd):
    target = os.path.realpath(os.path.join(cwd or '.', os.path.expanduser(path)))
    if target == '/dev/null' or target == '/tmp' or target.startswith('/tmp/'):
        return True
    # The dashboard's download folder: handing the user a file (an .aab, a PDF) is copying it there.
    artifacts = os.environ.get('SWARMKIT_ARTIFACTS_DIR')
    if not artifacts:
        return False
    artifacts = os.path.realpath(artifacts)
    return target == artifacts or target.startswith(artifacts + os.sep)


def lead_bash_problem(cmd, cwd=None):
    """Why a lead-dev-hybrid Bash command changes files, or None. A speed bump: it reads the command, not its effects."""
    # $SWARMKIT_ARTIFACTS_DIR is the dashboard's download folder; check the copy against its real path.
    artifacts = os.environ.get('SWARMKIT_ARTIFACTS_DIR', '')
    if re.fullmatch(r'/[\w./-]+', artifacts):
        cmd = re.sub(r'\$\{SWARMKIT_ARTIFACTS_DIR\}|\$SWARMKIT_ARTIFACTS_DIR\b', artifacts, cmd)
    bodies = {}
    for m in HEREDOC.finditer(cmd):
        bodies.setdefault(m.group(2), []).append(m.group(3))
    # Keep the heredoc header line (it may hold `> file`), drop the body: it is data, not shell words.
    shell = HEREDOC.sub(lambda m: m.group(0).split('\n', 1)[0] + '\n', cmd)
    lex = shlex.shlex(shell.replace('\n', ' ; '), posix=True, punctuation_chars=True)
    lex.whitespace_split = True
    lex.commenters = ''
    tokens = list(lex)
    segs, cur, cur_docs, i = [], [], [], 0
    while i < len(tokens):
        t = tokens[i]
        if t and set(t) <= set('();<>|&'):
            if '>' in t:
                if cur and cur[-1].isdigit():
                    cur.pop()  # the fd in 2>/dev/null or 2>&1
                target = tokens[i + 1] if i + 1 < len(tokens) else ''
                if not (t.endswith('&') and target.isdigit()) and not scratch(target, cwd):
                    return f'redirect into {target}'
                i += 2
                continue
            if '<' in t:
                if t == '<<' and i + 1 < len(tokens):
                    # this segment's heredoc: its body is its stdin (strip the
                    # `<<-` dash; a delimiter never starts with one)
                    cur_docs.append(tokens[i + 1].lstrip('-'))
                i += 2 if t in ('<', '<<<') else 1
                continue
            segs.append((cur, cur_docs))
            # a pipe passes the heredoc on: `cat <<EOF | python3 -` feeds python
            cur, cur_docs = [], (list(cur_docs) if t in ('|', '|&') else [])
        else:
            cur.append(t)
        i += 1
    segs.append((cur, cur_docs))
    # a heredoc no segment claimed (e.g. inside "$(cat <<EOF ...)") counts for every interpreter
    claimed = {d for _, docs in segs for d in docs}
    orphans = [b for d, bs in bodies.items() if d not in claimed for b in bs]
    for words, docs in (s for s in segs if s[0]):
        # look through VAR=value prefixes and wrappers (env, xargs, sudo, timeout 5, ...) to the real command
        xargs = False  # its arguments come from stdin, so they cannot be checked
        while words and (re.fullmatch(r'[A-Za-z_]\w*=.*', words[0]) or os.path.basename(words[0]) in LEAD_WRAPPERS):
            xargs = xargs or os.path.basename(words[0]) == 'xargs'
            words = words[1:]
            while words and (words[0].startswith('-') or re.fullmatch(r'[\d.]+[smhd]?', words[0])):
                words = words[1:]  # wrapper flags and timeout's duration
        if not words:
            continue
        name = os.path.basename(words[0])
        if name == 'patch':
            return '`patch` edits files'
        args = [w for w in words[1:] if not w.startswith('-')]
        targets = args[-1:] if name in ('cp', 'ln', 'install') else args  # their sources are only read
        if name in LEAD_FILE_CMDS and (xargs or (targets and not all(scratch(a, cwd) for a in targets))):
            return f'`{name}` changes files'
        if name == 'sed' and any(w == '--in-place' or re.fullmatch(r'-[a-zA-Z]*i\S*', w) for w in words[1:]):
            return '`sed -i` edits files'
        if name == 'perl' and any(re.fullmatch(r'-[a-z]*i\S*', w) for w in words[1:]):
            return '`perl -i` edits files'
        if name in LEAD_INTERPRETERS:
            code = [words[j + 1] for j, w in enumerate(words[:-1]) if w in ('-c', '-e', '--eval')]
            if name in ('bash', 'sh', 'zsh'):
                for c in code:
                    problem = lead_bash_problem(c, cwd)
                    if problem:
                        return problem
            elif any(WRITE_CODE.search(c) for c in code + orphans + [b for d in docs for b in bodies.get(d, [])]):
                return f'inline {name} code writes files'
    return None


def decide(agent_name, data):
    # A main-thread agent's frontmatter hooks also fire for its subagents' calls. Those carry their own
    # `agent_type`; a guard only applies to its own agent (main thread has no agent_type).
    agent_type = data.get('agent_type')
    if agent_type and agent_type != agent_name:
        return None
    tool_name = data.get('tool_name') or data.get('tool', '')
    params = data.get('tool_input') or data.get('params') or {}
    cmd = params.get('command') or params.get('cmd') or ''
    path = params.get('file_path') or params.get('path') or params.get('file') or ''
    if tool_name == 'Bash' and agent_name == 'lead-dev-hybrid':
        problem = lead_bash_problem(cmd, data.get('cwd'))
        return (f"lead-dev-hybrid does not change files through Bash ({problem}). Dispatch the edit: a worker "
                "(agy-task / opencode-task) or a subagent (junior-dev for small edits).") if problem else None
    if tool_name == 'Bash' and agent_name in ALLOWED:
        return check_command(agent_name, cmd, data.get('cwd'))
    if tool_name in ('Edit', 'Write') and agent_name in PATH_RULES:
        return check_path(agent_name, path, data.get('cwd'))
    return None


def main():
    if len(sys.argv) < 2:
        sys.exit(0)
    agent_name = sys.argv[1]
    try:
        error = decide(agent_name, json.load(sys.stdin))
    except Exception as e:  # unexpected input or a bug: block a guarded agent rather than let the call through
        error = f"guard error for {agent_name}: {type(e).__name__}: {e}" if agent_name in GUARDED else None
    if error:
        print(error, file=sys.stderr)
        sys.exit(2)
    sys.exit(0)


if __name__ == '__main__':
    main()
