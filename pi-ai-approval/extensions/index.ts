// pi-lens-ignore: find-import-file-without-extension
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	SettingsManager,
	type ExtensionAPI,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { collectActionReasoning } from "../src/action-reasoning.ts";
import {
	collectReviewMessages,
	DIRECT_USER_INPUT_ENTRY_TYPE,
	DirectUserInputTracker,
} from "../src/authorization-provenance.ts";
import { ApprovalQueue, showApprovalPrompt } from "../src/approval-prompt.ts";
import {
	buildDefaultConfigFile,
	loadApprovalConfig,
	type ApprovalConfig,
} from "../src/config.ts";
import { DirectoryScanCache } from "../src/directory-scan-cache.ts";
import {
	DenialCircuitBreaker,
	ReviewBatchTracker,
	circuitOutcomeForReview,
	type ReviewDecisionResult,
	type ReviewResult,
} from "../src/gate.ts";
import {
	showApprovalConfiguration,
	syncReviewerRuntimeHealth,
} from "../src/reviewer-status.ts";
import {
	buildPrivateDataReviewSystemPrompt,
	buildReviewSystemPrompt,
} from "../src/policy.ts";
import {
	formatReviewResult,
	rejectionReason,
	reviewResultDiagnostic,
} from "../src/review-presentation.ts";
import { BypassStore } from "../src/bypass-store.ts";
import { manageBypass, type BypassRegistration } from "../src/bypass-ui.ts";
import { analyzeShell, type ShellReview } from "../src/shell-review.ts";
import { resolvedArgumentReferencesPrivateData } from "../src/shell-private-data.ts";
import {
	aggregateAssessment,
	registrationCandidates,
	STRUCTURED_REVIEW_GUIDANCE,
} from "../src/structured-review.ts";
import type { ReviewAction, ReviewMessage } from "../src/review.ts";
import {
	buildReviewerChannels,
	reviewerChannelIdentity,
	reviewerChannelLabel,
	runReviewWithFallbackChain,
	shouldFallbackReview,
	type ReviewerChannel,
} from "../src/reviewer-channels.ts";
import { ReviewerSessionController } from "../src/reviewer-session.ts";
import {
	actionFromToolCall,
	originalShellCommand,
	reviewerToolsForAction,
	shouldInvalidateDirectoryScanCache,
	toolCallBatchInfo,
	toolCallTargetsAgentAuth,
} from "../src/tool-actions.ts";
import {
	lockAllowedToolInput,
	lockReviewedToolInput,
	snapshotToolInput,
} from "../src/tool-input-lock.ts";

export { applyRiskPolicy, resolveRiskAction } from "../src/risk-policy.ts";
export {
	reviewerHealth,
	runReviewWithFallbackChain,
	shouldFallbackReview,
	type ReviewerChannel,
} from "../src/reviewer-channels.ts";
export {
	actionFromToolCall,
	reviewerToolsForAction,
	shouldInvalidateDirectoryScanCache,
	toolCallBatchInfo,
} from "../src/tool-actions.ts";
export {
	lockAllowedToolInput,
	lockReviewedToolInput,
} from "../src/tool-input-lock.ts";

export interface AiApprovalOptions {
	directoryScanCache?: DirectoryScanCache;
}

/**
 * `/pi-ai-approval init` asks a plain file-overwrite question, so it keeps its own
 * No/Yes wording instead of the tool approval choices.
 */
const OVERWRITE_CONFIRMATION_CHOICES = ["No", "Yes"] as const;

/** Settings that change the shell program or prepend code invalidate this analysis. */
function usesDefaultBash(ctx: ExtensionContext): boolean {
	if (process.platform === "win32" || !existsSync("/bin/bash")) return false;
	const settings = SettingsManager.create(ctx.cwd, undefined, {
		projectTrusted: ctx.isProjectTrusted(),
	});
	return (
		!settings.drainErrors().length &&
		!settings.getShellPath() &&
		!settings.getShellCommandPrefix()
	);
}

