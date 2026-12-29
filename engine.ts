import { createHash, randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import type { BrowserContext, CDPSession, chromium, Frame, Page } from "playwright";
import { isBlockedError, keepFromAsking } from "./blocked.ts";
import { diagnostics, pageAction } from "./browser-page.ts";
import type { BrowserState, Command, Point, Reply, Scope, Viewport } from "./protocol.ts";
import { isQaAction, type QaAction, QaSession } from "./qa-recorder.ts";
import { Turns } from "./turns.ts";

// Before a pane connects, agent-only tabs still need a deterministic viewport.
const viewport = { width: 1280, height: 800 };
const idleTimeout = 30 * 60 * 1000;
// How long a pane's request waits for a frame before it answers without one: how late a pane without frames learns of
// a pause, a new tab or Pi at work.
const frameWaitMs = 250;
// At most 30 frames a second for one pane: more costs bandwidth nobody sees.
const frameIntervalMs = 33;
const titleIntervalMs = 500;
// A moving page streams as small, slightly soft JPEGs. Chromium's stream has no better format, but its screenshots do: a
// page without a new frame for `stillMs` is sent once more, sharp. That one takes longer to encode, so a single change
// (a click's effect, a blinking caret) waits for it up to `sharpWaitMs` rather than turning soft and sharp again.
const movingQuality = 60;
const sharpQuality = 90;
const stillMs = 200;
const sharpWaitMs = 120;
let revision = 0;

/** What one mounted pane was sent of a tab, and its requests waiting for a newer frame, oldest first. */
type Viewer = { served: number; at: number; waiting: ((frame: boolean) => void)[]; timer?: NodeJS.Timeout };

class Tab {
	readonly id = randomUUID();
	readonly page: Page;
	readonly logs: ReturnType<typeof diagnostics>;
	readonly turns = new Turns();
	/** The newest revision when each frame last loaded a page: a picture up to that one shows what was there before. */
	readonly loaded = new WeakMap<Frame, number>();
	session?: Promise<CDPSession>;
	timer?: NodeJS.Timeout;
	frame?: Uint8Array<ArrayBuffer>;
	revision = 0;
	fitPane = true;
	scroll?: Point;
	title = "";
	blocked?: string;
	private titleAt = 0;
	private readonly viewers = new Map<string, Viewer>();
	/** The stream's newest picture, as it came, and when: the same one again is no change. */
	private streamed = "";
	private streamedAt = 0;
	private still?: NodeJS.Timeout;
	private late?: NodeJS.Timeout;
	private sharpening = false;
	private loads = 0;

	constructor(page: Page, paused: () => boolean) {
		this.page = page;
		this.logs = diagnostics(page, paused);
		// A page that only changes its address navigates too, but asks for nothing.
		const asked = new WeakSet<Frame>();
		page.on("request", (request) => {
			if (!request.isNavigationRequest()) return;
			try {
				asked.add(request.frame());
			} catch {
				asked.add(page.mainFrame()); // a page that just opened has no frame to name yet
			}
		});
		page.on("framenavigated", (frame) => {
			if (asked.delete(frame) || /^(about|data|blob):/.test(frame.url())) this.load(frame);
		});
	}

	private load(frame: Frame) {
		this.loads++;
		this.loaded.set(frame, revision);
		if (frame === this.page.mainFrame()) this.blocked = undefined;
		// What is on its way shows the page before. The new one may look the same, so the stream may stay silent.
		this.streamed = "";
		clearTimeout(this.still);
		clearTimeout(this.late);
		void this.session?.then((session) => this.sharpen(session)).catch(() => {});
	}

	async resize({ width, height }: Viewport) {
		if (![width, height].every((size) => Number.isInteger(size) && size >= 100 && size <= 4096))
			throw new Error("Viewport dimensions must be integers between 100 and 4096");
		const current = this.page.viewportSize();
		if (current?.width === width && current.height === height) return;
		await this.page.setViewportSize({ width, height });
		const session = await this.session;
		await session?.send("Emulation.setVisibleSize", { width, height });
	}

	// A busy page answers late, so a pane's stream shows the last title known and never waits for it.
	refreshTitle() {
		if (performance.now() - this.titleAt < titleIntervalMs) return;
		this.titleAt = performance.now();
		void this.page.title().then(
			(title) => {
				this.title = title;
			},
			() => {},
		);
	}

	/** Whether `id`'s request gets a frame it was not sent yet; waits for one up to `frameWaitMs`. */
	next(id: string, since?: number): Promise<boolean> {
		const viewer = this.viewers.get(id) ?? { served: 0, at: 0, waiting: [] };
		this.viewers.set(id, viewer);
		if (since === undefined) viewer.served = 0; // a new or recovered pane has nothing on screen
		return new Promise((resolve) => {
			const answer = (frame: boolean) => {
				clearTimeout(timer);
				resolve(frame);
			};
			const timer = setTimeout(() => {
				viewer.waiting.splice(viewer.waiting.indexOf(answer), 1);
				resolve(false);
			}, frameWaitMs);
			viewer.waiting.push(answer);
			this.deliver(viewer);
		});
	}

	private deliver(viewer: Viewer) {
		if (viewer.timer || !viewer.waiting.length || !this.frame || viewer.served === this.revision) return;
		const early = viewer.at + frameIntervalMs - performance.now();
		if (early > 0) {
			viewer.timer = setTimeout(() => {
				viewer.timer = undefined;
				this.deliver(viewer);
			}, early);
			return;
		}
		viewer.served = this.revision;
		viewer.at = performance.now();
		viewer.waiting.shift()!(true);
	}

	// Only encode frames for panes that are actively watching. CDP can keep
	// pushing a full stream even for a hidden, animated tab.
	async watch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => this.stop(), 3000).unref();
		this.session ??= this.start();
		await this.session;
	}

	private async start() {
		const session = await this.page.context().newCDPSession(this.page);
		// Chromium can clamp the backing window to 500 px while the page itself
		// reports 390 px. Match the screencast surface to the input coordinate space.
		await session.send("Emulation.setVisibleSize", this.page.viewportSize() ?? viewport);
		session.on("Page.screencastFrame", ({ data, metadata, sessionId }) => {
			void session.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
			const size = this.page.viewportSize();
			// The native window can finish resizing after setVisibleSize and restore
			// Chromium's minimum width. Correct the surface before showing that frame.
			if (size && (metadata.deviceWidth !== size.width || metadata.deviceHeight !== size.height)) {
				void session.send("Emulation.setVisibleSize", size).catch(() => {});
				return;
			}
			this.scroll = { x: metadata.scrollOffsetX, y: metadata.scrollOffsetY };
			if (data === this.streamed) return; // taking the sharp picture makes the stream repeat itself
			const moving = performance.now() - this.streamedAt < stillMs;
			this.streamed = data;
			this.streamedAt = performance.now();
			clearTimeout(this.still);
			clearTimeout(this.late);
			const soft = () => this.publish(Buffer.from(data, "base64"));
			if (moving) {
				soft();
				this.still = setTimeout(() => void this.sharpen(session), stillMs);
			} else {
				this.late = setTimeout(soft, sharpWaitMs);
				void this.sharpen(session);
			}
		});
		await session.send("Page.startScreencast", { format: "jpeg", quality: movingQuality });
		return session;
	}

	private publish(frame: Uint8Array<ArrayBuffer>) {
		this.frame = frame;
		this.revision = ++revision;
		for (const viewer of this.viewers.values()) this.deliver(viewer);
	}

	/** Sends the page as it is now in full quality, unless it changes meanwhile. */
	private async sharpen(session: CDPSession) {
		if (this.sharpening) {
			this.still = setTimeout(() => void this.sharpen(session), stillMs);
			return;
		}
		this.sharpening = true;
		const { streamed, loads } = this;
		try {
			const { data } = await session.send("Page.captureScreenshot", { format: "webp", quality: sharpQuality });
			if (this.streamed !== streamed || this.loads !== loads) return;
			clearTimeout(this.late);
			this.publish(Buffer.from(data, "base64"));
		} catch {
			// The page closed or navigated: the stream's own picture stands, or a page that just loaded has none yet.
			if (this.session && !this.streamed) this.still = setTimeout(() => void this.sharpen(session), stillMs);
		} finally {
			this.sharpening = false;
		}
	}

	stop() {
		clearTimeout(this.timer);
		for (const { timer, waiting } of this.viewers.values()) {
			clearTimeout(timer);
			for (const answer of waiting) answer(false);
		}
		this.viewers.clear();
		clearTimeout(this.still);
		clearTimeout(this.late);
		this.streamed = "";
		this.streamedAt = 0;
		void this.session?.then((session) => session.detach()).catch(() => {});
		this.session = undefined;
		this.frame = undefined;
		this.scroll = undefined;
		this.revision = 0;
	}
}

