import { homedir } from "node:os";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	classifyReadPath,
	isPrivateExemptScope,
	pathPatternTargetsAgentAuth,
	targetsAgentAuth,
} from "./gate.ts";
import {
	PRIVATE_CONFIG_GLOB_DIRECTORY_CANDIDATES,
	PRIVATE_GLOB_DIRECTORY_CANDIDATES,
	PRIVATE_GLOB_FILE_CANDIDATES,
} from "./path-rules.ts";

/**
 * Conservatively identifies shell actions that reference deterministic private
 * paths. Literal path candidates are classified by the same classifyReadPath()
 * rules used for read/grep/find/ls tools; glob handling consumes the same rule
 * catalog through representative candidates.
 */
export function commandReferencesPrivateData(
	command: string,
	cwd: string,
): boolean {
	const expanded = expandShellVariableReferences(command);
	if (referencesDynamicPiPath(expanded, cwd)) return true;

	for (const token of shellEvidenceTokens(expanded)) {
		for (const candidate of tokenValueCandidates(token)) {
			if (!candidate) continue;
			if (
				pathPatternReferencesPrivateData(candidate) &&
				!isPrivateExemptScope(candidate, cwd)
			) return true;
			if (
				looksLikeLiteralPath(candidate) &&
				classifyReadPath(candidate, cwd).private
			) {
				return true;
			}
		}
	}
	return false;
}

/** Checks a resolved shell value without losing its argument boundary. */
export function resolvedArgumentReferencesPrivateData(
	value: string,
	cwd: string,
): boolean {
	if (!value) return false;
	const equals = value.startsWith("-") ? value.indexOf("=") : -1;
	return (
		classifyReadPath(value, cwd).private ||
		(equals >= 0 &&
			equals + 1 < value.length &&
			classifyReadPath(value.slice(equals + 1), cwd).private) ||
		commandReferencesPrivateData(value, cwd)
	);
}

export function looksLikePrivateGlob(glob: string): boolean {
	return pathPatternReferencesPrivateData(glob);
}

export function commandTargetsAgentAuth(command: string, cwd: string): boolean {
	return shellEvidenceTokens(expandShellVariableReferences(command)).some(
		(token) => resolvedArgumentTargetsAgentAuth(token, cwd),
	);
}

export function resolvedArgumentTargetsAgentAuth(value: string, cwd: string): boolean {
	return tokenValueCandidates(value).some((candidate) =>
		targetsAgentAuth(candidate, cwd) ||
		(hasGlobSyntax(candidate) && pathPatternTargetsAgentAuth(candidate, cwd)),
	);
}

/**
 * Expands home-directory references used by bash and PowerShell: `~`,
 * `$HOME`/`${HOME}`, and PowerShell `$env:NAME`/`${env:NAME}`. Known Windows
 * profile variables resolve to their profile locations; unknown variables stay
 * untouched, so an unrelated variable can never fabricate a private literal
 * path.
 */
