import Foundation
import NetworkExtension
import Security
import Darwin

// 本地抓包 VPN 扩展：
//  - 只在系统代理层把 fileservice.apps.sgmlink.com 导向本机 127.0.0.1:8899，其余直连
//  - 本机 8899 端口同时充当 HTTPS MITM 代理（内置 CA 签发的 fileservice 证书）和 CA 下载服务
//  - 拦截 /file/part/upload 的 multipart 请求体，原样落盘到 App Group，交给主 App 解压解析钥匙物料
final class PacketTunnelProvider: NEPacketTunnelProvider {
    private let proxyPort: UInt16 = 8899
    private var listenFD: Int32 = -1
    private var groupDir: URL?
    private var storeDir: URL?
    private let workerQueue = DispatchQueue(label: "buick.capturevpn.accept", attributes: .concurrent)

    // CarPlay refresh loopback mode. RemotePairing listens on the phone's
    // Wi-Fi address, while an on-device app has to reach it through a
    // loopback route. Packets sent to 10.7.0.1 are reflected to that Wi-Fi
    // address; reply packets are translated back to the app-facing address.
    private var loopbackActive = false
    private var loopbackWifiIP = ""
    private let loopbackLocalIP = "10.7.1.1"
    private let loopbackTargetIP = "10.7.0.1"
    private var loopbackLocalBytes: [UInt8] = []
    private var loopbackTargetBytes: [UInt8] = []
    private var loopbackWifiBytes: [UInt8] = []
    private let loopbackQueue = DispatchQueue(label: "buick.capturevpn.loopback")
    private let loopbackStatusKey = "CarPlayLoopbackStatusV1"
    private var loopbackReadBatches = 0
    private var loopbackPacketsSeen = 0
    private var loopbackWrittenPackets = 0
    private var loopbackLastStatusFlush = 0.0

    private var loopbackGroupDefaults: UserDefaults? {
        let group = (Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String)
            ?? "group.com.buick.lacrosse3d.widget"
        return UserDefaults(suiteName: group)
    }

    private func writeLoopbackStatus(_ state: String, extra: [String: Any] = [:]) {
        guard let defaults = loopbackGroupDefaults else { return }
        var status: [String: Any] = [
            "state": state,
            "mode": "loopback",
            "localIP": loopbackLocalIP,
            "targetIP": loopbackTargetIP,
            "timestamp": Date().timeIntervalSince1970,
        ]
        for (key, value) in extra {
            status[key] = value
        }
        defaults.set(status, forKey: loopbackStatusKey)
        defaults.synchronize()
    }

    private func loopbackTrafficExtras() -> [String: Any] {
        [
            "readBatches": loopbackReadBatches,
            "packetsSeen": loopbackPacketsSeen,
            "writtenPackets": loopbackWrittenPackets,
        ]
    }

    private func flushLoopbackTrafficStatusIfNeeded(force: Bool = false) {
        guard loopbackActive else { return }
        let now = Date().timeIntervalSince1970
        guard force || now - loopbackLastStatusFlush >= 0.5 else { return }
        loopbackLastStatusFlush = now
        var extra = loopbackTrafficExtras()
        if !loopbackWifiIP.isEmpty { extra["wifiIP"] = loopbackWifiIP }
        writeLoopbackStatus("ready", extra: extra)
    }

    override func startTunnel(options: [String: NSObject]?, completionHandler: @escaping (Error?) -> Void) {
        let configuration = (protocolConfiguration as? NETunnelProviderProtocol)?.providerConfiguration
        let mode = (options?["mode"] as? String) ?? (configuration?["mode"] as? String) ?? ""
        if mode == "loopback" {
            startLoopbackTunnel(completionHandler)
            return
        }

        setupSharedDir()
        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: "127.0.0.1")

        let ipv4 = NEIPv4Settings(addresses: ["10.66.66.1"], subnetMasks: ["255.255.255.252"])
        ipv4.includedRoutes = [NEIPv4Route(destinationAddress: "10.66.66.0", subnetMask: "255.255.255.252")]
        // 只做代理、不接管流量：必须把默认路由排除在隧道外，否则全部流量会进隧道被丢弃
        ipv4.excludedRoutes = [NEIPv4Route.default()]
        settings.ipv4Settings = ipv4
        settings.dnsSettings = NEDNSSettings(servers: ["223.5.5.5"])

        let proxy = NEProxySettings()
        proxy.httpEnabled = true
        proxy.httpServer = NEProxyServer(address: "127.0.0.1", port: Int(proxyPort))
        proxy.httpsEnabled = true
        proxy.httpsServer = NEProxyServer(address: "127.0.0.1", port: Int(proxyPort))
        proxy.excludeSimpleHostnames = true
        proxy.matchDomains = [
            "fileservice.apps.sgmlink.com",
            "sgmlink.com",
            "sgmsonline.com",
            "sgmsonline.com.cn",
            "shanghaionstar.com",
            "onstar.com",
            "onstar.cn",
            "buick.com",
            "buick.com.cn",
        ]
        settings.proxySettings = proxy

        startLocalProxy()

