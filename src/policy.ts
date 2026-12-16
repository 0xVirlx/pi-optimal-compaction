/**
 * Compaction threshold policy.
 *
 * Pi starts auto-compaction when the projected context exceeds
 * `contextWindow - reserveTokens`, with `reserveTokens` defaulting to 16384.
 * That fixed reserve is a poor fit for large windows: it fires at 87.5% of a
 * 128K window and at 98.4% of a 1M window, which is late enough that the
 * remaining headroom cannot absorb one more turn (assistant output, reasoning
 * tokens, tool results and the summary request itself) without truncation.
 *
 * This module is pure: no imports, no I/O, no host types. Everything the
 * extension needs is decided here so the behaviour can be tested exhaustively
 * without a running agent.
 */

/** Pi's own compaction reserve. Auto-compaction fires above `contextWindow - NATIVE_RESERVE`. */
export const NATIVE_RESERVE = 16_384;

/**
 * Fixed headroom kept free on top of the model's output limit. Covers the next
 * turn's system prompt, tool schemas and a slice of incoming tool results before
 * the following threshold check happens.
 */
export const SYSTEM_SAFETY = 12_000;

/** Lower bound for any tuned threshold. Below this a window is not worth tuning. */
export const MIN_THRESHOLD = 4_096;

/** Assumed output limit when the model does not report one. */
export const DEFAULT_MAX_TOKENS = 8_192;

/**
 * Hard ceiling for large and multi-million-token windows.
 *
 * Empirically anchored below the ~200K degradation cliff observed across
 * long-context benchmarks (Chroma Context Rot, RULER, NoLiMa, MRCR v2) and
 * measured 1M-window sweeps (where aggregation recall drops at 200K and
 * upstream KV/attention rot sets in around 204K).
 */
export const LARGE_WINDOW_CEILING = 180_000;

export interface ThresholdContext {
  /** Total context window of the active model, in tokens. */
  contextWindow: number;
  /** Output limit of the active model. Falls back to `DEFAULT_MAX_TOKENS`. */
  maxTokens?: number | null;
}

export interface CurveAnchor {
  /** Context window size in tokens. */
  readonly window: number;
  /** Target compaction threshold in tokens at this window size. */
  readonly threshold: number;
}

/**
 * Empirically anchored piecewise-linear curve.
 *
 * Quality degrades well before a window is full, and the degradation is
 * sublinear in window size: attention spreads thinner as prompts grow, so
 * larger windows earn diminishing marginal usable depth and saturate at
 * `LARGE_WINDOW_CEILING`.
 *
 * Piecewise-linear interpolation guarantees monotonicity: a larger window
 * never receives a lower threshold than a smaller window.
 */
export const CURVE_ANCHORS: readonly CurveAnchor[] = [
  { window: 0, threshold: 0 },
  { window: 64_000, threshold: 41_600 }, // 65.0%
  { window: 131_072, threshold: 94_372 }, // 72.0%
  { window: 200_000, threshold: 130_000 }, // 65.0%
  { window: 262_144, threshold: 157_286 }, // 60.0%
  { window: 400_000, threshold: 172_000 }, // 43.0%
  { window: 512_000, threshold: LARGE_WINDOW_CEILING }, // 35.2%
];

function isPositiveFinite(value: number | null | undefined): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Normalises a model output limit to a usable positive integer. */
export function effectiveMaxTokens(maxTokens?: number | null): number {
  if (!isPositiveFinite(maxTokens)) return DEFAULT_MAX_TOKENS;
  return Math.floor(maxTokens);
}

/**
 * Tokens that must stay free below the tuned threshold.
 *
 * The `NATIVE_RESERVE + 1` term keeps the tuned threshold strictly below Pi's
 * own trigger, so a model with a very small output limit still compacts earlier
 * than the built-in policy rather than at the same point.
 */
export function reserveTokens(maxTokens?: number | null): number {
  return Math.max(effectiveMaxTokens(maxTokens) + SYSTEM_SAFETY, NATIVE_RESERVE + 1);
}

/**
 * Highest threshold that still leaves the required headroom.
 *
 * This is the output-safety guard: it can never exceed Pi's native threshold,
 * and it never starves the next turn of room for thinking tokens plus the
 * summarisation request.
 */
