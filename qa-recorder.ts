import { createHash } from "node:crypto";
import {
	chmodSync,
	closeSync,
	constants,
	existsSync,
	fchmodSync,
	lstatSync,
	mkdirSync,
	openSync,
	realpathSync,
	writeSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import type { Page, Request, Response, Route } from "playwright";
import type { Command, Reply, Scope } from "./protocol.ts";

export const QA_ACTIONS = [
	"qa_start",
	"qa_navigate",
	"qa_reload",
	"qa_click",
	"qa_fill",
	"qa_type",
	"qa_key",
	"qa_read",
	"qa_checkpoint",
	"qa_diagnostics",
	"qa_finish",
] as const;

export type QaAction = (typeof QA_ACTIONS)[number];
const QA_ACTION_SET: ReadonlySet<string> = new Set(QA_ACTIONS);

export function isQaAction(action: string): action is QaAction {
	return QA_ACTION_SET.has(action);
}

const METADATA_HOSTS = new Set([
	"169.254.169.254",
	"169.254.170.2",
	"100.100.100.200",
	"metadata",
	"metadata.goog",
	"metadata.google.internal",
	"metadata.azure.internal",
	"fd00:ec2::254",
	"::ffff:100.100.100.200",
	"::ffff:6464:64c8",
]);

const PROD_HOST_PATTERN = /(?:^|[.-])prod(?:uction)?(?:[.-]|$)/i;
const SLUG_PATTERN = /^[a-zA-Z0-9._-]{1,64}$/;
const OP_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,80}$/;
const TRACE_ID_PATTERN = /^[A-Za-z0-9._:/-]{1,64}$/;
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const MAX_JSON_INSPECT_BYTES = 2 * 1024 * 1024;
const MAX_CONSOLE_BUFFER = 200;
const MAX_NETWORK_BUFFER = 300;
const MAX_SYMLINK_DEPTH = 40;

export type QaTabLike = { readonly id: string; readonly page: Page; title: string };
export type QaGroupLike = { readonly tabs: QaTabLike[]; active?: QaTabLike };
export type QaPageRunner = (tab: QaTabLike, command: Command) => Promise<Reply>;

export type NetworkErrorRecord = {
	readonly ts: string;
	readonly tcId: string;
	readonly method: string;
	readonly origin: string;
	readonly pathname: string;
	readonly status: number;
	readonly kind: "http" | "graphql" | "envelope" | "requestfailed" | "blocked_mutation";
	readonly operationName?: string;
	readonly errorCodes: readonly string[];
	readonly errorMessagesRedacted: readonly string[];
	readonly traceId?: string;
};

export type ConsoleErrorRecord = {
	readonly ts: string;
	readonly tcId: string;
	readonly kind: "console" | "pageerror";
	readonly messageRedacted: string;
};

export type HostFactRecord = {
	readonly seq: number;
	readonly ts: string;
	readonly tcId: string;
	readonly action: string;
	readonly phase?: string;
	readonly preUrl: string;
	readonly postUrl: string;
	readonly title?: string;
	readonly selector?: string;
	readonly textLength?: number;
	readonly note?: string;
	readonly screenshot?: string;
	readonly sha256?: string;
	readonly httpErrorCount: number;
	readonly graphqlErrorCount: number;
	readonly consoleErrorCount: number;
	readonly pageErrorCount: number;
	readonly blockedMutationCount: number;
	readonly blockedNavigationCount: number;
};

type ErrorCounters = {
	httpErrors: number;
	graphqlErrors: number;
	consoleErrors: number;
	pageErrors: number;
	blockedMutations: number;
	blockedNavigations: number;
};

type QaLease = {
	readonly conversation: string;
	readonly ticket: string;
	readonly environment: string;
	readonly origins: ReadonlySet<string>;
	readonly apiOrigins: ReadonlySet<string>;
	readonly outDir: string;
	readonly screenshotsDir: string;
	readonly startedAt: string;
	readonly expiresAt: number;
	readonly maxActions: number;
	actionsUsed: number;
	seq: number;
	checkpoints: number;
	currentTcId: string;
	status: "active" | "finished" | "paused_revoked" | "origin_revoked" | "expired" | "closed";
	readonly observedOrigins: Set<string>;
	readonly counts: ErrorCounters;
	readonly tcCounts: Map<string, ErrorCounters>;
	readonly networkErrors: NetworkErrorRecord[];
	readonly consoleErrors: ConsoleErrorRecord[];
};

type FinishedSummary = {
	readonly outDir: string;
	readonly ticket: string;
	readonly status: string;
	readonly counts: ErrorCounters;
	readonly networkErrors: readonly NetworkErrorRecord[];
	readonly consoleErrors: readonly ConsoleErrorRecord[];
};

function emptyCounters(): ErrorCounters {
	return {
		httpErrors: 0,
		graphqlErrors: 0,
		consoleErrors: 0,
		pageErrors: 0,
		blockedMutations: 0,
		blockedNavigations: 0,
	};
}

function writeFileNoFollow(
	filePath: string,
	data: string | Buffer,
	mode: "truncate" | "append" | "exclusive",
): void {
	const baseFlags =
		mode === "exclusive"
			? constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL
			: mode === "append"
				? constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND
				: constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC;
	const fd = openSync(filePath, baseFlags | constants.O_NOFOLLOW, 0o600);
	try {
		fchmodSync(fd, 0o600);
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : data;
		let written = 0;
		while (written < buf.length) {
			written += writeSync(fd, buf, written, buf.length - written);
		}
	} finally {
		closeSync(fd);
	}
}

