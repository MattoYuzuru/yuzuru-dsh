import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
	formatArxivAbstractHtml,
	isPrivateHostname,
	isSafeRedirect,
	rewriteUrlForAdapter,
	validateUrl
} from "../core/adapters.js";
import { SmartWebCache } from "../core/cache.js";
import { WebExtractService, extractRelevantSectionsLocal } from "../core/extract-service.js";
import { SMART_FETCH_PROVIDER_ID, SmartFetchProvider } from "../core/fetch-provider.js";
import {
	cleanHtmlToMarkdown,
	decodeHtmlEntities,
	detectSpaOrChallenge
} from "../core/html-cleaner.js";
import { extractPdfText } from "../core/pdf-extractor.js";
import { TelemetryStore } from "../core/telemetry.js";

/**
 * Start an ephemeral local HTTP server on 127.0.0.1:0.
 */
async function withHttpServer(handler, fn) {
	const server = http.createServer(handler);
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const addr = server.address();
	const baseUrl = `http://127.0.0.1:${addr.port}`;
	try {
		return await fn({ baseUrl, port: addr.port, server });
	} finally {
		await new Promise((resolve) => server.close(resolve));
	}
}

/**
 * Build a minimal valid single-page PDF containing `text` (no external libraries).
 */
function buildMinimalPdf(text) {
	const escaped = text.replace(/\\/g, "\\\\").replace(/\(/g, "\\(").replace(/\)/g, "\\)");
	const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escaped}) Tj\nET\n`;
	const objects = [
		"1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
		"2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
		"3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>\nendobj\n",
		`4 0 obj\n<< /Length ${Buffer.byteLength(stream, "utf8")} >>\nstream\n${stream}endstream\nendobj\n`,
		"5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n"
	];

	let pdf = "%PDF-1.4\n";
	const offsets = [0];
	for (const obj of objects) {
		offsets.push(Buffer.byteLength(pdf, "utf8"));
		pdf += obj;
	}
	const xrefOffset = Buffer.byteLength(pdf, "utf8");
	pdf += `xref\n0 ${objects.length + 1}\n`;
	pdf += "0000000000 65535 f \n";
	for (let i = 1; i < offsets.length; i++) {
		pdf += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
	}
	pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
	return Buffer.from(pdf, "utf8");
}

function makeTempDir(prefix = "web-smart-test-") {
	return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("html-cleaner", () => {
	it("decodes named, decimal, and hex HTML entities without double-decoding", () => {
		const decoded = decodeHtmlEntities(
			"AT&amp;T &lt;tag&gt; &quot;hi&quot; &apos;ok&apos; &mdash; &ndash; &hellip; &copy; &laquo;RU&raquo; &#65; &#x1F600; &amp;lt;"
		);
		assert.equal(decoded, `AT&T <tag> "hi" 'ok' — – … © «RU» A 😀 &lt;`);
		assert.equal(decodeHtmlEntities("safe &#99999999; &unknown;"), "safe &#99999999; &unknown;");
	});

	it("strips boilerplate chrome and converts article, GFM tables, code blocks, lists, and links", () => {
		const html = `<!doctype html>
<html>
<head>
  <title>API Guide &mdash; Example</title>
  <style>.hidden { display: none; }</style>
  <script>console.log("tracking");</script>
</head>
<body>
  <header><nav><a href="/home">Home</a> <a href="/login">Login</a></nav></header>
  <div id="cookie-consent-banner" class="gdpr-banner">We use cookies! Accept all cookies.</div>
  <aside class="sidebar">Related Ads &amp; Promo</aside>
  <main>
    <article>
      <h1>Getting Started</h1>
      <p>Read the <a href="/docs/auth">Auth Docs</a> or <a href="javascript:alert(1)">ignore JS link</a> and <a href="#">empty anchor</a>.</p>
      <p style="display: none">Secret hidden text</p>
      <div aria-hidden="true">Screen reader hidden</div>
      <div hidden>Native hidden</div>
      <h2>Pricing Table</h2>
      <table>
        <thead>
          <tr><th>Plan</th><th align="right">Price</th><th>Quota</th></tr>
        </thead>
        <tbody>
          <tr><td>Free</td><td>$0</td><td>450/day</td></tr>
          <tr><td>Pro</td><td>$20 | mo</td><td>Unlimited</td></tr>
        </tbody>
      </table>
      <h2>Example Code</h2>
      <pre><code class="language-typescript">const x = 1 &lt; 2;
console.log("hello");</code></pre>
      <ul>
        <li>First <strong>bold</strong> item</li>
        <li>Second <em>italic</em> with <code>inline_code()</code></li>
      </ul>
      <blockquote><p>Important quote here.</p></blockquote>
    </article>
  </main>
  <footer>Copyright 2026 Example Corp</footer>
