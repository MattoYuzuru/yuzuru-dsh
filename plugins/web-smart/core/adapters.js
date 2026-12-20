/**
 * URL validation, SSRF-safe redirect policy, and domain-specific URL/HTML adapters
 * (GitHub blob -> raw.githubusercontent.com, ArXiv abstract formatter).
 *
 * @module @local/dsh-web-smart/core/adapters
 */

import { SmartWebError } from "./errors.js";
import { decodeHtmlEntities } from "./html-cleaner.js";
import { defaultDnsLookup, isProxyActive } from "./http-transport.js";

const GITHUB_SYSTEM_ROUTES = new Set([
	"settings",
	"orgs",
	"organizations",
	"topics",
	"explore",
	"search",
	"marketplace",
	"notifications",
	"issues",
	"pulls",
	"login",
	"signup",
	"features",
	"pricing",
	"enterprise",
	"about",
	"sponsors",
	"collections",
	"events",
	"trending",
	"security",
	"advisories",
	"apps",
	"codespaces",
	"copilot",
	"customer-stories",
	"site",
	"team",
	"new",
	"join",
	"logout",
	"sessions"
]);

/**
 * Parse and validate an HTTP(S) URL with bounded length and no embedded credentials.
 *
 * @param {string} input
 * @param {{ maxLength?: number }} [options]
 * @returns {URL}
 */
export function validateUrl(input, { maxLength = 2048 } = {}) {
	if (typeof input !== "string" || input.trim().length === 0) {
		throw new SmartWebError("URL must be a non-empty string", "WEB_INVALID_URL");
	}
	const trimmed = input.trim();
	if (trimmed.length > maxLength) {
		throw new SmartWebError(`URL exceeds maximum length of ${maxLength} characters`, "WEB_INVALID_URL");
	}

	let parsed;
	try {
		parsed = new URL(trimmed);
	} catch (cause) {
		throw new SmartWebError(`Invalid URL: ${trimmed}`, "WEB_INVALID_URL", { cause });
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		throw new SmartWebError(
			`Unsupported URL scheme "${parsed.protocol}" (only http and https are allowed)`,
			"WEB_INVALID_URL"
		);
	}

	if (parsed.username.length > 0 || parsed.password.length > 0) {
		throw new SmartWebError("Credentials in URLs are not allowed", "WEB_BLOCKED_URL");
	}

	return parsed;
}

/**
 * Check whether an IPv4 dotted-quad string is in a private, loopback, link-local,
 * CGNAT, multicast, reserved, or unspecified range.
 */
function parseIpv4Dotted(host) {
	// Reject leading-zero octets: whatwg-url treats them as octal, so they must
	// flow through URL normalization rather than raw dotted-quad parsing.
	const match = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/.exec(host);
	if (!match) return null;
	const octets = [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
	if (octets.some((n) => n > 255)) return null;
	return octets;
}

function isPrivateIpv4Octets([a, b, c]) {

	if (a === 0) return true; // 0.0.0.0/8 (unspecified / current network)
	if (a === 10) return true; // 10.0.0.0/8
	if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale / cloud metadata)
	if (a === 127) return true; // 127.0.0.0/8 (loopback)
	if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / cloud metadata)
	if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
	if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24 (IETF protocol assignments)
	if (a === 192 && b === 168) return true; // 192.168.0.0/16
	if (a === 192 && b === 88 && c === 99) return true; // 192.88.99.0/24 (deprecated 6to4 relay anycast)
	if (a === 192 && b === 0 && c === 2) return true; // 192.0.2.0/24 (TEST-NET-1)
	if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 (benchmarking / internal)
	if (a === 198 && b === 51 && c === 100) return true; // 198.51.100.0/24 (TEST-NET-2)
	if (a === 203 && b === 0 && c === 113) return true; // 203.0.113.0/24 (TEST-NET-3)
	if (a >= 224) return true; // 224.0.0.0/4 (multicast) & 240.0.0.0/4 (reserved / broadcast)
	return false;
}

/**
 * Check whether an IPv4 dotted-quad string is in a private, loopback, link-local,
 * CGNAT, multicast, reserved, or unspecified range.
 */
function isPrivateIpv4(host) {
	const octets = parseIpv4Dotted(host);
	return octets ? isPrivateIpv4Octets(octets) : false;
}

/**
 * Parse an IPv6 address (with optional `::` compression and/or embedded dotted-quad IPv4)
 * into 8 16-bit unsigned integer groups, or return `null` if invalid.
 */
