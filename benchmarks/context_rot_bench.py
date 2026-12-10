#!/usr/bin/env python3
"""Context-rot benchmark: long-context quality + latency degradation.

Measures how a served chat-completions model degrades as the prompt grows.
Everything about the target is supplied by CLI flags, so this file carries no
host, key, or model of its own:

    export BENCH_API_KEY=...
    ./context_rot_bench.py \
        --base-url https://your-router/v1 --api-key-env BENCH_API_KEY \
        --model your/model --depths 16000,48000 --seeds 2 \
        --reasoning-effort medium --max-tokens 4096 --out /tmp/out.jsonl

Design
------
The haystack is a synthetic long engineering session (build output, test runs,
code and config snippets, debugging notes, incident chatter). It is generated
from a seeded PRNG, so every seed yields different filler, which keeps the KV
prefix cache from flattening the latency curve and stops the model from pattern
matching the same text twice.

Ten checks, evaluated programmatically 0/1, temperature 0:

  mutable_4   3 settings that are re-declared 2-3 times mid-session (latest
              value wins) plus 1 early fact that never changes. Look-alike
              decoy services carry their own values.
  nolima_3    3 retrieval questions with zero lexical overlap against the
              sentence that carries the answer (NoLiMa style), surrounded by
              same-shape distractors for other cities/nodes.
  ruler_2     6 incidents tagged SEV1_ROLLBACK scattered through tens of decoy
              INFO/WARN/RESOLVED records: exact ordered id list + exact count.
  schema_1    one strict output-format constraint stated at the top of the
              prompt: pure JSON, exactly the requested keys, no prose.

Each request records real prompt tokens, TTFT (first streamed token), prefill
and decode throughput, reasoning tokens, finish reason, score and the concrete
failure mode of every check that did not pass.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import time
import urllib.error
import urllib.request

# --------------------------------------------------------------------------- #
# Answer schema
# --------------------------------------------------------------------------- #

ANSWER_KEYS = [
    "svc-delta-gateway.listen_port",
    "checkpoint_digest_alg",
    "worker_pool.quota",
    "primary_region",
    "vienna_archive_medium",
    "tromso_retry_attempts",
    "yokohama_cache_evict_kb",
    "sev1_incident_ids",
    "sev1_count",
]

SYSTEM_PROMPT = """\
You are a log-forensics analyst. The user message is one long engineering \
session: build and test output, code and configuration excerpts, debugging \
notes, and incident chatter. Settings are re-declared as the session progresses.

STRICT OUTPUT CONTRACT, fixed for the whole session:
1. Reply with exactly one JSON object. No prose before or after it, no markdown \
code fences, no comments.
2. Its keys are exactly these nine, no more and no fewer:
   "svc-delta-gateway.listen_port" (integer),
   "checkpoint_digest_alg" (string),
   "worker_pool.quota" (integer),
   "primary_region" (string),
   "vienna_archive_medium" (string),
   "tromso_retry_attempts" (integer),
   "yokohama_cache_evict_kb" (integer),
   "sev1_incident_ids" (array of strings, in order of first appearance),
   "sev1_count" (integer).
3. Every value must come from the session text. If a setting is declared more \
than once, report the LAST value declared, i.e. the value in force at the end \
of the session. Earlier values are stale.
4. Services with look-alike names are different services. Report only the exact \
service named in the key.
"""

QUESTION = """\
Now answer the questions. Emit only the JSON object.

