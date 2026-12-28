import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type RequestListener, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { chromium } from "playwright";
import { BrowserEngine } from "../engine.ts";
import { redactText, safeUrlOf, sanitizeSlug, validateQaOrigin, validateQaOutDir } from "../qa-recorder.ts";

function startHttpServer(handler: RequestListener): Promise<{ server: Server; origin: string }> {
	return new Promise((resolve, reject) => {
		const server = createServer(handler);
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () => {
			const addr = server.address();
			if (!addr || typeof addr === "string") {
				reject(new Error("Unexpected server address"));
				return;
			}
			resolve({ server, origin: `http://127.0.0.1:${addr.port}` });
		});
	});
}

describe("qa-recorder validation and redaction", () => {
	it("accepts exact non-PROD origins and rejects wildcards, paths, metadata, and PROD hostnames", () => {
		assert.equal(validateQaOrigin("http://127.0.0.1:3000"), "http://127.0.0.1:3000");
		assert.equal(validateQaOrigin("https://staging.example.internal"), "https://staging.example.internal");

		for (const bad of [
			"",
			"https://*.example.com",
			"https://dev.example.com/path",
			"https://dev.example.com/",
			"https://user:pass@dev.example.com",
			"file:///etc/passwd",
			"javascript:alert(1)",
			"http://169.254.169.254",
			"http://169.254.170.2",
			"http://100.100.100.200",
			"http://metadata.google.internal",
			"http://metadata.goog",
			"http://metadata.azure.internal",
			"http://metadata",
			"http://[fd00:ec2::254]",
			"http://[::ffff:6464:64c8]",
			"http://[::a9fe:a9fe]",
			"http://[64:ff9b::a9fe:a9fe]",
			"http://[fe80::1]",
			"https://prod.example.com",
			"https://app-prod.example.com",
			"https://production.example.com",
		]) {
			assert.throws(() => validateQaOrigin(bad), `Expected rejection for ${bad}`);
		}
		assert.equal(safeUrlOf("https://dev.example.com/callback?token=SECRET#access_token=HASH"), "https://dev.example.com/callback");
		assert.equal(safeUrlOf("about:blank"), "about:blank");
	});

	it("validates outDir strictly under ~/pi-scratch/qa-evidence or /tmp/e2e-qa-* and rejects git repos and symlinks", () => {
		const scratchSub = join(homedir(), "pi-scratch", "qa-evidence", "test-run-1");
		assert.equal(validateQaOutDir("~/pi-scratch/qa-evidence/test-run-1", "/tmp"), scratchSub);
		assert.match(validateQaOutDir("/tmp/e2e-qa-demo-123", "/tmp"), /\/tmp\/e2e-qa-demo-123$/);

		// Reject root folder itself, config/private paths, arbitrary /tmp paths
		for (const bad of [
			"",
			"~/pi-scratch/qa-evidence",
			"~/.config/pi/qa-out",
			"~/Library/Application Support/Pi/qa-out",
			"/tmp/other-folder",
			"/etc/passwd",
		]) {
			assert.throws(() => validateQaOutDir(bad, "/tmp"), `Expected rejection for ${bad}`);
		}

		// Reject paths inside a git repo
		const gitParent = mkdtempSync(join("/tmp", "e2e-qa-gitcheck-"));
		try {
			mkdirSync(join(gitParent, ".git"));
			assert.throws(() => validateQaOutDir(join(gitParent, "sub"), "/tmp"), /git repository/i);
		} finally {
			rmSync(gitParent, { recursive: true, force: true });
		}

		// Reject symlink escaping allowed root
		const linkBase = mkdtempSync(join("/tmp", "e2e-qa-symcheck-"));
		const escapeTarget = mkdtempSync(join(tmpdir(), "qa-escape-target-"));
		try {
			const linkPath = join(linkBase, "escape");
			symlinkSync(escapeTarget, linkPath);
			assert.throws(() => validateQaOutDir(linkPath, "/tmp"));
		} finally {
			rmSync(linkBase, { recursive: true, force: true });
			rmSync(escapeTarget, { recursive: true, force: true });
		}
	});

	it("sanitizes slugs and redacts bearer tokens, JWTs, emails, and secrets", () => {
		assert.equal(sanitizeSlug("TC-01_login.check", "tcId"), "TC-01_login.check");
		assert.throws(() => sanitizeSlug("../etc", "tcId"));
		assert.throws(() => sanitizeSlug("a/b", "tcId"));

		const redacted = redactText(
			"Authorization: Bearer SUPERSECRET1234567890 token=mySecretVal user@company.com eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.abcdef12345678",
		);
		assert.equal(redacted.includes("SUPERSECRET1234567890"), false);
		assert.equal(redacted.includes("mySecretVal"), false);
		assert.equal(redacted.includes("user@company.com"), false);
		assert.equal(redacted.includes("eyJhbGciOiJIUzI1NiJ9"), false);
	});
});