        setTunnelNetworkSettings(settings, completionHandler: completionHandler)
    }

    override func stopTunnel(with reason: NEProviderStopReason, completionHandler: @escaping () -> Void) {
        let wasLoopback = loopbackActive
        loopbackActive = false
        if wasLoopback {
            var extra = loopbackTrafficExtras()
            extra["reason"] = reason.rawValue
            if !loopbackWifiIP.isEmpty { extra["wifiIP"] = loopbackWifiIP }
            writeLoopbackStatus("stopped", extra: extra)
        }
        if listenFD >= 0 {
            Darwin.close(listenFD)
            listenFD = -1
        }
        completionHandler()
    }

    // MARK: - CarPlay local refresh loopback

    private func startLoopbackTunnel(_ completionHandler: @escaping (Error?) -> Void) {
        loopbackReadBatches = 0
        loopbackPacketsSeen = 0
        loopbackWrittenPackets = 0
        loopbackLastStatusFlush = 0
        guard let wifiIP = wifiIPv4Address(),
              let wifiBytes = ipv4Bytes(wifiIP),
              let localBytes = ipv4Bytes(loopbackLocalIP),
              let targetBytes = ipv4Bytes(loopbackTargetIP) else {
            let error = NSError(
                domain: "CarPlayRefresh",
                code: 1,
                userInfo: [NSLocalizedDescriptionKey: "请先连接 Wi-Fi，再准备 CarPlay 本机刷新"]
            )
            writeLoopbackStatus("error", extra: ["error": "no_wifi"])
            completionHandler(error)
            return
        }
        loopbackWifiIP = wifiIP
        loopbackWifiBytes = wifiBytes
        loopbackLocalBytes = localBytes
        loopbackTargetBytes = targetBytes
        writeLoopbackStatus("starting", extra: ["wifiIP": wifiIP])

        let settings = NEPacketTunnelNetworkSettings(tunnelRemoteAddress: loopbackTargetIP)
        let ipv4 = NEIPv4Settings(addresses: [loopbackLocalIP], subnetMasks: ["255.255.255.255"])
        ipv4.includedRoutes = [
            NEIPv4Route(destinationAddress: loopbackTargetIP, subnetMask: "255.255.255.255")
        ]
        ipv4.excludedRoutes = [NEIPv4Route.default()]
        settings.ipv4Settings = ipv4

        setTunnelNetworkSettings(settings) { [weak self] error in
            guard let self else {
                completionHandler(error)
                return
            }
            if let error {
                self.writeLoopbackStatus("error", extra: [
                    "wifiIP": wifiIP,
                    "error": error.localizedDescription,
                ])
                completionHandler(error)
                return
            }
            self.loopbackActive = true
            self.writeLoopbackStatus("ready", extra: ["wifiIP": wifiIP])
            self.loopbackQueue.async { self.reflectLoopbackPackets() }
            completionHandler(nil)
        }
    }

    private func reflectLoopbackPackets() {
        guard loopbackActive else { return }
        packetFlow.readPackets { [weak self] packets, protocols in
            guard let self, self.loopbackActive else { return }
            var rewrittenPackets: [Data] = []
            var rewrittenProtocols: [NSNumber] = []
            for (index, packet) in packets.enumerated() {
                guard let rewritten = self.rewriteLoopbackPacket(packet) else { continue }
                rewrittenPackets.append(rewritten)
                if index < protocols.count {
                    rewrittenProtocols.append(protocols[index])
                } else {
                    rewrittenProtocols.append(NSNumber(value: Int32(AF_INET)))
                }
            }
            if !rewrittenPackets.isEmpty {
                self.packetFlow.writePackets(rewrittenPackets, withProtocols: rewrittenProtocols)
            }
            let seenCount = packets.count
            let writtenCount = rewrittenPackets.count
            self.loopbackQueue.async {
                self.loopbackReadBatches += 1
                self.loopbackPacketsSeen += seenCount
                self.loopbackWrittenPackets += writtenCount
                self.flushLoopbackTrafficStatusIfNeeded()
                self.reflectLoopbackPackets()
            }
        }
    }

    private func rewriteLoopbackPacket(_ packet: Data) -> Data? {
        guard packet.count >= 20 else { return nil }
        var bytes = [UInt8](packet)
        let version = bytes[0] >> 4
        let headerLength = Int(bytes[0] & 0x0f) * 4
        guard version == 4, headerLength >= 20, bytes.count >= headerLength else { return nil }

        // Drop fragments. The RemotePairing handshake uses small packets, so
        // refusing fragments is safer than translating an incomplete TCP
        // checksum input.
        let fragment = UInt16(bytes[6]) << 8 | UInt16(bytes[7])
        if (fragment & 0x3fff) != 0 { return nil }

        let source = Array(bytes[12..<16])
        let destination = Array(bytes[16..<20])
        let outbound = source == loopbackLocalBytes && destination == loopbackTargetBytes
        let inbound = source == loopbackWifiBytes && destination == loopbackTargetBytes
        guard outbound || inbound else { return nil }

        if outbound {
            bytes.replaceSubrange(12..<16, with: loopbackTargetBytes)
            bytes.replaceSubrange(16..<20, with: loopbackWifiBytes)
        } else {
            bytes.replaceSubrange(12..<16, with: loopbackTargetBytes)
            bytes.replaceSubrange(16..<20, with: loopbackLocalBytes)
        }

        bytes[10] = 0
        bytes[11] = 0
        let ipChecksum = finishChecksum(sumBytes(bytes, 0, headerLength, initial: 0))
        bytes[10] = UInt8(ipChecksum >> 8)
        bytes[11] = UInt8(ipChecksum & 0xff)

        let protocolNumber = bytes[9]
        let transportLength = bytes.count - headerLength
        let checksumOffset: Int
        if protocolNumber == 6 {
            checksumOffset = headerLength + 16
        } else if protocolNumber == 17 {
            checksumOffset = headerLength + 6
        } else {
            return Data(bytes)
        }
        guard checksumOffset + 2 <= bytes.count else { return nil }
        bytes[checksumOffset] = 0
        bytes[checksumOffset + 1] = 0
        var transportSum = sumBytes(bytes, headerLength, bytes.count, initial: 0)
        transportSum += sumAddressWords(Array(bytes[12..<16]))
        transportSum += sumAddressWords(Array(bytes[16..<20]))
        transportSum += UInt32(protocolNumber)
        transportSum += UInt32(transportLength)
        var transportChecksum = finishChecksum(transportSum)
        if protocolNumber == 17 && transportChecksum == 0 {
            transportChecksum = 0xffff
        }
        bytes[checksumOffset] = UInt8(transportChecksum >> 8)
        bytes[checksumOffset + 1] = UInt8(transportChecksum & 0xff)
        return Data(bytes)
    }

    private func sumBytes(_ bytes: [UInt8], _ start: Int, _ end: Int, initial: UInt32) -> UInt32 {
        var sum = initial
        var index = start
        while index + 1 < end {
            sum += UInt32(bytes[index]) << 8 | UInt32(bytes[index + 1])
            index += 2
        }
        if index < end {
            sum += UInt32(bytes[index]) << 8
        }
        return sum
    }

    private func sumAddressWords(_ bytes: [UInt8]) -> UInt32 {
        guard bytes.count == 4 else { return 0 }
        return ((UInt32(bytes[0]) << 8) | UInt32(bytes[1]))
            + ((UInt32(bytes[2]) << 8) | UInt32(bytes[3]))
    }

    private func finishChecksum(_ input: UInt32) -> UInt16 {
        var sum = input
        while (sum >> 16) != 0 {
            sum = (sum & 0xffff) + (sum >> 16)
        }
        return ~UInt16(sum & 0xffff)
    }

    private func ipv4Bytes(_ address: String) -> [UInt8]? {
        var addr = in_addr()
        guard inet_pton(AF_INET, address, &addr) == 1 else { return nil }
        return withUnsafeBytes(of: &addr) { raw in
            Array(raw.prefix(4))
        }
    }

    private func wifiIPv4Address() -> String? {
        var interfaces: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&interfaces) == 0 else { return nil }
        defer { freeifaddrs(interfaces) }
        var candidates: [(name: String, ip: String)] = []
        var cursor = interfaces
        while let current = cursor {
            defer { cursor = current.pointee.ifa_next }
            let flags = Int32(current.pointee.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0,
                  let address = current.pointee.ifa_addr else { continue }
            guard address.pointee.sa_family == sa_family_t(AF_INET) else { continue }
            let name = String(cString: current.pointee.ifa_name)
            let ip = address.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { pointer -> String? in
                var value = pointer.pointee.sin_addr
                var buffer = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
                guard inet_ntop(AF_INET, &value, &buffer, socklen_t(INET_ADDRSTRLEN)) != nil else { return nil }
                return String(cString: buffer)
            }
            if let ip {
                candidates.append((name: name, ip: ip))
            }
        }
        if let en0 = candidates.first(where: { $0.name == "en0" }) {
            return en0.ip
        }
        if let en = candidates.first(where: { $0.name.hasPrefix("en") }) {
            return en.ip
        }
        return nil
    }

    // MARK: - Setup

    private func setupSharedDir() {
        let fm = FileManager.default
        if let caches = fm.urls(for: .cachesDirectory, in: .userDomainMask).first {
            let dir = caches.appendingPathComponent("captures", isDirectory: true)
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            storeDir = dir
            try? fm.removeItem(at: dir.appendingPathComponent("vpn.log"))
        }
        let group = (Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String)
            ?? "group.com.buick.lacrosse3d.widget"
        if let url = fm.containerURL(forSecurityApplicationGroupIdentifier: group) {
            let dir = url.appendingPathComponent("captures", isDirectory: true)
            try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
            groupDir = dir
        }
    }

    @discardableResult
    private func sendAll(_ fd: Int32, _ data: Data) -> Bool {
        guard !data.isEmpty else { return true }
        var ok = true
        data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) in
            guard let base = raw.baseAddress else { ok = false; return }
            var offset = 0
            while offset < data.count {
                let n = send(fd, base + offset, data.count - offset, 0)
                if n > 0 { offset += n; continue }
                if errno == EAGAIN || errno == EWOULDBLOCK { usleep(2000); continue }
                ok = false
                break
            }
        }
        return ok
    }

    private func startLocalProxy() {
        let fd = socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return }
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = proxyPort.bigEndian
        addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

        let bindResult = withUnsafePointer(to: &addr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0, listen(fd, 16) == 0 else {
            Darwin.close(fd)
            return
        }
        listenFD = fd
        workerQueue.async { [weak self] in
            guard let self = self else { return }
            while self.listenFD >= 0 {
                let client = accept(fd, nil, nil)
                if client < 0 { break }
                self.configureSocket(client)
                self.workerQueue.async { self.handleClient(client) }
            }
        }
    }

    private func configureSocket(_ fd: Int32) {
        var timeout = timeval(tv_sec: 30, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var yes: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
        setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
    }

    // MARK: - Certificate / TLS helpers

    private func loadIdentity() -> SecIdentity? {
        guard let url = Bundle.main.url(forResource: "leaf", withExtension: "p12"),
              let data = try? Data(contentsOf: url) else {
            return nil
        }
        let options: [String: Any] = [kSecImportExportPassphrase as String: "buick"]
        var items: CFArray?
        let status = SecPKCS12Import(data as CFData, options as CFDictionary, &items)
        guard status == errSecSuccess,
              let array = items as? [[String: Any]],
              let first = array.first,
              let identity = first[kSecImportItemIdentity as String] else {
            return nil
        }
        return (identity as! SecIdentity)
    }

    private func loadCaDer() -> Data? {
        guard let url = Bundle.main.url(forResource: "ca", withExtension: "der") else { return nil }
        return try? Data(contentsOf: url)
    }

    private func makeSSL(fd: Int32, server: Bool, host: String? = nil) -> SSLContext? {
        guard let ctx = SSLCreateContext(nil, server ? .serverSide : .clientSide, .streamType) else { return nil }
        SSLSetIOFuncs(ctx, sslReadCallback, sslWriteCallback)
        SSLSetConnection(ctx, UnsafeRawPointer(bitPattern: Int(fd)))
        SSLSetProtocolVersionMin(ctx, .tlsProtocol12)
        SSLSetProtocolVersionMax(ctx, .tlsProtocol12)
        if server {
            if let identity = loadIdentity() {
                SSLSetCertificate(ctx, [identity] as CFArray)
            }
        } else if let host = host {
            _ = host.withCString { SSLSetPeerDomainName(ctx, $0, strlen($0)) }
            SSLSetSessionOption(ctx, .breakOnServerAuth, true)
        }
        return ctx
    }

    private func handshake(_ ssl: SSLContext, isClient: Bool) -> OSStatus {
        var attempts = 0
        while attempts < 300 {
            let status = SSLHandshake(ssl)
            if status == errSecSuccess { return errSecSuccess }
            if isClient && status == OSStatus(-9841) {
                // errSSLServerAuthCompleted（iOS SDK 未导出该符号）：跳过上游证书校验
                continue
            }
            if status == errSSLWouldBlock {
                usleep(10000)
                attempts += 1
                continue
            }
            return status
        }
        return errSSLWouldBlock
    }

    private func waitSocketReadable(_ fd: Int32, timeoutMs: Int32) -> Bool {
        guard fd >= 0 else { usleep(10000); return true }
        var pfd = pollfd(fd: fd, events: Int16(POLLIN), revents: 0)
        let rc = Darwin.poll(&pfd, 1, timeoutMs)
        return rc > 0 && (pfd.revents & Int16(POLLIN | POLLHUP | POLLERR)) != 0
    }

    private func sslReadSome(_ ssl: SSLContext, max: Int, maxWaitMs: Int = 25_000) -> Data {
        let size = min(max, 32768)
        var buf = [UInt8](repeating: 0, count: size)
        var connRef: SSLConnectionRef?
        _ = SSLGetConnection(ssl, &connRef)
        let fd = connRef.map { Int32(truncatingIfNeeded: Int(bitPattern: $0)) } ?? -1
        let stepMs: Int32 = 200
        let maxSteps = Swift.max(1, maxWaitMs / Int(stepMs))
        var waited = 0
        while waited < maxSteps {
            var got = 0
            let status = SSLRead(ssl, &buf, size, &got)
            if got > 0 { return Data(buf[0..<got]) }
            if status == errSecSuccess || status == errSSLWouldBlock {
                _ = waitSocketReadable(fd, timeoutMs: stepMs)
                waited += 1
                continue
            }
            return Data()
        }
        return Data()
    }

    private func sslWriteAll(_ ssl: SSLContext, _ data: Data) -> Bool {
        guard !data.isEmpty else { return true }
        var offset = 0
        let total = data.count
        return data.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Bool in
            guard let base = raw.baseAddress else { return false }
            var idle = 0
            while offset < total {
                var written = 0
                let status = SSLWrite(ssl, base + offset, total - offset, &written)
                offset += written
                if status == errSecSuccess { idle = 0; continue }
                if status == errSSLWouldBlock && idle < 300 { idle += 1; usleep(5000); continue }
                return false
            }
            return true
        }
    }

    private func readUntil(_ ssl: SSLContext, buffer: inout Data, marker: Data, max: Int, waitMs: Int = 25_000) -> Data? {
        while true {
            if let range = buffer.range(of: marker) {
                let out = buffer.subdata(in: 0..<range.upperBound)
                buffer.removeSubrange(0..<range.upperBound)
                return out
            }
            if buffer.count > max { return nil }
            let chunk = sslReadSome(ssl, max: 32768, maxWaitMs: waitMs)
            if chunk.isEmpty { return nil }
            buffer.append(chunk)
        }
    }

    private func readExactToFile(_ ssl: SSLContext, buffer: inout Data, count: Int, file: FileHandle) -> Int? {
        var total = 0
        while total < count {
            let stepOk: Bool = autoreleasepool {
                if !buffer.isEmpty {
                    let take = min(buffer.count, count - total)
                    let piece = buffer.subdata(in: 0..<take)
                    buffer.removeSubrange(0..<take)
                    file.write(piece)
                    total += piece.count
                    return true
                }
                let want = min(32768, count - total)
                let chunk = sslReadSome(ssl, max: want)
                if chunk.isEmpty { return false }
                let take = min(chunk.count, count - total)
                let piece = take == chunk.count ? chunk : chunk.subdata(in: 0..<take)
                file.write(piece)
                total += piece.count
                if chunk.count > take {
                    buffer.append(chunk.subdata(in: take..<chunk.count))
                }
                return true
            }
            if !stepOk { return nil }
        }
        return total
    }

    private func readChunkedToFile(_ ssl: SSLContext, buffer: inout Data, file: FileHandle) -> Int? {
        let crlf = Data("\r\n".utf8)
        var total = 0
        while true {
            guard let lineData = readUntil(ssl, buffer: &buffer, marker: crlf, max: 4096),
                  let lineStr = String(data: lineData, encoding: .utf8) else {
                return nil
            }
            let hexPart = lineStr.trimmingCharacters(in: .whitespacesAndNewlines)
                .components(separatedBy: ";").first ?? ""
            guard let chunkSize = Int(hexPart, radix: 16), chunkSize >= 0 else { return nil }
            if chunkSize == 0 {
                _ = readUntil(ssl, buffer: &buffer, marker: crlf, max: 4096)
                return total
            }
            guard let wrote = readExactToFile(ssl, buffer: &buffer, count: chunkSize, file: file) else {
                return nil
            }
            total += wrote
            guard readUntil(ssl, buffer: &buffer, marker: crlf, max: 64) != nil else { return nil }
        }
    }

    private func streamFileToSSL(_ ssl: SSLContext, url: URL) -> Bool {
        guard let fh = FileHandle(forReadingAtPath: url.path) else { return false }
        defer { fh.closeFile() }
        while true {
            let chunk: Data = autoreleasepool { fh.readData(ofLength: 32768) }
            if chunk.isEmpty { return true }
            if !sslWriteAll(ssl, chunk) { return false }
        }
    }

    private func streamFileToFD(_ fd: Int32, url: URL, contentType: String) {
        let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
        guard size > 0, let fh = FileHandle(forReadingAtPath: url.path) else {
            let empty = "HTTP/1.1 200 OK\r\nContent-Type: \(contentType)\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            _ = sendAll(fd, Data(empty.utf8))
            return
        }
        defer { fh.closeFile() }
        let header = "HTTP/1.1 200 OK\r\nContent-Type: \(contentType)\r\nContent-Length: \(size)\r\nConnection: close\r\n\r\n"
        guard sendAll(fd, Data(header.utf8)) else { return }
        while true {
            let chunk: Data = autoreleasepool { fh.readData(ofLength: 32768) }
            if chunk.isEmpty { break }
            if !sendAll(fd, chunk) { break }
        }
    }

    private func readExact(_ ssl: SSLContext, buffer: inout Data, count: Int, to file: FileHandle? = nil) -> Data? {
        var out = Data()
        out.reserveCapacity(min(count, 1 << 20))
        while out.count < count {
            if !buffer.isEmpty {
                let take = min(buffer.count, count - out.count)
                let piece = buffer.subdata(in: 0..<take)
                buffer.removeSubrange(0..<take)
                out.append(piece)
                file?.write(piece)
                continue
            }
            let want = min(32768, count - out.count)
            let chunk = sslReadSome(ssl, max: want)
            if chunk.isEmpty { return nil }
            let take = min(chunk.count, count - out.count)
            let piece = chunk.subdata(in: 0..<take)
            out.append(piece)
            file?.write(piece)
            if chunk.count > take {
                buffer.append(chunk.subdata(in: take..<chunk.count))
            }
        }
        return out
    }

    // MARK: - Client handling

    private func handleClient(_ fd: Int32) {
        defer { Darwin.close(fd) }
        var plain = Data()
        var buf = [UInt8](repeating: 0, count: 8192)
        let marker = Data("\r\n\r\n".utf8)
        while plain.range(of: marker) == nil && plain.count < 65536 {
            let n = recv(fd, &buf, buf.count, 0)
            if n <= 0 { break }
            plain.append(buf, count: n)
        }
        guard let headRange = plain.range(of: marker) else { return }
        let headText = String(data: plain.subdata(in: 0..<headRange.lowerBound), encoding: .utf8) ?? ""
        let firstLine = headText.components(separatedBy: "\r\n").first ?? ""

        if firstLine.hasPrefix("CONNECT ") {
            let target = firstLine.replacingOccurrences(of: "CONNECT ", with: "")
                .components(separatedBy: " ").first ?? ""
            let hostPort = target.split(separator: ":").map(String.init)
            let host = hostPort.first?.lowercased() ?? ""
            let port = UInt16(hostPort.count > 1 ? hostPort[1] : "443") ?? 443
            if host != "fileservice.apps.sgmlink.com" {
                blindTunnel(fd, host: host, port: port)
                return
            }
            let resp = Data("HTTP/1.1 200 Connection Established\r\nProxy-Agent: BuickCapture\r\n\r\n".utf8)
            sendAll(fd, resp)

            guard let serverSSL = makeSSL(fd: fd, server: true) else { return }
            let hs = handshake(serverSSL, isClient: false)
            guard hs == errSecSuccess else {
                SSLClose(serverSSL)
                return
            }
            relayHTTP(serverSSL: serverSSL)
            SSLClose(serverSSL)
            return
        }

        if firstLine.contains("http://"), let urlRange = firstLine.range(of: "http://") {
            forwardPlainHTTP(fd, request: plain, firstLine: firstLine, urlStart: urlRange.lowerBound)
            return
        }

        let reqParts = firstLine.components(separatedBy: " ")
        let reqPath = reqParts.count >= 2 ? reqParts[1] : "/"
        var contentType = "application/x-x509-ca-cert"
        var filename = "buick-ca.crt"
        var payload = loadCaDer() ?? Data()
        var extraHeaders = "Content-Disposition: attachment; filename=\"buick-ca.crt\"\r\nCache-Control: no-store, no-cache, must-revalidate\r\nPragma: no-cache\r\nExpires: 0\r\n"

        if reqPath.hasPrefix("/captures/list") {
            let dir = storeDir ?? groupDir
            let names = ((try? FileManager.default.contentsOfDirectory(atPath: dir?.path ?? "")) ?? [])
                .filter { $0.hasPrefix("upload-") && $0.hasSuffix(".bin") }
            payload = (try? JSONSerialization.data(withJSONObject: names, options: [])) ?? Data("[]".utf8)
            contentType = "application/json"
            extraHeaders = ""
        } else if reqPath.hasPrefix("/captures/clear") {
            let fm = FileManager.default
            for dir in [storeDir, groupDir].compactMap({ $0 }) {
                let names = (try? fm.contentsOfDirectory(atPath: dir.path)) ?? []
                for name in names where name.hasPrefix("upload-") && name.hasSuffix(".bin") {
                    try? fm.removeItem(at: dir.appendingPathComponent(name))
                }
            }
            payload = Data("{\"cleared\":true}".utf8)
            contentType = "application/json"
            extraHeaders = ""
        } else if reqPath.hasPrefix("/captures/") {
            let name = String(reqPath.dropFirst("/captures/".count)).components(separatedBy: "?")[0]
            let safeName = (name as NSString).lastPathComponent
            let dir = storeDir ?? groupDir
            let fileURL = (dir ?? URL(fileURLWithPath: "/nonexistent")).appendingPathComponent(safeName)
            streamFileToFD(fd, url: fileURL, contentType: "application/octet-stream")
            return
        }

        var header = "HTTP/1.1 200 OK\r\nContent-Type: \(contentType)\r\n"
        header += extraHeaders
        header += "Content-Length: \(payload.count)\r\nConnection: close\r\n\r\n"
        var out = Data(header.utf8)
        out.append(payload)
        sendAll(fd, out)
    }

    private func tcpConnect(host: String, port: UInt16) -> Int32? {
        var hints = addrinfo()
        hints.ai_family = AF_UNSPEC
        hints.ai_socktype = SOCK_STREAM
        var res: UnsafeMutablePointer<addrinfo>?
        guard getaddrinfo(host, String(port), &hints, &res) == 0, let first = res else { return nil }
        defer { freeaddrinfo(res) }
        var current: UnsafeMutablePointer<addrinfo>? = first
        while let ai = current {
            let fd = socket(ai.pointee.ai_family, ai.pointee.ai_socktype, ai.pointee.ai_protocol)
            if fd >= 0 {
                configureSocket(fd)
                if connect(fd, ai.pointee.ai_addr, ai.pointee.ai_addrlen) == 0 { return fd }
                Darwin.close(fd)
            }
            current = ai.pointee.ai_next
        }
        return nil
    }

    private func blindTunnel(_ clientFD: Int32, host: String, port: UInt16) {
        guard let up = tcpConnect(host: host, port: port) else {
            _ = sendAll(clientFD, Data("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n".utf8))
            return
        }
        defer { Darwin.close(up) }
        _ = sendAll(clientFD, Data("HTTP/1.1 200 Connection Established\r\n\r\n".utf8))
        let group = DispatchGroup()
        let q = DispatchQueue.global(qos: .utility)
        group.enter()
        q.async { self.pipeBytes(from: clientFD, to: up); group.leave() }
        group.enter()
        q.async { self.pipeBytes(from: up, to: clientFD); group.leave() }
        group.wait()
    }

    private func pipeBytes(from: Int32, to: Int32) {
        var buf = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = recv(from, &buf, buf.count, 0)
            if n <= 0 { break }
            if !sendAll(to, Data(buf[0..<n])) { break }
        }
        shutdown(to, Int32(SHUT_WR))
    }

    private func forwardPlainHTTP(_ fd: Int32, request: Data, firstLine: String, urlStart: String.Index) {
        let methodPart = firstLine.components(separatedBy: " ").first ?? "GET"
        let afterScheme = firstLine[urlStart...].dropFirst("http://".count)
        let urlNoVer = afterScheme.split(separator: " ").first ?? ""
        let hostPart = String(urlNoVer.split(separator: "/").first ?? "")
        let pathTail = urlNoVer.dropFirst(hostPart.count)
        let path = pathTail.isEmpty ? "/" : String(pathTail)
        let hostPort = hostPart.split(separator: ":").map(String.init)
        let host = hostPort.first?.lowercased() ?? ""
        let port = UInt16(hostPort.count > 1 ? hostPort[1] : "80") ?? 80
        guard let up = tcpConnect(host: host, port: port) else { return }
        defer { Darwin.close(up) }

        let marker = Data("\r\n\r\n".utf8)
        let headEnd = request.range(of: marker)?.upperBound ?? request.count
        let head = String(data: request.subdata(in: 0..<headEnd), encoding: .utf8) ?? ""
        let lines = head.components(separatedBy: "\r\n")
        var rebuilt = "\(methodPart) \(path) HTTP/1.1\r\n"
        for line in lines.dropFirst() where !line.isEmpty {
            let lower = line.lowercased()
            if lower.hasPrefix("connection:") || lower.hasPrefix("proxy-connection:") { continue }
            rebuilt += line + "\r\n"
        }
        rebuilt += "Connection: close\r\n\r\n"
        guard sendAll(up, Data(rebuilt.utf8)) else { return }
        let body = request.subdata(in: headEnd..<request.count)
        if !body.isEmpty { sendAll(up, body) }

        var response = Data()
        var buf = [UInt8](repeating: 0, count: 65536)
        while true {
            let n = recv(up, &buf, buf.count, 0)
            if n <= 0 { break }
            response.append(buf, count: n)
            if response.count > (4 << 20) { break }
        }
        sendAll(fd, response)
    }

    private final class Upstream {
        let fd: Int32
        let ssl: SSLContext
        init(fd: Int32, ssl: SSLContext) { self.fd = fd; self.ssl = ssl }
        func close() {
            SSLClose(ssl)
            Darwin.close(fd)
        }
    }

    private func relayHTTP(serverSSL: SSLContext) {
        var clientBuf = Data()
        let headerMarker = Data("\r\n\r\n".utf8)
        // 支持同一 TLS 隧道上的 HTTP/1.1 Keep-Alive 连续请求（iBuick 常先发 init 再在同一连接发 part/upload）
        for reqIndex in 0..<24 {
            let headWaitMs = reqIndex == 0 ? 25_000 : 12_000
            guard let head = readUntil(serverSSL, buffer: &clientBuf, marker: headerMarker, max: 1 << 20, waitMs: headWaitMs) else { return }
            guard let headText = String(data: head, encoding: .utf8) else { return }
            let lines = headText.components(separatedBy: "\r\n").filter { !$0.isEmpty }
            guard let requestLine = lines.first else { return }
            let parts = requestLine.components(separatedBy: " ")
            guard parts.count >= 3 else { return }
            let method = parts[0]
            let path = parts[1]

            var headers: [String: String] = [:]
            for line in lines.dropFirst() {
                if let colon = line.firstIndex(of: ":") {
                    let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
                    let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
                    headers[key] = value
                }
            }
            let contentLength = Int(headers["content-length"] ?? "0") ?? 0
            let isChunked = (headers["transfer-encoding"] ?? "").lowercased().contains("chunked")
            // 放宽捕获范围：fileservice.apps.sgmlink.com 下所有带 body 的 POST/PUT 请求均落盘，避免路径变更漏抓
            let isUpload = (method == "POST" || method == "PUT")
                && (contentLength > 64 || isChunked)

            if (headers["expect"] ?? "").lowercased().contains("100-continue") {
                _ = sslWriteAll(serverSSL, Data("HTTP/1.1 100 Continue\r\n\r\n".utf8))
            }

            var body = Data()
            var savedURL: URL?
            var forwardedLength = contentLength

            if isUpload && (contentLength > 0 || isChunked), let dir = storeDir ?? groupDir {
                let stamp = "\(Int(Date().timeIntervalSince1970 * 1000))-\(UInt32.random(in: 0..<65536))"
                let tmpURL = dir.appendingPathComponent("upload-\(stamp).tmp")
                let finalURL = dir.appendingPathComponent("upload-\(stamp).bin")
                FileManager.default.createFile(atPath: tmpURL.path, contents: nil)
                guard let bodyFile = FileHandle(forWritingAtPath: tmpURL.path) else {
                    return
                }
                let written: Int?
                if isChunked {
                    written = readChunkedToFile(serverSSL, buffer: &clientBuf, file: bodyFile)
                } else {
                    written = readExactToFile(serverSSL, buffer: &clientBuf, count: contentLength, file: bodyFile)
                }
                bodyFile.closeFile()
                guard let savedBytes = written, savedBytes > 0 else {
                    try? FileManager.default.removeItem(at: tmpURL)
                    return
                }
                try? FileManager.default.removeItem(at: finalURL)
                do {
                    try FileManager.default.moveItem(at: tmpURL, to: finalURL)
                } catch {
                    return
                }
                savedURL = finalURL
                forwardedLength = savedBytes
                if let g = groupDir, g.path != dir.path {
                    let dest = g.appendingPathComponent(finalURL.lastPathComponent)
                    try? FileManager.default.removeItem(at: dest)
                    try? FileManager.default.copyItem(at: finalURL, to: dest)
                }
            } else if contentLength > 0 {
                guard let read = readExact(serverSSL, buffer: &clientBuf, count: contentLength) else {
                    return
                }
                body = read
            }

            guard let up = openUpstream(host: "fileservice.apps.sgmlink.com", port: 443) else {
                return
            }

            var forwardHead = "\(method) \(path) HTTP/1.1\r\n"
            for line in lines.dropFirst() {
                let lower = line.lowercased()
                if lower.hasPrefix("connection:") || lower.hasPrefix("proxy-connection:") || lower.hasPrefix("expect:") { continue }
                if savedURL != nil && (lower.hasPrefix("transfer-encoding:") || lower.hasPrefix("content-length:")) { continue }
                forwardHead += line + "\r\n"
            }
            if headers["host"] == nil { forwardHead += "Host: fileservice.apps.sgmlink.com\r\n" }
            if savedURL != nil { forwardHead += "Content-Length: \(forwardedLength)\r\n" }
            forwardHead += "Connection: close\r\n\r\n"
            var relayOk = sslWriteAll(up.ssl, Data(forwardHead.utf8))
            if relayOk {
                if let fileURL = savedURL {
                    relayOk = streamFileToSSL(up.ssl, url: fileURL)
                } else if !body.isEmpty {
                    relayOk = sslWriteAll(up.ssl, body)
                }
            }
            guard relayOk, let upstreamHead = readUpstreamHead(up.ssl) else {
                up.close()
                return
            }
            let rawHead = upstreamHead.0
            let leftover = upstreamHead.1
            guard let parsed = parseResponseHead(rawHead) else {
                up.close()
                return
            }
            let clientWantsClose = (headers["connection"] ?? "").lowercased().contains("close")
            let canKeepAlive = !clientWantsClose && parsed.contentLength >= 0
            // 重写 Connection 响应头，避免上游返回 keep-alive 而本代理随后关闭导致 iBuick 复用死连接丢包
            var respHeadLines = [parsed.statusLine]
            let rawText = String(data: rawHead, encoding: .utf8) ?? ""
            for line in rawText.components(separatedBy: "\r\n").dropFirst() where !line.isEmpty {
                let lower = line.lowercased()
                if lower.hasPrefix("connection:") || lower.hasPrefix("keep-alive:") { continue }
                respHeadLines.append(line)
            }
            respHeadLines.append(canKeepAlive ? "Connection: keep-alive" : "Connection: close")
            let cleanRespHead = Data((respHeadLines.joined(separator: "\r\n") + "\r\n\r\n").utf8)
            guard sslWriteAll(serverSSL, cleanRespHead) else {
                up.close()
                return
            }

            if parsed.contentLength >= 0 {
                var remaining = parsed.contentLength
                if !leftover.isEmpty && remaining > 0 {
                    let piece = leftover.count > remaining ? leftover.subdata(in: 0..<remaining) : leftover
                    guard sslWriteAll(serverSSL, piece) else { up.close(); return }
                    remaining -= piece.count
                }
                while remaining > 0 {
                    let chunk = sslReadSome(up.ssl, max: min(remaining, 32768))
                    if chunk.isEmpty { break }
                    let piece = chunk.count > remaining ? chunk.subdata(in: 0..<remaining) : chunk
                    guard sslWriteAll(serverSSL, piece) else { up.close(); return }
                    remaining -= piece.count
                }
                up.close()
                if !canKeepAlive || remaining > 0 { return }
            } else {
                if !leftover.isEmpty { guard sslWriteAll(serverSSL, leftover) else { up.close(); return } }
                while true {
                    let chunk = sslReadSome(up.ssl, max: 32768)
                    if chunk.isEmpty { break }
                    guard sslWriteAll(serverSSL, chunk) else { break }
                }
                up.close()
                return
            }
        }
    }

    private func readUpstreamHead(_ ssl: SSLContext) -> (Data, Data)? {
        var buf = Data()
        let marker = Data("\r\n\r\n".utf8)
        while buf.range(of: marker) == nil && buf.count < 1 << 20 {
            let chunk = sslReadSome(ssl, max: 16384)
            if chunk.isEmpty { return nil }
            buf.append(chunk)
        }
        guard let range = buf.range(of: marker) else { return nil }
        let head = buf.subdata(in: 0..<range.upperBound)
        let leftover = buf.subdata(in: range.upperBound..<buf.count)
        return (head, leftover)
    }

    private struct ResponseHead {
        let statusLine: String
        let headers: [String: String]
        let head: Data
        let contentLength: Int
    }

    private func parseResponseHead(_ raw: Data) -> ResponseHead? {
        guard let range = raw.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        guard let text = String(data: raw.subdata(in: 0..<range.lowerBound), encoding: .utf8) else { return nil }
        let lines = text.components(separatedBy: "\r\n").filter { !$0.isEmpty }
        guard let status = lines.first else { return nil }
        var headers: [String: String] = [:]
        for line in lines.dropFirst() {
            if let colon = line.firstIndex(of: ":") {
                headers[line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            }
        }
        let len = Int(headers["content-length"] ?? "") ?? -1
        return ResponseHead(statusLine: status, headers: headers, head: raw, contentLength: len)
    }

    // MARK: - Upstream connection

    private func openUpstream(host: String, port: UInt16) -> Upstream? {
        guard let chosen = tcpConnect(host: host, port: port) else {
            return nil
        }
        guard let ssl = makeSSL(fd: chosen, server: false, host: host) else {
            Darwin.close(chosen)
            return nil
        }
        let hs = handshake(ssl, isClient: true)
        guard hs == errSecSuccess else {
            SSLClose(ssl)
            Darwin.close(chosen)
            return nil
        }
        return Upstream(fd: chosen, ssl: ssl)
    }
}

