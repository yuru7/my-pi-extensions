import {
	forEachChild,
	parse,
	type Assignment,
	type Redirection,
	type SyntaxNode,
	type Word,
	type WordPart,
} from "unbash";
import {
	literalWord,
	matchesBypass,
	type BypassPattern,
} from "./bypass-pattern.ts";

export interface Operation {
	id: number;
	kind: string;
	parent: number;
	detail?: unknown;
	/** Original text for user-facing references; not sent in operation lines. */
	sourceText?: string;
	argv?: readonly (string | undefined)[];
	bypassed?: boolean;
	structural?: boolean;
}

export interface ShellReview {
	operations: Operation[];
	text: string;
	reviewIds: number[];
	skip: boolean;
}

interface State {
	values: Map<string, string | null>; // absent = unknown, null = known unset
	readonly: Set<string>;
	exported: Set<string>;
	blocked: boolean;
}

const SHELLS = new Set(["bash", "sh", "dash", "ksh", "zsh", "fish"]);
const WRAPPERS = new Set([
	"command",
	"env",
	"timeout",
	"sudo",
	"ssh",
	"aws-vault",
	"xargs",
	"find",
	"exec",
	"builtin",
	"nohup",
	"nice",
	"doas",
	"su",
]);
const MUTATORS = new Set([
	"alias",
	"unalias",
	"hash",
	"cd",
	"pushd",
	"popd",
	"set",
	"shopt",
	"trap",
	"read",
	"readarray",
	"mapfile",
	"declare",
	"typeset",
	"local",
	"let",
	"printf",
	"getopts",
	"wait",
	"test",
	"[",
	"fc",
	"eval",
	"source",
	".",
	"enable",
	"exec",
	"builtin",
	"command",
	"umask",
	"ulimit",
]);
const IDENTIFIER = /^[a-zA-Z_][a-zA-Z_0-9]*$/;
// Ordinary scalar names only. Special variables and exported startup/loader
// configuration must remain visible to the reviewer and invalidate identity.
const ordinary = (name: string) =>
	IDENTIFIER.test(name) &&
	!/^(?:BASH|LD_|DYLD_|GLOB|LC_|SHELLOPTS$|BASHOPTS$|PATH$|IFS$|ENV$|CDPATH$|PWD$|OLDPWD$|HOME$|LANG$|LANGUAGE$|POSIXLY_CORRECT$|SHELL$|OPT|PROMPT|PS[0-9]|SHLVL$|COMP_|READLINE_|HIST|RANDOM$|SRANDOM$|SECONDS$|LINENO$|PIPESTATUS$|DIRSTACK$|GROUPS$|EUID$|UID$|PPID$|FUNCNAME$|COPROC$|_|TMOUT$)/.test(
		name,
	);
const fresh = (): State => ({
	values: new Map(),
	readonly: new Set(),
	exported: new Set(),
	blocked: false,
});
const clone = (state: State): State => ({
	values: new Map(state.values),
	readonly: new Set(state.readonly),
	exported: new Set(state.exported),
	blocked: state.blocked,
});
function invalidate(state: State): void {
	state.values.clear();
	state.blocked = true;
}
function merge(state: State, paths: State[]): void {
	state.blocked = paths.some((path) => path.blocked);
	state.values = new Map(
		[...paths[0].values].filter(([name, value]) =>
			paths.every((path) => path.values.get(name) === value),
		),
	);
	state.readonly = new Set(paths.flatMap((path) => [...path.readonly]));
	state.exported = new Set(paths.flatMap((path) => [...path.exported]));
}

export const MAX_REVIEW_SOURCE = 16_000;

