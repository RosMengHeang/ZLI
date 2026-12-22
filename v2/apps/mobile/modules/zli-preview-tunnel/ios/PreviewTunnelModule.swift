import ExpoModulesCore

public final class PreviewTunnelModule: Module {
  private var listener: SocksListener?

  private func ensureListener() -> SocksListener {
    if let existing = listener { return existing }
    let created = SocksListener(
      onOpen: { [weak self] streamId, host, port in
        self?.sendEvent("onTunnelOpen", ["streamId": streamId, "host": host, "port": port])
      },
      onData: { [weak self] streamId, base64 in
        self?.sendEvent("onTunnelData", ["streamId": streamId, "data": base64])
      },
      onClose: { [weak self] streamId in
        self?.sendEvent("onTunnelClose", ["streamId": streamId])
      }
    )
    listener = created
    return created
  }

  public func definition() -> ModuleDefinition {
    Name("ZliPreviewTunnel")

    Events("onTunnelOpen", "onTunnelData", "onTunnelClose")

    AsyncFunction("startListener") { (promise: Promise) in
      self.ensureListener().start { result in
        switch result {
        case .success(let port):
          promise.resolve(["port": port])
        case .failure(let error):
          promise.reject("E_SOCKS_START", error.localizedDescription)
        }
      }
    }

    AsyncFunction("stopListener") {
      self.listener?.stop()
    }

    Function("openResult") { (streamId: String, ok: Bool, _: String?) in
      self.listener?.openResult(streamId: streamId, ok: ok)
    }

    Function("writeData") { (streamId: String, base64Data: String) in
      self.listener?.writeData(streamId: streamId, base64: base64Data)
    }

    Function("closeStream") { (streamId: String) in
      self.listener?.closeStream(streamId: streamId)
    }

    OnDestroy {
      self.listener?.stop()
      self.listener = nil
    }

    View(ZliTunnelWebView.self) {
      Events("onNavigationStateChange", "onLoadError")

      Prop("url") { (view: ZliTunnelWebView, url: String) in
        view.setTargetUrl(url)
      }

      Prop("socksPort") { (view: ZliTunnelWebView, port: Int) in
        view.setSocksPort(port)
      }

      Prop("navCommand") { (view: ZliTunnelWebView, command: [String: Any]?) in
        guard let id = command?["id"] as? Int, let action = command?["action"] as? String else { return }
        view.applyNavCommand(id: id, action: action)
      }
    }
  }
}
