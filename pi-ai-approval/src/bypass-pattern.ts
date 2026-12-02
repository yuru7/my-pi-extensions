import { parse, type Word } from "unbash";

export interface BypassPattern {
	argv: readonly string[];
	tail: boolean;
	text: string;
}

export function literalWord(word: Word): string | undefined {
	if (word.text.startsWith("~")) return;
	if (
		word.parts?.some(
			(part) =>
				part.type !== "Literal" &&
				part.type !== "SingleQuoted" &&
				!(
					part.type === "DoubleQuoted" &&
					part.parts.every((child) => child.type === "Literal")
				),
		)
	)
		return;
	return word.value;
}

const RESERVED = new Set([
	"if",
	"then",
	"else",
	"elif",
	"fi",
	"case",
	"esac",
	"for",
	"select",
	"while",
	"until",
	"do",
	"done",
	"in",
	"time",
	"function",
	"coproc",
]);

function quote(value: string, index: number): string {
	const reservedHead =
		index === 0 &&
		(RESERVED.has(value) || /^[a-z_][a-z0-9_]*\+?=/i.test(value));
	return !reservedHead && /^[\w./:=+,@%\-]+$/.test(value)
		? value
		: `'${value.replaceAll("'", `'\\''`)}'`;
}

export function parseBypassPattern(input: string): BypassPattern {
	const text = input.trim();
	if (
		!text ||
		text.length > 2048 ||
		/[\u0000-\u001f\u007f\u0080-\u009f\u2028\u2029]/u.test(text)
	) {
		throw new Error(
			"Expected one nonempty pattern (at most 2048 characters, without control characters).",
		);
	}
	const script = parse(text);
	const statement = script.commands[0];
	const command = statement?.command;
	if (
		script.errors?.length ||
		script.shebang ||
		script.commands.length !== 1 ||
		statement?.background ||
		command?.type !== "Command" ||
		command.pos !== 0 ||
		command.end !== text.length ||
		command.prefix.length ||
		!command.name ||
		command.suffix.some((arg) => arg.type !== "Word")
	) {
		throw new Error(
			"Expected a command name and literal arguments, without shell operators.",
		);
	}
	const words = [command.name, ...command.args];
	const tail = words.at(-1)?.text === "*";
	if (tail) words.pop();
	const argv = words.map((word) => {
		const value = word.type === "Word" ? literalWord(word) : undefined;
		if (value === undefined)
			throw new Error(
				"Use literal arguments and an optional standalone final *.",
			);
		return value;
	});
	if (!argv[0]) throw new Error("A literal command name is required.");
	return {
		argv,
		tail,
		text: [...argv.map(quote), ...(tail ? ["*"] : [])].join(" "),
	};
}

export function exactBypassPattern(
	argv: readonly (string | undefined)[],
): BypassPattern | undefined {
	if (!argv.every((value) => typeof value === "string")) return;
	try {
		const pattern = parseBypassPattern(argv.map(quote).join(" "));
		if (matchesBypass(pattern, argv)) return pattern;
	} catch {
		// Not every argv can be represented as a one-line literal pattern.
	}
}

export function parseBypassLines(text: string): BypassPattern[] {
	if (text.length > 1_050_000)
		throw new Error("Bypass pattern list is too large.");
	const rules = new Map<string, BypassPattern>();
	for (const [index, line] of text.split(/\r?\n/).entries()) {
		if (!line.trim()) continue;
		try {
			const pattern = parseBypassPattern(line);
			rules.set(pattern.text, pattern);
			if (rules.size > 512)
				throw new Error("Too many Bypass patterns (maximum 512).");
		} catch (error) {
			throw new Error(`Line ${index + 1}: ${(error as Error).message}`);
		}
	}
	return [...rules.values()];
}

// Undefined marks the first word whose value or argument boundary is uncertain.
export function matchesBypass(
	pattern: BypassPattern,
	argv: readonly (string | undefined)[],
): boolean {
	return (
		(pattern.tail || argv.length === pattern.argv.length) &&
		pattern.argv.every((word, index) => word === argv[index])
	);
}
