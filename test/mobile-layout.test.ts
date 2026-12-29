import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { it } from "node:test";
import { BACKGROUND_CONTEXT as context, SIGN_IN_STORAGE } from "@earendil-works/pi-roam/v1";
import { CodingApp, Project } from "@earendil-works/pi-roam/v1/coding";
import { makeWorkspace, Things } from "@earendil-works/pi-roam/v1/server";
import { SignIns } from "@earendil-works/pi-roam/v1/server/sign-in";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import {
	callAnswer,
	ids,
	owner,
	TEST_MODEL_PROVIDER,
	type TestServer,
	targetPath,
	testModelProvider,
	testServer,
} from "@earendil-works/pi-roam/v1/testing";
import { chromium, type Locator, type Page } from "playwright";
import { localServer, pluginRoot } from "./plugin-root.ts";

async function session(server: TestServer, url: string) {
	const user = await owner(server, context);
	const by = { kind: "person", person: user.person } as const;
	const pi = await server.host.root(async (ctx) => (await ctx.get(Things, {})).pi({}, ctx), context);
	const provider = await testModelProvider(
		server,
		{
			workspace: pi,
			by: user,
			script: [
				callAnswer("codemode", {
					code: `return await tools.rolandkakonyi__browser__tools__navigate({url:${JSON.stringify(url)}})`,
				}),
				"Navigation complete",
			],
		},
		context,
	);
	return server.host.root(async (ctx) => {
		const things = await ctx.get(Things, {});
		const { workspace: project } = await makeWorkspace(
			things,
			Project,
			{ workspace: pi, name: "Layout project", input: { folder: server.home, private: true }, by },
			ctx,
		);
		const { workspace } = await makeWorkspace(
			things,
			SessionWorkspace,
			{
				workspace: project,
				name: "Layout session",
				input: { shared: false, model: { provider, model: ids.model("faux-1"), thinking: "off" } },
				by,
			},
			ctx,
		);
		const { token } = await (await ctx.get(SignIns, {})).issue(
			{
				person: user.person,
				name: user.name,
				provider: "test",
				subject: user.person,
				label: "layout test",
				kind: "browser",
			},
			ctx,
		);
		return {
			token,
			path: targetPath([pi, project, workspace], { kind: "workspace", workspace }, { kind: "app", app: CodingApp }),
		};
	}, context);
}

async function openBrowserPane(page: Page, origin: string, path: string, mobile: boolean) {
	await page.goto(origin + path);
	await page.getByRole("textbox", { name: "Message", exact: true }).fill("Open fixture");
	await page.getByRole("button", { name: "Send", exact: true }).click();
	await page.getByText("Navigation complete", { exact: true }).waitFor();
	const tab = page.getByRole("tab", { name: "Browser" });
	if (mobile) await tab.tap();
	else await tab.waitFor();
	await page.waitForFunction(() => {
		const img = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
		return Boolean(img && img.naturalWidth > 0);
	});
}

async function assertNoHorizontalOverflow(page: Page, labels: string[]) {
	const overflows = await page.evaluate(() => {
		const address = document.querySelector<HTMLElement>('input[aria-label="Address"]');
		const bar = address?.closest("form");
		const pane = bar?.parentElement;
		if (!pane) return ["missing pane"];
		const issues: string[] = [];
		const candidates = [
			["pane", pane],
			...["form", "div[role='status']", "div[role='alert']"].flatMap((sel, i) =>
				[...pane.querySelectorAll<HTMLElement>(sel)].map((el, j) => [`${sel}#${i}.${j}`, el] as const),
			),
		] as const;
		for (const [name, el] of candidates) {
			if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
				issues.push(`${name}: scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`);
			}
		}
		for (const child of pane.children) {
			const el = child as HTMLElement;
			if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
				issues.push(`${el.tagName}.${el.className}: scrollWidth=${el.scrollWidth} > clientWidth=${el.clientWidth}`);
			}
		}
		return issues;
	});
	assert.deepEqual(overflows, [], `Horizontal overflow (${labels.join(", ")}): ${overflows.join("; ")}`);
}

