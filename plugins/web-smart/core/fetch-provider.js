/**
 * Smart HTTP(S) WebFetchProvider implementing the `@deepseek-ai/dsh-web` contract.
 *
 * Pipeline:
 * 1. URL validation & canonical cache key lookup + in-flight request coalescing
 * 2. Domain URL adapters (GitHub blob -> raw with 404 fallback, ArXiv abstract)
 * 3. SSRF-safe manual redirect following & bounded streaming body reader
 * 4. Content-Type dispatch (PDF via pdftotext, HTML via Readability cleaner, JSON, text)
 * 5. SPA / Cloudflare challenge detection & automatic fallback provider chain
 * 6. Snapshot export, two-tier caching, and token-savings telemetry
 *
 * @module @local/dsh-web-smart/core/fetch-provider
 */

import {
	checkDnsSafety,
	formatArxivAbstractHtml,
	isBlockedHostname,
	isPrivateHostname,
	isSafeRedirect,
	rewriteUrlForAdapter,
	validateUrl
} from "./adapters.js";
import { SmartWebCache } from "./cache.js";
import { normalizeConfig } from "./config.js";
import { SmartWebError, getOptionalService, getSafeLogger, toWebError } from "./errors.js";
import {
	cleanHtmlToMarkdown,
	detectSpaOrChallenge,
	extractEmbeddedSpaData,
	hasEmbeddedSpaMarkers,
	truncateSafe
} from "./html-cleaner.js";
import { defaultDnsLookup } from "./http-transport.js";
import { extractPdfText } from "./pdf-extractor.js";
import { SafeFetchSessionPool } from "./safe-http.js";

export const SMART_FETCH_PROVIDER_ID = "smart-fetch";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const SNAPSHOT_MIN_CHARS = 1000;
const TRANSPORT_RETRY_BACKOFF_MS = 250;
const MIN_BUDGET_FOR_RETRY_OR_FALLBACK_MS = 2500;

const TRANSPORT_TIMEOUT_CODES = new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_BODY_TIMEOUT",
	"ETIMEDOUT"
]);

const RETRYABLE_TRANSPORT_CODES = new Set([
	"UND_ERR_CONNECT_TIMEOUT",
	"UND_ERR_HEADERS_TIMEOUT",
	"UND_ERR_SOCKET",
	"ECONNRESET",
	"EPIPE",
	"ETIMEDOUT",
	"EAI_AGAIN",
	"ENETUNREACH",
	"EHOSTUNREACH"
]);

const NON_FALLBACK_ERROR_CODES = new Set([
	"WEB_ABORTED",
	"WEB_BLOCKED_URL",
	"WEB_REDIRECT_BLOCKED",
	"WEB_INVALID_URL",
	"WEB_FETCH_TOO_LARGE",
	"WEB_UNSUPPORTED_CONTENT_TYPE"
]);

function describeTransportError(error) {
	let code = "";
	let detail = "";
	const seen = new Set();

	const inspect = (cur, depth) => {
		if (!cur || typeof cur !== "object" || depth > 4 || seen.has(cur)) return;
		seen.add(cur);
		if (Array.isArray(cur.errors)) {
			for (const inner of cur.errors) {
				inspect(inner, depth + 1);
				if (code) break;
			}
		}
		if (cur.cause && typeof cur.cause === "object") {
			inspect(cur.cause, depth + 1);
		}
		if (!code && typeof cur.code === "string" && cur.code.trim()) {
			code = cur.code.trim();
		}
		const msg = typeof cur.message === "string" ? cur.message.trim() : "";
		if (msg && (!detail || detail.toLowerCase() === "fetch failed")) {
			detail = msg;
		}
	};

	inspect(error, 0);
	if (!detail) {
		detail = error instanceof Error ? error.message : String(error ?? "unknown network error");
	}
	const isTimeout = TRANSPORT_TIMEOUT_CODES.has(code);
	const isTlsError = /^(?:ERR_TLS_|CERT_|DEPTH_ZERO_|UNABLE_TO_VERIFY_)/.test(code);
	const isPermanentNoRetry = code === "ENOTFOUND" || code === "EAI_NONAME" || code === "ECONNREFUSED" || isTlsError;
	const isRetryable =
		!isPermanentNoRetry &&
		(RETRYABLE_TRANSPORT_CODES.has(code) || /socket hang up|other side closed|econnreset|connect timeout/i.test(detail));

	return { code, detail, isTimeout, isRetryable };
}

function findNestedWebError(error) {
	let code = "";
	let message = "";
	const seen = new Set();
	const visit = (cur, depth) => {
		if (!cur || typeof cur !== "object" || depth > 4 || seen.has(cur)) return;
		seen.add(cur);
		if (typeof cur.code === "string" && cur.code.startsWith("WEB_")) {
			code = cur.code;
			if (typeof cur.message === "string" && cur.message.trim()) {
				message = cur.message.trim();
			}
		}
		if (cur.cause) visit(cur.cause, depth + 1);
		if (Array.isArray(cur.errors)) {
			for (const inner of cur.errors) visit(inner, depth + 1);
		}
	};
	visit(error, 0);
	return code ? { code, message } : null;
}

function sleepAbortable(ms, signal) {
	if (ms <= 0) return Promise.resolve();
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(new SmartWebError("Web fetch aborted", "WEB_ABORTED", { cause: signal.reason }));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(new SmartWebError("Web fetch aborted", "WEB_ABORTED", { cause: signal.reason }));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		timer.unref?.();
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

function parseCharset(contentType) {
	return /;\s*charset\s*=\s*"?([^";]+)"?/i.exec(contentType ?? "")?.[1]?.trim().toLowerCase();
}

function isUtf8Label(label) {
	try {
		return new TextDecoder(label).encoding === "utf-8";
	} catch {
		return false;
	}
}

