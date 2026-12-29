import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { isBlockedError } from "../blocked.ts";
import { BrowserEngine } from "../engine.ts";
import type { BrowserState, Command, Scope } from "../protocol.ts";

async function fixture(t: TestContext, idleMs?: number) {
	const root = await mkdtemp(join(tmpdir(), "pi-roam-browser-ux-"));
	const folder = join(root, "project");
	await mkdir(folder);
	const engine = new BrowserEngine(join(root, "profiles"), chromium, idleMs);
	const server = createServer((req, res) => {
		req.resume();
		res.writeHead(200, { "content-type": "text/html" });
		if (req.url === "/frame") {
			res.end(`<!doctype html><title>Blocked</title>
				<style>body{margin:0}button,iframe{display:block;height:40px;width:200px;margin:0}</style>
				<button id="button">Go</button><iframe src="slack:x"></iframe>`);
			return;
		}
		res.end(`<!doctype html><title>OK</title><button id="button">Go</button>`);
	});
	await new Promise<void>((done) => server.listen(0, done));
	t.after(async () => {
		await engine.close();
		server.closeAllConnections();
		server.close();
		await rm(root, { recursive: true, force: true });
	});
	const address = server.address();
	assert(address && typeof address !== "string");
	const port = address.port;
	const scope: Scope = { folder, conversation: "main", project: "project", agent: true };
	const run = (command: Command, override?: Partial<Scope>) => engine.run({ ...scope, ...override }, command);
	const human = (command: Command, conversation = "main") => run(command, { agent: false, conversation });
	const state = async (conversation = "main"): Promise<BrowserState> =>
		(await human({ action: "state" }, conversation)).state!;
	return {
		port,
		localhostUrl: `http://localhost:${port}`,
		loopbackUrl: `http://127.0.0.1:${port}`,
		run,
		human,
		state,
	};
}

test("pause freezes idleTimeout until resume, then closes after idleMs", async (t) => {
	const idleMs = 2500;
	const { localhostUrl, human, state } = await fixture(t, idleMs);
	await human({ action: "navigate", url: localhostUrl });
	await human({ action: "pause" });
	assert.equal((await state()).tabs.length, 1);

	// Wait longer than idleMs while polling state: project must stay open while paused.
	await delay(idleMs + 600);
	const whilePaused = await state();
	assert.equal(whilePaused.tabs.length, 1);
	assert.equal(whilePaused.control, "paused");

	// Resume restarts the idle timer, and polling alone does not reset it.
	await human({ action: "resume" });
	const afterResume = await state();
	assert.equal(afterResume.control, "idle");
	assert.equal(afterResume.tabs.length, 1);

	const deadline = Date.now() + idleMs + 2500;
	let closed = false;
	while (Date.now() < deadline) {
		if ((await state()).tabs.length === 0) {
			closed = true;
			break;
		}
		await delay(100);
	}
	assert.equal(closed, true, "expected project to close after idleMs following resume");
});

test("pause arriving while resume awaits stays paused and preserves private logs", async (t) => {
	const { localhostUrl, run, human, state } = await fixture(t);
	await human({ action: "navigate", url: localhostUrl });
	await human({ action: "pause" });
	await human({ action: "evaluate", script: `console.log("PRIVATE_WHILE_PAUSED")` });
	const resuming = human({ action: "resume" });
	await human({ action: "pause" });
	await resuming;
	assert.equal((await state()).control, "paused");
	await assert.rejects(run({ action: "new" }), /paused/);
	const consoleLogs = (await human({ action: "diagnostics", panel: "console" })).result as string[];
	assert.ok(consoleLogs.some((line) => line.includes("PRIVATE_WHILE_PAUSED")));
});

test("concurrent double resume does not orphan abort controller on subsequent pause", async (t) => {
	const { localhostUrl, run, human, state } = await fixture(t);
	await human({ action: "navigate", url: localhostUrl });
	await human({ action: "pause" });
	const r1 = human({ action: "resume" });
	const r2 = human({ action: "resume" });
	await Promise.all([r1, r2]);
	assert.equal((await state()).control, "idle");

	// Start a slow agent evaluation and pause mid-flight: pause must abort the agent cleanly.
	const slowAgent = run({
		action: "evaluate",
		script: `new Promise((resolve) => setTimeout(() => resolve("LEAKED"), 1500))`,
	});
	await delay(100);
	await human({ action: "pause" });
	await assert.rejects(slowAgent, /paused/);
});

test("clearData(all) racing an in-flight tab open does not double-launch or leak tabs", async (t) => {
	const { localhostUrl, human, state } = await fixture(t);
	const opening = human({ action: "navigate", url: localhostUrl });
	const clearing = human({ action: "clearData", scope: "all" });
	const [openRes, clearRes] = await Promise.allSettled([opening, clearing]);
	assert.equal(clearRes.status, "fulfilled");
	if (openRes.status === "rejected") {
		assert.match(String(openRes.reason), /reset|closed|aborted|Target/i);
	}
	assert.equal((await state()).tabs.length, 0);
});

