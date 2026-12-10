import assert from "node:assert/strict";
import { describe, it } from "node:test";

import type {
  AgentSettledEvent,
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  SessionBeforeSwitchEvent,
  SessionCompactEvent,
  SessionCompactFailedEvent,
} from "@earendil-works/pi-coding-agent";

import optimalCompaction, { COMMAND_NAME, createController } from "../extensions/optimal-compaction.ts";

type Handler = (event: unknown, ctx: unknown) => unknown;

interface FakePi {
  api: ExtensionAPI;
  handlers: Map<string, Handler>;
  commands: Map<string, { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }>;
  registeredEvents(): string[];
}

function createFakePi(): FakePi {
  const handlers = new Map<string, Handler>();
  const commands = new Map<
    string,
    { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }
  >();

  const api = {
    on(event: string, handler: Handler) {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    registerCommand(name: string, options: { description?: string; handler: (args: string, ctx: unknown) => Promise<void> }) {
      commands.set(name, options);
    },
  } as unknown as ExtensionAPI;

  return {
    api,
    handlers,
    commands,
    registeredEvents: () => [...handlers.keys()],
  };
}

interface ContextOptions {
  tokens?: number | null;
  contextWindow?: number;
  maxTokens?: number | null;
  leafId?: string | null;
  isIdle?: boolean;
  hasUI?: boolean;
}

interface FakeContext {
  ctx: ExtensionContext;
  compactCalls: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (error: Error) => void;
  }[];
  notifications: { message: string; type?: string }[];
}

function createFakeContext(options: ContextOptions = {}): FakeContext {
  const {
    tokens = 100_000,
    contextWindow = 200_000,
    maxTokens = 8_192,
    leafId = "leaf-1",
    isIdle = true,
    hasUI = true,
  } = options;

  const compactCalls: FakeContext["compactCalls"] = [];
  const notifications: FakeContext["notifications"] = [];

  const ctx = {
    ui: {
      notify(message: string, type?: "info" | "warning" | "error") {
        notifications.push({ message, type });
      },
    },
    mode: "tui",
    hasUI,
    cwd: "/work",
    sessionManager: { getLeafId: () => leafId },
    model: maxTokens === null ? undefined : { maxTokens },
    isIdle: () => isIdle,
    isProjectTrusted: () => true,
    getContextUsage: () => ({
      tokens,
      contextWindow,
      percent: tokens === null ? null : (tokens / contextWindow) * 100,
    }),
    compact: (compactOptions: FakeContext["compactCalls"][number] = {}) => {
      compactCalls.push(compactOptions);
    },
    getSystemPrompt: () => "",
    abort: () => {},
    hasPendingMessages: () => false,
    shutdown: () => {},
    signal: undefined,
    scopedModels: [],
    modelRegistry: {},
  } as unknown as ExtensionContext;

  return { ctx, compactCalls, notifications };
}

function settled(aborted = false): AgentSettledEvent {
  return { type: "agent_settled", aborted } as AgentSettledEvent;
}

function compacted(entryId = "compact-1"): SessionCompactEvent {
  return {
    type: "session_compact",
    compactionEntry: { id: entryId },
    fromExtension: false,
    reason: "threshold",
    willRetry: false,
  } as unknown as SessionCompactEvent;
}

function failed(): SessionCompactFailedEvent {
  return {
    type: "session_compact_failed",
    reason: "threshold",
    aborted: false,
    willRetry: false,
    fromExtension: false,
  } as unknown as SessionCompactFailedEvent;
}

function switched(): SessionBeforeSwitchEvent {
  return { type: "session_before_switch", reason: "resume" } as SessionBeforeSwitchEvent;
}

describe("extension wiring", () => {
  it("registers the settled hook and the command", () => {
    const fake = createFakePi();
    optimalCompaction(fake.api);

    assert.deepEqual(fake.registeredEvents().sort(), [
      "agent_settled",
      "session_before_switch",
      "session_compact",
      "session_compact_failed",
    ]);
    assert.equal(fake.commands.has(COMMAND_NAME), true);
    assert.match(fake.commands.get(COMMAND_NAME)?.description ?? "", /threshold/i);
  });

  it("never listens on turn_end", () => {
    const fake = createFakePi();
    optimalCompaction(fake.api);
    assert.equal(fake.registeredEvents().includes("turn_end"), false);
  });
});