export function maxSafeThreshold(context: ThresholdContext): number | undefined {
  if (!isPositiveFinite(context.contextWindow)) return undefined;
  return Math.floor(context.contextWindow) - reserveTokens(context.maxTokens);
}

/**
 * Unconstrained target threshold for a window, interpolated monotonically
 * across `CURVE_ANCHORS` and capped at `LARGE_WINDOW_CEILING`.
 */
export function idealThreshold(context: ThresholdContext): number | undefined {
  if (!isPositiveFinite(context.contextWindow)) return undefined;
  const window = Math.floor(context.contextWindow);
  if (window <= MIN_THRESHOLD) return undefined;

  for (let i = 1; i < CURVE_ANCHORS.length; i += 1) {
    const lo = CURVE_ANCHORS[i - 1]!;
    const hi = CURVE_ANCHORS[i]!;
    if (window <= hi.window) {
      const span = hi.window - lo.window;
      const delta = hi.threshold - lo.threshold;
      return Math.floor(lo.threshold + (delta * (window - lo.window)) / span);
    }
  }

  return LARGE_WINDOW_CEILING;
}

/**
 * Final threshold for a window: the tier target, clamped by the output-safety
 * guard.
 *
 * Returns `undefined` when no threshold can satisfy the guard, which happens
 * when a model declares an output limit too large for its own window. Standing
 * down is deliberate: Pi's native compaction still protects the session, and
 * firing a threshold that cannot leave room for the next turn only converts a
 * bad configuration into a truncated turn.
 */
export function computeThreshold(context: ThresholdContext): number | undefined {
  const ideal = idealThreshold(context);
  const safe = maxSafeThreshold(context);
  if (ideal === undefined || safe === undefined) return undefined;
  if (safe < MIN_THRESHOLD) return undefined;
  return Math.min(ideal, safe);
}

/** Clamps an explicitly requested token count with the same guards as the curve. */
export function clampThreshold(tokens: number, context: ThresholdContext): number | undefined {
  const safe = maxSafeThreshold(context);
  if (safe === undefined || safe < MIN_THRESHOLD) return undefined;
  const requested = Math.floor(tokens);
  if (!Number.isFinite(requested)) return undefined;
  return Math.max(MIN_THRESHOLD, Math.min(requested, safe));
}

/** A parsed `/compact-policy` argument or `PI_OPTIMAL_COMPACTION_THRESHOLD` value. */
export type ThresholdSpec =
  | { readonly kind: "off" }
  | { readonly kind: "on" }
  | { readonly kind: "reset" }
  | { readonly kind: "status" }
  | { readonly kind: "percent"; readonly percent: number }
  | { readonly kind: "tokens"; readonly tokens: number }
  | { readonly kind: "invalid"; readonly input: string; readonly reason: string };

const PERCENT_PATTERN = /^(\d+(?:\.\d+)?)%$/;
const KILO_PATTERN = /^(\d+(?:\.\d+)?)k$/;
const TOKENS_PATTERN = /^\d+$/;
const LITERAL_PATTERN = /^(off|on|reset|status)$/;

/**
 * Parses a threshold specification.
 *
 * Accepted forms: `off`, `on`, `reset`, `status`, `65%`, `95k`, `380000`
 * (and `1048576` style plain integers). Case and surrounding whitespace are
 * ignored.
 *
 * When `contextWindow` is supplied, a percentage is resolved immediately into a
 * concrete token count, which is what a live command wants. Without it, the
 * percentage stays symbolic so a startup-time environment override can follow
 * whichever model the session ends up using.
 */
