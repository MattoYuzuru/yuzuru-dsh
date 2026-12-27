/**
 * Focused page extraction service (`WebExtractService`) and zero-dependency
 * structured JSON, XML, heading, table, and dense-text local relevance ranker
 * (`extractRelevantSectionsLocal`).
 *
 * Keeps huge web pages out of the primary agent context by returning either:
 * - `passthrough` for genuinely compact pages (zero extra LLM calls)
 * - `llm` via Gemini Flash-Lite focused extraction when configured & not in cooldown
 * - `local` / `local-fallback` via deterministic JSON/XML/Markdown-aware ranking
 *
 * @module @local/dsh-web-smart/core/extract-service
 */

import crypto from "node:crypto";
import fs from "node:fs";
import { isBlockedHostname, validateUrl } from "./adapters.js";
import { SmartWebCache } from "./cache.js";
import { normalizeConfig } from "./config.js";
import { SmartWebError, getSafeLogger, toWebError } from "./errors.js";
import { decodeHtmlEntities, stripTruncationFooter, truncateSafe } from "./html-cleaner.js";
import { clamp, extractRelevantSectionsLocal, looksLikeStructuredJsonOrXml } from "./local-ranker.js";

export { extractRelevantSectionsLocal };

const DEGRADED_CACHE_MAX_TTL_MS = 30_000;
const PASSTHROUGH_MAX_PROSE_CHARS = 3000;
const PASSTHROUGH_MAX_STRUCTURED_CHARS = 1200;

/**
 * Strip YAML frontmatter from a saved snapshot markdown file asynchronously to recover full cleaned text.
 */
async function readSnapshotBodyBestEffortAsync(snapshotPath) {
	if (typeof snapshotPath !== "string" || snapshotPath.trim().length === 0) return null;
	try {
		const raw = await fs.promises.readFile(snapshotPath, "utf8");
		if (raw.startsWith("---\n")) {
			const endIdx = raw.indexOf("\n---\n", 4);
			if (endIdx !== -1) {
				return raw.slice(endIdx + 5).replace(/^\n+/, "");
			}
		}
		return raw;
	} catch {
		return null;
	}
}

async function loadFullPageTextAsync(meta) {
	if (typeof meta?.fullContent === "string" && meta.fullContent.length > 0) {
		return meta.fullContent;
	}
	const bodyContent = String(meta?.result?.body?.content ?? "");
	if (meta?.snapshotPath && meta?.result?.truncated) {
		const snapText = await readSnapshotBodyBestEffortAsync(meta.snapshotPath);
		if (typeof snapText === "string" && snapText.length > bodyContent.length) {
			return snapText;
		}
	}
	return stripTruncationFooter(bodyContent);
}


/**
 * Context-saving web page extraction service.
 */
export class WebExtractService {
	/**
	 * @param {{
	 *   config?: Record<string, unknown>,
	 *   fetchProvider: import('./fetch-provider.js').SmartFetchProvider,
	 *   geminiClient?: { isConfigured?: () => boolean, isCapabilityInCooldown?: Function, getQuotaStatus?: Function, extractFocused?: Function } | null,
	 *   cache?: import('./cache.js').SmartWebCache | null,
	 *   telemetry?: import('./telemetry.js').TelemetryStore | null,
	 *   logger?: { debug?: Function, info?: Function, warn?: Function, error?: Function } | null,
	 * }} deps
	 */
	constructor({
		ctx = null,
		config,
		fetchProvider,
		geminiClient = null,
		cache = null,
		telemetry = null,
		logger = null
	} = {}) {
		this.config = normalizeConfig(config);
		this.fetchProvider = fetchProvider;
		this.geminiClient = geminiClient;
		this.cache = cache;
		this.telemetry = telemetry;
		this.logger = getSafeLogger(ctx, logger);
	}

	updateConfig(nextConfig) {
		this.config = normalizeConfig(nextConfig);
	}