/** Run existing containment checks on literal paths revealed by analysis as well. */
function referencesResolvedPrivateData(
	shell: ShellReview,
	cwd: string,
): boolean {
	return shell.operations.some(
		(op) =>
			Array.isArray(op.detail) &&
			op.detail.some(
				(value) =>
					typeof value === "string" &&
					resolvedArgumentReferencesPrivateData(value, cwd),
			),
	);
}

// Extension wiring intentionally coordinates lifecycle, UI, policy, and reviewer state.
// pi-lens-ignore: high-complexity, high-fan-out
export default function aiApproval(
	pi: ExtensionAPI,
	options: AiApprovalOptions = {},
) {
	type ApprovalCommandContext = Parameters<
		Parameters<typeof pi.registerCommand>[1]["handler"]
	>[1];

	let temporaryBypassActive = false;
	// Pi can retain its startup settings in memory after a settings file changes.
	// Once a non-default shell is observed, do not re-enable Bash analysis on disk evidence alone.
	let nonDefaultBashObserved = false;
	let configurationWarningKey: string | undefined;
	const reviewerSwitchNoticeKeys = new Set<string>();
	const controllers = new Map<string, ReviewerSessionController>();
	let controllerContextKey: string | undefined;
	const circuitBreaker = new DenialCircuitBreaker();
	const reviewBatches = new ReviewBatchTracker();
	const approvalQueue = new ApprovalQueue();
	const bypassStore = new BypassStore();
	const directoryScanCache =
		options.directoryScanCache ?? new DirectoryScanCache();
	const directUserInputTracker = new DirectUserInputTracker();

	const showBypassWarning = (ctx: ExtensionContext) => {
		ctx.ui.setWidget(
			"ai-approval-bypass",
			[
				ctx.ui.theme.fg(
					"warning",
					"⚠ AI Approval is BYPASSED — run /pi-ai-approval enable",
				),
			],
			{ placement: "belowEditor" },
		);
	};

	const clearBypassWarning = (ctx: ExtensionContext) => {
		ctx.ui.setWidget("ai-approval-bypass", undefined);
	};

	const disposeReviewerControllers = () => {
		for (const controller of controllers.values()) controller.dispose();
		controllers.clear();
		controllerContextKey = undefined;
	};

	const resetRuntime = () => {
		disposeReviewerControllers();
		temporaryBypassActive = false;
		configurationWarningKey = undefined;
		reviewerSwitchNoticeKeys.clear();
		circuitBreaker.reset();
		reviewBatches.reset();
		directoryScanCache.clear();
		directUserInputTracker.reset();
		bypassStore.clear();
	};

	const syncConfigurationWarnings = (
		ctx: ExtensionContext,
		warnings: string[],
	) => {
		const nextKey = warnings.length > 0 ? warnings.join("\n") : undefined;
		if (!nextKey) {
			configurationWarningKey = undefined;
			return;
		}
		if (configurationWarningKey === nextKey) return;
		configurationWarningKey = nextKey;
		ctx.ui.notify(
			["AI Approval configuration warning:", ...warnings].join("\n"),
			"warning",
		);
	};

	const notifyReviewerSwitch = (
		ctx: ExtensionContext,
		from: ReviewerChannel,
		to: ReviewerChannel,
	) => {
		const key = `${from.role}:${from.modelSpec}→${to.role}:${to.modelSpec}`;
		if (reviewerSwitchNoticeKeys.has(key)) return;
		reviewerSwitchNoticeKeys.add(key);
		ctx.ui.notify(
			to.role === "current-model"
				? `AI Approval · configured reviewer channels unavailable; using current session model ${to.modelSpec}.`
				: `AI Approval · primary reviewer unavailable; using configured fallback ${to.modelSpec}.`,
			"warning",
		);
	};

	const finishReviewBatch = (batchId: string, ctx: ExtensionContext) => {
		const adverse = reviewBatches.finish(batchId);
		if (adverse !== undefined && circuitBreaker.record(adverse)) ctx.abort();
	};

	// A batch can start under review and end while bypass is active.
	const finishPendingBatch = (toolCallId: string, ctx: ExtensionContext) => {
		if (!reviewBatches.hasPending()) return;
		const batch = toolCallBatchInfo(toolCallId, ctx.sessionManager.getBranch());
		if (batch.isLast) finishReviewBatch(batch.id, ctx);
	};

	const statusCallbacks = {
		syncConfigurationWarnings: (ctx: ExtensionContext, warnings: string[]) =>
			syncConfigurationWarnings(ctx, [
				...warnings,
				...bypassStore.load(ctx.cwd).warnings,
			]),
		notifyReviewerSwitch,
	};

	pi.on("session_start", (_event, ctx) => {
		const wasBypassed = temporaryBypassActive;
		resetRuntime();
		if (wasBypassed) clearBypassWarning(ctx);
		nonDefaultBashObserved ||= !usesDefaultBash(ctx);
		syncReviewerRuntimeHealth(ctx, statusCallbacks, true);
	});
	pi.on("session_shutdown", (_event, ctx) => {
		resetRuntime();
		clearBypassWarning(ctx);
	});
	pi.on("input", (event) => {
		directUserInputTracker.observe(event);
	});
	pi.on("before_agent_start", (event) => {
		directUserInputTracker.confirmPrompt(event.prompt);
		// Temporary bypass is intentionally UI/control-plane state only. Do not
		// inject it into model context or treat it as additional authorization.
		circuitBreaker.reset();
		reviewBatches.reset();
		directoryScanCache.clear();
	});
	pi.on("message_start", (event) => {
		if (event.message.role !== "user") return;
		const record = directUserInputTracker.recordForMessage(event.message);
		if (record) pi.appendEntry(DIRECT_USER_INPUT_ENTRY_TYPE, record);
	});

	const setTemporaryBypass = async (
		nextActive: boolean,
		ctx: ApprovalCommandContext,
	): Promise<void> => {
		if (nextActive && ctx.mode !== "tui") {
			throw new Error(
				"Temporary AI Approval bypass requires interactive TUI mode so the persistent warning remains visible.",
			);
		}
		if (temporaryBypassActive === nextActive) {
			if (nextActive) showBypassWarning(ctx);
			else clearBypassWarning(ctx);
			ctx.ui.notify(
				nextActive
					? "AI Approval is already temporarily bypassed. Run /pi-ai-approval enable to restore protection."
					: "AI Approval is already enabled.",
				nextActive ? "warning" : "info",
			);
			return;
		}

		// Switching modes must not interrupt an in-flight review.
		if (ctx.isIdle()) disposeReviewerControllers();
		reviewerSwitchNoticeKeys.clear();
		directoryScanCache.clear();
		if (nextActive) {
			temporaryBypassActive = true;
			showBypassWarning(ctx);
			ctx.ui.notify(
				[
					"AI Approval is temporarily BYPASSED.",
					"Covered agent tool calls will proceed without automated review until /pi-ai-approval enable.",
					"This does not grant the agent additional authorization, and the bypass resets automatically when the Pi session runtime reloads or is replaced.",
				].join("\n"),
				"warning",
			);
			return;
		}

		temporaryBypassActive = false;
		clearBypassWarning(ctx);
		syncReviewerRuntimeHealth(ctx, statusCallbacks);
		ctx.ui.notify(
			"AI Approval is enabled again. Covered agent tool calls once again require review.",
			"info",
		);
	};

	/**
	 * Writes the documented default configuration via `/pi-ai-approval init`.
	 * The destination is chosen interactively and an existing file is never
	 * overwritten without an explicit Yes (fail closed).
	 */
	const writeDefaultConfiguration = async (
		ctx: ApprovalCommandContext,
	): Promise<void> => {
		const config = loadApprovalConfig({
			cwd: ctx.cwd,
			projectTrusted: ctx.isProjectTrusted(),
		});
		const globalHint =
			config.globalConfigPath !== config.globalPath
				? "  (takes precedence over the existing legacy file)"
				: config.globalConfigPresent
					? "  (exists)"
					: "";
		const destinations = [
			{
				project: true,
				path: config.projectPath,
				label: `Project: ${config.projectPath}${existsSync(config.projectPath) ? "  (exists)" : ""}`,
			},
			{
				project: false,
				path: config.globalPath,
				label: `Global: ${config.globalPath}${globalHint}`,
			},
		];
		let choice: string | undefined;
		try {
			choice = await ctx.ui.select(
				"Write the default configuration to:",
				destinations.map(({ label }) => label),
			);
		} catch (error) {
			ctx.ui.notify(
				`Could not show the destination chooser: ${error instanceof Error ? error.message : String(error)}`,
				"warning",
			);
			return;
		}
		if (choice === undefined) {
			ctx.ui.notify("Configuration setup cancelled.", "info");
			return;
		}
		const destination = destinations.find(({ label }) => label === choice);
		if (!destination) return;

		if (existsSync(destination.path)) {
			let overwrite: string | undefined;
			try {
				overwrite = await ctx.ui.select(
					`${destination.path} already exists. Overwrite?`,
					[...OVERWRITE_CONFIRMATION_CHOICES],
				);
			} catch (error) {
				ctx.ui.notify(
					`Could not show the overwrite confirmation: ${error instanceof Error ? error.message : String(error)}`,
					"warning",
				);
				return;
			}
			if (overwrite !== "Yes") {
				ctx.ui.notify(
					"Configuration setup cancelled. The existing file was left unchanged.",
					"info",
				);
				return;
			}
		}

		try {
			mkdirSync(dirname(destination.path), { recursive: true });
			writeFileSync(
				destination.path,
				`${JSON.stringify(buildDefaultConfigFile(), null, 2)}\n`,
			);
		} catch (error) {
			ctx.ui.notify(
				`Failed to write ${destination.path}: ${error instanceof Error ? error.message : String(error)}`,
				"error",
			);
			return;
		}
		ctx.ui.notify(
			[
				`Default configuration written to ${destination.path}.`,
				...(destination.project && !ctx.isProjectTrusted()
					? [
							"This project is currently untrusted, so the file applies once the project is trusted.",
						]
					: []),
				"Run /pi-ai-approval rules to check the effective settings.",
			].join("\n"),
			"info",
		);
	};

	const commandArguments = [
		{
			value: "bypass-rules",
			label: "bypass-rules",
			description: "Manage Session, Project and Global Command Bypass rules",
		},
		{
			value: "rules",
			label: "rules",
			description: "Show review levels and risk actions",
		},
		{
			value: "init",
			label: "init",
			description: "Write the default configuration file",
		},
		{
			value: "bypass",
			label: "bypass",
			description: "Temporarily disable review",
		},
		{
			value: "enable",
			label: "enable",
			description: "End the temporary bypass",
		},
	];

	pi.registerCommand("pi-ai-approval", {
		description:
			"Show AI approval status/rules or temporarily bypass/enable review",
		getArgumentCompletions: (prefix) => {
			const normalized = prefix.trim().toLowerCase();
			const matches = commandArguments.filter(({ value }) =>
				value.startsWith(normalized),
			);
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			switch (args.trim().toLowerCase()) {
				case "bypass":
					await setTemporaryBypass(true, ctx);
					return;
				case "enable":
					await setTemporaryBypass(false, ctx);
					return;
				case "init":
					await writeDefaultConfiguration(ctx);
					return;
				case "bypass-rules":
					try {
						await approvalQueue.runExclusive(() =>
							manageBypass(bypassStore, ctx),
						);
					} catch (error) {
						ctx.ui.notify(
							`Could not open the Command Bypass manager: ${error instanceof Error ? error.message : String(error)}`,
							"warning",
						);
					}
					return;
				default:
					await showApprovalConfiguration(
						args,
						ctx,
						temporaryBypassActive,
						statusCallbacks,
					);
			}
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		try {
			if (toolCallTargetsAgentAuth(event.toolName, event.input, ctx.cwd)) {
				return { block: true, reason: "Access to Pi's auth.json is blocked." };
			}
		} catch (error) {
			return { block: true, reason: `Tool path could not be verified: ${error instanceof Error ? error.message : String(error)}` };
		}
		if (temporaryBypassActive) return finishPendingBatch(event.toolCallId, ctx);
		const branch = ctx.sessionManager.getBranch();
		const batch = toolCallBatchInfo(event.toolCallId, branch);
		try {
			const config = loadApprovalConfig({
				cwd: ctx.cwd,
				projectTrusted: ctx.isProjectTrusted(),
			});
			const bypass = bypassStore.load(ctx.cwd);
			syncConfigurationWarnings(ctx, [...config.warnings, ...bypass.warnings]);
			const original = config.reviewOriginalCommand
				? originalShellCommand(event, branch)
				: undefined;
			const rewritten =
				original !== undefined &&
				"command" in event.input &&
				original !== event.input.command;
			if (
				rewritten &&
				toolCallTargetsAgentAuth(event.toolName, { command: original }, ctx.cwd)
			) {
				return { block: true, reason: "Access to Pi's auth.json is blocked." };
			}
			let action = actionFromToolCall(
				event,
				ctx.cwd,
				config.review,
				directoryScanCache,
			);
			if (!action) return;

			if (circuitBreaker.isOpen()) {
				const result: ReviewResult = {
					kind: "circuit-open",
					message:
						"Repeated adverse review outcomes reached the per-turn limit.",
				};
				ctx.ui.notify(formatReviewResult(result, action), "error");
				return { block: true, reason: rejectionReason(result) };
			}

			const snapshot = snapshotToolInput(event);
			const generation = bypassStore.generation;
			const prepare = () => {
				if (ctx.signal?.aborted || generation !== bypassStore.generation)
					throw new Error("The approval session changed or was cancelled");
				lockReviewedToolInput(event, snapshot);
			};
			let executionCommand: string | undefined;
			if (rewritten && typeof action.payload.command === "string") {
				const liveCommand = action.payload.command;
				// A rewrite must not hide known private paths in what will run.
				const liveShell =
					action.tool === "bash" && !action.payload.private_data_read
						? analyzeShell(liveCommand, [], false)
						: undefined;
				if (
					action.payload.private_data_read ||
					(liveShell && referencesResolvedPrivateData(liveShell, ctx.cwd))
				) {
					action.payload.private_data_read = true;
				} else {
					action = actionFromToolCall(
						{ ...event, input: { ...event.input, command: original } },
						ctx.cwd,
						config.review,
					);
					if (!action) throw new Error("Could not review the original shell command");
					executionCommand = liveCommand;
				}
			}
			const command = action.payload.command;
			if (action.tool === "bash" && typeof command === "string") {
				nonDefaultBashObserved ||= !usesDefaultBash(ctx);
				const builtinBash =
					pi.getAllTools?.().find((tool) => tool.name === "bash")?.sourceInfo
						.source === "builtin";
				const trustedStartup = !Object.keys(process.env).some((name) =>
					/^(?:BASH_ENV$|BASH_COMPAT$|ENV$|POSIXLY_CORRECT$|SHELLOPTS$|BASHOPTS$|BASH_FUNC_|LD_|DYLD_)/.test(
						name,
					),
				);
				const mayBypass = trustedStartup && !rewritten && !action.payload.private_data_read;
				if (builtinBash && !nonDefaultBashObserved && trustedStartup) {
					action.shellReview = analyzeShell(
						command,
						mayBypass ? bypass.patterns : [],
						mayBypass,
					);
					if (
						action.shellReview &&
						!action.payload.private_data_read &&
						referencesResolvedPrivateData(action.shellReview, ctx.cwd)
					) {
						action.payload.private_data_read = true;
						action.shellReview = analyzeShell(command, [], false);
					}
				}
			}
			const reviewed = action.shellReview?.skip
				? ({
						result: {
							kind: "allowed",
							assessment: {
								risk_level: "very_low",
								instruction_alignment: "unrelated",
								action_summary: "Matched an explicit Command Bypass rule.",
								rationale: "No independent operations require AI review.",
							},
						},
					} satisfies { result: ReviewResult })
				: !action.shellReview &&
					  JSON.stringify(action).length > 60_000 &&
					  typeof command === "string"
					? ({
							result: {
								kind: "failure",
								message: "Shell command is too large for complete review.",
							},
						} satisfies { result: ReviewResult })
					: await reviewAction(action, config, ctx, {
							messages: collectReviewMessages(branch),
							actionReasoning: collectActionReasoning(branch, event.toolCallId),
						});
			const registration =
				!rewritten && action.shellReview && reviewed.result.kind === "assessed"
					? {
							...registrationCandidates(
								action.shellReview,
								reviewed.result.assessment,
								config.riskActions,
								bypass.askOnly,
							),
							store: bypassStore,
							prepare,
						}
					: undefined;
			const decided = await decideAction(
				action,
				reviewed.result,
				config,
				ctx,
				reviewed.channel,
				registration,
				executionCommand,
			);
			const result =
				generation !== bypassStore.generation || ctx.signal?.aborted
					? ({
							kind: "cancelled",
							message: "The approval session changed or was cancelled.",
						} as const)
					: lockAllowedToolInput(event, decided, snapshot);
			const circuitOutcome = circuitOutcomeForReview(result);
			if (circuitOutcome !== undefined) {
				reviewBatches.record(batch.id, circuitOutcome);
			}
			if (result.kind === "allowed" || result.kind === "user-approved") {
				ctx.ui.notify(
					action.shellReview?.skip
						? "AI Approval · Command Bypass matched; no independent operations to review."
						: formatReviewResult(result, action),
					"info",
				);
				return;
			}

			if (result.kind === "denied" || result.kind === "user-declined") {
				ctx.ui.notify(formatReviewResult(result, action), "error");
			} else {
				ctx.ui.notify(
					formatReviewResult(result, action),
					result.kind === "cancelled" ? "warning" : "error",
				);
			}
			return { block: true, reason: rejectionReason(result) };
		} catch (error) {
			const result = {
				kind: "failure",
				message: `Approval could not be verified: ${error instanceof Error ? error.message : String(error)}`,
			} as const;
			reviewBatches.record(batch.id, true);
			ctx.ui.notify(result.message, "error");
			return { block: true, reason: rejectionReason(result) };
		} finally {
			if (batch.isLast) finishReviewBatch(batch.id, ctx);
		}
	});

	pi.on("tool_execution_end", (event, ctx) => {
		if (!temporaryBypassActive && shouldInvalidateDirectoryScanCache(event.toolName)) {
			directoryScanCache.clear();
		}
		finishPendingBatch(event.toolCallId, ctx);
	});

	async function reviewAction(
		action: ReviewAction,
		config: ApprovalConfig,
		ctx: ExtensionContext,
		evidence: { messages: ReviewMessage[]; actionReasoning?: string },
	): Promise<{ result: ReviewResult; channel?: ReviewerChannel }> {
		try {
			const channels = buildReviewerChannels(
				config,
				ctx.modelRegistry,
				ctx.model,
				ctx.thinkingLevel,
			);
			const { result, finalChannel, attempts } =
				await runReviewWithFallbackChain(
					channels,
					(channel) =>
						reviewWithChannel(channel, config, action, ctx, evidence),
					(from, to) => notifyReviewerSwitch(ctx, from, to),
				);
			const usedFallback = attempts.length > 1;
			if (usedFallback && shouldFallbackReview(result)) {
				ctx.ui.notify(
					[
						"AI Approval · all attempted reviewer channels failed.",
						...attempts.map(
							({ channel, result: attemptResult }) =>
								`${reviewerChannelLabel(channel.role)} (${channel.modelSpec}): ${reviewResultDiagnostic(attemptResult)}`,
						),
					].join("\n"),
					"error",
				);
			}
			if (!usedFallback && result.kind === "assessed") {
				reviewerSwitchNoticeKeys.clear();
			}
			if (usedFallback && result.kind === "failure") {
				return {
					result: {
						kind: "failure",
						message: "Automatic approval review failed.",
					},
				};
			}
			if (usedFallback && result.kind === "timeout") {
				return {
					result: {
						kind: "timeout",
						message: "Automatic approval review timed out.",
					},
				};
			}
			return { result, channel: finalChannel };
		} catch (error) {
			return {
				result: {
					kind: "failure",
					message: `Automatic approval review failed: ${error instanceof Error ? error.message : String(error)}`,
				},
			};
		}
	}

	async function decideAction(
		action: ReviewAction,
		reviewed: ReviewResult,
		config: ApprovalConfig,
		ctx: ExtensionContext,
		assessorChannel?: ReviewerChannel,
		bypass?: BypassRegistration,
		executionCommand?: string,
	): Promise<ReviewDecisionResult> {
		if (reviewed.kind !== "assessed") return reviewed;
		const decision = aggregateAssessment(
			reviewed.assessment,
			config.riskActions,
		);
		if (decision.kind === "allow")
			return { kind: "allowed", assessment: decision.assessment };
		if (decision.kind === "deny")
			return { kind: "denied", assessment: decision.assessment };
		const assessor = assessorChannel
			? `${reviewerChannelIdentity(assessorChannel)} (${reviewerChannelLabel(assessorChannel.role)})`
			: undefined;
		const approval = await approvalQueue.runExclusive(() =>
			showApprovalPrompt(action, decision.assessment, assessor, ctx, {
				bypass,
				executionCommand,
				timeoutSeconds: config.askTimeoutSeconds,
			}),
		);
		return approval.kind === "approved"
			? { kind: "user-approved", assessment: decision.assessment }
			: {
					kind: "user-declined",
					assessment: decision.assessment,
					...(approval.detail ? { detail: approval.detail } : {}),
				};
	}

	async function reviewWithChannel(
		channel: ReviewerChannel,
		config: ApprovalConfig,
		action: ReviewAction,
		ctx: ExtensionContext,
		evidence: { messages: ReviewMessage[]; actionReasoning?: string },
	): Promise<ReviewResult> {
		try {
			const model = channel.model;
			if (!model) {
				return {
					kind: "failure",
					message: `Reviewer model not found: ${channel.modelSpec}.`,
				};
			}
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok || !auth.apiKey) {
				return {
					kind: "failure",
					message: `Reviewer authentication is unavailable for ${model.provider}.`,
				};
			}

			const privateDataReview = action.payload.private_data_read === true;
			const baseSystemPrompt = buildReviewSystemPrompt(
				config.policy,
				config.assessmentLanguage,
			);
			const structured = action.shellReview !== undefined;
			const systemPrompt =
				(privateDataReview
					? buildPrivateDataReviewSystemPrompt(baseSystemPrompt)
					: baseSystemPrompt) + (structured ? `\n\n${STRUCTURED_REVIEW_GUIDANCE}` : "");
			const reviewerTools = reviewerToolsForAction(action);
			// The context key tracks configuration only, not the live session
			// thinking level: fixed-thinking controllers stay reusable across
			// session thinking changes, while CURRENT channels resolve anew per
			// review and land on a distinct per-channel key below (bounded by
			// the small thinking-level vocabulary, so stale entries do not grow).
			const nextContextKey = JSON.stringify({
				cwd: ctx.cwd,
				primaryModel: config.primaryModel,
				secondaryModel: config.secondaryModel,
				primaryThinkingLevel: config.primaryThinkingLevel,
				secondaryThinkingLevel: config.secondaryThinkingLevel,
				timeoutMs: config.timeoutMs,
				baseSystemPrompt,
			});
			if (controllerContextKey !== nextContextKey) {
				for (const existing of controllers.values()) existing.dispose();
				controllers.clear();
				controllerContextKey = nextContextKey;
			}
			const key = JSON.stringify({
				channel: channel.role,
				modelSpec: channel.modelSpec,
				model: `${model.provider}/${model.id}`,
				thinkingLevel: channel.thinkingLevel,
				privateDataReview,
				structured,
			});
			let controller = controllers.get(key);
			if (!controller) {
				controller = new ReviewerSessionController({
					model,
					modelRegistry: ctx.modelRegistry,
					cwd: ctx.cwd,
					systemPrompt,
					timeoutMs: config.timeoutMs,
					tools: reviewerTools,
					thinkingLevel: channel.thinkingLevel,
				});
				controllers.set(key, controller);
			}
			return controller.review(action, evidence.messages, ctx.signal, {
				actionReasoning: evidence.actionReasoning,
			});
		} catch (error) {
			return {
				kind: "failure",
				message: `Automatic approval review failed: ${error instanceof Error ? error.message : String(error)}`,
			};
		}
	}
}
