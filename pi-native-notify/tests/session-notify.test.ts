import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, parseConfig, updateConfig } from "../extensions/config.ts";

test("parseConfig keeps labels and drops non-string fields", () => {
  const config = parseConfig({
    thresholdSeconds: 30,
    notificationMode: "native",
    labels: {
      "/work/proj": { label: "proj", doneBody: "{label}", waitingBody: 5 },
    },
  });
  assert.deepEqual(config.labels, {
    "/work/proj": { label: "proj", doneBody: "{label}" },
  });
});

test("parseConfig drops malformed labels but keeps scalars", () => {
  const config = parseConfig({
    thresholdSeconds: 12,
    notificationMode: "bell",
    labels: ["not", "an", "object"],
  });
  assert.equal(config.thresholdSeconds, 12);
  assert.equal(config.notificationMode, "bell");
  assert.equal(config.labels, undefined);
});

test("updateConfig preserves labels and unknown keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-config-"));
  const path = join(dir, "notify-settings.json");
  writeFileSync(
    path,
    JSON.stringify({
      thresholdSeconds: 30,
      labels: { "/work/proj": { label: "proj" } },
      custom: "keep",
    }),
  );

  updateConfig({ thresholdSeconds: 45 }, path);

  const saved = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(saved.thresholdSeconds, 45);
  assert.deepEqual(saved.labels, { "/work/proj": { label: "proj" } });
  assert.equal(saved.custom, "keep");
});

test("updateConfig refuses when the file is missing", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-config-"));
  const path = join(dir, "missing.json");
  assert.throws(() => updateConfig({ thresholdSeconds: 1 }, path));
});

test("parseConfig reads the tmux opt-in flag", () => {
  assert.equal(parseConfig({ tmux: true }).tmux, true);
  assert.equal(parseConfig({ tmux: "yes" }).tmux, undefined);
});

test("loadConfig reads labels", () => {
  const dir = mkdtempSync(join(tmpdir(), "notify-config-"));
  const path = join(dir, "notify-settings.json");
  writeFileSync(path, JSON.stringify({ labels: { "/a": { label: "A" } } }));
  assert.equal(loadConfig(path).labels?.["/a"]?.label, "A");
});
