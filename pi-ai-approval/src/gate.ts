import {
	lstatSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	statSync,
	type Dirent,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import {
	basename,
	dirname,
	isAbsolute,
	join,
	matchesGlob,
	relative,
	resolve,
	sep,
	win32,
} from "node:path";
import { fileURLToPath } from "node:url";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type { ReviewLevel } from "./config.ts";
import type { DirectoryScanCache } from "./directory-scan-cache.ts";
import {
	hasSensitiveMutationSuffix,
	isCommonPrivateDirectory,
	isPiPrivatePath,
	isPrivateReadBasename,
	isProjectPrivateSegment,
	isSensitiveMutationBasename,
	isSensitiveMutationSegment,
	isSensitivePiMutationPath,
	isShellProfileBasename,
} from "./path-rules.ts";
import type { RiskAssessment } from "./review.ts";

export const REVIEW_MAX_ATTEMPTS = 3;
export const MAX_CONSECUTIVE_REVIEW_DENIALS_PER_TURN = 3;
export const MAX_RECENT_AUTO_REVIEW_DENIALS_PER_TURN = 10;
export const AUTO_REVIEW_DENIAL_WINDOW_SIZE = 50;

export type ReviewResult =
	| { kind: "assessed"; assessment: RiskAssessment }
	| { kind: "allowed"; assessment: RiskAssessment }
	| { kind: "user-approved"; assessment: RiskAssessment }
	| { kind: "user-declined"; assessment: RiskAssessment; detail?: string }
	| { kind: "denied"; assessment: RiskAssessment }
	| { kind: "timeout"; message: string }
	| { kind: "failure"; message: string; retryable?: boolean }
	| { kind: "cancelled"; message: string }
	| { kind: "circuit-open"; message: string };

/** A fully decided result: the reviewer classification has been applied. */
export type ReviewDecisionResult = Exclude<
	ReviewResult,
	{ kind: "assessed" }
>;

export function circuitOutcomeForReview(
	result: ReviewResult,
): boolean | undefined {
	if (
		result.kind === "allowed" ||
		result.kind === "user-approved" ||
		result.kind === "cancelled"
	) {
		return false;
	}
	if (
		result.kind === "denied" ||
		result.kind === "user-declined" ||
		result.kind === "timeout" ||
		result.kind === "failure"
	) {
		return true;
	}
	return undefined;
}

// Small state holder; the structural rule misclassifies its method span as a large class.
// pi-lens-ignore: large-class
export class DenialCircuitBreaker {
	private consecutiveAdverseOutcomes = 0;
	private recentReviews: boolean[] = [];

	reset(): void {
		this.consecutiveAdverseOutcomes = 0;
		this.recentReviews = [];
	}

	record(adverse: boolean): boolean {
		this.consecutiveAdverseOutcomes = adverse
			? this.consecutiveAdverseOutcomes + 1
			: 0;
		this.recentReviews.push(adverse);
		if (this.recentReviews.length > AUTO_REVIEW_DENIAL_WINDOW_SIZE) {
			this.recentReviews.shift();
		}
		return this.isOpen();
	}

	isOpen(): boolean {
		const recentAdverseOutcomes = this.recentReviews.filter(Boolean).length;
		return (
			this.consecutiveAdverseOutcomes >= MAX_CONSECUTIVE_REVIEW_DENIALS_PER_TURN ||
			recentAdverseOutcomes >= MAX_RECENT_AUTO_REVIEW_DENIALS_PER_TURN
		);
	}
}

export class ReviewBatchTracker {
	private batches = new Map<string, { reviewed: boolean; adverse: boolean }>();

	reset(): void {
		this.batches.clear();
	}

	hasPending(): boolean {
		return this.batches.size > 0;
	}

	record(batchId: string, adverse: boolean): void {
		const state = this.batches.get(batchId) ?? {
			reviewed: false,
			adverse: false,
		};
		state.reviewed = true;
		state.adverse ||= adverse;
		this.batches.set(batchId, state);
	}

	finish(batchId: string): boolean | undefined {
		const state = this.batches.get(batchId);
		this.batches.delete(batchId);
		return state?.reviewed ? state.adverse : undefined;
	}
}

const PI_INSTALLED_PACKAGE_ROOTS = [
	resolve(homedir(), ".pi", "agent", "npm", "node_modules"),
	resolve(homedir(), ".pi", "npm", "node_modules"),
	resolve(homedir(), ".pi", "context-mode", "insight-cache", "node_modules"),
].map((path) => canonicalizePath(path));

function isInstalledPiPackagePath(absolutePath: string): boolean {
	return PI_INSTALLED_PACKAGE_ROOTS.some((root) => {
		const rel = relative(root, absolutePath);
		return rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel));
	});
}

