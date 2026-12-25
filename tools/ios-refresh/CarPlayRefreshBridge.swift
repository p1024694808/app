import Foundation
import UIKit
import Network
import NetworkExtension
import AVFoundation
import UserNotifications
import idevice

// Native helper for the no-reboot CarPlay wallpaper refresh path.
//
// 1. Pair this iPhone with itself once through Settings -> Privacy & Security
//    -> Developer Mode (the same on-device pairing used by
//    CarPlayWallpaperStudio 1.9.84).
// 2. Start a local loopback packet tunnel (the existing CaptureVPN extension
//    has a "loopback" mode) so the app can reach RemotePairing on this phone.
// 3. Connect over RSD/CoreDevice and ask AppService to list processes and send
//    a signal to the CarPlayWallpaper process.
//
// No DDI or external helper app is needed for the list/signal operations.

private struct CPRRefreshError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private let cprPairingPinCallback: @convention(c) (UnsafePointer<CChar>?, UnsafeMutableRawPointer?) -> Void = { pin, _ in
    guard let pin else { return }
    CarPlayRefreshBridge.shared.recordPairingPin(String(cString: pin))
}

// Bonjour advertising needs Local Network permission. Publishing the pairing
// service alone does not give the UI a reliable success/failure signal, so
// probe with the same listener/browser pair used by StikDebug before starting
// a pairing run. This also brings up the system permission prompt if needed.
private final class CPRLocalNetworkProbe {
    private let queue = DispatchQueue(label: "com.buick.carplayrefresh.localnetwork")
    private let completion = DispatchSemaphore(value: 0)
    private var listener: NWListener?
    private var browser: NWBrowser?
    private var authorized = false
    private var finished = false

    func request(timeout: TimeInterval = 30) -> Bool {
        queue.async { [weak self] in self?.start() }
        _ = completion.wait(timeout: .now() + timeout)
        return queue.sync {
            finish(false)
            return authorized
        }
    }

    private func start() {
        let parameters = NWParameters.tcp
        parameters.includePeerToPeer = true

        let listener = try? NWListener(using: parameters)
        listener?.service = NWListener.Service(
            name: "BuickControlPairingProbe",
            type: "_stikpairprobe._tcp"
        )
        listener?.newConnectionHandler = { $0.cancel() }
        listener?.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.finish(false)
            }
        }
        self.listener = listener

        let browser = NWBrowser(
            for: .bonjour(type: "_stikpairprobe._tcp", domain: nil),
            using: parameters
        )
        browser.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.finish(false)
            }
        }
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            if !results.isEmpty {
                self?.finish(true)
            }
        }
        self.browser = browser

        listener?.start(queue: queue)
        browser.start(queue: queue)
    }

    private func finish(_ result: Bool) {
        guard !finished else { return }
        finished = true
        authorized = result
        listener?.cancel()
        listener = nil
        browser?.cancel()
        browser = nil
        completion.signal()
    }
}

// RemotePairing advertises its active port over Bonjour. The port is usually
// 49152, but it is not guaranteed; resolving it (with 49152 as fallback)
// avoids hard-failing when the system picks a different port.
private final class CPRRemotePairingPortResolver {
    static let fallback: UInt16 = 49152
    private let queue = DispatchQueue(label: "com.buick.carplayrefresh.port")
    private let completion = DispatchSemaphore(value: 0)
    private var browser: NWBrowser?
    private var connection: NWConnection?
    private var resolvedPort: UInt16?
    private var finished = false
    private var selectedService: Network.NWEndpoint?
    private var selectedLoopback = false

    static func resolve(timeout: TimeInterval = 4) -> UInt16 {
        let worker = CPRRemotePairingPortResolver()
        worker.queue.async { worker.startDiscovery() }
        _ = worker.completion.wait(timeout: .now() + timeout)
        return worker.queue.sync {
            worker.finishDiscovery()
            return worker.resolvedPort ?? fallback
        }
    }

