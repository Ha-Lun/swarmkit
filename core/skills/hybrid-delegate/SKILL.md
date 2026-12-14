---
name: hybrid-delegate
description: Use when Claude Code (Opus) orchestrates a plan by dispatching implementation to headless agy-task and opencode-task workers in parallel to spread usage across quotas; not for small tasks, not for work depending on conversation context, not for auth/secrets/data handling.
---

# Hybrid delegation

You are Opus, the planner and reviewer. The actual implementation is spread across headless workers on their own quotas. This skill is the scheduling/load-spreading layer **on top of** `delegate-implementation`; read that skill first for how to split a plan, write a cold-start prompt, and run the review/merge loop.

## Keep for yourself

Same as `delegate-implementation`:

- Edits under ~20 lines.
- Anything that depends on this conversation's context or an unsettled design.
- Auth, secrets, permissions and data handling (also give these to `security-auditor`).
- Client repos, unless the user has said code may go to Google or other model providers.

Everything else in the approved plan goes to a worker.

## Pipeline

1. **Plan and get approval.** Follow your orchestrator flow. Be explicit about which parts may go to which backend.
2. **Commit first.** Workers see only committed state.
3. **Split into file-disjoint tasks.** Reference `delegate-implementation` §1.
4. **Pick the backend per task:**

   | Task | Backend |
   |---|---|
   | Well-specified implementation, tests to write, investigations (`--review`) | the lane `agy-task lane` prints (`-n N` before a batch): `agy-task --model hydrogen` (file tools only, you run the verify) or `opencode-task` on its lane default; `--agent <specialist>` when a specialty applies |
   | Trivial bulk or mechanical edits | `agy-task --model hydrogen --effort low` |
   | Hard implementation (tricky logic, multi-file refactor), or the fresh-start retry after Hydrogen high failed its one resume | `agy-task --model hydrogen --effort xhigh` |
   | Implementation where the worker must iterate on a test run itself (failing test, TDD, debugging) | `opencode-task` (free `opencode-go/` model), `--agent <specialist>` when a specialty applies (lane model, never `lead-dev-hybrid`) |
   | UI, styling, motion, 3D | never a worker: the Claude `frontend-specialist` / `animation-specialist` subagent (Sonnet) |
   | Second opinion on your own diff | `agy-task --review --model neon --effort high` |
   | Context-dependent work that cannot be handed off cold | Your own `Agent` subagents (Claude lane) |

   Workers may only use the allowlisted models in scripts/agy-task (BACKENDS 'allowed'); pick the agy model from the tiers in `agy-delegate`, use the opencode lane default unless the owner names a model (also with `--agent` unless the agent pins an allowlisted `opencode.model`), and never add a model without the owner's OK. A worker's shell only allows the test/build runners in `RUNNERS` (`scripts/agy-task`). Give it a verify command from that list, or run the verify yourself after it lands. For a project in a subdirectory, give the worker `npm --prefix <dir> test` or `npm --prefix <dir> run typecheck` as verify, and pass `--setup 'ln -s <main checkout>/<dir>/node_modules <dir>/node_modules'` so its dependencies exist (setup artifacts are not committed).

   Cross-review: `opencode-task --review` (lane default model) reviews every branch an agy worker wrote; `agy-task --review --model neon --effort high` reviews a branch an OpenCode worker wrote.

   When `agy-task lane` reports `go off`, OpenCode is paused (switch file `~/.config/swarmkit/opencode-off`; remove it to turn OpenCode back on): every worker goes to agy, test-running work included (you run the tests), and cross-review of an agy branch is `agy-task --review --model neon --effort high`. A client repo not cleared for Google still never goes to agy: do that work in the main session (or `junior-dev`/`test-writer`) and tell the user no worker lane is available.

   Client repos: before the first `opencode-task` run in a repo, if `opencode-task client-repo` prints `unknown`, ask the user whether it is a client repo and record the answer (`opencode-task client-repo yes|no`); never answer it yourself. Client repos run on `opencode-go/mimo-v2.6-flash` automatically.

   Before announcing a worker, run `<cli>-task model [--agent NAME] [--model M] [--effort E]` with the start's flags (read-only, starts nothing); it prints `<model> <effort|none>`, the model the worker will actually run on. Announce that, not a guessed lane default.

   The wrapper prints a start banner (slug, model, effort, base, log) on stderr, and `list` shows each task's model, elapsed time and live denied count.

   Prompt additions that avoid wasted resumes: tell opencode workers "you are already in the worktree; do not `cd`", give them the exact verify command (`node test/x.test.js`, `npm test -- src/x`), and tell agy workers "file read and edit tools only, no shell", listing every file they must read (agy has had no search or listing tool since 1.5.8).
