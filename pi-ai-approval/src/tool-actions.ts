import { resolve } from "node:path";
// pi-lens-ignore: find-import-file-without-extension
import {
	isToolCallEventType,
	type SessionEntry,
	type ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import type { ReviewLevel } from "./config.ts";
import type { DirectoryScanCache } from "./directory-scan-cache.ts";
import {
	classifyMutationPath,
	classifyReadPath,
	directoryListingMayContainPrivatePath,
	directoryMayContainPrivatePath,
	grepScopeIncludesAgentAuth,
	isPrivateExemptScope,
	shouldReviewPath,
	targetsAgentAuth,
	type ReviewResult,
} from "./gate.ts";
import type { ReviewAction } from "./review.ts";
import {
	commandReferencesPrivateData,
	commandTargetsAgentAuth,
	resolvedArgumentTargetsAgentAuth,
	looksLikePrivateGlob,
} from "./shell-private-data.ts";
import { analyzeShell } from "./shell-review.ts";

export function toolCallTargetsAgentAuth(
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
): boolean {
	const path = typeof input.path === "string" ? input.path : undefined;
	if (path && targetsAgentAuth(path, cwd)) return true;
	if (tool === "grep") {
		return grepScopeIncludesAgentAuth(
			path || ".",
			cwd,
			typeof input.glob === "string" ? input.glob : undefined,
		);
	}
	if (
		(tool !== "bash" && tool !== "powershell") ||
		typeof input.command !== "string"
	) return false;
	const command = input.command;
	if (commandTargetsAgentAuth(command, cwd)) return true;
	// Static Bash analysis can reveal paths assembled from literals or variables.
	if (tool !== "bash" || !/[\\$'"`]/.test(command)) return false;
	const shell = analyzeShell(command, [], false);
	return shell?.operations.some(({ detail }) =>
		Array.isArray(detail) && detail.some((value) =>
			typeof value === "string" && resolvedArgumentTargetsAgentAuth(value, cwd),
		),
	) ?? false;
}

interface ToolCallBatchBranchEntry {
	type: string;
	id?: string;
	message?: { role?: string; content?: unknown };
}

export function toolCallBatchInfo(
	toolCallId: string,
	branch: ReadonlyArray<ToolCallBatchBranchEntry>,
): { id: string; isLast: boolean } {
	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (
			entry?.type !== "message" ||
			entry.message?.role !== "assistant" ||
			!Array.isArray(entry.message.content)
		) {
			continue;
		}
		const toolCallIds = entry.message.content.flatMap((block) => {
			if (
				typeof block !== "object" ||
				block === null ||
				!("type" in block) ||
				block.type !== "toolCall" ||
				!("id" in block) ||
				typeof block.id !== "string"
			) {
				return [];
			}
			return [block.id];
		});
		if (!toolCallIds.includes(toolCallId)) continue;
		return {
			id: entry.id ?? `tool-message:${toolCallIds[0] ?? toolCallId}`,
			isLast: toolCallIds.at(-1) === toolCallId,
		};
	}
	return { id: `tool-call:${toolCallId}`, isLast: true };
}

/**
 * Pi validates a clone of transcript arguments before running tool_call hooks.
 * Use only the current assistant message, never a matching ID in older turns.
 */
export function originalShellCommand(
	event: ToolCallEvent,
	branch: readonly SessionEntry[],
): string | undefined {
	if (
		("parentToolCallId" in event && event.parentToolCallId !== undefined) ||
		(event.toolName !== "bash" && event.toolName !== "powershell") ||
		typeof event.input.command !== "string"
	) {
		return undefined;
	}

	for (let index = branch.length - 1; index >= 0; index--) {
		const entry = branch[index];
		if (entry?.type !== "message") continue;
		const message = entry.message;
		if (message.role === "user") return undefined;
		if (message.role !== "assistant") continue;

		const matches = message.content.filter(
			(block) => block.type === "toolCall" && block.id === event.toolCallId,
		);
		const match = matches[0];
		if (
			matches.length !== 1 ||
			match?.type !== "toolCall" ||
			match.name !== event.toolName
		) {
			return undefined;
		}
		const command = match.arguments?.command;
		return typeof command === "string" ? command : undefined;
	}
	return undefined;
}

export function reviewerToolsForAction(
	action: ReviewAction,
): Array<"read" | "grep" | "find" | "ls"> | undefined {
	return action.payload.private_data_read === true ? [] : undefined;
}

export function actionFromToolCall(
	event: ToolCallEvent,
	cwd: string,
	rules: Record<string, ReviewLevel>,
	directoryScanCache?: DirectoryScanCache,
): ReviewAction | undefined {
	if (isToolCallEventType("bash", event)) {
		return shellCommandAction(
			"bash",
			event.input.command,
			cwd,
			rules["bash.command"] ?? "always",
		);
	}
	if (isToolCallEventType("powershell", event)) {
		return shellCommandAction(
			"powershell",
			event.input.command,
			cwd,
			rules["powershell.command"] ?? "always",
		);
	}
	if (isToolCallEventType("read", event)) {
		return pathReadAction(
			"read",
			event.input,
			cwd,
			rules["read.path"],
			directoryScanCache,
		);
	}
	if (isToolCallEventType("grep", event)) {
		return pathReadAction(
			"grep",
			{ ...event.input, path: event.input.path || "." },
			cwd,
			rules["grep.path"],
			directoryScanCache,
		);
	}
	if (isToolCallEventType("write", event)) {
		const target = classifyMutationPath(event.input.path, cwd);
		const level = rules["write.path"] ?? "outside-or-private";
		if (!shouldReviewMutationTarget(level, target)) return;
		return {
			tool: "write",
			payload: {
				path: target.absolutePath,
				content: event.input.content,
				review_reasons: target.reasons,
			},
			cwd,
		};
	}
	if (isToolCallEventType("edit", event)) {
		const target = classifyMutationPath(event.input.path, cwd);
		const level = rules["edit.path"] ?? "outside-or-private";
		if (!shouldReviewMutationTarget(level, target)) return;
		return {
			tool: "edit",
			payload: {
				path: target.absolutePath,
				edits: event.input.edits,
				review_reasons: target.reasons,
			},
			cwd,
		};
	}
	return pathReadAction(
		event.toolName,
		event.input as Record<string, unknown>,
		cwd,
		rules[`${event.toolName}.path`] ?? "private-only",
		directoryScanCache,
	);
}

/**
 * Shell tools carry a command string instead of a path, so both shells share
 * one routing shape: only `off` skips review, and a command that references
 * private data is marked for the restricted reviewer mode.
 */
function shellCommandAction(
	tool: "bash" | "powershell",
	command: string,
	cwd: string,
	level: ReviewLevel,
): ReviewAction | undefined {
	if (level === "off") return;
	return {
		tool,
		payload: {
			command,
			private_data_read: commandReferencesPrivateData(command, cwd),
		},
		cwd,
	};
}

function pathReadAction(
	tool: string,
	input: Record<string, unknown>,
	cwd: string,
	level: ReviewLevel = "private-only",
	directoryScanCache?: DirectoryScanCache,
): ReviewAction | undefined {
	const configuredPath =
		typeof input.path === "string" && input.path.trim()
			? input.path
			: undefined;
	const directorySearchTool =
		tool === "grep" || tool === "find" || tool === "ls";
	const path =
		configuredPath ??
		(level === "always" || directorySearchTool ? "." : undefined);
	if (!path) return;
	const target = classifyReadPath(path, cwd);
	const selector =
		tool === "grep"
			? input.glob
			: tool === "find"
				? input.pattern
				: undefined;
	const privateSelector =
		typeof selector === "string" &&
		looksLikePrivateGlob(selector) &&
		!isPrivateExemptScope(resolve(target.absolutePath, selector), cwd);
	const privateScope =
		tool === "ls"
			? directoryListingMayContainPrivatePath(
					path,
					cwd,
					typeof input.limit === "number" ? input.limit : undefined,
				)
			: directorySearchTool &&
				directoryMayContainPrivatePath(
					path,
					cwd,
					typeof selector === "string" ? selector : undefined,
					10_000,
					directoryScanCache,
				);
	if (!shouldReviewPath(level, target) && !privateSelector && !privateScope)
		return;
	return {
		tool,
		payload: {
			...input,
			path: target.absolutePath,
			review_reasons: target.reasons,
			review_level: level,
			private_data_read: target.private || privateSelector || privateScope,
		},
		cwd,
	};
}

function shouldReviewMutationTarget(
	level: ReviewLevel,
	target: ReturnType<typeof classifyMutationPath>,
): boolean {
	if (level === "always") return true;
	if (level === "outside-or-private")
		return target.outsideProject || target.sensitive || target.private;
	if (level === "private-only") return target.private;
	return false;
}

const DIRECTORY_SCAN_CACHE_SAFE_TOOLS = new Set(["read", "grep", "find", "ls"]);

export function shouldInvalidateDirectoryScanCache(toolName: string): boolean {
	return !DIRECTORY_SCAN_CACHE_SAFE_TOOLS.has(toolName);
}