    private func startDiscovery() {
        guard !finished else { return }
        let parameters = NWParameters.tcp
        parameters.includePeerToPeer = true
        let browser = NWBrowser(
            for: .bonjour(type: "_remotepairing._tcp", domain: "local."),
            using: parameters
        )
        self.browser = browser
        browser.browseResultsChangedHandler = { [weak self] results, _ in
            guard let self, !self.finished else { return }
            let candidates = results.compactMap { result -> (endpoint: Network.NWEndpoint, isLoopback: Bool)? in
                guard case .service = result.endpoint else { return nil }
                let isLoopback = result.interfaces.contains { $0.name.hasPrefix("lo") }
                return (endpoint: result.endpoint, isLoopback: isLoopback)
            }
            guard let selected = candidates.first(where: { $0.isLoopback }) ?? candidates.first else { return }
            if self.selectedService != nil && (self.selectedLoopback || !selected.isLoopback) {
                return
            }
            self.selectedService = selected.endpoint
            self.selectedLoopback = selected.isLoopback
            self.connection?.cancel()
            let connection = NWConnection(to: selected.endpoint, using: parameters)
            self.connection = connection
            connection.pathUpdateHandler = { [weak self, weak connection] path in
                guard let self, let connection, self.connection === connection, !self.finished else { return }
                if path.status == .satisfied {
                    self.recordResolvedPort(from: connection)
                }
            }
            connection.stateUpdateHandler = { [weak self, weak connection] state in
                guard let self, let connection, self.connection === connection, !self.finished else { return }
                switch state {
                case .ready, .waiting:
                    self.recordResolvedPort(from: connection)
                case .failed:
                    self.finishDiscovery()
                default:
                    break
                }
            }
            connection.start(queue: self.queue)
        }
        browser.stateUpdateHandler = { [weak self] state in
            if case .failed = state {
                self?.finishDiscovery()
            }
        }
        browser.start(queue: queue)
    }

    private func recordResolvedPort(from connection: NWConnection) {
        guard case .hostPort(_, let port) = connection.currentPath?.remoteEndpoint,
              port.rawValue != 0 else { return }
        resolvedPort = port.rawValue
        finishDiscovery()
    }

    private func finishDiscovery() {
        guard !finished else { return }
        finished = true
        browser?.cancel()
        browser = nil
        connection?.cancel()
        connection = nil
        completion.signal()
    }
}

final class CarPlayRefreshBridge: NSObject, NetServiceDelegate {
    static let shared = CarPlayRefreshBridge()

    private let pairingQueue = DispatchQueue(label: "com.buick.carplayrefresh.pairing", qos: .userInitiated)
    private let refreshQueue = DispatchQueue(label: "com.buick.carplayrefresh.refresh", qos: .userInitiated)
    private let stateLock = NSLock()

    private let hostName = "BuickControl"
    private let hostModel = "Mac17,7"
    private let targetIP = "10.7.0.1"
    private let tunnelDescription = "CarPlay 本机刷新"
    private let loopbackStatusKey = "CarPlayLoopbackStatusV1"

    private var loopbackStatusDefaults: UserDefaults? {
        let group = (Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String)
            ?? "group.com.buick.lacrosse3d.widget"
        return UserDefaults(suiteName: group)
    }

    private func clearLoopbackExtensionStatus() {
        loopbackStatusDefaults?.removeObject(forKey: loopbackStatusKey)
    }

    private func loopbackExtensionStatusDescription() -> String {
        guard let status = loopbackStatusDefaults?.dictionary(forKey: loopbackStatusKey) else {
            return "扩展状态=未上报"
        }
        let state = (status["state"] as? String) ?? "?"
        let wifi = (status["wifiIP"] as? String) ?? "-"
        var parts = ["扩展=\(state)", "扩展WiFi=\(wifi)"]
        if let seen = status["packetsSeen"] as? Int, let written = status["writtenPackets"] as? Int {
            parts.append("扩展读包=\(seen)")
            parts.append("扩展转发=\(written)")
        }
        if let error = status["error"] as? String, !error.isEmpty {
            parts.append("扩展错误=\(error)")
        }
        if let timestamp = status["timestamp"] as? Double {
            let age = Int(Date().timeIntervalSince1970 - timestamp)
            parts.append("状态年龄=\(age)s")
        }
        return parts.joined(separator: " ")
    }

    private var pairingActive = false
    private var pairingWorkerRunning = false
    private var pairingState = "idle"
    private var pairingMessage = ""
    private var pairingPin = ""
    private var pairingDisplayName = "BuickControl"
    private var activePairingID: UUID?
    private var listenerFD: Int32 = -1
    private var pairingConnectionFD: Int32 = -1
    private var netService: NetService?
    private var audioPlayer: AVAudioPlayer?
    private var audioSessionActive = false

