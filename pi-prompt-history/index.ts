import {
  CustomEditor,
  type ExtensionAPI,
  type ExtensionContext,
  type KeybindingsManager,
} from '@earendil-works/pi-coding-agent';
import { type EditorTheme, matchesKey, type TUI } from '@earendil-works/pi-tui';
import { type HistoryConfig, readConfig } from './src/config.ts';
import { loadPromptHistory, promptHistoryKey, recallablePrompt } from './src/history.ts';
import { ReverseSearch } from './src/reverse-search.ts';
import { bashHistoryText, SessionFileCache, type TimedPrompt } from './src/session-files.ts';

// Keep the base extension's Up/Down history separate from the live picker.
class HistoryEditor extends CustomEditor {
  private readonly promptHistory = new Set<string>();
  private submitting = false;
  private readonly config: HistoryConfig;
  onReverseSearch?: () => void;

  constructor(
    tui: TUI,
    theme: EditorTheme,
    keybindings: KeybindingsManager,
    config: HistoryConfig,
  ) {
    super(tui, theme, keybindings, { embedWorkingStatus: true });
    this.config = config;
  }

  override addToHistory(text: string): void {
    const prompt = recallablePrompt(text, this.config);
    if (prompt === undefined) return;
    const key = promptHistoryKey(prompt);
    // Pi replays earlier entries when rebuilding the transcript. Only a new
    // submission should move a duplicate to the most recent position.
    if (this.promptHistory.has(key) && !this.submitting) return;
    this.promptHistory.add(key);
    super.addToHistory(key);
  }

  override handleInput(data: string): void {
    if (matchesKey(data, 'ctrl+r')) {
      this.onReverseSearch?.();
      return;
    }
    this.submitting = true;
    try {
      super.handleInput(data);
    } finally {
      this.submitting = false;
    }
  }
}

export default function (pi: ExtensionAPI) {
  const sessionPrompts: TimedPrompt[] = [];
  const cache = new SessionFileCache();
  let activeSearch: ReverseSearch | undefined;
  let opening = false;

  const sessionOptions = (ctx: ExtensionContext) => ({
    cwd: ctx.cwd,
    sessionDir: ctx.sessionManager.getSessionDir(),
    cache,
  });

  const remember = (text: string) => {
    // Filter when searching, so a configuration change also affects unsaved inputs.
    if (text.trim()) sessionPrompts.push({ text, time: Date.now() });
  };

  pi.on('input', (event, ctx) => {
    if (ctx.mode === 'tui' && event.source === 'interactive') remember(event.text);
  });
  pi.on('user_bash', (event, ctx) => {
    if (ctx.mode === 'tui') remember(bashHistoryText(event.command, event.excludeFromContext));
  });
  pi.on('session_shutdown', () => {
    activeSearch?.dispose();
    sessionPrompts.length = 0;
  });
  pi.on('session_start', async (_event, ctx) => {
    sessionPrompts.length = 0;
    if (ctx.mode !== 'tui') return;
    const { config } = await readConfig();
    const { prompts } = await loadPromptHistory({ ...sessionOptions(ctx), config });
    ctx.ui.setEditorComponent((tui, theme, keybindings) => {
      const editor = new HistoryEditor(tui, theme, keybindings, config);
      for (const prompt of prompts) editor.addToHistory(prompt);
      editor.onReverseSearch = () => {
        void openReverseSearch(ctx).catch(() => {
          ctx.ui.notify('Could not open prompt history', 'warning');
        });
      };
      return editor;
    });
  });

  const openReverseSearch = async (ctx: ExtensionContext) => {
    if (!ctx.hasUI || opening) return;
    opening = true;
    try {
      const initialQuery = ctx.ui.getEditorText();
      const options = { ...sessionOptions(ctx), extra: [...sessionPrompts] };
      const configLoad = readConfig();
      let repaint: (() => void) | undefined;
      const result = await ctx.ui.custom<string | null>(
        (tui, theme, _kb, done) => {
          repaint = () => tui.requestRender();
          activeSearch = new ReverseSearch(
            initialQuery,
            async (scope, signal) => {
              const { config, warning } = await configLoad;
              signal.throwIfAborted();
              const history = await loadPromptHistory({ ...options, config, scope, signal });
              if (warning) history.warning = [warning, history.warning].filter(Boolean).join(' · ');
              return history;
            },
            tui,
            theme,
            done,
          );
          return activeSearch;
        },
        { overlay: true, overlayOptions: { anchor: 'bottom-center', width: '100%' } },
      );
      if (result !== null) {
        ctx.ui.setEditorText(result);
        repaint?.();
      }
    } finally {
      activeSearch?.dispose();
      activeSearch = undefined;
      opening = false;
    }
  };
}