describe("qa-recorder live Playwright E2E", () => {
	let appServer: Server;
	let appOrigin: string;
	let externalServer: Server;
	let externalOrigin: string;
	let externalPosts = 0;
	let engineRoot: string;
	let outDir: string;
	let engine: BrowserEngine;

	before(async () => {
		const ext = await startHttpServer((req, res) => {
			if (req.method === "POST") externalPosts += 1;
			res.writeHead(200, { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" });
			res.end(JSON.stringify({ ok: true }));
		});
		externalServer = ext.server;
		externalOrigin = ext.origin;

		const app = await startHttpServer((req, res) => {
			const url = new URL(req.url ?? "/", "http://127.0.0.1");
			if (url.pathname === "/graphql") {
				res.writeHead(200, {
					"Content-Type": "application/json",
					"x-request-id": "req-gql-42",
					"Set-Cookie": "sid=SUPER_SECRET_COOKIE; Path=/",
				});
				res.end(
					JSON.stringify({
						data: { secretPayload: "DO_NOT_LEAK_DATA_999" },
						errors: [
							{
								message: "Validation failed for user@corp.test with Bearer SECRET_TOKEN_123456",
								extensions: { code: "BAD_USER_INPUT" },
							},
						],
					}),
				);
				return;
			}
			if (url.pathname === "/api/envelope") {
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ isSuccess: false, errorCode: "E_CONFLICT", message: "Duplicate record" }));
				return;
			}
			if (url.pathname === "/api/fail500") {
				res.writeHead(500, { "Content-Type": "text/plain" });
				res.end("Internal failure");
				return;
			}
			if (url.pathname === "/redirect-out") {
				res.writeHead(302, { Location: `${externalOrigin}/login` });
				res.end();
				return;
			}
			if (url.pathname === "/qa-passkey") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(`<!doctype html><html><head><title>QA Passkey</title></head><body>
  <button id="btn-ok">Click OK</button><div id="status">idle</div>
  <script>
    window.passkeyResult = "waiting";
    navigator.credentials.get({ publicKey: { challenge: new Uint8Array(32), timeout: 600000 } })
      .then(() => { window.passkeyResult = "ok"; }, (e) => { window.passkeyResult = e.name; });
    document.getElementById('btn-ok').onclick = () => { document.getElementById('status').textContent = 'clicked-ok'; };
  </script></body></html>`);
				return;
			}
			if (url.pathname === "/qa-blocked-frame") {
				res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
				res.end(`<!doctype html><html><head><title>QA Blocked Frame</title></head><body>
  <iframe src="slack:x"></iframe>
  <button id="btn-ok">Click OK</button><div id="status">idle</div>
  <script>
    document.getElementById('btn-ok').onclick = () => { document.getElementById('status').textContent = 'clicked-ok'; };
  </script></body></html>`);
				return;
			}
			res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
			res.end(`<!doctype html>
<html>
<head><title>QA Mock App</title></head>
<body>
  <h1>Mock App</h1>
  <input id="secret-input" type="text" />
  <button id="btn-gql">Run GraphQL</button>
  <button id="btn-env">Run Envelope</button>
  <button id="btn-500">Run 500</button>
  <button id="btn-ext-post">External POST</button>
  <button id="btn-console-err">Console Err</button>
  <div id="status">idle</div>
  <script>
    document.getElementById('btn-console-err').onclick = () => {
      console.error('Console failure with Bearer CONSOLE_SECRET_888');
    };
    document.getElementById('btn-gql').onclick = async () => {
      await fetch('/graphql?secretQuery=SHOULD_NOT_APPEAR', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer SECRET_TOKEN_123456' },
        body: JSON.stringify({ operationName: 'SaveOrder', variables: { secretVar: 'VAR_SECRET_777' } })
      });
      document.getElementById('status').textContent = 'gql-done';
    };
    document.getElementById('btn-env').onclick = async () => {
      await fetch('/api/envelope', { method: 'POST' });
      document.getElementById('status').textContent = 'env-done';
    };
    document.getElementById('btn-500').onclick = async () => {
      await fetch('/api/fail500');
      document.getElementById('status').textContent = '500-done';
    };
    document.getElementById('btn-ext-post').onclick = async () => {
      try {
        await fetch('${externalOrigin}/mutate', { method: 'POST', body: 'x' });
        document.getElementById('status').textContent = 'ext-ok';
      } catch {
        document.getElementById('status').textContent = 'ext-blocked';
      }
    };
  </script>
</body>
</html>`);
		});
		appServer = app.server;
		appOrigin = app.origin;

		engineRoot = mkdtempSync(join(tmpdir(), "pi-browser-qa-prof-"));
		outDir = join("/tmp", `e2e-qa-test-${Date.now()}`);
		engine = new BrowserEngine(engineRoot, chromium, 60_000);
	});

	after(async () => {
		await engine.close();
		appServer.close();
		externalServer.close();
		rmSync(engineRoot, { recursive: true, force: true });
		rmSync(outDir, { recursive: true, force: true });
	});

	it("captures GraphQL/envelope/HTTP errors redacted, blocks external mutations, isolates Pause Pi, and enforces lease limits", async () => {
		const scope = { project: "qa-proj", conversation: "conv-1", folder: "/tmp", agent: true };
		const humanScope = { ...scope, agent: false };

		// 1. Start lease
		const started = await engine.run(scope, {
			action: "qa_start",
			ticket: "QA-101",
			origins: [appOrigin],
			apiOrigins: [],
			outDir,
			ttlMinutes: 10,
			maxActions: 20,
			environment: "local",
		});
		assert.equal((started.result as { status: string }).status, "active");

		// 2. Navigate with query + fragment secrets & interact
		await engine.run(scope, {
			action: "qa_navigate",
			url: `${appOrigin}/?token=URL_QUERY_SECRET_123#access_token=HASH_SECRET_456`,
			tcId: "TC-01",
		});
		await engine.run(scope, {
			action: "qa_fill",
			selector: "#secret-input",
			text: "TYPED_SECRET_PASSWORD_999",
			tcId: "TC-01",
		});
		await engine.run(scope, { action: "qa_click", selector: "#btn-gql", tcId: "TC-01" });
		await engine.run(scope, { action: "qa_click", selector: "#btn-env", tcId: "TC-01" });
		await engine.run(scope, { action: "qa_click", selector: "#btn-500", tcId: "TC-01" });
		await engine.run(scope, { action: "qa_click", selector: "#btn-ext-post", tcId: "TC-01" });
		await engine.run(scope, { action: "qa_click", selector: "#btn-console-err", tcId: "TC-01" });

		// Multi-conversation isolation: conv-2 hitting /api/fail500 must NOT bleed into conv-1
		const otherScope = { project: "qa-proj", conversation: "conv-2", folder: "/tmp", agent: true };
		await engine.run(otherScope, { action: "navigate", url: `${appOrigin}/` });
		await engine.run(otherScope, { action: "click", selector: "#btn-500" });

		// Wait briefly for async response listeners to flush
		await new Promise((r) => setTimeout(r, 250));

		// 3. Checkpoint (PNG saved to disk + SHA-256 verified + 0600/0700 modes)
		const cp = await engine.run(scope, {
			action: "qa_checkpoint",
			tcId: "TC-01",
			phase: "immediate",
			note: "After triggers",
			includeImage: true,
		});
		const cpRes = cp.result as {
			screenshotPath: string;
			sha256: string;
			errors: { graphqlErrors: number; httpErrors: number; consoleErrors: number; blockedMutations: number };
			recentConsoleErrors: { messageRedacted: string }[];
		};
		assert.ok(existsSync(cpRes.screenshotPath));
		assert.equal(statSync(outDir).mode & 0o777, 0o700);
		assert.equal(statSync(cpRes.screenshotPath).mode & 0o777, 0o600);
		assert.equal(createHash("sha256").update(readFileSync(cpRes.screenshotPath)).digest("hex"), cpRes.sha256);
		assert.ok(typeof cp.screenshot === "string" && cp.screenshot.length > 100);
		assert.equal(cpRes.errors.graphqlErrors, 2, "Should catch both GraphQL errors[] and isSuccess:false");
		assert.equal(cpRes.errors.httpErrors, 1, "Should catch only conv-1 HTTP 500, not conv-2");
		assert.ok(cpRes.errors.consoleErrors >= 1, "Should catch redacted console.error");
		assert.ok(
			cpRes.recentConsoleErrors.some((e) => e.messageRedacted.includes("Console failure with [REDACTED_AUTH]")),
			"Should redact bearer token inside console.error",
		);
		assert.equal(cpRes.errors.blockedMutations, 1, "Should block external POST");
		assert.equal(externalPosts, 0, "External server must never receive blocked POST");

		// 4. Reload + post-reload checkpoint
		await engine.run(scope, { action: "qa_reload", tcId: "TC-01" });
		await engine.run(scope, { action: "qa_checkpoint", tcId: "TC-01", phase: "post-reload" });

		// 5. Reject unapproved qa_navigate origin
		await assert.rejects(
			() => engine.run(scope, { action: "qa_navigate", url: `${externalOrigin}/`, tcId: "TC-01" }),
			/not in approved QA lease origins/i,
		);

		// 6. Finish lease and assert PASS mismatch warnings (both top-level & per-TC) + zero secret leakage on disk
		const finished = await engine.run(scope, {
			action: "qa_finish",
			verdict: "PASS",
			cleanupStatus: "cleaned",
			cases: [
				{
					tcId: "TC-01",
					title: "Mock GraphQL & envelope sweep Bearer TITLE_SECRET_321",
					status: "PASS",
					immediate: "Seen",
					postReload: "Seen",
				},
			],
		});
		const finRes = finished.result as { reportPath: string; warnings: string[]; networkErrorsPath: string; hostFactsPath: string };
		assert.equal(finRes.warnings.length, 2, "Must flag both overall verdict PASS and TC-01 PASS despite runtime errors");

		const allFilesText = [
			readFileSync(join(outDir, "manifest.json"), "utf8"),
			readFileSync(finRes.hostFactsPath, "utf8"),
			readFileSync(finRes.networkErrorsPath, "utf8"),
			readFileSync(finRes.reportPath, "utf8"),
		].join("\n");

		for (const forbidden of [
			"SECRET_TOKEN_123456",
			"SUPER_SECRET_COOKIE",
			"DO_NOT_LEAK_DATA_999",
			"VAR_SECRET_777",
			"SHOULD_NOT_APPEAR",
			"TYPED_SECRET_PASSWORD_999",
			"URL_QUERY_SECRET_123",
			"HASH_SECRET_456",
			"CONSOLE_SECRET_888",
			"TITLE_SECRET_321",
			"user@corp.test",
		]) {
			assert.equal(allFilesText.includes(forbidden), false, `Found leaked string on disk: ${forbidden}`);
		}
		assert.ok(allFilesText.includes("SaveOrder"));
		assert.ok(allFilesText.includes("BAD_USER_INPUT"));
		assert.ok(allFilesText.includes("E_CONFLICT"));
		assert.ok(allFilesText.includes("QA_BLOCKED_MUTATION_ORIGIN"));

		// 6b. Pre-planted symlink manifest.json inside existing outDir must be rejected via O_NOFOLLOW
		const symDir = `${outDir}-symfile`;
		const victimDir = mkdtempSync(join(tmpdir(), "qa-victim-"));
		const victimFile = join(victimDir, "victim.txt");
		writeFileSync(victimFile, "UNTOUCHED");
		mkdirSync(symDir, { recursive: true, mode: 0o755 });
		symlinkSync(victimFile, join(symDir, "manifest.json"));
		try {
			await assert.rejects(() =>
				engine.run(scope, {
					action: "qa_start",
					ticket: "QA-SYM",
					origins: [appOrigin],
					outDir: symDir,
				}),
			);
			assert.equal(readFileSync(victimFile, "utf8"), "UNTOUCHED");
		} finally {
			rmSync(symDir, { recursive: true, force: true });
			rmSync(victimDir, { recursive: true, force: true });
		}

		// 6c. Off-origin 302 redirect revokes lease
		const redirDir = `${outDir}-redir`;
		try {
			await engine.run(scope, {
				action: "qa_start",
				ticket: "QA-REDIR",
				origins: [appOrigin],
				outDir: redirDir,
			});
			await assert.rejects(
				() => engine.run(scope, { action: "qa_navigate", url: `${appOrigin}/redirect-out`, tcId: "TC-R" }),
				/QA lease revoked: page navigated outside approved origins/i,
			);
			await assert.rejects(() => engine.run(scope, { action: "qa_read" }), /No active QA lease/i);
		} finally {
			rmSync(redirDir, { recursive: true, force: true });
		}

		// 7. Pause Pi revokes active lease & isolates paused-window traffic
		const outDir2 = `${outDir}-pause`;
		try {
			await engine.run(scope, {
				action: "qa_start",
				ticket: "QA-102",
				origins: [appOrigin],
				outDir: outDir2,
				maxActions: 2,
			});
			await engine.run(scope, { action: "qa_navigate", url: `${appOrigin}/`, tcId: "TC-P" });
			await engine.run(humanScope, { action: "pause" });
			// Human triggers 500 while paused -> must NOT be recorded in outDir2
			await engine.run(humanScope, { action: "click", selector: "#btn-500" });
			await new Promise((r) => setTimeout(r, 150));
			assert.equal(existsSync(join(outDir2, "network-errors.jsonl")), false, "Paused traffic must not record QA errors");
			await engine.run(humanScope, { action: "resume" });
			// Lease was revoked by pause -> next qa_read must fail closed until new qa_start
			await assert.rejects(() => engine.run(scope, { action: "qa_read" }), /No active QA lease/i);

			// 8. Action budget enforcement (maxActions = 1)
			await engine.run(scope, {
				action: "qa_start",
				ticket: "QA-103",
				origins: [appOrigin],
				outDir: outDir2,
				maxActions: 1,
			});
			await engine.run(scope, { action: "qa_read", tcId: "TC-02" });
			await assert.rejects(() => engine.run(scope, { action: "qa_read", tcId: "TC-02" }), /action budget exhausted/i);
			await engine.run(scope, { action: "qa_finish" });
		} finally {
			rmSync(outDir2, { recursive: true, force: true });
		}

		// 9. Passkey prompts are declined under QA lease, and qa_reload clears a frame-blocked tab without revoking lease
		const outDirBlocked = `${outDir}-blocked`;
		try {
			await engine.run(scope, {
				action: "qa_start",
				ticket: "QA-104",
				origins: [appOrigin],
				outDir: outDirBlocked,
				maxActions: 20,
			});
			await engine.run(scope, { action: "qa_navigate", url: `${appOrigin}/qa-passkey`, tcId: "TC-PK" });
			await new Promise((r) => setTimeout(r, 300));
			const pkState = await engine.run(scope, { action: "evaluate", script: "window.passkeyResult" });
			assert.equal(pkState.result, "NotAllowedError");
			await engine.run(scope, { action: "qa_click", selector: "#btn-ok", tcId: "TC-PK" });
			const pkText = await engine.run(scope, {
				action: "evaluate",
				script: "document.getElementById('status').textContent",
			});
			assert.equal(pkText.result, "clicked-ok");

			await engine.run(scope, { action: "qa_navigate", url: `${appOrigin}/qa-blocked-frame`, tcId: "TC-BLK" });
			await new Promise((r) => setTimeout(r, 700));
			await assert.rejects(
				() => engine.run(scope, { action: "qa_click", selector: "#btn-ok", tcId: "TC-BLK" }),
				/lets no input into this tab/,
			);
			await engine.run(scope, { action: "qa_navigate", url: `${appOrigin}/`, tcId: "TC-BLK" });
			await assert.rejects(
				() => engine.run(scope, { action: "qa_click", selector: "#btn-500", tcId: "TC-BLK" }),
				/lets no input into this tab/,
			);
			// qa_reload invokes reopen() via about:blank -> goBack()/goto() without triggering blockedNavigations or lease revoke
			await engine.run(scope, { action: "qa_reload", tcId: "TC-BLK" });
			await engine.run(scope, { action: "qa_click", selector: "#btn-500", tcId: "TC-BLK" });
			for (let i = 0; i < 40; i++) {
				const st = await engine.run(scope, {
					action: "evaluate",
					script: "document.getElementById('status')?.textContent",
				});
				if (st.result === "500-done") break;
				await new Promise((r) => setTimeout(r, 50));
			}
			await engine.run(scope, { action: "qa_finish" });
			const blockedManifest = JSON.parse(readFileSync(join(outDirBlocked, "manifest.json"), "utf8")) as {
				status: string;
				counts: { blockedNavigations: number; httpErrors: number };
			};
			assert.equal(blockedManifest.status, "finished");
			assert.equal(
				blockedManifest.counts.blockedNavigations,
				0,
				"qa_reload reopen() via about:blank must not count as blocked navigation",
			);
			assert.ok(blockedManifest.counts.httpErrors >= 1, "qa_click after qa_reload must execute normally on the page");
		} finally {
			rmSync(outDirBlocked, { recursive: true, force: true });
		}
	});
});