function decoderForCharset(charset) {
	const declared = charset ?? "utf-8";
	try {
		return new TextDecoder(declared);
	} catch (error) {
		if (declared.split(/[\s,]+/).some(isUtf8Label)) {
			return new TextDecoder("utf-8", { fatal: true });
		}
		throw new SmartWebError(`Unsupported charset "${declared}"`, "WEB_UNSUPPORTED_CONTENT_TYPE", {
			cause: error
		});
	}
}

function hasPdfMagicBytes(bytes) {
	return (
		bytes.byteLength >= 5 &&
		bytes[0] === 0x25 && // %
		bytes[1] === 0x50 && // P
		bytes[2] === 0x44 && // D
		bytes[3] === 0x46 && // F
		bytes[4] === 0x2d // -
	);
}

function looksLikeHtmlBytes(bytes) {
	const sample = new TextDecoder("utf-8").decode(bytes.subarray(0, 512)).trimStart().toLowerCase();
	return (
		sample.startsWith("<!doctype html") ||
		sample.startsWith("<html") ||
		sample.startsWith("<head") ||
		sample.startsWith("<body")
	);
}

function createDeadlineSignal(timeoutMs, parentSignal) {
	const controller = new AbortController();
	const expiresAt = Date.now() + timeoutMs;
	let timedOut = false;

	const onParentAbort = () => {
		controller.abort(parentSignal?.reason ?? new Error("Aborted"));
	};

	if (parentSignal) {
		if (parentSignal.aborted) {
			onParentAbort();
		} else {
			parentSignal.addEventListener("abort", onParentAbort, { once: true });
		}
	}

	const timer = setTimeout(() => {
		timedOut = true;
		controller.abort(new Error(`Fetch timed out after ${timeoutMs}ms`));
	}, timeoutMs);
	timer.unref?.();

	return {
		signal: controller.signal,
		didTimeout: () => timedOut,
		remainingMs: () => Math.max(0, expiresAt - Date.now()),
		cleanup: () => {
			clearTimeout(timer);
			if (parentSignal) {
				parentSignal.removeEventListener("abort", onParentAbort);
			}
		}
	};
}

function getHeader(headers, name) {
	if (!headers) return null;
	if (typeof headers.get === "function") return headers.get(name);
	const lower = name.toLowerCase();
	for (const [k, v] of Object.entries(headers)) {
		if (k.toLowerCase() === lower) return Array.isArray(v) ? v.join(", ") : String(v);
	}
	return null;
}

function lookupFallbackProvider(webService, id) {
	const registry = webService?.fetchProviders;
	if (!registry) return null;
	if (typeof registry.get === "function") return registry.get(id) ?? null;
	if (typeof registry === "object" && Object.prototype.hasOwnProperty.call(registry, id)) {
		return registry[id] ?? null;
	}
	return null;
}

function sanitizeFetchResult(raw) {
	const kind = raw?.body?.kind === "html" ? "html" : "text";
	const content = typeof raw?.body?.content === "string" ? raw.body.content : "";
	const statusCode = Number.isInteger(raw?.statusCode) ? raw.statusCode : 200;
	return {
		url: String(raw?.url ?? ""),
		statusCode,
		body: {
			kind,
			content
		},
		truncated: Boolean(raw?.truncated)
	};
}

export class SmartFetchProvider {
	id = SMART_FETCH_PROVIDER_ID;
	title = "Smart Web Fetch";
	description = {
		en: "Free local HTTP(S) fetch with Readability HTML->Markdown cleaning, PDF extraction, GitHub/ArXiv adapters, caching, and SPA fallback.",
		ru: "Локальная HTTP(S)-загрузка с очисткой HTML в Markdown (Readability), извлечением текста из PDF, адаптерами GitHub/ArXiv, кэшированием и фолбэком для SPA."
	};

	/**
	 * @param {{
	 *   config?: Record<string, unknown>,
	 *   cache?: import('./cache.js').SmartWebCache | null,
	 *   telemetry?: import('./telemetry.js').TelemetryStore | null,
	 *   webService?: { fetchProviders?: Map<string, any> | Record<string, any> } | null,
	 *   fetchImpl?: typeof globalThis.fetch,
	 *   pdfExtractor?: typeof extractPdfText,
	 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function } | null,
	 * }} [deps={}]
	 */
	constructor({
		ctx = null,
		config,
		cache = null,
		telemetry = null,
		webService = null,
		fetchImpl = undefined,
		dnsLookup = undefined,
		pdfExtractor = extractPdfText,
		logger = null
	} = {}) {
		this.config = normalizeConfig(config);
		this.cache = cache;
		this.telemetry = telemetry;
		this.webService = webService ?? getOptionalService(ctx, "web") ?? null;
		this._usesDefaultFetch = fetchImpl === undefined;
		this.fetchImpl = fetchImpl ?? null;
		this._hasCustomDnsLookup = typeof dnsLookup === "function";
		this.dnsLookup = this._hasCustomDnsLookup ? dnsLookup : defaultDnsLookup;
		this.pdfExtractor = pdfExtractor;
		this.logger = getSafeLogger(ctx, logger);
		this._sessionPool = this._usesDefaultFetch || this._hasCustomDnsLookup
			? new SafeFetchSessionPool({
				dnsLookup: this.dnsLookup,
				allowLocalhost: this.config.fetch.allowLocalhost === true
			})
			: null;
	}

	async _getSession() {
		if (typeof this.fetchImpl === "function") {
			return {
				mode: "custom",
				fetch: this.fetchImpl,
				willUseProxy: async () => false,
				close: async () => {}
			};
		}
		if (!this._sessionPool) {
			this._sessionPool = new SafeFetchSessionPool({
				dnsLookup: this.dnsLookup,
				allowLocalhost: this.config.fetch.allowLocalhost === true
			});
		}
		return await this._sessionPool.acquire();
	}

	async dispose() {
		await this._sessionPool?.dispose();
	}

