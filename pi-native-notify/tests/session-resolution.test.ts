import assert from "node:assert/strict";
import test from "node:test";
import { resolveWindowsNotification } from "../extensions/notifier.ts";
import type { TmuxTarget } from "../extensions/tmux.ts";

const target: TmuxTarget = {
  session: "1",
  windowIndex: "3",
  windowId: "@4",
  windowName: "notificaitons",
  paneId: "%7",
};

const labels = {
  "/home/aagha/code/claude/projects/pi-tmux-notify": {
    label: "tmux-notify",
    doneBody: "{label} - {event}",
    waitingBody: "{project}: {title}",
  },
  "/home/aagha/code/claude": { label: "claude" },
};

test("no labels entry keeps today's title and message", () => {
  const resolved = resolveWindowsNotification(
    { title: "Done - Pi", message: "did the thing", event: "done", prompt: "did the thing" },
    target,
    undefined,
  );
  assert.equal(resolved.title, "Done - 3:notificaitons");
  assert.equal(resolved.message, "did the thing");
  assert.match(resolved.launch ?? "", /^wslagent:\/\/select\?/);
});

test("longest prefix picks the project label and renders done body", () => {
  const resolved = resolveWindowsNotification(
    {
      title: "Done - Pi",
      message: "fallback body",
      event: "done",
      prompt: "fallback body",
      promptTitle: "",
      cwd: "/home/aagha/code/claude/projects/pi-tmux-notify",
    },
    target,
    labels,
  );
  assert.equal(resolved.title, "Done - 3:tmux-notify");
  assert.equal(resolved.message, "tmux-notify - done");
});

test("waiting body uses prompt title and matched key basename as project", () => {
  const resolved = resolveWindowsNotification(
    {
      title: "Waiting - Pi",
      message: "fallback",
      event: "waiting",
      prompt: "",
      promptTitle: "Approve command\nsecond line",
      cwd: "/home/aagha/code/claude/projects/pi-tmux-notify/sub",
    },
    target,
    labels,
  );
  assert.equal(resolved.title, "Waiting - 3:tmux-notify");
  assert.equal(resolved.message, "pi-tmux-notify: Approve command");
});

test("cwd outside every key falls back to window name", () => {
  const resolved = resolveWindowsNotification(
    {
      title: "Done - Pi",
      message: "body",
      event: "done",
      prompt: "body",
      cwd: "/somewhere/else",
    },
    target,
    labels,
  );
  assert.equal(resolved.title, "Done - 3:notificaitons");
  assert.equal(resolved.message, "body");
});

test("rendered body is collapsed, capped at 50 chars, and falls back when empty", () => {
  const long = resolveWindowsNotification(
    {
      title: "Done - Pi",
      message: "x",
      event: "done",
      prompt: "word ".repeat(30),
      cwd: "/home/aagha/code/claude/projects/pi-tmux-notify",
    },
    target,
    { "/home/aagha/code/claude/projects/pi-tmux-notify": { doneBody: "{prompt}" } },
  );
  assert.equal([...long.message].length, 50);

  const empty = resolveWindowsNotification(
    {
      title: "Done - Pi",
      message: "x",
      event: "done",
      prompt: "unused",
      cwd: "/home/aagha/code/claude/projects/pi-tmux-notify",
    },
    target,
    { "/home/aagha/code/claude/projects/pi-tmux-notify": { doneBody: "{title}" } },
  );
  assert.equal(empty.message, "Task completed");
});
