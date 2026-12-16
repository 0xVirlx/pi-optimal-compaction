# pi-optimal-compaction

A [Pi](https://pi.dev) extension that compacts the context window at a threshold
chosen for the model's window size, instead of Pi's fixed 16384-token reserve.

Pi compacts late. On a 1M-token window the built-in policy waits until 98.4% of
the window is full before summarising. That leaves no room for the next turn,
and it means most of the conversation is spent in the range where long-context
quality has already degraded.

This extension watches `agent_settled` — after a run has fully finished, never
mid-turn — and requests compaction once the context crosses a window-aware
threshold.

## The problem

### A fixed reserve does not fit a 1M-token window

Pi triggers auto-compaction when:

```text
contextTokens > contextWindow - reserveTokens     # reserveTokens defaults to 16384
```

A constant reserve is the right shape for a constant window. For windows that
differ by more than 30x, it produces wildly different behaviour:

| Window | Pi's threshold | Fires at |
|---|---|---|
| 32,768 | 16,384 | 50.0% |
| 131,072 | 114,688 | 87.5% |
| 1,000,000 | 983,616 | 98.4% |
| 2,000,000 | 1,983,616 | 99.2% |

At 98.4% there is 16,384 tokens left. That has to cover the assistant's next
output, its reasoning tokens, incoming tool results, and then the summarisation
request itself, which is a full-context prompt. Anything short of a perfectly
sized turn overflows, and Pi recovers by compacting *after* the overflow —
the expensive path.

### Reasoning models make it worse

A local reasoning model configured with `maxTokens: 8192` can spend most of that
budget on hidden reasoning before emitting a token of visible output. A turn
started with 16,384 tokens of headroom can still be cut off mid-reasoning. When
that happens the summary is generated from a truncated turn, so the damage
persists into the compacted history.

## Evidence for compacting early

Each of these is a different measurement of the same effect: usable quality
declines before the window is full, and the decline is not linear in window size.

- **Chroma, *Context Rot* (July 2025).** Across many models, accuracy degrades
  as input length grows, with substantial loss well before the advertised
  limit, and degradation varies by task and by where the relevant content sits
  in the context.
- **RULER (Hsieh et al., 2024).** Effective context length is far below the
  claimed context length for most models; only a handful of models reach their
  stated window on multi-hop and aggregation tasks.
- **NoLiMa (2025).** Removing literal lexical overlap between question and
  needle drops effective length sharply, even for models that score well on
  classic needle-in-a-haystack at full window.
- **MRCR v2.** Long-context multi-turn retrieval shows a similar gap between
  advertised and effective window.
- **Observed production auto-compact points.** Anthropic's server-side
  compaction (`compact_20260112`) defaults to triggering at **150,000 input
  tokens**, and practical Codex / coding-agent configurations on 400K windows
  commonly cap auto-compaction around **200,000 tokens**.

The honest summary: the exact numbers are model- and task-specific, but the
direction is not. Across both published benchmarks and our own 1M-window sweeps
below, effective long-context reliability degrades sharply around **200K
tokens** even when a model advertises a 1M window. The **180K ceiling** below
sits cleanly below that 200K cliff while leaving room for one heavy tool-call
turn before quality collapses.

## The curve

Thresholds are linearly interpolated across empirically anchored window sizes
and capped at a hard ceiling (`180,000`) for large and multi-million-token
windows. Piecewise-linear interpolation guarantees monotonicity: a larger window
never receives a lower threshold than a smaller window.

| Anchor window | Target threshold | % of window |
|---|---|---|
| `64,000` | `41,600` | `65.0%` |
| `131,072` | `94,372` | `72.0%` |
| `200,000` | `130,000` | `65.0%` |
| `262,144` | `157,286` | `60.0%` |
| `400,000` | `172,000` | `43.0%` |
| `512,000+` | `180,000` | `≤ 35.2%` |

The `131,072` anchor (`72.0%`) is the highest ratio on the curve on purpose:
that range is where the gap between advertised and effective context is best
characterised, and where Pi's fixed reserve is demonstrably too small. Beyond
`262,144`, marginal usable depth flattens quickly and saturates at `180,000`.

### Resulting thresholds

Measured from the implementation with `maxTokens: 8192`:

| Context window | Threshold | % of window | Pi's % | Extra headroom |
|---|---|---|---|---|
| 32,768 | 12,576 | 38.4% | 50.0% | 3,808 |
| 64,000 | 41,600 | 65.0% | 74.4% | 6,016 |
| 128,000 | 91,954 | 71.8% | 87.2% | 19,662 |
| 131,072 | 94,372 | 72.0% | 87.5% | 20,316 |
| 200,000 | 130,000 | 65.0% | 91.8% | 53,616 |
| 262,144 | 157,286 | 60.0% | 93.8% | 88,474 |
| 400,000 | 172,000 | 43.0% | 95.9% | 211,616 |
| 512,000 | 180,000 | 35.2% | 96.8% | 315,616 |
| 1,000,000 | 180,000 | 18.0% | 98.4% | 803,616 |
| 2,000,000 | 180,000 | 9.0% | 99.2% | 1,803,616 |

The 32,768 row is capped by the output-safety guard rather than by `0.65`: at
that size, `0.65 × window` would leave only 11,469 tokens, less than the reserve.

## Output-safety guard

Every threshold, including explicit overrides, is clamped so it never claims
more of the window than is safe:

```text
reserve       = max(maxTokens + 12,000, 16,384 + 1)
max threshold = contextWindow - reserve
final         = max(4,096, min(curve target, max threshold))
```

Three things this buys:

1. **Never later than Pi.** The `+1` keeps the tuned threshold strictly below
   Pi's own `contextWindow - 16384`, so this policy always fires first and the
   two never race.
2. **Never starves the next turn.** `maxTokens + 12,000` covers the model's full
   output budget plus a fixed band for system prompt, tool schemas and incoming
   tool results.
3. **Never guesses.** If a model declares an output limit too large for its own
   window (`maxTokens` exceeding what the window can reserve), no threshold can
   satisfy the guard. The extension stands down and lets Pi's native compaction
   handle it, rather than firing a threshold that guarantees a truncated turn.

## Install

### As a package

```bash
pi install git:github.com/0xVirlx/pi-optimal-compaction
# or
pi install https://github.com/0xVirlx/pi-optimal-compaction
```

### As a drop-in

```bash
git clone https://github.com/0xVirlx/pi-optimal-compaction.git
ln -s "$PWD/pi-optimal-compaction/extensions/optimal-compaction.ts" \
      ~/.pi/agent/extensions/optimal-compaction.ts
```

The extension imports `../src/policy.ts`, so it must keep its position inside
the package. Pi canonicalises the path with `realpathSync` before loading, which
is why a symlinked drop-in resolves the sibling import correctly. A plain *copy*
of `optimal-compaction.ts` into `~/.pi/agent/extensions/` will fail to find
`../src/policy.ts` — symlink it, or install the package.

Reload with `/reload` after installing either way.

## Usage

### `/compact-policy`

| Command | Effect |
|---|---|
| `/compact-policy status` | Current threshold, its source, and live usage |
| `/compact-policy off` | Disable for this session |
| `/compact-policy on` | Re-enable |
| `/compact-policy reset` | Drop the session override, back to the curve |
| `/compact-policy 60%` | Pin to 60% of the active window |
| `/compact-policy 95k` | Pin to 95,000 tokens |
| `/compact-policy 380000` | Pin to 380,000 tokens |

Explicit values are clamped by the same output-safety guard, so
`/compact-policy 500k` on a 200,000-token window resolves to 179,808 and the
status line reports the clamped value.

A percentage override is resolved against the active model's window at the time
it is read, so switching models re-evaluates it.

### Environment

| Variable | Effect |
|---|---|
| `PI_OPTIMAL_COMPACTION=off` | Start disabled (also accepts `0`, `false`) |
| `PI_OPTIMAL_COMPACTION_THRESHOLD=60%` | Startup threshold, percentage |
| `PI_OPTIMAL_COMPACTION_THRESHOLD=90k` | Startup threshold, ~tokens |
| `PI_OPTIMAL_COMPACTION_THRESHOLD=350000` | Startup threshold, exact tokens |

An unparsable `PI_OPTIMAL_COMPACTION_THRESHOLD` is ignored rather than fatal, so
a typo cannot silently disable compaction.

## When it compacts

The extension only acts after `agent_settled`, which fires once Pi will not
continue on its own. It never runs on `turn_end`, so it cannot abort a turn that
is mid-flight.

A compaction is requested only when *every* one of these holds:

- the policy is enabled and a threshold exists for the window,
- `getContextUsage().tokens` is non-null,
- tokens have reached the threshold,
- the run was not aborted,
- the agent is idle,
- no compaction is already in flight,
- the current leaf has not already been compacted,
- the context has grown by at least a reserve band since the last compaction.

The handler holds its promise until the compaction finishes, because
`ctx.compact()` itself returns immediately. Pi awaits handler promises before it
emits `agent_settled`, so waiting there is what makes the compaction land before
Pi reports the run as settled — in `-p`/`--mode json` runs, and for any client
that sends the next prompt on `agent_settled`.

The growth condition exists because compaction always keeps the most recent
messages. If the newest message is itself larger than the threshold, the
compaction frees nothing, the context stays over the threshold, and asking again
on the next turn would burn a summarisation request per turn without ever making
progress. The last successful compaction's `estimatedTokensAfter` is the
baseline; the next one needs `max(maxTokens + 12,000, 16,385)` more tokens than
that. On the shipped curve this never binds, because the threshold is already
above that band.

`onError` and Pi's `session_compact_failed` both release the in-flight lock
without recording the leaf or the baseline, so a failed compaction is retried
rather than suppressed. `session_compact` records the new compaction entry as the
last compacted leaf. `session_before_switch` clears the leaf, the baseline and
the lock.

## `maxTokens` for local reasoning models

If you run a local reasoning model behind a provider that accepts
`max_completion_tokens` or `maxTokens`, make sure the value reflects what the
model actually spends, reasoning tokens included.

Pi's model catalogue sets `max-out` per model; check the effective value with
`pi --list-models`. Models listed with `max-out 8.2K` reserve 8,192 tokens of
output. For a reasoning model that thinks for thousands of tokens before
answering, that is the budget the whole turn shares — visible output plus hidden
reasoning. If your backend allows it, raise the limit at the provider or model
definition. The threshold guard reads `ctx.model.maxTokens` and adapts
automatically; it does not assume a value.

Two failure modes worth knowing:

- **Output limit larger than the window.** The extension stands down (see the
  output-safety guard). That is a model configuration error, not a policy bug.
- **A backend that ignores the requested limit** and streams far more than
  `maxTokens`. The guard cannot see that; the extra tokens arrive as context on
  the next turn, which is the case proactive compaction handles best.

## Verification

`npm test` runs 78 tests on the native Node test runner, with no test framework
dependency:

- **Tier and guard invariants** across 32K, 64K, 128K, 131072, 200K, 262144,
  400K, 512K, 1M, 1,048,576 and 2M windows: the threshold is strictly below
  `contextWindow - 16384` in every case, and always leaves at least
  `maxTokens + 12,000` free. Repeated across output limits from 1,024 to 32,768.
- **Override parsing**: `off`, `on`, `reset`, `status`, `65%`, `95k`, `1.5k`,
  plain integers, plus rejection of `0%`, `101%`, `-5`, `1e5`, `95kb`, empty
  input and garbage.
- **Guard behaviour**: unknown usage, below threshold, aborted, not idle,
  disabled, in flight, same leaf twice, insufficient growth after a compaction,
  and lock release after failure.
- **Extension wiring** against a simulated `ExtensionAPI` and `ExtensionContext`:
  fires exactly once when the threshold is crossed, keeps the settled handler
  open until `onComplete`, does not re-fire on the same leaf, while in flight, or
  when the context has not grown since the last compaction, retries the same leaf
  after `onError`, releases the lock when `ctx.compact` throws synchronously, and
  honours `off`, `60%`, `500k`, `380000` and `reset` at runtime.

### Loaded by Pi 1.8.0

Verified against the real `pi` 1.8.0 binary, not only unit tests:

- The drop-in symlink is discovered and loaded by `~/.pi/agent/extensions/`.
  Confirmed by a negative control: introducing a bad import into the linked file
  makes `pi --list-models` fail with `Failed to load extension`, and the reported
  require stack is the package's real path — proving the symlink is canonicalised
  and `../src/policy.ts` resolves. Restoring the file restores a clean load.
- The `pi.extensions` manifest path is exercised too: `pi -e <package-dir>` loads
  the extension, and pointing the manifest at a file with a bad import fails.
- The extension was additionally loaded through Pi's own jiti loader
  (`dist/core/extensions/jiti-loader.js`) with Pi's alias map and `realpathSync`
  canonicalisation. The factory executes and registers `agent_settled`,
  `session_compact`, `session_compact_failed`, `session_before_switch` and the
  `compact-policy` command.

### End-to-end trace

Recorded with the real `pi` 1.8.0 binary in RPC mode against a local 128K
reasoning model (`contextWindow: 131072`, `maxTokens: 16384`, reasoning enabled),
with `--thinking medium` and a session directory outside the normal one. The
policy was pinned to `PI_OPTIMAL_COMPACTION_THRESHOLD=22000` so that a compaction
can only come from this extension: Pi's own trigger for that model sits at
`131072 - 16384 = 114688`, roughly four times higher.

Three turns, in order:

| Turn | Context at settle | Compaction |
|---|---|---|
| 1. short briefing | 1,546 tokens | none (below the threshold) |
| 2. 26,506-token runbook prompt and answer | 28,621 tokens | one, requested by the extension |
| 3. short follow-up | 29,035 tokens | none |

What the run produced:

- A `Context 28,621 past 22,000; compacting` notification, then a
  `compaction_start` with `reason: "manual"` — the value Pi uses for a compaction
  requested by code — and a `compaction_end` with a result and no error.
- Exactly one `"type": "compaction"` entry in the session file:
  `tokensBefore: 28621`, `firstKeptEntryId` set, summary of 1,806 characters
  (257 words), `estimatedTokensAfter: 23984`, no `errorMessage`, not aborted.
- No `stopReason: "length"` anywhere in the session. All three assistant messages
  ended with `stop`.
- Exactly one compaction for the whole session. Turn 3 was still above the
  22,000-token threshold and the extension declined to compact again: the newest
  message was larger than the threshold, so a second compaction could not have
  freed anything.

The follow-up turn is what shows the summary did its job. It asked for two
identifiers that appeared only in the briefing that was summarized away — an
audit reference and a cohort id, neither of which occurs anywhere in the
26,506-token prompt. The model answered both correctly from the compacted
context.

### Compaction finishes before Pi reports the run as settled

`ctx.compact()` returns as soon as the compaction starts, so a handler that does
not wait lets `agent_settled` fire while the compaction it just asked for is
still running. In `-p`/`--mode json` runs that is destructive: Pi disposes the
runtime once the prompt settles. The same session that compacted at 28,621 tokens
exited with code 1, never emitted `compaction_end`, and left zero compaction
entries on disk.

The handler now holds its promise until `onComplete`/`onError`, which Pi awaits
before emitting `agent_settled`. Re-running the same session with the fixed
handler put `compaction_end` before `agent_settled`, exited 0, and persisted the
compaction entry. It also removes the race for RPC clients that send their next
prompt on `agent_settled`, which would otherwise hit `Cannot submit a prompt while
compaction is in progress`.

### Empirical sweep (128K, 256K & 1M models)

The argument above is a design argument. This is the measurement.

[benchmarks/context_rot_bench.py](benchmarks/context_rot_bench.py) drives any
OpenAI-compatible chat-completions endpoint. Ten checks are scored 0/1 at
temperature 0: three mutable settings re-declared mid-session (latest value
wins), three NoLiMa-style retrievals with no lexical overlap against the sentence
that carries the answer, two aggregation checks over `SEV1_ROLLBACK` incidents
buried among decoy `INFO`/`WARN`/`RESOLVED` records, and one strict output-schema
check. The haystack is a synthetic long engineering session generated from a
seeded PRNG, so each seed yields different filler and no prompt is served twice
from a warm KV prefix cache.

The script carries no host, key or model of its own — every one comes from a
flag, so it is safe to publish and reproducible against your own serve:

```bash
python3 benchmarks/context_rot_bench.py --selftest

export BENCH_API_KEY=...
python3 benchmarks/context_rot_bench.py \
    --base-url http://localhost:8080/v1 --api-key-env BENCH_API_KEY \
    --model your/local-model --depths 16000,48000,72000,94000,112000 \
    --seeds 2 --reasoning-effort medium --max-tokens 4096 \
    --out /tmp/context-rot.jsonl
```

`--selftest` is offline: it regenerates the haystack, confirms the ground truth
is recoverable from it, and checks the scorer accepts a perfect answer (10/10)
and rejects stale values (3/10). No network, no key. Run it in CI and on every
edit.

Measured on two local reasoning models, `reasoning_effort: medium`, 20 checks per
depth point (2 seeds × 10 checks). TTFT is time to first streamed token, averaged
over the two seeds:

**Local 128K reasoning model** — 35B MoE, 131,072 context window

| Prompt depth | % of window | Score | TTFT |
|---|---|---|---|
| 16K | 12.6% | 20/20 | 19.2s |
| 48K | 37.8% | 20/20 | 59.0s |
| 72K | 56.6% | 20/20 | 89.7s |
| **94K** | **73.8%** | **20/20** | **118.2s** |
| 112K | 88.2% | 18/20 | 142.6s |

**Local 256K reasoning model** — 262,144 context window

| Prompt depth | % of window | Score | TTFT |
|---|---|---|---|
| 16K | 6.3% | 20/20 | 8.0s |
| 64K | 25.2% | 20/20 | 35.1s |
| 128K | 50.5% | 20/20 | 74.2s |
| **170K** | **67.2%** | **20/20** | **101.9s** |
| 220K | 86.6% | 20/20 | 135.1s |

Bold is where this policy's threshold sits for that tier — `94,372` on 128K and
`157,286` (just below the 170K probe) on 256K. Percentages are measured
`prompt_tokens` over the window, not the requested depth; the two differ by up
to 4% because the calibrated prompt lands inside the `--tolerance` band.

**Hosted 1M-window models** — two providers serving the same 1M-advertised
frontier-flash architecture, `max_tokens: 4096`, 2 seeds × 10 checks per depth:

| Prompt depth | % of 1M | Provider A score | Provider A TTFT | Provider B outcome |
|---|---|---|---|---|
| 32K | 3.2% | 20/20 | 0.74s | 20/20 (12.9s TTFT) |
| 96K | 9.6% | 20/20 | 1.62s | 10/10 on 1 seed; 1 seed hit `length` (4,096 reasoning tokens) |
| **160K** | **16.0%** | **20/20** | **3.58s** | 10/10 on 1 seed; 1 seed hit `length` (4,096 reasoning tokens) |
| 200K | 20.0% | 18/20 (`sev1` recall drop) | 3.13s | 0/20 — both seeds exhausted 4,096 reasoning tokens (`length`) |
| 256K | 25.6% | 18/20 (`sev1` recall drop) | 5.99s | `HTTP 400 Bad Request` (rejected despite 1M advertised window) |
| 320K | 32.0% | 19/20 (`sev1` ordering error) | 5.95s | `HTTP 400 Bad Request` |

In addition, in a live multi-turn Pi coding session on Provider B, the model
produced zero corrupted tokens across 80+ turns up to 203,420 tokens, began
emitting spurious CJK tokens at 204,118 tokens, and collapsed into multilingual
token gibberish across both thinking and tool calls by 238,241 tokens.

Both 1M providers independently confirm the same ~200K cliff: Provider A loses
aggregation recall right at 200K after scoring 20/20 through 160K, while
Provider B degrades into reasoning loops at 200K, token rot at 204K, and hard
HTTP 400 rejections by 256K. Capping the curve at **180,000 tokens** keeps both
providers inside their verified reliable band.

At 112K on the 128K model one of the two seeds returned five of the six
`SEV1_ROLLBACK` ids (`sev1_count: 5`); everything else still passed. That is the
first accuracy failure in the sweep, and it lands at 114,688–115,546 prompt
tokens — the same place Pi's native trigger fires for that model
(`131072 - 16384 = 114,688`, 87.5%). Pi begins compacting exactly where quality
has already started to slip, which is the whole problem this extension exists to
move earlier.

What this does not show:

- **Two seeds is a direction, not a curve.** `n=2` per point is two independent
  prompts. Enough to see the trend and to trust the latency column, not enough to
  resolve a single percentage point. Do not read the 18/20 as a precise rate.
- **Failure is task-shaped, not a cliff.** Re-run with `--incidents 24` and the
  picture changes per task. On the 128K model the aggregation checks lose 1–2 of
  the 24 ids already at 72K (reported 22 and 23) while the other eight checks stay
  perfect; at 112K it instead loses the output schema to a prose wrapper. On the
  256K model `sev1_list` first fails on ordering, not recall, at 128K, and still
  passes at 220K. Any single "effective context length" number averages over
  that.
- **The 256K ratio is not justified by accuracy loss.** Every standard point down
  to 86.6% still scores 20/20 on that model, so `0.65` there buys nothing in
  measured quality. It is justified by the two things below instead.

Which is the conclusion worth keeping: **on these models TTFT grows linearly with
prompt length — ~100–120s at 65–74% of the window, long before any accuracy check
fails.** Compacting early pays even while retrieval quality is still near 100%,
because the turn you avoid is the one that spends two minutes in prefill and then
still has to fit its reasoning plus its answer into what is left of the window.
Accuracy decides where the floor is; prefill latency and output headroom decide
where to actually compact, and that is comfortably below the point where Pi's
fixed reserve would have fired.

## Development

```bash
npm install
npm run typecheck   # tsc --noEmit, strict
npm test            # node --test, native TypeScript execution
```

Requires Node 22.18 or newer for un-flagged TypeScript execution. No build step,
no bundler; Pi loads the TypeScript source directly through jiti.

```text
src/policy.ts                       threshold curve, guards, override parsing, state machine
extensions/optimal-compaction.ts    Pi wiring: events, command, notifications
test/policy.test.ts                 policy and guard behaviour
test/extension.test.ts              extension behaviour against a simulated Pi
benchmarks/context_rot_bench.py     reproducible long-context quality + latency sweep
```

## License

MIT, copyright 2026 0xVirlx.