// MARK: - Secure Transport IO callbacks

private func sslReadCallback(_ connection: SSLConnectionRef, _ data: UnsafeMutableRawPointer, _ dataLength: UnsafeMutablePointer<Int>) -> OSStatus {
    let fd = Int32(truncatingIfNeeded: Int(bitPattern: connection))
    let want = dataLength.pointee
    let n = recv(fd, data, want, 0)
    if n > 0 {
        dataLength.pointee = n
        return errSecSuccess
    }
    if n == 0 {
        dataLength.pointee = 0
        return errSSLClosedGraceful
    }
    if errno == EAGAIN || errno == EWOULDBLOCK {
        dataLength.pointee = 0
        return errSSLWouldBlock
    }
    dataLength.pointee = 0
    return errSecIO
}

private func sslWriteCallback(_ connection: SSLConnectionRef, _ data: UnsafeRawPointer, _ dataLength: UnsafeMutablePointer<Int>) -> OSStatus {
    let fd = Int32(truncatingIfNeeded: Int(bitPattern: connection))
    let want = dataLength.pointee
    let n = send(fd, data, want, 0)
    if n > 0 {
        dataLength.pointee = n
        return errSecSuccess
    }
    if n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK) {
        dataLength.pointee = 0
        return errSSLWouldBlock
    }
    dataLength.pointee = 0
    return errSecIO
}