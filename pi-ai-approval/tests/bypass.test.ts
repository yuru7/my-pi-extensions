import "./isolated-home.ts";
import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import {
	initTheme,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Editor, TUI } from "@earendil-works/pi-tui";
import { showApprovalPrompt } from "../src/approval-prompt.ts";
import { BypassStore } from "../src/bypass-store.ts";
import { manageBypass } from "../src/bypass-ui.ts";
import { analyzeShell } from "../src/shell-review.ts";

function fixture(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "pi-bypass-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const cwd = join(root, "project");
	const agent = join(root, "agent");
	mkdirSync(join(cwd, ".git"), { recursive: true });
	return { root, cwd, agent, store: new BypassStore(agent) };
}

test("combines session and global rules with only the current directory's project rules", (t) => {
	const { cwd, agent, store } = fixture(t);
	const child = join(cwd, "subdir");
	const sibling = join(cwd, "another");
	store.append("Session", cwd, ["git status *"]);
	store.append("Global", cwd, ["git status *", "git 'diff' *"]);
	const parentPath = join(cwd, ".pi", "pi-ai-approval.json");
	const parentConfig = JSON.stringify({
		bypassCandidatesAskOnly: false,
		bypassCommands: ["pnpm build"],
	});
	mkdirSync(dirname(parentPath), { recursive: true });
	writeFileSync(parentPath, parentConfig);
	mkdirSync(sibling);
	assert.deepEqual(store.read("Project", sibling), []);
	assert.equal(store.load(sibling).askOnly, true);
	assert.deepEqual(
		store.load(sibling).patterns.map((p) => p.text),
		["git status *", "git diff *"],
	);

	const path = join(child, ".pi", "pi-ai-approval.json");
	assert.equal(store.location("Project", child), path);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify({ bypassCandidatesAskOnly: false, other: { data: true } }),
	);
	store.append("Project", child, ["pnpm test *"]);
	assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {
		bypassCandidatesAskOnly: false,
		other: { data: true },
		bypassCommands: ["pnpm test *"],
	});
	const loaded = store.load(child);
	assert.equal(loaded.askOnly, false);
	assert.deepEqual(loaded.warnings, []);
	assert.deepEqual(
		loaded.patterns.map((p) => p.text),
		["git status *", "git diff *", "pnpm test *"],
	);
	assert.equal(new BypassStore(agent).read("Session", cwd).length, 0);
	assert.equal(readFileSync(parentPath, "utf8"), parentConfig);
	assert.deepEqual(
		store.load(cwd).patterns.map((p) => p.text),
		["git status *", "git diff *", "pnpm build"],
	);
	assert.deepEqual(store.read("Project", sibling), []);
	store.clear();
	assert.equal(store.read("Session", cwd).length, 0);
	assert.deepEqual(store.read("Project", child).map((p) => p.text), [
		"pnpm test *",
	]);
});

test("the first Global rule preserves settings in the active legacy file", (t) => {
	const { cwd, agent, store } = fixture(t);
	mkdirSync(agent, { recursive: true });
	const legacy = join(agent, "ai-approval.json");
	const before = JSON.stringify({
		riskActions: { low: "deny" },
		askTimeoutSeconds: 15,
	});
	writeFileSync(legacy, before);
	store.append("Global", cwd, ["git status *"]);
	assert.equal(readFileSync(legacy, "utf8"), before);
	assert.deepEqual(
		JSON.parse(readFileSync(store.location("Global", cwd), "utf8")),
		{
			riskActions: { low: "deny" },
			askTimeoutSeconds: 15,
			bypassCommands: ["git status *"],
		},
	);
});

test("failed batches change nothing and stale management cannot overwrite concurrent additions", (t) => {
	const { cwd, agent, store } = fixture(t);
	store.append("Global", cwd, ["git status *"]);
	const path = store.location("Global", cwd);
	const before = readFileSync(path, "utf8");
	assert.throws(() => store.append("Global", cwd, ["git diff *", "*"]));
	assert.equal(readFileSync(path, "utf8"), before);
	writeFileSync(`${path}.lock`, "another writer");
	assert.throws(() => store.append("Global", cwd, ["git diff *"]), /EEXIST/);
	assert.equal(readFileSync(path, "utf8"), before);
	rmSync(`${path}.lock`);
	new BypassStore(agent).append("Global", cwd, ["git diff *"]);
	assert.throws(
		() => store.replace("Global", cwd, ["git status *"], []),
		/changed/,
	);
	assert.deepEqual(
		store.read("Global", cwd).map((p) => p.text),
		["git status *", "git diff *"],
	);
	writeFileSync(path, '{"bypassCommands":["git status *","*"]}');
	assert.deepEqual(store.load(cwd).patterns, []);
	assert.match(store.load(cwd).warnings[0], /Pattern 2/);
	writeFileSync(path, '{"bypassCommands":');
	assert.deepEqual(store.load(cwd).patterns, []);
	assert.throws(() => store.append("Global", cwd, ["git diff *"]));
});