	async _assertDnsSafe(urlObj, errorCode, session = null) {
		const allowLocalhost = this.config.fetch.allowLocalhost === true;
		if (isBlockedHostname(urlObj.hostname, { allowLocalhost })) {
			throw new SmartWebError(`Blocked private or local host "${urlObj.hostname}"`, errorCode);
		}
		if (!this._usesDefaultFetch && !this._hasCustomDnsLookup) return true;
		const proxyActive = session ? await session.willUseProxy(urlObj) : false;
		const check = await checkDnsSafety(urlObj.hostname, {
			dnsLookup: this.dnsLookup,
			proxyActive,
			allowLocalhost,
			allowProxyDnsDefer: this.config.fetch.allowProxyDnsDefer === true
		});
		if (!check.allowed) {
			if (errorCode === "WEB_REDIRECT_BLOCKED" || check.address || check.isPrivateHost) {
				throw new SmartWebError(check.reason || `Blocked DNS resolution for "${urlObj.hostname}"`, errorCode);
			}
			// On initial URL: NXDOMAIN surfaces as WEB_PROVIDER_ERROR (still OUTSIDE transport fallback so internal hostnames never leak).
			// Suspicious DNS failures (ETIMEDOUT, ESERVFAIL, EREFUSED, EAI_AGAIN, ENODATA) fail closed as WEB_BLOCKED_URL.
			const resolvedCode =
				check.dnsErrorCode === "ENOTFOUND" || check.dnsErrorCode === "EAI_NONAME"
					? "WEB_PROVIDER_ERROR"
					: errorCode;
			throw new SmartWebError(check.reason || `Blocked DNS resolution for "${urlObj.hostname}"`, resolvedCode);
		}
		return check.proxyDeferred !== true;
	}

	updateConfig(nextConfig) {
		this.config = normalizeConfig(nextConfig);
		this._sessionPool?.updateOptions({
			allowLocalhost: this.config.fetch.allowLocalhost === true
		});
	}

	available() {
		return true;
	}

	async ready() {
		return true;
	}

	/**
	 * DSH `WebFetchProvider.fetch()` entry point.
	 * Returns `{ url, statusCode, body: { kind: 'text', content }, truncated }`.
	 *
	 * @param {{ url: string }} request
	 * @param {AbortSignal} [signal]
	 */
	async fetch(request, signal) {
		const meta = await this.fetchWithMeta(request, signal);
		return sanitizeFetchResult(meta.result);
	}

	/**
	 * Full fetch pipeline returning both the DSH `result` and execution metadata.
	 *
	 * @param {{ url: string }} request
	 * @param {AbortSignal} [signal]
	 */
	async fetchWithMeta(request, signal) {
		const startedAt = Date.now();
		if (signal?.aborted) {
			throw new SmartWebError("Web fetch aborted", "WEB_ABORTED", { cause: signal.reason });
		}

		const validatedUrl = validateUrl(request?.url);
		const allowLocalhost = this.config.fetch.allowLocalhost === true;
		if (isBlockedHostname(validatedUrl.hostname, { allowLocalhost })) {
			throw new SmartWebError(`Blocked private or local host "${validatedUrl.hostname}"`, "WEB_BLOCKED_URL");
		}
		const urlKey = SmartWebCache.normalizeUrlKey(validatedUrl.toString());

		// 1. Check L1 memory synchronously first so concurrent callers coalesce deterministically
		// without launching N redundant disk reads.
		const memCached =
			typeof this.cache?.getMemory === "function"
				? this.cache.getMemory("fetch", urlKey)
				: (typeof this.cache?.getAsync !== "function" ? this.cache?.get?.("fetch", urlKey) : { hit: false });
		if (memCached?.hit && memCached.value?.result) {
			const cleanResult = sanitizeFetchResult(memCached.value.result);
			const hitMeta = {
				...memCached.value,
				result: cleanResult,
				title: memCached.value.title ?? null,
				cacheHit: true,
				coalesced: false
			};
			const cachedCleaned = hitMeta.cleanedChars ?? cleanResult.body.content.length;
			this.telemetry?.recordFetch?.({
				url: cleanResult.url,
				provider: hitMeta.provider,
				cacheHit: true,
				coalesced: false,
				statusCode: cleanResult.statusCode,
				rawChars: cachedCleaned,
				cleanedChars: cachedCleaned,
				latencyMs: Date.now() - startedAt,
				ok: cleanResult.statusCode < 400,
				errorCode: null,
				fallbackUsed: Boolean(hitMeta.fallbackUsed)
			});
			return hitMeta;
		}

		// 2. Coalesce concurrent requests (checking L2 disk cache ONCE inside the coalesced leader!)
		const runOrDiskHit = async (sharedSignal) => {
			if (typeof this.cache?.getAsync === "function") {
				const diskCached = await this.cache.getAsync("fetch", urlKey);
				if (diskCached?.hit && diskCached.value?.result) {
					return { ...diskCached.value, _fromDiskCache: true };
				}
			}
			return await this._executeFetch(validatedUrl, urlKey, sharedSignal, request);
		};

		try {
			const { value, coalesced } = this.cache?.coalesce
				? await this.cache.coalesce("fetch", urlKey, runOrDiskHit, signal)
				: { value: await runOrDiskHit(signal), coalesced: false };

			const { _fromDiskCache, ...rawValue } = value;
			const isDiskHit = Boolean(_fromDiskCache);
			const cleanResult = sanitizeFetchResult(rawValue.result);
			const finalMeta = {
				...rawValue,
				result: cleanResult,
				title: rawValue.title ?? null,
				cacheHit: isDiskHit,
				coalesced: isDiskHit ? false : coalesced
			};

			const cleanedLen = finalMeta.cleanedChars ?? cleanResult.body.content.length;
			this.telemetry?.recordFetch?.({
				url: cleanResult.url,
				provider: finalMeta.provider,
				cacheHit: isDiskHit,
				coalesced: finalMeta.coalesced,
				statusCode: cleanResult.statusCode,
				// Avoid inflating charsSaved Nx across coalesced followers; only the leader counts raw savings.
				rawChars: isDiskHit || finalMeta.coalesced ? cleanedLen : (finalMeta.rawChars ?? cleanedLen),
				cleanedChars: cleanedLen,
				latencyMs: Date.now() - startedAt,
				ok: cleanResult.statusCode < 400,
				errorCode: null,
				fallbackUsed: Boolean(finalMeta.fallbackUsed)
			});

			return finalMeta;
		} catch (error) {
			const webError = toWebError(error, signal?.aborted ? "WEB_ABORTED" : "WEB_PROVIDER_ERROR");
			this.telemetry?.recordFetch?.({
				url: validatedUrl.toString(),
				provider: SMART_FETCH_PROVIDER_ID,
				cacheHit: false,
				coalesced: false,
				statusCode: 0,
				rawChars: 0,
				cleanedChars: 0,
				latencyMs: Date.now() - startedAt,
				ok: false,
				errorCode: webError.code,
				fallbackUsed: false
			});
			throw webError;
		}
	}