export function isMetadataHost(hostname: string): boolean {
	const clean = hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (METADATA_HOSTS.has(clean)) return true;
	if (clean.startsWith("169.254.") || clean.startsWith("fe80:")) return true;
	if (/^::ffff:169\.254\./i.test(clean) || /(?:^|:)a9fe:[0-9a-f]{1,4}$/i.test(clean)) return true;
	return false;
}

export function validateQaOrigin(raw: string): string {
	const value = raw.trim();
	if (value === "" || value.includes("*") || /\s/.test(value)) {
		throw new Error(`Invalid QA origin "${raw}": must be an exact scheme://host[:port] origin without wildcards.`);
	}
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		throw new Error(`Invalid QA origin "${raw}": could not parse URL.`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new Error(`Invalid QA origin "${raw}": only http: and https: origins are allowed.`);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new Error(`Invalid QA origin "${raw}": embedded credentials are forbidden.`);
	}
	if (parsed.origin !== value) {
		throw new Error(`Invalid QA origin "${raw}": specify only origin (${parsed.origin}) without path, query, or trailing slash.`);
	}
	const host = parsed.hostname.toLowerCase();
	if (isMetadataHost(host)) {
		throw new Error(`Blocked QA origin "${raw}": cloud metadata or link-local hosts are forbidden.`);
	}
	if (PROD_HOST_PATTERN.test(host)) {
		throw new Error(`Blocked QA origin "${raw}": production hostnames are forbidden for QA leases.`);
	}
	return parsed.origin;
}

function canonicalNearest(targetPath: string, depth = 0): string {
	if (depth >= MAX_SYMLINK_DEPTH) throw new Error("Path symlink depth exceeded.");
	if (existsSync(targetPath)) return realpathSync.native(targetPath);
	try {
		if (lstatSync(targetPath).isSymbolicLink()) {
			throw new Error(`Symlink not allowed in QA evidence path: ${targetPath}`);
		}
	} catch (error) {
		if (error instanceof Error && error.message.startsWith("Symlink not allowed")) throw error;
	}
	const parent = dirname(targetPath);
	if (parent === targetPath) return targetPath;
	return join(canonicalNearest(parent, depth + 1), basename(targetPath));
}

function isWithin(candidate: string, root: string): boolean {
	const a = candidate.toLowerCase();
	const b = root.toLowerCase().replace(/\/+$/, "");
	return a === b || a.startsWith(`${b}/`);
}

function hasGitAncestor(dir: string): boolean {
	let current = dir;
	for (let i = 0; i < 64; i++) {
		if (existsSync(join(current, ".git"))) return true;
		const parent = dirname(current);
		if (parent === current) return false;
		current = parent;
	}
	return false;
}

export function validateQaOutDir(raw: string, cwd: string): string {
	if (typeof raw !== "string" || raw.trim() === "" || raw.includes("\0")) {
		throw new Error("QA outDir is required and must be a valid path.");
	}
	const expanded = raw.trim().replace(/^~(?=\/|$)/, homedir());
	const absolute = resolve(cwd, expanded);
	const canonical = canonicalNearest(absolute);

	const home = homedir();
	const forbiddenRoots = [
		join(home, ".config", "pi"),
		join(home, ".agents", "skills"),
		join(home, "Library", "Application Support", "Pi"),
	].flatMap((root) => (existsSync(root) ? [root, realpathSync.native(root)] : [root]));

	for (const forbidden of forbiddenRoots) {
		if (isWithin(absolute, forbidden) || isWithin(canonical, forbidden)) {
			throw new Error("QA outDir cannot point inside Pi Roam config, skills, or private data.");
		}
	}

	const scratchRoot = join(home, "pi-scratch", "qa-evidence");
	const scratchCanon = existsSync(join(home, "pi-scratch"))
		? join(realpathSync.native(join(home, "pi-scratch")), "qa-evidence")
		: scratchRoot;

	const inScratch =
		(canonical.toLowerCase().startsWith(`${scratchRoot.toLowerCase()}/`) ||
			canonical.toLowerCase().startsWith(`${scratchCanon.toLowerCase()}/`)) &&
		canonical.toLowerCase() !== scratchRoot.toLowerCase() &&
		canonical.toLowerCase() !== scratchCanon.toLowerCase();

	const inTmp = /^\/(?:private\/)?tmp\/e2e-qa-[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._/-]*)?$/.test(canonical);

	if (!inScratch && !inTmp) {
		throw new Error(
			"QA outDir must be a dedicated subfolder under ~/pi-scratch/qa-evidence/<run> or /tmp/e2e-qa-<run>.",
		);
	}
	if (hasGitAncestor(canonical)) {
		throw new Error("QA outDir must be outside any git repository.");
	}
	if (existsSync(canonical) && lstatSync(canonical).isSymbolicLink()) {
		throw new Error("QA outDir cannot be a symlink.");
	}
	return canonical;
}

export function sanitizeSlug(raw: string, label: string): string {
	const value = raw.trim();
	if (!SLUG_PATTERN.test(value) || value === "." || value === ".." || value.includes("..")) {
		throw new Error(`Invalid ${label} "${raw}": use 1-64 characters from [a-zA-Z0-9._-] without "..".`);
	}
	return value;
}