export function parseThresholdSpec(spec: string, contextWindow?: number): ThresholdSpec {
  const input = spec.trim();
  if (input.length === 0) {
    return { kind: "invalid", input, reason: "empty specification" };
  }

  const normalised = input.toLowerCase();

  if (LITERAL_PATTERN.test(normalised)) {
    return { kind: normalised as "off" | "on" | "reset" | "status" };
  }

  const percentMatch = PERCENT_PATTERN.exec(normalised);
  if (percentMatch) {
    const percent = Number(percentMatch[1]);
    if (!Number.isFinite(percent) || percent <= 0 || percent > 100) {
      return { kind: "invalid", input, reason: "percentage must be greater than 0 and at most 100" };
    }
    if (isPositiveFinite(contextWindow)) {
      return { kind: "tokens", tokens: Math.floor((Math.floor(contextWindow) * percent) / 100) };
    }
    return { kind: "percent", percent };
  }

  const kiloMatch = KILO_PATTERN.exec(normalised);
  if (kiloMatch) {
    const thousands = Number(kiloMatch[1]);
    const tokens = Math.floor(thousands * 1_000);
    if (!Number.isFinite(tokens) || tokens <= 0) {
      return { kind: "invalid", input, reason: "token count must be a positive number" };
    }
    return { kind: "tokens", tokens };
  }

  if (TOKENS_PATTERN.test(normalised)) {
    const tokens = Number(normalised);
    if (!Number.isSafeInteger(tokens) || tokens <= 0) {
      return { kind: "invalid", input, reason: "token count must be a positive integer" };
    }
    return { kind: "tokens", tokens };
  }

  return { kind: "invalid", input, reason: "expected off, on, reset, status, <n>%, <n>k or <n>" };
}

/**
 * Resolves a spec into a threshold for the given window.
 *
 * Returns `undefined` when compaction should not be triggered, either because
 * the policy is off or because the window cannot be tuned.
 */
export function resolveThreshold(
  context: ThresholdContext,
  spec?: ThresholdSpec | null,
): number | undefined {
  if (!spec) return computeThreshold(context);

  switch (spec.kind) {
    case "off":
      return undefined;
    case "percent":
      return clampThreshold((Math.floor(context.contextWindow) * spec.percent) / 100, context);
    case "tokens":
      return clampThreshold(spec.tokens, context);
    case "on":
    case "reset":
    case "status":
    case "invalid":
      return computeThreshold(context);
  }
}

/** Startup configuration read from the environment. */
export interface PolicyConfig {
  readonly enabled: boolean;
  readonly spec: ThresholdSpec | null;
}

export const ENV_ENABLED = "PI_OPTIMAL_COMPACTION";
export const ENV_THRESHOLD = "PI_OPTIMAL_COMPACTION_THRESHOLD";

function parseBooleanSwitch(value: string | undefined): boolean {
  if (value === undefined) return true;
  const normalised = value.trim().toLowerCase();
  return !(normalised === "off" || normalised === "0" || normalised === "false");
}

/**
 * Reads the startup configuration from an environment map.
 *
 * `PI_OPTIMAL_COMPACTION=off` disables the policy at startup.
 * `PI_OPTIMAL_COMPACTION_THRESHOLD` pins a threshold; an unparsable value is
 * ignored rather than fatal, so a typo cannot disable compaction entirely.
 */
export function parseEnvConfig(env: Record<string, string | undefined>): PolicyConfig {
  const enabled = parseBooleanSwitch(env[ENV_ENABLED]);
  const raw = env[ENV_THRESHOLD];

  if (raw === undefined || raw.trim().length === 0) {
    return { enabled, spec: null };
  }

  const parsed = parseThresholdSpec(raw);
  if (parsed.kind === "invalid") {
    return { enabled, spec: null };
  }
  return { enabled, spec: parsed };
}

export type SkipReason =
  | "disabled"
  | "in-flight"
  | "aborted"
  | "not-idle"
  | "unknown-usage"
  | "unavailable-window"
  | "below-threshold"
  | "already-compacted"
  | "insufficient-growth";

export interface GuardInput {
  /** Estimated context tokens, or `null` when unknown (typically right after a compaction). */
  tokens: number | null;
  contextWindow: number;
  maxTokens?: number | null;
  /** Current session leaf. Used to avoid compacting the same position twice. */
  leafId: string | null;
  aborted: boolean;
  isIdle: boolean;
}

export type GuardDecision =
  | { readonly compact: true; readonly threshold: number; readonly tokens: number }
  | { readonly compact: false; readonly reason: SkipReason; readonly threshold?: number };

/** Where the active threshold came from, for `/compact-policy status`. */
export type SpecSource = "curve" | "env" | "session";

/**
 * Anti-loop state machine.
 *
 * Guards that matter in practice:
 * - never act on unknown usage (post-compaction reads are `null`),
 * - never act twice on the same leaf,
 * - never act while a compaction is already in flight,
 * - never act on an aborted or still-streaming run.
 */
