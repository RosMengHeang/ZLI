import Foundation
import Network

/// Stand-in 9-char hostname matching the byte length of "localhost" so real iPhones route WKWebView
/// traffic through the local SOCKS5 proxy without altering HTTP Content-Length framing.
internal let kZliStandInHost = "zlil.test"
private let kStandInBytes = Data(kZliStandInHost.utf8)
private let kLocalhostBytes = Data("localhost".utf8)

internal func replaceSameLength(_ data: Data, target: Data, replacement: Data) -> Data {
  guard target.count == replacement.count, data.count >= target.count else { return data }
  var out = data
  var searchStart = out.startIndex
  while let range = out.range(of: target, in: searchStart..<out.endIndex) {
    out.replaceSubrange(range, with: replacement)
    searchStart = range.upperBound
  }
  return out
}

internal final class SocksListener {
  private let queue = DispatchQueue(label: "dev.zli.remote.previewtunnel.socks", qos: .userInitiated)
  private var listener: NWListener?
  private var connections: [String: NWConnection] = [:]
  private var rewriteStreams: Set<String> = []

  private let onOpen: (String, String, Int) -> Void
  private let onData: (String, String) -> Void
  private let onClose: (String) -> Void

  init(
    onOpen: @escaping (String, String, Int) -> Void,
    onData: @escaping (String, String) -> Void,
    onClose: @escaping (String) -> Void
  ) {
    self.onOpen = onOpen
    self.onData = onData
    self.onClose = onClose
  }

  func start(completion: @escaping (Result<Int, Error>) -> Void) {
    queue.async {
      if let existing = self.listener, existing.state == .ready, let port = existing.port {
        completion(.success(Int(port.rawValue)))
        return
      }
      self.listener?.cancel()
      do {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let nwListener = try NWListener(using: params)
        var resolved = false
        nwListener.stateUpdateHandler = { state in
          switch state {
          case .ready:
            if !resolved, let port = nwListener.port {
              resolved = true
              completion(.success(Int(port.rawValue)))
            }
          case .failed(let error):
            if !resolved {
              resolved = true
              completion(.failure(error))
            }
          default:
            break
          }
        }
        nwListener.newConnectionHandler = { [weak self] conn in
          self?.handleConnection(conn)
        }
        self.listener = nwListener
        nwListener.start(queue: self.queue)
      } catch {
        completion(.failure(error))
      }
    }
  }

  func stop() {
    queue.async {
      self.listener?.cancel()
      self.listener = nil
      for (_, conn) in self.connections {
        conn.cancel()
      }
      self.connections.removeAll()
      self.rewriteStreams.removeAll()
    }
  }

  func openResult(streamId: String, ok: Bool) {
    queue.async {
      guard let conn = self.connections[streamId] else { return }
      if !ok {
        let reply = Data([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        conn.send(content: reply, completion: .contentProcessed { _ in
          self.closeStream(streamId: streamId)
        })
        return
      }
      let reply = Data([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0])
      conn.send(content: reply, completion: .contentProcessed { [weak self] error in
        if error != nil {
          self?.closeStream(streamId: streamId)
          self?.onClose(streamId)
          return
        }
        self?.pumpFromClient(streamId: streamId, conn: conn)
      })
    }
  }

  func writeData(streamId: String, base64: String) {
    guard let raw = Data(base64Encoded: base64), !raw.isEmpty else { return }
    queue.async {
      guard let conn = self.connections[streamId] else { return }
      let payload = self.rewriteStreams.contains(streamId)
        ? replaceSameLength(raw, target: kLocalhostBytes, replacement: kStandInBytes)
        : raw
      conn.send(content: payload, completion: .contentProcessed { [weak self] error in
        if error != nil {
          self?.closeStream(streamId: streamId)
          self?.onClose(streamId)
        }
      })
    }
  }

  func closeStream(streamId: String) {
    queue.async {
      self.rewriteStreams.remove(streamId)
      guard let conn = self.connections.removeValue(forKey: streamId) else { return }
      conn.cancel()
    }
  }

  private func handleConnection(_ conn: NWConnection) {
    conn.start(queue: queue)
    // Read SOCKS5 greeting: VER, NMETHODS
    conn.receive(minimumIncompleteLength: 2, maximumLength: 2) { [weak self] data, _, _, error in
      guard let self, let data, data.count == 2, error == nil, data[0] == 0x05 else {
        conn.cancel()
        return
      }
      let nMethods = Int(data[1])
      conn.receive(minimumIncompleteLength: nMethods, maximumLength: nMethods) { _, _, _, err in
        guard err == nil else {
          conn.cancel()
          return
        }
        conn.send(content: Data([0x05, 0x00]), completion: .contentProcessed { sendErr in
          guard sendErr == nil else {
            conn.cancel()
            return
          }
          self.readConnectHeader(conn)
        })
      }
    }
  }

  private func readConnectHeader(_ conn: NWConnection) {
    conn.receive(minimumIncompleteLength: 4, maximumLength: 4) { [weak self] data, _, _, error in
      guard let self, let data, data.count == 4, error == nil, data[0] == 0x05, data[1] == 0x01 else {
        conn.cancel()
        return
      }
      let atyp = data[3]
      switch atyp {
      case 0x01:
        self.readAddressAndPort(conn, length: 4, isDomain: false)
      case 0x04:
        self.readAddressAndPort(conn, length: 16, isDomain: false)
      case 0x03:
        conn.receive(minimumIncompleteLength: 1, maximumLength: 1) { lenData, _, _, err in
          guard let lenData, lenData.count == 1, err == nil else {
            conn.cancel()
            return
          }
          self.readAddressAndPort(conn, length: Int(lenData[0]), isDomain: true)
        }
      default:
        conn.cancel()
      }
    }
  }

  private func readAddressAndPort(_ conn: NWConnection, length: Int, isDomain: Bool) {
    let total = length + 2
    conn.receive(minimumIncompleteLength: total, maximumLength: total) { [weak self] data, _, _, error in
      guard let self, let data, data.count == total, error == nil else {
        conn.cancel()
        return
      }
      let hostBytes = data.prefix(length)
      let host = isDomain ? (String(data: hostBytes, encoding: .utf8) ?? "localhost") : "127.0.0.1"
      let portOffset = data.startIndex + length
      let port = (Int(data[portOffset]) << 8) | Int(data[portOffset + 1])
      let streamId = UUID().uuidString
      self.connections[streamId] = conn
      if host.lowercased() == kZliStandInHost {
        self.rewriteStreams.insert(streamId)
      }
      self.onOpen(streamId, "localhost", port)
    }
  }

  private func pumpFromClient(streamId: String, conn: NWConnection) {
    conn.receive(minimumIncompleteLength: 1, maximumLength: 32 * 1024) { [weak self] data, _, isComplete, error in
      guard let self else { return }
      if let data, !data.isEmpty {
        // Only rewrite plain HTTP bytes; TLS ClientHello starts with 0x16 and passes through untouched.
        let isTls = data.first == 0x16
        let payload = (!isTls && self.rewriteStreams.contains(streamId))
          ? replaceSameLength(data, target: kStandInBytes, replacement: kLocalhostBytes)
          : data
        self.onData(streamId, payload.base64EncodedString())
      }
      if isComplete || error != nil {
        self.closeStream(streamId: streamId)
        self.onClose(streamId)
        return
      }
      self.pumpFromClient(streamId: streamId, conn: conn)
    }
  }
}
