import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { type BrowserContext, chromium } from "playwright";
import { BrowserEngine, browserLaunchOptions } from "../engine.ts";

describe("browser audio launch options", () => {
	it("keeps Playwright's headless --mute-audio by default and honors PI_ROAM_BROWSER_UNMUTE=1", () => {
		const muted = browserLaunchOptions({});
		assert.equal("ignoreDefaultArgs" in muted, false);
		assert.equal(muted.channel, "chromium");
		assert.equal(muted.chromiumSandbox, true);
		assert.equal(muted.headless, true);
		assert.deepEqual(muted.viewport, { width: 1280, height: 800 });

		const unmuted = browserLaunchOptions({ PI_ROAM_BROWSER_UNMUTE: "1" });
		assert.deepEqual(unmuted.ignoreDefaultArgs, ["--mute-audio"]);
		assert.equal(unmuted.channel, "chromium");
		assert.equal(unmuted.chromiumSandbox, true);
		assert.equal(unmuted.headless, true);
		assert.deepEqual(unmuted.viewport, { width: 1280, height: 800 });
	});

	it("wires browserLaunchOptions into BrowserEngine.run", async () => {
		let seenOptions: Record<string, unknown> | undefined;
		const root = mkdtempSync(join(tmpdir(), "pi-roam-browser-wire-"));
		const fakeChromium = {
			launchPersistentContext: async (_profile: string, options: Record<string, unknown>) => {
				seenOptions = options;
				throw new Error("stop-after-capture");
			},
		} as unknown as typeof chromium;
		const engine = new BrowserEngine(root, fakeChromium);
		try {
			await assert.rejects(
				() => engine.run({ project: "p1", conversation: "c1", folder: root, agent: false }, { action: "tabs" }),
				/stop-after-capture/,
			);
			const expected = browserLaunchOptions();
			assert.deepEqual(seenOptions, expected);
		} finally {
			await engine.close();
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("launches headless Chromium muted by default and omits --mute-audio only when PI_ROAM_BROWSER_UNMUTE=1", async () => {
		const readCommandLine = async (
			env: NodeJS.ProcessEnv,
		): Promise<{ cmdLine: string; audioError: string | null }> => {
			const profile = mkdtempSync(join(tmpdir(), "pi-roam-browser-audio-"));
			let ctx: BrowserContext | undefined;
			try {
				ctx = await chromium.launchPersistentContext(profile, browserLaunchOptions(env));
				const page = ctx.pages()[0] ?? (await ctx.newPage());
				await page.goto("chrome://version", { waitUntil: "domcontentloaded" });
				const cmdLine = (await page.locator("#command_line").textContent()) ?? "";
				let audioError: string | null = null;
				if (env.PI_ROAM_BROWSER_UNMUTE === "1") {
					await page.goto("about:blank");
					await page.setContent(
						`<button id="play">play</button><script>
							window.__audioResult = null;
							document.getElementById("play").onclick = async () => {
								try {
									const ac = new AudioContext();
									await ac.resume();
									const osc = ac.createOscillator();
									const gain = ac.createGain();
									gain.gain.value = 0.0001;
									osc.connect(gain);
									gain.connect(ac.destination);
									osc.start();
									await new Promise((r) => setTimeout(r, 80));
									osc.stop();
									await ac.close();
									window.__audioResult = { error: null };
								} catch (err) {
									window.__audioResult = { error: String(err) };
								}
							};
						</script>`,
					);
					await page.click("#play");
					await page.waitForFunction(
						() => (window as unknown as { __audioResult: unknown }).__audioResult !== null,
					);
					const res = await page.evaluate(
						() => (window as unknown as { __audioResult: { error: string | null } }).__audioResult,
					);
					audioError = res.error;
				}
				return { cmdLine, audioError };
			} finally {
				await ctx?.close();
				rmSync(profile, { recursive: true, force: true });
			}
		};

		const muted = await readCommandLine({});
		assert.equal(muted.cmdLine.includes("--mute-audio"), true, `expected --mute-audio in: ${muted.cmdLine}`);
		assert.equal(muted.cmdLine.includes("--headless"), true, `expected --headless in: ${muted.cmdLine}`);
		assert.equal(muted.cmdLine.includes("--no-sandbox"), false, `unexpected --no-sandbox in: ${muted.cmdLine}`);

		const unmuted = await readCommandLine({ PI_ROAM_BROWSER_UNMUTE: "1" });
		assert.equal(unmuted.cmdLine.includes("--mute-audio"), false, `unexpected --mute-audio in: ${unmuted.cmdLine}`);
		assert.equal(unmuted.cmdLine.includes("--no-sandbox"), false, `unexpected --no-sandbox in: ${unmuted.cmdLine}`);
		assert.equal(unmuted.audioError, null, `unexpected WebAudio error: ${unmuted.audioError}`);
	});
});
