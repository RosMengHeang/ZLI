package dev.zli.remote.previewtunnel

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class PreviewTunnelModule : Module() {
  private var listener: SocksListener? = null

  private fun ensureListener(): SocksListener {
    listener?.let { return it }
    val created = SocksListener(
      onOpen = { streamId, host, port ->
        sendEvent("onTunnelOpen", mapOf("streamId" to streamId, "host" to host, "port" to port))
      },
      onData = { streamId, base64 ->
        sendEvent("onTunnelData", mapOf("streamId" to streamId, "data" to base64))
      },
      onClose = { streamId ->
        sendEvent("onTunnelClose", mapOf("streamId" to streamId))
      },
    )
    listener = created
    return created
  }

  override fun definition() = ModuleDefinition {
    Name("ZliPreviewTunnel")

    Events("onTunnelOpen", "onTunnelData", "onTunnelClose")

    AsyncFunction("startListener") {
      val port = ensureListener().start()
      mapOf("port" to port)
    }

    AsyncFunction("stopListener") {
      listener?.stop()
    }

    Function("openResult") { streamId: String, ok: Boolean, _: String? ->
      listener?.openResult(streamId, ok)
    }

    Function("writeData") { streamId: String, base64Data: String ->
      listener?.writeData(streamId, base64Data)
    }

    Function("closeStream") { streamId: String ->
      listener?.closeStream(streamId)
    }

    OnDestroy {
      listener?.stop()
      listener = null
    }

    View(ZliTunnelWebView::class) {
      Events("onNavigationStateChange", "onLoadError")

      Prop("url") { view: ZliTunnelWebView, url: String ->
        view.setTargetUrl(url)
      }

      Prop("socksPort") { view: ZliTunnelWebView, port: Int ->
        view.setSocksPort(port)
      }

      Prop("navCommand") { view: ZliTunnelWebView, command: Map<String, Any>? ->
        val id = (command?.get("id") as? Number)?.toInt() ?: return@Prop
        val action = command["action"] as? String ?: return@Prop
        view.applyNavCommand(id, action)
      }
    }
  }
}