	_getExtractLlmStatus() {
		const configured = Boolean(
			typeof this.geminiClient?.isConfigured === "function" &&
				this.geminiClient.isConfigured() &&
				typeof this.geminiClient?.extractFocused === "function"
		);
		if (!configured) {
			return { configured: false, inCooldown: false };
		}
		let inCooldown = false;
		if (typeof this.geminiClient.isCapabilityInCooldown === "function") {
			inCooldown = Boolean(this.geminiClient.isCapabilityInCooldown("extract"));
		} else if (typeof this.geminiClient.getQuotaStatus === "function") {
			const status = this.geminiClient.getQuotaStatus();
			inCooldown =
				typeof status?.extractInCooldown === "boolean"
					? status.extractInCooldown
					: Boolean(status?.inCooldown);
		}
		return { configured: true, inCooldown };
	}

	/**
	 * Fetch a URL (reusing fetch cache) and extract only the content relevant to `focus`.
	 *
	 * @param {{ url: string, focus: string, mode?: 'auto' | 'llm' | 'local', maxChars?: number }} params
	 * @param {AbortSignal} [signal]
	 */
	async extract({ url, focus, mode = "auto", maxChars } = {}, signal) {
		const startedAt = Date.now();
		if (signal?.aborted) {
			throw new SmartWebError("Web extract aborted", "WEB_ABORTED", { cause: signal.reason });
		}
		if (this.config?.extract?.enabled === false) {
			throw new SmartWebError("web_extract is disabled in configuration", "WEB_PROVIDER_UNAVAILABLE");
		}

		if (typeof url !== "string" || url.trim().length === 0) {
			throw new SmartWebError("url must be a non-empty string", "WEB_INVALID_URL");
		}
		if (typeof focus !== "string" || focus.trim().length === 0) {
			throw new SmartWebError("focus must be a non-empty string", "WEB_INVALID_REQUEST");
		}
		if (focus.trim().length > 4000) {
			throw new SmartWebError("focus exceeds maximum length of 4000 characters", "WEB_INVALID_REQUEST");
		}
		if (!this.fetchProvider || typeof this.fetchProvider.fetchWithMeta !== "function") {
			throw new SmartWebError("Fetch provider is not configured for WebExtractService", "WEB_PROVIDER_UNAVAILABLE");
		}

		const trimmedUrl = url.trim();
		const trimmedFocus = focus.trim();
		const validatedUrl = validateUrl(trimmedUrl);
		if (isBlockedHostname(validatedUrl.hostname, { allowLocalhost: this.config.fetch.allowLocalhost === true })) {
			throw new SmartWebError(
				`Blocked private or local host "${validatedUrl.hostname}"`,
				"WEB_BLOCKED_URL"
			);
		}
		const extractCfg = this.config.extract;
		const effectiveMaxChars = clamp(maxChars ?? extractCfg.maxOutputChars, 500, 30000);
		const normalizedMode = mode === "llm" || mode === "local" ? mode : "auto";
		const wantedLlm = normalizedMode === "llm" || (normalizedMode === "auto" && extractCfg.useLlmWhenAvailable);
		const normalizedUrl = SmartWebCache.normalizeUrlKey(trimmedUrl) || trimmedUrl;
		const llmPolicySuffix =
			normalizedMode === "auto" && !wantedLlm ? "|no-llm" : "";
		// Hash the exact case-sensitive URL/mode/limits/focus material: URLs with
		// case-distinct paths or query values must never collide in cache.
		const extractCacheKey = `x:${crypto
			.createHash("sha256")
			.update(JSON.stringify([
				normalizedUrl,
				normalizedMode,
				effectiveMaxChars,
				trimmedFocus,
				llmPolicySuffix
			]))
			.digest("hex")}`;

		const tryConsumeCachedExtract = (cachedExtract) => {
			if (!cachedExtract?.hit || !cachedExtract.value || typeof cachedExtract.value.content !== "string") {
				return null;
			}
			const cachedVal = cachedExtract.value;
			const isCachedDegraded = cachedVal.degraded === true || cachedVal.modeUsed === "local-fallback";
			const llmStatusNow = wantedLlm ? this._getExtractLlmStatus() : { configured: false, inCooldown: false };
			const shouldBypassDegraded = isCachedDegraded && wantedLlm && llmStatusNow.configured && !llmStatusNow.inCooldown;
			if (shouldBypassDegraded) return null;
			return { cachedVal, isCachedDegraded };
		};

		// 0. Check L1 memory synchronously first so concurrent identical extracts coalesce deterministically!
		const memExtract =
			typeof this.cache?.getMemory === "function"
				? this.cache.getMemory("extract", extractCacheKey)
				: (typeof this.cache?.getAsync !== "function" ? this.cache?.get?.("extract", extractCacheKey) : { hit: false });
		const memHit = tryConsumeCachedExtract(memExtract);
		if (memHit) {
			const { cachedVal, isCachedDegraded } = memHit;
			const latencyMs = Date.now() - startedAt;
			this.telemetry?.recordExtract?.({
				url: cachedVal.url ?? trimmedUrl,
				mode: cachedVal.modeUsed ?? normalizedMode,
				inputChars: cachedVal.originalChars ?? 0,
				outputChars: cachedVal.extractedChars ?? cachedVal.content.length,
				latencyMs,
				cacheHit: true,
				coalesced: false,
				ok: true,
				errorCode: null
			});
			return {
				...cachedVal,
				degraded: isCachedDegraded,
				fallbackReason: cachedVal.fallbackReason ?? (isCachedDegraded ? "cached-fallback" : null),
				cacheHit: true,
				coalesced: false,
				latencyMs
			};
		}

		const runExtract = async (sharedSignal) => {
			// Check L2 disk cache ONCE inside the coalesced leader before fetching/extracting
			if (typeof this.cache?.getAsync === "function") {
				const diskHit = tryConsumeCachedExtract(await this.cache.getAsync("extract", extractCacheKey));
				if (diskHit) {
					return {
						...diskHit.cachedVal,
						degraded: diskHit.isCachedDegraded,
						fallbackReason: diskHit.cachedVal.fallbackReason ?? (diskHit.isCachedDegraded ? "cached-fallback" : null),
						_fromDiskCache: true
					};
				}
			}

			const meta = await this.fetchProvider.fetchWithMeta({ url: trimmedUrl }, sharedSignal);
			const pageText = await loadFullPageTextAsync(meta);

			let modeUsed = "local";
			let content = "";
			let truncated = false;
			let degraded = false;
			let fallbackReason = null;

			const isStructured = looksLikeStructuredJsonOrXml(pageText);
			const passthroughCap = Math.min(
				effectiveMaxChars,
				isStructured ? PASSTHROUGH_MAX_STRUCTURED_CHARS : PASSTHROUGH_MAX_PROSE_CHARS
			);

			// 1. Passthrough ONLY for genuinely compact pages when mode === 'auto'
			if (pageText.length <= passthroughCap && normalizedMode === "auto") {
				modeUsed = "passthrough";
				content = pageText;
				truncated = Boolean(meta.result.truncated);
			} else {
				const llmStatus = wantedLlm ? this._getExtractLlmStatus() : { configured: false, inCooldown: false };
				let llmSucceeded = false;

				if (wantedLlm) {
					if (!llmStatus.configured) {
						if (normalizedMode === "llm") {
							degraded = true;
							fallbackReason = "not-configured";
						}
					} else if (llmStatus.inCooldown) {
						// Skip expensive 60k pre-filter AND guaranteed-to-fail LLM call while extract is in cooldown!
						degraded = true;
						fallbackReason = "cooldown";
					} else {
						try {
							// Two-stage pre-filter: when page exceeds maxInputChars, select the most relevant
							// sections across the ENTIRE document before sending to LLM so late tables/sections aren't cut off.
							let inputSlice = pageText;
							if (pageText.length > extractCfg.maxInputChars) {
								const preFiltered = extractRelevantSectionsLocal(pageText, trimmedFocus, {
									maxChars: extractCfg.maxInputChars
								});
								inputSlice = preFiltered.text.length > 0 ? preFiltered.text : pageText.slice(0, extractCfg.maxInputChars);
							}

							const llmRes = await this.geminiClient.extractFocused(
								{
									url: meta.result.url,
									pageText: inputSlice,
									focus: trimmedFocus,
									maxOutputChars: effectiveMaxChars,
									timeoutMs: extractCfg.timeoutMs
								},
								sharedSignal
							);

							const extractedText = String(llmRes?.summary ?? llmRes?.content ?? llmRes?.text ?? "").trim();
							if (extractedText.length > 0) {
								const capped = truncateSafe(extractedText, effectiveMaxChars);
								content = capped.text;
								truncated = capped.truncated || pageText.length > extractCfg.maxInputChars;
								modeUsed = "llm";
								llmSucceeded = true;
							} else {
								degraded = true;
								fallbackReason = "empty-response";
							}
						} catch (err) {
							if (sharedSignal?.aborted || err?.code === "WEB_ABORTED") {
								throw toWebError(err, "WEB_ABORTED");
							}
							degraded = true;
							fallbackReason =
								err?.code === "WEB_RATE_LIMITED"
									? "rate-limited"
									: err?.code === "WEB_TIMEOUT" || err?.code === "WEB_FETCH_TIMEOUT"
										? "timeout"
										: "provider-error";
							this.logger?.warn?.(
								`WebExtractService LLM extraction failed (${fallbackReason}), falling back to local ranker: ${err?.message ?? err}`
							);
						}
					}
				}

				if (!llmSucceeded) {
					const localRes = extractRelevantSectionsLocal(pageText, trimmedFocus, {
						maxChars: effectiveMaxChars
					});
					content = localRes.text;
					truncated = localRes.truncated || Boolean(meta.result.truncated);
					modeUsed = degraded ? "local-fallback" : "local";
				}
			}

			const originalChars = pageText.length;
			const extractedChars = content.length;
			const savedChars = Math.max(0, originalChars - extractedChars);

			const payload = {
				url: meta.result.url,
				statusCode: meta.result.statusCode,
				title: meta.title ?? null,
				focus: trimmedFocus,
				modeUsed,
				degraded,
				fallbackReason,
				cacheHit: Boolean(meta.cacheHit),
				coalesced: false,
				content,
				originalChars,
				extractedChars,
				savedChars,
				snapshotPath: meta.snapshotPath ?? null,
				truncated
			};

			const cacheTtlMs = extractCfg.cacheTtlMs ?? 1800000;
			if (payload.statusCode >= 200 && payload.statusCode < 400 && cacheTtlMs > 0 && this.cache) {
				if (degraded) {
					// NEVER poison persistent disk cache with degraded `local-fallback` outputs!
					// Keep only a short 30s in-memory entry (which auto-bypasses the instant Gemini recovers).
					const shortTtl = Math.min(cacheTtlMs, DEGRADED_CACHE_MAX_TTL_MS);
					this.cache.set?.("extract", extractCacheKey, payload, shortTtl, { memoryOnly: true });
				} else if (typeof this.cache.setAsync === "function") {
					await this.cache.setAsync("extract", extractCacheKey, payload, cacheTtlMs);
				} else {
					this.cache.set?.("extract", extractCacheKey, payload, cacheTtlMs);
				}
			}

			return payload;
		};

		try {
			const outcome = this.cache?.coalesce
				? await this.cache.coalesce("extract", extractCacheKey, runExtract, signal)
				: { value: await runExtract(signal), coalesced: false };

			const latencyMs = Date.now() - startedAt;
			const { _fromDiskCache, ...rawOutcome } = outcome.value;
			const isDiskHit = Boolean(_fromDiskCache);
			const finalPayload = {
				...rawOutcome,
				cacheHit: isDiskHit ? true : Boolean(rawOutcome.cacheHit),
				coalesced: isDiskHit ? false : Boolean(outcome.coalesced),
				latencyMs
			};

			this.telemetry?.recordExtract?.({
				url: finalPayload.url,
				mode: finalPayload.modeUsed,
				inputChars: finalPayload.originalChars,
				outputChars: finalPayload.extractedChars,
				latencyMs,
				cacheHit: isDiskHit,
				coalesced: finalPayload.coalesced,
				ok: true,
				errorCode: null
			});

			return finalPayload;
		} catch (error) {
			const webErr = toWebError(error, "WEB_PROVIDER_ERROR");
			this.telemetry?.recordExtract?.({
				url: trimmedUrl,
				mode: normalizedMode,
				inputChars: 0,
				outputChars: 0,
				latencyMs: Date.now() - startedAt,
				cacheHit: false,
				coalesced: false,
				ok: false,
				errorCode: webErr.code
			});
			throw webErr;
		}
	}
}