describe("agent_settled behaviour", () => {
  function setup(env: Record<string, string | undefined> = {}) {
    const fake = createFakePi();
    const controller = createController(fake.api, env);
    return { fake, controller };
  }

  it("does nothing below the threshold", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 129_999 });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 0);
  });

  it("compacts exactly once when the threshold is crossed", async () => {
    const { controller } = setup();
    const { ctx, compactCalls, notifications } = createFakeContext({ tokens: 130_000 });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 1);
    assert.equal(typeof compactCalls[0]?.onComplete, "function");
    assert.equal(typeof compactCalls[0]?.onError, "function");
    assert.match(notifications[0]?.message ?? "", /compacting/);
  });

  it("does not fire twice while the first compaction is in flight", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000 });

    await controller.handleSettled(settled(), ctx);
    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 1);
  });

  it("does not fire twice on the same leaf after completion", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000 });

    await controller.handleSettled(settled(), ctx);
    compactCalls[0]?.onComplete?.({});
    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 1);
  });

  it("fires again on a new leaf", async () => {
    const { controller } = setup();
    const first = createFakeContext({ tokens: 150_000, leafId: "leaf-1" });
    const second = createFakeContext({ tokens: 150_000, leafId: "leaf-2" });

    await controller.handleSettled(settled(), first.ctx);
    first.compactCalls[0]?.onComplete?.({});
    await controller.handleSettled(settled(), second.ctx);

    assert.equal(first.compactCalls.length, 1);
    assert.equal(second.compactCalls.length, 1);
  });

  it("stays quiet when usage tokens are unknown", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: null });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 0);
  });

  it("stays quiet while the agent is not idle", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 199_000, isIdle: false });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 0);
  });

  it("stays quiet on an aborted run", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 199_000 });

    await controller.handleSettled(settled(true), ctx);

    assert.equal(compactCalls.length, 0);
  });

  it("stays quiet when the policy is off", async () => {
    const { controller } = setup({ PI_OPTIMAL_COMPACTION: "off" });
    const { ctx, compactCalls } = createFakeContext({ tokens: 199_000 });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 0);
    assert.equal(controller.guard.enabled, false);
  });

  it("stays quiet when the window is unknown", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 199_000, contextWindow: 0 });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 0);
  });

  it("uses the environment override at startup", async () => {
    const { controller } = setup({ PI_OPTIMAL_COMPACTION_THRESHOLD: "60%" });
    const below = createFakeContext({ tokens: 119_999 });
    const above = createFakeContext({ tokens: 120_000 });

    await controller.handleSettled(settled(), below.ctx);
    await controller.handleSettled(settled(), above.ctx);

    assert.equal(below.compactCalls.length, 0);
    assert.equal(above.compactCalls.length, 1);
  });

  it("does not notify when no UI is available", async () => {
    const { controller } = setup();
    const { ctx, compactCalls, notifications } = createFakeContext({ tokens: 150_000, hasUI: false });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 1);
    assert.equal(notifications.length, 0);
  });

  it("still compacts when the model has no output limit", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000, maxTokens: null });

    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 1);
  });
});

describe("failure handling", () => {
  function setup(env: Record<string, string | undefined> = {}) {
    const fake = createFakePi();
    const controller = createController(fake.api, env);
    return { fake, controller };
  }

  it("releases the lock and notifies on onError", async () => {
    const { controller } = setup();
    const { ctx, compactCalls, notifications } = createFakeContext({ tokens: 150_000 });

    await controller.handleSettled(settled(), ctx);
    compactCalls[0]?.onError?.(new Error("provider exploded"));

    assert.equal(controller.guard.inFlight, false);
    assert.match(notifications.at(-1)?.message ?? "", /provider exploded/);
    assert.equal(notifications.at(-1)?.type, "error");
  });

  it("retries the same leaf after a failure", async () => {
    const { controller } = setup();
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000 });

    await controller.handleSettled(settled(), ctx);
    compactCalls[0]?.onError?.(new Error("boom"));
    await controller.handleSettled(settled(), ctx);

    assert.equal(compactCalls.length, 2);
  });

  it("releases the lock on session_compact_failed", async () => {
    const { controller } = setup();
    const { ctx } = createFakeContext({ tokens: 150_000 });

    await controller.handleSettled(settled(), ctx);
    assert.equal(controller.guard.inFlight, true);

    controller.handleCompactFailed(failed(), ctx);

    assert.equal(controller.guard.inFlight, false);
  });

  it("releases the lock when compact throws synchronously", async () => {
    const { controller } = setup();
    const { ctx, notifications } = createFakeContext({ tokens: 150_000 });
    (ctx as unknown as { compact: () => never }).compact = () => {
      throw new Error("sync failure");
    };

    await controller.handleSettled(settled(), ctx);

    assert.equal(controller.guard.inFlight, false);
    assert.match(notifications.at(-1)?.message ?? "", /sync failure/);
  });
});