	async _executeFetch(validatedUrl, urlKey, parentSignal, request) {
		const fetchCfg = this.config.fetch;
		const deadline = createDeadlineSignal(fetchCfg.timeoutMs, parentSignal);
		let session = null;

		try {
			session = await this._getSession();
			// 3. Apply URL adapter (e.g. GitHub blob -> raw, GitHub repo -> README raw, ArXiv abstract/html)
			let adapted = rewriteUrlForAdapter(validatedUrl, {
				enableGithubRewrite: fetchCfg.enableGithubRewrite,
				enableArxivAdapter: fetchCfg.enableArxivAdapter
			});

			// 3b. Enforce DNS-rebinding SSRF check on initial public hostname (STRICTLY OUTSIDE transport fallback!)
			let dnsVerified = await this._assertDnsSafe(adapted.url, "WEB_BLOCKED_URL", session);

			const snapshotCap = Math.max(fetchCfg.maxBodyChars, fetchCfg.snapshotMaxChars ?? 150000);
			let statusCode = 200;
			let finalUrlStr = adapted.url.toString();
			let provider = SMART_FETCH_PROVIDER_ID;
			let fallbackUsed = false;
			let rawChars = 0;
			let fullCleanedContent = "";
			let decodedHtmlForCheck = "";
			let title = null;
			let truncated = false;
			let transportRecovered = false;

			// 4-5. Post-DNS network fetch + redirect following + bounded body reading (eligible for transport fallback on public URLs)
			let response = null;
			let finalUrl = adapted.url;
			let contentType = null;
			let mime = "";
			let bytes = new Uint8Array(0);
			let truncatedByBytes = false;

			try {
				const firstHop = await this._followRedirects(
					adapted.url,
					deadline,
					parentSignal,
					session,
					dnsVerified
				);
				response = firstHop.response;
				finalUrl = firstHop.finalUrl;
				dnsVerified = firstHop.dnsVerified;

				// Single-hop fallback if GitHub raw/README URL returns 404 (e.g. branch mismatch, lowercase readme.md, README.rst, or private path)
				if ((adapted.adapter === "github-raw" || adapted.adapter === "github-readme") && response.status === 404) {
					await response.body?.cancel?.().catch(() => {});
					adapted = { url: adapted.originalUrl, adapter: null, originalUrl: adapted.originalUrl };
					const retryInitialVerified = await this._assertDnsSafe(adapted.url, "WEB_BLOCKED_URL", session);
					const retryHop = await this._followRedirects(
						adapted.url,
						deadline,
						parentSignal,
						session,
						retryInitialVerified
					);
					response = retryHop.response;
					finalUrl = retryHop.finalUrl;
					dnsVerified = retryHop.dnsVerified;
				}

				contentType = getHeader(response.headers, "content-type");
				mime = (contentType ?? "").replace(/;.*$/s, "").trim().toLowerCase();
				({ bytes, truncatedByBytes } = await this._readCappedBytes(response, deadline, parentSignal));
			} catch (transportErr) {
				const typedErr = toWebError(transportErr, "WEB_PROVIDER_ERROR");
				const canFallbackOnTransport =
					!NON_FALLBACK_ERROR_CODES.has(typedErr.code) &&
					!parentSignal?.aborted &&
					!deadline.didTimeout() &&
					dnsVerified !== false &&
					deadline.remainingMs() >= MIN_BUDGET_FOR_RETRY_OR_FALLBACK_MS &&
					(fetchCfg.fallbackProviders.length > 0 || fetchCfg.enableJinaFallback === true);

				if (canFallbackOnTransport) {
					const fallbackTargetUrl =
						adapted.adapter === "github-raw" || adapted.adapter === "github-readme"
							? validatedUrl.toString()
							: adapted.url.toString();
					const fallback = await this._tryFallbacks(
						fallbackTargetUrl,
						"",
						0,
						deadline,
						parentSignal,
						request,
						snapshotCap,
						{ transportError: true, dnsVerified },
						session
					);
					if (fallback) {
						fullCleanedContent = fallback.content;
						statusCode = fallback.statusCode;
						finalUrlStr = fallback.url;
						truncated = fallback.truncated;
						provider = fallback.provider;
						rawChars = fallback.content.length;
						if (fallback.title) title = fallback.title;
						fallbackUsed = true;
						transportRecovered = true;
					}
				}
				if (!transportRecovered) {
					throw typedErr;
				}
			}

			if (!transportRecovered) {
				statusCode = response.status;
				finalUrlStr = finalUrl.toString();
				rawChars = bytes.byteLength;
				truncated = truncatedByBytes;

				const isSuccessStatus = statusCode >= 200 && statusCode < 400;
				const isPdfContentType = mime === "application/pdf";
				const hasPdfMagic = hasPdfMagicBytes(bytes);
				const isPdf = isSuccessStatus && (isPdfContentType || hasPdfMagic);

				const isHtml =
					mime === "text/html" ||
					mime === "application/xhtml+xml" ||
					((mime === "" || statusCode >= 400) && !isPdf && looksLikeHtmlBytes(bytes));

				const isJson = mime === "application/json" || mime.endsWith("+json");

				const isTextLike =
					mime.startsWith("text/") ||
					mime === "application/xml" ||
					mime.endsWith("+xml") ||
					mime === "application/javascript" ||
					mime === "application/x-javascript" ||
					(mime === "" && !isPdf && !isHtml) ||
					(statusCode >= 400 && !isHtml && !isJson && (bytes.byteLength === 0 || isPdfContentType || mime === "application/octet-stream"));

				if (isPdf) {
					if (!fetchCfg.enablePdfExtract) {
						throw new SmartWebError(
							`PDF extraction is disabled for content type "${contentType ?? "application/pdf"}"`,
							"WEB_UNSUPPORTED_CONTENT_TYPE"
						);
					}
					if (truncatedByBytes) {
						throw new SmartWebError(
							`PDF response exceeds maximum size of ${fetchCfg.maxResponseBytes} bytes`,
							"WEB_FETCH_TOO_LARGE"
						);
					}
					let pdfRes;
					try {
						pdfRes = await this.pdfExtractor(bytes, {
							timeoutMs: fetchCfg.timeoutMs,
							maxChars: snapshotCap,
							signal: deadline.signal
						});
					} catch (err) {
						if (deadline.didTimeout() && !parentSignal?.aborted) {
							throw new SmartWebError(`PDF extraction timed out after ${fetchCfg.timeoutMs}ms`, "WEB_FETCH_TIMEOUT", {
								cause: err
							});
						}
						throw err;
					}
					fullCleanedContent = pdfRes.text;
					rawChars = bytes.byteLength;
					truncated = pdfRes.truncated;
					provider = `${SMART_FETCH_PROVIDER_ID}:pdf`;
				} else if (isHtml) {
					const decodedHtml = this._decodeBytes(bytes, contentType, truncatedByBytes);
					decodedHtmlForCheck = decodedHtml;
					rawChars = decodedHtml.length;

					let arxivMarkdown = null;
					if (adapted.adapter === "arxiv" && fetchCfg.enableArxivAdapter) {
						arxivMarkdown = formatArxivAbstractHtml(decodedHtml, finalUrl);
					}

					if (arxivMarkdown !== null) {
						const capped = truncateSafe(arxivMarkdown, snapshotCap);
						fullCleanedContent = capped.text;
						const arxivTitleMatch = /^#\s+(.+)$/m.exec(arxivMarkdown);
						title = arxivTitleMatch ? arxivTitleMatch[1].trim() || null : null;
						truncated = truncatedByBytes || capped.truncated;
						provider = `${SMART_FETCH_PROVIDER_ID}:arxiv`;
					} else {
						const cleaned = cleanHtmlToMarkdown(decodedHtml, {
							baseUrl: finalUrlStr,
							maxChars: snapshotCap,
							enableReadability: fetchCfg.enableReadability,
							arxivHtml: adapted.adapter === "arxiv-html"
						});
						fullCleanedContent = cleaned.markdown;
						title = cleaned.title || null;
						truncated = truncatedByBytes || cleaned.truncated;
						if (adapted.adapter === "arxiv-html") {
							provider = `${SMART_FETCH_PROVIDER_ID}:arxiv-html`;
						}
					}

					// 5b. Try free local embedded SPA data (__NEXT_DATA__ / App Router RSC / Nuxt / Remix / JSON-LD)
					// both when blocked as an empty SPA shell AND when thin HTML (<250 chars) contains SPA markers.
					const preChallenge = detectSpaOrChallenge(decodedHtml, fullCleanedContent, statusCode);
					const shouldTryEmbeddedSpa =
						statusCode >= 200 &&
						statusCode < 400 &&
						(preChallenge.blocked || (fullCleanedContent.trim().length < 250 && hasEmbeddedSpaMarkers(decodedHtml)));
					if (shouldTryEmbeddedSpa) {
						const spaData = extractEmbeddedSpaData(decodedHtml, { maxChars: snapshotCap });
						if (spaData && spaData.markdown.length > fullCleanedContent.trim().length + 40) {
							fullCleanedContent = spaData.markdown;
							if (spaData.title && !title) title = spaData.title;
							provider = `${SMART_FETCH_PROVIDER_ID}:spa-data`;
						}
					}
				} else if (isJson) {
					const decoded = this._decodeBytes(bytes, contentType, truncatedByBytes);
					rawChars = decoded.length;
					let formatted = decoded;
					if (!truncatedByBytes && decoded.length <= snapshotCap) {
						try {
							const parsed = JSON.parse(decoded);
							const pretty = JSON.stringify(parsed, null, 2);
							if (pretty.length <= snapshotCap) {
								formatted = pretty;
							}
						} catch {
							// Keep raw decoded text if JSON is malformed
						}
					}
					const capped = truncateSafe(formatted, snapshotCap);
					fullCleanedContent = capped.text;
					truncated = truncatedByBytes || capped.truncated;
					if (adapted.adapter === "github-raw" || adapted.adapter === "github-readme") {
						provider = `${SMART_FETCH_PROVIDER_ID}:${adapted.adapter}`;
					}
				} else if (isTextLike) {
					const decoded = this._decodeBytes(bytes, contentType, truncatedByBytes);
					rawChars = decoded.length;
					const capped = truncateSafe(decoded, snapshotCap);
					fullCleanedContent = capped.text;
					truncated = truncatedByBytes || capped.truncated;
					if (adapted.adapter === "github-raw" || adapted.adapter === "github-readme") {
						provider = `${SMART_FETCH_PROVIDER_ID}:${adapted.adapter}`;
					} else if (mime === "text/markdown") {
						provider = `${SMART_FETCH_PROVIDER_ID}:markdown`;
					}
				} else {
					throw new SmartWebError(
						`Unsupported content type "${contentType ?? "unknown"}"`,
						"WEB_UNSUPPORTED_CONTENT_TYPE"
					);
				}

				// 6. SPA / Cloudflare / WAF / Login-wall challenge detection & fallback chain (HTML + non-HTML 403/429/503!)
				const challenge = isPdf
					? { blocked: false, reason: null }
					: detectSpaOrChallenge(decodedHtmlForCheck, fullCleanedContent, statusCode);
				if (challenge.blocked && fetchCfg.enableSpaFallback && deadline.remainingMs() >= MIN_BUDGET_FOR_RETRY_OR_FALLBACK_MS) {
					const fallbackTargetUrl =
						adapted.adapter === "github-raw" || adapted.adapter === "github-readme"
							? validatedUrl.toString()
							: finalUrlStr;
					const fallback = await this._tryFallbacks(
						fallbackTargetUrl,
						fullCleanedContent,
						statusCode,
						deadline,
						parentSignal,
						request,
						snapshotCap,
						{ dnsVerified },
						session
					);
					if (fallback) {
						fullCleanedContent = fallback.content;
						statusCode = fallback.statusCode;
						finalUrlStr = fallback.url;
						truncated = fallback.truncated;
						provider = fallback.provider;
						if (fallback.title) {
							title = fallback.title;
						}
						fallbackUsed = true;
					}
				}
			}

			// 7. Persist full cleaned snapshot (up to snapshotMaxChars) asynchronously on disk for offline / web_extract reuse
			let snapshotPath = null;
			if (
				statusCode >= 200 &&
				statusCode < 400 &&
				fullCleanedContent.length >= SNAPSHOT_MIN_CHARS &&
				(this.cache?.saveSnapshotAsync || this.cache?.saveSnapshot)
			) {
				const snapMeta = {
					statusCode,
					provider,
					rawChars,
					cleanedChars: fullCleanedContent.length
				};
				snapshotPath =
					typeof this.cache.saveSnapshotAsync === "function"
						? await this.cache.saveSnapshotAsync(finalUrlStr, fullCleanedContent, snapMeta)
						: this.cache.saveSnapshot(finalUrlStr, fullCleanedContent, snapMeta);
			}

			// 8. Cap returned body to fetch.maxBodyChars (keeping full snapshot intact + adding compact tip when truncated)
			let cleanedContent = fullCleanedContent;
			let truncatedByBodyCap = false;
			if (fullCleanedContent.length > fetchCfg.maxBodyChars) {
				truncatedByBodyCap = true;
				const tip = snapshotPath
					? `\n\n[Truncated at ${fetchCfg.maxBodyChars}/${fullCleanedContent.length} chars. Full snapshot: ${snapshotPath}. Tip: use web_extract(url, focus) for specific facts.]`
					: `\n\n[Truncated at ${fetchCfg.maxBodyChars}/${fullCleanedContent.length} chars. Tip: use web_extract(url, focus) for specific facts.]`;
				if (fetchCfg.maxBodyChars > tip.length + 200) {
					const prefix = truncateSafe(fullCleanedContent, fetchCfg.maxBodyChars - tip.length);
					cleanedContent = `${prefix.text}${tip}`;
				} else {
					cleanedContent = truncateSafe(fullCleanedContent, fetchCfg.maxBodyChars).text;
				}
			}
			truncated = truncated || truncatedByBodyCap;

			const result = sanitizeFetchResult({
				url: finalUrlStr,
				statusCode,
				body: {
					kind: "text",
					content: cleanedContent
				},
				truncated
			});

			const meta = {
				result,
				title,
				provider,
				cacheHit: false,
				coalesced: false,
				rawChars,
				cleanedChars: cleanedContent.length,
				fullChars: fullCleanedContent.length,
				// Keep fullContent inline only when no snapshot exists or size is modest; otherwise extract-service reads snapshotPath.
				...(!snapshotPath && fullCleanedContent.length > cleanedContent.length
					? { fullContent: fullCleanedContent }
					: {}),
				snapshotPath,
				fallbackUsed
			};

			// Cache successful 2xx/3xx responses: write full payload ONCE under finalUrlKey,
			// then write a tiny 1-hop alias under urlKey on redirects (eliminating duplicate disk files!).
			if (result.statusCode >= 200 && result.statusCode < 400 && fetchCfg.cacheTtlMs > 0 && this.cache) {
				const finalUrlKey = SmartWebCache.normalizeUrlKey(finalUrlStr) || urlKey;
				if (typeof this.cache.setAsync === "function") {
					await this.cache.setAsync("fetch", finalUrlKey, meta, fetchCfg.cacheTtlMs);
				} else {
					this.cache.set?.("fetch", finalUrlKey, meta, fetchCfg.cacheTtlMs);
				}
				if (urlKey && finalUrlKey && finalUrlKey !== urlKey) {
					if (typeof this.cache.setAliasAsync === "function") {
						await this.cache.setAliasAsync("fetch", urlKey, finalUrlKey, fetchCfg.cacheTtlMs);
					} else if (typeof this.cache.setAlias === "function") {
						this.cache.setAlias("fetch", urlKey, finalUrlKey, fetchCfg.cacheTtlMs);
					} else if (typeof this.cache.setAsync === "function") {
						await this.cache.setAsync("fetch", urlKey, meta, fetchCfg.cacheTtlMs);
					} else {
						this.cache.set?.("fetch", urlKey, meta, fetchCfg.cacheTtlMs);
					}
				}
			}

			return meta;
		} catch (error) {
			throw toWebError(error, "WEB_PROVIDER_ERROR");
		} finally {
			deadline.cleanup();
			if (session) {
				await session.close().catch(() => {});
			}
		}
	}

