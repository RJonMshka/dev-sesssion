# Idea: a plan runner built on dev-sesssion

**Status: parked.** A separate project, kept here because it is related. Researched
2026-12-31. No code is planned in this repo.

## Recommendation

- **Build a thin runner, not a new coding agent.** It reads your plan, starts the coding agent you already have (`claude -p` first) once per chunk, runs your checks, and advances.
- **Do a small trial first.** The space is crowded, and GSD Pi already does most of this. Build only if the trial passes the bar below.
- **Keep it in its own repo**, using only dev-sesssion's published CLI. dev-sesssion keeps its rule: no network, no API key, no model calls.

## What the evidence says

- **The harness mostly changes cost, not success.** Across seven models and three harnesses, swapping the harness changed about as many results as rerunning the same one. Cost differed by under 10% up to 4x, depending on the model. [1]
- A smaller study disagrees: 8.5 to 13 points gained from better context handling plus checks and rollback. It changed several things at once, so it can't say which one helped. [2]
- **Fresh sessions matter less than they did.** Anthropic needed context resets for Sonnet 4.5 and dropped them with Opus 4.5. It later dropped sprint-by-sprint work too, but kept the planner and a separate evaluator. [3]
- **Agents overrate their own work**, and a separate evaluator is easier to make strict. It is expensive: one full run cost $200 against $9 for a single agent. [3]
- **More context is not automatically better.** Repo context files gave no general gain in success and raised cost by over 20% on average. [4]
- **Our own results agree.** dev-sesssion cut turns and tokens in 8 of 8 pairs, with no gain in correctness. In the handoff runs, 3 of 9 tasks marked done failed a hidden test.

So the pitch can't be "better code". It can be: less supervision, lower cost, and no false "done".

## Today's tools

**Coding agents (they own the model loop)**
- **Claude Code:** the most extension points (hooks, skills, SDK, JSON output). Claude-focused, closed source, and a 16.6k-token preamble. [1][5]
- **Codex CLI:** open source, real OS sandbox, good unattended mode. Built around OpenAI models. [5][6]
- **OpenCode:** MIT, 75+ providers, has a server mode. No OS sandbox. [5][6]
- **Pi:** MIT, tiny prompt, easy to embed. No approval prompts or sandbox by default. [5]
- **Cursor:** strong visual editing and cloud agents. Closed, with limits on using your own keys. [7]
- **Factory Droid:** has planner, worker and validator roles built in ("Missions"). Single vendor, and Missions need paid extra usage (third-party reviews only).
- **Amp:** I found too little reliable material to judge it.

**Long-run features already built in**
- **Claude Code `/goal`:** keeps going until a condition is met. Its judge reads only the conversation; it can't run commands or open files. [8]
- **Claude Code workflows:** scripted groups of subagents. A run doesn't continue after you exit, and has no hard budget cap. [9]
- **Codex `/goal`:** saved goals with pause, resume and token budgets (details from third-party guides).

**Plan-driven tools (the real competition)**
- **GSD Pi** (MIT, 1.5k stars, active): fresh session per task, context loaded up front, shell checks, cost ceiling, crash recovery, and it can use your Claude Code login. Its own database is the source of truth and its workflow is heavy. [10]
- **GSD Core** (MIT, 12.8k stars, active): the same idea inside your agent. Its docs admit "real friction" and too much ceremony for simple tasks. [11]
- **Ralph** (MIT, 22.5k stars, last push February): a simple fresh-session loop. Its only limit is an iteration count, and the agent marks its own work as passed. [12]
- **Spec Kit** (MIT, 158k stars): good specs for many agents, but a person runs each step. [13]
- **Kiro, Task Master:** Kiro builds specs into its own product. Task Master manages tasks, and its licence bars competing products.
- **Small runners** such as `claude-phase-runner` and `phases` have 0 to 2 stars. Another, `phasewise`, sounded closest of all, but its repo now returns 404.

**Tools for many agents at once**
- **Symphony** (OpenAI): turns tracker issues into Codex runs. Calls itself a preview for trusted environments. [14]
- **Gas Town:** many agents, a merge queue, and work that survives crashes. A lot of machinery for one developer. [15]
- **Conductor** is winding down and **Vibe Kanban** lost its company. Review, not running agents, is still the bottleneck. **Avoid this category.** [16]

## Where this would land

One developer with an existing markdown plan who wants it worked through unattended, and stopped honestly when something is wrong.

