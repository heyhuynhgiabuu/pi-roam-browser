import { arr, bool, bytes, int, lit, num, obj, oneOf, opt, type Static, str, union } from "@earendil-works/pi-roam/v1";

export type Scope = { project: string; conversation: string; folder: string; agent: boolean };
/** A caller's scope, and what it may do beyond using the pages. */
export type Access = Scope & { /** Moves files between pages and the folder. */ files: boolean; install: boolean };
export type Point = { x: number; y: number };
export type Viewport = { width: number; height: number };
export type Region = Point & Viewport;

/** A captured selection. Screenshots use JPEG base64 without a data URL prefix. */
export type Annotation = {
	scroll?: Point;
	url: string;
	viewport: Viewport;
	region: Region;
	screenshot: string;
	element?: string;
	styles?: Record<string, string>;
	comment: string;
};

const position = { x: num(), y: num() };
const selector = str({ min: 1, max: 16384 });
const panel = oneOf("console", "errors", "network");
export type Panel = Static<typeof panel>;

const url = str({ min: 1, max: 65536 });
const tab = { tab: str({ min: 1, max: 128 }) };
const file = { selector, path: str({ max: 4096 }) };
const size = int({ min: 100, max: 4096 });
const qaSlug = str({ min: 1, max: 64 });
const qaOrigin = str({ min: 1, max: 512 });
const qaPhase = oneOf("pre", "immediate", "post-reload", "tabB-pre", "tabB-synced", "error", "other");
const qaCase = obj({
	tcId: qaSlug,
	title: str({ min: 1, max: 240 }),
	status: oneOf("PASS", "FAIL", "BLOCKED", "SKIPPED"),
	classification: opt(oneOf("PRODUCT", "TEST_CASE", "ENVIRONMENT", "DATA", "UNKNOWN")),
	blockerCategory: opt(oneOf("ENVIRONMENT", "DATA", "AUTH_OR_RBAC", "SPEC_CONFLICT", "UNDEPLOYED")),
	immediate: opt(str({ max: 120 })),
	postReload: opt(str({ max: 120 })),
	evidenceSeqs: opt(arr(int({ min: 1 }))),
	notes: opt(str({ max: 500 })),
});
// A page's link to its server carries at most 1 MiB at once and closes above it. A character takes up to 3 bytes.
export const pasteLimit = 300_000;
export const pictureLimit = 1_000_000;
const picture = obj({ type: oneOf("image/png", "image/jpeg"), bytes: bytes({ max: pictureLimit }) });
export type Picture = Static<typeof picture>;

export const parameters = {
	new: { url: opt(url) },
	navigate: { url },
	switch: tab,
	close: tab,
	back: {},
	forward: {},
	reload: {},
	tabs: {},
	screenshot: {},
	read: {},
	resize: { width: size, height: size },
	click: { selector },
	fill: { selector, text: str() },
	type: { text: str() },
	key: { key: str({ max: 128 }) },
	mouse: { event: oneOf("down", "up", "move", "click"), ...position, button: opt(oneOf("left", "middle", "right")) },
	scroll: { dx: num(), dy: num(), x: opt(num()), y: opt(num()) },
	evaluate: { script: str({ max: 1_000_000 }) },
	diagnostics: { panel },
	inspect: position,
	upload: file,
	download: file,
	qa_start: {
		ticket: str({ min: 1, max: 128 }),
		origins: arr(qaOrigin),
		apiOrigins: opt(arr(qaOrigin)),
		outDir: str({ min: 1, max: 1024 }),
		ttlMinutes: opt(int({ min: 1, max: 60 })),
		maxActions: opt(int({ min: 1, max: 60 })),
		environment: opt(str({ min: 1, max: 64 })),
	},
	qa_navigate: { url, tcId: opt(qaSlug) },
	qa_reload: { tcId: opt(qaSlug) },
	qa_click: { selector, tcId: opt(qaSlug) },
	qa_fill: { selector, text: str(), tcId: opt(qaSlug) },
	qa_type: { text: str(), tcId: opt(qaSlug) },
	qa_key: { key: str({ max: 128 }), tcId: opt(qaSlug) },
	qa_read: { tcId: opt(qaSlug) },
	qa_checkpoint: { tcId: qaSlug, phase: qaPhase, note: opt(str({ max: 400 })), includeImage: opt(bool()) },
	qa_diagnostics: { tcId: opt(qaSlug), limit: opt(int({ min: 1, max: 100 })) },
	qa_finish: {
		summary: opt(str({ max: 2000 })),
		cleanupStatus: opt(oneOf("cleaned", "retained", "na")),
		verdict: opt(oneOf("PASS", "FAIL", "PARTIAL", "BLOCKED")),
		cases: opt(arr(qaCase)),
	},
} as const;