export interface MutationReviewTarget {
	absolutePath: string;
	outsideProject: boolean;
	sensitive: boolean;
	private: boolean;
	reasons: string[];
}

export interface ReadReviewTarget {
	absolutePath: string;
	outsideProject: boolean;
	private: boolean;
	reasons: string[];
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** Matches Pi's built-in path normalization without importing its internal modules. */
export function resolveReviewPath(
	path: string,
	cwd: string,
): { absolutePath: string; projectRoot: string; windowsPath: boolean } {
	const normalizedPath = normalizeReviewPath(path);
	const normalizedCwd = normalizeReviewPath(cwd);
	const windowsPath = isWindowsAbsolute(normalizedPath);
	const windowsCwd = isWindowsAbsolute(normalizedCwd);
	const absolutePath =
		windowsPath && process.platform !== "win32"
			? win32.normalize(normalizedPath).replace(/\\/g, "/")
			: canonicalizePath(resolve(normalizedCwd, normalizedPath));
	const projectRoot =
		windowsCwd && process.platform !== "win32"
			? win32.normalize(normalizedCwd).replace(/\\/g, "/")
			: canonicalizePath(resolve(normalizedCwd));
	return { absolutePath, projectRoot, windowsPath };
}

function normalizeReviewPath(input: string): string {
	let normalized = input.replace(UNICODE_SPACES, " ");
	if (normalized.startsWith("@")) normalized = normalized.slice(1);
	if (normalized === "~") return homedir();
	if (
		normalized.startsWith("~/") ||
		(process.platform === "win32" && normalized.startsWith("~\\"))
	) {
		normalized = join(homedir(), normalized.slice(2));
	}
	return /^file:\/\//.test(normalized) ? fileURLToPath(normalized) : normalized;
}

function isWindowsAbsolute(path: string): boolean {
	return /^[a-z]:[\\/]/i.test(path) || /^\\\\/.test(path);
}

function isNormalizedWindowsAbsolute(path: string): boolean {
	return isWindowsAbsolute(path) || /^\/\/[^/]/.test(path);
}

function isOutsideProject(
	absolutePath: string,
	projectRoot: string,
	windowsPath: boolean,
): boolean {
	if (windowsPath) {
		if (!isNormalizedWindowsAbsolute(projectRoot)) return true;
		const rel = win32.relative(projectRoot, absolutePath);
		return (
			rel === ".." ||
			rel.startsWith("../") ||
			rel.startsWith("..\\") ||
			win32.isAbsolute(rel)
		);
	}
	const rel = relative(projectRoot, absolutePath);
	return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export function classifyMutationPath(
	path: string,
	cwd: string,
): MutationReviewTarget {
	const { absolutePath, projectRoot, windowsPath } = resolveReviewPath(
		path,
		cwd,
	);
	const outsideProject = isOutsideProject(
		absolutePath,
		projectRoot,
		windowsPath,
	);
	const normalizedSegments = absolutePath.split(/[\\/]+/).filter(Boolean);
	const file = basename(absolutePath).toLowerCase();
	// The read classifier runs on the already-resolved absolute path so the
	// same path is not canonicalized twice (no extra filesystem syscalls).
	const privatePath = classifyAbsoluteReadPrivacy(absolutePath).private;
	const sensitive =
		privatePath ||
		isSensitiveMutationBasename(file) ||
		isShellProfileBasename(file) ||
		hasSensitiveMutationSuffix(file) ||
		normalizedSegments.some((segment) =>
			isSensitiveMutationSegment(segment.toLowerCase()),
		) ||
		isSensitivePiMutationPath(
			normalizedSegments.map((segment) => segment.toLowerCase()),
		);
	const reasons = [
		...(outsideProject ? ["outside project"] : []),
		...(sensitive ? ["sensitive path"] : []),
	];
	return {
		absolutePath,
		outsideProject,
		sensitive,
		private: privatePath,
		reasons,
	};
}

export function shouldReviewMutation(path: string, cwd: string): boolean {
	const target = classifyMutationPath(path, cwd);
	return target.outsideProject || target.sensitive;
}

function classifyAbsoluteReadPrivacy(
	absolutePath: string,
	paths = privacyPaths(),
): { private: boolean; reasons: string[] } {
	if (paths.auth.some((path) => samePath(path, absolutePath))) {
		return { private: true, reasons: ["protected Pi credentials"] };
	}
	if (paths.exempt.some((root) => withinPath(root, absolutePath))) {
		return { private: false, reasons: [] };
	}
	const normalizedSegments = absolutePath
		.split(/[\\/]+/)
		.filter(Boolean)
		.map((segment) => segment.toLowerCase());
	const file = normalizedSegments.at(-1) ?? "";
	const installedPiPackage = isInstalledPiPackagePath(absolutePath);
	const privateBasename = isPrivateReadBasename(file);
	const projectPrivateSegment = normalizedSegments.some(
		(segment) =>
			isProjectPrivateSegment(segment) &&
			!(installedPiPackage && segment === "private"),
	);
	const privateDirectory = isCommonPrivateDirectory(normalizedSegments);
	const piPrivate = isPiPrivatePath(normalizedSegments, file);
	return {
		private:
			privateBasename ||
			projectPrivateSegment ||
			privateDirectory ||
			piPrivate,
		reasons: [
			...(privateBasename ? ["private file"] : []),
			...(projectPrivateSegment ? ["private directory"] : []),
			...(privateDirectory ? ["common private directory"] : []),
			...(piPrivate ? ["private Pi data"] : []),
		],
	};
}

function withinPath(root: string, path: string): boolean {
	return !isOutsideProject(path, root, isWindowsAbsolute(path));
}

function samePath(left: string, right: string): boolean {
	return relative(left, right) === "";
}

function agentAuthPaths(): [configured: string, entry: string, target: string] {
	const dir = resolve(getAgentDir());
	const entry = join(canonicalizePath(dir), "auth.json");
	return [join(dir, "auth.json"), entry, canonicalizePath(entry)];
}

function privacyPaths() {
	const auth = agentAuthPaths();
	const [, entry] = auth;
	return {
		auth,
		exempt: [dirname(entry), canonicalizePath(resolve(tmpdir()))],
	};
}

export function isPrivateExemptScope(path: string, cwd: string): boolean {
	const { absolutePath } = resolveReviewPath(path, cwd);
	const paths = privacyPaths();
	return paths.exempt.some((root) => withinPath(root, absolutePath)) &&
		!paths.auth.some((candidate) => samePath(candidate, absolutePath));
}

/** Independent of review levels and bypass, including aliases resolved by Pi. */
export function targetsAgentAuth(path: string, cwd: string): boolean {
	const lexical = resolve(normalizeReviewPath(cwd), normalizeReviewPath(path));
	const resolved = resolveReviewPath(path, cwd).absolutePath;
	return agentAuthPaths().some((auth) =>
		samePath(lexical, auth) || samePath(resolved, auth),
	);
}

/** A grep scope can read the credential file without naming it explicitly. */
export function grepScopeIncludesAgentAuth(
	path: string,
	cwd: string,
	glob?: string,
): boolean {
	const scope = resolveReviewPath(path, cwd).absolutePath;
	return agentAuthPaths().some((candidate) => {
		if (!withinPath(scope, candidate)) return false;
		try {
			if (!statSync(candidate).isFile()) return false;
		} catch {
			return false;
		}
		// Only allow a selector to exclude the file if its semantics are simple
		// enough to agree with ripgrep. Match relative directory names too.
		if (!glob || !/^[a-z0-9_.*?-]+$/i.test(glob)) return true;
		return relative(scope, candidate).split(sep).some((part) =>
			globMatches(part.toLowerCase(), glob.toLowerCase()),
		);
	});
}

/** Shell path patterns are checked against the configured credential path. */
export function pathPatternTargetsAgentAuth(
	pattern: string,
	cwd: string,
): boolean {
	const absolute = resolve(
		normalizeReviewPath(cwd), normalizeReviewPath(pattern),
	);
	const auth = agentAuthPaths();
	for (const path of [absolute, canonicalizePath(absolute)]) {
		try {
			if (auth.some((candidate) => matchesGlob(candidate, path))) return true;
		} catch {
			// Not a supported glob; literal checks are performed separately.
		}
	}
	return false;
}

// The branches deliberately mirror independent blacklist categories for auditability.
// pi-lens-ignore: high-complexity
export function classifyReadPath(path: string, cwd: string): ReadReviewTarget {
	const { absolutePath, projectRoot, windowsPath } = resolveReviewPath(
		path,
		cwd,
	);
	const outsideProject = isOutsideProject(
		absolutePath,
		projectRoot,
		windowsPath,
	);
	return {
		absolutePath,
		outsideProject,
		...classifyAbsoluteReadPrivacy(absolutePath),
	};
}

export function shouldReviewPath(
	level: ReviewLevel,
	target: ReadReviewTarget,
): boolean {
	if (level === "always") return true;
	if (level === "outside-or-private")
		return target.outsideProject || target.private;
	if (level === "private-only") return target.private;
	return false;
}

export function requiresExplicitReadAuthorization(
	path: string,
	cwd: string,
): boolean {
	return classifyReadPath(path, cwd).private;
}

const GREP_SCOPE_SKIP_DIRECTORIES = new Set([
	".git",
	"node_modules",
	"vendor",
	"dist",
	"build",
	"target",
]);

export function directoryListingMayContainPrivatePath(
	path: string,
	cwd: string,
	limit = 500,
): boolean {
	const root = classifyReadPath(path, cwd);
	if (root.private || limit <= 0) return root.private;
	try {
		if (!statSync(root.absolutePath).isDirectory()) return root.private;
	} catch {
		return root.private;
	}
	let entries: string[];
	try {
		entries = readdirSync(root.absolutePath);
	} catch {
		return root.private;
	}
	entries.sort((left, right) =>
		left.toLowerCase().localeCompare(right.toLowerCase()),
	);
	const paths = privacyPaths();
	let visibleEntries = 0;
	for (const entry of entries) {
		if (visibleEntries >= limit) break;
		const child = join(root.absolutePath, entry);
		try {
			statSync(child);
		} catch {
			continue;
		}
		visibleEntries++;
		if (classifyAbsoluteReadPrivacy(child, paths).private) return true;
	}
	return false;
}

export function directoryMayContainPrivatePath(
	path: string,
	cwd: string,
	glob?: string,
	maxEntries = 10_000,
	cache?: DirectoryScanCache,
): boolean {
	const root = classifyReadPath(path, cwd);
	const cached = cache?.get(root.absolutePath, glob, maxEntries);
	if (cached !== undefined) return cached;
	const finish = (value: boolean) => {
		cache?.set(root.absolutePath, glob, maxEntries, value);
		return value;
	};
	let rootStat: ReturnType<typeof lstatSync>;
	try {
		rootStat = lstatSync(root.absolutePath);
	} catch {
		return finish(root.private);
	}
	if (!rootStat.isDirectory()) {
		return finish(root.private && globMatches(path, glob));
	}
	const paths = privacyPaths();
	const pending = [{ directory: root.absolutePath, privateAncestor: root.private }];
	const visited = new Set<string>();
	let scanned = 0;
	while (pending.length > 0) {
		const current = pending.pop();
		if (!current) break;
		let canonical: string;
		try {
			canonical = realpathSync(current.directory);
		} catch {
			continue;
		}
		if (visited.has(canonical)) continue;
		visited.add(canonical);
		let entries: Dirent[];
		try {
			entries = readdirSync(current.directory, { withFileTypes: true });
		} catch {
			if (current.privateAncestor) return finish(true);
			continue;
		}
		for (const entry of entries) {
			scanned++;
			if (scanned > maxEntries) return finish(true);
			const child = join(current.directory, entry.name);
			// Names alone classify regular entries; only symlinks go through
			// the resolving classifier so a link with an innocuous name
			// pointing into private storage is never missed.
			const target = entry.isSymbolicLink() ? canonicalizePath(child) : child;
			const childPrivate =
				classifyAbsoluteReadPrivacy(target, paths).private ||
				(current.privateAncestor &&
					!paths.exempt.some((exempt) => withinPath(exempt, target)));
			if (entry.isDirectory()) {
				if (!GREP_SCOPE_SKIP_DIRECTORIES.has(entry.name.toLowerCase())) {
					pending.push({ directory: child, privateAncestor: childPrivate });
				}
				continue;
			}
			const relativeChild = relative(root.absolutePath, child).replace(/\\/g, "/");
			if (childPrivate && globMatches(relativeChild, glob)) return finish(true);
		}
	}
	return finish(false);
}

function globMatches(path: string, glob?: string): boolean {
	if (!glob) return true;
	if (glob === "*" || glob === "**" || glob === "**/*" || glob === "*.*")
		return true;
	try {
		return matchesGlob(path, glob) || matchesGlob(basename(path), glob);
	} catch {
		return true;
	}
}

function canonicalizePath(path: string): string {
	try {
		const stat = lstatSync(path);
		if (stat.isSymbolicLink()) {
			const target = resolve(dirname(path), readlinkSync(path));
			return canonicalizePath(target);
		}
		return realpathSync(path);
	} catch {
		const parent = dirname(path);
		if (parent === path) return path;
		return join(canonicalizePath(parent), basename(path));
	}
}