test("clearData rejects agents, enforces origin pin, and wipes site or full project profile", async (t) => {
	const { localhostUrl, loopbackUrl, run, human, state } = await fixture(t);

	await assert.rejects(run({ action: "clearData", scope: "site" }), /reserved for people/);
	await assert.rejects(run({ action: "clearData", scope: "all" }), /reserved for people/);

	// clearData(all) and clearData(site) while idle/closed must not launch a blank tab
	await human({ action: "clearData", scope: "all" });
	assert.equal((await state()).tabs.length, 0);
	await assert.rejects(human({ action: "clearData", scope: "site" }), /Open a new browser tab first/);
	assert.equal((await state()).tabs.length, 0);

	await human({ action: "new" });
	await assert.rejects(human({ action: "clearData", scope: "site" }), /Only HTTP and HTTPS sites/);

	// Tab 1 on localhost
	await human({ action: "navigate", url: localhostUrl });
	await human({
		action: "evaluate",
		script: `document.cookie = "siteA=1; path=/"; localStorage.setItem("kA", "vA");`,
	});

	// Mismatched pinned origin must be rejected without clearing data
	await assert.rejects(
		human({ action: "clearData", scope: "site", origin: loopbackUrl }),
		/different site before its data was cleared/,
	);
	assert.equal((await human({ action: "evaluate", script: "localStorage.getItem('kA')" })).result, "vA");

	// Tab 2 on 127.0.0.1 (distinct origin and cookie domain)
	await human({ action: "new", url: loopbackUrl });
	await human({
		action: "evaluate",
		script: `document.cookie = "siteB=2; path=/"; localStorage.setItem("kB", "vB");`,
	});

	// Another conversation in the same project sharing the browser profile
	await human({ action: "navigate", url: loopbackUrl }, "other");

	// Clear site data for active tab (loopbackUrl / 127.0.0.1) only with matching origin
	await human({ action: "clearData", scope: "site", origin: loopbackUrl });
	assert.equal(await human({ action: "evaluate", script: "document.cookie" }).then((r) => r.result), "");
	assert.equal(await human({ action: "evaluate", script: "localStorage.getItem('kB')" }).then((r) => r.result), null);

	// First tab's origin (localhost) must remain intact
	const tabsState = await human({ action: "tabs" }).then((r) => r.result as BrowserState);
	const localhostTab = tabsState.tabs.find((tab) => tab.url.startsWith(localhostUrl));
	assert.ok(localhostTab);
	await human({ action: "switch", tab: localhostTab.id });
	assert.match(String((await human({ action: "evaluate", script: "document.cookie" })).result), /siteA=1/);
	assert.equal((await human({ action: "evaluate", script: "localStorage.getItem('kA')" })).result, "vA");

	// Navigate Tab 1 away from localhostUrl to loopbackUrl so localhostUrl is NO LONGER open in any tab
	await human({ action: "navigate", url: loopbackUrl });
	await human({
		action: "evaluate",
		script: `document.cookie = "siteB2=3; path=/"; localStorage.setItem("kB2", "vB2");`,
	});
	await human({ action: "clearData", scope: "all" });

	// clearData(all) closes context and leaves tabs empty without launching a blank tab
	assert.equal((await state()).tabs.length, 0);

	// Navigating back to localhost (closed/navigated-away origin) and loopback must find all storage & cookies wiped
	await human({ action: "navigate", url: localhostUrl });
	assert.equal((await human({ action: "evaluate", script: "document.cookie" })).result, "");
	assert.equal((await human({ action: "evaluate", script: "localStorage.getItem('kA')" })).result, null);
	await human({ action: "navigate", url: loopbackUrl });
	assert.equal((await human({ action: "evaluate", script: "document.cookie" })).result, "");
	assert.equal((await human({ action: "evaluate", script: "localStorage.getItem('kB2')" })).result, null);
	await human({ action: "navigate", url: loopbackUrl }, "other");
	assert.equal((await human({ action: "evaluate", script: "document.cookie" }, "other")).result, "");
});

test("state.blocked surfaces blocked-dialog errors, ignores subframe/clearData(site), and clears on main reload or navigation", async (t) => {
	const { localhostUrl, loopbackUrl, run, human, state } = await fixture(t);

	// Navigate to page that triggers Chrome's external app dialog via iframe
	await run({ action: "navigate", url: `${localhostUrl}/frame` });
	await delay(700);
	assert.equal((await state()).blocked, undefined);

	// Agent click hits blocked error -> state.blocked is populated
	let agentError: unknown;
	try {
		await run({ action: "mouse", event: "click", x: 50, y: 20 });
	} catch (error) {
		agentError = error;
	}
	assert.equal(isBlockedError(agentError), true);
	const afterAgent = await state();
	assert.equal(afterAgent.blocked, (agentError as Error).message);

	// An iframe navigation must NOT clear state.blocked while the tab stays blocked
	await run({
		action: "evaluate",
		script: `new Promise((done) => {
			const f = document.createElement("iframe");
			f.src = "/";
			f.onload = done;
			document.body.appendChild(f);
		})`,
	});
	assert.equal((await state()).blocked, (agentError as Error).message);

	// clearData(site) must NOT clear state.blocked
	await human({ action: "clearData", scope: "site", origin: localhostUrl });
	assert.equal((await state()).blocked, (agentError as Error).message);

	// Main-frame reload clears state.blocked
	await human({ action: "reload" });
	assert.equal((await state()).blocked, undefined);

	// Re-block in a fresh project context and verify human input also sets state.blocked, cleared by navigate
	await run({ action: "navigate", url: `${loopbackUrl}/frame` }, { project: "project-human", agent: false });
	await delay(700);
	let humanError: unknown;
	try {
		await run({ action: "mouse", event: "click", x: 50, y: 20 }, { project: "project-human", agent: false });
	} catch (error) {
		humanError = error;
	}
	assert.equal(isBlockedError(humanError), true);
	assert.equal(
		(await run({ action: "state" }, { project: "project-human", agent: false })).state!.blocked,
		(humanError as Error).message,
	);

	await run({ action: "navigate", url: `${localhostUrl}/` }, { project: "project-human", agent: false });
	assert.equal((await run({ action: "state" }, { project: "project-human", agent: false })).state!.blocked, undefined);
});
