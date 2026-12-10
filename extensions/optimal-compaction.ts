/**
 * Proactive compaction for Pi.
 *
 * Pi compacts when the projected context crosses `contextWindow - 16384`, which
 * is too late for large windows and for reasoning models. This extension watches
 * `agent_settled` — after a run has fully settled, never mid-turn — and asks Pi
 * to compact once the context crosses a window-aware threshold.
 *
 * The threshold, the guards and the override parsing all live in
 * `../src/policy.ts` so they can be tested without a running agent.
 */

import type {
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionBeforeSwitchEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";

import {
  type PolicyConfig,
  type ThresholdSpec,
  CompactionGuard,
  parseEnvConfig,
  parseThresholdSpec,
  resolveThreshold,
} from "../src/policy.ts";

export const COMMAND_NAME = "compact-policy";

const USAGE = "usage: /compact-policy status | on | off | reset | <n>% | <n>k | <tokens>";

function formatTokens(value: number): string {
  return value.toLocaleString("en-US");
}

export interface Controller {
  readonly guard: CompactionGuard;
  readonly config: PolicyConfig;
  handleSettled(event: AgentSettledEvent, ctx: ExtensionContext): Promise<void>;
  handleCompact(event: SessionCompactEvent, ctx: ExtensionContext): void;
  handleCompactFailed(event: SessionCompactFailedEvent, ctx: ExtensionContext): void;
  handleSwitch(event: SessionBeforeSwitchEvent, ctx: ExtensionContext): void;
  handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void>;
  /** Exposed for diagnostics and tests. */
  formatStatus(ctx: ExtensionContext): string;
}

/**
 * Builds the extension controller.
 *
 * `env` is injectable so startup behaviour can be tested without mutating the
 * real process environment.
 */
export function createController(
  pi: ExtensionAPI,
  env: Record<string, string | undefined> = process.env,
): Controller {
  const config = parseEnvConfig(env);
  const guard = new CompactionGuard({ enabled: config.enabled, spec: config.spec });

  pi.on("agent_settled", handleSettled);
  pi.on("session_compact", handleCompact);
  pi.on("session_compact_failed", handleCompactFailed);
  pi.on("session_before_switch", handleSwitch);
  pi.registerCommand(COMMAND_NAME, {
    description: "Show or change the proactive compaction threshold",
    handler: handleCommand,
  });

  function usageOf(ctx: ExtensionContext) {
    const usage = ctx.getContextUsage();
    return {
      tokens: usage?.tokens ?? null,
      contextWindow: usage?.contextWindow ?? 0,
    };
  }

  function formatStatus(ctx: ExtensionContext): string {
    const usage = usageOf(ctx);
    if (!guard.enabled) return "optimal compaction: off";

    const threshold = guard.thresholdFor({
      contextWindow: usage.contextWindow,
      maxTokens: ctx.model?.maxTokens,
    });
    if (threshold === undefined) {
      return `optimal compaction: on, no threshold for a ${formatTokens(usage.contextWindow)} token window`;
    }

    const percent = usage.contextWindow > 0 ? ((threshold / usage.contextWindow) * 100).toFixed(1) : "?";
    const current = usage.tokens === null ? "unknown" : formatTokens(usage.tokens);

    return [
      `optimal compaction: on (${guard.specSource})`,
      `threshold ${formatTokens(threshold)} of ${formatTokens(usage.contextWindow)} (${percent}%)`,
      `context now ${current}`,
    ].join(", ");
  }

  async function handleSettled(event: AgentSettledEvent, ctx: ExtensionContext): Promise<void> {
    const usage = usageOf(ctx);

    const decision = guard.evaluate({
      tokens: usage.tokens,
      contextWindow: usage.contextWindow,
      maxTokens: ctx.model?.maxTokens,
      leafId: ctx.sessionManager.getLeafId(),
      aborted: event.aborted,
      isIdle: ctx.isIdle(),
    });

    if (!decision.compact) return;

    guard.beginFlight();

    if (ctx.hasUI) {
      ctx.ui.notify(
        `Context ${formatTokens(decision.tokens)} past ${formatTokens(decision.threshold)}; compacting`,
        "info",
      );
    }

    // `ctx.compact()` is fire-and-forget in Pi, so the promise it starts would
    // outlive this handler. Pi awaits handler promises before it emits
    // `agent_settled`, so holding it here means the compaction finishes before
    // Pi reports the run as settled: in `print`/`json` mode Pi no longer exits
    // mid-compaction, and a client that prompts on `agent_settled` never hits
    // "Cannot submit a prompt while compaction is in progress".
    await new Promise<void>((resolve) => {
      const fail = (message: string) => {
        guard.endFlight();
        if (ctx.hasUI) {
          ctx.ui.notify(`Compaction failed: ${message}`, "error");
        }
        resolve();
      };

      try {
        ctx.compact({
          onComplete: (result) => {
            // Never record the leaf here: `session_compact` has already recorded
            // the compaction entry, and the pre-compaction leaf is stale by now.
            guard.recordCompactedTokens(result?.estimatedTokensAfter);
            resolve();
          },
          onError: (error: Error) => {
            fail(error.message);
          },
        });
      } catch (error) {
        fail(error instanceof Error ? error.message : String(error));
      }
    });
  }

  function handleCompact(event: SessionCompactEvent, _ctx: ExtensionContext): void {
    // The compaction entry becomes the new leaf; recording it keeps the
    // same-position guard accurate after the session moves forward.
    guard.markCompacted(event.compactionEntry.id);
  }

  function handleCompactFailed(_event: SessionCompactFailedEvent, _ctx: ExtensionContext): void {
    // A failed or aborted compaction must not block the next attempt.
    guard.endFlight();
  }

  function handleSwitch(_event: SessionBeforeSwitchEvent, _ctx: ExtensionContext): void {
    guard.reset();
  }

  async function handleCommand(args: string, ctx: ExtensionCommandContext): Promise<void> {
    const usage = usageOf(ctx);
    const spec: ThresholdSpec = parseThresholdSpec(args, usage.contextWindow);

    switch (spec.kind) {
      case "status": {
        ctx.ui.notify(formatStatus(ctx), "info");
        return;
      }
      case "off": {
        guard.disable();
        ctx.ui.notify("optimal compaction: off", "info");
        return;
      }
      case "on": {
        guard.enable();
        ctx.ui.notify(formatStatus(ctx), "info");
        return;
      }
      case "reset": {
        guard.resetSpec();
        ctx.ui.notify(formatStatus(ctx), "info");
        return;
      }
      case "invalid": {
        ctx.ui.notify(`invalid threshold (${spec.reason}). ${USAGE}`, "error");
        return;
      }
      case "percent":
      case "tokens": {
        const threshold = resolveThreshold(
          { contextWindow: usage.contextWindow, maxTokens: ctx.model?.maxTokens },
          spec,
        );
        if (threshold === undefined) {
          ctx.ui.notify("cannot set a threshold: unknown context window", "error");
          return;
        }
        guard.setSpec(spec, "session");
        ctx.ui.notify(formatStatus(ctx), "info");
        return;
      }
    }
  }

  return {
    guard,
    config,
    handleSettled,
    handleCompact,
    handleCompactFailed,
    handleSwitch,
    handleCommand,
    formatStatus,
  };
}

export default function optimalCompaction(pi: ExtensionAPI): void {
  createController(pi);
}