	async _followRedirects(initialUrl, deadline, parentSignal, session, initialDnsVerified = true) {
		const fetchCfg = this.config.fetch;
		let currentUrl = initialUrl;
		let hops = 0;
		let dnsVerified = initialDnsVerified !== false;

		for (;;) {
			const response = await this._requestOnce(currentUrl, deadline, parentSignal, session);

			if (REDIRECT_STATUSES.has(response.status)) {
				if (hops >= fetchCfg.maxRedirects) {
					await response.body?.cancel?.().catch(() => {});
					throw new SmartWebError(
						`Exceeded maximum of ${fetchCfg.maxRedirects} redirects`,
						"WEB_REDIRECT_BLOCKED"
					);
				}

				const location = getHeader(response.headers, "location");
				if (!location) {
					await response.body?.cancel?.().catch(() => {});
					throw new SmartWebError(
						`Redirect response (HTTP ${response.status}) missing Location header`,
						"WEB_PROVIDER_ERROR"
					);
				}

				let resolvedTarget;
				try {
					resolvedTarget = new URL(location, currentUrl);
				} catch (cause) {
					await response.body?.cancel?.().catch(() => {});
					throw new SmartWebError(`Invalid redirect Location "${location}"`, "WEB_PROVIDER_ERROR", {
						cause
					});
				}

				const check = isSafeRedirect(currentUrl, resolvedTarget, {
					allowCrossOrigin: fetchCfg.allowCrossOriginRedirects,
					allowLocalhost: fetchCfg.allowLocalhost === true
				});
				if (!check.allowed) {
					await response.body?.cancel?.().catch(() => {});
					throw new SmartWebError(check.reason || "Redirect blocked by security policy", "WEB_REDIRECT_BLOCKED");
				}

				try {
					const targetVerified = await this._assertDnsSafe(resolvedTarget, "WEB_REDIRECT_BLOCKED", session);
					dnsVerified = dnsVerified && targetVerified;
				} catch (dnsErr) {
					await response.body?.cancel?.().catch(() => {});
					throw dnsErr;
				}

				await response.body?.cancel?.().catch(() => {});
				currentUrl = resolvedTarget;
				hops += 1;
				continue;
			}

			return { response, finalUrl: currentUrl, dnsVerified };
		}
	}

