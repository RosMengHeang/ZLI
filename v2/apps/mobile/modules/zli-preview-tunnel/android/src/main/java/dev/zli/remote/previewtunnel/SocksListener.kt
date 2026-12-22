package dev.zli.remote.previewtunnel

import android.util.Base64
import java.io.DataInputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

internal class SocksListener(
  private val onOpen: (streamId: String, host: String, port: Int) -> Unit,
  private val onData: (streamId: String, base64: String) -> Unit,
  private val onClose: (streamId: String) -> Unit,
) {
  private val executor = Executors.newCachedThreadPool()
  private val streams = ConcurrentHashMap<String, StreamEntry>()
  private val running = AtomicBoolean(false)
  private var serverSocket: ServerSocket? = null

  private data class StreamEntry(
    val socket: Socket,
    val output: OutputStream,
    val writer: ExecutorService = Executors.newSingleThreadExecutor(),
    val ready: AtomicBoolean = AtomicBoolean(false),
  )

  @Synchronized
  fun start(): Int {
    serverSocket?.let { if (!it.isClosed) return it.localPort }
    val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
    serverSocket = socket
    running.set(true)
    executor.execute { acceptLoop(socket) }
    return socket.localPort
  }

  @Synchronized
  fun stop() {
    running.set(false)
    try {
      serverSocket?.close()
    } catch (_: Exception) {
    }
    serverSocket = null
    for ((id, entry) in streams) {
      streams.remove(id)
      runCatching { entry.socket.close() }
    }
  }

  fun openResult(streamId: String, ok: Boolean) {
    val entry = streams[streamId] ?: return
    entry.writer.execute {
      try {
        if (!ok) {
          entry.output.write(byteArrayOf(0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0))
          entry.output.flush()
          closeStream(streamId)
          return@execute
        }
        entry.output.write(byteArrayOf(0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 0))
        entry.output.flush()
        entry.ready.set(true)
        executor.execute { pumpFromClient(streamId, entry.socket) }
      } catch (_: Exception) {
        closeStream(streamId)
        onClose(streamId)
      }
    }
  }

  fun writeData(streamId: String, base64: String) {
    val entry = streams[streamId] ?: return
    val bytes = Base64.decode(base64, Base64.DEFAULT)
    if (bytes.isEmpty()) return
    entry.writer.execute {
      try {
        entry.output.write(bytes)
        entry.output.flush()
      } catch (_: Exception) {
        closeStream(streamId)
        onClose(streamId)
      }
    }
  }

  fun closeStream(streamId: String) {
    val entry = streams.remove(streamId) ?: return
    runCatching { entry.socket.close() }
    entry.writer.shutdownNow()
  }

  private fun acceptLoop(server: ServerSocket) {
    while (running.get() && !server.isClosed) {
      val client = try {
        server.accept()
      } catch (_: Exception) {
        break
      }
      executor.execute { handleSocksHandshake(client) }
    }
  }

  private fun handleSocksHandshake(client: Socket) {
    try {
      client.tcpNoDelay = true
      val input = DataInputStream(client.getInputStream())
      val output = client.getOutputStream()

      val version = input.readUnsignedByte()
      if (version != 0x05) {
        client.close()
        return
      }
      val nMethods = input.readUnsignedByte()
      val methods = ByteArray(nMethods)
      input.readFully(methods)
      // Reply: SOCKS5, no authentication required.
      output.write(byteArrayOf(0x05, 0x00))
      output.flush()

      val reqVer = input.readUnsignedByte()
      val cmd = input.readUnsignedByte()
      input.readUnsignedByte() // RSV
      val atyp = input.readUnsignedByte()
      if (reqVer != 0x05 || cmd != 0x01) {
        output.write(byteArrayOf(0x05, 0x07, 0x00, 0x01, 0, 0, 0, 0, 0, 0))
        output.flush()
        client.close()
        return
      }

      val host = when (atyp) {
        0x01 -> {
          val addr = ByteArray(4)
          input.readFully(addr)
          InetAddress.getByAddress(addr).hostAddress ?: "127.0.0.1"
        }
        0x03 -> {
          val len = input.readUnsignedByte()
          val name = ByteArray(len)
          input.readFully(name)
          String(name, Charsets.UTF_8)
        }
        0x04 -> {
          val addr = ByteArray(16)
          input.readFully(addr)
          InetAddress.getByAddress(addr).hostAddress ?: "::1"
        }
        else -> {
          client.close()
          return
        }
      }
      val port = input.readUnsignedShort()
      val streamId = UUID.randomUUID().toString()
      streams[streamId] = StreamEntry(client, output)
      onOpen(streamId, host, port)
    } catch (_: Exception) {
      runCatching { client.close() }
    }
  }

  private fun pumpFromClient(streamId: String, socket: Socket) {
    val buffer = ByteArray(32 * 1024)
    try {
      val input = socket.getInputStream()
      while (running.get() && !socket.isClosed) {
        val read = input.read(buffer)
        if (read <= 0) break
        val encoded = Base64.encodeToString(buffer, 0, read, Base64.NO_WRAP)
        onData(streamId, encoded)
      }
    } catch (_: Exception) {
    } finally {
      closeStream(streamId)
      onClose(streamId)
    }
  }
}