</body>
</html>`;

		const res = cleanHtmlToMarkdown(html, {
			baseUrl: "https://example.com/guide/intro",
			enableReadability: true
		});

		assert.equal(res.title, "API Guide — Example");
		assert.equal(res.truncated, false);
		assert.equal(res.rawChars, html.length);
		assert.ok(res.cleanedChars < res.rawChars);

		// Boilerplate removed
		assert.doesNotMatch(res.markdown, /We use cookies/i);
		assert.doesNotMatch(res.markdown, /Related Ads/i);
		assert.doesNotMatch(res.markdown, /Copyright 2026/i);
		assert.doesNotMatch(res.markdown, /tracking/);
		assert.doesNotMatch(res.markdown, /Secret hidden text/);
		assert.doesNotMatch(res.markdown, /Screen reader hidden/);
		assert.doesNotMatch(res.markdown, /Native hidden/);

		// Main content preserved cleanly
		assert.match(res.markdown, /# Getting Started/);
		assert.match(res.markdown, /\[Auth Docs\]\(https:\/\/example\.com\/docs\/auth\)/);
		assert.doesNotMatch(res.markdown, /javascript:/i);
		assert.match(res.markdown, /ignore JS link/);
		assert.match(res.markdown, /\| Plan \| Price \| Quota \|/);
		assert.match(res.markdown, /\| --- \| ---: \| --- \|/);
		assert.match(res.markdown, /\| Pro \| \$20 \\\| mo \| Unlimited \|/);
		assert.match(res.markdown, /```typescript\nconst x = 1 < 2;\nconsole\.log\("hello"\);\n```/);
		assert.match(res.markdown, /- First \*\*bold\*\* item/);
		assert.match(res.markdown, /- Second \*italic\* with `inline_code\(\)`/);
		assert.match(res.markdown, /> Important quote here\./);
	});

	it("handles deeply nested malformed HTML safely and quickly without stack overflow", () => {
		const depth = 5000;
		const html = `${"<div>".repeat(depth)}<p>Deep leaf content survived!</p>${"</div>".repeat(100)}`;
		const start = Date.now();
		const res = cleanHtmlToMarkdown(html, { enableReadability: true });
		const elapsed = Date.now() - start;

		assert.match(res.markdown, /Deep leaf content survived!/);
		assert.ok(elapsed < 1000, `Expected fast linear parse, took ${elapsed}ms`);
	});

	it("truncates safely without splitting UTF-16 surrogate pairs", () => {
		const html = `<p>${"😀".repeat(20)}</p>`;
		// Each 😀 is 2 UTF-16 code units; odd maxChars = 5 should cut cleanly at 4 (2 emojis)
		const res = cleanHtmlToMarkdown(html, { maxChars: 5 });
		assert.equal(res.truncated, true);
		assert.equal(res.markdown, "😀😀");
		assert.equal(res.markdown.length, 4);
	});

	it("detects Cloudflare challenges, empty SPA shells, and anti-bot status codes", () => {
		const cfHtml = `<html><head><title>Just a moment...</title></head><body><div id="cf-browser-verification">Checking your browser before accessing</div></body></html>`;
		const cfRes = detectSpaOrChallenge(cfHtml, "Checking your browser before accessing", 403);
		assert.equal(cfRes.blocked, true);

		const spaHtml = `<!doctype html><html><body><div id="root"></div><script src="/bundle.js"></script></body></html>`;
		const spaRes = detectSpaOrChallenge(spaHtml, "", 200);
		assert.equal(spaRes.blocked, true);
		assert.equal(spaRes.reason, "empty-spa-shell");

		const rateLimitRes = detectSpaOrChallenge("<html><body>Too many requests</body></html>", "Too many requests", 429);
		assert.equal(rateLimitRes.blocked, true);

		const normalHtml = `<html><body><main><h1>Docs</h1><p>${"Useful technical documentation. ".repeat(15)}</p></main><script src="/app.js"></script></body></html>`;
		const normalClean = cleanHtmlToMarkdown(normalHtml).markdown;
		const normalRes = detectSpaOrChallenge(normalHtml, normalClean, 200);
		assert.equal(normalRes.blocked, false);
		assert.equal(normalRes.reason, null);
	});

	it("preserves unquoted and boolean attributes on HTML5 void elements without truncating the last character", () => {
		const html = `<html><body><main>
			<p>Before <img alt=Diagram> and <img src=/pic.png alt=Architecture /> after.</p>
			<p>Should hide: <img alt=SecretGraphic hidden></p>
			<input hidden>
			<input type=hidden>
		</main></body></html>`;

		const res = cleanHtmlToMarkdown(html, { enableReadability: true });
		assert.match(res.markdown, /\bDiagram\b/);
		assert.doesNotMatch(res.markdown, /\bDiagra\b/);
		assert.match(res.markdown, /\bArchitecture\b/);
		assert.doesNotMatch(res.markdown, /SecretGraphic/);
	});
});

describe("adapters & security policy", () => {
	it("validates URLs and blocks non-http schemes, embedded credentials, and overly long URLs", () => {
		assert.equal(validateUrl("https://example.com/a").hostname, "example.com");
		assert.throws(() => validateUrl("file:///etc/passwd"), (err) => err.code === "WEB_INVALID_URL");
		assert.throws(() => validateUrl("https://user:pass@example.com/"), (err) => err.code === "WEB_BLOCKED_URL");
		assert.throws(
			() => validateUrl(`https://example.com/${"a".repeat(2100)}`),
			(err) => err.code === "WEB_INVALID_URL"
		);
	});

	it("classifies private/local hostnames accurately (IPv4, IPv6, mapped IPv6, .local/.internal)", () => {
		for (const priv of [
			"localhost",
			"api.localhost",
			"127.0.0.1",
			"10.1.2.3",
			"192.168.0.10",
			"172.16.0.1",
			"172.31.255.254",
			"169.254.169.254",
			"0.0.0.0",
			"::1",
			"[::1]",
			"fc00::1",
			"fd12:3456::1",
			"fe80::1",
			"[::ffff:7f00:1]",
			"[::ffff:a9fe:a9fe]",
			"printer.local",
			"metadata.internal"
		]) {
			assert.equal(isPrivateHostname(priv), true, `Expected private: ${priv}`);
		}

		for (const pub of ["example.com", "github.com", "8.8.8.8", "172.15.0.1", "172.32.0.1", "2606:4700:4700::1111"]) {
			assert.equal(isPrivateHostname(pub), false, `Expected public: ${pub}`);
		}
	});

	it("enforces SSRF-safe redirects while permitting safe public cross-origin and local-to-local redirects", () => {
		// Public -> public cross-origin allowed when enabled
		assert.equal(
			isSafeRedirect("https://doi.org/10.1000/xyz", "https://publisher.example.org/paper", {
				allowCrossOrigin: true
			}).allowed,
			true
		);
		// Cross-origin blocked when disabled
		assert.equal(
			isSafeRedirect("https://doi.org/10.1000/xyz", "https://publisher.example.org/paper", {
				allowCrossOrigin: false
			}).allowed,
			false
		);
		// Public -> private SSRF ALWAYS blocked
		const ssrfLocal = isSafeRedirect("https://evil.example.com/start", "http://127.0.0.1:8080/secret", {
			allowCrossOrigin: true
		});
		assert.equal(ssrfLocal.allowed, false);
		assert.match(ssrfLocal.reason, /SSRF/i);

		const ssrfMeta = isSafeRedirect("https://evil.example.com/start", "http://169.254.169.254/latest/meta-data/", {
			allowCrossOrigin: true
		});
		assert.equal(ssrfMeta.allowed, false);

		// Local -> local allowed (dev servers & local tests)
		assert.equal(
			isSafeRedirect("http://127.0.0.1:3000/a", "http://127.0.0.1:3000/b", { allowCrossOrigin: true }).allowed,
			true
		);
	});

	it("rewrites GitHub blob URLs to raw.githubusercontent.com and tags ArXiv abstract URLs", () => {
		const gh = rewriteUrlForAdapter("https://github.com/org/repo/blob/main/src/app.ts");
		assert.equal(gh.adapter, "github-raw");
		assert.equal(gh.url.toString(), "https://raw.githubusercontent.com/org/repo/main/src/app.ts");
		assert.equal(gh.originalUrl.toString(), "https://github.com/org/repo/blob/main/src/app.ts");

		const arxiv = rewriteUrlForAdapter("https://arxiv.org/abs/2401.12345");
		assert.equal(arxiv.adapter, "arxiv");
		assert.equal(arxiv.url.toString(), "https://arxiv.org/abs/2401.12345");

		const normal = rewriteUrlForAdapter("https://example.com/blog/post");
		assert.equal(normal.adapter, null);
	});

	it("extracts compact zero-noise Markdown from ArXiv abstract HTML", () => {
		const html = `<html><head>
  <meta name="citation_title" content="Attention Is Still All You Need" />
  <meta name="citation_author" content="Alice Smith" />
  <meta name="citation_author" content="Bob Jones" />
  <meta name="citation_date" content="2025/02/14" />
  <meta name="citation_arxiv_id" content="2502.09999" />
  <meta name="citation_pdf_url" content="https://arxiv.org/pdf/2502.09999" />
</head><body>
  <div class="sidebar">Lots of navigation chrome</div>
  <blockquote class="abstract mathjax"><span class="descriptor">Abstract:</span> We present a faster architecture &amp; benchmarks.</blockquote>
</body></html>`;

		const md = formatArxivAbstractHtml(html, "https://arxiv.org/abs/2502.09999");
		assert.ok(md);
		assert.match(md, /# Attention Is Still All You Need/);
		assert.match(md, /Alice Smith, Bob Jones/);
		assert.match(md, /2025\/02\/14/);
		assert.match(md, /https:\/\/arxiv\.org\/pdf\/2502\.09999/);
		assert.match(md, /We present a faster architecture & benchmarks\./);
		assert.doesNotMatch(md, /navigation chrome/);

		// Returns null when HTML does not look like an ArXiv abstract
		assert.equal(formatArxivAbstractHtml("<html><body>Nothing here</body></html>", "https://arxiv.org/abs/0000"), null);
	});
});

