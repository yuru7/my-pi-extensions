import { DEFAULT_CONFIG, type HistoryConfig } from './config.ts';
import {
  discoverSessions,
  SessionFileCache,
  type SessionScope,
  type SessionSnapshot,
  type TimedPrompt,
} from './session-files.ts';

export type HistoryScope = NonNullable<SessionScope['scope']>;

interface LoadHistoryOptions extends SessionScope {
  config?: HistoryConfig;
  extra?: readonly TimedPrompt[];
  cache?: SessionFileCache;
}

export function recallablePrompt(text: string, config: HistoryConfig): string | undefined {
  const trimmed = text.trim();
  if (!trimmed || (config.excludeBashPrompts && trimmed.startsWith('!'))) return;
  // Pi stores the expanded Skill block, followed by optional arguments.
  const skill =
    /^<skill name="([^"\n]+)" location="[^"\n]+">\n[\s\S]*?\n<\/skill>(?:\n\n([\s\S]+))?$/.exec(
      trimmed,
    );
  if (config.excludeSkillPrompts && (skill || trimmed.startsWith('/skill:'))) return;
  if (!skill) return text;
  const args = skill[2]?.trim();
  return `/skill:${skill[1]}${args ? ` ${args}` : ''}`;
}

export function promptHistoryKey(text: string): string {
  // Pi trims Skill arguments on expansion; match raw commands to that form.
  return text.trim().replace(/^(\/skill:\S+) +\s*/u, '$1 ');
}

export interface HistoryResult {
  prompts: string[];
  warning?: string;
}

interface SessionOrder {
  modified: number;
  mtime: number;
  name: string;
  index: number;
}

interface OrderedPrompt extends TimedPrompt {
  session?: SessionOrder;
  row: number;
}

function compare(a: OrderedPrompt, b: OrderedPrompt): number {
  const time = a.time - b.time;
  if (time) return time;
  if (a.session && b.session) {
    return (
      a.session.modified - b.session.modified ||
      a.session.mtime - b.session.mtime ||
      a.session.name.localeCompare(b.session.name) ||
      b.session.index - a.session.index ||
      a.row - b.row
    );
  }
  // At equal timestamps, in-memory submissions come after saved entries.
  return +!a.session - +!b.session || a.row - b.row;
}

export async function loadPromptHistory(options: LoadHistoryOptions): Promise<HistoryResult> {
  const { config = DEFAULT_CONFIG, cache = new SessionFileCache(), signal } = options;
  const byText = new Map<string, OrderedPrompt>();
  const record = (prompt: OrderedPrompt) => {
    const text = recallablePrompt(prompt.text, config);
    if (text === undefined) return;
    const key = promptHistoryKey(text);
    const previous = byText.get(key);
    if (!previous || compare(previous, prompt) <= 0) byText.set(key, { ...prompt, text });
  };

  const warnings: string[] = [];
  const discovery = await discoverSessions(options).catch(() => {
    signal?.throwIfAborted();
    warnings.push('Could not list sessions');
  });
  let unreadable = 0;
  let invalidLines = 0;
  const recordSession = ({ file, data, mtime }: SessionSnapshot, allDefault: boolean) => {
    invalidLines += data.invalidLines;
    // Preserve Pi's oldest-first session ordering for prompts with equal timestamps.
    const session = {
      modified: data.modified,
      mtime: allDefault ? mtime : 0,
      name: file.name,
      index: file.index,
    };
    for (const [row, { text, time }] of data.prompts.entries()) {
      record({ text, time: Number.isNaN(time) ? data.modified : time, session, row });
    }
  };
  if (discovery) {
    const { files, includes, allDefault } = discovery;
    const batchSize = 10;
    for (let i = 0; i < files.length; i += batchSize) {
      await Promise.all(
        files.slice(i, i + batchSize).map(async (file) => {
          let session: SessionSnapshot | undefined;
          try {
            session = await cache.read(file, includes, signal);
          } catch {
            signal?.throwIfAborted();
            unreadable++;
          }
          if (session) recordSession(session, allDefault);
        }),
      );
    }
  }
  signal?.throwIfAborted();
  for (const [row, prompt] of (options.extra ?? []).entries()) record({ ...prompt, row });
  if (unreadable) warnings.push(`Unreadable sessions: ${unreadable}`);
  if (invalidLines) warnings.push(`Invalid session lines: ${invalidLines}`);
  const prompts = [...byText.values()]
    .sort(compare)
    .slice(-config.historyLimit)
    .map(({ text }) => text);
  return warnings.length ? { prompts, warning: warnings.join(' · ') } : { prompts };
}