type Group = { tabs: Tab[]; active?: Tab; opening?: Promise<void>; agents: number; qa: QaSession };

// A persistent Chromium profile can only be opened once. Conversations have
// independent tab groups, but share authentication and the pause: people and agents use
// the pages side by side until someone pauses the agents.
class Project {
	private groups = new Map<string, Group>();
	private context?: Promise<BrowserContext>;
	private blank?: Page;
	private timer?: NodeJS.Timeout;
	private closing?: Promise<void>;
	private expired = false;
	private pauseEpoch = 0;
	private access = new AbortController();
	private launch: () => Promise<BrowserContext>;
	private idleMs: number;
	private profile: string;

	constructor(launch: () => Promise<BrowserContext>, idleMs: number, profile: string) {
		this.launch = launch;
		this.idleMs = idleMs;
		this.profile = profile;
	}

	private touch() {
		clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			void this.close();
		}, this.idleMs).unref();
	}

	async close() {
		return this.shutdown(false);
	}

	private async shutdown(wipeProfile: boolean) {
		while (this.closing) await this.closing;
		clearTimeout(this.timer);
		this.timer = undefined;
		this.expired = true;
		// Detach live groups, blank tab, and context synchronously before any await so no concurrent
		// caller can attach to or launch into this profile while shutdown/wipe is running.
		const groups = [...this.groups.values()];
		const context = this.context;
		this.groups.clear();
		this.blank = undefined;
		this.context = undefined;
		const job = (async () => {
			await Promise.allSettled(groups.map((group) => group.qa.close()));
			if (context) {
				await context.then((value) => value.close()).catch(() => {});
			}
			if (wipeProfile) await rm(this.profile, { recursive: true, force: true });
		})();
		this.closing = job;
		try {
			await job;
		} finally {
			if (this.closing === job) this.closing = undefined;
		}
	}

	private assertActive(conversation: string, group: Group) {
		if (this.closing || this.groups.get(conversation) !== group) {
			throw new Error("Browser session was reset while this action was in progress. Try again.");
		}
	}

	private track(group: Group, page: Page) {
		const paused = () => this.access.signal.aborted;
		const tab = new Tab(page, paused);
		group.qa.attachPage(page, paused);
		group.tabs.push(tab);
		group.active = tab;
		page.on("popup", (popup) => this.track(group, popup));
		page.on("close", () => {
			tab.stop();
			group.tabs.splice(group.tabs.indexOf(tab), 1);
			if (group.active === tab) group.active = group.tabs.at(-1);
		});
	}

	private async create(conversation: string, group: Group) {
		this.assertActive(conversation, group);
		if (!this.context) {
			const launched = this.launch()
				.then(async (context) => {
					await keepFromAsking(context);
					context.setDefaultTimeout(10_000);
					context.setDefaultNavigationTimeout(30_000);
					this.blank = context.pages()[0];
					return context;
				})
				.catch((error) => {
					if (this.context === launched) this.context = undefined;
					throw error;
				});
			this.context = launched;
		}
		const pending = this.context;
		const context = await pending;
		if (this.context !== pending) {
			throw new Error("Browser session was reset while this action was in progress. Try again.");
		}
		this.assertActive(conversation, group);
		const blank = this.blank;
		this.blank = undefined;
		this.track(group, blank ?? (await context.newPage()));
	}

	private async state(group: Group): Promise<BrowserState> {
		await Promise.all(
			group.tabs.map(async (tab) => {
				tab.title = await tab.page.title().catch(() => "");
			}),
		);
		return this.snapshot(group, false);
	}

	/** What a pane shows, with the newest frame it has not seen. */
	private async watch(group: Group, since?: number, viewer?: string): Promise<BrowserState> {
		const active = group.active;
		await active?.watch();
		for (const tab of group.tabs) tab.refreshTitle();
		const frame = active && viewer ? await active.next(viewer, since) : active?.revision !== since;
		// Another tab may have become active while this one waited.
		return this.snapshot(group, frame && group.active === active);
	}

	private snapshot(group: Group, frame: boolean): BrowserState {
		const active = group.active;
		return {
			tabs: group.tabs.map((tab) => ({ id: tab.id, title: tab.title, url: tab.page.url() })),
			active: active?.id ?? "",
			fitPane: active?.fitPane ?? true,
			viewport: active?.page.viewportSize() ?? viewport,
			control: this.access.signal.aborted ? "paused" : group.agents ? "agent" : "idle",
			revision: active?.revision ?? 0,
			scroll: active?.scroll,
			...(active?.blocked ? { blocked: active.blocked } : {}),
			frame: frame ? active?.frame : undefined,
		};
	}

	async run(scope: Scope, command: Command): Promise<Reply> {
		const { agent, conversation } = scope;
		const { action } = command;
		if (agent && ["state", "pause", "resume", "install", "fit", "clearData"].includes(action))
			throw new Error("This action is reserved for people");
		while (this.closing) await this.closing;
		const signal = agent ? this.access.signal : undefined;
		signal?.throwIfAborted();
		const poll = !agent && (action === "state" || action === "diagnostics");
		if (!poll && action !== "pause" && !this.access.signal.aborted) this.touch();
		if (action === "resume") {
			const epoch = this.pauseEpoch;
			if (this.access.signal.aborted) {
				const tabs = [...this.groups.values()].flatMap((group) => group.tabs);
				await Promise.all(
					tabs.map((tab) => tab.page.evaluate(() => performance.clearResourceTimings()).catch(() => {})),
				);
				if (this.pauseEpoch === epoch && this.access.signal.aborted) {
					for (const group of this.groups.values()) {
						for (const tab of group.tabs) {
							tab.stop();
							tab.logs.clearPrivate();
						}
					}
					this.access = new AbortController();
					this.touch();
				}
			}
			return {};
		}
		if (action === "pause") {
			this.pauseEpoch += 1;
			clearTimeout(this.timer);
			this.timer = undefined;
			this.access.abort(new Error("Pi is paused in this browser. Wait for a person to resume it."));
			for (const group of this.groups.values()) group.qa.onPause();
			return {};
		}
		if (action === "clearData" && command.scope === "all") {
			await this.shutdown(true);
			return {};
		}
		if (action === "clearData" && !this.groups.has(conversation)) {
			throw new Error(command.tab ? "This tab is closed" : "Open a new browser tab first");
		}
		const group: Group = this.groups.get(conversation) ?? { tabs: [], agents: 0, qa: new QaSession() };
		if (this.expired && poll) return command.action === "state" ? { state: await this.state(group) } : { result: [] };
		this.expired = false;
		if (agent) group.agents++;
		try {
			const first = !this.groups.has(conversation);
			if (first) {
				if (!this.access.signal.aborted) this.touch();
				this.groups.set(conversation, group);
				group.opening = this.create(conversation, group).catch((error) => {
					if (this.groups.get(conversation) === group) this.groups.delete(conversation);
					throw error;
				});
			}
			await group.opening;
			signal?.throwIfAborted();
			this.assertActive(conversation, group);
			if (!first && (action === "new" || (action === "navigate" && !group.active)))
				await this.create(conversation, group);
			signal?.throwIfAborted();
			this.assertActive(conversation, group);
			return await this.act(group, command, scope, signal);
		} finally {
			if (agent) group.agents--;
			// Never deliver an answer (including an error containing page content)
			// from an operation that was still in flight when someone paused.
			signal?.throwIfAborted();
		}
	}

	private async clearSiteData(group: Group, command: Extract<Command, { action: "clearData" }>): Promise<Reply> {
		const tab = command.tab ? group.tabs.find((t) => t.id === command.tab) : group.active;
		if (!tab) throw new Error(command.tab ? "This tab is closed" : "Open a new browser tab first");
		const rawUrl = tab.page.url();
		const origin = httpOrigin(rawUrl);
		if (!origin) throw new Error("Only HTTP and HTTPS sites have site data to clear");
		if (command.origin !== undefined && origin !== command.origin)
			throw new Error("The tab navigated to a different site before its data was cleared.");
		await withCdpSession(tab.page, async (cdp) => {
			await cdp.send("Storage.clearDataForOrigin", { origin, storageTypes: "all" });
			const urls = rawUrl === origin || rawUrl === `${origin}/` ? [origin] : [origin, rawUrl];
			const { cookies } = await cdp.send("Network.getCookies", { urls });
			for (const cookie of cookies) {
				await cdp.send("Network.deleteCookies", {
					name: cookie.name,
					domain: cookie.domain,
					path: cookie.path,
					...(cookie.partitionKey ? { partitionKey: cookie.partitionKey } : {}),
				});
			}
		});
		return {};
	}

	private async act(group: Group, command: Command, scope: Scope, signal?: AbortSignal): Promise<Reply> {
		if (command.action === "state") {
			if (group.active?.fitPane && command.pane) await group.active.resize(command.pane);
			return { state: await this.watch(group, command.since, command.viewer) };
		}
		if (command.action === "tabs") return { result: await this.state(group) };
		if (command.action === "switch" || command.action === "close") {
			const tab = group.tabs.find((tab) => tab.id === command.tab);
			if (!tab) throw new Error("Tab not found in this conversation");
			if (command.action === "close") await tab.page.close();
			else group.active = tab;
			return { result: await this.state(group) };
		}
		if (command.action === "clearData") return this.clearSiteData(group, command);
		if (isQaAction(command.action)) {
			return group.qa.handle(
				group,
				command as Extract<Command, { action: QaAction }>,
				scope,
				signal,
				(targetTab, subCommand) => runPageAction(targetTab as Tab, subCommand, scope, () => {}, signal),
				() => this.access.signal.aborted,
			);
		}
		const named = "tab" in command ? command.tab : undefined;
		const tab = named ? group.tabs.find((tab) => tab.id === named) : group.active;
		if (!tab) {
			if (command.action === "mouse" && command.event === "up") return {}; // what it was pressed on is gone
			throw new Error(named ? "This tab is closed" : "Open a new browser tab first");
		}
		if (command.action === "diagnostics") return { result: tab.logs.read(command.panel) };
		if (command.action === "fit") {
			tab.fitPane = true;
			return {};
		}
		if (command.action === "resize") {
			await tab.resize(command);
			tab.fitPane = false;
			return { result: tab.page.viewportSize() };
		}
		const seen = "revision" in command ? command.revision : undefined;
		const changed = "The page changed just before, so nothing was copied or pasted.";
		function check(frames: Frame[]) {
			if (seen !== undefined && frames.some((frame) => (tab!.loaded.get(frame) ?? -1) >= seen))
				throw new Error(changed);
		}
		try {
			return await runPageAction(tab, command, scope, check, signal);
		} catch (error) {
			// The page's own answer can come before the news of its successor.
			if (seen !== undefined && String(error).includes("context was destroyed")) throw new Error(changed);
			throw error;
		}
	}
}

