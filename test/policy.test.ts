import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  CURVE_ANCHORS,
  CompactionGuard,
  DEFAULT_MAX_TOKENS,
  LARGE_WINDOW_CEILING,
  MIN_THRESHOLD,
  NATIVE_RESERVE,
  SYSTEM_SAFETY,
  clampThreshold,
  computeThreshold,
  effectiveMaxTokens,
  idealThreshold,
  maxSafeThreshold,
  parseEnvConfig,
  parseThresholdSpec,
  reserveTokens,
  resolveThreshold,
} from "../src/policy.ts";

const WINDOWS = [
  32_000, 64_000, 128_000, 131_072, 200_000, 262_144, 400_000, 512_000, 1_000_000, 1_048_576, 2_000_000,
];

function thresholdFor(contextWindow: number, maxTokens = DEFAULT_MAX_TOKENS): number {
  const threshold = computeThreshold({ contextWindow, maxTokens });
  assert.ok(threshold !== undefined, `expected a threshold for ${contextWindow}`);
  return threshold;
}

describe("monotonic anchor curve", () => {
  it("hits every anchor point exactly", () => {
    for (const anchor of CURVE_ANCHORS) {
      if (anchor.window <= MIN_THRESHOLD) continue;
      assert.equal(idealThreshold({ contextWindow: anchor.window }), anchor.threshold);
    }
  });

  it("is strictly non-decreasing across every window size", () => {
    let previous = 0;
    const probes = [
      4_097, 8_192, 16_384, 32_000, 32_768, 63_999, 64_000, 64_001, 96_000, 128_000, 131_072,
      131_073, 160_000, 160_001, 199_999, 200_000, 200_001, 256_000, 262_144, 262_145, 320_000,
      320_001, 399_999, 400_000, 400_001, 511_999, 512_000, 512_001, 600_000, 750_000, 1_000_000,
      1_048_576, 2_000_000,
    ];
    for (const window of probes) {
      const threshold = idealThreshold({ contextWindow: window });
      assert.ok(threshold !== undefined, `expected threshold for ${window}`);
      assert.ok(
        threshold >= previous,
        `non-monotonic drop at ${window}: ${threshold} < ${previous}`,
      );
      previous = threshold;
    }
  });

  it("caps large and multi-million windows at the global ceiling", () => {
    assert.equal(idealThreshold({ contextWindow: 512_000 }), LARGE_WINDOW_CEILING);
    assert.equal(idealThreshold({ contextWindow: 1_000_000 }), LARGE_WINDOW_CEILING);
    assert.equal(idealThreshold({ contextWindow: 1_048_576 }), LARGE_WINDOW_CEILING);
    assert.equal(idealThreshold({ contextWindow: 2_000_000 }), LARGE_WINDOW_CEILING);
  });
});

