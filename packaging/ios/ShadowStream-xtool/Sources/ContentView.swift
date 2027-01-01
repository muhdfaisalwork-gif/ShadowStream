import SwiftUI
import WebKit

private final class WeakAdShieldScriptHandler: NSObject, WKScriptMessageHandler {
    weak var target: WKScriptMessageHandler?
    init(_ target: WKScriptMessageHandler) {
        self.target = target
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        target?.userContentController(userContentController, didReceive: message)
    }
}

private enum ShadowStreamAdShieldPolicy {
    static let firstPartyHosts = [
        "ssmoviestvs.site", "localhost", "127.0.0.1", "streamapp.pages.dev", "shadowstream.pages.dev"
    ]

    static let embedAllowHosts = [
        "vidstuck.cc", "vidy.st", "donkey.to",
        "vidsrc.to", "vidsrc.me", "vidsrc.rip", "vidsrc.sh", "vidsrc.pm", "vidsrc.net", "vidsrc.xyz", "vidsrc.in",
        "2embed.cc", "2embed.skin", "2embed.org", "2embed.to",
        "nontongo.win", "vidlink.pro", "vidlink.org", "multiembed.mov", "superembed.stream",
        "embed.su", "moviesapi.club", "autoembed.co", "autoembed.cc",
        "archive.org", "cloudflarestream.com", "r2.cloudflarestorage.com",
        "youtube.com", "youtube-nocookie.com",
        "dailymotion.com", "geo.dailymotion.com",
        "imdb.su", "player.imdb.su", "stellarconductornexus.com"
    ]

    static let adDomains = [
        "popads.net", "popcash.net", "exoclick.com", "juicyads.com", "propellerads.com",
        "adsterra.com", "monetag.com", "clickadu.com", "hilltopads.com", "admaven.com",
        "ad-maven.com", "histats.com", "googletagmanager.com", "google-analytics.com",
        "lotame.com", "crwdcntrl.net", "adplox.com", "soycdn.lol", "rtmark.net",
        "bet365.com", "1xbet.com", "betwinner.com", "melbet.com", "mostbet.com", "megapari.com"
    ]

    static let ruleListJSON: String = """
    [
      {
        "trigger": {
          "url-filter": ".*",
          "if-domain": [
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

    static func isHost(_ host: String, matching domain: String) -> Bool {
        let h = host.lowercased()
        let d = domain.lowercased()
        return h == d || h.hasSuffix("." + d)
    }

    static func isFirstParty(_ host: String) -> Bool {
        firstPartyHosts.contains { isHost(host, matching: $0) }
    }

    static func isAllowedEmbed(_ host: String) -> Bool {
        embedAllowHosts.contains { isHost(host, matching: $0) }
    }

    static func isAdHostOrUrl(_ url: URL, host: String) -> Bool {
        let h = host.lowercased()
        if h.hasSuffix(".cfd") || h.hasSuffix(".qpon") || h.hasSuffix(".cyou") {
            return true
        }
        if adDomains.contains(where: { isHost(h, matching: $0) }) {
            return true
        }
        let full = url.absoluteString.lowercased()
        return full.contains("zoneid=") || full.contains("bannerid=") || full.contains("popunder")
            || full.contains("/vidstuck.js") || full.contains("/__ads/") || full.contains("/scripts/vidy.js")
    }

    @MainActor
    static func installRuleListIfNeeded(on controller: WKUserContentController, enabled: Bool, completion: @escaping @MainActor (WKContentRuleList?) -> Void) {
        WKContentRuleListStore.default().compileContentRuleList(
            forIdentifier: "ShadowStreamAdShield",
            encodedContentRuleList: ruleListJSON
        ) { @MainActor ruleList, _ in
            if let list = ruleList {
                controller.remove(list)
                if enabled {
                    controller.add(list)
                }
            }
            completion(ruleList)
        }
    }
}

#if os(iOS)
import UIKit

public struct WebViewContainer: UIViewRepresentable {
    let url: URL
    @Binding var canGoBack: Bool
    @Binding var canGoForward: Bool
    @Binding var isLoading: Bool

    public func makeUIView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        config.allowsInlineMediaPlayback = true
        config.mediaTypesRequiringUserActionForPlayback = []
        config.allowsPictureInPictureMediaPlayback = true

        let syncScript = WKUserScript(
            source: """
            try {
              try { window.localStorage && window.localStorage.removeItem('no_ads_mode'); } catch(_e) {}
              var v = window.localStorage ? window.localStorage.getItem('no_ads_mode_v3') : null;
              var active = (v === null) ? false : (v === 'true' || v === '1');
              window.webkit.messageHandlers.adShield.postMessage({ noAdsActive: active });
            } catch(e) {}
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(syncScript)
        config.userContentController.add(WeakAdShieldScriptHandler(context.coordinator), name: "adShield")
        ShadowStreamAdShieldPolicy.installRuleListIfNeeded(on: config.userContentController, enabled: context.coordinator.noAdsActive) { list in
            context.coordinator.compiledRuleList = list
        }