function httpOrigin(raw: string): string | undefined {
	try {
		const parsed = new URL(raw);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : undefined;
	} catch {
		return undefined;
	}
}

async function withCdpSession(page: Page, fn: (cdp: CDPSession) => Promise<void>) {
	const cdp = await page.context().newCDPSession(page);
	try {
		await fn(cdp);
	} finally {
		await cdp.detach().catch(() => {});
	}
}

async function runPageAction(
	tab: Tab,
	command: Command,
	scope: Scope,
	check: (frames: Frame[]) => void,
	signal?: AbortSignal,
): Promise<Reply> {
	try {
		const reply = await pageAction(tab, command, scope, check, signal);
		if (command.action === "reload") tab.blocked = undefined;
		return reply;
	} catch (error) {
		if (isBlockedError(error)) tab.blocked = error.message;
		throw error;
	}
}

export function browserLaunchOptions(env: NodeJS.ProcessEnv = process.env) {
	const unmute = env.PI_ROAM_BROWSER_UNMUTE === "1";
	return {
		channel: "chromium" as const,
		chromiumSandbox: true,
		viewport,
		headless: true,
		// Playwright adds --mute-audio for headless launches by default; keep Chromium muted unless
		// PI_ROAM_BROWSER_UNMUTE=1 is explicitly set.
		...(unmute ? { ignoreDefaultArgs: ["--mute-audio"] } : {}),
	};
}

export class BrowserEngine {
	private projects = new Map<string, Project>();
	private root: string;
	private chromium: typeof chromium;
	private idleMs: number;
	constructor(root: string, browser: typeof chromium, idleMs = idleTimeout) {
		this.root = root;
		this.chromium = browser;
		this.idleMs = idleMs;
	}
	async run(scope: Scope, command: Command): Promise<Reply> {
		let project = this.projects.get(scope.project);
		if (!project) {
			const profile = join(this.root, createHash("sha256").update(scope.project).digest("hex"));
			project = new Project(
				() => this.chromium.launchPersistentContext(profile, browserLaunchOptions()),
				this.idleMs,
				profile,
			);
			this.projects.set(scope.project, project);
		}
		return project.run(scope, command);
	}
	async close() {
		await Promise.all([...this.projects.values()].map((project) => project.close()));
		this.projects.clear();
	}
}
