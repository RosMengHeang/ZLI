package dev.zli.remote.previewtunnel

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.ProxyConfig
import androidx.webkit.ProxyController
import androidx.webkit.WebViewFeature
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

@SuppressLint("ViewConstructor", "SetJavaScriptEnabled")
class ZliTunnelWebView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onNavigationStateChange by EventDispatcher()
  private val onLoadError by EventDispatcher()

  private var currentUrl: String = ""
  private var socksPort: Int = 0
  private var lastNavId: Int = 0
  private var proxyApplied: Boolean = false

  private val webView = WebView(context).apply {
    layoutParams = LayoutParams(LayoutParams.MATCH_PARENT, LayoutParams.MATCH_PARENT)
    settings.javaScriptEnabled = true
    settings.domStorageEnabled = true
    settings.mixedContentMode = android.webkit.WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE
    webViewClient = object : WebViewClient() {
      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        emitNav(view, loading = true, url = url)
      }

      override fun onPageFinished(view: WebView, url: String?) {
        emitNav(view, loading = false, url = url)
      }

      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (!request.isForMainFrame) return
        onLoadError(
          mapOf(
            "message" to (error.description?.toString() ?: "Page failed to load"),
            "code" to error.errorCode,
          ),
        )
      }
    }
  }

  init {
    addView(webView)
  }

  override fun onDetachedFromWindow() {
    super.onDetachedFromWindow()
    clearProxy()
    webView.stopLoading()
  }

  fun setTargetUrl(url: String) {
    if (url.isBlank() || url == currentUrl) return
    currentUrl = url
    if (socksPort > 0) loadWithProxy()
  }

  fun setSocksPort(port: Int) {
    if (port <= 0 || port == socksPort) return
    socksPort = port
    if (currentUrl.isNotBlank()) loadWithProxy()
  }

  fun applyNavCommand(id: Int, action: String) {
    if (id <= lastNavId) return
    lastNavId = id
    when (action) {
      "back" -> if (webView.canGoBack()) webView.goBack()
      "forward" -> if (webView.canGoForward()) webView.goForward()
      "reload" -> webView.reload()
    }
  }

  private fun loadWithProxy() {
    if (!WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
      onLoadError(mapOf("message" to "Android WebView on this device does not support proxy overrides."))
      return
    }
    val config = ProxyConfig.Builder()
      .addProxyRule("socks5://127.0.0.1:$socksPort")
      .removeImplicitRules()
      .build()
    ProxyController.getInstance().setProxyOverride(
      config,
      { runnable -> post(runnable) },
      {
        proxyApplied = true
        if (currentUrl.isNotBlank()) webView.loadUrl(currentUrl)
      },
    )
  }

  private fun clearProxy() {
    if (!proxyApplied) return
    proxyApplied = false
    if (WebViewFeature.isFeatureSupported(WebViewFeature.PROXY_OVERRIDE)) {
      ProxyController.getInstance().clearProxyOverride({ runnable -> runnable.run() }, {})
    }
  }

  private fun emitNav(view: WebView, loading: Boolean, url: String?) {
    onNavigationStateChange(
      mapOf(
        "url" to (url ?: view.url ?: currentUrl),
        "title" to (view.title ?: ""),
        "canGoBack" to view.canGoBack(),
        "canGoForward" to view.canGoForward(),
        "loading" to loading,
      ),
    )
  }
}