describe("computed thresholds", () => {
  it("matches the published figures", () => {
    assert.equal(thresholdFor(64_000), 41_600);
    assert.equal(thresholdFor(128_000), 91_954);
    assert.equal(thresholdFor(131_072), 94_372);
    assert.equal(thresholdFor(200_000), 130_000);
    assert.equal(thresholdFor(262_144), 157_286);
    assert.equal(thresholdFor(400_000), 172_000);
    assert.equal(thresholdFor(512_000), 180_000);
    assert.equal(thresholdFor(1_000_000), 180_000);
    assert.equal(thresholdFor(1_048_576), 180_000);
    assert.equal(thresholdFor(2_000_000), 180_000);
  });

  it("keeps a 64K window on the 0.65 curve", () => {
    assert.equal(thresholdFor(64_000), 41_600);
  });

  it("falls back to the safety guard on small windows", () => {
    // 0.65 * 32000 = 20800 leaves only 11200 tokens, below the reserve.
    assert.equal(thresholdFor(32_000), 11_808);
    assert.equal(32_000 - thresholdFor(32_000), reserveTokens(DEFAULT_MAX_TOKENS));
  });

  it("never reaches Pi's native threshold", () => {
    for (const contextWindow of WINDOWS) {
      const threshold = thresholdFor(contextWindow);
      assert.ok(
        threshold < contextWindow - NATIVE_RESERVE,
        `${threshold} must be below ${contextWindow - NATIVE_RESERVE}`,
      );
    }
  });

  it("always leaves room for output plus the safety band", () => {
    for (const contextWindow of WINDOWS) {
      const threshold = thresholdFor(contextWindow);
      assert.ok(
        contextWindow - threshold >= DEFAULT_MAX_TOKENS + SYSTEM_SAFETY,
        `${contextWindow} leaves only ${contextWindow - threshold}`,
      );
    }
  });

  it("honours heterogeneous output limits", () => {
    for (const maxTokens of [1_024, 4_096, 8_192, 16_384, 32_768]) {
      for (const contextWindow of WINDOWS) {
        // Only combinations where the output limit can actually fit the window.
        if (maxTokens + SYSTEM_SAFETY > contextWindow - MIN_THRESHOLD) continue;
        const threshold = thresholdFor(contextWindow, maxTokens);
        assert.ok(
          threshold < contextWindow - NATIVE_RESERVE,
          `${contextWindow}/${maxTokens}: ${threshold} must be below ${contextWindow - NATIVE_RESERVE}`,
        );
        assert.ok(
          contextWindow - threshold >= maxTokens + SYSTEM_SAFETY,
          `${contextWindow}/${maxTokens} leaves only ${contextWindow - threshold}`,
        );
        assert.ok(threshold >= MIN_THRESHOLD);
      }
    }
  });

  it("stands down when the output limit cannot fit the window", () => {
    // A 32K window cannot reserve a 64K output limit; no threshold is honest.
    assert.equal(computeThreshold({ contextWindow: 32_000, maxTokens: 65_536 }), undefined);
    assert.equal(computeThreshold({ contextWindow: 200_000, maxTokens: 200_000 }), undefined);
    assert.equal(clampThreshold(1_000, { contextWindow: 32_000, maxTokens: 65_536 }), undefined);
  });

  it("does not raise the threshold for a tiny output limit", () => {
    // A model with a 1K output limit still keeps the 16384+1 native reserve.
    const threshold = thresholdFor(32_000, 1_024);
    assert.equal(threshold, 32_000 - (NATIVE_RESERVE + 1));
    assert.ok(threshold < 32_000 - NATIVE_RESERVE);
  });

  it("returns undefined for unusable windows", () => {
    assert.equal(computeThreshold({ contextWindow: 0 }), undefined);
    assert.equal(computeThreshold({ contextWindow: -1 }), undefined);
    assert.equal(computeThreshold({ contextWindow: Number.NaN }), undefined);
    assert.equal(computeThreshold({ contextWindow: Number.POSITIVE_INFINITY }), undefined);
    assert.equal(computeThreshold({ contextWindow: MIN_THRESHOLD }), undefined);
    assert.equal(computeThreshold({ contextWindow: 1_000 }), undefined);
  });

  it("ignores unusable output limits", () => {
    assert.equal(effectiveMaxTokens(null), DEFAULT_MAX_TOKENS);
    assert.equal(effectiveMaxTokens(undefined), DEFAULT_MAX_TOKENS);
    assert.equal(effectiveMaxTokens(0), DEFAULT_MAX_TOKENS);
    assert.equal(effectiveMaxTokens(-5), DEFAULT_MAX_TOKENS);
    assert.equal(effectiveMaxTokens(Number.NaN), DEFAULT_MAX_TOKENS);
    assert.equal(effectiveMaxTokens(4_096.9), 4_096);
  });

  it("exposes the raw safety bound", () => {
    const bound = maxSafeThreshold({ contextWindow: 131_072, maxTokens: 8_192 });
    assert.equal(bound, 131_072 - (8_192 + SYSTEM_SAFETY));
    assert.equal(maxSafeThreshold({ contextWindow: Number.NaN }), undefined);
  });
});

describe("parseThresholdSpec", () => {
  it("parses the control words", () => {
    assert.deepEqual(parseThresholdSpec("off"), { kind: "off" });
    assert.deepEqual(parseThresholdSpec("on"), { kind: "on" });
    assert.deepEqual(parseThresholdSpec("reset"), { kind: "reset" });
    assert.deepEqual(parseThresholdSpec("status"), { kind: "status" });
  });

  it("ignores case and padding", () => {
    assert.deepEqual(parseThresholdSpec("  OFF "), { kind: "off" });
    assert.deepEqual(parseThresholdSpec("Status"), { kind: "status" });
    assert.deepEqual(parseThresholdSpec(" 65% ", 100_000), { kind: "tokens", tokens: 65_000 });
  });

  it("resolves percentages against a window when one is given", () => {
    assert.deepEqual(parseThresholdSpec("60%", 131_072), { kind: "tokens", tokens: 78_643 });
    assert.deepEqual(parseThresholdSpec("100%", 200_000), { kind: "tokens", tokens: 200_000 });
    assert.deepEqual(parseThresholdSpec("50%"), { kind: "percent", percent: 50 });
  });

  it("parses kilo suffixes and plain integers", () => {
    assert.deepEqual(parseThresholdSpec("95k"), { kind: "tokens", tokens: 95_000 });
    assert.deepEqual(parseThresholdSpec("500K"), { kind: "tokens", tokens: 500_000 });
    assert.deepEqual(parseThresholdSpec("1.5k"), { kind: "tokens", tokens: 1_500 });
    assert.deepEqual(parseThresholdSpec("380000"), { kind: "tokens", tokens: 380_000 });
  });

  it("rejects invalid input", () => {
    for (const input of ["", "   ", "abc", "0%", "101%", "-5", "0", "95kb", "1e5", "50%%", "k"]) {
      const parsed = parseThresholdSpec(input);
      assert.equal(parsed.kind, "invalid", `${input} should be invalid`);
    }
  });

  it("explains why input is invalid", () => {
    const parsed = parseThresholdSpec("");
    assert.equal(parsed.kind, "invalid");
    if (parsed.kind === "invalid") {
      assert.match(parsed.reason, /empty/);
    }
  });
});

