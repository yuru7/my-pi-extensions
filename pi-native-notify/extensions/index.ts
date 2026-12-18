import type { EntryRenderer, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import {
  loadConfig,
  parseThresholdInput,
  updateConfig,
  type ConfigPatch,
  type NotifyConfig,
} from "./config.ts";
import { createFocusTracker, type FocusTracker } from "./focus.ts";
import {
  formatNotificationMessage,
  formatPromptNotificationMessage,
  NOTIFICATION_TITLE,
  notify,
  PROMPT_NOTIFICATION_TITLE,
  shouldNotify,
} from "./notifier.ts";
import {
  formatNotifyTestReport,
  NOTIFY_TEST_ENTRY_TYPE,
  runNotifyTest,
  type NotifyTestResult,
} from "./notify-test.ts";

interface NotifyTestEntryData {
  lines: string[];
}

export interface NotifyRuntime {
  capturePrompt: (prompt: string) => void;
  markStart: () => void;
  onSettled: () => Promise<boolean>;
  onPromptStart: (title?: string) => Promise<boolean>;
}

export interface NotifyContext {
  event: "done" | "waiting";
  prompt?: string;
  promptTitle?: string;
  cwd?: string;
}

export interface NotifyRuntimeDeps {
  now?: () => number;
  getConfig: () => NotifyConfig;
  notify?: (
    title: string,
    message: string,
    config: NotifyConfig,
    context?: NotifyContext,
  ) => Promise<void>;
  getCwd?: () => string;
  isUnfocused?: () => boolean;
}

export interface NotifyExtensionDeps {
  configPath?: string;
  focusTracker?: FocusTracker;
  runNotifyTest?: (config: NotifyConfig) => Promise<NotifyTestResult>;
}

function isNotifyTestEntryData(data: unknown): data is NotifyTestEntryData {
  return (
    typeof data === "object" &&
    data !== null &&
    "lines" in data &&
    Array.isArray(data.lines) &&
    data.lines.every((line) => typeof line === "string")
  );
}

const renderNotifyTestEntry: EntryRenderer = (entry, _options, theme) => {
  const lines = isNotifyTestEntryData(entry.data) ? entry.data.lines : [];
  const box = new Box(1, 1, (text) => theme.bg("customMessageBg", text));
  for (const [index, line] of lines.entries()) {
    const styled = index === 0 ? theme.bold(theme.fg("accent", line)) : line;
    box.addChild(new Text(styled, 0, 0));
  }
  return box;
};

export function createNotifyRuntime(deps: NotifyRuntimeDeps): NotifyRuntime {
  let runStartedAt: number | null = null;
  let prompt: string | null = null;
  const now = deps.now ?? Date.now;
  const isUnfocused = deps.isUnfocused ?? (() => false);
  const send =
    deps.notify ??
    (async (title, message, config, context) => {
      await notify(
        {
          title,
          message,
          event: context?.event,
          prompt: context?.prompt,
          promptTitle: context?.promptTitle,
          cwd: context?.cwd,
        },
        config,
      );
    });

  return {
    capturePrompt(nextPrompt) {
      if (prompt === null) {
        prompt = nextPrompt;
      }
    },
    markStart() {
      if (runStartedAt === null) {
        runStartedAt = now();
      }
    },
    async onSettled() {
      const startedAt = runStartedAt;
      const capturedPrompt = prompt;
      runStartedAt = null;
      prompt = null;

      if (startedAt === null) {
        return false;
      }

      const elapsedSeconds = (now() - startedAt) / 1000;
      const config = deps.getConfig();
      if (
        !shouldNotify(
          elapsedSeconds,
          config.thresholdSeconds,
          isUnfocused(),
        )
      ) {
        return false;
      }

      try {
        await send(
          NOTIFICATION_TITLE,
          formatNotificationMessage(capturedPrompt ?? ""),
          config,
          {
            event: "done",
            prompt: capturedPrompt ?? "",
            cwd: deps.getCwd?.(),
          },
        );
      } catch {
        // 通知失敗で Agent 処理を失敗させない
      }
      return true;
    },
    async onPromptStart(title) {
      if (!isUnfocused()) {
        return false;
      }

      try {
        await send(
          PROMPT_NOTIFICATION_TITLE,
          formatPromptNotificationMessage(title),
          deps.getConfig(),
          {
            event: "waiting",
            promptTitle: title ?? "",
            cwd: deps.getCwd?.(),
          },
        );
      } catch {
        // 通知失敗で Agent 処理を失敗させない
      }
      return true;
    },
  };
}

export default function (pi: ExtensionAPI, deps: NotifyExtensionDeps = {}) {
  const state = {
    cwd: process.cwd(),
  };
  const focus = deps.focusTracker ?? createFocusTracker();

  const runtime = createNotifyRuntime({
    getConfig: () => loadConfig(deps.configPath),
    getCwd: () => state.cwd,
    isUnfocused: () => focus.isUnfocused(),
  });

  pi.on("session_start", async (_event, ctx) => {
    if (ctx.cwd) {
      state.cwd = ctx.cwd;
    }
    if (ctx.hasUI) {
      focus.attach();
    }
  });

  pi.on("session_shutdown", async () => {
    focus.detach();
  });

  pi.on("before_agent_start", async (event) => {
    runtime.capturePrompt(event.prompt);
  });

  pi.on("agent_start", async () => {
    runtime.markStart();
  });

  pi.on("agent_settled", async () => {
    try {
      await runtime.onSettled();
    } catch {
      // 通知処理の例外を Pi のイベントループへ漏らさない
    }
  });

  pi.on("ui_prompt_start", async (event) => {
    try {
      await runtime.onPromptStart(event.title);
    } catch {
      // 通知処理の例外を Pi のイベントループへ漏らさない
    }
  });

  const runTest = deps.runNotifyTest ?? runNotifyTest;

  pi.registerEntryRenderer(NOTIFY_TEST_ENTRY_TYPE, renderNotifyTestEntry);

  pi.registerCommand("notify-test", {
    description: "Send a test notification and show detection details",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        return;
      }

      try {
        const result = await runTest(loadConfig(deps.configPath));
        pi.appendEntry(NOTIFY_TEST_ENTRY_TYPE, {
          lines: formatNotifyTestReport(result),
        } satisfies NotifyTestEntryData);
        if (result.sent) {
          ctx.ui.notify(
            result.backend === "bell"
              ? "Test BEL sent. Check your terminal's bell settings if nothing happened."
              : "Test notification sent. Check the OS notification.",
            "info",
          );
          return;
        }
        if (result.error) {
          ctx.ui.notify(result.error, "error");
          return;
        }
        ctx.ui.notify(
          result.backend === "bell"
            ? "Test BEL skipped: standard output is not a terminal."
            : "No notification backend for this platform.",
          "warning",
        );
      } catch {
        ctx.ui.notify("Notification test failed.", "error");
      }
    },
  });

  pi.registerCommand("notify-settings", {
    description: "Set the notification method or threshold",
    handler: async (_args, ctx) => {
      if (!ctx.hasUI) {
        return;
      }

      const currentConfig = loadConfig(deps.configPath);
      const { thresholdSeconds, notificationMode = "native" } = currentConfig;
      const native = "OS notification";
      const bell = "Terminal bell (BEL)";
      const currentMode = notificationMode === "bell" ? bell : native;
      const methodOption = `Notification method (${currentMode})`;
      const thresholdOption = `Threshold (${thresholdSeconds}s)`;
      const setting = await ctx.ui.select("Notify Settings", [
        methodOption,
        thresholdOption,
      ]);

      let patch: ConfigPatch = {};
      let confirmation: string;
      if (setting === methodOption) {
        const method = await ctx.ui.select(
          `Notification method (current: ${currentMode})`,
          [native, bell],
        );
        if (method !== native && method !== bell) {
          return;
        }
        patch = { notificationMode: method === bell ? "bell" : "native" };
        confirmation = `Notification method set to ${method}.`;
      } else if (setting === thresholdOption) {
        const input = await ctx.ui.input(
          `Notify Settings — threshold (current: ${thresholdSeconds}s). Enter a new value in seconds`,
          "Seconds (0 or greater; 0 notifies always)",
        );
        if (input === undefined) {
          return;
        }
        const parsed = parseThresholdInput(input);
        if (parsed === undefined) {
          ctx.ui.notify(
            "Invalid value. Enter a number of 0 or greater.",
            "error",
          );
          return;
        }
        patch = { thresholdSeconds: parsed };
        confirmation = `Notification threshold set to ${parsed} seconds.`;
      } else {
        return;
      }

      try {
        updateConfig(patch, deps.configPath);
      } catch {
        ctx.ui.notify("Could not save the config file.", "error");
        return;
      }
      ctx.ui.notify(confirmation, "info");
    },
  });
}