function expandShellVariableReferences(value: string): string {
	return value
		.replace(
			/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}|\$env:([A-Za-z_][A-Za-z0-9_]*)/gi,
			(match, braced: string | undefined, plain: string | undefined) =>
				profileVariableValue(braced ?? plain) ?? match,
		)
		.replace(/\$\{PI_CODING_AGENT_DIR\}|\$PI_CODING_AGENT_DIR\b/g, () => getAgentDir())
		.replace(/\$\{HOME\}|\$HOME\b/gi, () => homedir())
		.replace(/(^|[\s'"=(])~(?=[\\/])/g, `$1${homedir()}`);
}

function profileVariableValue(name: string | undefined): string | undefined {
	switch (name?.toUpperCase()) {
		case "PI_CODING_AGENT_DIR":
			return getAgentDir();
		case "USERPROFILE":
		case "HOME":
			return homedir();
		case "APPDATA":
			return join(homedir(), "AppData", "Roaming");
		case "LOCALAPPDATA":
			return join(homedir(), "AppData", "Local");
		default:
			return undefined;
	}
}

function shellEvidenceTokens(command: string): string[] {
	const tokens: string[] = [];
	let current = "";
	let quote: "'" | '"' | undefined;
	const flush = () => {
		if (current) tokens.push(current);
		current = "";
	};

	for (let index = 0; index < command.length; index++) {
		const character = command[index];
		if (quote === "'") {
			if (character === "'") quote = undefined;
			else current += character;
			continue;
		}
		if (quote === '"') {
			if (character === '"') {
				quote = undefined;
				continue;
			}
			if (
				character === "\\" &&
				index + 1 < command.length &&
				/["$`\\\n]/.test(command[index + 1] ?? "")
			) {
				current += command[++index];
				continue;
			}
			current += character;
			continue;
		}
		if (character === "'" || character === '"') {
			quote = character;
			continue;
		}
		if (/\s/.test(character) || /[;|&<>()]/.test(character)) {
			flush();
			continue;
		}
		if (
			character === "\\" &&
			index + 1 < command.length &&
			/[\s'";|&<>()]/.test(command[index + 1] ?? "")
		) {
			current += command[++index];
			continue;
		}
		current += character;
	}
	flush();
	return tokens;
}

function tokenValueCandidates(token: string): string[] {
	const candidates = [token];
	const equals = token.lastIndexOf("=");
	if (equals >= 0 && equals < token.length - 1) {
		candidates.push(token.slice(equals + 1));
	}
	return candidates.map(cleanShellToken).filter(Boolean);
}

function cleanShellToken(token: string): string {
	return token
		.replace(/^[,:]+/, "")
		.replace(/,+$/, "")
		.trim();
}

function looksLikeLiteralPath(token: string): boolean {
	return (
		token.startsWith(".") ||
		token.startsWith("/") ||
		token.startsWith("~") ||
		token.startsWith("@") ||
		token.startsWith("file://") ||
		/^[a-z]:[\\/]/i.test(token) ||
		/^\\\\/.test(token) ||
		token.includes("/") ||
		token.includes("\\")
	);
}

function pathPatternReferencesPrivateData(expression: string): boolean {
	const tokens = [expression, ...expression.split(/[\s'"`;|&<>()]+/)]
		.map((token) => token.slice(token.lastIndexOf("=") + 1))
		.map(cleanShellToken)
		.filter(Boolean);
	return tokens.some((token) => {
		const segments = token
			.replace(/\\/g, "/")
			.toLowerCase()
			.split("/")
			.filter(Boolean);
		for (let index = 0; index < segments.length; index++) {
			const pattern = segments[index] ?? "";
			if (
				patternMatchesCandidates(
					pattern,
					PRIVATE_GLOB_CANDIDATES,
					PRIVATE_GLOB_CANDIDATE_SET,
				)
			) {
				return true;
			}
			if (
				index > 0 &&
				patternMatchesLiteral(segments[index - 1] ?? "", ".config") &&
				patternMatchesCandidates(
					pattern,
					PRIVATE_CONFIG_GLOB_DIRECTORY_CANDIDATES,
					PRIVATE_CONFIG_GLOB_CANDIDATE_SET,
				)
			) {
				return true;
			}
		}
		return false;
	});
}

// Hoisted once so hot shell scans never reallocate the candidate list.
const PRIVATE_GLOB_CANDIDATES: readonly string[] = [
	...PRIVATE_GLOB_DIRECTORY_CANDIDATES,
	...PRIVATE_GLOB_FILE_CANDIDATES,
];
const PRIVATE_GLOB_CANDIDATE_SET = new Set(
	PRIVATE_GLOB_CANDIDATES.map((candidate) => candidate.toLowerCase()),
);
const PRIVATE_CONFIG_GLOB_CANDIDATE_SET = new Set(
	PRIVATE_CONFIG_GLOB_DIRECTORY_CANDIDATES.map((candidate) =>
		candidate.toLowerCase(),
	),
);

function hasGlobSyntax(pattern: string): boolean {
	return /[*?\[{]/.test(pattern);
}

function patternMatchesLiteral(pattern: string, candidate: string): boolean {
	if (!hasGlobSyntax(pattern))
		return pattern.toLowerCase() === candidate.toLowerCase();
	return compileShellGlobMatchers(pattern).some((matcher) =>
		matcher.test(candidate),
	);
}

function patternMatchesCandidates(
	pattern: string,
	candidates: readonly string[],
	candidateSet: ReadonlySet<string>,
): boolean {
	// Patterns without glob syntax can only match by exact (case-insensitive)
	// equality, so a set lookup replaces one regex build per candidate.
	if (!hasGlobSyntax(pattern)) return candidateSet.has(pattern.toLowerCase());
	// One compiled matcher per brace expansion, tested against every
	// candidate — the same matches as compiling per candidate, with far fewer
	// RegExp constructions.
	const matchers = compileShellGlobMatchers(pattern);
	return matchers.some((matcher) =>
		candidates.some((candidate) => matcher.test(candidate)),
	);
}

function compileShellGlobMatchers(pattern: string): RegExp[] {
	const matchers: RegExp[] = [];
	for (const expanded of expandBracePatterns(pattern)) {
		const literal = expanded.replace(/\[[^\]]*\]/g, "").replace(/[*?]/g, "");
		if (literal.length === 0) continue;
		let source = "^";
		for (let index = 0; index < expanded.length; index++) {
			const character = expanded[index];
			if (character === "*") {
				source += ".*";
			} else if (character === "?") {
				source += ".";
			} else if (character === "[") {
				const close = expanded.indexOf("]", index + 1);
				if (close < 0) {
					source += "\\[";
					continue;
				}
				let content = expanded.slice(index + 1, close);
				if (content.startsWith("!")) content = `^${content.slice(1)}`;
				source += `[${content}]`;
				index = close;
			} else {
				source += escapeRegExp(character);
			}
		}
		try {
			matchers.push(new RegExp(`${source}$`, "i"));
		} catch {
			// An uncompilable branch matches nothing, as before; other
			// brace branches are still tried.
		}
	}
	return matchers;
}

function expandBracePatterns(pattern: string, depth = 0): string[] {
	if (depth >= 2) return [pattern];
	const match = /\{([^{}]+)\}/.exec(pattern);
	if (!match || match.index === undefined) return [pattern];
	const options = match[1].split(",");
	if (options.length === 0 || options.length > 16) return [pattern];
	const prefix = pattern.slice(0, match.index);
	const suffix = pattern.slice(match.index + match[0].length);
	return options.flatMap((option) =>
		expandBracePatterns(`${prefix}${option}${suffix}`, depth + 1),
	);
}

function referencesDynamicPiPath(command: string, cwd: string): boolean {
	const piTokens = shellEvidenceTokens(command)
		.flatMap(tokenValueCandidates)
		.filter((token) => token.toLowerCase().includes(".pi"));
	if (piTokens.some((token) => {
		if (/[$`]/.test(token)) return true;
		if (!hasGlobSyntax(token)) return false;
		return !isPrivateExemptScope(token, cwd) || pathPatternTargetsAgentAuth(token, cwd);
	})) return true;

	const assignments = command.matchAll(
		/(?:^|[;\s])([a-z_][a-z0-9_]*)\s*=\s*["']?([^;\s"']*\.pi[^;\s"']*)/gi,
	);
	for (const assignment of assignments) {
		const variable = assignment[1];
		if (!variable) continue;
		const remaining = command.slice(
			(assignment.index ?? 0) + assignment[0].length,
		);
		const variableReference = new RegExp(
			`\\$(?:${escapeRegExp(variable)}\\b|\\{${escapeRegExp(variable)}\\})`,
		);
		if (variableReference.test(remaining)) return true;
	}
	return false;
}

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
