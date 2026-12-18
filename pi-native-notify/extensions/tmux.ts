import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";

export interface TmuxTarget {
  session: string;
  windowIndex: string;
  windowId: string;
  windowName: string;
  paneId: string;
}

// A tmux client must match the server version; a different tmux earlier on
// PATH fails with "server exited unexpectedly".
function tmuxBinary(): string {
  for (const candidate of ["/home/linuxbrew/.linuxbrew/bin/tmux", "/usr/bin/tmux"]) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  return "tmux";
}

function runTmux(args: string[]): string {
  return execFileSync(tmuxBinary(), args, {
    encoding: "utf8",
    timeout: 1500,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

export function currentTmuxTarget(
  env: NodeJS.ProcessEnv = process.env,
): TmuxTarget | null {
  const pane = env.TMUX_PANE;
  if (!pane) {
    return null;
  }
  try {
    const out = runTmux([
      "display-message",
      "-p",
      "-t",
      pane,
      "#{session_name}\t#{window_index}\t#{window_id}\t#{window_name}\t#{pane_id}",
    ]);
    const [session, windowIndex, windowId, windowName, paneId] = out.split("\t");
    if (!session || !windowId || !paneId) {
      return null;
    }
    return {
      session,
      windowIndex: windowIndex || "",
      windowId,
      windowName: windowName || "pi",
      paneId,
    };
  } catch {
    return null;
  }
}

export function tmuxSelectUri(target: TmuxTarget): string {
  return `wslagent://select?window=${encodeURIComponent(target.windowId)}&pane=${encodeURIComponent(target.paneId)}`;
}