function parseIpv6Groups(ipv6) {
	let addr = ipv6;
	const dottedTail = /:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(addr);
	if (dottedTail) {
		const parts = dottedTail[1].split(".").map(Number);
		if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
		const hi = ((parts[0] << 8) | parts[1]).toString(16);
		const lo = ((parts[2] << 8) | parts[3]).toString(16);
		addr = `${addr.slice(0, dottedTail.index)}:${hi}:${lo}`;
	}

	const halves = addr.split("::");
	if (halves.length > 2) return null;

	const parsePart = (part) => {
		if (!part) return [];
		const segs = part.split(":");
		const nums = [];
		for (const seg of segs) {
			if (!/^[0-9a-f]{1,4}$/i.test(seg)) return null;
			nums.push(Number.parseInt(seg, 16));
		}
		return nums;
	};

	const left = parsePart(halves[0]);
	if (left === null) return null;
	if (halves.length === 1) {
		return left.length === 8 ? left : null;
	}
	const right = parsePart(halves[1]);
	if (right === null) return null;
	const missing = 8 - (left.length + right.length);
	if (missing < 1) return null;
	return [...left, ...new Array(missing).fill(0), ...right];
}

function groupsToIpv4(hi, lo) {
	return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

function classifyEmbeddedIpv4(hi, lo) {
	const addr = groupsToIpv4(hi, lo);
	return isPrivateIpv4(addr) ? "private" : "public";
}

function classifyIpv6(ipv6) {
	const g = parseIpv6Groups(ipv6);
	if (!g) return null;

	if (g.every((v) => v === 0)) return "private"; // :: (unspecified)

	const first6Zero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0;
	if (first6Zero && g[6] === 0 && g[7] === 1) return "local"; // ::1 (loopback)

	// IPv4-compatible IPv6 (::a.b.c.d)
	if (first6Zero) return classifyEmbeddedIpv4(g[6], g[7]);

	// IPv4-mapped IPv6 (::ffff:a.b.c.d)
	if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
		return classifyEmbeddedIpv4(g[6], g[7]);
	}

	// IPv4-translated IPv6 (::ffff:0:a.b.c.d)
	if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0xffff && g[5] === 0) {
		return classifyEmbeddedIpv4(g[6], g[7]);
	}

	// NAT64 well-known prefix (64:ff9b::/96)
	if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
		return classifyEmbeddedIpv4(g[6], g[7]);
	}

	// NAT64 local-use prefix (64:ff9b:1::/48)
	if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return "private";

	// 6to4 (2002::/16): embedded IPv4 lives in groups 1 and 2.
	if (g[0] === 0x2002) {
		return isPrivateIpv4(groupsToIpv4(g[1], g[2])) ? "private" : "public";
	}

	// Teredo (2001:0000::/32) and documentation/ORCHID transition ranges.
	if (g[0] === 0x2001 && g[1] === 0x0000) return "private"; // Teredo
	if (g[0] === 0x2001 && g[1] === 0x0002) return "private"; // benchmarking 2001:2::/48
	if (g[0] === 0x2001 && g[1] === 0x0db8) return "private"; // documentation 2001:db8::/32
	if (g[0] === 0x2001 && ((g[1] & 0xfff0) === 0x0010 || (g[1] & 0xfff0) === 0x0020)) return "private";
	if (g[0] === 0x3fff && (g[1] & 0xf000) === 0x0000) return "private"; // documentation 3fff::/20

	// Discard-only prefix (100::/64)
	if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return "private";

	if ((g[0] & 0xfe00) === 0xfc00) return "private"; // fc00::/7 (ULA)
	if ((g[0] & 0xffc0) === 0xfe80) return "private"; // fe80::/10 (link-local)
	if ((g[0] & 0xffc0) === 0xfec0) return "private"; // fec0::/10 (deprecated site-local)
	if ((g[0] & 0xff00) === 0xff00) return "private"; // ff00::/8 (multicast)
	return "public";
}

function normalizeHostname(hostname) {
	if (typeof hostname !== "string" || hostname.trim().length === 0) return null;
	let host = hostname.trim().toLowerCase();
	if (host.startsWith("[") && host.endsWith("]")) {
		host = host.slice(1, -1);
	}
	host = host.replace(/\.+$/, "");
	return host.length > 0 ? host : null;
}