describe("resolveThreshold", () => {
  const context = { contextWindow: 200_000, maxTokens: 8_192 };

  it("falls back to the curve without a spec", () => {
    assert.equal(resolveThreshold(context), 130_000);
    assert.equal(resolveThreshold(context, null), 130_000);
    assert.equal(resolveThreshold(context, { kind: "reset" }), 130_000);
    assert.equal(resolveThreshold(context, { kind: "on" }), 130_000);
    assert.equal(resolveThreshold(context, { kind: "status" }), 130_000);
  });

  it("returns undefined when off", () => {
    assert.equal(resolveThreshold(context, { kind: "off" }), undefined);
  });

  it("applies token overrides", () => {
    assert.equal(resolveThreshold(context, { kind: "tokens", tokens: 90_000 }), 90_000);
  });

  it("applies symbolic percentage overrides", () => {
    assert.equal(resolveThreshold(context, { kind: "percent", percent: 60 }), 120_000);
  });

  it("clamps overrides with the output-safety guard", () => {
    // 200000 - (8192 + 12000) = 179808
    assert.equal(resolveThreshold(context, { kind: "tokens", tokens: 999_999 }), 179_808);
    assert.equal(resolveThreshold(context, { kind: "tokens", tokens: 199_999 }), 179_808);
    assert.equal(resolveThreshold(context, { kind: "percent", percent: 99 }), 179_808);
  });

  it("floors tiny overrides", () => {
    assert.equal(resolveThreshold(context, { kind: "tokens", tokens: 10 }), MIN_THRESHOLD);
    assert.equal(clampThreshold(1, context), MIN_THRESHOLD);
  });
});

describe("parseEnvConfig", () => {
  it("is enabled by default", () => {
    const config = parseEnvConfig({});
    assert.equal(config.enabled, true);
    assert.equal(config.spec, null);
  });

  it("reads the disable switch", () => {
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION: "off" }).enabled, false);
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION: "OFF" }).enabled, false);
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION: "0" }).enabled, false);
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION: "false" }).enabled, false);
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION: "on" }).enabled, true);
  });

  it("reads a threshold override", () => {
    assert.deepEqual(parseEnvConfig({ PI_OPTIMAL_COMPACTION_THRESHOLD: "60%" }).spec, {
      kind: "percent",
      percent: 60,
    });
    assert.deepEqual(parseEnvConfig({ PI_OPTIMAL_COMPACTION_THRESHOLD: "90k" }).spec, {
      kind: "tokens",
      tokens: 90_000,
    });
    assert.deepEqual(parseEnvConfig({ PI_OPTIMAL_COMPACTION_THRESHOLD: "350000" }).spec, {
      kind: "tokens",
      tokens: 350_000,
    });
  });

  it("ignores an unparsable threshold instead of failing", () => {
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION_THRESHOLD: "nonsense" }).spec, null);
    assert.equal(parseEnvConfig({ PI_OPTIMAL_COMPACTION_THRESHOLD: "  " }).spec, null);
  });
});

