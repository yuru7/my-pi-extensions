// Run with `node tests/fixtures/bash-review-benchmark.ts`. No commands are executed.
import { performance } from "node:perf_hooks";
import { parseBypassPattern } from "../../src/bypass-pattern.ts";
import { analyzeShell } from "../../src/shell-review.ts";

const corpus = [
	{ command: "git status --short", expected: "one cmd; clean read" },
	{
		command: "AWSI=aws-safety; $AWSI s3 ls",
		expected: "trusted static argv; skip",
	},
	{
		command: "AWSI=aws-safety; $AWSI run > /etc/passwd",
		expected: "trusted cmd, separate sensitive redirect",
	},
	{
		command:
			'aws-safety run "$(cat input.txt)" | grep result 2>&1 > output.txt',
		expected:
			"trusted cmd, substitution, pipe, other commands, ordered redirects, interaction",
	},
	{
		command: "aws-safety run | bash",
		expected:
			"trusted cmd, shell execution, pipeline code execution interaction",
	},
	{
		command: "if true; then AWSI=aws-safety; else AWSI=another; fi; $AWSI run",
		expected: "uncertain target; no matching command",
	},
	{
		command: 'printf "%s\\n" "$(echo x)" <(cat input.txt)',
		expected: "distinct substitution operations and data flow",
	},
	{
		command: 'aws-safety "${INPUT:-$(cat input.txt)}"',
		expected: "unsupported expansion; unstructured fallback",
	},
];
const rules = [parseBypassPattern("aws-safety *")];
const sizes = {
	raw: 0,
	prettyJson: 0,
	compactJson: 0,
	lines: 0,
	linesWithRaw: 0,
};
for (const { command, expected } of corpus) {
	const shell = analyzeShell(command, rules);
	if (!shell) {
		console.log({ command, expected, fallback: true });
		continue;
	}
	const operations = shell.operations.map(
		({ id, parent, kind, detail, bypassed }) => ({
			id,
			parent,
			kind,
			detail,
			...(bypassed ? { bypassed } : {}),
		}),
	);
	const payload = { operations, reviewIds: shell.reviewIds };
	const lines = `${shell.text}\nReview IDs: ${shell.reviewIds.join(",")}`;
	const raw = Buffer.byteLength(command);
	sizes.raw += raw;
	sizes.prettyJson += Buffer.byteLength(JSON.stringify(payload, null, 2));
	sizes.compactJson += Buffer.byteLength(JSON.stringify(payload));
	sizes.lines += Buffer.byteLength(lines);
	sizes.linesWithRaw += Buffer.byteLength(
		`${lines}\n${JSON.stringify(command)}`,
	);
	console.log({ command, expected, skip: shell.skip, ids: shell.reviewIds });
}
const analyzeCorpus = () => {
	for (const { command } of corpus) analyzeShell(command, rules);
};
for (let i = 0; i < 200; i++) analyzeCorpus();
const started = performance.now();
for (let i = 0; i < 2000; i++) analyzeCorpus();
console.log({
	node: process.version,
	bytes: sizes,
	meanMsPerCommand: (performance.now() - started) / (2000 * corpus.length),
});
