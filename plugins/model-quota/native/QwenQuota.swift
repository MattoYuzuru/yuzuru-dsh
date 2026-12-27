import AppKit
import Darwin
import WebKit

// The web session lives in an isolated WebKit store. Only quota data leaves it.
@main @MainActor
final class QuotaWindow: NSObject, NSApplicationDelegate, WKNavigationDelegate, NSWindowDelegate, WKUIDelegate {
    let interactive = CommandLine.arguments.contains("--login")
    let dashboard = URL(string:"https://home.qwencloud.com/analytics/token-plan/individual?region=ap-southeast-1")!
    var web: WKWebView!
    var window: NSWindow!
    var waiting = false
    var attempt = 0
    var exitCode: Int32 = 0
    private var finished = false
    private var timeoutWork: DispatchWorkItem?
    private var retryWork: DispatchWorkItem?

    private static let loginHosts: Set<String> = [
        "passport.alibabacloud.com",
        "signin.aliyun.com",
        "account.alibabacloud.com",
        "login.qwencloud.com",
        "account.qwencloud.com",
    ]

    static func main() {
        let app = NSApplication.shared
        let controller = QuotaWindow()
        app.setActivationPolicy(controller.interactive ? .regular : .prohibited)
        app.delegate = controller
        withExtendedLifetime(controller) { app.run() }
        Darwin.exit(controller.exitCode)
    }

    func finish(_ code: Int32) {
        guard !finished else { return }
        finished = true
        exitCode = code
        timeoutWork?.cancel()
        timeoutWork = nil
        retryWork?.cancel()
        retryWork = nil
        window?.delegate = nil
        web?.navigationDelegate = nil
        web?.uiDelegate = nil
        NSApp.stop(nil)
        if let wake = NSEvent.otherEvent(
            with: .applicationDefined,
            location: .zero,
            modifierFlags: [],
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: 0,
            context: nil,
            subtype: 0,
            data1: 0,
            data2: 0
        ) {
            NSApp.postEvent(wake, atStart: true)
        }
    }