/**
 * Classify a hostname as `local` (loopback / `localhost`), `private` (RFC1918,
 * link-local, metadata, CGNAT, reserved, IPv6 transition ranges, intranet names),
 * or `public`.
 *
 * @param {string} hostname
 * @returns {'local' | 'private' | 'public'}
 */
export function classifyHostname(hostname) {
	const host = normalizeHostname(hostname);
	if (!host) return "private";

	if (host === "localhost" || host === "localhost.localdomain" || host.endsWith(".localhost")) {
		return "local";
	}
	if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) {
		return "private";
	}
	if (host === "0.0.0.0") return "private";

	const ipv4Octets = parseIpv4Dotted(host);
	if (ipv4Octets) {
		if (ipv4Octets[0] === 127) return "local";
		return isPrivateIpv4Octets(ipv4Octets) ? "private" : "public";
	}

	// IPv6 checks (strip optional zone identifier like %en0)
	const zoneIdx = host.indexOf("%");
	const ipv6 = zoneIdx === -1 ? host : host.slice(0, zoneIdx);
	if (ipv6.includes(":")) {
		return classifyIpv6(ipv6) ?? "private";
	}

	// Catch non-canonical IPv4 literals (decimal 2130706433, hex 0x7f000001, octal 0177.0.0.1, 127.1)
	if (/^[0-9a-fx.]+$/.test(host)) {
		try {
			const normalized = new URL(`http://${host}/`).hostname;
			if (normalized !== host) {
				const octets = parseIpv4Dotted(normalized);
				if (octets && isPrivateIpv4Octets(octets)) {
					return octets[0] === 127 ? "local" : "private";
				}
			}
		} catch {
			// Invalid literal; treat as hostname (DNS checked later).
		}
	}

	return "public";
}

/**
 * Check whether a hostname refers to a private, loopback, link-local, or internal address.
 *
 * @param {string} hostname
 * @returns {boolean}
 */
export function isPrivateHostname(hostname) {
	return classifyHostname(hostname) !== "public";
}

/**
 * Check whether a hostname is blocked for outbound fetches. Private, metadata,
 * link-local, CGNAT, reserved, and intranet hosts are always blocked. Loopback
 * (`localhost`, `127.0.0.0/8`, `::1`) is blocked unless `allowLocalhost` is
 * explicitly enabled in configuration.
 *
 * @param {string} hostname
 * @param {{ allowLocalhost?: boolean }} [options={}]
 * @returns {boolean}
 */
export function isBlockedHostname(hostname, { allowLocalhost = false } = {}) {
	const cls = classifyHostname(hostname);
	if (cls === "public") return false;
	if (cls === "local" && allowLocalhost === true) return false;
	return true;
}

/**
 * Evaluate whether following an HTTP redirect from `fromUrl` to `toUrl` is safe.
 * Always enforces http(s)-only, no embedded credentials, and blocks public -> private SSRF redirects.
 *
 * @param {URL | string} fromUrl
 * @param {URL | string} toUrl
 * @param {{ allowCrossOrigin?: boolean, maxLength?: number }} [options]
 * @returns {{ allowed: boolean, reason?: string }}
 */
export function isSafeRedirect(fromUrl, toUrl, { allowCrossOrigin = true, maxLength = 2048, allowLocalhost = false } = {}) {
	let from;
	let to;
	try {
		from = fromUrl instanceof URL ? validateUrl(fromUrl.toString(), { maxLength }) : validateUrl(fromUrl, { maxLength });
		to = toUrl instanceof URL ? validateUrl(toUrl.toString(), { maxLength }) : validateUrl(toUrl, { maxLength });
	} catch (error) {
		return {
			allowed: false,
			reason: error instanceof Error ? error.message : String(error)
		};
	}

	const fromIsPrivate = isBlockedHostname(from.hostname, { allowLocalhost });
	const toIsPrivate = isBlockedHostname(to.hostname, { allowLocalhost });

	// Loopback relaxation for local development never permits a public origin to
	// redirect into loopback/localhost targets.
	if (classifyHostname(from.hostname) === "public" && classifyHostname(to.hostname) === "local") {
		return {
			allowed: false,
			reason: `Blocked SSRF redirect from public host "${from.hostname}" to loopback host "${to.hostname}"`
		};
	}

	if (!fromIsPrivate && toIsPrivate) {
		return {
			allowed: false,
			reason: `Blocked SSRF redirect from public host "${from.hostname}" to private host "${to.hostname}"`
		};
	}

	if (!allowCrossOrigin) {
		const sameOrigin =
			from.protocol === to.protocol && from.hostname === to.hostname && from.port === to.port;
		if (!sameOrigin) {
			return {
				allowed: false,
				reason: `Cross-origin redirect from ${from.origin} to ${to.origin} is blocked`
			};
		}
	}

	return { allowed: true };
}

