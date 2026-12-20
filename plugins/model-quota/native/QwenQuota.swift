import AppKit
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

    static func main() {
        let app = NSApplication.shared
        let controller = QuotaWindow()
        app.setActivationPolicy(controller.interactive ? .regular : .prohibited)
        app.delegate = controller
        withExtendedLifetime(controller) { app.run() }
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
        DispatchQueue.main.asyncAfter(deadline:.now() + (interactive ? 300 : 25)) { exit(3) }
    }
    func windowWillClose(_ notification: Notification) { exit(2) }
    func webView(_ view:WKWebView, createWebViewWith configuration:WKWebViewConfiguration,
                 for action:WKNavigationAction, windowFeatures:WKWindowFeatures) -> WKWebView? {
        if action.targetFrame == nil && action.request.url?.scheme == "https" { view.load(action.request) }
        return nil
    }
    func webView(_ view:WKWebView, didFinish navigation:WKNavigation!) {
        window?.title = "Model Quota · " + (view.url?.host ?? "Qwen Cloud")
        check()
    }
    func check() {
        guard !waiting else { return }
        guard web.url?.scheme == "https", web.url?.host == "home.qwencloud.com" else {
            if !interactive { exit(2) }
            return
        }
        waiting = true
        Task { @MainActor in
            let result = try? await web.callAsyncJavaScript(Self.query, arguments:[:], in:nil, contentWorld:.defaultClient)
            self.waiting = false
            if let json = result as? String, json.hasPrefix("{") {
                FileHandle.standardOutput.write(Data(json.utf8))
                exit(0)
            }
            self.attempt += 1
            if !self.interactive && self.attempt >= 2 { exit(2) }
            if self.interactive && self.attempt % 5 == 0 { self.window.title = "Qwen Cloud · Waiting for Token Plan data" }
            DispatchQueue.main.asyncAfter(deadline:.now()+4) { self.check() }
        }
    }

    static let query = #"""
    if(location.origin !== 'https://home.qwencloud.com') return null
    const info = await fetch('/tool/user/info.json',{credentials:'include',redirect:'error'}).then(r=>r.json())
    const token = JSON.stringify(info).match(/"(?:secToken|sec_token|csrfToken)"\s*:\s*"([^"]+)"/)?.[1]
    if(!token) return null
    const product='sfm_bailian',action='IntlBroadScopeAspnGateway',region='ap-southeast-1'
    async function read(name) {
      const api='zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/'+name
      const params=JSON.stringify({Api:api,V:'1.0',Data:{
        ...(name==='subscription'?{commodityCode:'sfm_tokenplansolo_public_intl'}:{}),
        cornerstoneParam:{feTraceId:crypto.randomUUID(),feURL:location.href,protocol:'V2',console:'ONE_CONSOLE',
          productCode:'p_efm',domain:location.host,consoleSite:'QWENCLOUD',xsp_lang:'en-US'}}})
      const r=await fetch('https://ap-southeast-1-cs-data.qwencloud.com/data/api.json?'+new URLSearchParams({product,action,api}),{
        credentials:'include',redirect:'error',method:'POST',headers:{'X-Requested-With':'XMLHttpRequest'},
        body:new URLSearchParams({product,action,region,language:'en-US',sec_token:token,params})})
      if(!r.ok) return null
      return r.json()
    }
    const usage=await read('usage')
    if(!/per(?:1Month|5Hour|1Week)Percentage|totalQuota|TotalQuota/.test(JSON.stringify(usage))) return null
    const [subscription,config]=await Promise.all(['subscription','quota-config'].map(k=>read(k).catch(()=>null)))
    return JSON.stringify({usage,subscription,config})
    """#
}
