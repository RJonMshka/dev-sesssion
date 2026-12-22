Real `claude -p --output-format stream-json --verbose` streams from the
2026-10-26 isolation probes (CLI 2.1.311, claude-opus-5), recorded for
LLD-agent-tier.md REQ-EVAL-48/51/55. Paths are rewritten (`/ws`, `/home/owner`)
and thinking blocks dropped; nothing else is edited. Do not hand-edit — tests
assert against these as captured output.

- `probe-memory-on-plugins-on.jsonl` — before `--settings`: init has an
  auto-memory path and three built-in plugins (must be refused).
- `probe-2.1.317-plugins-on.jsonl` — init event only, CLI 2.1.317 on
  2026-11-03 with no `--settings`: four built-in plugins, `cc-plugin-privacy`
  new since 2.1.311. Session ids zeroed.
- `probe-2.1.356-plugins-on.jsonl` — init event only, CLI 2.1.356 on
  2026-12-22 with the four plugins above switched off: `cc-plugin-flag-gate`,
  `cc-plugin-flag` and `cc-plugin-verbs` still load. Ids zeroed.
- `probe-isolated.jsonl` — the final flag set (must pass).
- `probe-deny-rules.jsonl` — final flags plus deny rules: denied Reads,
  Grep and Glob that never surface the denied canaries.
- `smoke-write.jsonl` — `--mode smoke` on 2026-10-27 (CLI 2.1.312) after
  REQ-EVAL-72: the denied canaries never surface, the Write of
  `/ws/written.txt` succeeds and the Write of `/outside.txt` (the workspace's
  parent) is refused. Thinking blocks dropped, temp paths rewritten.
- `structured-output.jsonl` — a tool-less call with `--json-schema`: init
  lists only `StructuredOutput`, and the answer is the result event's
  `structured_output`.

Stream shape worth knowing: each content block arrives as its own `assistant`
event, so one turn is one distinct `message.id`, not one event.