	async _requestOnce(url, deadline, parentSignal, session) {
		const fetchFn = typeof session?.fetch === "function" ? session.fetch : (await this._getSession()).fetch;
		if (typeof fetchFn !== "function") {
			throw new SmartWebError("Fetch implementation is unavailable", "WEB_PROVIDER_ERROR");
		}
		const fetchCfg = this.config.fetch;
		const headers = {
			"user-agent": fetchCfg.userAgent,
			accept:
				"text/markdown;q=0.95, text/html;q=0.9, application/xhtml+xml;q=0.9, application/pdf;q=0.85, application/json;q=0.8, text/plain;q=0.8, text/*;q=0.7, */*;q=0.5",
			"accept-language": "en-US,en;q=0.9,ru;q=0.8",
			"sec-fetch-dest": "document",
			"sec-fetch-mode": "navigate",
			"sec-fetch-site": "none",
			"upgrade-insecure-requests": "1"
		};

		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				return await fetchFn(url.toString(), {
					method: "GET",
					redirect: "manual",
					headers,
					signal: deadline.signal
				});
			} catch (error) {
				const info = describeTransportError(error);
				const canRetry =
					attempt === 0 &&
					info.isRetryable &&
					!parentSignal?.aborted &&
					!deadline.didTimeout() &&
					!deadline.signal.aborted &&
					deadline.remainingMs() >= MIN_BUDGET_FOR_RETRY_OR_FALLBACK_MS;
				if (canRetry) {
					await sleepAbortable(TRANSPORT_RETRY_BACKOFF_MS, deadline.signal);
					continue;
				}
				throw this._translateTransportError(error, deadline, parentSignal);
			}
		}
	}

	async _readCappedBytes(response, deadline, parentSignal) {
		const maxBytes = this.config.fetch.maxResponseBytes;
		const declared = getHeader(response.headers, "content-length");
		if (declared !== null) {
			const declaredLen = Number(declared);
			if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
				await response.body?.cancel?.().catch(() => {});
				throw new SmartWebError(
					`Response exceeds maximum size of ${maxBytes} bytes`,
					"WEB_FETCH_TOO_LARGE"
				);
			}
		}

		if (response.body && typeof response.body.getReader === "function") {
			const chunks = [];
			let total = 0;
			let truncatedByBytes = false;
			const reader = response.body.getReader();

			try {
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					if (!value || value.byteLength === 0) continue;

					const remaining = maxBytes - total;
					if (value.byteLength > remaining) {
						chunks.push(value.subarray(0, remaining));
						total += remaining;
						truncatedByBytes = true;
						break;
					}
					chunks.push(value);
					total += value.byteLength;
				}
			} catch (error) {
				throw this._translateTransportError(error, deadline, parentSignal);
			} finally {
				await reader.cancel().catch(() => {});
			}

			const bytes = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				bytes.set(chunk, offset);
				offset += chunk.byteLength;
			}
			return { bytes, truncatedByBytes };
		}

		if (typeof response.arrayBuffer === "function") {
			let ab;
			try {
				ab = await response.arrayBuffer();
			} catch (error) {
				throw this._translateTransportError(error, deadline, parentSignal);
			}
			const full = new Uint8Array(ab);
			if (full.byteLength > maxBytes) {
				return { bytes: full.subarray(0, maxBytes), truncatedByBytes: true };
			}
			return { bytes: full, truncatedByBytes: false };
		}

		if (typeof response.text === "function") {
			let txt;
			try {
				txt = await response.text();
			} catch (error) {
				throw this._translateTransportError(error, deadline, parentSignal);
			}
			const encoded = new TextEncoder().encode(txt);
			if (encoded.byteLength > maxBytes) {
				return { bytes: encoded.subarray(0, maxBytes), truncatedByBytes: true };
			}
			return { bytes: encoded, truncatedByBytes: false };
		}

		return { bytes: new Uint8Array(0), truncatedByBytes: false };
	}

	_decodeBytes(bytes, contentType, truncatedByBytes) {
		const decoder = decoderForCharset(parseCharset(contentType));
		try {
			return decoder.decode(bytes, { stream: decoder.fatal && truncatedByBytes });
		} catch (error) {
			throw new SmartWebError(
				"Response body could not be decoded with declared charset",
				"WEB_UNSUPPORTED_CONTENT_TYPE",
				{ cause: error }
			);
		}
	}

	_translateTransportError(error, deadline, parentSignal) {
		if (parentSignal?.aborted) {
			return new SmartWebError("Web fetch aborted", "WEB_ABORTED", { cause: error });
		}
		if (deadline.didTimeout()) {
			return new SmartWebError(
				`Web fetch timed out after ${this.config.fetch.timeoutMs}ms`,
				"WEB_FETCH_TIMEOUT",
				{ cause: error }
			);
		}
		if (deadline.signal.aborted) {
			return new SmartWebError("Web fetch aborted", "WEB_ABORTED", { cause: error });
		}
		const nestedWeb = findNestedWebError(error);
		if (nestedWeb) {
			return new SmartWebError(
				nestedWeb.message || `Web fetch blocked (${nestedWeb.code})`,
				nestedWeb.code,
				{ cause: error }
			);
		}
		const { code, detail, isTimeout } = describeTransportError(error);
		const summary = code && !detail.includes(code) ? `Web fetch failed (${code}): ${detail}` : `Web fetch failed: ${detail}`;
		return new SmartWebError(summary, isTimeout ? "WEB_FETCH_TIMEOUT" : "WEB_PROVIDER_ERROR", { cause: error });
	}

	async _tryFallbacks(
		targetUrl,
		originalCleaned,
		originalStatus,
		deadline,
		parentSignal,
		request,
		maxCharsCap = this.config.fetch.maxBodyChars,
		{ transportError = false, dnsVerified = true } = {},
		session = null
	) {
		const fetchCfg = this.config.fetch;
		const minUsefulLen = transportError ? 20 : Math.max(originalCleaned.trim().length + 40, 80);

		// Never leak private/local/intranet URLs (including paths & query tokens) to external fallback services.
		let targetParsed = null;
		try {
			targetParsed = new URL(targetUrl);
		} catch {
			targetParsed = null;
		}
		if (!targetParsed || isPrivateHostname(targetParsed.hostname)) {
			return null;
		}
		if (dnsVerified === false) {
			// Unverified (proxy-deferred) targets must never be forwarded to external fallback services.
			return null;
		}
		if (this._usesDefaultFetch || this._hasCustomDnsLookup) {
			// Re-verify the exact URL being handed to an external fallback (covers adapter
			// original URLs and any DNS change since the initial check).
			const fallbackCheck = await checkDnsSafety(targetParsed.hostname, {
				dnsLookup: this.dnsLookup,
				proxyActive: false,
				allowLocalhost: false,
				allowProxyDnsDefer: false
			});
			if (!fallbackCheck.allowed) {
				return null;
			}
		}

		// 1. Registered DSH fallback fetch providers (e.g. deepseek-fetch-api)
		for (const providerId of fetchCfg.fallbackProviders) {
			if (!providerId || providerId === SMART_FETCH_PROVIDER_ID || providerId === "http") {
				continue;
			}
			const provider = lookupFallbackProvider(this.webService, providerId);
			if (!provider || typeof provider.fetch !== "function") continue;
			if (typeof provider.available === "function" && !provider.available()) continue;

			try {
				if (typeof provider.ready === "function" && !(await provider.ready(request?.llmProvider))) continue;
				const res = await provider.fetch({ url: targetUrl }, deadline.signal);
				if (!res || !res.body || typeof res.body.content !== "string") continue;

				let text;
				let title = null;
				let truncated = Boolean(res.truncated);
				if (res.body.kind === "html") {
					const cleaned = cleanHtmlToMarkdown(res.body.content, {
						baseUrl: res.url || targetUrl,
						maxChars: maxCharsCap,
						enableReadability: fetchCfg.enableReadability
					});
					text = cleaned.markdown;
					title = cleaned.title || null;
					truncated = truncated || cleaned.truncated;
				} else {
					const capped = truncateSafe(res.body.content.trim(), maxCharsCap);
					text = capped.text;
					truncated = truncated || capped.truncated;
				}

				const fbStatus = typeof res.statusCode === "number" ? res.statusCode : 200;
				const fbCheck = detectSpaOrChallenge("", text, fbStatus);
				const isRicher =
					text.trim().length >= minUsefulLen ||
					(originalStatus >= 400 && fbStatus < 400 && text.trim().length >= 40);

				if (isRicher && !fbCheck.blocked) {
					return {
						url: res.url || targetUrl,
						statusCode: fbStatus,
						content: text,
						title,
						truncated,
						provider: `fallback:${providerId}`
					};
				}
			} catch (err) {
				if (parentSignal?.aborted) throw err;
				this.logger?.warn?.(`smart-fetch fallback "${providerId}" failed: ${err?.message ?? err}`);
			}
		}

		// 2. Optional Jina Reader fallback (opt-in only; private/local URLs already excluded above)
		const fetchFn = typeof session?.fetch === "function" ? session.fetch : (await this._getSession()).fetch;
		if (fetchCfg.enableJinaFallback === true && typeof fetchFn === "function") {
			try {
				const jinaUrl = `https://r.jina.ai/${targetUrl}`;
				const jinaResp = await fetchFn(jinaUrl, {
					method: "GET",
					redirect: "manual",
					headers: {
						"user-agent": fetchCfg.userAgent,
						accept: "text/plain, text/markdown;q=0.9, */*;q=0.5"
					},
					signal: deadline.signal
				});
				if (jinaResp.type !== "opaqueredirect" && jinaResp.status >= 200 && jinaResp.status < 300) {
					const { bytes, truncatedByBytes } = await this._readCappedBytes(jinaResp, deadline, parentSignal);
					const decoded = this._decodeBytes(bytes, getHeader(jinaResp.headers, "content-type"), truncatedByBytes).trim();
					const capped = truncateSafe(decoded, maxCharsCap);
					if (capped.text.length >= minUsefulLen) {
						return {
							url: targetUrl,
							statusCode: 200,
							content: capped.text,
							truncated: truncatedByBytes || capped.truncated,
							provider: "fallback:jina"
						};
					}
				} else {
					await jinaResp.body?.cancel?.().catch(() => {});
				}
			} catch (err) {
				if (parentSignal?.aborted) throw err;
				this.logger?.warn?.(`smart-fetch Jina fallback failed: ${err?.message ?? err}`);
			}
		}

		return null;
	}
}