- **Your plan stays the plan.** dev-sesssion already reads plans as people write them. I found no clear support for that in GSD's docs.
- **Plain files, no lock-in.** Stop the runner at any point and carry on by hand from the same `.session/`.
- **Small, visible context.** Every chunk has a budget and a record of what was loaded and why.
- **"Done" means your check passed**, never the agent's word.

These are modest advantages that GSD could copy. That is the main reason to run the trial first.

## How one run works

1. Before starting: `plan check --json`, a clean git tree, and a new branch or worktree.
2. Get the prompt from `dev-sesssion prompt` and start a fresh agent with limited tools and a spending cap.
3. The agent works and marks tasks with `task done`.
4. The runner itself runs the checks you wrote. On failure, it retries once with the output, then stops for you.
5. Optional: a read-only reviewer compares the diff with the plan. It can block, never approve.
6. Commit, `update --yes`, then `advance --json`. Never pass `--yes` to `advance`, which would skip unfinished work.
7. Stop on: all chunks done, budget or usage limit, the same failure twice, or no changes made.

A chunk without a check pauses for your review. Agent-written checks stay out, because our trials of them missed their pass marks.

## Steps

1. **Trial script.** A throwaway loop outside this repo, on one real plan of 4 to 6 chunks.
   - Compare three ways: this loop, one Claude Code session with `/goal`, and GSD Pi. Run each twice.
   - Count tokens, times you had to step in, and chunks called done that fail your checks.
   - **Build only if** it has no false "done", and beats `/goal` on tokens or on times you stepped in, in both runs. This is too small to prove better code.
2. **First version.** One plan, one agent at a time, Claude Code only, with resume and a run log. Port the process, usage-limit and run-record code from `evals/harness/`.
3. **Second agent:** Codex through `codex exec --json`, to prove it isn't tied to one vendor.
4. **Later, only if needed:** the reviewer, then parallel chunks. No dashboard, cloud or team features.

## Risks

- **Login rules.** Starting the user's own unmodified `claude` looks allowed, though no page says so for a tool like this. Offering Claude login or handling tokens is not allowed. [17]
- **`claude -p` may change.** Its docs say `--bare` will become the default, and that mode needs an API key. [18]
- **Safety.** `claude -p` runs a project's hooks and MCP servers even in an untrusted folder. Start with your own repos only. [18]
- **Built-ins catch up.** If `/goal` learns to run checks, much of the value goes.
- **Focus.** dev-sesssion still has open work: 32 blank marks and the unmerged proof-of-done branch.

## Decisions

- **Subscription first.** The runner starts the agent the user already has. Calling model APIs directly would mean building a full agent and competing with everything above.
- **The trial is parked** until the open dev-sesssion work is settled. Step 1 is where to pick this up. Check the tools list again first, since it dates quickly.

## Sources

Comparison pages 6, 7 and 16 come from companies selling competing tools. Star counts are from 2026-12-31.

1. [What Does a Harness Buy? Tokens, Mostly](https://arxiv.org/abs/2610.04433)
2. [Stop Comparing LLM Agents Without Disclosing the Harness](https://arxiv.org/html/2605.23950)
3. [Anthropic: harness design for long-running apps](https://www.anthropic.com/engineering/harness-design-long-running-apps)
4. [Evaluating AGENTS.md](https://arxiv.org/abs/2602.11988)
5. [Ten coding agents compared](https://rohitghumare.com/blog/coding-agent-harnesses/)
6. [Warp: choosing a harness](https://www.warp.dev/articles/choosing-coding-agent-harness-claude-code-codex)
7. [Vercel: best agent harnesses](https://vercel.com/i/best-agent-harness)
8. [Claude Code: goal](https://code.claude.com/docs/en/goal)
9. [Claude Code: workflows](https://code.claude.com/docs/en/workflows)
10. [GSD Pi: auto mode](https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/auto-mode.md), [costs](https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/cost-management.md), [providers](https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/providers.md)
11. [GSD Core](https://github.com/open-gsd/gsd-core)
12. [Ralph](https://github.com/snarktank/ralph)
13. [Spec Kit](https://github.com/github/spec-kit)
14. [Symphony](https://github.com/openai/symphony)
15. [Gas Town](https://github.com/gastownhall/gastown)
16. [Plyloft: orchestrators compared](https://www.plyloft.com/blog/ai-coding-agent-orchestrators), [Zuse: open-source orchestrators](https://www.zuse.sh/blog/open-source-coding-agent-orchestrators)
17. [Claude Code: legal and compliance](https://code.claude.com/docs/en/legal-and-compliance)
18. [Claude Code: headless](https://code.claude.com/docs/en/headless)