export function redactText(input: string, maxLen = 200): string {
	let text = input
		.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, "[REDACTED_AUTH]")
		.replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]")
		.replace(/\b(?:ghp|gho|ghu|ghs|ghr|sk|pk|xox[bpas])[ _-]?[A-Za-z0-9_-]{12,}\b/g, "[REDACTED_TOKEN]")
		.replace(
			/\b(token|api[_-]?key|secret|password|passwd|cookie|authorization|session[_-]?id)\s*([=:]\s*)([^\s,;'"&]+)/gi,
			"$1$2[REDACTED]",
		)
		.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
		.replace(/\s+/g, " ")
		.trim();
	if (text.length > maxLen) text = `${text.slice(0, maxLen - 1)}…`;
	return text;
}

function safeOriginOf(rawUrl: string): string | undefined {
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
		return parsed.origin;
	} catch {
		return undefined;
	}
}

function safePathnameOf(rawUrl: string): string {
	try {
		return new URL(rawUrl).pathname || "/";
	} catch {
		return "/";
	}
}

/** Strips query strings, fragments, and embedded credentials from URLs before persisting or logging. */
export function safeUrlOf(rawUrl: string): string {
	if (rawUrl === "about:blank") return "about:blank";
	try {
		const parsed = new URL(rawUrl);
		if (parsed.protocol === "http:" || parsed.protocol === "https:") {
			return `${parsed.origin}${parsed.pathname || "/"}`;
		}
		return `${parsed.protocol}//`;
	} catch {
		return "unknown";
	}
}

function extractOperationName(request: Request): string | undefined {
	try {
		const raw = request.postData();
		if (!raw || raw.length > 65_536) return undefined;
		const parsed = JSON.parse(raw) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
			const op = (parsed as Record<string, unknown>).operationName;
			if (typeof op === "string" && OP_NAME_PATTERN.test(op.trim())) return op.trim();
		}
	} catch {
		// Ignore non-JSON or malformed request bodies.
	}
	return undefined;
}

function extractTraceId(response: Response): string | undefined {
	const headers = response.headers();
	const raw = headers["x-request-id"] ?? headers["x-trace-id"] ?? headers["x-correlation-id"];
	if (typeof raw !== "string") return undefined;
	const trimmed = raw.trim();
	return TRACE_ID_PATTERN.test(trimmed) ? trimmed : undefined;
}

function extractShortCode(value: unknown): string | undefined {
	if (typeof value !== "string" && typeof value !== "number") return undefined;
	const clean = String(value).replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 48);
	return clean.length > 0 ? clean : undefined;
}

function inspectJsonFailure(
	json: unknown,
): { kind: "graphql" | "envelope"; errorCodes: string[]; errorMessagesRedacted: string[] } | undefined {
	if (!json || typeof json !== "object" || Array.isArray(json)) return undefined;
	const rec = json as Record<string, unknown>;

	if (Array.isArray(rec.errors) && rec.errors.length > 0) {
		const codes: string[] = [];
		const messages: string[] = [];
		for (const item of rec.errors.slice(0, 5)) {
			if (typeof item === "string") {
				messages.push(redactText(item, 160));
				continue;
			}
			if (item && typeof item === "object") {
				const errObj = item as Record<string, unknown>;
				const ext = errObj.extensions && typeof errObj.extensions === "object"
					? (errObj.extensions as Record<string, unknown>)
					: undefined;
				const code = extractShortCode(ext?.code ?? errObj.code);
				if (code) codes.push(code);
				if (typeof errObj.message === "string" && errObj.message.trim() !== "") {
					messages.push(redactText(errObj.message, 160));
				}
			}
		}
		return {
			kind: "graphql",
			errorCodes: codes.length > 0 ? codes : ["GRAPHQL_ERROR"],
			errorMessagesRedacted: messages.length > 0 ? messages : ["GraphQL response contained errors[]"],
		};
	}

	if (rec.isSuccess === false || rec.success === false || rec.ok === false) {
		const code = extractShortCode(rec.errorCode ?? rec.code ?? rec.statusCode) ?? "APP_FAILURE";
		const msgCandidate = rec.message ?? rec.error ?? rec.errorMessage ?? rec.detail;
		const msg = typeof msgCandidate === "string" && msgCandidate.trim() !== ""
			? redactText(msgCandidate, 160)
			: "Application response indicated failure (isSuccess/success/ok === false)";
		return {
			kind: "envelope",
			errorCodes: [code],
			errorMessagesRedacted: [msg],
		};
	}

	return undefined;
}

function escapeMdCell(value: string): string {
	return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
}

/** Conversation-scoped QA lease recorder & Playwright origin/mutation guard. */
export class QaSession {
	private lease?: QaLease;
	private lastFinished?: FinishedSummary;
	private readonly attached = new WeakSet<Page>();
	private readonly routes = new Map<Page, { handler: (route: Route) => Promise<void>; ready: Promise<void> }>();
	private readonly requestLease = new WeakMap<Request, QaLease | undefined>();

	attachPage(page: Page, paused: () => boolean) {
		if (!this.attached.has(page)) {
			this.attached.add(page);
			page.on("request", (request) => {
				this.requestLease.set(request, paused() ? undefined : this.lease);
			});
			page.on("response", (response) => {
				void this.onResponse(response, paused);
			});
			page.on("requestfailed", (request) => {
				this.onRequestFailed(request, paused);
			});
			page.on("console", (message) => {
				if (message.type() !== "error") return;
				this.onConsoleError("console", message.text(), paused);
			});
			page.on("pageerror", (error) => {
				this.onConsoleError("pageerror", error.message || String(error), paused);
			});
			page.on("close", () => {
				this.routes.delete(page);
			});
		}
		if (this.lease && !paused()) {
			void this.installRoute(page, paused);
		}
	}