/** Read every lazy child, including nested parser diagnostics, before using any result. */
export function analyzeShell(
	source: string,
	patterns: readonly BypassPattern[] = [],
	allowCandidates = true,
): ShellReview | undefined {
	if (source.length > MAX_REVIEW_SOURCE || source.includes("\0")) return;
	const operations: Operation[] = [];
	let nodes = 0;
	let parses = 0;
	let currentSource = source;
	const root = fresh();
	const unsupported = (): never => {
		throw new Error("Unsupported or limited Bash analysis");
	};
	function validate(node: SyntaxNode, depth: number): void {
		if (++nodes > 2048 || depth > 48) unsupported();
		if (node.type === "Script" && node.errors?.length) unsupported();
		if (node.type === "Unknown") unsupported();
		forEachChild(node, (child) => validate(child, depth + 1));
	}
	function add(kind: string, parent: number, detail?: unknown): Operation {
		if (operations.length >= 128) return unsupported();
		const operation = { id: operations.length + 1, kind, parent, detail };
		operations.push(operation);
		return operation;
	}
	// Literal output plus a reference to each reviewed expansion. Non-literal
	// words never contribute to the fixed prefix of a Bypass pattern.
	function expansion(
		part: WordPart,
		state: State,
		parent: number,
		quoted: boolean,
	): string | undefined {
		const name =
			part.type === "SimpleExpansion"
				? part.text.slice(1)
				: part.type === "ParameterExpansion" &&
					  !part.prefix &&
					  !part.index &&
					  !part.operation
					? part.parameter
					: undefined;
		if (name && ordinary(name) && !state.blocked) {
			const known = state.values.get(name);
			if (
				typeof known === "string" &&
				(quoted || /^[a-zA-Z0-9_./:@%+,=-]+$/.test(known))
			)
				return known;
		}
		if (part.type === "Literal" || part.type === "SingleQuoted")
			return part.value;
		if (
			part.type === "CommandExpansion" ||
			part.type === "ProcessSubstitution"
		) {
			if (
				!part.script ||
				(part.type === "CommandExpansion" && part.text.startsWith("${"))
			)
				return unsupported();
			const operation = add(
				part.type === "CommandExpansion" ? "subst" : "process_subst",
				parent,
				part.type === "ProcessSubstitution" ? part.operator : undefined,
			);
			walk(part.script, clone(state), operation.id);
			return;
		}
		// These forms can hide nested execution or have parent-shell side effects
		// that this walk does not model; review the original command without Bypass.
		if (
			part.type === "ArithmeticExpansion" ||
			part.type === "LocaleString" ||
			part.type === "AnsiCQuoted" ||
			part.type === "BraceExpansion" ||
			part.type === "ExtendedGlob" ||
			(part.type === "Glob" && part.kind === "bracket") ||
			(part.type === "ParameterExpansion" &&
				(part.index || part.operation || part.prefix))
		)
			return unsupported();
		add("dynamic", parent, [part.type, part.text, quoted]);
	}
	function word(
		node: Word,
		state: State,
		parent: number,
		assignment = false,
	): string | undefined {
		// Treat possible tilde expansion as unsupported rather than dropping
		// subsequent expansions or claiming a literal assignment value.
		if (node.text.startsWith("~") || (assignment && node.text.includes(":~")))
			return unsupported();
		const literal = literalWord(node);
		if (literal !== undefined) return literal;
		if (!node.parts?.length) {
			add("dynamic", parent, node.text);
			return;
		}
		let result = "";
		let known = true;
		const append = (part: WordPart, quoted: boolean) => {
			const value = expansion(part, state, parent, quoted);
			if (value === undefined) known = false;
			else result += value;
		};
		for (const part of node.parts) {
			if (part.type === "DoubleQuoted")
				for (const child of part.parts) append(child, true);
			else append(part, assignment);
		}
		return known ? result : undefined;
	}
	function assignment(
		node: Assignment,
		state: State,
		parent: number,
		mode: "local" | "temporary" | "export" | "readonly",
		expansionState = state,
	): void {
		if (node.index || node.value.type !== "Word") return unsupported();
		const n = operations.length;
		const value = word(node.value, expansionState, parent, true);
		const previous = state.values.get(node.name);
		const next = node.append
			? previous !== undefined && value !== undefined
				? (previous ?? "") + value
				: undefined
			: value;
		const clean =
			ordinary(node.name) &&
			!state.blocked &&
			!state.readonly.has(node.name) &&
			!Object.hasOwn(process.env, node.name);
		if (!clean) invalidate(state);
		else {
			if (next === undefined) state.values.delete(node.name);
			else state.values.set(node.name, next);
			if (mode === "readonly") state.readonly.add(node.name);
			if (mode === "export" || mode === "temporary")
				state.exported.add(node.name);
		}
		const op = add("assign", parent, [
			mode,
			node.name,
			node.append ? "+=" : "=",
			value ?? { raw: node.value.text },
		]);
		op.sourceText = currentSource.slice(node.pos, node.end);
		op.structural =
			mode === "local" &&
			clean &&
			!state.exported.has(node.name) &&
			next !== undefined &&
			operations.length === n + 1;
	}
	function redirect(node: Redirection, state: State, parent: number): void {
		const fd =
			node.descriptor?.type === "FileDescriptor"
				? node.descriptor.value
				: node.descriptor?.name;
		const operation = add(
			node.type === "HereDoc" ? "heredoc" : "redirect",
			parent,
		);
		operation.sourceText = currentSource.slice(
			node.pos, node.type === "HereDoc" ? node.delimiter?.end : node.end,
		);
		if (typeof fd === "string") invalidate(state);
		if (node.type === "HereDoc") {
			if (!node.delimiter || !node.closing) return unsupported();
			operation.detail = [
				node.operator,
				fd,
				node.delimiter.text,
				node.body.text,
			];
			for (const part of node.body.parts ?? [])
				expansion(part, state, operation.id, true);
		} else {
			if (!node.target) return unsupported();
			operation.detail = [
				node.operator,
				fd,
				word(node.target, state, operation.id) ?? { raw: node.target.text },
			];
		}
	}
	function command(
		argv: (string | undefined)[],
		display: unknown[],
		state: State,
		operation: Operation,
		depth: number,
	): void {
		if (depth > 8) return unsupported();
		const head = argv[0];
		const basename = head?.split("/").at(-1) ?? "";
		operation.detail = display;
		if (
			!head ||
			SHELLS.has(basename) ||
			basename === "eval" ||
			basename === "source" ||
			basename === "."
		) {
			operation.kind = "shell_exec";
			if (
				(head === "bash" || head === "sh" || head === "/bin/bash") &&
				argv[1] === "-c" &&
				argv[2] !== undefined &&
				!state.blocked
			) {
				operation.detail = [
					...display.slice(0, 2),
					{ script: true },
					...display.slice(3),
				];
				const child = fresh();
				// Child-shell values and readonly attributes are not assumed known.
				// Inherited exports still make subsequent assignments observable.
				child.exported = new Set(state.exported);
				parseScript(argv[2], child, operation.id);
			}
		} else if (WRAPPERS.has(basename)) {
			operation.kind = "wrapper";
			// Only POSIX `command` with no options, and the simple `env` form.
			if (
				(head === "command" || head === "env") &&
				argv[1] &&
				!/^[-]|=/.test(argv[1])
			) {
				command(
					argv.slice(1),
					display.slice(1),
					clone(state),
					add("cmd", operation.id),
					depth + 1,
				);
			}
		} else if (
			allowCandidates &&
			!state.blocked &&
			!MUTATORS.has(basename) &&
			!["export", "unset", "readonly"].includes(basename)
		) {
			operation.argv = argv;
			operation.bypassed = patterns.some((pattern) =>
				matchesBypass(pattern, argv),
			);
		}
	}
	function walk(node: SyntaxNode, state: State, parent: number): void {
		switch (node.type) {
			case "Script":
			case "CompoundList":
				for (const child of node.commands) walk(child, state, parent);
				break;
			case "Statement":
				if (node.background)
					walk(node.command, clone(state), add("background", parent).id);
				else walk(node.command, state, parent);
				break;
			case "Command": {
				if (!node.name) {
					// A failed redirection may prevent the assignment from taking effect.
					if (node.redirects.length) invalidate(state);
					for (const item of node.prefix) {
						if (item.type === "Assignment")
							assignment(item, state, parent, "local");
						else redirect(item, state, parent);
					}
					break;
				}
				const operation = add("cmd", parent);
				operation.sourceText = currentSource.slice(node.pos, node.end);
				const head = word(node.name, state, operation.id);
				const argv = [head];
				const display: unknown[] = [head ?? { raw: node.name.text }];
				const prefixState = clone(state);
				for (const item of node.prefix)
					if (item.type === "Assignment")
						assignment(item, prefixState, operation.id, "temporary");
				const declaration =
					node.name.text === head && (head === "export" || head === "readonly")
						? head
						: undefined;
				for (const item of node.args) {
					if (item.type === "Assignment") {
						if (!declaration) return unsupported();
						display.push({ assignment: item.text });
					} else {
						const value = word(item, state, operation.id);
						argv.push(value);
						display.push(value ?? { raw: item.text });
					}
				}
				const effective = clone(state);
				for (const item of node.redirects)
					redirect(item, effective, operation.id);
				effective.blocked ||= prefixState.blocked;
				effective.exported = prefixState.exported;
				command(argv, display, effective, operation, 0);
				if (
					!head ||
					MUTATORS.has(head) ||
					effective.blocked ||
					(!declaration && (head === "export" || head === "readonly"))
				)
					invalidate(state);
				if (declaration || head === "unset") {
					// Only uncomplicated literal operands. All other forms can modify
					// attributes or use array subscripts and are opaque to this pass.
					if (
						node.prefix.length ||
						node.redirects.length ||
						node.args.some(
							(item) =>
								item.type === "Word" && !ordinary(literalWord(item) ?? ""),
						)
					)
						invalidate(state);
					else {
						// Bash expands declaration operand RHSs before executing the builtin,
						// unlike a list of assignment prefixes, which expands left to right.
						const expansionState = clone(state);
						for (const item of node.args) {
							if (item.type === "Assignment" && declaration)
								assignment(
									item,
									state,
									operation.id,
									declaration,
									expansionState,
								);
							else if (item.type === "Word") {
								const name = literalWord(item)!;
								if (head === "unset" && !state.readonly.has(name)) {
									state.values.set(name, null);
									state.exported.delete(name);
								}
								if (head === "export") state.exported.add(name);
								if (head === "readonly") state.readonly.add(name);
							}
						}
					}
				}
				break;
			}
			case "AndOr": {
				const op = add("conditional", parent, node.operators);
				for (const [index, child] of node.commands.entries()) {
					if (index === 0) walk(child, state, op.id);
					else {
						const branch = clone(state);
						walk(child, branch, op.id);
						merge(state, [clone(state), branch]);
					}
				}
				break;
			}
			case "Pipeline": {
				const op = add("pipe", parent, [
					node.operators,
					node.prefixes.map((p) => [
						p.type,
						p.type === "Time" ? Boolean(p.posix) : undefined,
					]),
				]);
				if (node.commands.length === 1) walk(node.commands[0], state, op.id);
				else {
					for (const child of node.commands) walk(child, clone(state), op.id);
					// lastpipe can execute the final stage in the parent shell.
					invalidate(state);
				}
				break;
			}
			case "Subshell":
			case "BraceGroup":
				walk(
					node.body,
					node.type === "Subshell" ? clone(state) : state,
					add(node.type === "Subshell" ? "subshell" : "group", parent).id,
				);
				break;
			case "Redirected": {
				const op = add("redirected", parent);
				for (const item of node.redirects) redirect(item, state, op.id);
				if (node.command.type !== "Subshell") invalidate(state);
				walk(node.command, state, op.id);
				break;
			}
			case "If": {
				const op = add("if", parent);
				const paths: State[] = [];
				for (const clause of [node, ...node.elif]) {
					walk(clause.clause, state, add("condition", op.id).id);
					const branch = clone(state);
					walk(clause.then, branch, add("then", op.id).id);
					paths.push(branch);
				}
				if (node.else) walk(node.else, state, add("else", op.id).id);
				merge(state, [...paths, clone(state)]);
				break;
			}
			case "Function": {
				invalidate(state);
				walk(
					node.body,
					clone(state),
					add("function", parent, node.name.text).id,
				);
				break;
			}
			case "For":
			case "While":
			case "Select": {
				const op = add(
					"loop",
					parent,
					node.type === "While"
						? node.kind
						: [node.type, node.name.text, node.wordlist?.map((w) => w.text)],
				);
				invalidate(state);
				if (node.type === "While")
					walk(node.clause, state, add("condition", op.id).id);
				else for (const item of node.wordlist ?? []) word(item, state, op.id);
				walk(node.body, state, add("body", op.id).id);
				break;
			}
			default:
				unsupported();
		}
	}
	function parseScript(code: string, state: State, parent: number): void {
		if (++parses > 5 || code.length > MAX_REVIEW_SOURCE || code.includes("\0"))
			return unsupported();
		const script = parse(code);
		validate(script, 0);
		const previousSource = currentSource;
		currentSource = code;
		try {
			walk(script, state, parent);
		} finally {
			currentSource = previousSource;
		}
	}
	try {
		parseScript(source, root, 0);
		const reviewIds = operations
			.filter((op) => !op.bypassed && !op.structural)
			.map((op) => op.id);
		const json = (value: unknown) =>
			JSON.stringify(value)
				.replaceAll("\u2028", "\\u2028")
				.replaceAll("\u2029", "\\u2029");
		const text = operations
			.map(
				(op) =>
					`${op.id} ${op.parent} ${op.kind}${op.bypassed ? " bypassed" : ""}${op.detail === undefined ? "" : ` ${json(op.detail)}`}`,
			)
			.join("\n");
		if (text.length > 32_000) return;
		return {
			operations,
			text,
			reviewIds,
			skip:
				operations.some((op) => op.bypassed) &&
				operations.every(
					(op) =>
						op.parent === 0 &&
						((op.kind === "cmd" && op.bypassed) ||
							(op.kind === "assign" && op.structural)),
				),
		};
	} catch {
		return;
	}
}