/**
 * Resolve a public hostname via DNS and verify none of its A/AAAA records point
 * to private, loopback, link-local, CGNAT, or reserved IP ranges (DNS rebinding SSRF defense).
 *
 * @param {string} hostname
 * @param {{ dnsLookup?: (host: string, opts?: any) => Promise<any>, timeoutMs?: number }} [options]
 * @returns {Promise<{ allowed: boolean, isPrivateHost?: boolean, reason?: string, address?: string }>}
 */
export async function checkDnsSafety(
	hostname,
	{
		dnsLookup = defaultDnsLookup,
		timeoutMs = 3000,
		proxyActive,
		allowLocalhost = false,
		allowProxyDnsDefer = false
	} = {}
) {
	const normalized = normalizeHostname(hostname);
	if (!normalized) {
		return { allowed: false, isPrivateHost: true, reason: "Blocked empty hostname" };
	}
	const hostClass = classifyHostname(normalized);
	if (hostClass === "private" || (hostClass === "local" && allowLocalhost !== true)) {
		return {
			allowed: false,
			isPrivateHost: true,
			reason: `Blocked private or local host "${hostname}"`
		};
	}

	// Literal IPv4/IPv6 hosts should never depend on a resolver callback.
	const ipv6Base = normalized.includes("%") ? normalized.slice(0, normalized.indexOf("%")) : normalized;
	const ipv4Octets = parseIpv4Dotted(normalized);
	const ipv6Groups = !ipv4Octets && ipv6Base.includes(":") ? parseIpv6Groups(ipv6Base) : null;
	if (ipv4Octets || ipv6Groups) {
		return {
			allowed: true,
			isPrivateHost: hostClass === "local",
			dnsVerified: true,
			addresses: [{ address: ipv4Octets ? normalized : ipv6Base, family: ipv4Octets ? 4 : 6 }]
		};
	}

	if (typeof dnsLookup !== "function") {
		if (proxyActive === true && allowProxyDnsDefer === true) {
			return { allowed: true, isPrivateHost: false, proxyDeferred: true, dnsVerified: false };
		}
		return {
			allowed: false,
			isPrivateHost: false,
			dnsErrorCode: "DNS_ERROR",
			reason: `DNS verification is unavailable for "${hostname}"`
		};
	}

	const checkProxyActive = async () =>
		typeof proxyActive === "boolean" ? proxyActive : await isProxyActive(hostname);

	let records;
	try {
		records = await dnsLookup(hostname, { all: true, verbatim: true, timeoutMs });
	} catch (error) {
		if ((await checkProxyActive()) && allowProxyDnsDefer === true) {
			return { allowed: true, isPrivateHost: false, proxyDeferred: true, dnsVerified: false };
		}
		const code = typeof error?.code === "string" && error.code ? error.code : "DNS_ERROR";
		const detail = error instanceof Error ? error.message : String(error);
		return {
			allowed: false,
			isPrivateHost: false,
			dnsErrorCode: code,
			reason: `DNS verification failed (${code}) for "${hostname}": ${detail}`
		};
	}

	const list = Array.isArray(records)
		? records
		: records && typeof records === "object" && typeof records.address === "string"
			? [records]
			: [];

	const validAddresses = [];
	for (const rec of list) {
		const addr = typeof rec === "string" ? rec : rec?.address;
		if (typeof addr === "string" && addr.trim().length > 0) {
			validAddresses.push({ address: addr.trim(), family: rec && typeof rec === "object" ? rec.family : 0 });
		}
	}

	if (validAddresses.length === 0) {
		if ((await checkProxyActive()) && allowProxyDnsDefer === true) {
			return { allowed: true, isPrivateHost: false, proxyDeferred: true, dnsVerified: false };
		}
		return {
			allowed: false,
			isPrivateHost: false,
			dnsErrorCode: "ENODATA",
			reason: `Blocked DNS resolution of public host "${hostname}": no valid IP addresses returned`
		};
	}

	const validated = [];
	const allowLoopbackResolution = allowLocalhost === true && hostClass === "local";
	for (const rec of validAddresses) {
		const addr = rec.address;
		const cls = classifyHostname(addr);
		if (cls === "private" || (cls === "local" && !allowLoopbackResolution)) {
			return {
				allowed: false,
				isPrivateHost: false,
				address: addr,
				reason: `Blocked DNS resolution of public host "${hostname}" to private address "${addr}"`
			};
		}
		const normalizedAddr = addr.replace(/^\[|\]$/g, "");
		const family = rec.family === 4 || rec.family === 6 ? rec.family : normalizedAddr.includes(":") ? 6 : 4;
		validated.push({ address: normalizedAddr, family });
	}

	return { allowed: true, isPrivateHost: false, dnsVerified: true, addresses: validated };
}