        // Dark background styling
        let webView = WKWebView(frame: .zero, configuration: config)
        context.coordinator.webView = webView
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = UIColor(red: 11/255, green: 15/255, blue: 25/255, alpha: 1.0)
        webView.scrollView.backgroundColor = webView.backgroundColor
        webView.scrollView.bounces = true
        webView.scrollView.contentInsetAdjustmentBehavior = .never

        let request = URLRequest(url: url, cachePolicy: .useProtocolCachePolicy, timeoutInterval: 30)
        webView.load(request)
        return webView
    }

    public func updateUIView(_ uiView: WKWebView, context: Context) {}

    public static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "adShield")
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    public class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: WebViewContainer
        var noAdsActive = false
        var compiledRuleList: WKContentRuleList?
        weak var webView: WKWebView?

        init(_ parent: WebViewContainer) {
            self.parent = parent
        }

        public func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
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

        public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            parent.isLoading = true
        }

        public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            parent.isLoading = false
            parent.canGoBack = webView.canGoBack
            parent.canGoForward = webView.canGoForward
        }

        public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.isLoading = false
        }

        public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.isLoading = false
        }

        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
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
            if ShadowStreamAdShieldPolicy.isAdHostOrUrl(url, host: host) {
                decisionHandler(.cancel)
                return
            }

            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            if isMainFrame {
                decisionHandler(ShadowStreamAdShieldPolicy.isFirstParty(host) ? .allow : .cancel)
            } else {
                let allowedSub = ShadowStreamAdShieldPolicy.isFirstParty(host) || ShadowStreamAdShieldPolicy.isAllowedEmbed(host)
                decisionHandler(allowedSub ? .allow : .cancel)
            }
        }

        // Block 3rd-party popup windows while allowing first-party target="_blank" links
        public func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if navigationAction.targetFrame == nil,
               let url = navigationAction.request.url,
               let host = url.host?.lowercased() {
                if ShadowStreamAdShieldPolicy.isFirstParty(host) {
                    webView.load(navigationAction.request)
                } else if !noAdsActive, !ShadowStreamAdShieldPolicy.isAdHostOrUrl(url, host: host),
                          let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https") {
                    UIApplication.shared.open(url, options: [:], completionHandler: nil)
                }
            }
            return nil
        }
    }
}
#elseif os(macOS)
import AppKit

public struct WebViewContainer: NSViewRepresentable {
    let url: URL
    @Binding var canGoBack: Bool
    @Binding var canGoForward: Bool
    @Binding var isLoading: Bool

