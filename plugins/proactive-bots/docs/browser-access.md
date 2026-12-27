# Site access in Dots

Use the host’s web_fetch for routine lookups when available. Ask a Dot to read a specific public HTTPS page to use bot_browser. The desktop tool requires an active Dot with a matching browser capability and a host-bound caller. If the manifest restricts domains, use the exact hostname. A parent domain does not include subdomains.

| Path | Requirement | Result |
| --- | --- | --- |
| Local public preview | local_agent_chrome or hybrid, no CDP endpoint | Anonymous HTTPS GET, static HTML or text only, 2 MiB maximum, up to five same-origin redirects. All resolved addresses are checked and pinned per request. |
| Local rendered page | Same permission and dedicated local CDP | A temporary target in a disposable browser context. Anonymous reads never use the signed-in profile. |
| Local account | Same permission, dedicated CDP, sign-in and an explicit per-Dot grant | Read page text and controls, optionally propose up to five visible-label actions. |
| Cloud | cloud_browser or hybrid, active cloud-capable Dot, matching explicit domain grants on desktop and daemon | Public rendered text in a fresh Steel context. No account data, stored passwords or cookies are sent. |

## Choose a browser

On macOS, with Google Chrome installed in /Applications and the CDP address empty, choose **Open separate Chrome** in Site access. The Dots host must be allowed to launch this app in a graphical session. The button opens a visible blank window with a new private temporary profile. Only an owner action in settings starts it. Nothing starts on plugin load or at a Dot's request. Dots uses a process pipe without a debugging port. The Chrome CLI setting is independent.

**Close separate Chrome**, global pause and normal Dots shutdown close that process and remove its temporary profile. Quit Chrome fully to end it from the browser. Closing one window on macOS may leave the process running. After shutdown or restart, open it again, sign in again and renew grants. Saved logins remain in the vault. Forced shutdown, host crashes or filesystem failures can leave temporary files under /private/tmp/dots-chrome-*. Dots never reuses these directories.

An existing CDP address takes priority and disables this button. To use your own dedicated browser, follow step 1. For the temporary browser start with step 2.

## Sign in and delegate

1. Configure a separate, trusted Chrome-compatible profile for Dots. Keep its browser-level CDP endpoint on loopback. Save the origin in Dots browser settings or supply DSH_DOTS_CDP_URL to the host. A remote debugging endpoint gives its clients broad access to that browser. Never select a personal profile or expose the endpoint on a network. Dots cannot verify whether the profile is dedicated. Use a protected host and restrict browser egress to public destinations.
2. Open **Browser → Site vault** or ask the Dot for a sign-in card. Verify the exact hostname and enter the HTTPS login URL without query or fragment. A chat card cannot prefill a different destination, create a grant or initiate login.
3. Choose **Browser** for sign-in, SSO, CAPTCHA and two-factor challenges. Sign in directly in the new visible tab, return to the approved site, then choose **Check session**. The tab closes after successful sync, cancellation or ten minutes. The optional CLI path is a legacy launcher. It does not replace CDP for session checks or delegated browsing.
4. Alternatively choose **Local vault**. Save the login using the dedicated form only. Auto-login supports ordinary same-origin POST forms and stops on challenges. **Use saved login** retries with the host-side secret. The password stays in the local AES-GCM vault and the trusted sign-in flow. Protect the vault directory and the separate local key file together. Local encryption cannot isolate other software running as the same user.
5. Choose the Dot and **Read only** or **Read and propose actions**. If browser permission is missing, request it here, approve the manifest change in **Approvals**, then return to grant the session. Dots checks for session-like cookies and binds the grant to the resulting cookie identity. This is a heuristic, not verified account identity. Cookie rotation, a different endpoint, a new account or changed credentials can require renewed consent.
6. Ask the Dot to continue. Signed-in page text may be sent to its configured model and retained in normal chat history. Only grant access to sites suitable for that model. Avoid sensitive pages. Detection and redaction of arbitrary page text are best effort.

## Approvals and limits

A Dot can request its own access status or a card with bot_site_auth. Only the owner can save a login, grant or revoke access and manage sessions. An authenticated bot_browser read requires authenticated=true and channel=local. The read path allows only GET and HEAD requests. Sites may still attach side effects to GET. CDP navigation has DNS preflight and same-origin request interception, but Chromium performs its own DNS lookup. Use host egress controls for untrusted sites.

The propose_actions operation queues a tainted L4 confirmation for five minutes. Review the complete URL and each click or fill in **Approvals**. Do not approve sensitive, ambiguous or unintended actions. The owner decision triggers a one-time attempt after a fresh grant and session check. A successful click does not prove a site accepted the change. Verify the outcome before retrying. Partial effects can remain after a failure or cancellation. Payments, authentication fields, file uploads, arbitrary scripts and selectors are unsupported. Cross-site assets, popups, non-HTML pages and complex apps can fail or render incompletely. Page content is T3_EXTERNAL_UNTRUSTED.

**Revoke** immediately stops this Dot’s access and invalidates queued actions while preserving the saved login. **Sign out and clear** removes the site entry and attempts to clear matching browser cookies. **Clear vault** removes local entries and grants, leaving cookies in the dedicated browser. Clear the browser profile separately when needed. The global pause also closes managed tabs.

## Cloud setup

Set DSH_DOTS_BROWSER_CLOUD_URL to the trusted daemon HTTPS origin or an HTTP loopback origin through a protected tunnel. This is the daemon API, separate from the bridge status API. Set DSH_DOTS_AUTH_FILE to the absolute path of the private, owner-only bridge JSON file (0600) containing dsh_dots_hmac_secret. Keep key material out of URLs, prompts and arguments. Follow [Dots Cloud setup](../../dots-cloud/README.md#delegated-public-browser-reads) to enable Steel with browser-level CDP, protected egress and a matching cloud bot. Select the same domain in **Public pages and cloud browser** in Dots and approve any manifest changes. Cloud uses only POST /v1/browser/read with the bot ID and a public HTTPS URL. Never put private data in URLs. Unsupported modes and private-network targets fail closed.

The focused suites use synthetic accounts, DNS, HTTP, child processes and CDP fixtures only. Run node --test test/site-access.test.mjs test/site-driver-isolation.test.mjs test/managed-chrome.test.mjs in this plugin and npm test in dots-cloud. Installed Chrome, live Steel and real site compatibility require separate owner-side verification.
