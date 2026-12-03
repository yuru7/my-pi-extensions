import type { Theme } from '@earendil-works/pi-coding-agent';
import {
  type Component,
  decodeKittyPrintable,
  fuzzyFilter,
  matchesKey,
  replaceControlCharacters,
  sliceByColumn,
  stripTerminalSequences,
  truncateToWidth,
  type TUI,
  visibleWidth,
} from '@earendil-works/pi-tui';
import type { HistoryResult, HistoryScope } from './history.ts';

const MAX_VISIBLE_PROMPTS = 10;

function singleLine(text: string): string {
  return replaceControlCharacters(stripTerminalSequences(text).replace(/\s+/g, ' '));
}

export class ReverseSearch implements Component {
  private query: string;
  private scope: HistoryScope = 'current';
  private readonly results: Partial<Record<HistoryScope, HistoryResult>> = {};
  private readonly loading = new Set<HistoryScope>();
  private readonly abort = new AbortController();
  private matches: string[] = [];
  private selected = -1;
  private offset = 0;
  private readonly load: (scope: HistoryScope, signal: AbortSignal) => Promise<HistoryResult>;
  private readonly tui: TUI;
  private readonly theme: Theme;
  private readonly done: (value: string | null) => void;

  constructor(
    initialQuery: string,
    load: (scope: HistoryScope, signal: AbortSignal) => Promise<HistoryResult>,
    tui: TUI,
    theme: Theme,
    done: (value: string | null) => void,
  ) {
    this.query = singleLine(initialQuery).trim();
    this.load = load;
    this.tui = tui;
    this.theme = theme;
    this.done = done;
    void this.loadScope('current');
  }

  private async loadScope(scope: HistoryScope): Promise<void> {
    if (this.results[scope] || this.loading.has(scope)) return;
    this.loading.add(scope);
    let result: HistoryResult;
    try {
      result = await this.load(scope, this.abort.signal);
    } catch {
      result = { prompts: [], warning: 'Could not load prompt history' };
    }
    if (this.abort.signal.aborted) return;
    this.loading.delete(scope);
    this.results[scope] = result;
    if (this.scope === scope) this.applyFilter();
  }

  private applyFilter(): void {
    const prompts = this.results[this.scope]?.prompts ?? [];
    const matching = new Set(fuzzyFilter(prompts, this.query, (prompt) => prompt));
    this.matches = prompts.filter((prompt) => matching.has(prompt));
    this.selected = this.matches.length - 1;
    this.offset = this.matches.length;
    this.tui.requestRender();
  }

  private layout() {
    const rows = this.tui.terminal.rows;
    const header = rows >= 2;
    const guide = rows >= 4;
    const warning = rows >= 5 ? this.results[this.scope]?.warning : undefined;
    const listRows = Math.min(
      MAX_VISIBLE_PROMPTS,
      Math.max(0, rows - 1 - +header - +guide - +!!warning),
    );
    return { header, guide, warning, listRows };
  }

  handleInput(data: string): void {
    if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) {
      this.finish(null);
      return;
    }
    if (matchesKey(data, 'enter')) {
      const prompt = this.matches[this.selected];
      if (prompt !== undefined) this.finish(prompt);
      return;
    }
    if ((['tab', 'shift+tab', 'left', 'right'] as const).some((key) => matchesKey(data, key))) {
      this.scope = this.scope === 'current' ? 'all' : 'current';
      void this.loadScope(this.scope);
      this.applyFilter();
      return;
    }

    const page = Math.max(1, this.layout().listRows);
    const delta =
      matchesKey(data, 'up') || matchesKey(data, 'ctrl+r')
        ? -1
        : matchesKey(data, 'down')
          ? 1
          : matchesKey(data, 'pageUp')
            ? -page
            : matchesKey(data, 'pageDown')
              ? page
              : 0;
    if (delta) {
      if (this.matches.length) {
        this.selected = Math.max(0, Math.min(this.matches.length - 1, this.selected + delta));
        this.tui.requestRender();
      }
      return;
    }

    if (data.startsWith('\x1b[200~')) {
      const end = data.endsWith('\x1b[201~') ? -6 : undefined;
      this.query += singleLine(data.slice(6, end));
    } else if (matchesKey(data, 'backspace')) {
      this.query = Array.from(this.query).slice(0, -1).join('');
    } else {
      const typed = decodeKittyPrintable(data) ?? data;
      if (!typed || /\p{Cc}/u.test(typed)) return;
      this.query += typed;
    }
    this.applyFilter();
  }

  render(width: number): string[] {
    const { header, guide, warning, listRows } = this.layout();
    const lines: string[] = [];
    if (header) {
      const scope = this.scope === 'current' ? 'Current folder' : 'All folders';
      const status = this.loading.has(this.scope) ? ' (loading…)' : '';
      lines.push(
        this.theme.fg('accent', truncateToWidth(`Prompt history — ${scope}${status}`, width)),
      );
    }
    if (warning) lines.push(this.theme.fg('warning', truncateToWidth(warning, width)));
    if (listRows > 0) {
      if (!this.matches.length) {
        const message = this.loading.has(this.scope) ? 'Loading history…' : 'No matching prompts';
        lines.push(this.theme.fg('dim', truncateToWidth(message, width)));
      } else {
        this.offset = Math.max(
          0,
          Math.min(this.offset, this.selected, this.matches.length - listRows),
        );
        this.offset = Math.max(this.offset, this.selected - listRows + 1);
        for (const [index, prompt] of this.matches
          .slice(this.offset, this.offset + listRows)
          .entries()) {
          const selected = this.offset + index === this.selected;
          const label = truncateToWidth(
            `${selected ? '> ' : '  '}${singleLine(prompt).trim()}`,
            width,
          );
          lines.push(selected ? this.theme.fg('accent', label) : label);
        }
      }
    }
    if (guide) {
      lines.push(
        this.theme.fg(
          'dim',
          truncateToWidth(
            '↑↓/PgUp/PgDn · Ctrl+R older · Tab scope · Enter restore · Esc/Ctrl+C cancel',
            width,
          ),
        ),
      );
    }
    const prefix = width > 8 ? 'Search: ' : '';
    const query = singleLine(this.query);
    const start = Math.max(0, visibleWidth(query) - Math.max(0, width - prefix.length - 1));
    lines.push(
      truncateToWidth(
        prefix + sliceByColumn(query, start, width - prefix.length - 1, true) + '▏',
        width,
      ),
    );
    return lines;
  }

  invalidate(): void {}

  dispose(): void {
    this.abort.abort();
  }

  private finish(value: string | null): void {
    this.dispose();
    this.done(value);
  }
}
