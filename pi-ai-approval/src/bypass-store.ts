import { randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";
import { parseBypassPattern, type BypassPattern } from "./bypass-pattern.ts";
import { CONFIG_FILE_NAME, LEGACY_CONFIG_FILE_NAME } from "./config.ts";

export const BYPASS_SCOPES = ["Session", "Project", "Global"] as const;
export type BypassScope = (typeof BYPASS_SCOPES)[number];

function projectRoot(cwd: string): string {
	for (let dir = resolve(cwd); ; dir = dirname(dir)) {
		if (existsSync(join(dir, ".git"))) return dir;
		if (dirname(dir) === dir) return resolve(cwd);
	}
}

function readFile(path: string): {
	raw: string | undefined;
	config: Record<string, unknown>;
} {
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT")
			return { raw: undefined, config: {} };
		throw error;
	}
	const config: unknown = JSON.parse(raw);
	if (!config || typeof config !== "object" || Array.isArray(config))
		throw new Error("Expected a JSON object");
	return { raw, config: config as Record<string, unknown> };
}

function normalize(values: readonly unknown[]): BypassPattern[] {
	if (values.length > 512)
		throw new Error("Too many Bypass patterns (maximum 512)");
	const unique = new Map<string, BypassPattern>();
	for (const [index, value] of values.entries()) {
		try {
			if (typeof value !== "string") throw new Error("Expected a string");
			const pattern = parseBypassPattern(value);
			unique.set(pattern.text, pattern);
		} catch (error) {
			throw new Error(`Pattern ${index + 1}: ${(error as Error).message}`);
		}
	}
	return [...unique.values()];
}

function patterns(config: Record<string, unknown>): BypassPattern[] {
	if (!Object.hasOwn(config, "bypassCommands")) return [];
	if (!Array.isArray(config.bypassCommands))
		throw new Error("bypassCommands must be an array");
	return normalize(config.bypassCommands);
}

export class BypassStore {
	private session: BypassPattern[] = [];
	generation = 0;

	private readonly agentDir?: string;

	constructor(agentDir?: string) {
		this.agentDir = agentDir;
	}

	clear(): void {
		this.session = [];
		this.generation++;
	}

	location(scope: BypassScope, cwd: string): string {
		return scope === "Session"
			? "Current session (memory only)"
			: this.path(scope, cwd);
	}

	private path(scope: Exclude<BypassScope, "Session">, cwd: string): string {
		return scope === "Global"
			? join(this.agentDir ?? getAgentDir(), CONFIG_FILE_NAME)
			: join(projectRoot(cwd), CONFIG_DIR_NAME, CONFIG_FILE_NAME);
	}

	read(scope: BypassScope, cwd: string): BypassPattern[] {
		return scope === "Session"
			? [...this.session]
			: patterns(readFile(this.path(scope, cwd)).config);
	}

	load(cwd: string): {
		patterns: BypassPattern[];
		askOnly: boolean;
		warnings: string[];
	} {
		const warnings: string[] = [];
		const all = new Map(this.session.map((pattern) => [pattern.text, pattern]));
		let askOnly = true;
		for (const scope of ["Global", "Project"] as const) {
			const path = this.path(scope, cwd);
			try {
				const { config } = readFile(path);
				for (const rule of patterns(config)) all.set(rule.text, rule);
				if (config.bypassCandidatesAskOnly !== undefined) {
					if (typeof config.bypassCandidatesAskOnly !== "boolean")
						warnings.push(`${path}: bypassCandidatesAskOnly must be boolean`);
					else askOnly = config.bypassCandidatesAskOnly;
				}
			} catch (error) {
				warnings.push(`${path}: ${(error as Error).message}`);
			}
		}
		return { patterns: [...all.values()], askOnly, warnings };
	}

	append(scope: BypassScope, cwd: string, values: readonly string[]): void {
		this.update(scope, cwd, (current) => [...current, ...values]);
	}

	replace(
		scope: BypassScope,
		cwd: string,
		expected: readonly string[],
		values: readonly string[],
	): void {
		this.update(scope, cwd, (current) => {
			if (JSON.stringify(current) !== JSON.stringify(expected))
				throw new Error("Rules changed while editing; reopen the editor");
			return values;
		});
	}

	private update(
		scope: BypassScope,
		cwd: string,
		edit: (current: string[]) => readonly string[],
	): void {
		if (scope === "Session") {
			this.session = normalize(
				edit(this.session.map((pattern) => pattern.text)),
			);
			return;
		}
		if (scope !== "Project" && scope !== "Global")
			throw new Error("Invalid Bypass scope");
		const path = this.path(scope, cwd);
		mkdirSync(dirname(path), { recursive: true });
		const lockPath = `${path}.lock`;
		const lock = openSync(lockPath, "wx", 0o600);
		const temp = `${path}.${randomUUID()}.tmp`;
		try {
			const { raw, config } = readFile(path);
			// Creating the standard global file makes it win over the legacy file.
			// Preserve the effective policy instead of shadowing it with just rules.
			const legacyPath =
				scope === "Global" && raw === undefined
					? join(dirname(path), LEGACY_CONFIG_FILE_NAME)
					: undefined;
			const legacy = legacyPath ? readFile(legacyPath) : undefined;
			const updated = {
				...(legacy?.config ?? config),
				bypassCommands: normalize(
					edit(patterns(config).map((pattern) => pattern.text)),
				).map((pattern) => pattern.text),
			};
			writeFileSync(temp, `${JSON.stringify(updated, null, 2)}\n`, {
				flag: "wx",
				mode: 0o600,
			});
			if (
				readFile(path).raw !== raw ||
				(legacyPath && readFile(legacyPath).raw !== legacy?.raw)
			)
				throw new Error("Configuration changed while saving; retry");
			renameSync(temp, path);
		} finally {
			try {
				unlinkSync(temp);
			} catch {
				/* File was not created or already moved. */
			}
			closeSync(lock);
			try {
				unlinkSync(lockPath);
			} catch {
				/* A remaining lock prevents further writes. */
			}
		}
	}
}
