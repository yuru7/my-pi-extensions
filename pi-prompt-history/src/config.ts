import { getAgentDir } from '@earendil-works/pi-coding-agent';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const DEFAULT_HISTORY_LIMIT = 500;

export interface HistoryConfig {
  historyLimit: number;
  excludeSkillPrompts: boolean;
  excludeBashPrompts: boolean;
}

export const DEFAULT_CONFIG: HistoryConfig = {
  historyLimit: DEFAULT_HISTORY_LIMIT,
  excludeSkillPrompts: false,
  excludeBashPrompts: false,
};

export async function readConfig(): Promise<{ config: HistoryConfig; warning?: string }> {
  let value: unknown;
  try {
    value = JSON.parse(await readFile(join(getAgentDir(), 'pi-prompt-history.json'), 'utf8'));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { config: DEFAULT_CONFIG }
      : {
          config: DEFAULT_CONFIG,
          warning: 'Could not read pi-prompt-history.json; using defaults',
        };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { config: DEFAULT_CONFIG, warning: 'Expected a JSON object in pi-prompt-history.json' };
  }

  const settings = value as Partial<Record<keyof HistoryConfig, unknown>>;
  const { historyLimit } = settings;
  const config = { ...DEFAULT_CONFIG };
  const invalid: string[] = [];
  if (historyLimit !== undefined) {
    if (typeof historyLimit === 'number' && Number.isSafeInteger(historyLimit) && historyLimit > 0)
      config.historyLimit = historyLimit;
    else invalid.push('historyLimit');
  }
  for (const key of ['excludeSkillPrompts', 'excludeBashPrompts'] as const) {
    const setting = settings[key];
    if (typeof setting === 'boolean') config[key] = setting;
    else if (setting !== undefined) invalid.push(key);
  }
  return invalid.length
    ? { config, warning: `Invalid history settings (using defaults): ${invalid.join(', ')}` }
    : { config };
}