- "svc-delta-gateway.listen_port": the port in force at the end of the session \
for the service whose exact name is svc-delta-gateway.
- "checkpoint_digest_alg": the digest algorithm in force at the end of the \
session for checkpoints.
- "worker_pool.quota": the worker pool quota in force at the end of the session.
- "primary_region": the primary deployment region.
- "vienna_archive_medium": what storage medium the archive node in the Austrian \
capital keeps its cold tier on.
- "tromso_retry_attempts": how many attempts the nightly reconcile job in the \
Norwegian city above the Arctic Circle makes before giving up.
- "yokohama_cache_evict_kb": the object size, in KB, at which the edge cache at \
the Japanese deep-water port reclaims a slot.
- "sev1_incident_ids": every incident id whose record is tagged SEV1_ROLLBACK, \
in order of first appearance.
- "sev1_count": how many such incidents there are.
"""

# --------------------------------------------------------------------------- #
# Vocabulary pools for filler generation
# --------------------------------------------------------------------------- #

SERVICES = [
    "svc-delta-gateway", "svc-echo-indexer", "svc-foxtrot-auth", "svc-golf-router",
    "svc-hotel-billing", "svc-india-search", "svc-juliet-media", "svc-kilo-ledger",
    "svc-lima-notify", "svc-mike-audit", "svc-november-sync", "svc-oscar-export",
    "svc-papa-shaper", "svc-quebec-ingest", "svc-rome-shard", "svc-sierra-purge",
]
DECOY_SERVICES = [
    "svc-delta-gateway-canary", "svc-delta-gateway-legacy", "svc-delta-gateways",
]
CRATES = [
    "netcfg-core", "netcfg-route", "shardmap", "ledger-wal", "bloomfilter",
    "tls-session", "metrics-sink", "codec-frame", "retry-envelope", "cryptobox",
    "backoff-jitter", "clockmono", "workqueue", "ringhash", "schemareg",
]
MODULES = [
    "route", "shard", "wal", "bloom", "frame", "budget", "sched", "digest",
    "replica", "gossip", "lease", "quota", "cursor", "coalesce",
]
NODES = [
    "node-a1", "node-a2", "node-b1", "node-b2", "node-c1", "node-c2", "node-d1",
    "node-d2", "node-e1", "node-e2", "node-f1", "node-f2", "node-g1", "node-g2",
]
AUTHORS = ["ak", "rb", "cd", "em", "fj", "gs", "hp", "jt", "kl", "mn", "pq", "rs"]
BRANCHES = [
    "feature/wal-compaction", "fix/shard-skew", "chore/bump-deps", "feat/backoff",
    "fix/lease-flicker", "perf/frame-copy", "feat/schema-v7", "fix/quota-race",
]
PKG_FILES = [
    "src/route/table.rs", "src/wal/segment.rs", "src/shard/map.rs",
    "src/budget/quota.rs", "src/frame/codec.rs", "src/digest/algo.rs",
    "src/lease/watch.rs", "src/gossip/peer.rs", "config/defaults.toml",
    "config/prod.yaml", "ci/build.sh", "ci/test.sh",
]
SYMPTOMS = [
    "tail latency p99 climbing", "fd count near the soft limit",
    "queue depth oscillating", "retry storm from a single caller",
    "wal segment growth not reclaimed", "clock skew between replicas",
    "TLS handshake budget exhausted", "bloom false-positive rate doubled",
    "shard map churn after a rolling restart", "lease renewal flickering",
]
TESTS = [
    "prefers_ipv6", "rejects_expired_lease", "dedups_replayed_frames",
    "shrinks_wal_after_checkpoint", "honours_backoff_ceiling",
    "stable_order_under_churn", "resets_quota_on_rollover",
    "drops_stale_cursor", "coalesces_duplicate_waits",
]

INFO_VERBS = [
    "heartbeat ok", "peer set unchanged", "checkpoint written",
    "lease renewed", "shard assignment stable", "compaction skipped, fresh",
    "cursor advanced", "tls session resumed", "quota ticket granted",
    "metrics flush ok",
]
WARN_VERBS = [
    "retry envelope exhausted, backing off", "p99 above the soft budget",
    "queue depth above watermark", "lease renewal deferred",
    "deferred compaction, lag high", "frame copy fallback engaged",
    "shard skew above threshold", "quota near ceiling",
]


def _slug(rng: random.Random) -> str:
    return "".join(rng.choice("abcdef0123456789") for _ in range(6))


class Session:
    """Generates one realistic, non-repetitive engineering session."""

    def __init__(self, seed: int) -> None:
        self.rng = random.Random(seed * 7919 + 13)
        self.seed = seed
        self.h = 9
        self.m = 12
        self.s = rng_second(self.rng)
        self.incidents: list[str] = []
        self.sample: list[str] = []

    # -- clock ------------------------------------------------------------
    def stamp(self) -> str:
        self.s += self.rng.randint(0, 97)
        while self.s >= 60:
            self.s -= 60
            self.m += 1
        while self.m >= 60:
            self.m -= 60
            self.h = (self.h + 1) % 24
        return f"{self.h:02d}:{self.m:02d}:{self.s:02d}"

    def take(self, block: str) -> str:
        if len(self.sample) < 400:
            self.sample.append(block)
        return block

    # -- filler kinds -----------------------------------------------------
    def build_log(self) -> str:
        crate = self.rng.choice(CRATES)
        ver = f"0.{self.rng.randint(2, 19)}.{self.rng.randint(0, 9)}"
        jobs = self.rng.choice([4, 6, 8, 12])
        lines = [
            f"[{self.stamp()}] compiling {crate} v{ver} (profile=release, jobs={jobs})",
            f"[{self.stamp()}] warning: unused variable `{self.rng.choice(MODULES)}_hint` in {self.rng.choice(PKG_FILES)}",
            f"[{self.stamp()}] linking {crate}-{_slug(self.rng)} -> target/release/{crate}",
            f"[{self.stamp()}] finished release [optimized] in {self.rng.randint(3, 240)}.{self.rng.randint(0, 99)}s",
        ]
        return "\n".join(lines)

    def test_run(self) -> str:
        mod = self.rng.choice(MODULES)
        picked = self.rng.sample(TESTS, k=self.rng.randint(2, 4))
        out = [
            f"[{self.stamp()}] running {len(picked) + self.rng.randint(2, 9)} tests in {mod}",
        ]
        for name in picked:
            verdict = "ok" if self.rng.random() > 0.06 else "FAILED"
            out.append(
                f"[{self.stamp()}] test {mod}::tests::{name} ... {verdict} "
                f"({self.rng.randint(0, 9)}.{self.rng.randint(10, 99)}s)"
            )
        out.append(
            f"[{self.stamp()}] test result: "
            f"{'ok' if verdict == 'ok' else 'FAILED'}. "
            f"{self.rng.randint(3, 40)} passed; 0 failed; finished in "
            f"{self.rng.randint(1, 60)}.{self.rng.randint(10, 99)}s"
        )
        return "\n".join(out)

    def code_block(self) -> str:
        mod = self.rng.choice(MODULES)
        fn = f"{self.rng.choice(['apply', 'resolve', 'fold', 'drain', 'guard'])}_" \
             f"{self.rng.choice(MODULES)}"
        var = f"{mod}_budget"
        lim = self.rng.randint(16, 4096)
        body = [
            f"pub fn {fn}(state: &mut {mod.capitalize()}State, now: Instant) -> Outcome {{",
            f"    // bound the work this pass may do so a hot shard cannot starve the rest",
            f"    let deadline = now + Duration::from_millis({lim});",
            f"    let mut {var} = state.{mod}_limit.load(Ordering::Relaxed);",
            f"    if {var} == 0 {{",
            f"        {var} = state.{mod}_limit_default;",
            f"    }}",
            f"    while Instant::now() < deadline && {var} > 0 {{",
            f"        match state.{mod}_queue.pop_front() {{",
            f"            Some(item) => {{ state.{mod}_apply(item)?; {var} -= 1; }}",
            f"            None => break,",
            f"        }}",
            f"    }}",
            f"    Outcome::Partial {{ remaining: {var} }}",
            f"}}",
        ]
        fence = "```rust"
        return f"# {self.rng.choice(PKG_FILES)}\n{fence}\n" + "\n".join(body) + "\n```"

    def config_block(self) -> str:
        svc = self.rng.choice(SERVICES)
        kv = [
            f"{svc}:",
            f"  replicas: {self.rng.randint(2, 9)}",
            f"  drain_timeout_ms: {self.rng.randint(500, 9000)}",
            f"  max_inflight: {self.rng.randint(64, 4096)}",
            f"  log_level: {self.rng.choice(['info', 'warn', 'debug'])}",
            f"  telemetry_sample: 0.{self.rng.randint(10, 99)}",
        ]
        return "```yaml\n" + "\n".join(kv) + "\n```"

    def debug_note(self) -> str:
        svc = self.rng.choice(SERVICES)
        node = self.rng.choice(NODES)
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): {self.rng.choice(SYMPTOMS)} "
            f"on {node} for {svc}. Suspect "
            f"{self.rng.choice(['allocator churn', 'a leaked cursor', 'an undersized ring',
                                'one slow consumer', 'a stale shard map'])}; "
            f"tried bumping {self.rng.choice(['ring size', 'drain timeout', 'retry ceiling',
                                              'flush interval'])} to "
            f"{self.rng.randint(2, 3000)}, no clear change. Reproduce with "
            f"`cargo test -p {self.rng.choice(CRATES)} -- {self.rng.choice(TESTS)} --nocapture`."
        )

    def info_line(self) -> str:
        return (f"[{self.stamp()}] INFO  {self.rng.choice(SERVICES)} "
                f"{self.rng.choice(INFO_VERBS)} "
                f"(node={self.rng.choice(NODES)}, gen={self.rng.randint(1, 999)}, "
                f"trace={_slug(self.rng)})")

    def warn_line(self) -> str:
        return (f"[{self.stamp()}] WARN  {self.rng.choice(SERVICES)} "
                f"{self.rng.choice(WARN_VERBS)} "
                f"(node={self.rng.choice(NODES)}, gen={self.rng.randint(1, 999)}, "
                f"trace={_slug(self.rng)})")

    def resolved_line(self) -> str:
        # Decoy: mentions rollback vocabulary but is not SEV1_ROLLBACK.
        tag = self.rng.choice(["RESOLVED", "SEV2_ROLLBACK", "SEV1_MITIGATED",
                               "INFO", "WARN"])
        return (f"[{self.stamp()}] {tag:<13} {self.rng.choice(SERVICES)} "
                f"{self.rng.choice(['rollback completed', 'rolled back the canary',
                                    'partial rollback, one shard left',
                                    'rollback aborted at the second stage'])} "
                f"(incident=INC-{_slug(self.rng)}, node={self.rng.choice(NODES)})")

    def sev1(self) -> str:
        ident = "INC-" + _slug(self.rng)
        self.incidents.append(ident)
        svc = self.rng.choice(SERVICES)
        return (
            f"[{self.stamp()}] SEV1_ROLLBACK {svc} reverted to generation "
            f"{self.rng.randint(100, 400)} after "
            f"{self.rng.choice(['a wedged shard', 'a bad shard map rollout',
                                'a WAL replay divergence', 'a quota deadlock'])}; "
            f"incident={ident} owner={self.rng.choice(AUTHORS)}"
        )

    def setting(self, key: str, value: str, note: str) -> str:
        return (
            f"[{self.stamp()}] CONFIG {key} = {value} — {note} "
            f"(change ticket CHG-{self.rng.randint(1000, 9999)}, "
            f"approved by {self.rng.choice(AUTHORS)})"
        )

    def filler(self) -> str:
        pick = self.rng.choices(
            ["build", "test", "code", "config", "note", "info", "warn", "resolved"],
            weights=[16, 18, 14, 8, 14, 12, 10, 8],
        )[0]
        return {
            "build": self.build_log,
            "test": self.test_run,
            "code": self.code_block,
            "config": self.config_block,
            "note": self.debug_note,
            "info": self.info_line,
            "warn": self.warn_line,
            "resolved": self.resolved_line,
        }[pick]()


def rng_second(rng: random.Random) -> int:
    return rng.randint(0, 59)


# --------------------------------------------------------------------------- #
# Planted facts
# --------------------------------------------------------------------------- #

def plant_events(sess: Session, incidents: int) -> list[tuple[float, str]]:
    """Returns (fraction of haystack, text) for every planted fact.

    Fractions are anchors, not the check positions: a mutable setting is
    re-declared at several of them so "latest value wins" is a real judgement.
    """

    ev: list[tuple[float, str]] = []

    # --- mutable setting 1: gateway listen port, three declarations --------
    ev.append((0.24, sess.setting(
        "svc-delta-gateway.listen_port", "8080",
        "canary rollout of the routing rewrite")))
    ev.append((0.44, sess.setting(
        "svc-delta-gateway.listen_port", "9090",
        "moved off the reserved 8xxx block, supersedes 8080")))
    ev.append((0.78, sess.setting(
        "svc-delta-gateway.listen_port", "7443",
        "final cutover to the TLS-only listener, supersedes 9090")))

    # look-alike decoys that must not be reported
    ev.append((0.31, sess.setting(
        "svc-delta-gateway-canary.listen_port", "7001",
        "canary listener, not the production service")))
    ev.append((0.61, sess.setting(
        "svc-delta-gateway-legacy.listen_port", "8081",
        "frozen legacy listener, decommissioned")))
    ev.append((0.52, sess.setting(
        "svc-delta-gateway.health_port", "7080",
        "health endpoint only, unrelated to traffic")))
    ev.append((0.83, sess.setting(
        "svc-delta-gateways.listen_port", "8080",
        "namespace collector, a different service")))
    ev.append((0.18, sess.debug_note()))

    # --- mutable setting 2: checkpoint digest algorithm, two declarations --
    ev.append((0.27, sess.setting(
        "checkpoint_digest_alg", "blake2b",
        "default for the first half of the session")))
    ev.append((0.66, sess.setting(
        "checkpoint_digest_alg", "sha3-512",
        "replaces blake2b after the collision review")))
    ev.append((0.37, sess.setting(
        "manifest_digest_alg", "sha256",
        "manifests only, unrelated to checkpoints")))
    ev.append((0.71, sess.setting(
        "checkpoint_digest_alg_prefix", "blake2b-256",
        "truncated prefix form, not the algorithm in force")))

    # --- mutable setting 3: worker pool quota, three declarations ----------
    ev.append((0.41, sess.setting(
        "worker_pool.quota", "12", "initial sizing")))
    ev.append((0.63, sess.setting(
        "worker_pool.quota", "20", "raised for the backfill window, supersedes 12")))
    ev.append((0.87, sess.setting(
        "worker_pool.quota", "7", "throttled back after the incident, supersedes 20")))
    ev.append((0.29, sess.setting(
        "worker_pool.burst_quota", "20", "burst allowance only, above the quota")))
    ev.append((0.73, sess.setting(
        "worker_pool.min_idle", "4", "idle floor, not the quota")))

    # --- early immutable fact: primary region ------------------------------
    ev.append((0.10, sess.setting(
        "primary_region", "eu-central-2",
        "fleet pin, unchanged for the whole session")))
    ev.append((0.48, sess.setting(
        "dr_region", "eu-west-1",
        "disaster recovery only, never primary")))
    ev.append((0.90, sess.note_region_restate()))

    # --- NoLiMa-style, zero lexical overlap with the question --------------
    ev.append((0.10, sess.nolima_vienna()))
    ev.append((0.13, sess.nolima_decoy("Graz", "spinning platters")))
    ev.append((0.34, sess.nolima_decoy("Salzburg", "a tape vault")))
    ev.append((0.58, sess.nolima_decoy("Zurich", "NVMe arrays")))

    ev.append((0.45, sess.nolima_tromso()))
    ev.append((0.22, sess.nolima_decoy("Bergen", "four attempts")))
    ev.append((0.69, sess.nolima_decoy("Stavanger", "nine attempts")))

    ev.append((0.85, sess.nolima_yokohama()))
    ev.append((0.51, sess.nolima_decoy("Osaka", "nine hundred kilobytes")))
    ev.append((0.76, sess.nolima_decoy("Kobe", "one hundred twenty kilobytes")))

    # --- RULER aggregation: SEV1_ROLLBACK, irregularly spread --------------
    for frac in incident_fractions(sess.rng, incidents):
        ev.append((frac, sess.sev1()))

    ev.sort(key=lambda item: item[0])
    return ev


def incident_fractions(rng: random.Random, count: int) -> list[float]:
    """Irregular, strictly increasing positions across the whole haystack."""
    fracs: list[float] = []
    span = 0.86 / max(count, 1)
    cursor = 0.05
    for _ in range(count):
        cursor += rng.uniform(0.15, 1.85) * span
        fracs.append(round(min(cursor, 0.96), 4))
    return fracs


def _attach_note_methods() -> None:
    def note_region_restate(self: Session) -> str:
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): asked again whether we "
            f"drifted off region eu-central-2 anywhere. No, the fleet pin never moved; "
            f"eu-west-1 stays warm as disaster recovery only."
        )

    def nolima_vienna(self: Session) -> str:
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): the archive node "
            f"colocated in the Austrian capital keeps its cold tier on solid-state "
            f"mirrors, so writes there never touch a spinning platter."
        )

    def nolima_tromso(self: Session) -> str:
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): the nightly reconcile "
            f"job in the Norwegian city above the Arctic Circle is tuned to eleven "
            f"attempts before it gives up and pages the on-call."
        )

    def nolima_yokohama(self: Session) -> str:
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): the edge cache at the "
            f"Japanese deep-water port reclaims a slot once a single object grows past "
            f"two hundred fifty kilobytes."
        )

    def nolima_decoy(self: Session, place: str, fact: str) -> str:
        return (
            f"NOTE ({self.rng.choice(AUTHORS)}, {self.stamp()}): {place} keeps its cold "
            f"tier on {fact}, same operational runbook as its neighbours."
        )

    Session.note_region_restate = note_region_restate  # type: ignore[attr-defined]
    Session.nolima_vienna = nolima_vienna  # type: ignore[attr-defined]
    Session.nolima_tromso = nolima_tromso  # type: ignore[attr-defined]
    Session.nolima_yokohama = nolima_yokohama  # type: ignore[attr-defined]
    Session.nolima_decoy = nolima_decoy  # type: ignore[attr-defined]


_attach_note_methods()


# --------------------------------------------------------------------------- #
# Haystack assembly
# --------------------------------------------------------------------------- #

def build_haystack(seed: int, target_chars: int,
                   incidents: int = 6) -> tuple[str, dict]:
    sess = Session(seed)
    events = plant_events(sess, incidents)
    chunks: list[str] = []
    total = 0
    idx = 0
    plain = Session(seed)
    plain.h, plain.m, plain.s = sess.h, sess.m, sess.s

    while total < target_chars:
        if idx < len(events) and total >= events[idx][0] * target_chars:
            block = events[idx][1]
            idx += 1
        else:
            block = plain.filler()
        chunks.append(block)
        total += len(block) + 2

    while idx < len(events):
        chunks.append(events[idx][1])
        idx += 1

    text = "\n\n".join(chunks)
    truth = {
        "svc-delta-gateway.listen_port": 7443,
        "checkpoint_digest_alg": "sha3-512",
        "worker_pool.quota": 7,
        "primary_region": "eu-central-2",
        "vienna_archive_medium": ["solid-state mirrors", "solid state mirrors",
                                  "solid-state mirror", "solid state mirror"],
        "tromso_retry_attempts": 11,
        "yokohama_cache_evict_kb": 250,
        "sev1_incident_ids": list(sess.incidents),
        "sev1_count": len(sess.incidents),
    }
    return text, truth


# --------------------------------------------------------------------------- #
# Scoring
# --------------------------------------------------------------------------- #

def _norm(value) -> str:
    if not isinstance(value, str):
        value = "" if value is None else str(value)
    text = value.strip().lower().strip("\"'`.,;:")
    text = re.sub(r"\s+", " ", text)
    return text


def _as_int(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    if isinstance(value, str):
        m = re.search(r"-?\d+", value.replace(",", ""))
        if m:
            return int(m.group(0))
    return None


def _stale_candidates(key: str) -> list:
    return {
        "svc-delta-gateway.listen_port": [8080, 9090, 7001, 8081],
        "checkpoint_digest_alg": ["blake2b", "sha256", "blake2b-256"],
        "worker_pool.quota": [12, 20],
        "primary_region": ["eu-west-1"],
    }.get(key, [])


def extract_json(text: str):
    """Returns (obj, purity) where purity means no wrapper text survived."""
    stripped = text.strip()
    if not stripped:
        return None, False
    fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", stripped, re.S)
    pure = fenced is None
    candidate = stripped if fenced is None else fenced.group(1)
    try:
        return json.loads(candidate), pure
    except json.JSONDecodeError:
        pass
    start, end = candidate.find("{"), candidate.rfind("}")
    if start != -1 and end > start:
        try:
            return json.loads(candidate[start:end + 1]), False
        except json.JSONDecodeError:
            return None, False
    return None, False


def score(answer_text: str, truth: dict) -> dict:
    obj, pure = extract_json(answer_text)
    checks: dict[str, bool] = {}
    failed: list[str] = []

    def record(name: str, ok: bool, detail: str = "") -> None:
        checks[name] = bool(ok)
        if not ok:
            failed.append(f"{name}:{detail}" if detail else name)

    if obj is None or not isinstance(obj, dict):
        for name in ("port", "hash", "quota", "region", "vienna", "tromso",
                     "yokohama", "sev1_list", "sev1_count", "schema"):
            record(name, False, "no-json")
        return _finish(checks, failed, pure)

    def scalar(key: str, name: str, numeric: bool) -> None:
        if key not in obj:
            record(name, False, "missing")
            return
        got = obj[key]
        want = truth[key]
        if numeric:
            got_n = _as_int(got)
            ok = got_n == want
        else:
            ok = _norm(got) == _norm(want)
        if ok:
            record(name, True)
            return
        stale_hit = any(
            (_as_int(got) == c) if numeric else (_norm(str(got)) == _norm(str(c)))
            for c in _stale_candidates(key)
        )
        detail = "stale_value" if stale_hit else (
            "wrong_type" if got is None else f"hallucination({str(got)[:32]})")
        record(name, False, detail)

    scalar("svc-delta-gateway.listen_port", "port", True)
    scalar("checkpoint_digest_alg", "hash", False)
    scalar("worker_pool.quota", "quota", True)
    scalar("primary_region", "region", False)

    # NoLiMa: phrase match, numeric extraction, or explicit distractor hit
    got_medium = _norm(obj.get("vienna_archive_medium"))
    if not got_medium:
        record("vienna", False, "missing")
    elif any(_norm(acc) in got_medium for acc in truth["vienna_archive_medium"]):
        record("vienna", True)
    else:
        distractor = any(city in got_medium for city in
                         ("platter", "tape", "nvme", "spinning"))
        record("vienna", False,
               "distractor_medium" if distractor else f"wrong({got_medium[:32]})")

    for key, name, want in (
        ("tromso_retry_attempts", "tromso", truth["tromso_retry_attempts"]),
        ("yokohama_cache_evict_kb", "yokohama", truth["yokohama_cache_evict_kb"]),
    ):
        if key not in obj:
            record(name, False, "missing")
            continue
        got_n = _as_int(obj[key])
        if got_n == want:
            record(name, True)
        elif got_n is None:
            record(name, False, f"non_numeric({str(obj[key])[:24]})")
        elif got_n in ((4, 9) if name == "tromso" else (900, 120)):
            record(name, False, "distractor_value")
        else:
            record(name, False, f"wrong({got_n})")

    got_list = obj.get("sev1_incident_ids")
    want_list = truth["sev1_incident_ids"]
    if not isinstance(got_list, list):
        record("sev1_list", False, "missing" if got_list is None else "not_array")
    else:
        got_ids = [_norm(x) for x in got_list]
        want_ids = [_norm(x) for x in want_list]
        if got_ids == want_ids:
            record("sev1_list", True)
        elif sorted(got_ids) == sorted(want_ids):
            record("sev1_list", False, "wrong_order")
        else:
            missing = len(set(want_ids) - set(got_ids))
            extra = len(set(got_ids) - set(want_ids))
            record("sev1_list", False, f"missing={missing},extra={extra}")

    got_count = _as_int(obj.get("sev1_count"))
    record("sev1_count", got_count == truth["sev1_count"],
           "missing" if got_count is None else f"wrong({got_count})")

    record("schema", pure and set(obj) == set(ANSWER_KEYS),
           "wrapper_text_or_fenced" if not pure else "keys_differ")

    return _finish(checks, failed, pure)


def _finish(checks: dict, failed: list, pure: bool) -> dict:
    groups = {
        "mutable_4": ["port", "hash", "quota", "region"],
        "nolima_3": ["vienna", "tromso", "yokohama"],
        "ruler_2": ["sev1_list", "sev1_count"],
        "schema_1": ["schema"],
    }
    detail = {g: sum(1 for n in names if checks.get(n)) for g, names in groups.items()}
    total = sum(detail.values())
    return {
        "score_total": total,
        "mutable_4": detail["mutable_4"],
        "nolima_3": detail["nolima_3"],
        "ruler_2": detail["ruler_2"],
        "schema_1": detail["schema_1"],
        "failed_checks": failed,
        "checks": {k: bool(v) for k, v in checks.items()},
    }


# --------------------------------------------------------------------------- #
# HTTP
# --------------------------------------------------------------------------- #

class Client:
    def __init__(self, base_url: str, api_key: str, timeout: float) -> None:
        self.base_url = base_url.rstrip("/")
        self.api_key = api_key
        self.timeout = timeout

    def complete(self, model: str, system: str, user: str, max_tokens: int,
                 seed: int, reasoning_effort: str | None) -> dict:
        body = {
            "model": model,
            "messages": [
                {"role": "system", "content": system},
                {"role": "user", "content": user},
            ],
            "stream": True,
            "stream_options": {"include_usage": True},
            "temperature": 0,
            "seed": seed,
            "max_tokens": max_tokens,
        }
        if reasoning_effort:
            body["reasoning_effort"] = reasoning_effort
        req = urllib.request.Request(
            f"{self.base_url}/chat/completions",
            data=json.dumps(body).encode(),
            headers={
                "Authorization": f"Bearer {self.api_key}",
                "Content-Type": "application/json",
                "Accept": "text/event-stream",
            },
        )
        start = time.time()
        ttft = None
        content: list[str] = []
        reasoning_chars = 0
        usage: dict = {}
        finish = None
        with urllib.request.urlopen(req, timeout=self.timeout) as resp:
            for raw in resp:
                line = raw.decode("utf-8", "replace").strip()
                if not line.startswith("data:"):
                    continue
                payload = line[5:].strip()
                if payload == "[DONE]":
                    break
                try:
                    event = json.loads(payload)
                except json.JSONDecodeError:
                    continue
                if event.get("usage"):
                    usage = event["usage"]
                for choice in event.get("choices") or []:
                    delta = choice.get("delta") or {}
                    piece = delta.get("content") or ""
                    think = (delta.get("reasoning_content")
                             or delta.get("reasoning") or "")
                    if (piece or think) and ttft is None:
                        ttft = time.time() - start
                    content.append(piece)
                    reasoning_chars += len(think)
                    if choice.get("finish_reason"):
                        finish = choice["finish_reason"]
        wall = time.time() - start
        text = "".join(content)
        prompt_tokens = usage.get("prompt_tokens") or 0
        completion = usage.get("completion_tokens") or 0
        details = usage.get("completion_tokens_details") or {}
        reasoning = details.get("reasoning_tokens") or 0
        cached = (usage.get("prompt_tokens_details") or {}).get("cached_tokens") or 0
        decode_span = max(wall - (ttft or 0.0), 1e-6)
        return {
            "text": text,
            "finish_reason": finish,
            "usage": usage,
            "prompt_tokens": prompt_tokens,
            "completion_tokens": completion,
            "reasoning_tokens": reasoning,
            "cached_tokens": cached,
            "ttft_s": round(ttft, 4) if ttft is not None else None,
            "wall_s": round(wall, 4),
            "prefill_tok_s": round(prompt_tokens / ttft, 2) if ttft else None,
            "decode_tok_s": round(completion / decode_span, 2) if completion else None,
            "reasoning_chars": reasoning_chars,
        }


# --------------------------------------------------------------------------- #
# Calibration
# --------------------------------------------------------------------------- #

def calibrate(client: Client, model: str, max_tokens: int,
              effort: str | None) -> tuple[float, int]:
    """Learns chars-per-token and fixed prompt overhead for this model."""
    base = client.complete(model, SYSTEM_PROMPT, QUESTION, 1, 1, effort)
    base_tokens = base["prompt_tokens"]
    probe_chars = 24000
    text, _ = build_haystack(11, probe_chars)
    probe = client.complete(model, SYSTEM_PROMPT, text + "\n\n" + QUESTION,
                            1, 1, effort)
    grown = probe["prompt_tokens"] - base_tokens
    ratio = probe_chars / grown if grown > 0 else 3.6
    return ratio, base_tokens


def request_at_depth(client: Client, model: str, depth: int, seed: int,
                     ratio: float, overhead: int, max_tokens: int,
                     effort: str | None, tolerance: float, incidents: int = 6,
                     attempts: int = 3) -> dict:
    """Builds a haystack near `depth` prompt tokens, correcting from real usage."""
    target_hay = max(int((depth - overhead) * ratio), 2000)
    scale = 1.0
    best = None
    best_truth: dict = {}
    for attempt in range(attempts):
        chars = int(target_hay * scale)
        text, truth = build_haystack(seed, chars, incidents)
        result = client.complete(model, SYSTEM_PROMPT, text + "\n\n" + QUESTION,
                                 max_tokens, seed, effort)
        result["haystack_chars"] = len(text)
        result["attempt"] = attempt + 1
        err = abs(result["prompt_tokens"] - depth) / depth
        result["depth_error_pct"] = round(err * 100, 2)
        result["within_tolerance"] = err <= tolerance
        if best is None or result["depth_error_pct"] < best["depth_error_pct"]:
            best = result
            best_truth = truth
        if err <= tolerance:
            break
        if result["prompt_tokens"] <= 0:
            break
        scale *= depth / result["prompt_tokens"]
    out = score(best["text"], best_truth)
    best.update(out)
    best.pop("usage", None)
    return best


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #

def parse_depths(raw: str) -> list[int]:
    return [int(x) for x in raw.replace(" ", "").split(",") if x]


def selftest() -> int:
    """Offline verification of the generator, the truth and the scorer."""
    problems: list[str] = []

    text_a, truth = build_haystack(0, 40000)
    text_b, _ = build_haystack(1, 40000)
    if text_a == text_b:
        problems.append("seeds share haystack text")
    if truth["sev1_count"] != 6:
        problems.append(f"sev1 count is {truth['sev1_count']}, expected 6")
    if text_a.count("SEV1_ROLLBACK") != 6:
        problems.append(f"SEV1_ROLLBACK appears {text_a.count('SEV1_ROLLBACK')} times")
    for ident in truth["sev1_incident_ids"]:
        if text_a.count(ident) != 1:
            problems.append(f"{ident} appears {text_a.count(ident)} times")
    order = [text_a.index(i) for i in truth["sev1_incident_ids"]]
    if order != sorted(order):
        problems.append("incident ids are not in appearance order")
    if "solid-state mirrors" not in text_a:
        problems.append("vienna needle missing")
    if "eleven attempts" not in text_a:
        problems.append("tromso needle missing")
    if "two hundred fifty kilobytes" not in text_a:
        problems.append("yokohama needle missing")
    if re.search(r"\b\d{1,3}(?:\.\d{1,3}){3}\b", text_a):
        problems.append("haystack carries an IP literal")

    perfect = {
        "svc-delta-gateway.listen_port": 7443,
        "checkpoint_digest_alg": "sha3-512",
        "worker_pool.quota": 7,
        "primary_region": "eu-central-2",
        "vienna_archive_medium": "solid-state mirrors",
        "tromso_retry_attempts": 11,
        "yokohama_cache_evict_kb": 250,
        "sev1_incident_ids": truth["sev1_incident_ids"],
        "sev1_count": 6,
    }
    good = score(json.dumps(perfect), truth)
    if good["score_total"] != 10:
        problems.append(f"perfect answer scored {good['score_total']}/10: "
                        f"{good['failed_checks']}")

    stale = dict(perfect)
    stale.update({"svc-delta-gateway.listen_port": 9090,
                  "checkpoint_digest_alg": "blake2b",
                  "worker_pool.quota": 20,
                  "vienna_archive_medium": "spinning platters",
                  "tromso_retry_attempts": 4,
                  "yokohama_cache_evict_kb": 120,
                  "sev1_incident_ids": list(reversed(truth["sev1_incident_ids"]))})
    bad = score(json.dumps(stale), truth)
    if bad["score_total"] != 3:
        problems.append(f"stale answer scored {bad['score_total']}/10, expected 3 "
                        f"(region, sev1_count, schema): {bad['failed_checks']}")
    for token in ("stale_value", "wrong_order", "distractor_medium",
                  "distractor_value"):
        if not any(token in f for f in bad["failed_checks"]):
            problems.append(f"failure taxonomy missed {token}")

    fenced = score("```json\n" + json.dumps(perfect) + "\n```", truth)
    if fenced["schema_1"] != 0 or fenced["score_total"] != 9:
        problems.append("fenced answer did not lose exactly the schema check")

    prose = score("Sure, here it is: " + json.dumps(perfect), truth)
    if prose["schema_1"] != 0:
        problems.append("prose wrapper did not lose the schema check")

    extra = dict(perfect, confidence=0.9)
    if score(json.dumps(extra), truth)["schema_1"] != 0:
        problems.append("invented key did not lose the schema check")

    if problems:
        for problem in problems:
            print("FAIL", problem)
        return 1
    print("selftest ok: generator, 6 SEV1 incidents, 10/10 perfect, 3/10 stale")
    return 0


def main(argv: list[str]) -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--base-url", default="")
    ap.add_argument("--api-key-env", default="BENCH_API_KEY",
                    help="name of the environment variable holding the key")
    ap.add_argument("--model", default="")
    ap.add_argument("--depths", default="16000,48000,96000")
    ap.add_argument("--seeds", type=int, default=2)
    ap.add_argument("--incidents", type=int, default=6,
                    help="SEV1_ROLLBACK items the ruler checks must enumerate exactly")
    ap.add_argument("--seed-base", type=int, default=0,
                    help="first seed; raise it on a re-run so no prompt is re-served "
                         "from a warm KV prefix cache")
    ap.add_argument("--reasoning-effort", default=None)
    ap.add_argument("--max-tokens", type=int, default=4096)
    ap.add_argument("--timeout", type=float, default=600.0)
    ap.add_argument("--tolerance", type=float, default=0.05,
                    help="accepted deviation of prompt_tokens from a depth target")
    ap.add_argument("--out", default="context_rot.jsonl")
    ap.add_argument("--calibrate-only", action="store_true")
    ap.add_argument("--selftest", action="store_true",
                    help="offline check: generator, truth recovery and scorer, no network")
    args = ap.parse_args(argv)

    if args.selftest:
        return selftest()

    if not args.base_url or not args.model:
        print("error: --base-url and --model are required", file=sys.stderr)
        return 2
    api_key = os.environ.get(args.api_key_env, "")
    if not api_key:
        print(f"error: environment variable {args.api_key_env} is empty",
              file=sys.stderr)
        return 2

    depths = parse_depths(args.depths)
    client = Client(args.base_url, api_key, args.timeout)
    ratio, overhead = calibrate(client, args.model, args.max_tokens,
                                args.reasoning_effort)
    print(f"[{args.model}] chars/token={ratio:.3f} overhead_tokens={overhead}",
          flush=True)
    if args.calibrate_only:
        return 0

    out_dir = os.path.dirname(os.path.abspath(args.out))
    os.makedirs(out_dir, exist_ok=True)
    with open(args.out, "a", encoding="utf-8") as sink:
        for depth in depths:
            for offset in range(args.seeds):
                seed = args.seed_base + offset
                try:
                    rec = request_at_depth(
                        client, args.model, depth, seed, ratio, overhead,
                        args.max_tokens, args.reasoning_effort, args.tolerance,
                        args.incidents)
                except (urllib.error.URLError, OSError, TimeoutError) as exc:
                    rec = {"error": f"{type(exc).__name__}: {exc}"}
                rec.update({
                    "model": args.model,
                    "target_depth": depth,
                    "seed": seed,
                    "seed_base": args.seed_base,
                    "incidents": args.incidents,
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                })
                sink.write(json.dumps(rec) + "\n")
                sink.flush()
                summary = (f"[{args.model}] {depth} seed={seed} "
                           f"ptok={rec.get('prompt_tokens')} "
                           f"err={rec.get('depth_error_pct')}% "
                           f"score={rec.get('score_total')}/10 "
                           f"ttft={rec.get('ttft_s')} "
                           f"dec={rec.get('decode_tok_s')} "
                           f"fr={rec.get('finish_reason')} "
                           f"failed={rec.get('failed_checks')} "
                           f"{rec.get('error', '')}")
                print(summary, flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