    public func makeNSView(context: Context) -> WKWebView {
        let config = WKWebViewConfiguration()
        let syncScript = WKUserScript(
            source: """
            try {
              try { window.localStorage && window.localStorage.removeItem('no_ads_mode'); } catch(_e) {}
              var v = window.localStorage ? window.localStorage.getItem('no_ads_mode_v3') : null;
              var active = (v === null) ? false : (v === 'true' || v === '1');
              window.webkit.messageHandlers.adShield.postMessage({ noAdsActive: active });
            } catch(e) {}
            """,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        )
        config.userContentController.addUserScript(syncScript)
        config.userContentController.add(WeakAdShieldScriptHandler(context.coordinator), name: "adShield")
        ShadowStreamAdShieldPolicy.installRuleListIfNeeded(on: config.userContentController, enabled: context.coordinator.noAdsActive) { list in
            context.coordinator.compiledRuleList = list
        }

        let webView = WKWebView(frame: .zero, configuration: config)
        context.coordinator.webView = webView
        webView.navigationDelegate = context.coordinator
        webView.uiDelegate = context.coordinator
        webView.allowsBackForwardNavigationGestures = true

        let request = URLRequest(url: url)
        webView.load(request)
        return webView
    }

    public func updateNSView(_ nsView: WKWebView, context: Context) {}

    public static func dismantleNSView(_ nsView: WKWebView, coordinator: Coordinator) {
        nsView.configuration.userContentController.removeScriptMessageHandler(forName: "adShield")
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(self)
    }

    public class Coordinator: NSObject, WKNavigationDelegate, WKUIDelegate, WKScriptMessageHandler {
        var parent: WebViewContainer
        var noAdsActive = false
        var compiledRuleList: WKContentRuleList?
        weak var webView: WKWebView?

        init(_ parent: WebViewContainer) {
            self.parent = parent
        }

        public func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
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

        public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
            parent.isLoading = true
        }

        public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            parent.isLoading = false
            parent.canGoBack = webView.canGoBack
            parent.canGoForward = webView.canGoForward
        }

        public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
            parent.isLoading = false
        }

        public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
            parent.isLoading = false
        }

        public func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
        ) {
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
                NSWorkspace.shared.open(url)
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
            if ShadowStreamAdShieldPolicy.isAdHostOrUrl(url, host: host) {
                decisionHandler(.cancel)
                return
            }

            let isMainFrame = navigationAction.targetFrame?.isMainFrame ?? true
            if isMainFrame {
                decisionHandler(ShadowStreamAdShieldPolicy.isFirstParty(host) ? .allow : .cancel)
            } else {
                let allowedSub = ShadowStreamAdShieldPolicy.isFirstParty(host) || ShadowStreamAdShieldPolicy.isAllowedEmbed(host)
                decisionHandler(allowedSub ? .allow : .cancel)
            }
        }

        public func webView(
            _ webView: WKWebView,
            createWebViewWith configuration: WKWebViewConfiguration,
            for navigationAction: WKNavigationAction,
            windowFeatures: WKWindowFeatures
        ) -> WKWebView? {
            if navigationAction.targetFrame == nil,
               let url = navigationAction.request.url,
               let host = url.host?.lowercased() {
                if ShadowStreamAdShieldPolicy.isFirstParty(host) {
                    webView.load(navigationAction.request)
                } else if !noAdsActive, !ShadowStreamAdShieldPolicy.isAdHostOrUrl(url, host: host),
                          let scheme = url.scheme?.lowercased(), (scheme == "http" || scheme == "https") {
                    NSWorkspace.shared.open(url)
                }
            }
            return nil
        }
    }
}
#endif

public struct ContentView: View {
    private let appURL = URL(string: "https://ssmoviestvs.site")!
    @State private var canGoBack = false
    @State private var canGoForward = false
    @State private var isLoading = false

    public init() {}

    public var body: some View {
        ZStack {
            Color(red: 11/255, green: 15/255, blue: 25/255)
                .ignoresSafeArea()

            WebViewContainer(
                url: appURL,
                canGoBack: $canGoBack,
                canGoForward: $canGoForward,
                isLoading: $isLoading
            )
            .ignoresSafeArea(.all, edges: .bottom)

            if isLoading {
                VStack {
                    ProgressView()
                        .progressViewStyle(CircularProgressViewStyle(tint: .cyan))
                        .scaleEffect(1.2)
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity)
                .background(Color(red: 11/255, green: 15/255, blue: 25/255).opacity(0.45))
                .allowsHitTesting(false)
            }
        }
        #if os(iOS)
        .statusBar(hidden: false)
        #endif
    }
}