describe("CompactionGuard", () => {
  const base = {
    tokens: 200_000,
    contextWindow: 200_000,
    maxTokens: 8_192,
    leafId: "leaf-1",
    aborted: false,
    isIdle: true,
  };

  it("triggers above the threshold", () => {
    const guard = new CompactionGuard();
    const decision = guard.evaluate({ ...base, tokens: 130_000 });
    assert.equal(decision.compact, true);
    if (decision.compact) {
      assert.equal(decision.threshold, 130_000);
      assert.equal(decision.tokens, 130_000);
    }
  });

  it("stays quiet below the threshold", () => {
    const guard = new CompactionGuard();
    const decision = guard.evaluate({ ...base, tokens: 129_999 });
    assert.equal(decision.compact, false);
    if (!decision.compact) assert.equal(decision.reason, "below-threshold");
  });

  it("stays quiet on unknown usage", () => {
    const guard = new CompactionGuard();
    const decision = guard.evaluate({ ...base, tokens: null });
    assert.equal(decision.compact, false);
    if (!decision.compact) assert.equal(decision.reason, "unknown-usage");
  });

  it("stays quiet when disabled", () => {
    const guard = new CompactionGuard({ enabled: false });
    const decision = guard.evaluate(base);
    assert.equal(decision.compact, false);
    if (!decision.compact) assert.equal(decision.reason, "disabled");
    assert.equal(guard.thresholdFor({ contextWindow: 200_000 }), undefined);
  });

  it("stays quiet while in flight", () => {
    const guard = new CompactionGuard();
    guard.beginFlight();
    const decision = guard.evaluate(base);
    assert.equal(decision.compact, false);
    if (!decision.compact) assert.equal(decision.reason, "in-flight");
  });

  it("stays quiet on aborted runs and while streaming", () => {
    const guard = new CompactionGuard();
    const aborted = guard.evaluate({ ...base, aborted: true });
    assert.equal(aborted.compact, false);
    if (!aborted.compact) assert.equal(aborted.reason, "aborted");

    const streaming = guard.evaluate({ ...base, isIdle: false });
    assert.equal(streaming.compact, false);
    if (!streaming.compact) assert.equal(streaming.reason, "not-idle");
  });

  it("never compacts the same leaf twice", () => {
    const guard = new CompactionGuard();
    guard.markCompacted("leaf-1");

    const repeat = guard.evaluate(base);
    assert.equal(repeat.compact, false);
    if (!repeat.compact) assert.equal(repeat.reason, "already-compacted");

    const moved = guard.evaluate({ ...base, leafId: "leaf-2" });
    assert.equal(moved.compact, true);
  });

  it("ignores a null leaf for deduplication purposes", () => {
    const guard = new CompactionGuard();
    guard.markCompacted(null);
    assert.equal(guard.evaluate({ ...base, leafId: null }).compact, true);
  });

  it("releases the lock on failure without blocking the same leaf", () => {
    const guard = new CompactionGuard();
    guard.beginFlight();
    guard.endFlight();
    assert.equal(guard.evaluate(base).compact, true);
  });

  it("resets leaf and flight state", () => {
    const guard = new CompactionGuard();
    guard.markCompacted("leaf-1");
    guard.recordCompactedTokens(50_000);
    guard.beginFlight();
    guard.reset();
    assert.equal(guard.lastCompactLeafId, null);
    assert.equal(guard.compactedTokens, null);
    assert.equal(guard.inFlight, false);
    assert.equal(guard.evaluate(base).compact, true);
  });

  it("requires a reserve band of growth after a compaction", () => {
    // Mirrors an aggressive override: a 22,000 threshold on a 128K window whose
    // newest message is bigger than the threshold, so compaction leaves the
    // context above it.
    const guard = new CompactionGuard({ spec: { kind: "tokens", tokens: 22_000 } });
    const narrow = { ...base, contextWindow: 131_072, maxTokens: 16_384 };
    guard.markCompacted("compact-1");
    guard.recordCompactedTokens(23_928);

    // 16,384 output limit + 12,000 safety keeps a 28,384 token band free.
    const barelyGrown = guard.evaluate({ ...narrow, leafId: "leaf-2", tokens: 52_311 });
    assert.equal(barelyGrown.compact, false);
    if (!barelyGrown.compact) assert.equal(barelyGrown.reason, "insufficient-growth");

    const grown = guard.evaluate({ ...narrow, leafId: "leaf-3", tokens: 52_312 });
    assert.equal(grown.compact, true);
  });

  it("still compacts when the post-compaction size is unknown", () => {
    const guard = new CompactionGuard();
    guard.markCompacted("compact-1");
    guard.recordCompactedTokens(undefined);

    assert.equal(guard.compactedTokens, null);
    assert.equal(guard.evaluate({ ...base, leafId: "leaf-2", tokens: 130_000 }).compact, true);
  });

  it("ignores an unusable post-compaction size", () => {
    const guard = new CompactionGuard();
    guard.recordCompactedTokens(0);
    assert.equal(guard.compactedTokens, null);
    guard.recordCompactedTokens(Number.NaN);
    assert.equal(guard.compactedTokens, null);
  });

  it("tracks where the active spec came from", () => {
    const guard = new CompactionGuard({ spec: { kind: "tokens", tokens: 90_000 } });
    assert.equal(guard.specSource, "env");
    assert.equal(guard.thresholdFor({ contextWindow: 200_000 }), 90_000);

    guard.setSpec({ kind: "percent", percent: 60 });
    assert.equal(guard.specSource, "session");
    assert.equal(guard.thresholdFor({ contextWindow: 200_000 }), 120_000);

    guard.resetSpec();
    assert.equal(guard.specSource, "curve");
    assert.equal(guard.thresholdFor({ contextWindow: 200_000 }), 130_000);
  });

  it("reports an unavailable window instead of guessing", () => {
    const guard = new CompactionGuard();
    const decision = guard.evaluate({ ...base, contextWindow: 0 });
    assert.equal(decision.compact, false);
    if (!decision.compact) assert.equal(decision.reason, "unavailable-window");
  });
});
