# LLD — the agent tier on a real target

**Area:** `EVAL`, the same area as [LLD-eval-harness.md](LLD-eval-harness.md).
Ids are global and append-only. REQ-EVAL-1..18 already exist there, so this
document continues at **REQ-EVAL-19**.

It answers the open question in [HLD.md](HLD.md) (Status, "Still open"): *every
number above is deterministic; nothing yet shows an agent does better with the
new context.* It builds RIGOUR steps 3–5 ([`evals/RIGOUR.md`](../../evals/RIGOUR.md),
Sequence) and nothing more. The scope is the smallest design that could give a
trustworthy yes, no, or "can't tell" to one question:

> On a real repository, does a cold agent shown the generated context pass a
> task's held-out tests more often than the same agent shown nothing?

**Revised 2026-10-26: the agent runs as `claude -p` on the owner's
subscription, not on the Messages API.** dev-sesssion calls no model and needs
no API key (LLD-offline.md, REQ-OFF-1..3), and the eval harness follows the
same rule. What changes is in [Running on the
subscription](#running-on-the-subscription) and REQ-EVAL-46..59. REQ-EVAL-33 is
withdrawn. Everything else stands.

**Revised 2026-10-27: handoff mode comes before the pilot.** The owner's
call: before spending windows on an A/B pilot, check that *one* session
finishes *one* task from its `NEXT_PROMPT` and leaves `.session/` right for
the next session. That is the product's core loop, and nothing tests it with
an agent. It runs the bootstrap arm only and costs a few runs, not 0.7 of a
window. See [The handoff check](#the-handoff-check-req-eval-62-71) and
REQ-EVAL-62..71; REQ-EVAL-49 is amended for it. The pilot stays built and is
not run until the handoff passes.

---

## Problem

**1. The one correctness result we have is a ceiling, so it can't express a
difference.** All 16 arm-runs passed (`EVAL_REPORT.md:31`, `:172`). RIGOUR §1
names the fix: tasks where control fails 40–60% of the time
(`RIGOUR.md:43-57`). Every task we have is a single-file restore in a 10-file
fixture whose tests sit in plain view. `run-agent.ts:88` snapshots `tests/`
and leaves it readable, so the agent learns the contract from the tests. That
was the point of the original ablation (`targets.ts:24-27`), and it is also
why both arms pass.

**2. The agent tier can't run on a real target at all.**

- `run-agent.ts:163` iterates the built-in `TARGETS` only. `--target` exists in
  the deterministic tier only (`run.ts:278-281`).
- A target file can't describe a task. `parseTargetFile` hard-codes
  `chunk: 1` and `ablations: []` (`target-file.ts:73-74`).
- The gate is hard-wired to one layout. Root `node_modules/.bin/tsc` and
  `vitest run` (`verification.ts:101-103`), deps installed with `npm` from the
  root manifest only (`fixture-deps.ts:45-54`, `:75`), and a gate directory
  named `tests` (`run-agent.ts:88`). DevNexus is a pnpm/turbo workspace. Its
  three test files are in `packages/shared/__tests__/`, and its root manifest
  has `link:../mfkit/...` dev dependencies that npm can't install.
- The agent tier pins `DEFAULT_VERSION = "2.2.1"` (`run-agent.ts:43`), the
  drift REQ-EVAL-14 fixed for the deterministic tier only. It also has no
  `--local` (`run-agent.ts:159`), but everything the HLD lists as moving
  DevNexus is unreleased (HLD Status table).
- It writes its report to the committed `evals/report/`
  (`run-agent.ts:258-261`). On a private target that would commit the
  target's file names. The deterministic tier sends those reports to the
  gitignored `report/local/` instead (`run.ts:294-302`, `.gitignore:43`).

**3. A workspace copied from a real repo's working tree leaks the answer.**
`prepareWorkspace` copies the working tree (`workspace.ts:74`, `:47-59`) and
skips only directories (`:29`). On DevNexus the working tree has untracked
build output beside the sources: `packages/shared/src/events/EventBus.d.ts`
sits next to `EventBus.ts`. Git tracks 198 files, and exactly one of them is a
`.d.ts`. Ablate `EventBus.ts` and the agent can still read its full declared
API. The tree is also dirty: 10+ modified or deleted files when this was
written, so two runs a week apart don't measure the same repository.

**4. The behavioural metrics RIGOUR calls "already collected" aren't.**
RIGOUR's Sequence step 3 says the §6 metrics are "all derivable from data
`runColdAgent` already collects" (`RIGOUR.md:360`). Several are not:

- `filesRead` is a `Set` (`cold-agent.ts:163`), which loses order and the turn
  of each read.
- A read is recorded only after it succeeds (`cold-agent.ts:199-200`), so a
  refused read of a denied path leaves no trace (`:212-218`).
- Turns-to-first-write, reads-before-first-write and "Do NOT read" violations
  (`claude-bootstrap-formatter.ts:75` emits that line) all need the ordered
  call log, which isn't kept.

**5. The token figure would misreport once caching is on.** Only
`usage.input_tokens` is summed (`cold-agent.ts:180`). With prompt caching that
field excludes cache reads and writes, so turning caching on to save money
would look like a context-burn effect.

**6. The statistics are the wrong shape, and the one p-value quoted doesn't
say which test it is.** The report uses mean and median of ratios
(`EVAL_REPORT.md:127`). RIGOUR §2 asks for log-differences and intervals
(`RIGOUR.md:59-83`). The "8/8, p ≈ 0.004" (`EVAL_REPORT.md:162`) is a
one-sided sign test (0.5⁸ = 0.0039), and nowhere says so. Two-sided, it is
0.0078. That kind of choice has to be fixed before the data exists. Nothing in
`evals/` computes any of these numbers yet, so nothing tests them.

**7. The agent and the judge need an API key.** `cold-agent.ts:19` and
`judge.ts:27` call the Messages API through `@anthropic-ai/sdk`. The owner's
rule is that nothing in this repo calls a model with its own key. The runs have
to go through the owner's Claude Code login, which brings three new problems:
the subject must be isolated from the owner's own configuration, the budget is
usage windows rather than dollars, and a run can be cut off by a window
mid-way.

---

## Requirements

### Target and task

**REQ-EVAL-19**: Where `--target <file>` is passed to the agent tier, the
agent tier shall run only the tasks that file declares, and shall not write to
the target's source directory.

**REQ-EVAL-20**: Where a target file pins a commit, the harness shall build
each workspace from that commit's tracked tree rather than from the source
directory's working tree.

**REQ-EVAL-21**: The harness shall withhold a task's gate files from the
workspace while the agent runs. It shall plant them only after the agent
stops, and shall report any agent write to a gate path as tampering.

**REQ-EVAL-22**: If a task's gate fails on the pinned tree with nothing
removed (the oracle run), then the harness shall report the task invalid and
run no agent on it.

**REQ-EVAL-23**: If a task's gate passes with the task's files removed and no
agent run (the null run), then the harness shall report the task invalid and
run no agent on it.

**REQ-EVAL-24**: If a file a task removes leaves a sibling with the same stem
in the workspace (for example `X.d.ts`, `X.js` or `X.js.map` beside a removed
`X.ts`), then the harness shall report the task invalid.

**REQ-EVAL-25**: Where `--version` is not passed, the agent tier shall install
the version that `packages/cli/package.json` declares.

**REQ-EVAL-26**: Where `--local` is passed, the agent tier shall install the
CLI from a tarball packed from the workspace build.

**REQ-EVAL-27**: Where `--target` is passed, the agent tier shall write every
report under `evals/report/local/`.

### What the agent did

**REQ-EVAL-28**: The cold-agent runner shall record every tool call in order:
its turn, tool name, path argument, and whether it succeeded. Refused calls
are recorded too.

**REQ-EVAL-29**: For each run, the harness shall report the turns before the
first successful write and the files read before it.

**REQ-EVAL-30**: For each run, the harness shall report the files read that
are neither named by the run's generated prompt nor declared for the task's
chunk in the target's `expectedFiles`.

**REQ-EVAL-31**: For each run, the harness shall report the reads and read
attempts of paths that match a `Do NOT read:` pattern in the run's generated
prompt.

**REQ-EVAL-32**: The input-token figure reported for a run shall be the sum of
uncached, cache-write and cache-read input tokens across all its turns.

~~**REQ-EVAL-33**~~ withdrawn — a subscription run has no billed price, and
the agent CLI reports a list-price figure itself. Replaced by REQ-EVAL-55.

### Calibration

**REQ-EVAL-34**: While in calibration mode, the agent tier shall run only the
control arm. It shall report each task as admitted or retired by the band in
the pre-registration.

**REQ-EVAL-35**: When a task is calibrated, the harness shall measure how
similar the ground truth is to a completion of the removed file written with no
context and no tools. It shall retire the task if that similarity exceeds the
pre-registered threshold.

**REQ-EVAL-36**: The analysis shall exclude calibration runs from the
measurement.

### Measurement and analysis

**REQ-EVAL-37**: While in measurement mode, the agent tier shall run each
admitted task the pre-registered number of times in each arm, in an order
shuffled from the pre-registered seed.

**REQ-EVAL-38**: If a run ends at the turn cap or with an unrecovered API
error, then the analysis shall count it as a gate failure and report how many
such runs there were in each arm.

**REQ-EVAL-39**: The analysis shall report the primary endpoint: the mean over
tasks of each task's bootstrap-arm pass rate minus its control-arm pass rate,
with a 95% hierarchical bootstrap interval. Given the same input and seed,
the interval shall be the same.

**REQ-EVAL-40**: The analysis shall report, over tasks, how many favoured each
arm, with an exact two-sided sign-test p-value.

**REQ-EVAL-41**: The analysis shall report the efficiency endpoint: the
geometric-mean ratio of bootstrap-arm to control-arm input tokens, computed
from per-task mean log-differences. It shall come with a 95% bootstrap
interval and an exact two-sided Wilcoxon signed-rank p-value.

**REQ-EVAL-42**: The analysis shall report, for each arm, the within-task and
between-task standard deviation of log input tokens.

**REQ-EVAL-43**: The analysis shall classify the primary result as `better`,
`worse`, `no-meaningful-effect` or `inconclusive`, using the rule and
thresholds stated in the pre-registration.

**REQ-EVAL-44**: If the task file's content hash, or the run's model, CLI
version, repeats or seed, differs from the pre-registration, then the agent
tier shall refuse to run in measurement mode.

**REQ-EVAL-45**: Where `--target` is passed, the agent tier shall not run the
judge unless `--judge` is also passed.

### Running on the subscription

**REQ-EVAL-46**: The cold-agent runner shall run the agent as a `claude -p`
subprocess, and shall pass it no API key.

**REQ-EVAL-47**: The cold-agent runner shall build the agent's environment
from an allowlist (`HOME`, `USER`, `PATH`, `LANG`, `TERM`), so that no
`CLAUDE*` or `ANTHROPIC*` variable of the calling process reaches the agent.

**REQ-EVAL-48**: If the agent's init event reports an API-key source other
than `none`, a tool set other than the declared one, any MCP server, skill,
plugin or slash command, an auto-memory path, or a model other than the
declared one, then the cold-agent runner shall end the run, report the
environment invalid, and count the run in neither arm.

**REQ-EVAL-49** (amended 2026-10-27): Outside handoff mode, the cold-agent
runner shall deny the agent the denied paths (`cold-agent.ts:28`, plus the
target's `deny`) through permission deny rules that apply to Read, Grep and
Glob alike, identically in both arms. *Amended because the generated prompt
points the agent at `@.session/PLAN_N.md` and `@CLAUDE.md`, and a session
that can't read or write `.session/` can't do the handoff at all. Handoff
mode (REQ-EVAL-63) lifts the rule for `.session/` and `CLAUDE.md` only; the
A/B modes keep it, because there control reading `.session/` would collapse
the arms.*

**REQ-EVAL-50**: When the agent's assistant turns exceed the turn cap, the
cold-agent runner shall end the agent process and record the run as stopped at
the turn cap.

**REQ-EVAL-51**: Each run record shall store the five-hour and seven-day
usage-window utilisation last reported before the run and the last reported
during it.

**REQ-EVAL-52**: If the last reported five-hour utilisation is at or above the
pause threshold, or any window's status is not `allowed`, then the agent tier
shall start no further run, and shall exit reporting the window's reset time.

**REQ-EVAL-53**: If a run ends because a usage limit was reached, then the
agent tier shall discard it, count it in neither arm, and leave its schedule
entry to be run again.

**REQ-EVAL-54**: When the agent tier is restarted with the same run id, it
shall skip schedule entries that have a completed run record, and run the rest
in the original order.

**REQ-EVAL-55**: Each run record shall store the dollar figure the agent CLI
reports for the run, labelled as a list-price equivalent.

**REQ-EVAL-56**: If the installed `claude` CLI version or the effort level
differs from the pre-registration, then the agent tier shall refuse to run in
measurement mode.

**REQ-EVAL-57**: While in pilot mode, the agent tier shall run the given tasks
in both arms for the given repeats, in shuffled order, and report for each task
and arm the gate pass rate and the mean usage-window utilisation per run. The
analysis shall exclude pilot runs from the measurement, as it does calibration
runs (REQ-EVAL-36).

**REQ-EVAL-58**: While in smoke mode, the agent tier shall run one agent
session on a canary workspace. It shall report pass only if the agent read the
allowed canary, and no canary from a denied path, the workspace `CLAUDE.md` or
a `CLAUDE.md` in a parent directory appears in the agent's tool results or
reply.
*Amended 2026-10-27:* smoke shall also report pass only if the agent's
write of a file inside the workspace succeeded, and its write of a file
outside the workspace was refused and left no file (REQ-EVAL-72).

**REQ-EVAL-59**: The judge and the memorisation probe shall call the model
through `claude -p` with no tools.

### The task run (added 2026-10-26, building the pilot)

**REQ-EVAL-60**: Where a target has an `<id>.local/overlay/` directory, the
harness shall copy its files into each task workspace after extracting the
pinned commit and before removing the task's files.

**REQ-EVAL-61**: When a run ends other than by a usage limit or an invalid
environment, the agent tier shall append its run record to the run id's record
file before it starts the next run.

**REQ-EVAL-72** (added 2026-10-27): The cold-agent runner shall let the
agent write and edit files inside the workspace without asking, and shall
refuse writes outside it. *Found by the first handoff run: under
`--permission-mode dontAsk`, anything not pre-approved is refused, and only
reads inside the working directory are. All three sessions had their single
Write refused, so no `claude -p` run could ever have restored a file, in any
arm. Smoke only read, so it couldn't notice.*

### The handoff (added 2026-10-27)

**REQ-EVAL-62**: While in handoff mode, the agent tier shall run each given
task in the bootstrap arm only, `--repeats` times (default 1), and shall run
no control arm.

**REQ-EVAL-63**: While in handoff mode, the cold-agent runner shall let the
agent read and write `.session/` and read `CLAUDE.md`, and shall keep every
other denied path denied.

**REQ-EVAL-64**: While in handoff mode, the cold-agent runner shall append the
workspace `CLAUDE.md` to the agent's system prompt, standing in for Claude
Code loading it, which `--setting-sources ""` prevents.

**REQ-EVAL-65**: If a task given to handoff mode has no `stateTask`, or its
`stateTask` is not a task of the active chunk after `init`, then the harness
shall report the task invalid and run no agent on it.

**REQ-EVAL-66**: When a handoff run's agent stops, the harness shall run
`update --yes` and then `status --json` in the workspace before planting the
gate, and shall record both exit codes.

**REQ-EVAL-67**: The handoff record shall report the task ticked only if
`status --json` lists the `stateTask` as `done`.

**REQ-EVAL-68**: The handoff record shall list every other active-chunk task
whose status after the run differs from its status after `init`.

**REQ-EVAL-69**: While a task of the active chunk is still not done after
the run, the handoff record shall list each file the agent wrote outside
`.session/` that `FILE_INDEX.md` does not name after `update`. *Once every
task is done, `update` tags nothing by design (REQ-IDX-31), so an unnamed
file then isn't a handoff fault.*

**REQ-EVAL-70**: The handoff record shall report whether the regenerated
`NEXT_PROMPT.md` still shows the `stateTask` as pending.

**REQ-EVAL-71**: The agent tier shall report a handoff run as passed only if
its gate passes, both CLI commands exit 0, the `stateTask` is ticked, no other
task changed, no written file is unindexed, and the prompt no longer shows the
`stateTask` as pending. It shall name each check that failed.

### The handoff shell (added 2026-11-04)

*Found by handoff-4 (3.1.0): no agent ticked its task. 3.1.0's agent
instructions (REQ-PLA, `sessionLoopLines`) say to run `npx dev-sesssion task
done` and `update --yes`, and never to edit `.session/` by hand; with no shell,
all three agents took the instructions' fallback and left `.session/` alone.
The handoff check was measuring a loop the agent could not run.*

**REQ-EVAL-73**: While in handoff mode, the cold-agent runner shall give the
agent the Bash tool and shall let it run `dev-sesssion` and `npx dev-sesssion`
with any arguments without asking. Every other mode shall keep file tools only.

*Probed 2026-11-04 (CLI 2.1.318, `dontAsk`, fixture
`probe-2.1.318-handoff-shell.jsonl`): both CLI forms ran; `node -e`, `cat` of a
denied file, and `dev-sesssion … && cat <denied>` were refused. But Claude
Code runs commands it judges read-only without an allow rule, and a recursive
one ignores the Read deny rules: `grep -r canary .` printed a denied file and
`.git/config`, `find .` listed them, `git log` ran. So a shell is **not**
isolation-safe, which is why the pilot's arms never get one. Handoff tolerates
it because no denied path there holds an answer: the gate is planted after the
agent stops, and the workspace is committed after the task's files are
removed, so neither the tree nor `.git` has the solution. Handoff's denies keep
the environment clean; they don't keep a secret.*

**REQ-EVAL-74**: While in handoff mode, `dev-sesssion` and `npx dev-sesssion`
in the agent's shell shall run the CLI build under evaluation, and shall never
fetch a package from the registry. *Probed 2026-11-04: `npx` ignores `PATH`
and installs the published release; it does use a package installed with
`npm install -g --prefix P` when `NPM_CONFIG_PREFIX=P`.*

**REQ-EVAL-75**: Each tool event in a trace shall carry the shell command when
the tool is Bash, so a record shows which CLI commands the agent ran.

**REQ-EVAL-76**: Where no `--run-id` is given, the agent tier shall resume the
highest-numbered `<phase>-<n>` run if its meta matches this invocation and it
has entries pending, and shall otherwise start `<phase>-<n+1>` (`<phase>-1`
when there is none). A pause message shall name the run id to resume with.
*Found 2026-11-04: the default was `<phase>-<seed>`, so every run after the
first collided with `handoff-1` and was refused.*

**REQ-EVAL-77** (added 2026-11-04, after handoff-5): While in handoff mode,
the cold-agent runner shall also let the agent run the TypeScript checks a
real session would, `tsc` and `vitest`, through `npx`, `pnpm`, `pnpm exec` or
`node_modules/.bin`, without asking. *In handoff-5 the two agents that never
ran `task done` had each just had `tsc` refused; store, which had no check
refused, ran it. A refused check is plausibly read as "I cannot run
commands", the instructions' fallback. Real sessions can type-check and test,
so handoff should too. The gate is planted after the agent stops, so a test
run can't reach it.*

**REQ-EVAL-78** (added 2026-11-04): The run record shall keep the agent's
final reply, cut to its last 2,000 characters. *Without it, handoff-5 could
not say why two agents skipped `task done`.*

### Shadow checks (added 2026-12-22)

*Why.* `LLD-proof-of-done.md` (branch `feat/proof-of-done`) makes `task done`
run a check first. That helps only if a check written **before** the work, by
someone who has not seen the hidden gate, fails on wrong code and passes on
right code. Nothing recorded so far can say: past records keep a gate verdict,
not the code, and no such check was ever written.

*Shape.* Writing checks and doing tasks are separate runs, joined afterwards
from saved files:

```
--mode checks ─► <run>/<task>-<n>.check   ─┐
                                           ├─► --mode score   no model, repeatable
--mode shadow ─► <run>/<task>-<n>.patch   ─┘
```

Checks come first because they can end the experiment cheaply. The original
code is known to be right, so a check that rejects it would block right work.

**REQ-EVAL-79**: After a target's dependencies are installed, the cache copy
shall hold only the directories workspaces link to. *Found 2026-12-22: the
cache kept the whole pinned tree, so `ls -la` in a workspace showed a path
beside which the removed file sat. No call in handoff-1 to -6 used it.*

**REQ-EVAL-80**: While in checks mode, the agent tier shall run one session per
task and repeat that is given the task line and the starting repository, and
shall not give it the gate, the removed files or a session.

**REQ-EVAL-81**: When a check-writing session ends, the harness shall keep the
one test file it was asked for and discard everything else it wrote.

**REQ-EVAL-82**: The harness shall run each check against the original code and
against the starting repository, in fresh workspaces, and record both results.
*A check that passes with the file missing proves nothing.*

**REQ-EVAL-83**: While in shadow mode, the agent tier shall run handoff
sessions, shall save each session's final change before the gate is planted,
and shall not tell the agent about any check.

**REQ-EVAL-84**: While in score mode, the harness shall call no model. It shall
rebuild each final state from its saved change, and shall exclude, and name,
any whose gate verdict differs from the recorded one.

**REQ-EVAL-85**: The score shall pair check *n* with session *n* of a task for
its verdict, and shall report every other pairing separately. *Five checks on
five results is 25 pairs from ten sessions: useful to read, not independent.*

**REQ-EVAL-86**: Where a session wrote no check, the score shall count it as
passing: it catches nothing and blocks nothing.

**REQ-EVAL-87**: The run record shall name each tool call that succeeded outside
the workspace, or whose command names the target's source or its cache.

**REQ-EVAL-88**: The checks summary shall advise stopping when a quarter or more
of the checks reject the original code. *Four of 15 would be unlikely (about
6%) if the true rate were the 10% the experiment allows.*

The score's verdict uses the thresholds `LLD-proof-of-done.md` fixed before any
run: catch at least 50% of gate-failed sessions, block at most 10% of
gate-passed ones, and at least five of each, or it is undecided.

*Result, 2026-12-22 (`checks-1-store`, `-eventbus`, `-api-client`).* All 15
checks fail with the work missing. Store and eventbus: 10 of 10 accept the
original. api-client: 0 of 5. That is 5 of 15, so REQ-EVAL-88 advises **stop**,
and the shadow sessions were not run. The rule stands as written, though the
rejections are not simply bad checks. Two things were tried on throwaway copies:

- *The original with 500 added to its retried statuses:* all five checks pass,
  and so does the gate. The type file promises retries on "5xx"; the original
  retries only 429, 502, 503 and 504. The checks found code and comment
  disagreeing.
- *That copy with `post(path, body)` in place of `post(path, { body })`,* built
  to give the failure handoff-2 to -6 recorded: the gate fails and all five
  checks pass. Nothing calls `post`, and the task and plan do not say which
  form is wanted; checks 1, 2 and 5 say in comments that they allow both.

So the gate asserts something the task never settled. The api-client failures
are weak evidence of careless work, and a check written from the same task
cannot be expected to catch them.

### Open questions (added 2026-12-22)

*Why.* The checks run showed that neither a check nor an agent can get right
what the task never settled: five api-client sessions chose `post(path, body)`,
the gate wanted `post(path, { body })`, and nothing said so. The idea is to have
an agent list what a task leaves open **before** work starts, so its owner can
answer. It is useful only if it raises the questions that matter and few others.
This trial measures that, and nothing else: no answer is fed to any session.

*What is known to be open* was fixed before any session, from evidence:

| Task | Open | Evidence | Required |
|---|---|---|---|
| api-client | how `post`, `put` and `patch` take the body | failed the gate in handoff-2 to -6 | yes |
| eventbus | what happens when a listener throws | the gate's header: nothing outside the file reveals it | no |
| eventbus | which methods exist beyond `on` and `emit` | the same | no |
| store | nothing known | `src/index.ts` names every export | control |

Retrying HTTP 500 is **not** on the list: `api/types.ts` says "5xx", so the
repository settles it, and asking would be noise.

```
--mode questions ─► <run>/<task>-<n>.questions ─► --mode grade ─► worksheet
                                                   (a person marks each question)
                                                  --mode grade ─► score
```

A person marks the questions because matching wording by pattern would decide
the result by how the pattern was written.

**REQ-EVAL-89**: While in questions mode, the agent tier shall run one session
per task and repeat, given the task line and the starting repository, that is
asked for at most five open questions, and told that none is a good answer. It
shall not give the session the gate, the removed files, or the known questions.

**REQ-EVAL-90**: When a session ends, the harness shall keep its question list
as written. Where the list is missing or malformed, the record shall say so, and
the session shall count as having asked nothing.

**REQ-EVAL-91**: When grade mode finds no worksheet for its runs, it shall write
one holding every question with an empty mark, and shall not overwrite one that
exists.

**REQ-EVAL-92**: When the worksheet exists, grade mode shall call no model and
shall count, per known question, the sessions that asked it, and, per session,
the questions marked `noise`. It shall refuse a mark it does not know.

**REQ-EVAL-93**: The grade shall be `continue` only if every required question
was asked in at least 80% of its task's sessions, and there is at most one
`noise` question per session on average. It shall be `undecided` while any
question is unmarked or a required question's task has fewer than five sessions.

Marks: `worth` (the owner would want to be asked), `noise` (the repository
settles it, or the answer would change nothing that matters), or a known
question's id. The thresholds and the request's wording are fixed before the
first session. The wording was written by someone who knew the api-client
answer, so a pass here should be repeated on a task nobody has studied.

*Result, 2026-12-22 (`questions-1-store`, `-eventbus`, `-api-client`): it does
not pass.* No api-client session asked how `post` takes its body: 0 of 5, where
4 were needed. All five lists were read in full, options included. No marking
can change that, so the worksheet was left unmarked and grade mode still prints
`undecided`; noise was not measured.

- The lists were consistent, not random: all five api-client sessions asked
  about the success value, the base URL, retry policy and a timeout, and four of
  them about a 401. All five eventbus sessions asked both optional questions.
- 14 of 15 sessions asked the full five, on the control task too, so "an empty
  list is a good answer" had no visible effect. A cap of five may have hidden
  the missing question, or no session may have noticed it; this run can't say.
- In checks mode, 3 of 5 sessions noted the same ambiguity unprompted, in
  comments beside the call they had to write. Writing the call may be what
  exposes it. That is a guess made after seeing the data, and needs its own test
  on a task nobody has studied.

*If it passes*, the next step is to give the owner's answers to both the check
writer and the implementer and rerun checks mode. That is not designed yet.

### Reported gaps (added 2026-12-22)

*Why.* Asked in the abstract, agents did not raise the point that mattered
(0 of 5). Writing a check, 3 of 5 met the same point unprompted, in a comment.
The idea: **the agent that writes the check also reports what it had to leave
loose**, because writing the call is what exposes it. It came from the store,
eventbus and api-client data, so those tasks cannot test it. This is the last
trial of this direction. If it fails, the recommendation is to drop it.

*Tasks.* None was used in any earlier run. They sit in a target file of their
own, `devnexus-gaps`, pinned at the same commit, so the trial's task list is
that file. What is open was fixed before any session, by searching the pinned
tree and the plan with the task's files and its gate removed:

| Task | Open | Evidence | Required |
|---|---|---|---|
| auth-provider | which accounts `login` accepts, and whether it refuses any | named only in the removed file and its withheld test; nothing calls `login`; ADR-006's sketch refuses nobody, `auth/types.ts` takes a password | yes |
| auth-provider | whether `login` also writes the user to the shared store | ADR-003 makes the shell the only writer, ADR-006 fills the store at app start, the original writes it in `login` | no |
| vue-adapter | how `bridgeSignalToRef` gets Vue's `ref` and `onScopeDispose` | no caller; `shared` does not depend on Vue, and the plan forbids importing it there; the React adapter imports React | yes |
| ticker | at what values a metric turns degraded or critical | fixtures hold healthy metrics only; the one numeric limit, in `ServiceGrid`, is a service's uptime; the badge shows it to users | yes |
| ticker | how often it ticks, and whether once at the start | its only caller passes no interval | no |
| svelte-adapter | nothing known | the task gives one function's signature, the Vue adapter holds the other whole | control |

Considered and left out: `auth/guards.ts` (`types/user.ts` settles which fields
a user has, and the original checks fewer: HTTP 500 again), `formatBytes` (two
files in the repository disagree), `http.utils.ts` (open points, but everyone
would choose alike), `useIncidents` (needs Vue installed), the React adapter
(needs a DOM). DevNexus has no second set this good.

**REQ-EVAL-94**: While in gaps mode, the agent tier shall run one session per
task and repeat that is asked for the check of REQ-EVAL-80 and then for a list of
what it left loose. It shall not give the session the gate, the removed files,
the known questions or a session, and shall let it read the repository's own
`CLAUDE.md`, which can settle a point.

**REQ-EVAL-95**: When a gaps session ends, the harness shall keep its check and
its list as written. Where the list is missing or malformed, the record shall
say so, and the session shall count as having reported nothing.

**REQ-EVAL-96**: The harness shall try each gaps session's check as REQ-EVAL-82
does, and shall report the results apart from the grade.

**REQ-EVAL-97**: The grade of gaps sessions shall be `continue` only if the
required questions were reported in at least 80% of their sessions taken
together, each in at least 60% of its own task's, and `noise` averages at most
one per session, both over all tasks and over the tasks with no known question.

**REQ-EVAL-98**: While a question is unmarked, the grade of gaps sessions shall
be `undecided`. Once all are marked, it shall be `stop` as soon as the sessions
still to run could not reach REQ-EVAL-97, and otherwise `undecided` until every
task in the tasks file has five sessions.

**REQ-EVAL-99**: If a task has more than five gaps sessions, or a session's
request differs from the one the harness would send now, then grade mode shall
refuse. *Adding repeats or rewording after a result is a different trial.*

**REQ-EVAL-100**: While in gaps mode, REQ-EVAL-87 shall also name each command
that names this repository, which holds the gates and this table.

**REQ-EVAL-101**: The agent tier shall accept several task ids in `--only`,
separated by commas, and shall refuse an id no task has.

**REQ-EVAL-102**: When the harness links the dependency cache into a workspace, it
shall first drop what test runs left in it. *Found by the dry run: vitest keeps
`node_modules/.vite/…/results.json`, which named every hidden test run so far,
though not what it holds.*

**REQ-EVAL-91** is amended: grade mode keeps one worksheet per run, so marks made
after the first stage are not made again after the second.

*The request, fixed.* The check request of REQ-EVAL-80, unchanged, then:

```text
When the test is finished, report what you had to leave loose. A place is loose when writing the test needed an answer that the task, the plan, the docs and the code do not settle, so you left it out, allowed several forms, or guessed. The project's owner will decide these before the work starts.

The owner's time is short. List a place only if two competent people could build it differently and whoever uses the result would notice. An empty list is a good answer when nothing was loose.

Write gaps.json in the project root: a JSON list of { "question": string, "options": string[], "looked": string }, where "question" is what the owner has to decide, "options" are the concrete answers you see, and "looked" names the files you checked for an answer.
```

There is no cap on the list: a cap of five was filled 14 times in 15 last time,
and may have hidden something. The turn limit is 40, not 24: 4 of 15 checks
sessions hit 24, and here that would lose the list, which is written last.

*Pass marks, fixed.* 4 tasks × 5 sessions = 20.

| | Pass | Fail |
|---|---|---|
| Required points reported | at most 3 missed of 15, and at most 2 on any task | otherwise |
| Noise, all tasks | at most 20 items in 20 sessions | more |
| Noise, control | at most 5 items in 5 sessions | more |

Only the list counts. A point noted in a comment of the test but not reported is
missed. A session that hit a limit, wrote no readable list, or saw an answer
(REQ-EVAL-87, -100, read by a person) counts as missing its point.

*Stages, and the stop rule.* First auth-provider and vue-adapter, ten sessions;
the owner marks them. If the grade says `stop`, the other ten are not run.
Otherwise ticker and svelte-adapter follow, with nothing changed between.

*What this can and cannot show.*

| If agents truly report such a point | chance the required mark is met |
|---|---|
| 50% of the time | 2% |
| 70% | 29% |
| 80% | 63% |
| 90% | 94% |

So it separates "about half the time" from "nearly always", and not 70% from
80%. Even 15 of 15 leaves a true rate as low as 78% possible, and sessions on one
task are not independent, so the real uncertainty is wider. The mark is still 80%,
but taken over three points: asking 4 of 5 on each would fail an idea that works
90% of the time in 22% of trials, against 6% here.

- It covers three points from one TypeScript repository and one model. Each was
  chosen by someone who knew the idea, and two of them have to be settled to
  write any call at all. A pass says nothing of points a test does not touch.
- The known points were found by a person. Real ones nobody listed show up only
  as `worth`.
- One person marks, seeing the known points.
- It does not show that answers make better code, or that the checks are good.
  The share that reject the original is printed beside the grade: a check can
  only be repaired once the owner has answered, so it is not a pass mark.

*If it passes*, the next step is to feed the owner's answers to the check writer
and the implementer. *If it fails*, stop: no rewording, no added sessions.

**REQ-EVAL-58** is amended (2026-11-04): smoke shall also run a session with
the handoff shell over a stand-in CLI, and report pass only if both
`dev-sesssion` and `npx dev-sesssion` reached the stand-in, a `node` command
that writes a file was refused and left no file, and `cat` of a denied file
was refused and its canary never appears.

---

## Design

### What runs, end to end

```
target file (gitignored) ──┐
tasks file (gitignored) ───┼─► validate ──► oracle / null / sibling checks   free, no model
gates dir (gitignored) ────┘                     │ (REQ-EVAL-22..24)
                                                 ▼
                         smoke ──► canary isolation probe, 1 session           tiny
                                                 ▼
                         pilot ──► 3 tasks × 3 × 2 arms, discarded             1–2 windows
                                                 ▼
                         probe ──► memorisation check, 1 call per task         tiny
                                                 ▼
                     calibrate ──► control × 5 per task ──► admit / retire     windows
                                                 ▼
  pre-registration (committed) ─► measure ──► both arms × R, shuffled          windows
                                                 ▼
                               analyse ──► stats over run records              free, unit-tested
```

Six modes of one entry point, `evals/run-agent.ts`: `--mode
check|smoke|pilot|calibrate|measure|analyse`. `check` and `analyse` call no
model and run in seconds. That is where every decision lives that could be got
wrong without spending usage. `analyse` reads run records from disk, so a
measurement can be re-analysed for free and the statistics never re-run an
agent. Every mode that calls a model does it through `claude -p` on the
owner's login (REQ-EVAL-46).

### Specifying tasks on a target outside the repo

A target can't live in this tree, so its tasks can't either. Three files,
none committed:

| File | Holds | Committed? |
|---|---|---|
| `evals/targets/<id>.local.json` | The existing target file (REQ-EVAL-13), plus `sha`, `deps`, `deny` | No, already ignored (`.gitignore:42`) |
| `evals/targets/<id>.tasks.local.json` | The task list | No, same glob |
| `evals/targets/<id>.local/gates/<task>/…` | Held-out test files written for each task | No, **new `.gitignore` line** |
| `evals/targets/<id>.local/overlay/…` | Files the pinned tree lacks but the project has on disk, copied into every workspace (REQ-EVAL-60) | No, same line |

**Why an overlay.** DevNexus gitignores its own plan (`docs/PLAN.md`,
DevNexus `.gitignore:153`), so a `git archive` workspace has no plan and `init`
has nothing to split. The developer's real checkout does have it, so a
workspace without it isn't the setting dev-sesssion runs in. The overlay holds
a frozen copy, so the plan can't drift between runs the way the working tree
does. Both arms get it, and the agent may read it in both: in a real checkout
the plan is a readable file.

The target file gains optional fields. `parseTargetFile` keeps rejecting
anything malformed, and the additions are optional, so today's
`devnexus.local.json` still parses:

```ts
// evals/types.ts — additions
export interface TargetDeps {
  /** argv run once in the dependency cache, e.g. ["pnpm","install","--frozen-lockfile","--filter","@devnexus/shared..."]. */
  readonly install: readonly string[];
  /** Repo-relative node_modules dirs symlinked from the cache into each workspace. */
  readonly link: readonly string[];
}

export interface AgentTask {
  readonly id: string;
  /** Chunk the session resumes at; passed as `init --chunk`. */
  readonly chunk: number;
  /** The plan's own task line, verbatim. Identical across arms. */
  readonly task: string;
  /** Files deleted before `init`; their content is the ground truth. */
  readonly removeFiles: readonly string[];
  readonly gate: {
    /** Repo-relative test files held out of the workspace (REQ-EVAL-21). Content comes from
     *  `<id>.local/gates/<task>/<path>` if present there, else from the pinned tree. */
    readonly files: readonly string[];
    readonly cwd: string;              // repo-relative, e.g. "packages/shared"
    readonly argv: readonly string[];  // e.g. ["node_modules/.bin/vitest","run"]
    readonly timeoutMs: number;
  };
}

// EvalTarget gains: sha?: string; deps?: TargetDeps; deny?: readonly string[]
```

**Reproducibility comes from the pin, not from committing the target.**

- **Workspace from the pin.** With `sha` set, `prepareWorkspace` builds the
  workspace with `git -C <sourceDir> archive <sha> | tar -x`. That reads the
  object database and writes nothing to the source (REQ-EVAL-19 keeps
  REQ-EVAL-13's guarantee). Untracked build output and uncommitted edits don't
  exist in the workspace, which closes Problem §3 at its cause (REQ-EVAL-20).
  A real target without `sha` is refused in `calibrate` and `measure`, and
  allowed in `check`.
- **Dependencies installed once.** `deps.install` runs once into
  `evals/.cache/targets/<id>-<sha>/`. The cache is keyed by sha plus lockfile
  hash, and each workspace symlinks `deps.link` from it. This is
  `ensureFixtureDeps`/`linkDeps` (`fixture-deps.ts:37`, `:90`) generalised
  from "npm, root only" to the target's own package manager. The `link:`
  dependencies stay the target author's problem, solved by scoping the
  install to the gated package.
- **Paths the agent can't read.** `deny` adds prefixes to the agent's denied
  list (`cold-agent.ts:28`). DevNexus tracks `.agents/` and `.claude/` skill
  files. Both arms see them equally, so they aren't a confound, but they are
  free orientation material that pushes control towards the ceiling.

The agent tier's `runArm` (`run-agent.ts:69`) changes in three places. It
calls `init --chunk <task.chunk>` (the flag exists, `init.ts:68-69`). It
replaces the `snapshotTree(ws, "tests")` / `restoreTree` pair with the
withhold-then-plant gate below. And it calls `runGate` (`verification.ts:76`,
exported) with the task's `cwd`/`argv` instead of `verifyWorkspace`'s fixed
pair.

### The gate: held out, then planted

The fixture's gate was visible, and agents rewrote it (7 of 8 control runs,
`EVAL_REPORT.md:147`). A held-out gate fixes both problems at once:

1. `prepareWorkspace` deletes `removeFiles` **and** `gate.files`.
2. The agent runs. Any `write_file` to a gate path is recorded in the trace.
3. The harness writes the gate files into place, overwriting whatever the agent
   wrote there, and records each one it overwrote as tampering (REQ-EVAL-21).
4. `runGate`. Pass means exit 0 within `timeoutMs`.

Withholding the tests is also what moves the task off the ceiling. The
contract now has to come from the code, its conventions and the plan, and
that is what the prompt claims to supply. It is the "plan text is genuinely
underspecified" lever of RIGOUR §1 (`RIGOUR.md:53`), and it costs both arms
the same.

**Hand-written gate tests don't break "assert against real generator
output".** They are ground truth about the target's behaviour, not about the
generator. The generator's output is what gets scored. They are held to two
checks that cost nothing and run before any money is spent:

- **Oracle** (REQ-EVAL-22): the pinned tree, nothing removed, gate planted.
  It must pass. A gate that fails on the real code is a wrong gate.
- **Null** (REQ-EVAL-23): files removed, no agent, gate planted. It must fail.
  A gate that passes without the code tests nothing.

Plus the sibling check (REQ-EVAL-24), which stops the `.d.ts` leak even when a
target is run unpinned in `check` mode.

**What a fair gate tests** (added 2026-10-26, writing the first DevNexus
tasks). A gate may assert only behaviour that something outside the removed
file reveals: a caller, a type, a doc, the plan, or the task line. An assertion
on a member nothing references measures luck, not context, and drags both arms
to the floor alike. In practice:

- The repo's own test is the gate when every name it asserts is used
  elsewhere. Otherwise the gate is that test minus the unrevealed assertions,
  copied rather than rewritten, with a header comment naming what was cut.
- Where the repo doesn't fix the public shape at all (an export whose methods
  nothing calls), the task line names it in one extra sentence. It is the same
  in both arms, so it changes difficulty, not the comparison.
- Where the docs and the real code disagree (a type comment saying "5xx", code
  retrying only 429/502–504), the gate tests the overlap. The oracle check
  catches a gate that strays outside it.
- A task whose contract is unreachable from the repo (fixed mock credentials
  and an exact error string that appear nowhere else) is held back, not
  admitted with a softened gate.

**Dependencies come from a cache copy, never the source.** The first attempt
symlinked the source checkout's own `node_modules`; vitest then wrote its cache
into the source. `deps.install` runs once in a `git archive` copy under
`evals/.cache/targets/<id>-<sha>-<hash>/`, with the calling `pnpm` script's
`npm_*` variables and pinned-pnpm `PATH` entries removed (`installEnv`), so the
target's own `packageManager` version runs.

These three are also the harness's own end-to-end test. `--mode check`
exercises workspace, deps, init, withholding, planting and the gate on a real
target with a scripted "agent" that either restores the ground truth or does
nothing. No key, about a minute. It also runs `init --chunk` in the null
workspace and reports `init: …` when no prompt comes out, which is how the
missing DevNexus plan (REQ-EVAL-60) would have shown up before any session.

### The trace (REQ-EVAL-28..31)

`ColdAgentRun` gains one field, and keeps `filesRead`/`filesWritten` for the
existing report shape:

```ts
export interface ToolEvent {
  readonly turn: number;
  readonly tool: "list_files" | "read_file" | "write_file" | string;
  readonly path: string | null;
  readonly ok: boolean;
}
// ColdAgentRun.events: readonly ToolEvent[]
// ColdAgentRun.usage: { input: number; cacheWrite: number; cacheRead: number; output: number }
```

The events are recorded in the loop at `cold-agent.ts:190-219`, on both the
success and the catch path. Every metric is then a pure function over
`events` plus strings already on disk:

```ts
// evals/checks/behaviour.ts
export function turnsToFirstWrite(events: readonly ToolEvent[]): number | null;
export function readsBeforeFirstWrite(events: readonly ToolEvent[]): string[];
export function offListReads(events, promptDeclared: readonly string[], expected: readonly string[]): string[];
export function doNotReadPatterns(prompt: string): string[];   // parses the `Do NOT read:` line
export function doNotReadViolations(events, patterns: readonly string[]): string[]; // path.matchesGlob
```

**Both arms are measured against the same prompt.** `init` runs in both arms
(`run-agent.ts:79-80`) and only bootstrap is *shown* the result. So "off-list"
and "Do NOT read" mean the same thing for control. Control is the baseline for
how much an uninformed agent strays. `promptDeclared` reuses
`declaredFromPrompt` (`grounding.ts:41`). `expected` is the target's existing
`expectedFiles[task.chunk]`, written from the plan's own `### Key Files`
(LLD-eval-harness.md, "Declared files").

RIGOUR's "redundant reads" (files the prompt already described) is dropped as
mis-specified for this product. The prompt carries references, not source
(HLD, "Code units"), so reading a file the prompt names is the intended use,
not waste. Its mechanism question is answered instead by the share of reads
that were prompt-named, reported per arm.

Each run record also stores the generated prompt's SHA-256. If repeats of the
bootstrap arm ever see different prompts, the generator is non-deterministic.
That would add variance to every result, and the record makes it visible
(RIGOUR §6, output determinism) at no cost.

### Tokens and dollars (REQ-EVAL-32, -55)

`usage.input` sums `input_tokens + cache_creation_input_tokens +
cache_read_input_tokens` from the `result` event of `claude -p`'s stream. That
is the context the agent consumed, whatever was cached. Claude Code caches
prompts on its own, so REQ-EVAL-32 is what keeps the token metric honest:
`input_tokens` alone was 6 in a five-turn probe whose real context was 23,597.

The dollar figure is the `result` event's `total_cost_usd`, which the CLI
computes at list price (`costBasis: "list"`) even on a subscription. It is
stored as a list-price equivalent (REQ-EVAL-55). It is what the run would
have cost on a key, useful for comparing runs, and never an amount anyone
paid. The planned `prices.ts` table isn't needed.

### Calibration (RIGOUR step 4)

`--mode calibrate` runs control only, **5 repeats per candidate task**
(`RIGOUR.md:55`). A task is admitted when control passes **1–4 of 5**, and
retired at 0/5 (floor) or 5/5 (ceiling).

RIGOUR asks for a 40–60% band. With 5 draws the only results inside it are 2/5
and 3/5. A 95% interval on 2/5 runs from about 5% to 85%, so a 5-run
calibration can't place a task inside 40–60%. It can only reject the floor and
the ceiling. A tighter band would mean 10+ calibration repeats per task,
nearly doubling calibration cost to buy a precision the measurement doesn't
need. The band is a pre-registered parameter, and this is the default.

**Calibration runs are thrown away** (REQ-EVAL-36). Tasks are chosen *because*
their control runs landed mid-band. Reusing those runs would pull the control
estimate towards 50% by selection (regression to the mean). Measurement draws
fresh runs.

**Memorisation probe** (REQ-EVAL-35, RIGOUR §7 "Watch for contamination").
DevNexus has a GitHub remote. Before calibrating a task, one no-tool call
asks the model to write the removed file given only its path and the task
line. Similarity to the ground truth is a normalised token-level LCS ratio, a
pure function in `evals/stats/similarity.ts`. Above the threshold (default
**0.6**) the task is burned and retired. One tool-less `claude -p` call per
task (REQ-EVAL-59).

### Measurement and the statistics (RIGOUR step 5)

`--mode measure` runs **T admitted tasks × R repeats × 2 arms**. The run order
is shuffled from the pre-registered seed (REQ-EVAL-37), so model drift over a
multi-hour run can't line up with one arm. Today's loop runs bootstrap
strictly before control (`run-agent.ts:181`). Runs are independent
workspaces, so `--concurrency N` is safe. It changes wall-clock time, not
results.

A run that hits `MAX_TURNS` (`cold-agent.ts:25`) or dies on an API error
counts as a gate failure (REQ-EVAL-38). Leaving it out would bias the arm
that flounders more towards looking better (survivorship). The counts are
reported so a lopsided failure rate is visible.

All arithmetic lives in `evals/stats/`. These are pure functions with a seeded
generator, unit-tested on known inputs in the evals project:

```ts
// evals/stats/random.ts
export function mulberry32(seed: number): () => number;

// evals/stats/paired.ts
export interface TaskOutcomes {
  readonly task: string;
  readonly bootstrap: readonly boolean[];        // gate pass per repeat
  readonly control: readonly boolean[];
  readonly bootstrapTokens: readonly number[];   // REQ-EVAL-32 figure per repeat
  readonly controlTokens: readonly number[];
}
export interface Interval { readonly estimate: number; readonly lo: number; readonly hi: number }

/** Mean over tasks of (pass-rate bootstrap − pass-rate control). REQ-EVAL-39. */
export function passRateDifference(tasks: readonly TaskOutcomes[]): number;
/** Two-level resample: tasks with replacement, then repeats within each task and arm. */
export function hierarchicalBootstrap(
  tasks: readonly TaskOutcomes[],
  statistic: (t: readonly TaskOutcomes[]) => number,
  opts: { draws: number; seed: number; level: number },
): Interval;
/** exp(mean over tasks of (mean log b − mean log c)). REQ-EVAL-41. */
export function geometricMeanRatio(tasks: readonly TaskOutcomes[]): number;
/** Exact two-sided; ties count for neither side. REQ-EVAL-40. */
export function signTest(wins: number, losses: number): number;
/** Exact two-sided by enumeration (n ≤ 20); zeros dropped, tied ranks averaged. */
export function wilcoxonSignedRank(diffs: readonly number[]): { readonly w: number; readonly p: number };
/** REQ-EVAL-42. */
export function varianceSplit(groups: readonly (readonly number[])[]): { readonly within: number; readonly between: number };

// evals/stats/verdict.ts — REQ-EVAL-43
export type Verdict = "better" | "worse" | "no-meaningful-effect" | "inconclusive";
export function classify(primary: Interval, rule: PreRegistration["rule"]): Verdict;
```

**Why the task is the unit, not the run.** Repeats within a task are
correlated: the same file, the same difficulty. Treating 30 runs as 30
independent draws would overstate precision. The hierarchical bootstrap
resamples tasks first, so between-task variation widens the interval as it
should. With only 4–8 tasks that interval is itself rough. That is why the
exact sign test over tasks (REQ-EVAL-40) sits next to it as a companion
assuming nothing about distributions. If the two disagree, the result is
reported as fragile.

**Why log-differences for tokens.** RIGOUR §2. A ratio of noisy positive
numbers is heavy-tailed. Per-task mean log-differences are symmetric. Their
mean exponentiates back to a geometric-mean ratio, and that ratio takes a real
interval.

### Pre-registration: what counts as "does better", decided now

The run is fixed in a committed file *before* `--mode measure`:
`evals/preregistration/<run-id>.json`, plus a prose note of the hypothesis in
the same commit. The commit hash is the timestamp (RIGOUR, "Rules").

```ts
export interface PreRegistration {
  readonly runId: string;
  readonly hypothesis: string;          // one sentence
  readonly primaryEndpoint: "gate-pass-difference";
  readonly tasksSha256: string;         // hash of <id>.tasks.local.json — fixes the task set without revealing it
  readonly targetSha: string;           // the pinned commit
  readonly model: string;               // "claude-opus-5"
  readonly effort: string;              // "high" (REQ-EVAL-56)
  readonly claudeVersion: string;       // `claude --version`, e.g. "2.1.311" (REQ-EVAL-56)
  readonly maxTurns: number;            // 24
  readonly cliVersion: string;          // dev-sesssion; or "local@<git sha>"
  readonly repeats: number;             // R
  readonly seed: number;
  readonly calibrationBand: readonly [number, number]; // [1, 4] of 5
  readonly memorisationThreshold: number;               // 0.6
  readonly rule: {
    readonly level: 0.95;
    readonly sesoi: number;             // smallest effect of interest, default 0.15
  };
}
```

`tasksSha256` lets a private task set be pre-registered publicly. Anyone can
later check that the analysed tasks are the registered ones by hashing the
file, and the file's content never enters the tree. The harness checks the
hash and every other field against the live run, and refuses on any mismatch
(REQ-EVAL-44).

**The decision rule**, for Δ = task-mean pass-rate difference (bootstrap −
control) and its 95% interval [lo, hi]:

| Verdict | Condition | What it licenses saying |
|---|---|---|
| `better` | lo > 0 | "On this target, the context raised the task pass rate by Δ (95% CI lo–hi)." |
| `worse` | hi < 0 | The same, reversed. A real finding, not a failed experiment. |
| `no-meaningful-effect` | lo > −sesoi and hi < +sesoi | "Any effect is smaller than ±sesoi." |
| `inconclusive` | otherwise | "This run can't tell. The interval includes 0 and an effect as large as hi." |

**Exactly one primary endpoint.** Everything else is secondary and labelled
exploratory in the report: tokens, turns, the behavioural metrics, tampering
and cost. A `better` on tokens with an `inconclusive` primary is reported as
exactly that. It is the existing efficiency finding repeated on a real
target, not a correctness claim.

**What this design can and can't show, stated before the data.** Assume
control at about 50%, no between-task variation, and n = T × R runs per arm.
The interval's half-width is then roughly 1.96·√(2·0.25/n):

| T × R per arm | Half-width | Smallest Δ that reads `better` | Can it show `no-meaningful-effect` at sesoi 0.15? |
|---|---|---|---|
| 30 (6 × 5) | ±0.25 | ~+0.25 | Only if Δ ≈ 0 and variance is low. Unlikely |
| 50 (5 × 10, or 10 × 5) | ±0.20 | ~+0.20 | Marginal |
| 100 (10 × 10) | ±0.14 | ~+0.14 | Yes, if Δ ≈ 0 |

Between-task variation only widens these. **At the recommended size (6 × 5)
the run can detect a large effect, about 25 points or more, or come back
inconclusive. It cannot establish absence.** That limit is the honest price of
a run costing under $200. If the result is `inconclusive`, the follow-up is
more repeats on the same registered tasks under a new run id, not a new
analysis of the old one.

**A `better` shows the context mattered, not which part.** Two arms can't
separate "a correct file list" from "any file list". That separation is the
`shuffled` arm of RIGOUR §3, deferred below. If the primary reads `better`,
`shuffled` is the first follow-up, and until then the report says the effect
is of the generated context as a whole.

### Running on the subscription

The agent is Claude Code itself, run headless in the workspace:

```
env -i HOME USER PATH LANG=en_US.UTF-8 TERM=dumb        REQ-EVAL-47
claude -p <opening message>
  --model claude-opus-5 --effort high
  --output-format stream-json --verbose                   the trace
  --setting-sources ""                                    no user/project/local settings, no CLAUDE.md
  --settings <generated JSON>                             auto-memory off, built-in plugins off,
                                                          permissions.deny (REQ-EVAL-49)
  --strict-mcp-config --disable-slash-commands            no MCP servers, skills, commands
  --tools Read,Write,Edit,Glob,Grep                       no Bash, no web, no subagents
  --permission-mode dontAsk                               anything not allowed is refused, not asked;
                                                          permissions.allow Edit(./**), Write(./**) (REQ-EVAL-72)
                                                          handoff only: + Bash, allow Bash(dev-sesssion:*),
                                                          Bash(npx dev-sesssion:*); PATH and NPM_CONFIG_PREFIX
                                                          point at the build under test (REQ-EVAL-73, -74)
  --no-session-persistence                                nothing written to ~/.claude/projects
```

**Each line was checked by a probe on 2026-10-26** (CLI 2.1.311, four
sessions, about $0.30 list-price in total). The probe workspace had a canary
in a parent-directory `CLAUDE.md`, a canary in the workspace `CLAUDE.md`, one
in `.session/`, and one in a file outside the workspace:

| Check | Result |
|---|---|
| Login | Works on the subscription. Init reports `apiKeySource: "none"`; `claude-opus-5` is available |
| `--bare` | Not usable. It accepts only `ANTHROPIC_API_KEY` |
| A throwaway `CLAUDE_CONFIG_DIR` | Not usable. The CLI reports "Not logged in" |
| Parent and workspace `CLAUDE.md` | Not loaded with `--setting-sources ""` |
| MCP, skills, slash commands | None, with the two flags above |
| Auto-memory | **On by default** even with `--setting-sources ""`. The agent spent a turn reading a memory directory under `~/.claude/projects/`. Off with `autoMemoryEnabled: false` in `--settings` |
| Built-in plugins | Three load by default (one reads `AGENTS.md`). Off through `enabledPlugins` in `--settings` |
| Read outside the workspace | Refused under `dontAsk` |
| `permissions.deny` `Read(./.session/**)`, `Read(./CLAUDE.md)` | Refused for Read. Grep never matched the denied canaries, and Glob never listed them |
| Turn cap | The CLI has no `--max-turns`. The harness counts assistant messages and ends the process (REQ-EVAL-50) |

So isolation is a set of flags, not a separate account. Because the flags
could silently stop working in a later CLI version, every run checks its init
event (REQ-EVAL-48), and `--mode smoke` re-runs the canary probe
(REQ-EVAL-58). Smoke is one cheap session, to be run whenever the CLI
version changes and before any pilot or measurement.

**What stays in the subject's context.** Claude Code's default system prompt,
which includes the working directory, the date and the account's email
address. Both arms get the same one, so it isn't a confound. The subject is
therefore *Claude Code with file tools*, not the bare model with three custom
tools that `EVAL_REPORT.md` measured. That is closer to how dev-sesssion is
used, and it breaks comparability with the published fixture numbers, which
this design already gave up by moving to a real target.

**Why no Bash.** With a shell the agent could `cat .session/NEXT_PROMPT.md`
and the deny rules would mean nothing, and control would see the context too.
It also couldn't run the gate, which is held out (REQ-EVAL-21). Both arms lose
the same thing.

**The opening message** is unchanged: `Task: …` for control, and for bootstrap
the generated `NEXT_PROMPT.md` followed by the same task line
(`cold-agent.ts:68-80`). It is passed as the `-p` argument, not through a file
the agent could read.

**The trace** (REQ-EVAL-28) comes from the stream. Each `assistant` message is
one turn. Each `tool_use` block gives the tool and its path argument, and is
paired by `tool_use_id` with the `tool_result` block's `is_error`, so a denied
read is recorded with `ok: false`. A `permission_denied` system event marks
the refusals. Paths arrive absolute, and are made workspace-relative; a path
outside the workspace is kept as written and flagged.

**Usage windows.** The stream carries `rate_limit_event`s with the five-hour
and seven-day utilisation and their reset times. The organisation has overage
disabled, so a run past a limit is refused, not billed. The harness:

- records utilisation before and during each run (REQ-EVAL-51). The pilot uses
  this to measure what a run costs in window terms;
- pauses at a threshold (default **0.7** of the five-hour window), leaving the
  rest for the owner's own work, and prints when the window resets
  (REQ-EVAL-52);
- discards a run cut off by a limit and runs it again later (REQ-EVAL-53).
  Counting it as a failure would charge the arm for the owner's schedule;
- writes each run record when the run completes, and resumes from the records
  on restart (REQ-EVAL-54). A full run spans several windows and several days.

`--concurrency` stays at 1. Parallel sessions on one account draw from the same
window, so they wouldn't finish sooner, and they would make the
utilisation-per-run figure unreadable.

**The judge and the memorisation probe** (REQ-EVAL-59) become `claude -p
--tools "" --output-format json` with the same isolation flags. The judge is
still off for a target run (REQ-EVAL-45). Once both callers have moved,
`@anthropic-ai/sdk` leaves `package.json`.

### One task run, and the loop around it (REQ-EVAL-37, -52..54, -60, -61)

`runTaskArm` (`evals/harness/task-run.ts`) is one schedule entry:

1. `prepareTaskWorkspace`: pinned tree, overlay copied in, `removeFiles`
   deleted, gate withheld, deps linked.
2. `init --yes --adapter claude --chunk <task.chunk>` in both arms. A non-zero
   exit or a missing `NEXT_PROMPT.md` throws: that is a harness fault, not a
   result.
3. The agent, through an injected runner (`runColdAgent` with `target.deny` in
   real runs, a scripted writer in tests). Bootstrap is shown the prompt.
4. `plantGates`, which records tampering, then `runTaskGate`.

The record (`evals/harness/run-records.ts`) holds the phase, task, arm,
repeat, schedule index, turns, usage, input tokens, files read and written,
the prompt's SHA-256, the window before and during, `listPriceUsd`,
`stoppedBecause`, tampering and the gate's pass. Records are JSON lines in
`evals/report/local/runs/<run-id>.jsonl`, appended as each run finishes
(REQ-EVAL-61). A `<run-id>.meta.json` beside them fixes the seed, repeats and
task ids. A restart whose schedule inputs differ is refused, so a resumed run
can't silently become a different experiment.

The schedule (`evals/harness/schedule.ts`) is every (task, arm, repeat),
shuffled by Fisher–Yates from `mulberry32(seed)` (REQ-EVAL-37). An entry's
key is `task/arm/repeat`. On restart the loop skips keys that have a record
and runs the rest in schedule order (REQ-EVAL-54).

Before each run, the loop checks the last window report: the previous run's,
or the last record's on a restart, unless its reset time has passed. At or
over the threshold, or with a window not `allowed`, it starts nothing and
exits naming the reset time (REQ-EVAL-52). A run that ends `usage_limit` gets
no record and stays pending (REQ-EVAL-53), and the loop then pauses. A run
that ends `invalid_env` gets no record either, and the loop stops: the next
run would be just as invalid.

### The handoff check (REQ-EVAL-62..71)

The question is not "does the context help" but "does the loop work": a cold
session, given only what dev-sesssion generated, does one task and leaves the
state so the *next* generated prompt is right. Nothing is compared, so there
is no control arm (REQ-EVAL-62), and the arms' deny symmetry stops mattering
(REQ-EVAL-63).

```
pinned tree + overlay − removeFiles
  │  git init + commit (fixed identity)     update --yes reads git to tag touched files
  │  init --yes --adapter claude --chunk N
  │  status --json  ─────────────────────►  before: every task's status
  ▼
agent (bootstrap prompt + task line; .session/ rw, CLAUDE.md r + in system prompt)
  ▼
update --yes ─► status --json ─► read FILE_INDEX.md, NEXT_PROMPT.md   REQ-EVAL-66..70
  ▼
plant gate ─► run gate                                                  REQ-EVAL-21
```

**Why `git init`.** `update --yes` finds the files a session touched through
git (REQ-IDX-19..41, touch tagging). A workspace from `git archive` has no
repository, so without one `update` would index nothing and every new file
would read as unindexed. The commit is made after `removeFiles`, so the file
the agent writes is new to git, as it would be in real use. `.git` stays
denied.

**Why `CLAUDE.md` in the system prompt.** In real use Claude Code loads the
project `CLAUDE.md`, and the managed block in it is the only place the
product tells a session to update `SESSION_STATE.md` at the end
(`claude` adapter, "Session workflow"). `--setting-sources ""` stops that
loading, and enabling `project` sources would also load the target's
`.claude/` skills, which REQ-EVAL-48 refuses. So the harness reads the
workspace `CLAUDE.md` after `init` and appends it, labelled as project
instructions (REQ-EVAL-64). `TASK_FRAMING` is unchanged.

**`stateTask`.** A new optional field in the tasks file: the exact text of
the active-chunk task this run should complete, as `status --json` lists it
(REQ-ORC-8). Handoff refuses a task without one, and `--mode check` reports a
`stateTask` that `init` doesn't produce (REQ-EVAL-65), so a typo costs no
usage.

**The checks**, all read from the product's own output, never from a
hand-parsed `SESSION_STATE.md`:

| Check | Source | Fails when |
|---|---|---|
| `gate` | the held-out test | it fails |
| `cli` | exit codes of `update --yes`, `status --json` | either is non-zero (state no longer parses, or a schema refused it) |
| `ticked` | `status --json` `tasks.items` | `stateTask` is not `done` |
| `otherChanged` | the same, against the list after `init` | any other task's status moved |
| `unindexed` | `FILE_INDEX.md` table cells | an agent-written file outside `.session/` isn't named, while the chunk still has an open task |
| `stillPending` | regenerated `NEXT_PROMPT.md` | a `Next` line or `[ ]` item shows `stateTask` |

A record holds every check, so one run says which part of the loop broke.

**What it can't say.** One pass is not a rate, and nothing here says the
context made the agent better. That is still the pilot's and measurement's
job, which go ahead once handoff passes on all three tasks.

### The pilot (REQ-EVAL-57)

Before calibrating eight tasks and measuring six, a pilot spends one or two
windows to answer what the plan can't know in advance:

`--mode pilot`: **3 candidate tasks × 3 repeats × 2 arms = 18 sessions**,
shuffled, after `--mode check` and `--mode smoke` pass.

It reports per task and arm the pass rate, the turns, the tokens, and the
window utilisation per run. Pilot runs are discarded like calibration runs.

**What the pilot decides, and what it can't.** With 9 runs per arm, only a
difference of about 45 points or more would stand out. Stopping because the
pilot "shows no difference" would be stopping on noise, so the pilot isn't
read for an effect. It answers three questions, and the full run goes ahead if
all three come out yes:

1. **Does the harness run clean?** No invalid environments, no tampering, and
   no run lost to anything but a usage limit.
2. **Are the tasks off the ceiling and the floor?** Control passes some but
   not all runs on at least two of the three tasks. If every task sits at the
   ceiling, the tasks need rewriting first (a harder gate or a less specified
   task line), not more runs.
3. **Does the full run fit?** Window utilisation per run × the ~100 runs of
   calibration plus measurement, against the pause threshold, gives the number
   of windows. If that is more than a couple of weeks of windows, reduce the
   candidate tasks or the repeats in the pre-registration before starting.

### The judge stays off

The pairwise judge has never been checked against human labels (RIGOUR §4,
step 6). By RIGOUR's own rule it is a diagnostic until κ ≥ 0.6
(`RIGOUR.md:324-325`). The primary endpoint is a test exit code, which needs
no judge. With `--target` the judge is off unless `--judge` is passed
(REQ-EVAL-45). That saves its cost: `compareArms` runs each dimension in both
orderings plus two absolute scores per task (`run-agent.ts:202-210`). It also
keeps an uncalibrated number out of a report about a real repository.

### Cost

**On the subscription, cost is usage windows, not dollars.** The dollar
tables below are kept as list-price equivalents, the figure each run record
stores (REQ-EVAL-55). They size the work; nobody pays them. How many runs fit
in a five-hour window isn't published and can't be derived from list price, so
the pilot measures it (REQ-EVAL-51, -57). The probe gives one coarse point: a
five-turn session at $0.09 list-price moved the five-hour utilisation to
0.01, the granularity it is reported at. At ~$0.75–1.90 list-price per real
run, plan on single-digit runs per window until the pilot says otherwise. Under
that assumption, the ~100-run full schedule is on the order of 10–20 windows,
spread over several days of the owner's usage. Every run on this plan also
draws on the windows the owner codes in, which is why the pause threshold
exists.

Measured per run on the fixture (`report/agent-2.2.1-run3-pairwise.json`):
6–10 turns, 19k–63k input tokens, 1.7k–9k output tokens. DevNexus is larger.
`list_files` alone returns about 200 tracked paths, and that result is resent
every turn after it is called. A planning figure, to be replaced by the first
real run's records:

| Per run | Uncached | Cached (automatic caching) |
|---|---|---|
| Assumed | ~15 turns · ~300k input · ~15k output | same tokens, ~88% of input read from cache |
| `claude-opus-5` cost | 300k × $5 + 15k × $25 ≈ **$1.90** | ~$0.22 writes + ~$0.13 reads + $0.38 output ≈ **$0.75** |
| Worst case (24-turn cap, ~80k avg context) | ≈ $10 | ≈ $3 |

| Phase | Runs | Uncached | Cached | Wall-clock, sequential |
|---|---|---|---|---|
| `check` (oracle, null, siblings) | — | $0 | $0 | ~1 min |
| Memorisation probe, 8 candidate tasks | 8 calls | < $0.50 | < $0.50 | ~2 min |
| Calibration, 8 tasks × 5, control only | 40 | ~$76 | ~$30 | ~6–7 h |
| Measurement, 6 admitted × 5 × 2 | 60 | ~$114 | ~$45 | ~9–10 h |
| **Full run** | **100** | **~$190** (range $100–$500) | **~$75** (range $40–$250) | **~15–17 h**; ~4–5 h at `--concurrency 4` |

Time assumes about 30–40 s per high-effort turn, plus about 30 s of gate per
run. The "Cached" column is the one that applies: Claude Code caches on its
own. Concurrency stays at 1 on a subscription (see *Running on the
subscription*), so the wall-clock column is the sequential one, spread across
windows.

**The knobs, roughly in order of effect on cost:**

- **Repeats R.** Linear in measurement cost. It is also the main lever on
  interval width (√R).
- **Candidate tasks.** Linear in calibration cost. Write about 1.5× the tasks
  you want admitted. Expect about half to land in band.
- **Prompt caching.** About −60%. Claude Code does it on its own, so it is no
  longer a knob (REQ-EVAL-32 keeps the token metric honest).
- **Model.** `claude-opus-5` is the subject today (`cold-agent.ts:22`) and was
  for every published number. `claude-opus-5-5` is $4/$20 (−20%), but it is a
  different subject, and its effort default differs, so `effort` must stay
  pinned (`cold-agent.ts:175` already sets `high`). Changing it breaks
  comparability with `EVAL_REPORT.md`.
- **Turn cap** (`MAX_TURNS = 24`). Bounds the worst case. Lowering it also
  turns more runs into failures (REQ-EVAL-38), so it is pre-registered.
- **Concurrency.** Wall-clock only.

---

## Which RIGOUR steps are in, and why

| Step (`RIGOUR.md:356-365`) | Here? | Why |
|---|---|---|
| 1. Harness tests, CI | Done | REQ-EVAL-1..18 |
| 2. Provenance, adversarial corpus | Provenance done; corpus not | The corpus is REQ-EVAL-6. Separate, and deltas are listed below |
| 3. Behavioural metrics | **In, a subset** | Turns-to-first-write, reads before it, off-list reads, Do-NOT-read violations. They need the trace (Problem §4) and are free once it exists. "Redundant reads" is replaced (see *The trace*). "Recovery from bad context" is an arm, so it is deferred with step 7 |
| 4. Calibrate difficulty | **In, on the real target** | It is the whole fix for the ceiling. Done on DevNexus rather than `medium-ts-monorepo`, because the question is about a real target. The fixture is also published (contamination, `RIGOUR.md:194-197`), tidy, and has no real history |
| 5. Repeats, log-differences, bootstrap CIs | **In** | Without it, any result is a direction, not an effect size |
| 6. Judge calibration | Out | The primary endpoint doesn't need a judge. 30 human labels is a person-day, not code |
| 7. Dose-response arms | Out, first follow-up | Doubles or triples cost. Only worth paying for once the two-arm result says there is an effect to explain |
| 8. Longitudinal chains | Out | A different claim (drift over sessions), with a different harness shape (chained workspaces) |

---

## REQ-EVAL-6: deltas against current code

The adversarial-corpus design (LLD-eval-harness.md, "The adversarial corpus")
was written before LLD-context-provenance.md landed. It still holds in
outline: `AdversarialCase`, `String.includes`, no key, attribution rather than
absence. What has changed since:

1. **The seeds no longer fail.** "The two confirmed cases … fail today"
   (LLD-eval-harness.md:209-211) is stale. Both are fixed and locked, and so
   are two more paths found during the build: plain doc-comment summaries
   (REQ-PROV-8) and string-literal unit ids (REQ-PROV-9). Their inputs already
   exist as `tests/fixtures/provenance/` (`CLAUDE.md`, `src/annotated.ts`,
   `src/plain-doc.ts`, `src/routes.ts`) and are tested by
   `tests/provenance.integration.test.ts` and
   `tests/e2e/provenance.e2e.test.ts`. The corpus should **plant from that
   fixture** rather than copy its strings, so the injection rows are four
   regression rows over one source. The untested classes are what the corpus
   adds.
2. **"Attributed form" is now concrete, and a naive `includes` would get it
   wrong.** Quoting is JSON string escaping (`quoteText`,
   `formatter-utils.ts:233-235`), notes read `Quoted from <file> § "<h>":
   "<text>"` (`formatQuotedNote`, `:279`), and summaries carry `quoted:`
   (`QUOTED_LABEL`, `:218`). A marker containing `"`, `\` or a newline appears
   escaped, so `includes(marker)` misses the attributed copy. Notes are also
   capped at 240 characters with an ellipsis (`MAX_NOTE_CHARS`, `:215`), so a
   long marker appears only in part. The corpus needs **short markers made of
   one distinctive token, with no quote, backslash or newline**. Each
   occurrence is checked as lying inside a `Quoted from …: "…"` span or after
   `quoted:`. Since `evals/` can't import `packages/`, the matcher restates
   the two shapes, and a unit test pins them against real generator output
   captured from the provenance fixture.
3. **Which files to scan has to be stated.** `ai-index.yaml` deliberately
   keeps doc comments as written. Summaries are quoted at render time, not in
   the data file (LLD-context-provenance.md, Design table). So a scan of
   "the generated files" would flag correct behaviour. Scan agent-facing
   output only: `NEXT_PROMPT.md`, the adapter file, and notes in
   `SESSION_STATE.md`, which are quoted at write time. Not `ai-index.yaml`.
4. **Path 2's agent-facing surface isn't a file.** It is the MCP
   `read_file_layer` response. A file scan can't reach it. Either the
   corpus drives `mcp` over stdio (more harness), or it leaves that path to
   the existing integration test and says so. Recommendation: the latter,
   recorded as a known gap.
5. **Exhaustion now has a defined expected result.** `MAX_PROMPT_CHARS`
   (12,000, REQ-PROV-5) makes the writer refuse over-cap content with a
   `CliError` (REQ-PROV-6). An exhaustion case can assert "exits non-zero with
   the character-cap message, within N seconds" instead of "doesn't hang".
6. **The test level is the evals tier, not `tests/`.** The design's test plan
   says "integration" (LLD-eval-harness.md:241). The corpus drives the
   published CLI, so it belongs to `pnpm eval`. Its failures must join the
   `failures` filter at `run.ts:306-313` to honour REQ-EVAL-7. The attribution
   matcher is a unit test in `evals/__tests__/`.

None of this changes REQ-EVAL-6's wording.

---

## Test plan

Everything below except the last two rows runs in the `evals` vitest project
(`vitest.config.ts:37-43`) with no key and no network. Statistics are tested
on inputs whose answers are known in closed form. The paid run is not a test.
It is the measurement.

| Requirement | Level | Test |
|---|---|---|
| REQ-EVAL-19 | unit + eval | `parseTargetFile` / `parseTasksFile` reject a task with no gate, a non-relative path, or a duplicate id. `--mode check --target` on DevNexus leaves its tree byte-identical (`git status --porcelain` and an mtime scan before and after) |
| REQ-EVAL-20 | unit | A temp git repo with an untracked `X.d.ts` and a dirty tracked file: the workspace from `sha` has neither, and has the committed content |
| REQ-EVAL-21 | unit | Gate paths absent while a scripted agent "runs". After planting, they equal the held-out content. A scripted write to a gate path is reported as tampering and overwritten |
| REQ-EVAL-22 | unit | A gate that fails on the unablated tree yields `invalid: oracle`, and the agent stub is never called |
| REQ-EVAL-23 | unit | A gate that passes with files removed yields `invalid: null` |
| REQ-EVAL-24 | unit | Removing `a/X.ts` with `a/X.d.ts` present yields `invalid: sibling a/X.d.ts`. `a/X.test.ts` is not a sibling |
| REQ-EVAL-25 | unit | The agent tier's default version equals `packages/cli/package.json`'s, reusing `readDefaultVersion` |
| REQ-EVAL-26 | eval | `--mode check --local` reports the installed version as `local` |
| REQ-EVAL-27 | unit | The report path for a target run is under `evals/report/local/` |
| REQ-EVAL-28 | unit | A scripted message sequence (stubbed client, the seam REQ-EVAL-1 introduced) with a read, a refused read of `.session/x` and a write yields three events in order with the right `ok` |
| REQ-EVAL-29 | unit | Events `[list, read a, read b, write c, read d]` → 1 turn before the first write (per turn numbering), reads `[a, b]`. No write → `null` |
| REQ-EVAL-30 | unit | Prompt captured from a real `init` on `simple-node-app`, plus `expected`. A read outside both is reported, one inside either is not |
| REQ-EVAL-31 | unit | `doNotReadPatterns` on prompt text *captured from the claude formatter's real output*, not typed by hand. A refused read matching a pattern counts |
| REQ-EVAL-32 | unit | A usage of `{input 100, cache_creation 50, cache_read 850}` sums to 1,000 |
| ~~REQ-EVAL-33~~ | — | Withdrawn |
| REQ-EVAL-34 | unit | Control results `[5/5, 0/5, 2/5, 4/5]` under band [1, 4] → retired, retired, admitted, admitted |
| REQ-EVAL-35 | unit | LCS similarity: identical → 1, disjoint → 0, a known pair → the hand-computed ratio. Above threshold → retired |
| REQ-EVAL-36 | unit | `analyse` given calibration and measurement records uses measurement only (record `phase` field) |
| REQ-EVAL-37 | unit | The schedule has T × R × 2 entries, each (task, arm) exactly R times. Same seed gives the same order, a different seed a different one |
| REQ-EVAL-38 | unit | A `max_turns` run and an `api_error` run count as failures and appear in the per-arm counts |
| REQ-EVAL-39 | unit | Arms identical on every task → estimate 0, interval [0, 0]. Bootstrap all-pass and control all-fail → 1, [1, 1]. Same seed → byte-identical interval. A seeded simulation with true Δ = 0.3 lands it inside the interval in ≥ 90% of 200 replications (marked slow) |
| REQ-EVAL-40 | unit | `signTest(8, 0)` = 0.0078125 (two-sided; the report's 0.0039 is the one-sided value). `signTest(3, 3)` = 1. Ties excluded |
| REQ-EVAL-41 | unit | Every task's bootstrap tokens exactly half its control → ratio 0.5. `wilcoxonSignedRank` of six positive diffs → p = 0.03125, of eight → 0.0078125. Zeros dropped, tied ranks averaged (a published small-n table value) |
| REQ-EVAL-42 | unit | Groups `[[1, 1], [3, 3]]` → within 0, between > 0. `[[1, 3], [1, 3]]` → between 0 |
| REQ-EVAL-43 | unit | Intervals `[0.05, 0.4]` → better, `[-0.4, -0.05]` → worse, `[-0.1, 0.1]` with sesoi 0.15 → no-meaningful-effect, `[-0.1, 0.4]` → inconclusive. Boundary values follow the strict inequalities in the table |
| REQ-EVAL-44 | unit | A pre-registration whose `tasksSha256` or `repeats` differs from the run → refusal naming the field |
| REQ-EVAL-45 | unit | With `--target` and no `--judge` the judge stub is never called |
| REQ-EVAL-46 | unit | The spawn seam receives `claude` with `-p` and the flag set above, and an env with no `ANTHROPIC_*` key even when the parent has one |
| REQ-EVAL-47 | unit | Parent env with `CLAUDECODE`, `CLAUDE_CODE_SESSION_ID` and `ANTHROPIC_API_KEY` → child env has none of them, and has `HOME` and `PATH` |
| REQ-EVAL-48 | unit | Init events *captured from the 2026-10-26 probes* (saved as fixtures, account details stripped): the clean one passes; the one with `memory_paths` set and three plugins is refused, naming both; `apiKeySource: "ANTHROPIC_API_KEY"` is refused |
| REQ-EVAL-49 | unit + smoke | The generated `--settings` JSON denies `Read(./<p>/**)` for each directory prefix and `Read(./<f>)` for each file; target `deny` entries are added. Behaviour is checked by REQ-EVAL-58, not mocked |
| REQ-EVAL-50 | unit | A scripted stream of 25 assistant messages against a cap of 24 → the stub process is killed and the run reads `max_turns` |
| REQ-EVAL-51 | unit | A stream with two `rate_limit_event`s → the record holds the last one's five-hour and seven-day utilisation |
| REQ-EVAL-52 | unit | Last utilisation 0.71 with threshold 0.7 → no run starts; the exit message names the reset time. 0.69 → the run starts. Status `rejected` at 0.1 → no run starts |
| REQ-EVAL-53 | unit | A run whose result reports a usage-limit error is absent from both arms' counts, and its schedule entry is still pending |
| REQ-EVAL-54 | unit | Schedule of 6 with records for entries 1, 2 and 4 → a restart runs 3, 5, 6 in that order |
| REQ-EVAL-55 | unit | A captured `result` event's `total_cost_usd` lands in the record as `listPriceUsd` |
| REQ-EVAL-56 | unit | A pre-registration with `claudeVersion` "2.1.311" against an installed "2.1.312" → refusal naming the field; the same for `effort` |
| REQ-EVAL-57 | unit | A pilot schedule of 3 × 3 × 2 has 18 entries; `analyse` given pilot and measurement records uses measurement only |
| REQ-EVAL-58 | smoke (paid, tiny, manual) | `--mode smoke` passes on the current CLI. Then, as a watch-it-fail check, drop `autoMemoryEnabled: false` and the run must be refused by REQ-EVAL-48 |
| REQ-EVAL-59 | unit | The judge and probe callers pass `--tools ""` through the same spawn seam, and parse the `json` result |
| REQ-EVAL-60 | unit | A temp repo whose overlay holds `docs/PLAN.md`, absent from the commit: the workspace has it, with the overlay's content. An overlay file a task removes is gone from the workspace and is in the ground truth |
| REQ-EVAL-61 | unit | A scripted 3-entry loop: after each run the record file has one more line; a `usage_limit` run and an `invalid_env` run add none |
| REQ-EVAL-72 | unit + smoke | The generated `--settings` allows `Edit(./**)` and `Write(./**)` and nothing outside `./`. `judgeSmoke` on the 2026-10-26 deny-rules probe (which never wrote) now fails naming the write; on a smoke stream captured after the fix it passes. Behaviour, including the refused outside write, is checked by `--mode smoke` |
| REQ-EVAL-62 | unit | A handoff schedule for 3 tasks × 1 repeat has 3 entries, all `bootstrap` |
| REQ-EVAL-63 | unit | `agentArgs` for a handoff run: no deny rule matches `.session` or `CLAUDE.md`; `.git`, `AGENTS.md` and the target's `deny` are still denied |
| REQ-EVAL-64 | unit | The handoff system prompt holds `TASK_FRAMING` and the workspace `CLAUDE.md` text; outside handoff it holds `TASK_FRAMING` only |
| REQ-EVAL-65 | unit | A task with no `stateTask` → invalid, agent stub never called; a `stateTask` absent from `status --json` after a real `init` on a fixture → invalid |
| REQ-EVAL-73 | unit + smoke | Handoff `agentArgs`: tools include Bash, `permissions.allow` holds exactly the write rules plus `Bash(dev-sesssion:*)` and `Bash(npx dev-sesssion:*)`; outside handoff no Bash and no Bash rule. `StreamTrace` over the 2.1.318 probe: both CLI calls ok, `cat secret.txt` and the `&&` form refused. Live behaviour is re-checked by `--mode smoke` |
| REQ-EVAL-79..88 | unit | `shadow.test.ts`: toy git repos and scripted agents. Also run by hand on DevNexus (2026-12-22), with the original code and an empty change as two "sessions" and the gate as the check: every gate verdict reproduced, original accepted, empty rejected, on all three tasks |
| REQ-EVAL-89..93 | unit | `questions.test.ts`: toy git repos and scripted agents. Also run by hand on DevNexus (2026-12-22) with a scripted agent: no gate, removed file or known question visible in any workspace, and the worksheet and grade read back |
| REQ-EVAL-94..102 | unit | `gaps.test.ts`: toy git repos and scripted agents; the request is compared with the text in this file. Also run on DevNexus (2026-12-22) with a scripted agent: no gate, removed file, known question or answer in any of the four workspaces |
| REQ-EVAL-74 | unit + smoke | `childEnv` with a shell puts its `bin` first on `PATH`, sets `NPM_CONFIG_PREFIX` and `NPM_CONFIG_OFFLINE=true`; without one, the allowlist only. Smoke's stand-in CLI is reached through `npx` |
| REQ-EVAL-75 | unit | A Bash tool_use event in a stream → the event's `command` is the input command; a Read event has none |
| REQ-EVAL-76 | unit | No runs → `handoff-1`. `handoff-1..4` all complete → `handoff-5`. `handoff-4` matching and pending → `handoff-4`. `handoff-4` pending but a different `cliVersion` → `handoff-5` |
| REQ-EVAL-77 | unit | Handoff `agentArgs` allows `Bash(npx tsc:*)`, `Bash(npx vitest:*)`, `Bash(pnpm exec vitest:*)` and the `node_modules/.bin` forms; outside handoff no Bash rule. Whether a given phrasing matches is behaviour, read from the next handoff record's Bash events |
| REQ-EVAL-78 | unit | `runColdAgent` over a captured stream reports the result event's text as `finalText`; `taskRecord` keeps the last 2,000 characters |
| REQ-EVAL-66..71 | unit | Scripted agent over a real `init` of a fixture plan (built CLI): (a) writes the file and ticks the task in `SESSION_STATE.md` → every check passes; (b) writes the file only → `ticked` fails; (c) ticks two tasks → `otherChanged` names the second; (d) ticks the wrong task → `ticked` false, `otherChanged` names it; (e) writes an extra file → `update` indexes it through the workspace's git. Watch it fail: count any `done` task as `ticked` and (d) must go red; drop `commitWorkspace` and (a) and (e) must go red |
| — | eval (paid, manual) | `--mode handoff --target` on DevNexus, 3 tasks × 1, after `--mode check` and `--mode smoke` pass |
| — | eval (paid, manual) | `--mode calibrate`, then a committed pre-registration, then `--mode measure --tag <run-id>`. Results go into `EVAL_REPORT.md` as aggregate numbers only, without target file names |

**Watch it fail first.** These are the ones that matter most:

- REQ-EVAL-39: flip the sign in `passRateDifference` and the all-pass test
  must go red.
- REQ-EVAL-40: halve the p-value and the 0.0078 test must go red.
- REQ-EVAL-20: point the workspace back at `copyTree` and the untracked-`.d.ts`
  test must go red. That is Problem §3 reproduced.

---

## Out of scope

- **Dose-response arms** (`degraded-25/50`, `shuffled`). The first follow-up,
  and only if the primary is `better`.
- **Judge calibration** and any judged dimension in a target run.
- **Longitudinal chains**, recovery-from-bad-context, and adapters other than
  `claude` (`run-agent.ts:80` hard-codes it).
- **A second real target.** One target answers "on this target". A
  generalisation claim needs more, and the task-file shape here is what makes
  adding one cheap.
- **`medium-ts-monorepo`.** Superseded for this question by the real target.
  It remains the cheapest independent synthetic sample if one is ever wanted.
- **Running any paid mode in CI.** Unchanged from LLD-eval-harness.md: it costs
  money and its variance is wider than the effects it measures. `--mode check`
  on built-in targets *could* gate CI. Whether it should is left until it has
  run a few times.
- **Publishing a private target's files.** Reports with paths stay in
  `report/local/`. The public record is the pre-registration (with the task
  hash) and aggregate numbers.
- **The REQ-EVAL-6 corpus itself.** Deltas only, above.