    private var pairingDirectoryURL: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        return base.appendingPathComponent("CarPlayRefresh", isDirectory: true)
    }

    private var pairingFileURL: URL {
        pairingDirectoryURL.appendingPathComponent("pairingFile.plist")
    }

    var hasPairingFile: Bool {
        FileManager.default.fileExists(atPath: pairingFileURL.path)
    }

    // MARK: - Status

    func status() -> [String: Any] {
        stateLock.lock()
        let active = pairingActive
        let workerRunning = pairingWorkerRunning
        let state = pairingState
        let message = pairingMessage
        let pin = pairingPin
        let name = pairingDisplayName
        stateLock.unlock()
        return [
            "paired": hasPairingFile,
            "pairingActive": active,
            "pairingWorkerRunning": workerRunning,
            "pairingState": state,
            "pairingPin": pin,
            "pairingMessage": message,
            "hostName": name
        ]
    }

    private func setPairingState(_ state: String, message: String, active: Bool, runID: UUID? = nil) {
        stateLock.lock()
        if let runID, activePairingID != runID {
            stateLock.unlock()
            return
        }
        pairingState = state
        pairingMessage = message
        pairingActive = active
        stateLock.unlock()
    }

    private func isCurrentPairing(_ runID: UUID) -> Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return activePairingID == runID
    }

    // MARK: - Pairing

    func startPairing() {
        stateLock.lock()
        if pairingActive || pairingWorkerRunning {
            stateLock.unlock()
            return
        }
        let runID = UUID()
        activePairingID = runID
        pairingActive = true
        pairingWorkerRunning = true
        pairingState = "preparing"
        pairingMessage = "正在准备本机配对服务…"
        pairingPin = ""
        stateLock.unlock()

        UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound]) { _, _ in }
        if !startAudioKeepAlive() {
            setPairingState("failed", message: "静音保活音频启动失败，请保持 App 在前台后重试", active: false, runID: runID)
            stateLock.lock()
            if activePairingID == runID { activePairingID = nil }
            pairingWorkerRunning = false
            stateLock.unlock()
            removePairingPinNotification()
            return
        }
        pairingQueue.async { [weak self] in
            self?.runPairing(runID: runID)
        }
    }

    func cancelPairing() {
        stateLock.lock()
        activePairingID = nil
        pairingActive = false
        pairingState = "idle"
        pairingMessage = "已取消本机配对"
        pairingPin = ""
        let fd = listenerFD
        let connectionFD = pairingConnectionFD
        listenerFD = -1
        pairingConnectionFD = -1
        stateLock.unlock()

        if connectionFD >= 0 {
            Darwin.shutdown(connectionFD, SHUT_RDWR)
            Darwin.close(connectionFD)
        }
        if fd >= 0 {
            Darwin.shutdown(fd, SHUT_RDWR)
            Darwin.close(fd)
        }
        DispatchQueue.main.async { [weak self] in
            self?.netService?.stop()
            self?.netService = nil
        }
        stopAudioKeepAlive()
        removePairingPinNotification()
    }

    private func runPairing(runID: UUID) {
        var host: OpaquePointer?
        var serviceIDPointer: UnsafeMutablePointer<CChar>?
        var txtPointer: UnsafeMutablePointer<UInt8>?
        var txtLength: UInt = 0
        var altIRK = [UInt8](repeating: 0, count: 16)

        defer {
            if let host { pairable_host_free(host) }
            if let serviceIDPointer { idevice_string_free(serviceIDPointer) }
            if let txtPointer { idevice_data_free(txtPointer, txtLength) }
            stateLock.lock()
            let connectionFD = pairingConnectionFD
            pairingConnectionFD = -1
            stateLock.unlock()
            if connectionFD >= 0 {
                Darwin.shutdown(connectionFD, SHUT_RDWR)
                Darwin.close(connectionFD)
            }
            closeListener()
            DispatchQueue.main.async { [weak self] in
                self?.netService?.stop()
                self?.netService = nil
            }
            if isCurrentPairing(runID) {
                stateLock.lock()
                activePairingID = nil
                pairingActive = false
                stateLock.unlock()
                stopAudioKeepAlive()
                removePairingPinNotification()
            }
            stateLock.lock()
            pairingWorkerRunning = false
            stateLock.unlock()
        }

        guard isCurrentPairing(runID) else { return }
        stateLock.lock()
        if activePairingID == runID {
            pairingMessage = "正在确认本地网络权限…"
        }
        stateLock.unlock()
        guard CPRLocalNetworkProbe().request() else {
            failPairing(runID, message: "本地网络权限未开启，请在系统设置中允许“本地网络”后重新配对")
            return
        }
        guard isCurrentPairing(runID) else { return }

        let prepareError = altIRK.withUnsafeMutableBufferPointer { buffer in
            hostName.withCString { name in
                hostModel.withCString { model in
                    // Force the normal setup-PIN flow used by the working
                    // Studio. Passing true advertises pinless pairing, which
                    // can leave iOS 27 Settings without a code-entry screen
                    // while the host callback still surfaces a setup code.
                    pairable_host_prepare(
                        name,
                        model,
                        false,
                        &host,
                        &serviceIDPointer,
                        &txtPointer,
                        &txtLength,
                        buffer.baseAddress
                    )
                }
            }
        }
        if let prepareError {
            failPairing(runID, message: consumeFFIError(prepareError, fallback: "准备本机配对服务失败"))
            return
        }
        guard let serviceIDPointer, let txtPointer else {
            failPairing(runID, message: "本机配对服务没有返回 Bonjour 信息")
            return
        }
        let serviceID = String(cString: serviceIDPointer)
        stateLock.lock()
        pairingDisplayName = serviceID
        stateLock.unlock()
        let txtData = Data(bytes: txtPointer, count: Int(txtLength))
        guard let txt = bonjourTXT(from: txtData) else {
            failPairing(runID, message: "本机配对服务的 Bonjour TXT 无效")
            return
        }

        let listener: Int32
        do {
            listener = try makePairingListener()
        } catch {
            failPairing(runID, message: "启动本机配对监听失败：\(error.localizedDescription)")
            return
        }
        stateLock.lock()
        listenerFD = listener
        if activePairingID == runID {
            pairingMessage = "正在公布本机配对服务…"
        }
        stateLock.unlock()

        startAdvertising(serviceID: serviceID, port: listenerPort(listener), txt: txt)

        // Poll a non-blocking listener so cancelling does not strand the
        // serial pairing queue inside a blocking accept().
        let currentFlags = fcntl(listener, F_GETFL, 0)
        if currentFlags >= 0 {
            _ = fcntl(listener, F_SETFL, currentFlags | O_NONBLOCK)
        }
        var connection: Int32 = -1
        while isCurrentPairing(runID) {
            connection = Darwin.accept(listener, nil, nil)
            if connection >= 0 { break }
            if errno == EAGAIN || errno == EWOULDBLOCK {
                usleep(80_000)
                continue
            }
            if errno == EINTR { continue }
            break
        }
        guard connection >= 0 else {
            if isCurrentPairing(runID) {
                failPairing(runID, message: "本机配对监听已关闭")
            }
            return
        }
        defer { Darwin.close(connection) }
        guard isCurrentPairing(runID) else { return }
        // Keep a duplicate descriptor so cancelPairing can interrupt the
        // blocking pairing handshake. Closing only the listener leaves the
        // pairing queue stuck after the user leaves the Settings code prompt.
        let cancelFD = Darwin.dup(connection)
        stateLock.lock()
        let installed = activePairingID == runID
        if installed {
            pairingConnectionFD = cancelFD
        }
        stateLock.unlock()
        guard installed else {
            if cancelFD >= 0 { Darwin.close(cancelFD) }
            return
        }
        setPairingState("confirming", message: "已连接系统配对服务，正在完成配对…", active: true, runID: runID)

        var peer: UnsafeMutablePointer<RpPairingPeerDeviceC>?
        var pairingFile: OpaquePointer?
        let acceptError = pairable_host_accept_fd(
            host,
            connection,
            cprPairingPinCallback,
            nil,
            &peer,
            &pairingFile
        )
        defer {
            if let peer { rppairing_peer_device_free(peer) }
            if let pairingFile { rp_pairing_file_free(pairingFile) }
        }
        if let acceptError {
            failPairing(runID, message: consumeFFIError(acceptError, fallback: "本机配对失败"))
            return
        }
        guard let pairingFile else {
            failPairing(runID, message: "配对完成但没有生成配对记录")
            return
        }
        guard isCurrentPairing(runID) else { return }

        do {
            try FileManager.default.createDirectory(at: pairingDirectoryURL, withIntermediateDirectories: true)
            if FileManager.default.fileExists(atPath: pairingFileURL.path) {
                try? FileManager.default.removeItem(at: pairingFileURL)
            }
        } catch {
            failPairing(runID, message: "创建配对记录目录失败：\(error.localizedDescription)")
            return
        }

        var writeError: UnsafeMutablePointer<IdeviceFfiError>?
        pairingFileURL.path.withCString { path in
            writeError = rp_pairing_file_write(pairingFile, path)
        }
        if let writeError {
            failPairing(runID, message: consumeFFIError(writeError, fallback: "保存本机配对记录失败"))
            return
        }
        guard FileManager.default.fileExists(atPath: pairingFileURL.path) else {
            failPairing(runID, message: "保存本机配对记录失败")
            return
        }

        stateLock.lock()
        pairingState = "success"
        pairingMessage = "本机配对完成，之后换壁纸不需要重启 App 或关机"
        pairingActive = false
        pairingPin = ""
        activePairingID = nil
        stateLock.unlock()
        stopAudioKeepAlive()
        removePairingPinNotification()
    }

    private func failPairing(_ runID: UUID, message: String) {
        guard isCurrentPairing(runID) else { return }
        setPairingState("failed", message: message, active: false, runID: runID)
        stateLock.lock()
        activePairingID = nil
        stateLock.unlock()
        stopAudioKeepAlive()
        removePairingPinNotification()
    }

    func recordPairingPin(_ pin: String) {
        stateLock.lock()
        guard pairingActive else {
            stateLock.unlock()
            return
        }
        pairingPin = pin
        pairingMessage = "配对码 \(pin)：请切回系统设置的配对输入框填写，不在本 App 输入"
        stateLock.unlock()
        postPairingPinNotification(pin)
    }

    private func consumeFFIError(_ error: UnsafeMutablePointer<IdeviceFfiError>, fallback: String) -> String {
        let code = error.pointee.code
        let subCode = error.pointee.sub_code
        let detail = error.pointee.message.map { String(cString: $0) } ?? ""
        idevice_error_free(error)
        if detail.isEmpty {
            return "\(fallback) (code=\(code), sub=\(subCode))"
        }
        return "\(fallback)：\(detail) (code=\(code), sub=\(subCode))"
    }

    private func startAdvertising(serviceID: String, port: UInt16, txt: [String: Data]) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.netService?.stop()
            let service = NetService(
                domain: "",
                type: "_remotepairing-pairable-host._tcp.",
                name: serviceID,
                port: Int32(port)
            )
            service.setTXTRecord(NetService.data(fromTXTRecord: txt))
            service.delegate = self
            self.netService = service
            service.publish()
        }
    }

    func netServiceDidPublish(_ sender: NetService) {
        stateLock.lock()
        guard pairingActive, pairingState == "preparing", netService === sender else {
            stateLock.unlock()
            return
        }
        pairingState = "waiting"
        pairingMessage = "请打开系统设置，进入“隐私与安全性 → 开发者模式”，选择与 \(pairingDisplayName) 配对；系统要求配对码时，请留在设置输入框填写通知/本页显示的 6 位码"
        stateLock.unlock()
    }

    func netService(_ sender: NetService, didNotPublish errorDict: [String: NSNumber]) {
        stateLock.lock()
        let active = pairingActive
        let runID = activePairingID
        let matches = netService === sender
        stateLock.unlock()
        guard active, matches, let runID else { return }
        failPairing(runID, message: "公布本机配对服务失败，请检查本地网络权限后重试")
        closeListener()
    }

    private func makePairingListener() throws -> Int32 {
        let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { throw CPRRefreshError(message: "创建配对监听失败") }
        var reuse: Int32 = 1
        guard Darwin.setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout.size(ofValue: reuse))) == 0 else {
            Darwin.close(fd)
            throw CPRRefreshError(message: "设置配对监听参数失败")
        }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr = in_addr(s_addr: INADDR_ANY)
        let bindResult = withUnsafePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindResult == 0, Darwin.listen(fd, 1) == 0 else {
            Darwin.close(fd)
            throw CPRRefreshError(message: "无法监听本机配对端口")
        }
        return fd
    }

    private func listenerPort(_ fd: Int32) -> UInt16 {
        var address = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let result = withUnsafeMutablePointer(to: &address) { pointer in
            pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.getsockname(fd, $0, &length)
            }
        }
        return result == 0 ? UInt16(bigEndian: address.sin_port) : 0
    }

    private func closeListener() {
        stateLock.lock()
        let fd = listenerFD
        listenerFD = -1
        stateLock.unlock()
        if fd >= 0 {
            Darwin.shutdown(fd, SHUT_RDWR)
            Darwin.close(fd)
        }
    }

    private func bonjourTXT(from data: Data) -> [String: Data]? {
        if let plist = try? PropertyListSerialization.propertyList(from: data, format: nil),
           let dictionary = plist as? [String: Any] {
            return dictionary.reduce(into: [:]) { result, entry in
                if let value = entry.value as? String {
                    result[entry.key] = Data(value.utf8)
                } else if let value = entry.value as? Data {
                    result[entry.key] = value
                } else if let value = entry.value as? NSNumber {
                    result[entry.key] = Data(value.stringValue.utf8)
                }
            }
        }
        return NetService.dictionary(fromTXTRecord: data)
    }

    // MARK: - Pairing audio and notifications

    private func startAudioKeepAlive() -> Bool {
        guard audioPlayer == nil else { return true }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            try session.setActive(true)
            let player = try AVAudioPlayer(data: makeSilentWavData())
            player.numberOfLoops = -1
            player.volume = 0.01
            player.prepareToPlay()
            player.play()
            audioPlayer = player
            audioSessionActive = true
            return true
        } catch {
            audioPlayer = nil
            audioSessionActive = false
            return false
        }
    }

    private func stopAudioKeepAlive() {
        audioPlayer?.stop()
        audioPlayer = nil
        if audioSessionActive {
            try? AVAudioSession.sharedInstance().setActive(false, options: [.notifyOthersOnDeactivation])
            audioSessionActive = false
        }
    }

    private func makeSilentWavData() -> Data {
        let sampleRate: UInt32 = 8000
        let channels: UInt16 = 1
        let bitsPerSample: UInt16 = 16
        let seconds: UInt32 = 1
        let dataSize = sampleRate * seconds * UInt32(channels) * UInt32(bitsPerSample / 8)
        var data = Data()
        data.append(contentsOf: Array("RIFF".utf8))
        appendLE32(&data, 36 + dataSize)
        data.append(contentsOf: Array("WAVE".utf8))
        data.append(contentsOf: Array("fmt ".utf8))
        appendLE32(&data, 16)
        appendLE16(&data, 1)
        appendLE16(&data, channels)
        appendLE32(&data, sampleRate)
        appendLE32(&data, sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8))
        appendLE16(&data, channels * (bitsPerSample / 8))
        appendLE16(&data, bitsPerSample)
        data.append(contentsOf: Array("data".utf8))
        appendLE32(&data, dataSize)
        data.append(Data(count: Int(dataSize)))
        return data
    }

    private func appendLE16(_ data: inout Data, _ value: UInt16) {
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }

    private func appendLE32(_ data: inout Data, _ value: UInt32) {
        var little = value.littleEndian
        withUnsafeBytes(of: &little) { data.append(contentsOf: $0) }
    }

    private func postPairingPinNotification(_ pin: String) {
        let content = UNMutableNotificationContent()
        content.title = "配对码 \(pin)"
        content.body = "请留在或切回系统设置的配对输入框填写；不要点此通知，不要在本 App 输入。"
        content.sound = .default
        let request = UNNotificationRequest(identifier: "cpr.pairing.pin", content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request)
    }

    private func removePairingPinNotification() {
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: ["cpr.pairing.pin"])
        UNUserNotificationCenter.current().removePendingNotificationRequests(withIdentifiers: ["cpr.pairing.pin"])
    }

    // MARK: - Loopback VPN

    private func captureProviderBundleIdentifier() -> String? {
        if let pluginsURL = Bundle.main.builtInPlugInsURL {
            let extensionURL = pluginsURL.appendingPathComponent("CaptureVPN.appex")
            if FileManager.default.fileExists(atPath: extensionURL.path),
               let bundle = Bundle(url: extensionURL),
               let identifier = bundle.bundleIdentifier {
                return identifier
            }
        }
        guard let mainID = Bundle.main.bundleIdentifier else { return nil }
        return mainID + ".CaptureVPN"
    }

    private func startLoopbackTunnel() throws -> NETunnelProviderManager {
        guard let providerID = captureProviderBundleIdentifier() else {
            throw CPRRefreshError(message: "安装包缺少 CaptureVPN 扩展，无法启动本机刷新通道")
        }

        var managers: [NETunnelProviderManager] = []
        var loadError: Error?
        let loadSemaphore = DispatchSemaphore(value: 0)
        NETunnelProviderManager.loadAllFromPreferences { list, error in
            managers = list ?? []
            loadError = error
            loadSemaphore.signal()
        }
        guard loadSemaphore.wait(timeout: .now() + 10) == .success else {
            throw CPRRefreshError(message: "读取 VPN 配置超时")
        }
        if let loadError {
            throw CPRRefreshError(message: "读取 VPN 配置失败：\(loadError.localizedDescription)")
        }

        let manager = managers.first { candidate in
            guard let proto = candidate.protocolConfiguration as? NETunnelProviderProtocol,
                  proto.providerBundleIdentifier == providerID,
                  let configuration = proto.providerConfiguration,
                  (configuration["mode"] as? String) == "loopback" else {
                return false
            }
            return true
        } ?? NETunnelProviderManager()

        if manager.connection.status != .connected {
            let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
            proto.providerBundleIdentifier = providerID
            proto.serverAddress = targetIP
            proto.providerConfiguration = [
                "mode": "loopback"
            ]
            manager.protocolConfiguration = proto
            manager.localizedDescription = tunnelDescription
            manager.isEnabled = true
            manager.isOnDemandEnabled = false

            var saveError: Error?
            let saveSemaphore = DispatchSemaphore(value: 0)
            manager.saveToPreferences { error in
                saveError = error
                saveSemaphore.signal()
            }
            guard saveSemaphore.wait(timeout: .now() + 30) == .success else {
                throw CPRRefreshError(message: "保存本机刷新 VPN 配置超时，请在系统弹窗中允许 VPN 配置")
            }
            if let saveError {
                throw CPRRefreshError(message: "保存本机刷新 VPN 配置失败：\(saveError.localizedDescription)")
            }

            var reloadError: Error?
            let reloadSemaphore = DispatchSemaphore(value: 0)
            manager.loadFromPreferences { error in
                reloadError = error
                reloadSemaphore.signal()
            }
            guard reloadSemaphore.wait(timeout: .now() + 10) == .success else {
                throw CPRRefreshError(message: "重新载入 VPN 配置超时")
            }
            if let reloadError {
                throw CPRRefreshError(message: "重新载入 VPN 配置失败：\(reloadError.localizedDescription)")
            }

            do {
                clearLoopbackExtensionStatus()
                try manager.connection.startVPNTunnel()
            } catch {
                throw CPRRefreshError(message: "启动本机刷新 VPN 失败：\(error.localizedDescription)")
            }
        }

        // The first activation shows a system VPN permission prompt. Keep
        // waiting while the prompt is open; the status may stay disconnected
        // until the user responds.
        let deadline = Date().addingTimeInterval(40)
        while Date() < deadline {
            if manager.connection.status == .connected {
                usleep(250_000)
                return manager
            }
            usleep(250_000)
        }
        manager.connection.stopVPNTunnel()
        let status = loopbackExtensionStatusDescription()
        throw CPRRefreshError(message: "本机刷新 VPN 连接超时，请确认已允许 VPN 配置并保持 Wi-Fi 连接（\(status)）")
    }

    private func stopLoopbackTunnel(_ manager: NETunnelProviderManager) {
        manager.connection.stopVPNTunnel()
        let deadline = Date().addingTimeInterval(3)
        while manager.connection.status != .disconnected && manager.connection.status != .invalid && Date() < deadline {
            usleep(150_000)
        }
    }

    // MARK: - Refresh

    func refreshCarPlay() throws -> [String: Any] {
        guard hasPairingFile else {
            throw CPRRefreshError(message: "请先完成本机配对，之后换壁纸无需重启 App 或关机")
        }
        let pairingFile = try readPairingFile()
        defer { rp_pairing_file_free(pairingFile) }
        let remotePort = CPRRemotePairingPortResolver.resolve()
        let manager = try startLoopbackTunnel()
        defer { stopLoopbackTunnel(manager) }

        let tunnelResult: CoreDeviceTunnel
        do {
            tunnelResult = try createCoreDeviceTunnel(pairingFile: pairingFile, port: remotePort)
        } catch {
            throw CPRRefreshError(message:
                "\(error.localizedDescription)（port=\(remotePort)，\(loopbackExtensionStatusDescription())）"
            )
        }
        defer {
            if let handshake = tunnelResult.handshake { rsd_handshake_free(handshake) }
            if let adapter = tunnelResult.adapter { adapter_free(adapter) }
        }
        let appService = try connectAppService(
            adapter: tunnelResult.adapter,
            handshake: tunnelResult.handshake
        )
        defer { app_service_free(appService) }

        let before = try listCarPlayWallpaperProcesses(appService)
        guard !before.isEmpty else {
            throw CPRRefreshError(message: "壁纸进程当前未运行。请先连接 CarPlay，并进入壁纸或桌面后重试")
        }
        guard before.count == 1, let old = before.first else {
            let pids = before.map { String($0.pid) }.joined(separator: ", ")
            throw CPRRefreshError(message: "壁纸进程不唯一（PID: \(pids)），未发送刷新信号")
        }

        // SIGTERM lets the process exit cleanly; if it is still there, fall
        // back to SIGKILL so the service can be recreated immediately.
        try sendSignal(appService, pid: old.pid, signal: Int32(SIGTERM))
        usleep(900_000)
        var after = try listCarPlayWallpaperProcesses(appService)
        if after.contains(where: { $0.pid == old.pid }) {
            try sendSignal(appService, pid: old.pid, signal: Int32(SIGKILL))
            usleep(650_000)
            after = try listCarPlayWallpaperProcesses(appService)
        }
        if after.contains(where: { $0.pid == old.pid }) {
            throw CPRRefreshError(message: "刷新信号已发送，但旧壁纸进程仍未退出（PID: \(old.pid)）")
        }
        if after.isEmpty {
            for _ in 0..<6 {
                usleep(250_000)
                after = try listCarPlayWallpaperProcesses(appService)
                if !after.isEmpty { break }
            }
        }
        let afterPids = after.map { $0.pid }
        let message = after.isEmpty
            ? "刷新信号已发送，旧壁纸进程已退出；请返回 CarPlay 桌面查看"
            : "CarPlay 壁纸进程已刷新，请返回 CarPlay 桌面查看新图片"
        return [
            "ok": true,
            "beforePid": Int(old.pid),
            "afterPids": afterPids.map { Int($0) },
            "message": message
        ]
    }

    private func readPairingFile() throws -> OpaquePointer {
        var pairingFile: OpaquePointer?
        let error = pairingFileURL.path.withCString { path in
            rp_pairing_file_read(path, &pairingFile)
        }
        if let error {
            throw CPRRefreshError(message: consumeFFIError(error, fallback: "读取本机配对记录失败"))
        }
        guard let pairingFile else {
            throw CPRRefreshError(message: "本机配对记录无效，请重新完成本机配对")
        }
        return pairingFile
    }

    private struct CoreDeviceTunnel {
        var adapter: OpaquePointer?
        var handshake: OpaquePointer?
    }

    private func createCoreDeviceTunnel(pairingFile: OpaquePointer, port: UInt16) throws -> CoreDeviceTunnel {
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_port = port.bigEndian
        guard inet_pton(AF_INET, targetIP, &address.sin_addr) == 1 else {
            throw CPRRefreshError(message: "本机刷新目标地址无效")
        }
        var tunnel = CoreDeviceTunnel()
        let error = hostName.withCString { host in
            withUnsafePointer(to: &address) { pointer in
                pointer.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    tunnel_create_rppairing(
                        $0,
                        socklen_t(MemoryLayout<sockaddr_in>.size),
                        host,
                        pairingFile,
                        nil,
                        nil,
                        &tunnel.adapter,
                        &tunnel.handshake
                    )
                }
            }
        }
        if let error {
            if let handshake = tunnel.handshake { rsd_handshake_free(handshake) }
            if let adapter = tunnel.adapter { adapter_free(adapter) }
            throw CPRRefreshError(message: consumeFFIError(error, fallback: "连接本机 RemotePairing 失败"))
        }
        guard tunnel.adapter != nil, tunnel.handshake != nil else {
            if let handshake = tunnel.handshake { rsd_handshake_free(handshake) }
            if let adapter = tunnel.adapter { adapter_free(adapter) }
            throw CPRRefreshError(message: "本机 RemotePairing 隧道没有返回有效句柄")
        }
        return tunnel
    }

    private func connectAppService(adapter: OpaquePointer?, handshake: OpaquePointer?) throws -> OpaquePointer {
        var appService: OpaquePointer?
        let error = app_service_connect_rsd(adapter, handshake, &appService)
        if let error {
            throw CPRRefreshError(message: consumeFFIError(error, fallback: "连接 CoreDevice AppService 失败，请确认开发者模式已开启"))
        }
        guard let appService else {
            throw CPRRefreshError(message: "CoreDevice AppService 没有返回有效客户端")
        }
        return appService
    }

    private struct ProcessEntry {
        let pid: UInt32
        let path: String
    }

    private func listCarPlayWallpaperProcesses(_ appService: OpaquePointer) throws -> [ProcessEntry] {
        var processes: UnsafeMutablePointer<ProcessTokenC>?
        var count = UInt(0)
        if let error = app_service_list_processes(appService, &processes, &count) {
            throw CPRRefreshError(message: consumeFFIError(error, fallback: "读取本机进程列表失败"))
        }
        defer {
            if let processes {
                app_service_free_process_list(processes, count)
            }
        }
        guard let processes else { return [] }
        var matches: [ProcessEntry] = []
        for index in 0..<Int(count) {
            let process = processes[index]
            let path = process.executable_url.map { String(cString: $0) } ?? ""
            if path.hasSuffix("/CarPlayWallpaper.app/CarPlayWallpaper") {
                matches.append(ProcessEntry(pid: process.pid, path: path))
            }
        }
        return matches
    }

    private func sendSignal(_ appService: OpaquePointer, pid: UInt32, signal: Int32) throws {
        var response: UnsafeMutablePointer<SignalResponseC>?
        if let error = app_service_send_signal(appService, pid, UInt32(signal), &response) {
            if let response { app_service_free_signal_response(response) }
            throw CPRRefreshError(message: consumeFFIError(error, fallback: "发送刷新信号失败"))
        }
        if let response {
            app_service_free_signal_response(response)
        }
    }

    // MARK: - Settings handoff

    func openPairingSettings() {
        DispatchQueue.main.async {
            let candidates = [
                "App-prefs:Privacy&path=DEVELOPER_MODE",
                "App-prefs:",
                UIApplication.openSettingsURLString
            ]
            func openNext(_ index: Int) {
                guard index < candidates.count, let url = URL(string: candidates[index]) else { return }
                UIApplication.shared.open(url, options: [:]) { opened in
                    if !opened { openNext(index + 1) }
                }
            }
            openNext(0)
        }
    }
}