	private async installRoute(page: Page, paused: () => boolean) {
		if (page.isClosed()) return;
		const existing = this.routes.get(page);
		if (existing) {
			await existing.ready;
			return;
		}
		const handler = async (route: Route) => {
			const lease = this.lease;
			if (!lease || paused()) {
				await route.continue().catch(() => {});
				return;
			}
			const request = route.request();
			const url = request.url();
			const origin = safeOriginOf(url);
			if (!origin) {
				await route.continue().catch(() => {});
				return;
			}
			lease.observedOrigins.add(origin);

			if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
				if (!lease.origins.has(origin)) {
					this.bump(lease, "blockedNavigations");
					try {
						this.appendHostFact(lease, {
							tcId: lease.currentTcId,
							action: "blocked_navigation",
							preUrl: safeUrlOf(page.url()),
							postUrl: safeUrlOf(url),
							note: `Blocked top-level navigation outside approved QA origins (${origin})`,
						});
					} catch {
						// Never let disk errors prevent aborting an off-origin navigation.
					}
					await route.abort("blockedbyclient").catch(() => {});
					return;
				}
			} else if (MUTATING_METHODS.has(request.method().toUpperCase())) {
				if (!lease.origins.has(origin) && !lease.apiOrigins.has(origin)) {
					this.bump(lease, "blockedMutations");
					this.recordNetworkError(lease, {
						ts: new Date().toISOString(),
						tcId: lease.currentTcId,
						method: request.method().toUpperCase(),
						origin,
						pathname: safePathnameOf(url),
						status: 0,
						kind: "blocked_mutation",
						errorCodes: ["QA_BLOCKED_MUTATION_ORIGIN"],
						errorMessagesRedacted: [`Blocked ${request.method().toUpperCase()} to unapproved API origin ${origin}`],
					});
					await route.abort("blockedbyclient").catch(() => {});
					return;
				}
			}
			await route.continue().catch(() => {});
		};
		const ready: Promise<void> = page.route("**/*", handler).then(
			() => undefined,
			() => {
				if (this.routes.get(page)?.handler === handler) this.routes.delete(page);
			},
		);
		this.routes.set(page, { handler, ready });
		await ready;
	}

	private async unrouteAll() {
		const entries = [...this.routes.entries()];
		this.routes.clear();
		await Promise.all(
			entries.map(async ([page, entry]) => {
				await entry.ready;
				if (!page.isClosed()) await page.unroute("**/*", entry.handler).catch(() => {});
			}),
		);
	}

	private bump(lease: QaLease, key: keyof ErrorCounters) {
		lease.counts[key] += 1;
		const tc = lease.tcCounts.get(lease.currentTcId) ?? emptyCounters();
		tc[key] += 1;
		lease.tcCounts.set(lease.currentTcId, tc);
	}

	private recordNetworkError(lease: QaLease, record: NetworkErrorRecord) {
		lease.networkErrors.push(record);
		if (lease.networkErrors.length > MAX_NETWORK_BUFFER) lease.networkErrors.shift();
		try {
			writeFileNoFollow(join(lease.outDir, "network-errors.jsonl"), `${JSON.stringify(record)}\n`, "append");
		} catch {
			// Background response/requestfailed listeners must never crash the browser server on disk errors.
		}
	}

	private onConsoleError(kind: "console" | "pageerror", rawText: string, paused: () => boolean) {
		const lease = this.lease;
		if (!lease || paused()) return;
		this.bump(lease, kind === "console" ? "consoleErrors" : "pageErrors");
		lease.consoleErrors.push({
			ts: new Date().toISOString(),
			tcId: lease.currentTcId,
			kind,
			messageRedacted: redactText(rawText, 240),
		});
		if (lease.consoleErrors.length > MAX_CONSOLE_BUFFER) lease.consoleErrors.shift();
	}

	private onRequestFailed(request: Request, paused: () => boolean) {
		const lease = this.lease;
		if (!lease || paused() || this.requestLease.get(request) !== lease) return;
		const url = request.url();
		const origin = safeOriginOf(url);
		if (!origin) return;
		const failureText = request.failure()?.errorText ?? "request failed";
		// Blocked mutations/navigations are already logged explicitly by the route handler.
		if (failureText.includes("ERR_BLOCKED_BY_CLIENT")) return;
		this.bump(lease, "httpErrors");
		this.recordNetworkError(lease, {
			ts: new Date().toISOString(),
			tcId: lease.currentTcId,
			method: request.method().toUpperCase(),
			origin,
			pathname: safePathnameOf(url),
			status: 0,
			kind: "requestfailed",
			errorCodes: ["REQUEST_FAILED"],
			errorMessagesRedacted: [redactText(failureText, 160)],
		});
	}

	private async onResponse(response: Response, paused: () => boolean) {
		const lease = this.lease;
		if (!lease || paused()) return;
		const request = response.request();
		if (this.requestLease.get(request) !== lease) return;
		const url = request.url();
		const origin = safeOriginOf(url);
		if (!origin) return;
		lease.observedOrigins.add(origin);

		const status = response.status();
		const pathname = safePathnameOf(url);
		const method = request.method().toUpperCase();
		const traceId = extractTraceId(response);

		if (status >= 400) {
			this.bump(lease, "httpErrors");
			this.recordNetworkError(lease, {
				ts: new Date().toISOString(),
				tcId: lease.currentTcId,
				method,
				origin,
				pathname,
				status,
				kind: "http",
				operationName: extractOperationName(request),
				errorCodes: [`HTTP_${status}`],
				errorMessagesRedacted: [redactText(response.statusText() || `HTTP ${status}`, 160)],
				...(traceId ? { traceId } : {}),
			});
			return;
		}

		if (status < 200 || status >= 300) return;
		const contentType = (response.headers()["content-type"] ?? "").toLowerCase();
		if (!contentType.includes("json")) return;
		const contentLength = Number(response.headers()["content-length"] ?? "0");
		if (Number.isFinite(contentLength) && contentLength > MAX_JSON_INSPECT_BYTES) return;

		let json: unknown;
		try {
			json = await response.json();
		} catch {
			return;
		}
		// Re-check lease & pause state after async JSON parse so paused-window traffic never writes to disk.
		if (this.lease !== lease || paused()) return;
		const failure = inspectJsonFailure(json);
		if (!failure) return;

		this.bump(lease, "graphqlErrors");
		this.recordNetworkError(lease, {
			ts: new Date().toISOString(),
			tcId: lease.currentTcId,
			method,
			origin,
			pathname,
			status,
			kind: failure.kind,
			operationName: extractOperationName(request),
			errorCodes: failure.errorCodes,
			errorMessagesRedacted: failure.errorMessagesRedacted,
			...(traceId ? { traceId } : {}),
		});
	}

	private writeManifest(lease: QaLease, extra?: Record<string, unknown>) {
		const payload = {
			ticket: lease.ticket,
			environment: lease.environment,
			status: lease.status,
			startedAt: lease.startedAt,
			updatedAt: new Date().toISOString(),
			expiresAt: new Date(lease.expiresAt).toISOString(),
			origins: [...lease.origins],
			apiOrigins: [...lease.apiOrigins],
			observedOrigins: [...lease.observedOrigins],
			actionsUsed: lease.actionsUsed,
			maxActions: lease.maxActions,
			checkpoints: lease.checkpoints,
			counts: lease.counts,
			...extra,
		};
		writeFileNoFollow(join(lease.outDir, "manifest.json"), `${JSON.stringify(payload, null, 2)}\n`, "truncate");
	}

	private appendHostFact(
		lease: QaLease,
		entry: Omit<
			HostFactRecord,
			| "seq"
			| "ts"
			| "httpErrorCount"
			| "graphqlErrorCount"
			| "consoleErrorCount"
			| "pageErrorCount"
			| "blockedMutationCount"
			| "blockedNavigationCount"
		>,
	): HostFactRecord {
		lease.seq += 1;
		const tc = lease.tcCounts.get(entry.tcId) ?? emptyCounters();
		const record: HostFactRecord = {
			seq: lease.seq,
			ts: new Date().toISOString(),
			...entry,
			httpErrorCount: tc.httpErrors,
			graphqlErrorCount: tc.graphqlErrors,
			consoleErrorCount: tc.consoleErrors,
			pageErrorCount: tc.pageErrors,
			blockedMutationCount: tc.blockedMutations,
			blockedNavigationCount: tc.blockedNavigations,
		};
		writeFileNoFollow(join(lease.outDir, "host-facts.jsonl"), `${JSON.stringify(record)}\n`, "append");
		return record;
	}

	private revokeLease(lease: QaLease, status: QaLease["status"]) {
		lease.status = status;
		this.lastFinished = {
			outDir: lease.outDir,
			ticket: lease.ticket,
			status,
			counts: { ...lease.counts },
			networkErrors: [...lease.networkErrors],
			consoleErrors: [...lease.consoleErrors],
		};
		if (this.lease === lease) this.lease = undefined;
		try {
			this.writeManifest(lease);
		} catch {
			// Best effort on revocation.
		}
		void this.unrouteAll();
	}

	onPause() {
		const lease = this.lease;
		if (!lease) return;
		this.revokeLease(lease, "paused_revoked");
	}

	async close() {
		const lease = this.lease;
		if (lease) {
			lease.status = "closed";
			this.lease = undefined;
			try {
				this.writeManifest(lease);
			} catch {
				// Ignore shutdown disk errors.
			}
		}
		await this.unrouteAll();
	}

	private requireLease(conversation: string, consumeAction: boolean): QaLease {
		const lease = this.lease;
		if (!lease || lease.conversation !== conversation) {
			throw new Error("No active QA lease in this conversation. Call qa_start first (requires human approval).");
		}
		if (Date.now() >= lease.expiresAt) {
			this.revokeLease(lease, "expired");
			throw new Error("QA lease expired. Call qa_start to request a fresh batch lease.");
		}
		if (consumeAction && lease.actionsUsed >= lease.maxActions) {
			throw new Error(
				`QA lease action budget exhausted (${lease.actionsUsed}/${lease.maxActions}). Call qa_finish or start a new batch with qa_start.`,
			);
		}
		return lease;
	}

	private assertLeaseStillActive(lease: QaLease, signal: AbortSignal | undefined, paused: () => boolean) {
		signal?.throwIfAborted();
		if (this.lease !== lease || paused()) {
			throw new Error("QA lease was revoked while the action was in flight.");
		}
	}

	private assertTabOrigin(lease: QaLease, page: Page, stage: "before" | "after"): string {
		const currentUrl = page.url();
		const origin = safeOriginOf(currentUrl);
		const sanitized = safeUrlOf(currentUrl);
		if (!origin || !lease.origins.has(origin)) {
			if (stage === "after") {
				this.revokeLease(lease, "origin_revoked");
				throw new Error(
					`QA lease revoked: page navigated outside approved origins (${origin ?? sanitized}). Pause Pi to complete SSO/login if needed, then start a new qa_start batch.`,
				);
			}
			throw new Error(
				`Active tab is outside approved QA origins (${origin ?? sanitized}). Use qa_navigate to an approved origin or pause Pi for manual login.`,
			);
		}
		return sanitized;
	}

	private uniqueScreenshotPath(lease: QaLease, tcId: string, phase: string): string {
		const base = `${tcId}-${phase}`;
		for (let n = 1; n <= 999; n++) {
			const name = n === 1 ? `${base}.png` : `${base}-${n}.png`;
			const full = join(lease.screenshotsDir, name);
			if (!existsSync(full)) return full;
		}
		throw new Error(`Too many screenshots for ${base}`);
	}

	async handle(
		group: QaGroupLike,
		command: Extract<Command, { action: QaAction }>,
		scope: Scope,
		signal: AbortSignal | undefined,
		runPageAction: QaPageRunner,
		paused: () => boolean,
	): Promise<Reply> {
		signal?.throwIfAborted();

		if (command.action === "qa_start") {
			if (this.lease) this.revokeLease(this.lease, "closed");
			const ticket = sanitizeSlug(command.ticket, "ticket");
			if (!command.origins.length || command.origins.length > 8) {
				throw new Error("qa_start requires 1 to 8 exact non-PROD origins.");
			}
			const origins = new Set(command.origins.map(validateQaOrigin));
			const apiOrigins = new Set((command.apiOrigins ?? []).map(validateQaOrigin));
			if (apiOrigins.size > 16) throw new Error("qa_start allows at most 16 apiOrigins.");
			const ttlMinutes = command.ttlMinutes ?? 30;
			const maxActions = command.maxActions ?? 40;
			if (!Number.isInteger(ttlMinutes) || ttlMinutes < 1 || ttlMinutes > 60) {
				throw new Error("qa_start ttlMinutes must be an integer between 1 and 60.");
			}
			if (!Number.isInteger(maxActions) || maxActions < 1 || maxActions > 60) {
				throw new Error("qa_start maxActions must be an integer between 1 and 60.");
			}
			const outDir = validateQaOutDir(command.outDir, scope.folder);
			const screenshotsDir = join(outDir, "screenshots");
			mkdirSync(outDir, { recursive: true, mode: 0o700 });
			mkdirSync(screenshotsDir, { recursive: true, mode: 0o700 });
			if (lstatSync(outDir).isSymbolicLink() || lstatSync(screenshotsDir).isSymbolicLink()) {
				throw new Error("QA evidence directory cannot be a symlink.");
			}
			chmodSync(outDir, 0o700);
			chmodSync(screenshotsDir, 0o700);

			const lease: QaLease = {
				conversation: scope.conversation,
				ticket,
				environment: (command.environment ?? "non-prod").trim().slice(0, 64) || "non-prod",
				origins,
				apiOrigins,
				outDir,
				screenshotsDir,
				startedAt: new Date().toISOString(),
				expiresAt: Date.now() + ttlMinutes * 60_000,
				maxActions,
				actionsUsed: 0,
				seq: 0,
				checkpoints: 0,
				currentTcId: "setup",
				status: "active",
				observedOrigins: new Set(),
				counts: emptyCounters(),
				tcCounts: new Map(),
				networkErrors: [],
				consoleErrors: [],
			};
			this.writeManifest(lease);
			this.lease = lease;
			await Promise.all(group.tabs.map((tab) => this.installRoute(tab.page, paused)));
			return {
				result: {
					status: "active",
					ticket: lease.ticket,
					environment: lease.environment,
					outDir: lease.outDir,
					origins: [...lease.origins],
					apiOrigins: [...lease.apiOrigins],
					expiresAt: new Date(lease.expiresAt).toISOString(),
					maxActions: lease.maxActions,
				},
			};
		}

		if (command.action === "qa_diagnostics") {
			const lease = this.lease?.conversation === scope.conversation ? this.lease : undefined;
			const source = lease ?? this.lastFinished;
			if (!source) throw new Error("No active or completed QA lease found in this conversation.");
			const limit = Math.min(command.limit ?? 50, 100);
			const tcFilter = command.tcId ? sanitizeSlug(command.tcId, "tcId") : undefined;
			const net = source.networkErrors
				.filter((e) => !tcFilter || e.tcId === tcFilter)
				.slice(-limit);
			const cons = source.consoleErrors
				.filter((e) => !tcFilter || e.tcId === tcFilter)
				.slice(-limit);
			return {
				result: {
					ticket: source.ticket,
					status: source.status,
					outDir: source.outDir,
					counts: source.counts,
					networkErrors: net,
					consoleErrors: cons,
				},
			};
		}

		if (command.action === "qa_finish") {
			const lease = this.requireLease(scope.conversation, false);
			const cases = (command.cases ?? []).map((row) => ({
				...row,
				tcId: sanitizeSlug(row.tcId, "tcId"),
			}));
			lease.status = "finished";
			this.lease = undefined;
			await this.unrouteAll();

			const warnings: string[] = [];
			const totalRuntimeErrors =
				lease.counts.httpErrors + lease.counts.graphqlErrors + lease.counts.consoleErrors + lease.counts.pageErrors;
			if (command.verdict === "PASS" && totalRuntimeErrors > 0) {
				warnings.push(
					`Overall verdict marked PASS while host recorded ${totalRuntimeErrors} runtime error(s) (http=${lease.counts.httpErrors}, graphql=${lease.counts.graphqlErrors}, console=${lease.counts.consoleErrors}, page=${lease.counts.pageErrors}).`,
				);
			}

			const lines: string[] = [
				`# QA E2E Execution Report — ${lease.ticket}`,
				"",
				`- **Overall Verdict:** \`${command.verdict ?? (totalRuntimeErrors > 0 ? "FAIL" : "PASS")}\``,
				`- **Environment:** \`${redactText(lease.environment, 64)}\``,
				`- **Approved Origins:** ${[...lease.origins].map((o) => `\`${o}\``).join(", ")}`,
				`- **Approved API Origins:** ${lease.apiOrigins.size > 0 ? [...lease.apiOrigins].map((o) => `\`${o}\``).join(", ") : "*(same as origins)*"}`,
				`- **Observed Origins:** ${lease.observedOrigins.size > 0 ? [...lease.observedOrigins].map((o) => `\`${o}\``).join(", ") : "*(none)*"}`,
				`- **Actions Used:** ${lease.actionsUsed} / ${lease.maxActions} | **Checkpoints:** ${lease.checkpoints}`,
				`- **Test Data Cleanup:** \`${command.cleanupStatus ?? "na"}\``,
				"",
			];
			if (command.summary) {
				lines.push("## Summary", "", redactText(command.summary, 1000), "");
			}
			lines.push(
				"## Host-Verified Runtime Error Totals",
				"",
				"| HTTP >=400 / Failed | GraphQL / Envelope Errors | Console Errors | Page Errors | Blocked Mutations | Blocked Navigations |",
				"|---:|---:|---:|---:|---:|---:|",
				`| ${lease.counts.httpErrors} | ${lease.counts.graphqlErrors} | ${lease.counts.consoleErrors} | ${lease.counts.pageErrors} | ${lease.counts.blockedMutations} | ${lease.counts.blockedNavigations} |`,
				"",
			);

			if (cases.length > 0) {
				lines.push(
					"## Execution Matrix",
					"",
					"| TC ID | Title | Status | Classification / Blocker | Immediate | Post-Reload | Evidence |",
					"|---|---|---|---|---|---|---|",
				);
				for (const row of cases) {
					const tcId = sanitizeSlug(row.tcId, "tcId");
					const tcErr = lease.tcCounts.get(tcId) ?? emptyCounters();
					const runtimeErrTotal = tcErr.httpErrors + tcErr.graphqlErrors + tcErr.consoleErrors + tcErr.pageErrors;
					let note = row.notes ? redactText(row.notes, 200) : "";
					if (row.status === "PASS" && runtimeErrTotal > 0) {
						const warn = `${tcId} marked PASS while host recorded ${runtimeErrTotal} runtime error(s) (http=${tcErr.httpErrors}, graphql=${tcErr.graphqlErrors}, console=${tcErr.consoleErrors}, page=${tcErr.pageErrors}).`;
						warnings.push(warn);
						note = `${note ? `${note} — ` : ""}WARNING: host recorded ${runtimeErrTotal} runtime error(s)`;
					}
					const seqText = row.evidenceSeqs?.length ? `seq [${row.evidenceSeqs.join(", ")}]` : "";
					const evd = [seqText, note].filter(Boolean).join(" · ") || "—";
					lines.push(
						`| ${escapeMdCell(tcId)} | ${escapeMdCell(redactText(row.title, 200))} | ${row.status} | ${escapeMdCell(row.classification ?? row.blockerCategory ?? "—")} | ${escapeMdCell(row.immediate ? redactText(row.immediate, 120) : "—")} | ${escapeMdCell(row.postReload ? redactText(row.postReload, 120) : "—")} | ${escapeMdCell(evd)} |`,
					);
				}
				lines.push("");
			}

			if (warnings.length > 0) {
				lines.push("## Host Verification Warnings", "");
				for (const warn of warnings) lines.push(`- ${warn}`);
				lines.push("");
			}

			if (lease.networkErrors.length > 0) {
				lines.push("## Redacted Network & GraphQL Errors", "");
				for (const err of lease.networkErrors.slice(-50)) {
					const op = err.operationName ? ` op=\`${err.operationName}\`` : "";
					const trace = err.traceId ? ` trace=\`${err.traceId}\`` : "";
					lines.push(
						`- \`[${err.tcId}]\` \`${err.method} ${err.status}\` \`${err.origin}${err.pathname}\` (${err.kind}${op}${trace}): ${err.errorCodes.join(", ")} — ${err.errorMessagesRedacted.join("; ")}`,
					);
				}
				lines.push("");
			}

			if (lease.consoleErrors.length > 0) {
				lines.push("## Redacted Console & Page Errors", "");
				for (const err of lease.consoleErrors.slice(-50)) {
					lines.push(`- \`[${err.tcId}]\` \`${err.kind}\`: ${err.messageRedacted}`);
				}
				lines.push("");
			}

			lines.push(
				"## Artifact Files",
				"",
				`- Manifest: \`${join(lease.outDir, "manifest.json")}\``,
				`- Host Facts: \`${join(lease.outDir, "host-facts.jsonl")}\``,
				`- Network Errors: \`${join(lease.outDir, "network-errors.jsonl")}\``,
				`- Screenshots: \`${lease.screenshotsDir}\``,
				"",
			);

			const reportPath = join(lease.outDir, "report.md");
			writeFileNoFollow(reportPath, lines.join("\n"), "truncate");
			this.writeManifest(lease, {
				verdict: command.verdict ?? "UNSPECIFIED",
				cleanupStatus: command.cleanupStatus ?? "na",
				warnings,
				reportPath,
			});
			this.lastFinished = {
				outDir: lease.outDir,
				ticket: lease.ticket,
				status: lease.status,
				counts: { ...lease.counts },
				networkErrors: [...lease.networkErrors],
				consoleErrors: [...lease.consoleErrors],
			};
			return {
				result: {
					outDir: lease.outDir,
					manifestPath: join(lease.outDir, "manifest.json"),
					hostFactsPath: join(lease.outDir, "host-facts.jsonl"),
					networkErrorsPath: join(lease.outDir, "network-errors.jsonl"),
					reportPath,
					totals: lease.counts,
					warnings,
				},
			};
		}

		// All remaining qa_* actions require an active lease + active tab.
		const tab = group.active;
		if (!tab) throw new Error("Open a browser tab first before running QA actions.");
		const lease = this.requireLease(scope.conversation, true);
		if ("tcId" in command && typeof command.tcId === "string" && command.tcId.trim() !== "") {
			lease.currentTcId = sanitizeSlug(command.tcId, "tcId");
		}
		await this.installRoute(tab.page, paused);
		this.assertLeaseStillActive(lease, signal, paused);

		if (command.action === "qa_navigate") {
			let parsed: URL;
			try {
				parsed = new URL(command.url);
			} catch {
				throw new Error("Invalid URL for qa_navigate.");
			}
			if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
				throw new Error("qa_navigate only allows http: and https: URLs.");
			}
			if (parsed.username !== "" || parsed.password !== "") {
				throw new Error("qa_navigate forbids embedded credentials in URLs.");
			}
			if (isMetadataHost(parsed.hostname)) {
				throw new Error("qa_navigate blocked: cloud metadata or link-local hosts are forbidden.");
			}
			if (!lease.origins.has(parsed.origin)) {
				throw new Error(`qa_navigate blocked: origin ${parsed.origin} is not in approved QA lease origins.`);
			}
			const preUrl = safeUrlOf(tab.page.url());
			lease.actionsUsed += 1;
			await runPageAction(tab, { action: "navigate", url: command.url });
			this.assertLeaseStillActive(lease, signal, paused);
			const postUrl = this.assertTabOrigin(lease, tab.page, "after");
			const fact = this.appendHostFact(lease, {
				tcId: lease.currentTcId,
				action: "qa_navigate",
				preUrl,
				postUrl,
			});
			return {
				result: {
					seq: fact.seq,
					url: postUrl,
					actionsUsed: lease.actionsUsed,
					actionsRemaining: lease.maxActions - lease.actionsUsed,
				},
			};
		}

		const preUrl = this.assertTabOrigin(lease, tab.page, "before");

		if (command.action === "qa_checkpoint") {
			const tcId = sanitizeSlug(command.tcId, "tcId");
			lease.currentTcId = tcId;
			lease.actionsUsed += 1;
			lease.checkpoints += 1;
			const png = await tab.page.screenshot({ type: "png", signal });
			this.assertLeaseStillActive(lease, signal, paused);
			const postUrl = this.assertTabOrigin(lease, tab.page, "after");
			const sha256 = createHash("sha256").update(png).digest("hex");
			const screenshotPath = this.uniqueScreenshotPath(lease, tcId, command.phase);
			writeFileNoFollow(screenshotPath, png, "exclusive");
			const title = await tab.page.title().catch(() => "");
			this.assertLeaseStillActive(lease, signal, paused);
			const fact = this.appendHostFact(lease, {
				tcId,
				action: "qa_checkpoint",
				phase: command.phase,
				preUrl,
				postUrl,
				title: redactText(title, 120),
				note: command.note ? redactText(command.note, 200) : undefined,
				screenshot: screenshotPath,
				sha256,
			});
			this.writeManifest(lease);
			const tc = lease.tcCounts.get(tcId) ?? emptyCounters();
			const result = {
				seq: fact.seq,
				tcId,
				phase: command.phase,
				url: postUrl,
				title: fact.title,
				screenshotPath,
				sha256,
				errors: tc,
				recentNetworkErrors: lease.networkErrors.filter((e) => e.tcId === tcId).slice(-5),
				recentConsoleErrors: lease.consoleErrors.filter((e) => e.tcId === tcId).slice(-5),
				actionsUsed: lease.actionsUsed,
				actionsRemaining: lease.maxActions - lease.actionsUsed,
			};
			if (command.includeImage) {
				const jpeg = await tab.page.screenshot({ type: "jpeg", quality: 75, signal });
				this.assertLeaseStillActive(lease, signal, paused);
				return { result, screenshot: jpeg.toString("base64") };
			}
			return { result };
		}

		lease.actionsUsed += 1;
		let subReply: Reply;
		switch (command.action) {
			case "qa_reload":
				subReply = await runPageAction(tab, { action: "reload" });
				break;
			case "qa_click":
				subReply = await runPageAction(tab, { action: "click", selector: command.selector });
				break;
			case "qa_fill":
				subReply = await runPageAction(tab, { action: "fill", selector: command.selector, text: command.text });
				break;
			case "qa_type":
				subReply = await runPageAction(tab, { action: "type", text: command.text });
				break;
			case "qa_key":
				subReply = await runPageAction(tab, { action: "key", key: command.key });
				break;
			case "qa_read":
				subReply = await runPageAction(tab, { action: "read" });
				break;
		}
		this.assertLeaseStillActive(lease, signal, paused);
		const postUrl = this.assertTabOrigin(lease, tab.page, "after");
		const fact = this.appendHostFact(lease, {
			tcId: lease.currentTcId,
			action: command.action,
			preUrl,
			postUrl,
			selector: "selector" in command ? redactText(command.selector, 160) : undefined,
			textLength: "text" in command ? command.text.length : undefined,
		});
		return {
			result: {
				seq: fact.seq,
				url: postUrl,
				actionsUsed: lease.actionsUsed,
				actionsRemaining: lease.maxActions - lease.actionsUsed,
				...(command.action === "qa_read" ? { snapshot: subReply.result } : {}),
			},
		};
	}
}