/**
 * Apply domain-specific URL rewrites / adapter classification.
 *
 * @param {URL | string} inputUrl
 * @param {{ enableGithubRewrite?: boolean, enableArxivAdapter?: boolean }} [config]
 * @returns {{ url: URL, adapter: 'github-raw' | 'github-readme' | 'arxiv' | 'arxiv-html' | null, originalUrl: URL }}
 */
export function rewriteUrlForAdapter(inputUrl, config = {}) {
	const originalUrl = inputUrl instanceof URL ? new URL(inputUrl.toString()) : new URL(String(inputUrl));
	const host = originalUrl.hostname.toLowerCase();

	if (config.enableGithubRewrite !== false && host === "github.com") {
		const blobMatch = /^\/([^/]+)\/([^/]+)\/blob\/(.+)$/.exec(originalUrl.pathname);
		if (blobMatch) {
			const [, owner, repo, rest] = blobMatch;
			const rawUrl = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/${rest}`);
			return {
				url: rawUrl,
				adapter: "github-raw",
				originalUrl
			};
		}

		// GitHub repository root -> try raw README.md (falls back in 1 hop to GitHub HTML on 404)
		const repoRootMatch = /^\/([^/]+)\/([^/]+)\/?$/.exec(originalUrl.pathname);
		if (repoRootMatch && !originalUrl.search) {
			const [, owner, rawRepo] = repoRootMatch;
			const repo = rawRepo.replace(/\.git$/i, "");
			if (repo.length > 0 && !GITHUB_SYSTEM_ROUTES.has(owner.toLowerCase())) {
				const readmeUrl = new URL(`https://raw.githubusercontent.com/${owner}/${repo}/HEAD/README.md`);
				return {
					url: readmeUrl,
					adapter: "github-readme",
					originalUrl
				};
			}
		}
	}

	if (config.enableArxivAdapter !== false && (host === "arxiv.org" || host === "www.arxiv.org")) {
		// Supports modern IDs (/abs/2401.12345v2, /abs/2401.12345/) and pre-2007 category-slash IDs (/abs/cs/0601001, /abs/math.GT/0309136v1/)
		const absMatch = /^\/abs\/([^/?#]+(?:\/[^/?#]+)?)\/?$/.exec(originalUrl.pathname);
		if (absMatch) {
			return {
				url: originalUrl,
				adapter: "arxiv",
				originalUrl
			};
		}
		const htmlMatch = /^\/html\/([^/?#]+(?:\/[^/?#]+)?)\/?$/.exec(originalUrl.pathname);
		if (htmlMatch) {
			return {
				url: originalUrl,
				adapter: "arxiv-html",
				originalUrl
			};
		}
	}

	return {
		url: originalUrl,
		adapter: null,
		originalUrl
	};
}

/**
 * Strip inline tags and normalize whitespace in an HTML snippet.
 */
function stripTagsCompact(snippet) {
	if (!snippet) return "";
	return decodeHtmlEntities(snippet.replace(/<[^>]+>/g, " "))
		.replace(/\s+/g, " ")
		.trim();
}

/**
 * Extract all `<meta name="..." content="...">` values matching `metaName`.
 */
function extractMetaValues(html, metaName) {
	const values = [];
	const metaTagRe = /<meta\b[^>]*>/gi;
	let tagMatch;
	while ((tagMatch = metaTagRe.exec(html)) !== null) {
		const tag = tagMatch[0];
		const nameMatch = /\bname\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		const nameVal = (nameMatch?.[1] ?? nameMatch?.[2] ?? nameMatch?.[3] ?? "").trim().toLowerCase();
		if (nameVal !== metaName.toLowerCase()) continue;

		const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
		const contentVal = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3] ?? "";
		const decoded = decodeHtmlEntities(contentVal).replace(/\s+/g, " ").trim();
		if (decoded.length > 0) values.push(decoded);
	}
	return values;
}

/**
 * Extract clean, compact Markdown from an ArXiv `/abs/<id>` HTML page.
 * Returns `null` if key fields cannot be extracted so the standard cleaner runs instead.
 *
 * @param {string} html
 * @param {URL | string} url
 * @returns {string | null}
 */
export function formatArxivAbstractHtml(html, url) {
	if (typeof html !== "string" || html.length === 0) return null;

	const urlObj = url instanceof URL ? url : new URL(String(url));
	const idMatch = /^\/abs\/([^/?#]+(?:\/[^/?#]+)?)\/?$/.exec(urlObj.pathname);
	const arxivId = extractMetaValues(html, "citation_arxiv_id")[0] ?? idMatch?.[1] ?? "";

	// Title
	let title = extractMetaValues(html, "citation_title")[0] ?? "";
	if (!title) {
		const h1Match = /<h1\b[^>]*class\s*=\s*["'][^"']*\btitle\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i.exec(html);
		if (h1Match) {
			title = stripTagsCompact(h1Match[1]).replace(/^Title:\s*/i, "").trim();
		}
	}

	// Authors
	let authors = extractMetaValues(html, "citation_author");
	if (authors.length === 0) {
		const authorsBlock = /<div\b[^>]*class\s*=\s*["'][^"']*\bauthors\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
		if (authorsBlock) {
			const linkRe = /<a\b[^>]*>([\s\S]*?)<\/a>/gi;
			let m;
			while ((m = linkRe.exec(authorsBlock[1])) !== null) {
				const name = stripTagsCompact(m[1]);
				if (name) authors.push(name);
			}
		}
	}

	// Date
	let date =
		extractMetaValues(html, "citation_date")[0] ??
		extractMetaValues(html, "citation_online_date")[0] ??
		"";
	if (!date) {
		const dateline = /<div\b[^>]*class\s*=\s*["'][^"']*\bdateline\b[^"']*["'][^>]*>([\s\S]*?)<\/div>/i.exec(html);
		if (dateline) {
			date = stripTagsCompact(dateline[1]);
		}
	}

	// Abstract
	let abstractText = "";
	const absMatch = /<blockquote\b[^>]*class\s*=\s*["'][^"']*\babstract\b[^"']*["'][^>]*>([\s\S]*?)<\/blockquote>/i.exec(html);
	if (absMatch) {
		abstractText = stripTagsCompact(absMatch[1]).replace(/^Abstract:\s*/i, "").trim();
	} else {
		const desc = extractMetaValues(html, "description")[0] ?? "";
		if (desc.length > 40) abstractText = desc;
	}

	if (!title && !abstractText) {
		return null;
	}

	// Optional subjects & comments
	const subjectsMatch = /<td\b[^>]*class\s*=\s*["'][^"']*\bsubjects\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(html);
	const subjects = subjectsMatch ? stripTagsCompact(subjectsMatch[1]) : "";

	const commentsMatch = /<td\b[^>]*class\s*=\s*["'][^"']*\bcomments\b[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(html);
	const comments = commentsMatch ? stripTagsCompact(commentsMatch[1]) : "";

	const pdfUrl =
		extractMetaValues(html, "citation_pdf_url")[0] ??
		(arxivId ? `https://arxiv.org/pdf/${arxivId}` : "");
	const htmlUrl = arxivId ? `https://arxiv.org/html/${arxivId}` : "";

	const lines = [];
	lines.push(`# ${title || `arXiv:${arxivId}`}`);
	lines.push("");

	if (arxivId) lines.push(`- **arXiv:** ${arxivId}`);
	if (authors.length > 0) {
		const sep = authors.some((a) => a.includes(",")) ? "; " : ", ";
		lines.push(`- **Authors:** ${authors.join(sep)}`);
	}
	if (date) lines.push(`- **Date:** ${date}`);
	if (subjects) lines.push(`- **Subjects:** ${subjects}`);
	if (comments) lines.push(`- **Comments:** ${comments}`);
	if (pdfUrl) lines.push(`- **PDF:** ${pdfUrl}`);
	if (htmlUrl) lines.push(`- **HTML:** ${htmlUrl}`);

	if (abstractText) {
		lines.push("");
		lines.push("## Abstract");
		lines.push("");
		lines.push(abstractText);
	}

	return lines.join("\n").trim();
}