5. **Keep slots full.** Start workers with a background Bash call. The running-task limit is **shared across all backends**; the wrapper reads it from the invoked backend's `*_TASK_MAX` (default 3). Do not treat it as 3 per backend. When a task lands and is merged or discarded, immediately start the next queued task so both quotas stay busy. Lane by quota: before each implementation or investigation worker, run `agy-task lane` (`agy-task lane -n N` once before a batch of N) and start it on the lane printed: `agy` → `agy-task`, `opencode` → `opencode-task` on its lane default (no `--effort`). It weighs Gemini and OpenCode Go quota headroom and the workers already running; `none` means both quotas are spent, so tell the user. Overrides, in order: a client repo not cleared for Google never goes to agy; a worker that must run tests itself (TDD, debugging a failing run) goes to `opencode-task` unless `lane` reports opencode blocked, then agy and you run the tests; before the first opencode run in a repo `opencode-task client-repo` must be known; review roles keep their lanes.
6. **Review and merge as results land.** For each finished task:
   - Trust only `ok` in `result.json`; `agy` reports `SUCCESS` even when blocked.
   - Read `git diff <base>..<cli>/<slug>`; the diff is the truth. An agy task that is `NOT ok` only because it tried a shell command (a denied `run_command`) but produced a diff is not a failure: review the diff and run the verify command yourself instead of resuming.
   - Rerun the verify command in the worktree yourself.
   - If something is wrong, `resume` once with concrete feedback (file, line, expected behaviour). `opencode-task` kills a worker at `--max-denied` (10) denied commands or `--max-tool-errors` (20) failed tool calls and records `stopped_by` in `result.json` (`max-denied`, `max-tool-errors`, `timeout`). One resume is allowed after any stop, `max-denied` included, when the worker's edits are worth keeping: the prompt lists the exact problems to fix and forbids the shell commands that were denied (only the plan's test command allowed). If the resumed worker fails or is stopped again, take the task over yourself (a subagent or another lane); never resume twice.
   - `git merge <cli>/<slug>`, then `<cli>-task clean <slug>`.
7. **Cheap second opinion before you report.** Your own review reads diffs on Claude quota; a different model catches different mistakes on other quota. For merged logic of more than ~50 lines, run a cross-review on the merged diff (`opencode-task --review` for code an agy worker wrote; `agy-task --review --model neon --effort high` for code an OpenCode worker wrote) and read only its findings. Skip it for boilerplate and renames.
8. **After the last merge:** run the full test suite, then apply the usual quality gate (`security-auditor`, `code-proofreader`, `release-tester` as the change requires). Report to the user which parts went to which worker/backend.

## Safety facts

- The wrappers are guards, not sandboxes. `agy --yolo` and `opencode --yolo` are unsandboxed. Every other agy run (plain and `--agent`) goes through the worktree path gate (`agy-delegate`); a result warning `gate hook inactive` or `gate check unavailable` means it did not (provably), so nothing was committed; treat that worktree as untrusted.
- `opencode-task` denies file-tool access outside the worktree (`external_directory`), but its allowed shell runners can still write anywhere: a guard against stray edits, not a boundary.
- Never copy `.env` or other secrets into a worktree.
- Only send client repos to a provider the user has OK'd.
- Use `--setup` only for linking or installing dependencies.