describe("pdf-extractor", () => {
	it("extracts multi-page text using mocked execFileImpl and splits pages cleanly", async () => {
		const pdfBuf = Buffer.from("%PDF-1.4 mock content", "utf8");
		let capturedArgs = null;
		const res = await extractPdfText(pdfBuf, {
			maxChars: 5000,
			execFileImpl: async (_bin, args) => {
				capturedArgs = args;
				return { stdout: "Page one title\nFirst body\fPage two title\nSecond body\f", stderr: "" };
			}
		});

		assert.equal(res.method, "pdftotext");
		assert.equal(res.pageCount, 2);
		assert.equal(res.truncated, false);
		assert.equal(capturedArgs.includes("-layout"), false, "default PDF extraction should use reading order without -layout");
		assert.equal(capturedArgs[1], "-");
		assert.match(res.text, /--- Page 1 ---\nPage one title/);
		assert.match(res.text, /--- Page 2 ---\nPage two title/);
		// Temp file must be cleaned up
		assert.equal(fs.existsSync(capturedArgs[0]), false);
	});

	it("returns actionable WEB_UNSUPPORTED_CONTENT_TYPE when pdftotext is missing or PDF is encrypted", async () => {
		const pdfBuf = Buffer.from("%PDF-1.4 broken", "utf8");
		await assert.rejects(
			() =>
				extractPdfText(pdfBuf, {
					execFileImpl: async () => {
						const err = new Error("spawn pdftotext ENOENT");
						err.code = "ENOENT";
						throw err;
					}
				}),
			(err) => err.code === "WEB_UNSUPPORTED_CONTENT_TYPE" && /pdftotext/i.test(err.message)
		);

		await assert.rejects(
			() =>
				extractPdfText(pdfBuf, {
					execFileImpl: async () => {
						const err = new Error("Command failed");
						err.stderr = "Command Line Error: Incorrect password";
						throw err;
					}
				}),
			(err) => err.code === "WEB_UNSUPPORTED_CONTENT_TYPE" && /password|encrypted/i.test(err.message)
		);
	});

	it("maps ERR_CHILD_PROCESS_STDIO_MAXBUFFER to WEB_FETCH_TOO_LARGE", async () => {
		const pdfBuf = Buffer.from("%PDF-1.4 huge", "utf8");
		await assert.rejects(
			() =>
				extractPdfText(pdfBuf, {
					execFileImpl: async () => {
						const err = new Error("stdout maxBuffer length exceeded");
						err.code = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
						err.killed = true;
						throw err;
					}
				}),
			(err) => err.code === "WEB_FETCH_TOO_LARGE"
		);
	});

	it("extracts text from a real minimal generated PDF using local pdftotext if installed", async (t) => {
		const hasPoppler =
			fs.existsSync("/opt/homebrew/bin/pdftotext") || fs.existsSync("/usr/local/bin/pdftotext");
		if (!hasPoppler) {
			t.skip("pdftotext binary not installed in this environment");
			return;
		}
		const pdfBuffer = buildMinimalPdf("Hello Smart PDF World 2026");
		const res = await extractPdfText(pdfBuffer, { timeoutMs: 10000, maxChars: 10000 });
		assert.equal(res.method, "pdftotext");
		assert.equal(res.pageCount, 1);
		assert.match(res.text, /Hello Smart PDF World 2026/);
	});
});