const action = {
	tool: "bash",
	cwd: "/",
	payload: { command: "git status; git diff" },
};
const assessment = {
	risk_level: "medium",
	instruction_alignment: "direct",
	action_summary: "Review",
	rationale: "Review",
} as const;
const operations = analyzeShell(action.payload.command)!.operations;

function ui(
	cwd: string,
	choices: Array<string | undefined>,
	edits: Array<string | undefined> = [],
	onSelect?: () => void,
) {
	const seen: { title: string; choices: string[] }[] = [];
	const prefill: string[] = [];
	return {
		seen,
		prefill,
		ctx: {
			cwd,
			mode: "rpc",
			ui: {
				select: async (title: string, options: string[]) => {
					seen.push({ title, choices: options });
					onSelect?.();
					assert.ok(choices.length, "Unexpected prompt");
					return choices.shift();
				},
				editor: async (_title: string, text: string) => {
					prefill.push(text);
					return edits.shift();
				},
				notify: () => {},
			},
		} as unknown as ExtensionContext,
	};
}

test("configuration keeps edits on scope change, validates all lines, and commits only after confirmation", async (t) => {
	const { cwd, store } = fixture(t);
	const patterns = ["git status *", "git diff *"];
	let prepared = 0;
	const { ctx, seen, prefill } = ui(
		cwd,
		[
			"Approve & Bypass",
			"Edit patterns",
			"Select scope",
			"Project",
			"Approve & Register",
			"Edit patterns",
			"Approve & Register",
		],
		["git status *\npnpm test *", "git status"],
		() => assert.equal(store.read("Project", cwd).length, 0),
	);
	const result = await showApprovalPrompt(action, assessment, undefined, ctx, {
		bypass: {
			patterns,
			operations,
			store,
			prepare: () => {
				prepared++;
			},
		},
	});
	assert.equal(result.kind, "approved");
	assert.equal(prepared, 1);
	assert.deepEqual(seen[0].choices, [
		"Deny",
		"Approve once",
		"Approve & Bypass",
	]);
	assert.match(seen[1].title, /Command Bypass — Session/);
	assert.match(seen[4].title, /Command Bypass — Project/);
	assert.ok(seen[4].title.includes(store.location("Project", cwd)));
	assert.match(seen[5].title, /Does not match an eligible command/);
	assert.deepEqual(prefill, [patterns.join("\n"), "git status *\npnpm test *"]);
	assert.deepEqual(
		store.read("Project", cwd).map((p) => p.text),
		["git status"],
	);
});