describe("session events", () => {
  it("records the new leaf on session_compact", async () => {
    const fake = createFakePi();
    const controller = createController(fake.api, {});
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000, leafId: "leaf-1" });

    await controller.handleSettled(settled(), ctx);
    controller.handleCompact(compacted("compact-1"), ctx);

    assert.equal(controller.guard.lastCompactLeafId, "compact-1");
    assert.equal(controller.guard.inFlight, false);
    assert.equal(compactCalls.length, 1);
  });

  it("resets the guard on session switch", async () => {
    const fake = createFakePi();
    const controller = createController(fake.api, {});
    const { ctx, compactCalls } = createFakeContext({ tokens: 150_000, leafId: "leaf-1" });

    await controller.handleSettled(settled(), ctx);
    compactCalls[0]?.onComplete?.({});
    assert.equal(controller.guard.lastCompactLeafId, "leaf-1");

    controller.handleSwitch(switched(), ctx);

    assert.equal(controller.guard.lastCompactLeafId, null);
    assert.equal(controller.guard.inFlight, false);
  });
});

describe("/compact-policy", () => {
  function setup(env: Record<string, string | undefined> = {}) {
    const fake = createFakePi();
    const controller = createController(fake.api, env);
    return { fake, controller };
  }

  async function run(controller: ReturnType<typeof createController>, args: string, ctx: ExtensionContext) {
    await controller.handleCommand(args, ctx as ExtensionCommandContext);
  }

  it("reports status", async () => {
    const { controller } = setup();
    const { ctx, notifications } = createFakeContext({ tokens: 10_000, contextWindow: 200_000 });

    await run(controller, "status", ctx);

    assert.match(notifications[0]?.message ?? "", /130,000/);
    assert.match(notifications[0]?.message ?? "", /65\.0%/);
    assert.match(notifications[0]?.message ?? "", /curve/);
  });

  it("turns the policy off and on", async () => {
    const { controller } = setup();
    const { ctx, notifications } = createFakeContext({ contextWindow: 200_000 });

    await run(controller, "off", ctx);
    assert.equal(controller.guard.enabled, false);
    assert.match(notifications.at(-1)?.message ?? "", /off/);

    await run(controller, "on", ctx);
    assert.equal(controller.guard.enabled, true);
    assert.match(notifications.at(-1)?.message ?? "", /130,000/);
  });

  it("changes the threshold with a percentage", async () => {
    const { controller } = setup();
    const { ctx } = createFakeContext({ contextWindow: 200_000 });

    await run(controller, "60%", ctx);

    assert.equal(controller.guard.thresholdFor({ contextWindow: 200_000 }), 120_000);
    assert.equal(controller.guard.specSource, "session");
  });

  it("changes the threshold with a kilo suffix", async () => {
    const { controller } = setup();
    const { ctx } = createFakeContext({ contextWindow: 200_000 });
    const high = createFakeContext({ tokens: 100_000 });

    await run(controller, "500k", ctx);
    // Clamped to 200000 - (8192 + 12000).
    assert.equal(controller.guard.thresholdFor({ contextWindow: 200_000 }), 179_808);
    await controller.handleSettled(settled(), high.ctx);
    assert.equal(high.compactCalls.length, 0);

    const hot = createFakeContext({ tokens: 180_000 });
    await controller.handleSettled(settled(), hot.ctx);
    assert.equal(hot.compactCalls.length, 1);
  });

  it("changes the threshold with a plain token count", async () => {
    const { controller } = setup();
    const { ctx } = createFakeContext({ contextWindow: 1_000_000 });

    await run(controller, "380000", ctx);

    assert.equal(controller.guard.thresholdFor({ contextWindow: 1_000_000 }), 380_000);
  });

  it("resets to the curve", async () => {
    const { controller } = setup();
    const { ctx } = createFakeContext({ contextWindow: 200_000 });

    await run(controller, "60%", ctx);
    assert.equal(controller.guard.thresholdFor({ contextWindow: 200_000 }), 120_000);

    await run(controller, "reset", ctx);
    assert.equal(controller.guard.thresholdFor({ contextWindow: 200_000 }), 130_000);
    assert.equal(controller.guard.specSource, "curve");
  });

  it("rejects invalid input and keeps the current threshold", async () => {
    const { controller } = setup();
    const { ctx, notifications } = createFakeContext({ contextWindow: 200_000 });

    await run(controller, "nonsense", ctx);

    assert.equal(notifications.at(-1)?.type, "error");
    assert.match(notifications.at(-1)?.message ?? "", /invalid threshold/);
    assert.equal(controller.guard.thresholdFor({ contextWindow: 200_000 }), 130_000);
  });

  it("reports off in status after disabling", async () => {
    const { controller } = setup();
    const { ctx, notifications } = createFakeContext({ contextWindow: 200_000 });

    await run(controller, "off", ctx);
    await run(controller, "status", ctx);

    assert.match(notifications.at(-1)?.message ?? "", /optimal compaction: off/);
  });
});