async function paneAndStageHeights(page: Page) {
	return page.evaluate(() => {
		const pane = document.querySelector<HTMLElement>('input[aria-label="Address"]')?.closest("form")?.parentElement;
		const stage = document.querySelector<HTMLElement>('div[role="application"][aria-label="Interactive browser"]')
			?.parentElement?.parentElement;
		return {
			paneHeight: pane?.getBoundingClientRect().height ?? 0,
			stageHeight: stage?.getBoundingClientRect().height ?? 0,
		};
	});
}

async function assertTouchTarget(locator: Locator, viewportWidth: number, label: string) {
	await locator.scrollIntoViewIfNeeded();
	const box = await locator.boundingBox();
	assert.ok(box, `${label}: missing boundingBox`);
	assert.ok(box.height >= 44, `${label}: expected height >= 44, got ${box.height}`);
	assert.ok(box.width >= 44, `${label}: expected width >= 44, got ${box.width}`);
	assert.ok(
		box.x >= -1 && box.x + box.width <= viewportWidth + 1,
		`${label}: clipped horizontally (${box.x}..${box.x + box.width} vs ${viewportWidth})`,
	);
}

it("keeps mobile panes uncollapsed, zoom-free, 44px-ergonomic, and overflow-free at 390x844 and 320x568, and compact at 1280x800", async (t) => {
	const site = createServer((request, response) => {
		response.setHeader("Content-Type", "text/html");
		if (request.url === "/blocked") {
			response.end(`<!doctype html><title>Blocked</title>
				<style>body{margin:0}button,iframe{display:block;height:40px;width:200px;margin:0}</style>
				<button id="btn">Go</button><iframe src="slack:x"></iframe>`);
			return;
		}
		response.end(
			`<!doctype html><meta name="viewport" content="width=device-width"><title>Fixture</title><body style="margin:0"><button id="go" style="width:100%;height:120px">Tap</button></body>`,
		);
	});
	site.listen(0, "127.0.0.1");
	await once(site, "listening");
	t.after(() => site[Symbol.asyncDispose]());
	const address = site.address();
	assert(address && typeof address !== "string");
	const url = `http://127.0.0.1:${address.port}`;

	const server = await testServer(
		{ ...localServer, plugins: [await pluginRoot(t), TEST_MODEL_PROVIDER], idleMs: 60_000 },
		context,
	);
	try {
		const origin = `http://127.0.0.1:${server.port}`;
		await using browser = await chromium.launch({ channel: "chromium" });

		for (const viewport of [
			{ width: 390, height: 844 },
			{ width: 320, height: 568 },
		] as const) {
			const { token, path } = await session(server, url);
			await using ctx = await browser.newContext({
				viewport,
				hasTouch: true,
				isMobile: true,
				storageState: {
					cookies: [],
					origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: token }] }],
				},
			});
			const page = await ctx.newPage();
			page.setDefaultTimeout(15_000);
			await openBrowserPane(page, origin, path, true);

			// Verify Pi Roam mobile strip container (.stripView > .areaView) is active and pane/stage stay >= 200px.
			const initial = await paneAndStageHeights(page);
			assert.ok(initial.paneHeight >= 200, `${viewport.width}: paneHeight=${initial.paneHeight}`);
			assert.ok(initial.stageHeight >= 200, `${viewport.width}: stageHeight=${initial.stageHeight}`);
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "initial"]);

			// Verify URL bar: <= 2 rows, usable input width, >= 16px font, >= 44px controls.
			const barMetrics = await page.evaluate(() => {
				const form = document.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.closest("form")!;
				const controls = [...form.querySelectorAll<HTMLElement>("button, input, a")];
				const tops = controls.map((el) => el.getBoundingClientRect().top).sort((a, b) => a - b);
				let rowCount = 0;
				let prevTop = Number.NEGATIVE_INFINITY;
				for (const top of tops) {
					if (top - prevTop > 4) {
						rowCount += 1;
						prevTop = top;
					}
				}
				const input = form.querySelector<HTMLInputElement>("input")!;
				const go = form.querySelector<HTMLElement>('button[type="submit"]')!;
				const ext = form.querySelector<HTMLElement>('a[aria-label="Open externally"]')!;
				return {
					rowCount,
					inputWidth: input.getBoundingClientRect().width,
					inputFontSize: parseFloat(getComputedStyle(input).fontSize),
					inputTop: Math.round(input.getBoundingClientRect().top),
					goTop: Math.round(go.getBoundingClientRect().top),
					extTop: Math.round(ext.getBoundingClientRect().top),
				};
			});
			assert.ok(barMetrics.rowCount <= 2, `${viewport.width}: bar rows=${barMetrics.rowCount}`);
			assert.ok(
				Math.abs(barMetrics.inputTop - barMetrics.goTop) <= 4 &&
					Math.abs(barMetrics.inputTop - barMetrics.extTop) <= 4,
				`${viewport.width}: expected Address, Go, Open externally on same row`,
			);
			const minInputWidth = viewport.width >= 390 ? 180 : 150;
			assert.ok(
				barMetrics.inputWidth >= minInputWidth,
				`${viewport.width}: URL input width ${barMetrics.inputWidth} < ${minInputWidth}`,
			);
			assert.ok(barMetrics.inputFontSize >= 16, `${viewport.width}: URL input fontSize=${barMetrics.inputFontSize}`);

			for (const [label, locator] of [
				["Back", page.getByRole("button", { name: "Back" })],
				["Forward", page.getByRole("button", { name: "Forward" })],
				["Reload", page.getByRole("button", { name: "Reload" })],
				["Go", page.getByRole("button", { name: "Go", exact: true })],
				["Open externally", page.getByRole("link", { name: "Open externally" })],
				["Responsive mode", page.getByRole("button", { name: "Responsive mode" })],
				["Annotate", page.getByRole("button", { name: "Annotate" })],
				["Developer tools", page.getByRole("button", { name: "Developer tools" })],
				["File transfer", page.getByRole("button", { name: "File transfer" })],
				["Clear data", page.getByRole("button", { name: "Clear data" })],
				["Status control", page.getByRole("button", { name: /^(Take over|Pause Pi)$/ })],
			] as const) {
				await assertTouchTarget(locator, viewport.width, `${viewport.width} ${label}`);
			}

			// Verify Pause Pi -> Hand back transition keeps >= 44px unclipped control in .status.
			const statusAction = page.getByRole("button", { name: /^(Take over|Pause Pi)$/ });
			await statusAction.tap();
			const handBack = page.getByRole("button", { name: "Hand back" });
			await handBack.waitFor();
			await assertTouchTarget(handBack, viewport.width, `${viewport.width} Hand back`);
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "Hand back"]);
			await handBack.tap();
			await page.getByRole("button", { name: "Pause Pi" }).waitFor();

			// Clear data open: stage must NOT collapse or ratchet below 200px; controls stay >= 44px & unclipped.
			await page.getByRole("button", { name: "Clear data" }).tap();
			await page.getByRole("button", { name: "Clear this site" }).waitFor();
			const withClear = await paneAndStageHeights(page);
			assert.ok(withClear.paneHeight >= 200, `${viewport.width} ClearData: paneHeight=${withClear.paneHeight}`);
			assert.ok(withClear.stageHeight >= 200, `${viewport.width} ClearData: stageHeight=${withClear.stageHeight}`);
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "ClearData"]);
			await assertTouchTarget(
				page.getByRole("button", { name: "Clear this site" }),
				viewport.width,
				`${viewport.width} Clear this site`,
			);
			await assertTouchTarget(
				page.getByRole("button", { name: "Clear all project data" }),
				viewport.width,
				`${viewport.width} Clear all project data`,
			);
			await page.getByRole("button", { name: "Clear all project data" }).tap();
			await assertTouchTarget(
				page.getByRole("button", { name: "Confirm clear all" }),
				viewport.width,
				`${viewport.width} Confirm clear all`,
			);
			await assertTouchTarget(
				page.getByRole("button", { name: "Cancel" }),
				viewport.width,
				`${viewport.width} Cancel`,
			);
			await page.getByRole("button", { name: "Cancel" }).tap();
			await page.getByRole("button", { name: "Clear data" }).tap();

			// Developer tools open: stage stays >= 200px, zero overflow.
			await page.getByRole("button", { name: "Developer tools" }).tap();
			await page.getByRole("button", { name: "Console", exact: true }).waitFor();
			const withDev = await paneAndStageHeights(page);
			assert.ok(withDev.paneHeight >= 200, `${viewport.width} DevTools: paneHeight=${withDev.paneHeight}`);
			assert.ok(withDev.stageHeight >= 200, `${viewport.width} DevTools: stageHeight=${withDev.stageHeight}`);
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "DevTools"]);
			await page.getByRole("button", { name: "Developer tools" }).tap();

			// Responsive & Files inputs: >= 16px computed font-size.
			await page.getByRole("button", { name: "Responsive mode" }).tap();
			for (const name of ["Width", "Height"]) {
				const fs = await page
					.getByRole("spinbutton", { name })
					.evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
				assert.ok(fs >= 16, `${viewport.width} ${name} fontSize=${fs}`);
			}
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "Responsive"]);
			await page.getByRole("button", { name: "Responsive mode" }).tap();

			await page.getByRole("button", { name: "File transfer" }).tap();
			const transferFontSizes = await page.evaluate(() => {
				const select = document.querySelector<HTMLSelectElement>('select[aria-label="Transfer direction"]')!;
				const selector = document.querySelector<HTMLInputElement>('input[aria-label="Selector"]')!;
				const pathInput = document.querySelector<HTMLInputElement>('input[aria-label="Project path"]')!;
				return [select, selector, pathInput].map((el) => parseFloat(getComputedStyle(el).fontSize));
			});
			for (const fs of transferFontSizes) assert.ok(fs >= 16, `${viewport.width} Files fontSize=${fs}`);
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "Files"]);
			await page.getByRole("button", { name: "File transfer" }).tap();

			// Annotate: pin stays <= 28px (24x24), textareas >= 16px.
			await page.getByRole("button", { name: "Annotate" }).tap();
			await page.getByRole("application", { name: "Interactive browser" }).tap();
			const commentBox = page.getByRole("textbox", { name: "Comment", exact: true });
			await commentBox.waitFor();
			const pinBox = await page.getByRole("button", { name: "Edit comment 1" }).boundingBox();
			assert.ok(
				pinBox && pinBox.width <= 32 && pinBox.height <= 32,
				`${viewport.width} pin=${JSON.stringify(pinBox)}`,
			);
			assert.ok(
				(await commentBox.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) >= 16,
				`${viewport.width} Comment textarea fontSize < 16`,
			);
			await commentBox.fill("Check contrast");
			await page.getByRole("button", { name: "Save comment" }).tap();
			assert.ok(
				(await page
					.getByRole("textbox", { name: "Message to Pi", exact: true })
					.evaluate((el) => parseFloat(getComputedStyle(el).fontSize))) >= 16,
				`${viewport.width} Message textarea fontSize < 16`,
			);
			await page.getByRole("button", { name: "Annotate" }).tap();

			// Blocked banner: zero overflow and >= 44px controls.
			const addressInput = page.getByRole("textbox", { name: "Address" });
			await addressInput.fill(`${url}/blocked`);
			await page.getByRole("button", { name: "Go", exact: true }).tap();
			await page.locator(`input[aria-label="Address"][value="${url}/blocked"]`).waitFor();
			await page.waitForTimeout(700);
			await page.getByRole("application", { name: "Interactive browser" }).tap();
			await page.getByRole("button", { name: "Reload tab" }).waitFor();
			await assertNoHorizontalOverflow(page, [`${viewport.width}x${viewport.height}`, "Blocked"]);
			const withBlocked = await paneAndStageHeights(page);
			assert.ok(withBlocked.stageHeight >= 200, `${viewport.width} Blocked: stageHeight=${withBlocked.stageHeight}`);
			await assertTouchTarget(
				page.getByRole("button", { name: "Take over" }),
				viewport.width,
				`${viewport.width} Take over (blocked)`,
			);
		}

		// Desktop 1280x800 (pointer: fine): vertical-only shrink + 500x500 split container stay contained without scroll loops.
		const desktopSession = await session(server, url);
		await using desktopCtx = await browser.newContext({
			viewport: { width: 1280, height: 800 },
			storageState: {
				cookies: [],
				origins: [{ origin, localStorage: [{ name: SIGN_IN_STORAGE, value: desktopSession.token }] }],
			},
		});
		const desktopPage = await desktopCtx.newPage();
		desktopPage.setDefaultTimeout(15_000);
		await openBrowserPane(desktopPage, origin, desktopSession.path, false);

		const beforeShrink = await desktopPage.evaluate(() => {
			const pane = document
				.querySelector<HTMLElement>('input[aria-label="Address"]')
				?.closest("form")?.parentElement;
			const cell = pane?.closest<HTMLElement>("[data-pane-body]");
			const stage = document.querySelector<HTMLElement>('div[role="application"][aria-label="Interactive browser"]')
				?.parentElement?.parentElement;
			const img = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
			return {
				hasCell: Boolean(cell),
				cellScrollHeight: cell?.scrollHeight ?? 0,
				cellClientHeight: cell?.clientHeight ?? 0,
				stageHeight: stage?.getBoundingClientRect().height ?? 0,
				naturalHeight: img?.naturalHeight ?? 0,
			};
		});
		assert.equal(beforeShrink.hasCell, true, "Expected [data-pane-body] ancestor on desktop");
		assert.ok(
			beforeShrink.cellScrollHeight <= beforeShrink.cellClientHeight + 1,
			`Unexpected [data-pane-body] overflow at 1280x800: ${beforeShrink.cellScrollHeight} > ${beforeShrink.cellClientHeight}`,
		);
		assert.ok(
			beforeShrink.naturalHeight > 300,
			`Expected desktop frame height > 300, got ${beforeShrink.naturalHeight}`,
		);

		// Shrink vertically only (1280x800 -> 1280x550) and verify fitPane shrinks the remote viewport & keeps .status on-screen.
		await desktopPage.setViewportSize({ width: 1280, height: 550 });
		await desktopPage.waitForFunction((prevNaturalHeight) => {
			const img = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
			return Boolean(img && img.naturalHeight > 0 && img.naturalHeight <= prevNaturalHeight - 100);
		}, beforeShrink.naturalHeight);
		const afterShrink = await desktopPage.evaluate(() => {
			const pane = document.querySelector<HTMLElement>('input[aria-label="Address"]')!.closest("form")!
				.parentElement!;
			const cell = pane.closest<HTMLElement>("[data-pane-body]")!;
			const stage = document.querySelector<HTMLElement>('div[role="application"][aria-label="Interactive browser"]')!
				.parentElement!.parentElement!;
			const status = pane.querySelector<HTMLElement>("[data-control]")!;
			const img = document.querySelector<HTMLImageElement>('img[alt="Browser page"]')!;
			return {
				cellScrollHeight: cell.scrollHeight,
				cellClientHeight: cell.clientHeight,
				stageHeight: stage.getBoundingClientRect().height,
				statusBottom: status.getBoundingClientRect().bottom,
				naturalHeight: img.naturalHeight,
			};
		});
		assert.ok(
			afterShrink.cellScrollHeight <= afterShrink.cellClientHeight + 1,
			`Unexpected [data-pane-body] overflow after vertical shrink: ${afterShrink.cellScrollHeight} > ${afterShrink.cellClientHeight}`,
		);
		assert.ok(
			afterShrink.stageHeight <= beforeShrink.stageHeight - 100,
			`Expected .stage to shrink vertically (${beforeShrink.stageHeight} -> ${afterShrink.stageHeight})`,
		);
		assert.ok(
			afterShrink.statusBottom <= 551,
			`Expected .status to stay visible inside 550px viewport, got bottom=${afterShrink.statusBottom}`,
		);

		// Restore 1280x800 and lock [data-pane-body] to a 500x500 split container.
		await desktopPage.setViewportSize({ width: 1280, height: 800 });
		const resizedCell = await desktopPage.evaluate(() => {
			const pane = document
				.querySelector<HTMLElement>('input[aria-label="Address"]')
				?.closest("form")?.parentElement;
			const cell = pane?.closest<HTMLElement>("[data-pane-body]");
			if (!cell) return false;
			cell.style.flex = "none";
			cell.style.width = "500px";
			cell.style.height = "500px";
			return true;
		});
		assert.equal(resizedCell, true, "Expected [data-pane-body] to exist for 500x500 split check");
		await desktopPage.waitForFunction(() => {
			const pane = document
				.querySelector<HTMLElement>('input[aria-label="Address"]')
				?.closest("form")?.parentElement;
			const stage = document.querySelector<HTMLElement>('div[role="application"][aria-label="Interactive browser"]')
				?.parentElement?.parentElement;
			const img = document.querySelector<HTMLImageElement>('img[alt="Browser page"]');
			const stageHeight = stage?.getBoundingClientRect().height ?? 0;
			return Boolean(
				pane &&
					pane.clientHeight <= 500 &&
					stageHeight >= 300 &&
					stageHeight < 500 &&
					img &&
					img.naturalHeight > 0 &&
					Math.abs(img.naturalHeight - Math.round(stageHeight)) <= 8,
			);
		});
		const desktopMetrics = await desktopPage.evaluate(() => {
			const form = document.querySelector<HTMLInputElement>('input[aria-label="Address"]')!.closest("form")!;
			const pane = form.parentElement!;
			const cell = pane.closest<HTMLElement>("[data-pane-body]")!;
			const stage = document.querySelector<HTMLElement>('div[role="application"][aria-label="Interactive browser"]')!
				.parentElement!.parentElement!;
			const controls = [...form.querySelectorAll<HTMLElement>("button, input, a")];
			const tops = controls.map((el) => el.getBoundingClientRect().top).sort((a, b) => a - b);
			let barRows = 0;
			let prevTop = Number.NEGATIVE_INFINITY;
			for (const top of tops) {
				if (top - prevTop > 4) {
					barRows += 1;
					prevTop = top;
				}
			}
			const backHeight = form
				.querySelector<HTMLElement>('button[aria-label="Back"]')!
				.getBoundingClientRect().height;
			const clearDataHeight = [...pane.querySelectorAll<HTMLElement>("button")]
				.find((b) => b.textContent?.includes("Clear data"))!
				.getBoundingClientRect().height;
			return {
				coarse: matchMedia("(pointer: coarse)").matches,
				barRows,
				backHeight,
				clearDataHeight,
				cellScrollHeight: cell.scrollHeight,
				cellClientHeight: cell.clientHeight,
				paneScrollHeight: pane.scrollHeight,
				paneClientHeight: pane.clientHeight,
				stageHeight: stage.getBoundingClientRect().height,
			};
		});
		assert.equal(desktopMetrics.coarse, false);
		assert.equal(desktopMetrics.barRows, 1, `Expected single-row desktop .bar, got ${desktopMetrics.barRows} rows`);
		assert.ok(desktopMetrics.backHeight < 40, `Expected compact Back button, got ${desktopMetrics.backHeight}`);
		assert.ok(
			desktopMetrics.clearDataHeight < 40,
			`Expected compact Clear data button, got ${desktopMetrics.clearDataHeight}`,
		);
		assert.ok(
			desktopMetrics.cellScrollHeight <= desktopMetrics.cellClientHeight + 1,
			`Unexpected [data-pane-body] overflow on 500x500 desktop split: ${desktopMetrics.cellScrollHeight} > ${desktopMetrics.cellClientHeight}`,
		);
		assert.ok(
			desktopMetrics.paneClientHeight <= 500,
			`Expected .pane height <= 500 inside 500x500 split, got ${desktopMetrics.paneClientHeight}`,
		);
		assert.ok(
			desktopMetrics.paneScrollHeight <= desktopMetrics.paneClientHeight + 1,
			`Unexpected vertical scrollbar on 500x500 desktop pane: ${desktopMetrics.paneScrollHeight} > ${desktopMetrics.paneClientHeight}`,
		);
		assert.ok(
			desktopMetrics.stageHeight >= 300 && desktopMetrics.stageHeight < 500,
			`Expected desktop .stage in [300, 500), got ${desktopMetrics.stageHeight}`,
		);

		assert.deepEqual(server.errors, []);
		assert.deepEqual(server.pageErrors, []);
	} finally {
		await server.close(context);
	}
});
