import {
	getSelectListTheme,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
	Editor,
	Key,
	matchesKey,
	truncateToWidth,
} from "@earendil-works/pi-tui";
import { matchesBypass, parseBypassLines } from "./bypass-pattern.ts";
import {
	BYPASS_SCOPES,
	type BypassScope,
	type BypassStore,
} from "./bypass-store.ts";
import type { Operation } from "./shell-review.ts";

export interface BypassRegistration {
	patterns: string[];
	operations: readonly Operation[];
	store: BypassStore;
	/** Verifies input identity, locks it, and checks that the session is still current. */
	prepare(): void;
}

type UIOptions = { signal?: AbortSignal; timeout?: number };

async function editPatterns(
	ui: ExtensionContext["ui"],
	title: string,
	text: string,
	signal?: AbortSignal,
): Promise<string | undefined> {
	if (!signal) return ui.editor(title, text);
	if (signal.aborted) return;
	let cancel: () => void = () => {};
	const aborted = new Promise<undefined>((done) => {
		cancel = () => done(undefined);
		signal.addEventListener("abort", cancel, { once: true });
	});
	try {
		return await Promise.race([ui.editor(title, text), aborted]);
	} finally {
		signal.removeEventListener("abort", cancel);
	}
}

function register(
	ctx: ExtensionContext,
	request: BypassRegistration,
	scope: BypassScope,
	text: string,
): string | undefined {
	let patterns: ReturnType<typeof parseBypassLines>;
	try {
		patterns = parseBypassLines(text);
		if (!patterns.length)
			throw new Error(
				"Keep at least one pattern, or go back and choose Approve once",
			);
		for (const pattern of patterns) {
			if (
				!request.operations.some(
					(op) => op.argv && matchesBypass(pattern, op.argv),
				)
			) {
				throw new Error(`Does not match an eligible command: ${pattern.text}`);
			}
		}
	} catch (error) {
		return (error as Error).message;
	}
	// Do not retry a failed identity check, and never save before it.
	request.prepare();
	try {
		request.store.append(
			scope,
			ctx.cwd,
			patterns.map((pattern) => pattern.text),
		);
	} catch (error) {
		return `Could not save ${scope} Bypass rules: ${(error as Error).message}`;
	}
}

const singleLine = (value: string) =>
	value.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");

async function configureTui(
	ctx: ExtensionContext,
	request: BypassRegistration,
	signal: AbortSignal | undefined,
	active: () => boolean,
): Promise<boolean> {
	let scopeIndex = 0;
	let problem = "";
	let fatal: unknown;
	const approved = await ctx.ui.custom<boolean>((tui, theme, _keys, done) => {
		let settled = false;
		const finish = (result: boolean) => {
			if (settled) return;
			settled = true;
			done(result);
		};
		const cancel = () => finish(false);
		const editor = new (class extends Editor {
			override handleInput(data: string): void {
				if (settled || !active()) return cancel();
				if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c")))
					return cancel();
				if (matchesKey(data, Key.tab))
					scopeIndex = (scopeIndex + 1) % BYPASS_SCOPES.length;
				else if (matchesKey(data, Key.ctrl("s"))) {
					try {
						problem =
							register(
								ctx,
								request,
								BYPASS_SCOPES[scopeIndex],
								this.getExpandedText(),
							) ?? "";
						if (!problem) return finish(true);
					} catch (error) {
						fatal = error;
						return cancel();
					}
				} else {
					problem = "";
					super.handleInput(matchesKey(data, Key.enter) ? "\n" : data);
				}
				tui.requestRender();
			}
			override render(width: number): string[] {
				const scope = BYPASS_SCOPES[scopeIndex];
				const headings = [
					theme.fg("accent", `Command Bypass — ${scope}`),
					singleLine(request.store.location(scope, ctx.cwd)),
					"Tab scope · Ctrl+S Approve & Register · Esc Back",
					...(problem ? [theme.fg("error", singleLine(problem))] : []),
				];
				return [
					...headings.map((line) => truncateToWidth(line, width)),
					...super.render(width),
				];
			}
			dispose(): void {
				signal?.removeEventListener("abort", cancel);
			}
		})(tui, {
			borderColor: (line) => theme.fg("border", line),
			selectList: getSelectListTheme(),
		});
		editor.disableSubmit = true;
		editor.setText(request.patterns.join("\n"));
		signal?.addEventListener("abort", cancel, { once: true });
		if (!active()) queueMicrotask(cancel);
		return editor;
	});
	if (fatal) throw fatal;
	return approved;
}

