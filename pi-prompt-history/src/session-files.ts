import fs, { type Stats } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { basename, join, relative, resolve } from 'node:path';
import { getAgentDir } from '@earendil-works/pi-coding-agent';

export interface SessionScope {
  cwd: string;
  sessionDir?: string;
  scope?: 'current' | 'all';
  signal?: AbortSignal;
}

export interface SessionFile {
  path: string;
  name: string;
  index: number;
}

interface SessionEntry {
  type?: string;
  cwd?: string;
  timestamp?: string;
  message?: {
    role?: string;
    content?: unknown;
    command?: unknown;
    excludeFromContext?: unknown;
    timestamp?: unknown;
  };
}

export interface TimedPrompt {
  text: string;
  time: number;
}

interface SessionData {
  cwd: string;
  modified: number;
  invalidLines: number;
  prompts: TimedPrompt[];
  complete: boolean;
}

export interface SessionSnapshot {
  file: SessionFile;
  data: SessionData;
  mtime: number;
}

async function readDir(path: string): Promise<string[]> {
  try {
    return await readdir(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
}

export async function discoverSessions({ cwd, sessionDir, scope, signal }: SessionScope) {
  const root = resolve(getAgentDir(), 'sessions');
  // Pi's read-only session API doesn't expose its default-directory predicate.
  const encoded = resolve(cwd)
    .replace(/^[/\\]/, '')
    .replace(/[/\\:]/g, '-');
  const defaultDir = join(root, `--${encoded}--`);
  const directory = resolve(sessionDir || defaultDir);
  const custom = !!sessionDir && relative(defaultDir, directory) !== '';
  const allDefault = scope === 'all' && !custom;
  let paths: string[] = [];
  if (allDefault) {
    const entries = await readdir(root, { withFileTypes: true }).catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      },
    );
    for (const entry of entries) {
      signal?.throwIfAborted();
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const dir = join(root, entry.name);
      // Like Pi, skip stale links and inaccessible children of the session root.
      const names = await readDir(dir).catch(() => []);
      for (const name of names) if (name.endsWith('.jsonl')) paths.push(join(dir, name));
    }
  } else {
    paths = (await readDir(directory))
      .filter((name) => name.endsWith('.jsonl'))
      .map((name) => join(directory, name));
  }
  signal?.throwIfAborted();
  return {
    allDefault,
    files: paths.map((path, index): SessionFile => ({ path, name: basename(path), index })),
    includes: (savedCwd: string) =>
      scope === 'all' || (savedCwd ? relative(cwd, savedCwd) === '' : !custom),
  };
}

export function bashHistoryText(command: string, excludeFromContext = false): string {
  const trimmed = command.trim();
  return trimmed ? `${excludeFromContext ? '!!' : '!'}${trimmed}` : '';
}

function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as { type?: string }).type === 'text') {
      const text = (block as { text?: unknown }).text;
      if (typeof text === 'string') parts.push(text);
    }
  }
  return parts.join('\n');
}

function parseTime(value: unknown): number {
  return typeof value === 'string' ? Date.parse(value) : NaN;
}

