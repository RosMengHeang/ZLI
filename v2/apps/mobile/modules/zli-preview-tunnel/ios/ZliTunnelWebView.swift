import ExpoModulesCore
import Network
import WebKit

public final class ZliTunnelWebView: ExpoView, WKNavigationDelegate {
  private let onNavigationStateChange = EventDispatcher()
  private let onLoadError = EventDispatcher()

  private var webView: WKWebView?
  private var currentUrl: String = ""
  private var socksPort: Int = 0
  private var lastNavId: Int = 0

  public required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    webView?.frame = bounds
  }

  func setTargetUrl(_ url: String) {
    guard !url.isEmpty, url != currentUrl else { return }
    currentUrl = url
    loadIfReady()
  }

  func setSocksPort(_ port: Int) {
    guard port > 0, port != socksPort else { return }
    socksPort = port
    rebuildWebView(port: port)
    loadIfReady()
  }

  func applyNavCommand(id: Int, action: String) {
    guard id > lastNavId else { return }
    lastNavId = id
    switch action {
    case "back":
      if webView?.canGoBack == true { webView?.goBack() }
    case "forward":
      if webView?.canGoForward == true { webView?.goForward() }
    case "reload":
      webView?.reload()
    default:
      break
    }
  }

  private func rebuildWebView(port: Int) {
    webView?.removeFromSuperview()
    let config = WKWebViewConfiguration()
    let dataStore = WKWebsiteDataStore.nonPersistent()
    if #available(iOS 17.0, *), let nwPort = NWEndpoint.Port(rawValue: UInt16(port)) {
      let endpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: nwPort)
      dataStore.proxyConfigurations = [ProxyConfiguration(socksv5Proxy: endpoint)]
    }
    config.websiteDataStore = dataStore
    let view = WKWebView(frame: bounds, configuration: config)
    view.navigationDelegate = self
    view.allowsBackForwardNavigationGestures = true
    addSubview(view)
    webView = view
  }

  private func loadIfReady() {
    guard let webView, socksPort > 0, !currentUrl.isEmpty else { return }
    let rewritten = rewriteLoopbackToStandIn(currentUrl)
    guard let url = URL(string: rewritten) else { return }
    webView.load(URLRequest(url: url))
  }

  private func rewriteLoopbackToStandIn(_ raw: String) -> String {
    guard var components = URLComponents(string: raw), let host = components.host?.lowercased() else { return raw }
    if host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "0.0.0.0" {
      components.host = kZliStandInHost
      return components.string ?? raw
    }
    return raw
  }

  private func rewriteStandInToLocalhost(_ raw: String) -> String {
    guard var components = URLComponents(string: raw), components.host?.lowercased() == kZliStandInHost else {
      return raw
    }
    components.host = "localhost"
    return components.string ?? raw
  }

  public func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
    emitNav(webView, loading: true)
  }

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    emitNav(webView, loading: false)
  }

  public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    onLoadError(["message": error.localizedDescription, "code": (error as NSError).code])
  }

  public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    onLoadError(["message": error.localizedDescription, "code": (error as NSError).code])
  }

  private func emitNav(_ webView: WKWebView, loading: Bool) {
    let displayUrl = rewriteStandInToLocalhost(webView.url?.absoluteString ?? currentUrl)
    onNavigationStateChange([
      "url": displayUrl,
      "title": webView.title ?? "",
      "canGoBack": webView.canGoBack,
      "canGoForward": webView.canGoForward,
      "loading": loading,
    ])
  }
}