/** The tab a person sees, which may no longer be the active one once their command arrives. */
const inTab = { tab: opt(tab.tab) };
/** The picture they see: what they copy or paste is for no page that came after. */
const seen = { ...inTab, revision: opt(int()) };

export const Command = union([
	// With `viewer` (one mounted pane) the answer waits for that pane's next frame, each frame answering one request.
	obj({
		action: lit("state"),
		since: opt(int()),
		pane: opt(obj(parameters.resize)),
		viewer: opt(str({ min: 1, max: 64 })),
	}),
	obj({ action: oneOf("install", "pause", "resume", "fit") }),
	obj({ action: lit("annotate"), ...inTab, ...position, width: opt(num()), height: opt(num()) }),
	obj({ action: oneOf("back", "forward", "reload"), ...inTab }),
	obj({ action: oneOf("tabs", "screenshot", "read") }),
	obj({ action: lit("new"), ...parameters.new }),
	obj({ action: lit("navigate"), ...inTab, ...parameters.navigate }),
	obj({ action: lit("switch"), ...parameters.switch }),
	obj({ action: lit("close"), ...parameters.close }),
	obj({ action: lit("resize"), ...parameters.resize }),
	obj({ action: lit("click"), ...parameters.click }),
	obj({ action: lit("fill"), ...parameters.fill }),
	obj({ action: lit("type"), ...inTab, ...parameters.type }),
	obj({ action: lit("paste"), ...seen, text: opt(str({ max: pasteLimit })), picture: opt(picture) }),
	obj({ action: lit("key"), ...seen, ...parameters.key }),
	obj({ action: lit("mouse"), ...inTab, ...parameters.mouse }),
	obj({ action: lit("scroll"), ...inTab, ...parameters.scroll }),
	obj({ action: lit("evaluate"), ...parameters.evaluate }),
	obj({ action: lit("diagnostics"), ...parameters.diagnostics }),
	obj({ action: lit("inspect"), ...inTab, ...parameters.inspect }),
	obj({ action: lit("upload"), ...parameters.upload }),
	obj({ action: lit("download"), ...parameters.download }),
	obj({ action: lit("clearData"), scope: oneOf("site", "all"), origin: opt(str({ max: 512 })), ...inTab }),
	obj({ action: lit("qa_start"), ...parameters.qa_start }),
	obj({ action: lit("qa_navigate"), ...parameters.qa_navigate }),
	obj({ action: lit("qa_reload"), ...parameters.qa_reload }),
	obj({ action: lit("qa_click"), ...parameters.qa_click }),
	obj({ action: lit("qa_fill"), ...parameters.qa_fill }),
	obj({ action: lit("qa_type"), ...parameters.qa_type }),
	obj({ action: lit("qa_key"), ...parameters.qa_key }),
	obj({ action: lit("qa_read"), ...parameters.qa_read }),
	obj({ action: lit("qa_checkpoint"), ...parameters.qa_checkpoint }),
	obj({ action: lit("qa_diagnostics"), ...parameters.qa_diagnostics }),
	obj({ action: lit("qa_finish"), ...parameters.qa_finish }),
]);
export type Command = Static<typeof Command>;
export type BrowserState = {
	scroll?: Point;
	tabs: { id: string; title: string; url: string }[];
	active: string;
	fitPane: boolean;
	viewport: Viewport;
	/** Who acts now: `agent` while one of its calls runs, `paused` while a person keeps agents out. */
	control: "agent" | "paused" | "idle";
	revision: number;
	/** Set when Chrome blocks input into the active tab behind an unseen dialog. */
	blocked?: string;
	/** The page as a picture: JPEG while it moves, WebP once it is still. */
	frame?: Uint8Array<ArrayBuffer>;
};
export type Reply = {
	state?: BrowserState;
	result?: unknown;
	annotation?: Annotation;
	screenshot?: string;
	/** What the page copied or cut at the person's own key press. */
	copied?: string;
	installation?: string;
};