    func isAuthUrl(_ url: URL?) -> Bool {
        guard let url else { return false }
        let host = url.host?.lowercased() ?? ""
        if Self.loginHosts.contains(host) { return true }
        let path = url.path.lowercased()
        return path.contains("/login") || path.contains("/signin") || path.contains("/sign-in")
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = WKWebsiteDataStore(forIdentifier: UUID(uuidString:"1972C1AC-1994-4C26-A537-BCDD71B1434B")!)
        let frame = NSRect(x:0,y:0,width:960,height:720)
        web = WKWebView(frame:frame,configuration:config)
        web.navigationDelegate = self
        web.uiDelegate = self
        if interactive {
            window = NSWindow(contentRect:frame, styleMask:[.titled,.resizable,.closable,.miniaturizable],backing:.buffered,defer:false)
            window.title = "Qwen Cloud · Model Quota"
            window.delegate = self
            window.contentView = web
            window.center()
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps:true)
        }
        web.load(URLRequest(url:dashboard))
        let work = DispatchWorkItem { [weak self] in
            self?.finish(3)
        }
        timeoutWork = work
        DispatchQueue.main.asyncAfter(deadline:.now() + (interactive ? 300 : 25), execute: work)
    }

    func windowWillClose(_ notification: Notification) { finish(2) }

    func webView(_ view:WKWebView, createWebViewWith configuration:WKWebViewConfiguration,
                 for action:WKNavigationAction, windowFeatures:WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil && action.request.url?.scheme == "https" { view.load(action.request) }
        return nil
    }

    func webView(_ view:WKWebView, didFinish navigation:WKNavigation!) {
        window?.title = "Model Quota · " + (view.url?.host ?? "Qwen Cloud")
        check()
    }

    func webView(_ view:WKWebView, didFail navigation:WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    func webView(_ view:WKWebView, didFailProvisionalNavigation navigation:WKNavigation!, withError error: Error) {
        handleNavigationError(error)
    }

    private func handleNavigationError(_ error: Error) {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled { return }
        if !interactive {
            finish(4)
        }
    }

    func check() {
        guard !finished, !waiting else { return }
        if isAuthUrl(web.url) {
            if !interactive { finish(2) }
            return
        }
        guard web.url?.scheme == "https", web.url?.host == "home.qwencloud.com" else {
            if !interactive { finish(4) }
            return
        }
        waiting = true
        Task { @MainActor [weak self] in
            guard let self else { return }
            let result = try? await self.web.callAsyncJavaScript(Self.query, arguments:[:], in:nil, contentWorld:.defaultClient)
            self.waiting = false
            guard !self.finished else { return }
            if let json = result as? String, json.hasPrefix("{") {
                if json.contains("\"__qwenStatus\":\"no_auth\"") {
                    if !self.interactive {
                        self.finish(2)
                        return
                    }
                } else if !json.contains("\"__qwenStatus\"") {
                    FileHandle.standardOutput.write(Data(json.utf8))
                    try? FileHandle.standardOutput.synchronize()
                    self.finish(0)
                    return
                }
            }
            self.attempt += 1
            if !self.interactive && self.attempt >= 2 {
                self.finish(4)
                return
            }
            if self.interactive && self.attempt % 5 == 0 { self.window.title = "Qwen Cloud · Waiting for Token Plan data" }
            let retry = DispatchWorkItem { [weak self] in self?.check() }
            self.retryWork?.cancel()
            self.retryWork = retry
            DispatchQueue.main.asyncAfter(deadline:.now()+4, execute: retry)
        }
    }

    static let query = #"""
    if (location.origin !== 'https://home.qwencloud.com') {
      const h = location.hostname.toLowerCase();
      if (h.includes('login') || h.includes('signin') || h.includes('passport')) {
        return JSON.stringify({ __qwenStatus: 'no_auth' });
      }
      return JSON.stringify({ __qwenStatus: 'transient' });
    }
    const authRe = /not\s*login|console\s*need\s*login|need\s*login|login\s*required|invalid\s*sec\s*token|sec\s*token\s*invalid|unauthorized|forbidden|access\s*denied/i;
    let infoRes;
    try {
      infoRes = await fetch('/tool/user/info.json', { credentials: 'include', redirect: 'error' });
    } catch {
      return JSON.stringify({ __qwenStatus: 'transient' });
    }
    if (infoRes.status === 401 || infoRes.status === 403) return JSON.stringify({ __qwenStatus: 'no_auth' });
    if (!infoRes.ok) return JSON.stringify({ __qwenStatus: 'transient' });
    let infoText;
    try { infoText = await infoRes.text(); } catch { return JSON.stringify({ __qwenStatus: 'transient' }); }
    if (infoText.includes('passport.alibabacloud.com') || infoText.includes('login.qwencloud.com')) {
      return JSON.stringify({ __qwenStatus: 'no_auth' });
    }
    let info;
    try { info = JSON.parse(infoText); } catch { return JSON.stringify({ __qwenStatus: 'transient' }); }
    if (authRe.test(infoText)) return JSON.stringify({ __qwenStatus: 'no_auth' });
    const token = JSON.stringify(info).match(/"(?:secToken|sec_token|csrfToken)"\s*:\s*"([^"]+)"/)?.[1];
    if (!token) return JSON.stringify({ __qwenStatus: 'transient' });

    const product = 'sfm_bailian', action = 'IntlBroadScopeAspnGateway', region = 'ap-southeast-1';
    async function read(name) {
      const api = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/' + name;
      const params = JSON.stringify({ Api: api, V: '1.0', Data: {
        ...(name === 'subscription' ? { commodityCode: 'sfm_tokenplansolo_public_intl' } : {}),
        cornerstoneParam: { feTraceId: crypto.randomUUID(), feURL: location.href, protocol: 'V2', console: 'ONE_CONSOLE',
          productCode: 'p_efm', domain: location.host, consoleSite: 'QWENCLOUD', xsp_lang: 'en-US' }
      }});
      const r = await fetch('https://ap-southeast-1-cs-data.qwencloud.com/data/api.json?' + new URLSearchParams({ product, action, api }), {
        credentials: 'include', redirect: 'error', method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' },
        body: new URLSearchParams({ product, action, region, language: 'en-US', sec_token: token, params })
      });
      if (r.status === 401 || r.status === 403) return { __authErr: true };
      if (!r.ok) return { __transient: true };
      return r.json();
    }
    let usage;
    try { usage = await read('usage'); } catch { return JSON.stringify({ __qwenStatus: 'transient' }); }
    if (usage?.__authErr) return JSON.stringify({ __qwenStatus: 'no_auth' });
    if (usage?.__transient) return JSON.stringify({ __qwenStatus: 'transient' });
    const usageStr = JSON.stringify(usage);
    if (authRe.test(usageStr)) return JSON.stringify({ __qwenStatus: 'no_auth' });
    if (!/per(?:1Month|5Hour|1Week)Percentage|totalQuota|TotalQuota/.test(usageStr)) {
      return JSON.stringify({ __qwenStatus: 'transient' });
    }
    const [subscription, config] = await Promise.all(['subscription', 'quota-config'].map(k => read(k).catch(() => null)));
    return JSON.stringify({ usage, subscription: subscription?.__authErr || subscription?.__transient ? null : subscription, config: config?.__authErr || config?.__transient ? null : config });
    """#
}