test("Esc and save failure return without a rule, and a changed input never registers", async (t) => {
	const { cwd, store } = fixture(t);
	const bypass = {
		patterns: ["git status *"],
		operations,
		store,
		prepare: () => {},
	};
	const cancel = ui(cwd, ["Approve & Bypass", undefined, "Deny"]);
	assert.equal(
		(
			await showApprovalPrompt(action, assessment, undefined, cancel.ctx, {
				bypass,
			})
		).kind,
		"declined",
	);
	assert.equal(cancel.seen[2].choices[0], "Deny");
	assert.equal(store.read("Session", cwd).length, 0);
	const path = store.location("Global", cwd);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.lock`, "other writer");
	const failed = ui(cwd, [
		"Approve & Bypass",
		"Select scope",
		"Global",
		"Approve & Register",
		"Back",
		"Approve once",
	]);
	assert.equal(
		(
			await showApprovalPrompt(action, assessment, undefined, failed.ctx, {
				bypass,
			})
		).kind,
		"approved",
	);
	assert.match(failed.seen[4].title, /Could not save Global/);
	assert.equal(store.read("Global", cwd).length, 0);
	const changed = ui(cwd, ["Approve & Bypass", "Approve & Register"]);
	const rejected = await showApprovalPrompt(
		action,
		assessment,
		undefined,
		changed.ctx,
		{
			bypass: {
				...bypass,
				prepare: () => {
					throw new Error("Tool input changed");
				},
			},
		},
	);
	assert.equal(rejected.kind, "declined");
	assert.equal(store.read("Session", cwd).length, 0);
});

test("an empty batch cannot confirm and a failed save can be retried with the same draft", async (t) => {
	const { cwd, store } = fixture(t);
	const path = store.location("Global", cwd);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(`${path}.lock`, "other writer");
	let selections = 0;
	const { ctx, seen } = ui(
		cwd,
		[
			"Approve & Bypass",
			"Edit patterns",
			"Approve & Register",
			"Edit patterns",
			"Select scope",
			"Global",
			"Approve & Register",
			"Approve & Register",
		],
		["\n", "git status"],
		() => {
			if (++selections === 8) rmSync(`${path}.lock`);
		},
	);
	const result = await showApprovalPrompt(action, assessment, undefined, ctx, {
		bypass: { patterns: ["git status *"], operations, store, prepare() {} },
	});
	assert.equal(result.kind, "approved");
	assert.match(seen[3].title, /Keep at least one pattern/);
	assert.match(seen[7].title, /Could not save Global/);
	assert.match(seen[7].title, /git status/);
	assert.deepEqual(
		store.read("Global", cwd).map((p) => p.text),
		["git status"],
	);
});

test("an expired Bypass dialog cannot confirm", async (t) => {
	const { cwd, store } = fixture(t);
	let now = 0;
	let selected = 0;
	const { ctx } = ui(
		cwd,
		["Approve & Bypass", "Approve & Register"],
		[],
		() => {
			if (++selected === 2) now = 6000;
		},
	);
	const result = await showApprovalPrompt(action, assessment, undefined, ctx, {
		bypass: {
			patterns: ["git status *"],
			operations,
			store,
			prepare: () => assert.fail("expired"),
		},
		timeoutSeconds: 5,
		now: () => now,
	});
	assert.equal(result.kind, "declined");
	assert.deepEqual(store.read("Session", cwd), []);
});

test("TUI config keeps an editable draft and scope on the same screen", async (t) => {
	initTheme("dark");
	const { cwd, store } = fixture(t);
	let calls = 0;
	const ctx = {
		cwd,
		mode: "tui",
		ui: {
			custom: async (
				factory: (
					tui: TUI,
					theme: unknown,
					keys: unknown,
					done: (value: boolean) => void,
				) => Editor,
			) => {
				if (++calls === 1) return "Approve & Bypass";
				return new Promise<boolean>((resolve) => {
					const editor = factory(
						{
							terminal: { rows: 12 },
							requestRender: () => {},
						} as unknown as TUI,
						{ fg: (_color: string, text: string) => text },
						{},
						resolve,
					);
					assert.match(editor.render(35).join("\n"), /Bypass — Session/);
					editor.handleInput("\t");
					assert.match(editor.render(35).join("\n"), /Bypass — Project/);
					assert.equal(editor.getText(), "git status *");
					editor.setText("git status\ngit diff");
					editor.handleInput("\x13");
					editor.handleInput("\x13");
				});
			},
		},
	} as unknown as ExtensionContext;
	let prepared = 0;
	const result = await showApprovalPrompt(action, assessment, undefined, ctx, {
		bypass: {
			patterns: ["git status *"],
			operations,
			store,
			prepare: () => {
				prepared++;
			},
		},
	});
	assert.equal(result.kind, "approved");
	assert.equal(prepared, 1);
	assert.deepEqual(
		store.read("Project", cwd).map((p) => p.text),
		["git status", "git diff"],
	);
});

test("management adds, edits, and requires confirmation before clearing a scope", async (t) => {
	const { cwd, store } = fixture(t);
	const { ctx } = ui(
		cwd,
		[
			"Session",
			"Edit patterns",
			"Session",
			"Edit patterns",
			"Session",
			"Clear all",
			"No",
			"Session",
			"Clear all",
			"Yes",
			undefined,
		],
		["git status *\ngit diff *", "git status"],
	);
	await manageBypass(store, ctx);
	assert.deepEqual(store.read("Session", cwd), []);
});