async function readSession(
  path: string,
  stats: Stats,
  includes: (cwd: string) => boolean,
  signal?: AbortSignal,
): Promise<SessionData | undefined> {
  if (!stats.size) return;
  const stream = fs.createReadStream(path, {
    encoding: 'utf8',
    end: stats.size - 1,
    ...(signal && { signal }),
  });
  const prompts: TimedPrompt[] = [];
  let header: SessionEntry | undefined;
  let cwd = '';
  let invalidLines = 0;
  let activity = 0;
  let pending = '';

  // Return false to stop reading once the header rules out this file.
  const accept = (line: string, terminated: boolean) => {
    if (!line.trim()) return true;
    let entry: SessionEntry | null;
    try {
      entry = JSON.parse(line) as SessionEntry | null;
    } catch {
      // An unterminated final row may be an append in progress.
      if (terminated) invalidLines++;
      return true;
    }
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      invalidLines++;
      return !!header || !entry; // Pi skips falsy parsed rows before the header.
    }
    if (!header) {
      if (entry.type !== 'session') return false;
      header = entry;
      cwd = typeof entry.cwd === 'string' ? entry.cwd : '';
      return includes(cwd);
    }
    if (entry.type !== 'message') return true;
    const message = entry.message;
    const time = parseTime(entry.timestamp);
    if (
      message &&
      (message.role === 'user' || message.role === 'assistant') &&
      'content' in message
    ) {
      const timestamp = typeof message.timestamp === 'number' ? message.timestamp : time;
      if (!Number.isNaN(timestamp)) activity = Math.max(activity, timestamp);
    }
    const text =
      message?.role === 'user'
        ? extractText(message.content)
        : message?.role === 'bashExecution' && typeof message.command === 'string'
          ? bashHistoryText(message.command, message.excludeFromContext === true)
          : '';
    if (text.trim()) prompts.push({ text, time });
    return true;
  };

  for await (const chunk of stream as AsyncIterable<string>) {
    signal?.throwIfAborted();
    const lines = chunk.split('\n');
    pending += lines[0]!;
    for (let i = 1; i < lines.length; i++) {
      if (!accept(pending, true)) return;
      pending = lines[i]!;
    }
  }
  signal?.throwIfAborted();
  if (!accept(pending, false) || !header) return;
  const created = parseTime(header.timestamp);
  const modified =
    activity > 0
      ? new Date(activity).getTime()
      : Number.isNaN(created)
        ? stats.mtime.getTime()
        : created;
  return { cwd, modified, invalidLines, prompts, complete: !pending };
}

function sameFile(a: Stats, b: Stats): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.size === b.size &&
    a.mtimeMs === b.mtimeMs &&
    a.ctimeMs === b.ctimeMs
  );
}

// Bound retained prompt text and per-file/row overhead, not transcript bytes.
const CACHE_BUDGET = 8 * 1024 * 1024;

export class SessionFileCache {
  private readonly entries = new Map<string, { stats: Stats; data: SessionData; weight: number }>();
  private weight = 0;

  async read(
    file: SessionFile,
    includes: (cwd: string) => boolean,
    signal?: AbortSignal,
  ): Promise<SessionSnapshot | undefined> {
    signal?.throwIfAborted();
    const stats = await stat(file.path);
    signal?.throwIfAborted();
    const cached = this.entries.get(file.path);
    if (cached && sameFile(cached.stats, stats)) {
      this.entries.delete(file.path);
      this.entries.set(file.path, cached);
      return includes(cached.data.cwd)
        ? { file, data: cached.data, mtime: stats.mtimeMs }
        : undefined;
    }
    this.remove(file.path);
    // Follow session symlinks, but don't read directories, FIFOs or devices.
    if (!stats.isFile()) return;
    const data = await readSession(file.path, stats, includes, signal);
    if (!data) return;
    if (data.complete) {
      const after = await stat(file.path).catch(() => undefined);
      signal?.throwIfAborted();
      if (after && sameFile(stats, after)) this.store(file.path, stats, data);
    }
    return { file, data, mtime: stats.mtimeMs };
  }

  private remove(path: string) {
    const entry = this.entries.get(path);
    if (!entry) return;
    this.weight -= entry.weight;
    this.entries.delete(path);
  }

  private store(path: string, stats: Stats, data: SessionData) {
    const weight = data.prompts.reduce(
      (sum, prompt) => sum + 64 + 2 * prompt.text.length,
      512 + 2 * (path.length + data.cwd.length),
    );
    if (weight > CACHE_BUDGET) return;
    this.remove(path);
    while (this.weight + weight > CACHE_BUDGET) this.remove(this.entries.keys().next().value!);
    this.entries.set(path, { stats, data, weight });
    this.weight += weight;
  }
}
