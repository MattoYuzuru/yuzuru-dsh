/**
 * Local PDF text extraction using Poppler's `pdftotext` CLI with zero npm dependencies.
 *
 * @module @local/dsh-web-smart/core/pdf-extractor
 */

import { execFile as nodeExecFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { SmartWebError } from "./errors.js";
import { truncateSafe } from "./html-cleaner.js";

const PDFTOTEXT_CANDIDATES = ["pdftotext", "/opt/homebrew/bin/pdftotext", "/usr/local/bin/pdftotext"];
const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;

/**
 * Invoke either a callback-style `execFile` or an async/Promise-returning `execFileImpl`.
 */
async function invokeExecFile(execFn, binary, args, options) {
	if (execFn === nodeExecFile || execFn.length >= 4) {
		return await new Promise((resolve, reject) => {
			execFn(binary, args, options, (error, stdout, stderr) => {
				if (error) {
					if (stderr && !error.stderr) error.stderr = stderr;
					reject(error);
					return;
				}
				resolve({
					stdout: typeof stdout === "string" ? stdout : Buffer.from(stdout ?? "").toString("utf8"),
					stderr: typeof stderr === "string" ? stderr : Buffer.from(stderr ?? "").toString("utf8")
				});
			});
		});
	}

	const result = await execFn(binary, args, options);
	if (typeof result === "string") {
		return { stdout: result, stderr: "" };
	}
	return {
		stdout: typeof result?.stdout === "string" ? result.stdout : String(result?.stdout ?? ""),
		stderr: typeof result?.stderr === "string" ? result.stderr : String(result?.stderr ?? "")
	};
}

/**
 * Normalize whitespace inside a single extracted PDF page while preserving readable layout.
 */
function normalizePdfPage(rawPage) {
	const lines = rawPage.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
	const out = [];
	let blankCount = 0;

	for (const line of lines) {
		const trimmedRight = line.replace(/[ \t]+$/g, "");
		if (trimmedRight.trim().length === 0) {
			blankCount++;
			if (blankCount <= 1 && out.length > 0) {
				out.push("");
			}
		} else {
			blankCount = 0;
			// Collapse absurdly wide horizontal padding (> 6 spaces) down to 2 spaces to save tokens
			const compact = trimmedRight.replace(/ {6,}/g, "  ");
			out.push(compact);
		}
	}

	while (out.length > 0 && out[out.length - 1] === "") {
		out.pop();
	}

	return out.join("\n").trim();
}

/**
 * Split `pdftotext` output on form-feed `\f` page breaks, count pages, and format cleanly.
 */
function formatPdfPages(stdout) {
	const normalizedRaw = stdout.replace(/\r\n/g, "\n");
	const formFeedCount = (normalizedRaw.match(/\f/g) ?? []).length;
	const rawPages = normalizedRaw.split("\f");

	// `pdftotext` normally emits a trailing form-feed after the final page.
	if (rawPages.length > 1 && rawPages[rawPages.length - 1].trim().length === 0) {
		rawPages.pop();
	}

	const cleanedPages = rawPages.map(normalizePdfPage);
	const nonEmptyCount = cleanedPages.filter((p) => p.length > 0).length;
	if (nonEmptyCount === 0) {
		return {
			text: "",
			pageCount: formFeedCount > 0 ? formFeedCount : 0,
			scanned: true
		};
	}

	const pageCount = cleanedPages.length;
	if (pageCount === 1) {
		return { text: cleanedPages[0], pageCount: 1, scanned: false };
	}

	const formatted = [];
	for (let i = 0; i < cleanedPages.length; i++) {
		const pageText = cleanedPages[i];
		if (!pageText) continue;
		formatted.push(`--- Page ${i + 1} ---\n${pageText}`);
	}

	return {
		text: formatted.join("\n\n"),
		pageCount,
		scanned: false
	};
}

/**
 * Extract plain text from a PDF buffer using `pdftotext` in reading order (without `-layout`
 * by default, so 2-column academic papers are not interleaved horizontally).
 *
 * @param {Buffer | Uint8Array} buffer
 * @param {{ timeoutMs?: number, maxChars?: number, preserveLayout?: boolean, signal?: AbortSignal, execFileImpl?: Function }} [options]
 * @returns {Promise<{ text: string, pageCount: number, truncated: boolean, scanned: boolean, method: 'pdftotext' }>}
 */
export async function extractPdfText(buffer, options = {}) {
	const {
		timeoutMs = 15000,
		maxChars = 80000,
		preserveLayout = false,
		signal,
		execFileImpl = nodeExecFile
	} = options;

	if (signal?.aborted) {
		throw new SmartWebError("PDF extraction aborted", "WEB_ABORTED");
	}

	if (!(buffer instanceof Uint8Array) || buffer.byteLength === 0) {
		throw new SmartWebError("PDF response body is empty", "WEB_UNSUPPORTED_CONTENT_TYPE");
	}

	const tmpPath = path.join(os.tmpdir(), `dsh-web-smart-${process.pid}-${randomUUID()}.pdf`);
	const args = preserveLayout ? ["-layout", tmpPath, "-"] : [tmpPath, "-"];
	const execOpts = {
		timeout: timeoutMs,
		maxBuffer: DEFAULT_MAX_BUFFER,
		encoding: "utf8",
		...(signal ? { signal } : {})
	};

	try {
		await writeFile(tmpPath, buffer, { mode: 0o600 });
		if (signal?.aborted) {
			throw new SmartWebError("PDF extraction aborted", "WEB_ABORTED");
		}

		let lastNotFoundError = null;
		let output = null;

		for (const binary of PDFTOTEXT_CANDIDATES) {
			try {
				output = await invokeExecFile(execFileImpl, binary, args, execOpts);
				break;
			} catch (error) {
				if (signal?.aborted || error?.name === "AbortError" || error?.code === "ABORT_ERR") {
					throw new SmartWebError("PDF extraction aborted", "WEB_ABORTED", { cause: error });
				}
				if (error?.code === "ENOENT") {
					lastNotFoundError = error;
					continue;
				}
				if (error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
					throw new SmartWebError(
						`Extracted PDF text exceeded maximum buffer size of ${DEFAULT_MAX_BUFFER} bytes`,
						"WEB_FETCH_TOO_LARGE",
						{ cause: error }
					);
				}
				if (error?.killed || error?.code === "ETIMEDOUT" || error?.signal === "SIGTERM") {
					throw new SmartWebError(`PDF extraction timed out after ${timeoutMs}ms`, "WEB_FETCH_TIMEOUT", {
						cause: error
					});
				}

				const stderrText = String(error?.stderr ?? error?.message ?? "").trim();
				const isEncrypted = /incorrect password|encrypted|password/i.test(stderrText);
				const detail = isEncrypted
					? "PDF is password-protected or encrypted"
					: stderrText
						? `PDF appears corrupted or unreadable (${stderrText.slice(0, 200)})`
						: "PDF appears corrupted or unreadable";
				throw new SmartWebError(`Failed to extract PDF text: ${detail}`, "WEB_UNSUPPORTED_CONTENT_TYPE", {
					cause: error
				});
			}
		}

		if (output === null) {
			throw new SmartWebError(
				"PDF text extraction requires `pdftotext` (Poppler) to be installed and available on PATH (e.g. `brew install poppler`).",
				"WEB_UNSUPPORTED_CONTENT_TYPE",
				{ cause: lastNotFoundError ?? undefined }
			);
		}

		const { text: formattedText, pageCount, scanned } = formatPdfPages(output.stdout);
		if (scanned) {
			const pageHint = pageCount > 0 ? ` (${pageCount} ${pageCount === 1 ? "page" : "pages"})` : "";
			return {
				text: `[PDF appears scanned / image-only — 0 text extracted${pageHint}]`,
				pageCount,
				truncated: false,
				scanned: true,
				method: "pdftotext"
			};
		}
		const { text, truncated } = truncateSafe(formattedText, maxChars);

		return {
			text,
			pageCount,
			truncated,
			scanned: false,
			method: "pdftotext"
		};
	} finally {
		await unlink(tmpPath).catch(() => {});
	}
}
