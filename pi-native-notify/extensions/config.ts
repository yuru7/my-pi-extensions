import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type NotificationMode = "native" | "bell";

export interface LabelEntry {
  label?: string;
  doneBody?: string;
  waitingBody?: string;
}

export type LabelsConfig = Record<string, LabelEntry>;

export interface NotifyConfig {
  thresholdSeconds: number;
  notificationMode?: NotificationMode;
  powershellPath?: string;
  tmux?: boolean;
  labels?: LabelsConfig;
}

export const DEFAULT_CONFIG: NotifyConfig = {
  thresholdSeconds: 30,
};

export function getConfigPath(home = homedir()): string {
  return join(home, ".pi", "agent", "notify-settings.json");
}

export function isValidThreshold(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function parseThresholdInput(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (trimmed === "") {
    return undefined;
  }

  const value = Number(trimmed);
  if (!Number.isFinite(value) || value < 0) {
    return undefined;
  }

  return value;
}

export function parseConfig(raw: unknown): NotifyConfig {
  if (raw === null || typeof raw !== "object") {
    return { ...DEFAULT_CONFIG };
  }

  const record = raw as Record<string, unknown>;
  const config: NotifyConfig = {
    thresholdSeconds: isValidThreshold(record.thresholdSeconds)
      ? record.thresholdSeconds
      : DEFAULT_CONFIG.thresholdSeconds,
  };

  if (record.notificationMode === "native" || record.notificationMode === "bell") {
    config.notificationMode = record.notificationMode;
  }

  if (typeof record.powershellPath === "string") {
    const powershellPath = record.powershellPath.trim();
    if (powershellPath !== "") {
      config.powershellPath = powershellPath;
    }
  }

  if (typeof record.tmux === "boolean") {
    config.tmux = record.tmux;
  }

  if (record.labels !== null && typeof record.labels === "object" && !Array.isArray(record.labels)) {
    const labels: LabelsConfig = {};
    for (const [key, raw] of Object.entries(record.labels as Record<string, unknown>)) {
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
        continue;
      }
      const entry: LabelEntry = {};
      const recordEntry = raw as Record<string, unknown>;
      for (const field of ["label", "doneBody", "waitingBody"] as const) {
        const value = recordEntry[field];
        if (typeof value === "string" && value.trim() !== "") {
          entry[field] = value;
        }
      }
      if (Object.keys(entry).length > 0) {
        labels[key] = entry;
      }
    }
    if (Object.keys(labels).length > 0) {
      config.labels = labels;
    }
  }

  return config;
}

export function loadConfig(configPath = getConfigPath()): NotifyConfig {
  try {
    const text = readFileSync(configPath, "utf8");
    return parseConfig(JSON.parse(text));
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

export function saveConfig(
  config: NotifyConfig,
  configPath = getConfigPath(),
): void {
  mkdirSync(dirname(configPath), { recursive: true });

  const serialized = `${JSON.stringify(config, null, 2)}\n`;
  const tmpPath = `${configPath}.tmp`;
  writeFileSync(tmpPath, serialized, "utf8");

  try {
    renameSync(tmpPath, configPath);
  } catch {
    copyFileSync(tmpPath, configPath);
    unlinkSync(tmpPath);
  }
}

export type ConfigPatch = Partial<
  Pick<NotifyConfig, "thresholdSeconds" | "notificationMode" | "powershellPath">
>;

/**
 * Merge a scalar change into the on-disk config so hand-edited keys such as
 * `labels` survive. Refuses to write when the file cannot be read, because a
 * default object would drop those keys.
 */
export function updateConfig(
  patch: ConfigPatch,
  configPath = getConfigPath(),
): NotifyConfig {
  const raw = readFileSync(configPath, "utf8");
  const current = JSON.parse(raw) as Record<string, unknown>;
  if (current === null || typeof current !== "object" || Array.isArray(current)) {
    throw new Error("config file is not a JSON object");
  }
  const merged = { ...current, ...patch };

  mkdirSync(dirname(configPath), { recursive: true });
  const serialized = `${JSON.stringify(merged, null, 2)}\n`;
  const tmpPath = `${configPath}.tmp`;
  writeFileSync(tmpPath, serialized, "utf8");

  try {
    renameSync(tmpPath, configPath);
  } catch {
    copyFileSync(tmpPath, configPath);
    unlinkSync(tmpPath);
  }

  return parseConfig(merged);
}