describe("SmartFetchProvider", () => {
	it("fetches HTML from local server, cleans Readability, coalesces concurrent requests, caches, and saves snapshot", async () => {
		let requestCount = 0;
		const longParagraph = "Detailed technical documentation paragraph explaining architecture and guarantees. ".repeat(
			25
		);
		const htmlPage = `<html><head><title>Coalesce Test</title></head><body>
      <nav>Top Navigation Menu</nav>
      <main><h1>Coalesce Doc</h1><p>${longParagraph}</p></main>
      <footer>Footer noise</footer>
    </body></html>`;

		const tmpDir = makeTempDir();
		try {
			await withHttpServer(
				(_req, res) => {
					requestCount += 1;
					setTimeout(() => {
						res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
						res.end(htmlPage);
					}, 60);
				},
				async ({ baseUrl }) => {
					const cache = new SmartWebCache({ persistDir: tmpDir });
					const telemetry = new TelemetryStore();
					const provider = new SmartFetchProvider({
						config: { fetch: { allowLocalhost: true } },
						cache,
						telemetry
					});

					assert.equal(provider.id, SMART_FETCH_PROVIDER_ID);
					assert.equal(provider.available(), true);
					assert.equal(await provider.ready(), true);

					const target = `${baseUrl}/docs/page?utm_source=test`;
					const [m1, m2] = await Promise.all([
						provider.fetchWithMeta({ url: target }),
						provider.fetchWithMeta({ url: `${baseUrl}/docs/page` })
					]);

					assert.equal(requestCount, 1, "Concurrent calls should coalesce into 1 HTTP request");
					assert.equal(m1.coalesced || m2.coalesced, true);
					assert.equal(m1.result.body.kind, "text");
					assert.match(m1.result.body.content, /# Coalesce Doc/);
					assert.doesNotMatch(m1.result.body.content, /Top Navigation Menu/);
					assert.ok(m1.snapshotPath && fs.existsSync(m1.snapshotPath), "Snapshot file should be written");

					// Third call must hit cache
					const m3 = await provider.fetchWithMeta({ url: `${baseUrl}/docs/page` });
					assert.equal(requestCount, 1, "Cached call should not make a network request");
					assert.equal(m3.cacheHit, true);

					const snap = telemetry.snapshot();
					assert.equal(snap.totals.fetches, 3);
					assert.equal(snap.totals.cacheHits, 1);
					assert.equal(snap.totals.coalescedHits, 1);
					assert.ok(snap.savings.charsSaved > 0);
				}
			);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});

	it("detects empty SPA shell and falls back to registered deepseek-fetch-api provider (public URLs only)", async () => {
		const spaHtml = `<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>`;

		let fallbackCalled = 0;
		const fakeDeepSeekFetch = {
			id: "deepseek-fetch-api",
			available: () => true,
			async fetch(req) {
				fallbackCalled += 1;
				return {
					url: req.url,
					statusCode: 200,
					body: {
						kind: "text",
						content: "# Rendered SPA Page\n\nThis rich content was rendered via JavaScript fallback provider and contains real details."
					},
					truncated: false
				};
			}
		};

		const telemetry = new TelemetryStore();
		const publicProvider = new SmartFetchProvider({
			telemetry,
			fetchImpl: async () => new Response(spaHtml, { status: 200, headers: { "content-type": "text/html" } }),
			webService: {
				fetchProviders: new Map([["deepseek-fetch-api", fakeDeepSeekFetch]])
			}
		});

		const meta = await publicProvider.fetchWithMeta({ url: "https://spa.example.com/app" });
		assert.equal(fallbackCalled, 1);
		assert.equal(meta.provider, "fallback:deepseek-fetch-api");
		assert.equal(meta.fallbackUsed, true);
		assert.match(meta.result.body.content, /Rendered SPA Page/);

		// Private/local SPA must NEVER be forwarded to external fallback providers
		await withHttpServer(
			(_req, res) => {
				res.writeHead(200, { "content-type": "text/html" });
				res.end(spaHtml);
			},
			async ({ baseUrl }) => {
				const localProvider = new SmartFetchProvider({
					config: { fetch: { allowLocalhost: true } },
					webService: {
						fetchProviders: new Map([["deepseek-fetch-api", fakeDeepSeekFetch]])
					}
				});
				const localMeta = await localProvider.fetchWithMeta({ url: `${baseUrl}/spa?token=secret` });
				assert.equal(fallbackCalled, 1, "private URL must not leak to external fallback provider");
				assert.equal(localMeta.fallbackUsed, false);
			}
		);
	});

	it("rewrites GitHub blob URL to raw and gracefully falls back to original GitHub URL on 404", async () => {
		const seenUrls = [];
		const provider = new SmartFetchProvider({
			fetchImpl: async (url) => {
				seenUrls.push(url);
				if (url.startsWith("https://raw.githubusercontent.com/")) {
					return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain" } });
				}
				return new Response("<html><body><main><h1>Fallback GitHub Page</h1><p>Original content</p></main></body></html>", {
					status: 200,
					headers: { "content-type": "text/html" }
				});
			}
		});

		const res = await provider.fetch({ url: "https://github.com/acme/demo/blob/main/README.md" });
		assert.equal(seenUrls.length, 2);
		assert.equal(seenUrls[0], "https://raw.githubusercontent.com/acme/demo/main/README.md");
		assert.equal(seenUrls[1], "https://github.com/acme/demo/blob/main/README.md");
		assert.equal(res.statusCode, 200);
		assert.match(res.body.content, /Fallback GitHub Page/);

		// Direct raw success path
		const okProvider = new SmartFetchProvider({
			fetchImpl: async (url) => {
				assert.equal(url, "https://raw.githubusercontent.com/acme/demo/main/README.md");
				return new Response("# Direct Raw Markdown\n\nZero HTML noise!", {
					status: 200,
					headers: { "content-type": "text/plain; charset=utf-8" }
				});
			}
		});
		const metaOk = await okProvider.fetchWithMeta({ url: "https://github.com/acme/demo/blob/main/README.md" });
		assert.equal(metaOk.provider, "smart-fetch:github-raw");
		assert.match(metaOk.result.body.content, /Direct Raw Markdown/);
	});

	it("handles local redirects and blocks SSRF redirects from public host to private IP", async () => {
		// 1. Local -> local redirect succeeds
		await withHttpServer(
			(req, res) => {
				if (req.url === "/old") {
					res.writeHead(302, { location: "/new" });
					res.end();
					return;
				}
				res.writeHead(200, { "content-type": "text/plain" });
				res.end("Arrived at /new");
			},
			async ({ baseUrl }) => {
				const provider = new SmartFetchProvider({ config: { fetch: { allowLocalhost: true } } });
				const res = await provider.fetch({ url: `${baseUrl}/old` });
				assert.equal(res.url, `${baseUrl}/new`);
				assert.equal(res.body.content, "Arrived at /new");
			}
		);

		// 2. Public -> private SSRF redirect is blocked
		const ssrfProvider = new SmartFetchProvider({
			fetchImpl: async () =>
				new Response(null, {
					status: 302,
					headers: { location: "http://169.254.169.254/latest/meta-data/" }
				})
		});
		await assert.rejects(
			() => ssrfProvider.fetch({ url: "https://public.example.com/redirect" }),
			(err) => err.code === "WEB_REDIRECT_BLOCKED"
		);

		// 3. Public -> public cross-origin redirect allowed
		const crossOriginProvider = new SmartFetchProvider({
			fetchImpl: async (url) => {
				if (url === "https://short.example.com/x") {
					return new Response(null, {
						status: 301,
						headers: { location: "https://target.example.org/final" }
					});
				}
				return new Response("Final destination text", {
					status: 200,
					headers: { "content-type": "text/plain" }
				});
			}
		});
		const crossRes = await crossOriginProvider.fetch({ url: "https://short.example.com/x" });
		assert.equal(crossRes.url, "https://target.example.org/final");
		assert.equal(crossRes.body.content, "Final destination text");
	});

	it("dispatches PDF responses (including octet-stream with .pdf URL) to pdfExtractor", async () => {
		const fakePdf = Buffer.from("%PDF-1.4 binary", "utf8");
		await withHttpServer(
			(_req, res) => {
				res.writeHead(200, { "content-type": "application/octet-stream" });
				res.end(fakePdf);
			},
			async ({ baseUrl }) => {
				let seenBytes = 0;
				const provider = new SmartFetchProvider({
					config: { fetch: { allowLocalhost: true } },
					pdfExtractor: async (buf) => {
						seenBytes = buf.byteLength;
						return { text: "Extracted PDF report text", pageCount: 1, truncated: false, method: "pdftotext" };
					}
				});

				const meta = await provider.fetchWithMeta({ url: `${baseUrl}/files/report.pdf` });
				assert.equal(seenBytes, fakePdf.byteLength);
				assert.equal(meta.provider, "smart-fetch:pdf");
				assert.equal(meta.result.body.content, "Extracted PDF report text");
			}
		);
	});

	it("exposes async ready(), localized description, and preserves title across fresh and cached fetches", async () => {
		const cache = new SmartWebCache({ persistDir: null });
		let calls = 0;
		const provider = new SmartFetchProvider({
			cache,
			fetchImpl: async () => {
				calls += 1;
				return new Response(
					"<html><head><title>Cached Title</title></head><body><main><h1>Heading</h1><p>Body text here.</p></main></body></html>",
					{ status: 200, headers: { "content-type": "text/html; charset=utf-8" } }
				);
			}
		});

		assert.equal(await provider.ready(), true);
		assert.equal(typeof provider.description, "object");
		assert.equal(typeof provider.description.en, "string");
		assert.equal(typeof provider.description.ru, "string");

		const first = await provider.fetchWithMeta({ url: "https://example.com/article" });
		assert.equal(first.title, "Cached Title");
		assert.equal(first.cacheHit, false);

		const second = await provider.fetchWithMeta({ url: "https://example.com/article" });
		assert.equal(calls, 1);
		assert.equal(second.cacheHit, true);
		assert.equal(second.title, "Cached Title");
	});

	it("returns 404 .pdf error responses as text without invoking pdfExtractor", async () => {
		let pdfCalls = 0;
		const makeProvider = (responseFactory) =>
			new SmartFetchProvider({
				fetchImpl: async () => responseFactory(),
				pdfExtractor: async () => {
					pdfCalls += 1;
					throw new Error("should not invoke pdftotext on 404");
				}
			});

		// 1. 404 HTML page on a .pdf URL
		const html404 = await makeProvider(
			() => new Response("<html><body><h1>404 Not Found</h1></body></html>", { status: 404, headers: { "content-type": "text/html" } })
		).fetch({ url: "https://example.com/missing.pdf" });
		assert.equal(html404.statusCode, 404);
		assert.equal(html404.body.kind, "text");
		assert.match(html404.body.content, /404 Not Found/);

		// 2. 404 empty body without content-type on a .pdf URL
		const empty404 = await makeProvider(() => new Response("", { status: 404 })).fetch({
			url: "https://example.com/empty.pdf"
		});
		assert.equal(empty404.statusCode, 404);
		assert.equal(empty404.body.kind, "text");
		assert.equal(empty404.body.content, "");

		// 3. 404 with application/pdf content-type but error text body
		const pdfHeader404 = await makeProvider(
			() => new Response("Document not found", { status: 404, headers: { "content-type": "application/pdf" } })
		).fetch({ url: "https://example.com/gone.pdf" });
		assert.equal(pdfHeader404.statusCode, 404);
		assert.equal(pdfHeader404.body.kind, "text");
		assert.equal(pdfHeader404.body.content, "Document not found");

		assert.equal(pdfCalls, 0);
	});

	it("throws WEB_FETCH_TOO_LARGE for truncated PDFs before calling pdfExtractor and records raw byte length in telemetry", async () => {
		let pdfCalls = 0;
		const truncatedProvider = new SmartFetchProvider({
			config: { fetch: { maxResponseBytes: 1024 } },
			fetchImpl: async () => {
				const bigPdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(2048, 0x41)]);
				// Stream without content-length header so _readCappedBytes truncates mid-stream
				const stream = new ReadableStream({
					start(controller) {
						controller.enqueue(new Uint8Array(bigPdf));
						controller.close();
					}
				});
				return new Response(stream, {
					status: 200,
					headers: { "content-type": "application/pdf" }
				});
			},
			pdfExtractor: async () => {
				pdfCalls += 1;
				return { text: "should not run", pageCount: 1, truncated: false, method: "pdftotext" };
			}
		});

		await assert.rejects(
			() => truncatedProvider.fetch({ url: "https://example.com/huge.pdf" }),
			(err) => err.code === "WEB_FETCH_TOO_LARGE"
		);
		assert.equal(pdfCalls, 0);

		// Raw PDF byte length reported as rawChars in telemetry
		const rawPdf = Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(600, 0x20)]);
		const telemetry = new TelemetryStore();
		const okPdfProvider = new SmartFetchProvider({
			telemetry,
			fetchImpl: async () =>
				new Response(rawPdf, {
					status: 200,
					headers: { "content-type": "application/pdf" }
				}),
			pdfExtractor: async () => ({ text: "Short extracted text", pageCount: 1, truncated: false, method: "pdftotext" })
		});

		const meta = await okPdfProvider.fetchWithMeta({ url: "https://example.com/small.pdf" });
		assert.equal(meta.rawChars, rawPdf.byteLength);
		assert.equal(meta.cleanedChars, "Short extracted text".length);
		assert.equal(telemetry.snapshot().savings.rawChars, rawPdf.byteLength);
	});

	it("does not save snapshots on non-2xx/3xx error responses and respects fallback ready() & manual Jina redirects", async () => {
		const tmpDir = makeTempDir();
		try {
			const cache = new SmartWebCache({ persistDir: tmpDir });
			const errorBody = `<html><body><main><h1>Error</h1><p>${"Server error details. ".repeat(80)}</p></main></body></html>`;
			const errProvider = new SmartFetchProvider({
				cache,
				config: { fetch: { enableSpaFallback: false } },
				fetchImpl: async () =>
					new Response(errorBody, {
						status: 500,
						headers: { "content-type": "text/html" }
					})
			});

			const errMeta = await errProvider.fetchWithMeta({ url: "https://example.com/broken" });
			assert.equal(errMeta.result.statusCode, 500);
			assert.equal(errMeta.snapshotPath, null);
			assert.equal(fs.existsSync(path.join(tmpDir, "snapshots")), false);

			// Unready fallback provider is skipped; Jina fallback passes redirect: "manual" and rejects 3xx
			let skippedCalls = 0;
			let readyArg = null;
			let jinaRedirectOpt = null;
			const spaHtml = `<!doctype html><html><body><div id="root"></div><script src="/app.js"></script></body></html>`;
			const fbProvider = new SmartFetchProvider({
				config: {
					fetch: {
						enableSpaFallback: true,
						enableJinaFallback: true,
						fallbackProviders: ["deepseek-fetch-api"]
					}
				},
				webService: {
					fetchProviders: new Map([
						[
							"deepseek-fetch-api",
							{
								available: () => true,
								async ready(llmProvider) {
									readyArg = llmProvider;
									return false;
								},
								async fetch() {
									skippedCalls += 1;
									return { url: "https://example.com/spa", statusCode: 200, body: { kind: "text", content: "x".repeat(200) } };
								}
							}
						]
					])
				},
				fetchImpl: async (url, init) => {
					if (url.startsWith("https://r.jina.ai/")) {
						jinaRedirectOpt = init?.redirect;
						return new Response(null, { status: 302, headers: { location: "http://169.254.169.254/" } });
					}
					return new Response(spaHtml, { status: 200, headers: { "content-type": "text/html" } });
				}
			});

			const spaMeta = await fbProvider.fetchWithMeta({ url: "https://example.com/spa", llmProvider: "deepseek" });
			assert.equal(readyArg, "deepseek");
			assert.equal(skippedCalls, 0);
			assert.equal(jinaRedirectOpt, "manual");
			assert.equal(spaMeta.fallbackUsed, false);
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("SmartWebCache snapshot pruning & close()", () => {
	it("prunes oldest .md snapshots when count exceeds maxDiskEntries and closes idempotently", () => {
		const tmpDir = makeTempDir();
		try {
			const cache = new SmartWebCache({ persistDir: tmpDir, maxDiskEntries: 2 });
			const snapshotsDir = path.join(tmpDir, "snapshots");

			const p1 = cache.saveSnapshot("https://example.com/1", "Snapshot 1");
			assert.ok(p1 && fs.existsSync(p1));
			// Ensure deterministic distinct mtimes across fast filesystems
			const t0 = new Date(Date.now() - 30000);
			fs.utimesSync(p1, t0, t0);

			const p2 = cache.saveSnapshot("https://example.com/2", "Snapshot 2");
			assert.ok(p2 && fs.existsSync(p2));
			const t1 = new Date(Date.now() - 15000);
			fs.utimesSync(p2, t1, t1);

			const p3 = cache.saveSnapshot("https://example.com/3", "Snapshot 3");
			assert.ok(p3 && fs.existsSync(p3));

			const remaining = fs.readdirSync(snapshotsDir).filter((f) => f.endsWith(".md"));
			assert.equal(remaining.length, 2);
			assert.equal(fs.existsSync(p1), false, "Oldest snapshot should be pruned");
			assert.equal(fs.existsSync(p2), true);
			assert.equal(fs.existsSync(p3), true);

			// close() clears in-memory entries and is idempotent
			cache.set("fetch", "k1", { ok: true }, 60000);
			assert.equal(cache.stats().memoryEntries, 1);
			cache.close();
			assert.equal(cache.stats().memoryEntries, 0);
			assert.doesNotThrow(() => cache.close());
		} finally {
			fs.rmSync(tmpDir, { recursive: true, force: true });
		}
	});
});

describe("WebExtractService & extractRelevantSectionsLocal", () => {
	const multiSectionMarkdown = `# Cloud Platform Guide

## Introduction
${"General marketing overview and background history of the company. ".repeat(20)}

## Pricing Plans

| Tier | Monthly Price | Rate Limit |
| --- | ---: | --- |
| Free | $0 | 450 req/day |
| Team | $49 | 10,000 req/day |
| Enterprise | $299 | Unlimited |

All plans include automatic retries and TLS encryption.

## Тарифы и лимиты API

Для российских клиентов доступны тарифы Базовый (0 руб/мес, лимит 450 запросов) и Профи (4900 руб/мес, лимит 50000 запросов в сутки).

## Changelog
${"Minor bug fixes and UI tweaks across older releases. ".repeat(20)}
`;

	it("ranks English pricing table and Russian sections accurately via local ranker", () => {
		const enRes = extractRelevantSectionsLocal(multiSectionMarkdown, "pricing plans and rate limits table", {
			maxChars: 800
		});
		assert.ok(enRes.matchedSections >= 1);
		assert.match(enRes.text, /## Pricing Plans/);
		assert.match(enRes.text, /\| Enterprise \| \$299 \| Unlimited \|/);
		assert.doesNotMatch(enRes.text, /Minor bug fixes/);

		const ruRes = extractRelevantSectionsLocal(multiSectionMarkdown, "тарифы и лимиты API стоимость", {
			maxChars: 800
		});
		assert.ok(ruRes.matchedSections >= 1);
		assert.match(ruRes.text, /Тарифы и лимиты API/);
		assert.match(ruRes.text, /4900 руб\/мес/);
	});

	it("uses passthrough for small pages without calling LLM", async () => {
		let llmCalls = 0;
		const fetchProvider = {
			async fetchWithMeta({ url }) {
				return {
					result: {
						url,
						statusCode: 200,
						body: { kind: "text", content: "# Short Page\n\nJust 30 chars of facts." },
						truncated: false
					},
					snapshotPath: null
				};
			}
		};
		const geminiClient = {
			isConfigured: () => true,
			async extractFocused() {
				llmCalls += 1;
				return { summary: "should not be called" };
			}
		};

		const telemetry = new TelemetryStore();
		const service = new WebExtractService({ fetchProvider, geminiClient, telemetry });
		const res = await service.extract({ url: "https://example.com/short", focus: "facts", mode: "auto" });

		assert.equal(res.modeUsed, "passthrough");
		assert.equal(llmCalls, 0);
		assert.match(res.content, /Short Page/);
		assert.equal(telemetry.snapshot().extract.byMode.passthrough, 1);
	});

	it("uses LLM extraction when available and falls back seamlessly to local ranker on error", async () => {
		const fetchProvider = {
			async fetchWithMeta({ url }) {
				return {
					result: {
						url,
						statusCode: 200,
						body: { kind: "text", content: multiSectionMarkdown },
						truncated: false
					},
					snapshotPath: "/tmp/snap.md"
				};
			}
		};

		// 1. LLM success path
		const okGemini = {
			isConfigured: () => true,
			async extractFocused({ focus }) {
				assert.match(focus, /pricing/i);
				return {
					summary: "Free: $0 (450 req/day); Team: $49 (10k req/day); Enterprise: $299 (Unlimited).",
					model: "gemini-2.5-flash-lite"
				};
			}
		};
		const telemetry = new TelemetryStore();
		const serviceOk = new WebExtractService({ fetchProvider, geminiClient: okGemini, telemetry });
		const llmRes = await serviceOk.extract({
			url: "https://example.com/guide",
			focus: "pricing tiers",
			mode: "auto",
			maxChars: 600
		});

		assert.equal(llmRes.modeUsed, "llm");
		assert.match(llmRes.content, /Enterprise: \$299/);
		assert.ok(llmRes.savedChars > 1000);
		assert.equal(llmRes.snapshotPath, "/tmp/snap.md");

		// 2. LLM failure -> seamless fallback to local ranker
		const failingGemini = {
			isConfigured: () => true,
			async extractFocused() {
				throw new Error("429 quota exceeded");
			}
		};
		const serviceFallback = new WebExtractService({ fetchProvider, geminiClient: failingGemini, telemetry });
		const fbRes = await serviceFallback.extract({
			url: "https://example.com/guide",
			focus: "pricing plans table",
			mode: "llm",
			maxChars: 700
		});

		assert.equal(fbRes.modeUsed, "local-fallback");
		assert.match(fbRes.content, /## Pricing Plans/);
		assert.match(fbRes.content, /\$49/);
		assert.equal(telemetry.snapshot().extract.byMode.llm, 1);
		assert.equal(telemetry.snapshot().extract.byMode["local-fallback"], 1);
	});

	it("returns cacheHit, focus, title, and latencyMs and rejects when extract.enabled is false", async () => {
		const fetchProvider = {
			async fetchWithMeta({ url }) {
				return {
					result: {
						url,
						statusCode: 200,
						body: { kind: "text", content: "# Short Doc\n\nKey answer is 42." },
						truncated: false
					},
					title: "Short Doc Title",
					cacheHit: true,
					snapshotPath: null
				};
			}
		};

		const service = new WebExtractService({ fetchProvider });
		const res = await service.extract({
			url: "https://example.com/doc",
			focus: "  key answer  ",
			mode: "auto"
		});

		assert.equal(res.cacheHit, true);
		assert.equal(res.focus, "key answer");
		assert.equal(res.title, "Short Doc Title");
		assert.equal(typeof res.latencyMs, "number");
		assert.ok(res.latencyMs >= 0);

		const disabledService = new WebExtractService({
			config: { extract: { enabled: false } },
			fetchProvider
		});
		await assert.rejects(
			() => disabledService.extract({ url: "https://example.com/doc", focus: "key answer" }),
			(err) => err.code === "WEB_PROVIDER_UNAVAILABLE"
		);
	});
});