export async function configureBypass(
	ctx: ExtensionContext,
	request: BypassRegistration,
	options: () => UIOptions | undefined,
	active: () => boolean,
): Promise<boolean> {
	if (ctx.mode === "tui")
		return configureTui(ctx, request, options()?.signal, active);
	let scope: BypassScope = "Session";
	let text = request.patterns.join("\n");
	let problem = "";
	const ui = ctx.ui;
	while (active()) {
		const title = `Command Bypass — ${scope}\n${singleLine(request.store.location(scope, ctx.cwd))}\n\n${text || "(no patterns)"}${problem ? `\n\n${problem}` : ""}`;
		const choice = await ui.select(
			title,
			["Back", "Select scope", "Edit patterns", "Approve & Register"],
			options(),
		);
		if (!active() || choice === undefined || choice === "Back") return false;
		if (choice === "Select scope") {
			const selected = await ui.select(
				"Bypass scope",
				[...BYPASS_SCOPES],
				options(),
			);
			if (!selected) return false;
			if (BYPASS_SCOPES.includes(selected as BypassScope))
				scope = selected as BypassScope;
		} else if (choice === "Edit patterns") {
			const edited = await editPatterns(
				ui,
				"Bypass patterns — one per line",
				text,
				options()?.signal,
			);
			if (edited === undefined) return false;
			text = edited;
			problem = "";
		} else if (choice === "Approve & Register") {
			problem = register(ctx, request, scope, text) ?? "";
			if (!problem) return true;
		} else return false;
	}
	return false;
}

export async function manageBypass(
	store: BypassStore,
	ctx: ExtensionContext,
): Promise<void> {
	const ui = ctx.ui;
	const generation = store.generation;
	while (store.generation === generation) {
		const scope = await ui.select("Manage Command Bypass", [...BYPASS_SCOPES]);
		if (
			!BYPASS_SCOPES.includes(scope as BypassScope) ||
			store.generation !== generation
		)
			return;
		const selected = scope as BypassScope;
		try {
			const before = store
				.read(selected, ctx.cwd)
				.map((pattern) => pattern.text);
			const title = `${selected} Command Bypass\n${store.location(selected, ctx.cwd)}\n\n${before.join("\n") || "(no patterns)"}`;
			const choice = await ui.select(title, [
				"Back",
				"Edit patterns",
				...(before.length ? ["Clear all"] : []),
			]);
			if (choice === "Edit patterns") {
				const edited = await ui.editor(
					"Add, edit or remove Bypass patterns (one per line)",
					before.join("\n"),
				);
				if (edited === undefined || store.generation !== generation) continue;
				const after = parseBypassLines(edited).map((pattern) => pattern.text);
				if (
					before.length &&
					!after.length &&
					(await ui.select(`Clear all ${scope} rules?`, ["No", "Yes"])) !==
						"Yes"
				)
					continue;
				if (store.generation === generation)
					store.replace(selected, ctx.cwd, before, after);
			} else if (
				choice === "Clear all" &&
				(await ui.select(`Clear all ${scope} rules?`, ["No", "Yes"])) === "Yes"
			) {
				if (store.generation === generation)
					store.replace(selected, ctx.cwd, before, []);
			}
		} catch (error) {
			ui.notify(`Command Bypass: ${(error as Error).message}`, "error");
		}
	}
}
