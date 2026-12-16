import UIKit
import WebKit

private final class WeakAdShieldHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

@main
class AppDelegate: UIResponder, UIApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
    var window: UIWindow?
    private var webView: WKWebView?
    private var noAdsActive = true
    private var compiledRuleList: WKContentRuleList?

    private static let firstPartyHosts = [
        "ssmoviestvs.site", "localhost", "127.0.0.1", "streamapp.pages.dev", "shadowstream.pages.dev"
    ]
    private static let embedAllowHosts = [
        "vidstuck.cc", "vidy.st", "donkey.to",
        "vidsrc.to", "vidsrc.me", "vidsrc.rip", "vidsrc.sh", "vidsrc.pm", "vidsrc.net", "vidsrc.xyz", "vidsrc.in",
        "2embed.cc", "2embed.skin", "2embed.org", "2embed.to",
        "nontongo.win", "vidlink.pro", "vidlink.org", "multiembed.mov", "superembed.stream",
        "embed.su", "moviesapi.club", "autoembed.co", "autoembed.cc",
        "archive.org", "cloudflarestream.com", "r2.cloudflarestorage.com",
        "youtube.com", "youtube-nocookie.com"
    ]
    private static let adDomains = [
        "googlesyndication.com", "googleadservices.com", "doubleclick.net",
        "adservice.google.com", "adtrafficquality.google",
        "popads.net", "popcash.net", "exoclick.com", "juicyads.com", "propellerads.com",
        "adsterra.com", "monetag.com", "clickadu.com", "hilltopads.com", "admaven.com",
        "ad-maven.com", "histats.com", "googletagmanager.com", "google-analytics.com",
        "lotame.com", "crwdcntrl.net", "adplox.com", "soycdn.lol", "rtmark.net",
        "bet365.com", "1xbet.com", "betwinner.com", "melbet.com", "mostbet.com", "megapari.com"
    ]
    private static let ruleListJSON = """
    [
      {
        "trigger": {
          "url-filter": ".*",
          "if-domain": [
            "*googlesyndication.com", "*googleadservices.com", "*doubleclick.net",
            "*adservice.google.com", "*adtrafficquality.google",
            "*popads.net", "*popcash.net", "*exoclick.com", "*juicyads.com",
            "*propellerads.com", "*adsterra.com", "*monetag.com", "*clickadu.com",
            "*hilltopads.com", "*histats.com", "*lotame.com", "*crwdcntrl.net",
            "*adplox.com", "*soycdn.lol", "*rtmark.net"
          ]
        },
        "action": { "type": "block" }
      },
      {
        "trigger": { "url-filter": "^https?://[^/]*\\\\.cfd([/:?#]|$)" },
        "action": { "type": "block" }
      },
      {
        "trigger": { "url-filter": "^https?://[^/]*\\\\.qpon([/:?#]|$)" },
        "action": { "type": "block" }
      },
      {
        "trigger": { "url-filter": "^https?://[^/]*\\\\.cyou([/:?#]|$)" },
        "action": { "type": "block" }
      }
    ]
    """

    private static func isHost(_ host: String, matching domain: String) -> Bool {
        let h = host.lowercased()
        let d = domain.lowercased()
        return h == d || h.hasSuffix("." + d)
    }

    private static func isAdHostOrUrl(_ url: URL, host: String) -> Bool {
        let h = host.lowercased()
        if h.hasSuffix(".cfd") || h.hasSuffix(".qpon") || h.hasSuffix(".cyou") { return true }
        if adDomains.contains(where: { isHost(h, matching: $0) }) { return true }
        let full = url.absoluteString.lowercased()
        return full.contains("zoneid=") || full.contains("bannerid=") || full.contains("popunder")
            || full.contains("/vidstuck.js") || full.contains("/__ads/") || full.contains("/scripts/vidy.js")
    }

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.allowsPictureInPictureMediaPlayback = true

        let syncScript = WKUserScript(
            source: """
            try {
              var v = window.localStorage ? window.localStorage.getItem('no_ads_mode') : null;
              var active = (v === null) ? true : (v === 'true' || v === '1');
              window.webkit.messageHandlers.adShield.postMessage({ noAdsActive: active });
            } catch(e) {}
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        cfg.userContentController.addUserScript(syncScript)
        cfg.userContentController.add(WeakAdShieldHandler(self), name: "adShield")

        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "ShadowStreamAdShield",
            encodedContentRuleList: Self.ruleListJSON
        ) { [weak self] ruleList, _ in
            DispatchQueue.main.async {
                guard let self = self, let list = ruleList else { return }
                self.compiledRuleList = list
                if self.noAdsActive {
                    cfg.userContentController.add(list)
                }
            }
        }

        let wv = WKWebView(frame: UIScreen.main.bounds, configuration: cfg)
        wv.navigationDelegate = self
        wv.uiDelegate = self
        wv.allowsBackForwardNavigationGestures = true
        wv.isOpaque = false
        wv.backgroundColor = UIColor(red: 11/255, green: 15/255, blue: 25/255, alpha: 1.0)
        wv.scrollView.backgroundColor = wv.backgroundColor
        wv.scrollView.bounces = true

        let url = URL(string: "https://ssmoviestvs.site")!
        wv.load(URLRequest(url: url))

        let win = UIWindow(frame: UIScreen.main.bounds)
        win.backgroundColor = wv.backgroundColor
        let vc = UIViewController()
        vc.view = wv
        win.rootViewController = vc
        win.makeKeyAndVisible()

        self.window = win
        self.webView = wv
        return true
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "adShield",
              let body = message.body as? [String: Any],
              let active = body["noAdsActive"] as? Bool else { return }
        noAdsActive = active
        if let list = compiledRuleList {
            userContentController.remove(list)
            if active {
                userContentController.add(list)
            }
        }
    }

    func webView(_ webView: WKWebView,
                 decidePolicyFor navigationAction: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        guard let url = navigationAction.request.url else {
            decisionHandler(.cancel)
            return
        }
        let scheme = (url.scheme ?? "").lowercased()
        if scheme == "about" || scheme == "blob" || scheme == "data" {
            decisionHandler(.allow)
            return
        }
        if scheme == "vlc" || scheme == "vlc-x-callback" {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            decisionHandler(.cancel)
            return
        }
        guard scheme == "http" || scheme == "https" else {
            decisionHandler(.cancel)
            return
        }

        if !noAdsActive {
            decisionHandler(.allow)
            return
        }

        let host = (url.host ?? "").lowercased()
        if Self.isAdHostOrUrl(url, host: host) {
            decisionHandler(.cancel)
            return
        }

        let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
        if isMainFrame {
            decisionHandler(Self.firstPartyHosts.contains { Self.isHost(host, matching: $0) } ? .allow : .cancel)
        } else {
            let allowedSub = Self.firstPartyHosts.contains { Self.isHost(host, matching: $0) }
                || Self.embedAllowHosts.contains { Self.isHost(host, matching: $0) }
            decisionHandler(allowedSub ? .allow : .cancel)
        }
    }

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil,
           let url = navigationAction.request.url,
           let host = url.host?.lowercased() {
            if Self.firstPartyHosts.contains(where: { Self.isHost(host, matching: $0) }) {
                webView.load(navigationAction.request)
            } else if !noAdsActive, !Self.isAdHostOrUrl(url, host: host),
                      let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https") {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
        return nil
    }
}
