import UIKit
import WebKit

@main
class AppDelegate: UIResponder, UIApplicationDelegate, WKNavigationDelegate, WKUIDelegate {
    var window: UIWindow?
    private var webView: WKWebView?

    func application(_ application: UIApplication,
                     didFinishLaunchingWithOptions launchOptions: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {

        let cfg = WKWebViewConfiguration()
        cfg.allowsInlineMediaPlayback = true
        cfg.mediaTypesRequiringUserActionForPlayback = []
        cfg.allowsPictureInPictureMediaPlayback = true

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

    func webView(_ webView: WKWebView,
                 createWebViewWith configuration: WKWebViewConfiguration,
                 for navigationAction: WKNavigationAction,
                 windowFeatures: WKWindowFeatures) -> WKWebView? {
        if navigationAction.targetFrame == nil,
           let url = navigationAction.request.url,
           let host = url.host?.lowercased() {
            if host == "ssmoviestvs.site" || host.hasSuffix(".ssmoviestvs.site") {
                webView.load(navigationAction.request)
            } else if host.hasSuffix("googleadservices.com") || host.hasSuffix("doubleclick.net") ||
                        host.contains("github.com") || host.contains("imdb.com") || host.contains("themoviedb.org") {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
        return nil
    }
}