export class CompactionGuard {
  #enabled: boolean;
  #inFlight = false;
  #lastCompactLeafId: string | null = null;
  #compactedTokens: number | null = null;
  #spec: ThresholdSpec | null;
  #specSource: SpecSource;

  constructor(options: { enabled?: boolean; spec?: ThresholdSpec | null } = {}) {
    this.#enabled = options.enabled ?? true;
    this.#spec = options.spec ?? null;
    this.#specSource = options.spec ? "env" : "curve";
  }

  get enabled(): boolean {
    return this.#enabled;
  }

  get inFlight(): boolean {
    return this.#inFlight;
  }

  get lastCompactLeafId(): string | null {
    return this.#lastCompactLeafId;
  }

  /** Context size right after the last successful compaction, when known. */
  get compactedTokens(): number | null {
    return this.#compactedTokens;
  }

  get spec(): ThresholdSpec | null {
    return this.#spec;
  }

  get specSource(): SpecSource {
    return this.#specSource;
  }

  /** Threshold for a window under the current spec, or `undefined` when off. */
  thresholdFor(context: ThresholdContext): number | undefined {
    if (!this.#enabled) return undefined;
    return resolveThreshold(context, this.#spec);
  }

  enable(): void {
    this.#enabled = true;
  }

  disable(): void {
    this.#enabled = false;
  }

  /** Installs a session override. */
  setSpec(spec: ThresholdSpec | null, source: SpecSource = "session"): void {
    this.#spec = spec;
    this.#specSource = spec ? source : "curve";
  }

  /** Drops the session override and returns to the tier curve. */
  resetSpec(): void {
    this.#spec = null;
    this.#specSource = "curve";
  }

  beginFlight(): void {
    this.#inFlight = true;
  }

  /** Releases the in-flight lock without recording a completed compaction. */
  endFlight(): void {
    this.#inFlight = false;
  }

  /** Records that the given leaf has been compacted, then releases the lock. */
  markCompacted(leafId: string | null): void {
    this.#lastCompactLeafId = leafId;
    this.#inFlight = false;
  }

  /**
   * Records the context size a successful compaction left behind.
   *
   * A compaction cannot free anything when the newest message is itself larger
   * than the threshold: the summary replaces older history only, so the retained
   * tail stays in context and the next `agent_settled` still sits above the
   * threshold. Without this baseline the extension would ask for another
   * compaction after every turn and never make progress.
   */
  recordCompactedTokens(tokens: number | null | undefined): void {
    this.#compactedTokens = isPositiveFinite(tokens) ? Math.floor(tokens) : null;
    this.#inFlight = false;
  }

  /** Clears the leaf, growth and in-flight guards. Used on session switches. */
  reset(): void {
    this.#lastCompactLeafId = null;
    this.#compactedTokens = null;
    this.#inFlight = false;
  }

  /** Full reset, including any session override. */
  resetAll(): void {
    this.reset();
    this.resetSpec();
  }

  evaluate(input: GuardInput): GuardDecision {
    if (!this.#enabled) return { compact: false, reason: "disabled" };
    if (this.#inFlight) return { compact: false, reason: "in-flight" };

    const threshold = resolveThreshold(
      { contextWindow: input.contextWindow, maxTokens: input.maxTokens },
      this.#spec,
    );
    if (threshold === undefined) {
      return { compact: false, reason: "unavailable-window" };
    }
    if (input.tokens === null) {
      return { compact: false, reason: "unknown-usage", threshold };
    }
    if (input.aborted) {
      return { compact: false, reason: "aborted", threshold };
    }
    if (!input.isIdle) {
      return { compact: false, reason: "not-idle", threshold };
    }
    if (input.tokens < threshold) {
      return { compact: false, reason: "below-threshold", threshold };
    }
    if (input.leafId !== null && input.leafId === this.#lastCompactLeafId) {
      return { compact: false, reason: "already-compacted", threshold };
    }
    // Require the context to grow by a full reserve band after a compaction.
    // Otherwise the compaction that just ran could not free a meaningful amount
    // of context (the retained tail dominates), and repeating it only burns a
    // summary request per turn.
    if (
      this.#compactedTokens !== null &&
      input.tokens < this.#compactedTokens + reserveTokens(input.maxTokens)
    ) {
      return { compact: false, reason: "insufficient-growth", threshold };
    }

    return { compact: true, threshold, tokens: input.tokens };
  }
}
