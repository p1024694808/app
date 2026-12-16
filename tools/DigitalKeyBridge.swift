import Foundation
import Capacitor
import Security
import UIKit
import CoreBluetooth
import NetworkExtension
import Compression

// 蓝牙数字钥匙的 iOS 侧桥接：
//  - 钥匙存 Keychain（重装后由账号恢复或备份导入）
//  - 唤起 iBuick
//  - 本地 VPN：Network Extension（Packet Tunnel）需要付费开发者账号的 entitlement，
//    未签名 / 自签 IPA 拿不到，故这里如实返回 supported=false，抓包走系统代理 + 证书信任。
@objc(DigitalKeyPlugin)
public class DigitalKeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DigitalKeyPlugin"
    public let jsName = "DigitalKey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "vpnStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startVpn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopVpn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installCa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installCaptureCa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureImportKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureSelfTest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "uploadDiag", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "environment", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSafari", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ibuickInstalled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openIbuick", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "saveKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "loadKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearKey", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleTranscript", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleDisconnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleClearTranscript", returnType: CAPPluginReturnPromise),
    ]

    private let keychainService = "com.buick.lacrosse3d.digitalkey"
    private let keychainAccount = "payload"

    private let vpnProviderBundleId = "com.buick.lacrosse3d.CaptureVPN"

    private func loadCaptureVpn(_ completion: @escaping (NETunnelProviderManager?, Error?) -> Void) {
        NETunnelProviderManager.loadAllFromPreferences { managers, error in
            if let error = error {
                completion(nil, error)
                return
            }
            let matched = (managers ?? []).first {
                ($0.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == self.vpnProviderBundleId
            }
            completion(matched, nil)
        }
    }

    @objc func vpnStatus(_ call: CAPPluginCall) {
        loadCaptureVpn { manager, error in
            if let error = error {
                call.resolve(["supported": false, "installed": false, "active": false, "message": error.localizedDescription])
                return
            }
            let status = manager?.connection.status
            let active = status == .connected || status == .connecting || status == .reasserting
            call.resolve([
                "supported": true,
                "installed": manager != nil,
                "active": active,
                "status": Int(status?.rawValue ?? 0),
            ])
        }
    }

    @objc func startVpn(_ call: CAPPluginCall) {
        loadCaptureVpn { existing, error in
            if let error = error {
                call.reject("读取 VPN 配置失败：\(error.localizedDescription)")
                return
            }
            let manager = existing ?? NETunnelProviderManager()
            let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
            proto.providerBundleIdentifier = self.vpnProviderBundleId
            proto.serverAddress = "Buick Capture"
            manager.protocolConfiguration = proto
            manager.localizedDescription = "别克抓包 VPN"
            manager.isEnabled = true
            manager.saveToPreferences { saveError in
                if let saveError = saveError {
                    call.reject("保存 VPN 配置失败：\(saveError.localizedDescription)")
                    return
                }
                manager.loadFromPreferences { loadError in
                    if let loadError = loadError {
                        call.reject("装载 VPN 配置失败：\(loadError.localizedDescription)")
                        return
                    }
                    do {
                        try manager.connection.startVPNTunnel()
                        call.resolve(["supported": true, "active": true, "message": "VPN 已发起连接"])
                    } catch {
                        call.reject("启动 VPN 失败：\(error.localizedDescription)")
                    }
                }
            }
        }
    }

    @objc func stopVpn(_ call: CAPPluginCall) {
        loadCaptureVpn { manager, _ in
            manager?.connection.stopVPNTunnel()
            call.resolve(["active": false])
        }
    }

    @objc func installCa(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("证书地址为空")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            call.resolve(["opened": true, "hint": "下载描述文件后到 设置 → 通用 → VPN与设备管理 安装，再到 关于本机 → 证书信任设置 打开完全信任"])
        }
    }

    private func captureDir() -> URL? {
        let group = (Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String)
            ?? "group.com.buick.lacrosse3d.widget"
        guard let base = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) else { return nil }
        let dir = base.appendingPathComponent("captures", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }

    private func captureFiles() -> [URL] {
        guard let dir = captureDir() else { return [] }
        let files = (try? FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: [.contentModificationDateKey])) ?? []
        return files.filter { $0.lastPathComponent.hasPrefix("upload-") && $0.pathExtension == "bin" }
            .sorted { a, b in
                let da = (try? a.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date.distantPast
                let db = (try? b.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? Date.distantPast
                return da > db
            }
    }

    @objc func installCaptureCa(_ call: CAPPluginCall) {
        guard let url = URL(string: "http://127.0.0.1:8899/ca.crt") else {
            call.reject("证书地址无效")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            call.resolve(["opened": true])
        }
    }

    @objc func captureState(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            let files = self.captureFiles()
            let diagText = self.httpGetSync("http://127.0.0.1:8899/diag").flatMap { String(data: $0, encoding: .utf8) } ?? ""
            let remote = self.remoteCaptureList()
            let names = files.isEmpty ? remote : files.map { $0.lastPathComponent }
            call.resolve([
                "count": names.count,
                "files": Array(names.prefix(10)),
                "remoteCount": remote.count,
                "diag": String(diagText.suffix(4000)),
            ])
        }
    }

    private func httpGetSync(_ urlString: String, timeout: TimeInterval = 5) -> Data? {
        guard let url = URL(string: urlString) else { return nil }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let session = URLSession(configuration: config)
        let sem = DispatchSemaphore(value: 0)
        var result: Data?
        let task = session.dataTask(with: url) { data, _, _ in
            result = data
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + timeout + 1)
        session.invalidateAndCancel()
        return result
    }

    private func httpDownloadToTempSync(_ urlString: String, timeout: TimeInterval = 25) -> URL? {
        guard let url = URL(string: urlString) else { return nil }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        let session = URLSession(configuration: config)
        let sem = DispatchSemaphore(value: 0)
        var savedURL: URL?
        let task = session.downloadTask(with: url) { location, _, _ in
            if let loc = location {
                let dst = FileManager.default.temporaryDirectory.appendingPathComponent("cap-\(UUID().uuidString).bin")
                try? FileManager.default.removeItem(at: dst)
                if (try? FileManager.default.moveItem(at: loc, to: dst)) != nil {
                    savedURL = dst
                }
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + timeout + 2)
        session.invalidateAndCancel()
        return savedURL
    }

    private func remoteCaptureList() -> [String] {
        guard let data = httpGetSync("http://127.0.0.1:8899/captures/list", timeout: 3),
              let arr = try? JSONSerialization.jsonObject(with: data) as? [String] else { return [] }
        return arr.sorted().reversed()
    }

    // MARK: - 远程诊断（上传到自己的服务器，便于不在内网时排查）

    private var diagServerBase: String {
        UserDefaults.standard.string(forKey: "buick.diag.server") ?? "http://47.97.90.134:8787"
    }

    private func fullDiagText() -> String {
        httpGetSync("http://127.0.0.1:8899/diag", timeout: 5).flatMap { String(data: $0, encoding: .utf8) } ?? ""
    }

    private func appVersionLine() -> String {
        let v = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "?"
        let b = Bundle.main.infoDictionary?["CFBundleVersion"] as? String ?? "?"
        return "\(v) (\(b))"
    }

    /// 自检：让本 App 自己走一次系统代理访问 fileservice，验证代理是否生效、证书是否被信任
    @objc func captureSelfTest(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            var result: [String: Any] = [:]
            let config = URLSessionConfiguration.ephemeral
            config.timeoutIntervalForRequest = 12
            config.timeoutIntervalForResource = 15
            let session = URLSession(configuration: config)
            let sem = DispatchSemaphore(value: 0)
            var req = URLRequest(url: URL(string: "https://fileservice.apps.sgmlink.com/")!)
            req.httpMethod = "GET"
            let task = session.dataTask(with: req) { _, resp, err in
                if let err = err { result["error"] = err.localizedDescription }
                if let http = resp as? HTTPURLResponse { result["status"] = http.statusCode }
                sem.signal()
            }
            task.resume()
            _ = sem.wait(timeout: .now() + 16)
            session.invalidateAndCancel()
            sleep(1)
            result["diag"] = String(self.fullDiagText().suffix(2500))
            result["version"] = self.appVersionLine()
            result["files"] = self.remoteCaptureList().count
            call.resolve(result)
        }
    }

    private func httpPostSync(_ urlString: String, body: Data, contentType: String, timeout: TimeInterval) -> (Int, String) {
        guard let url = URL(string: urlString) else { return (-1, "bad url") }
        let config = URLSessionConfiguration.ephemeral
        config.timeoutIntervalForRequest = timeout
        config.timeoutIntervalForResource = timeout + 5
        let session = URLSession(configuration: config)
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        req.setValue(appVersionLine(), forHTTPHeaderField: "X-Buick-Version")
        req.httpBody = body
        let sem = DispatchSemaphore(value: 0)
        var out: (Int, String) = (-1, "no response")
        let task = session.dataTask(with: req) { data, resp, err in
            if let err = err { out = (-1, err.localizedDescription) }
            else {
                let code = (resp as? HTTPURLResponse)?.statusCode ?? -1
                out = (code, String(data: data ?? Data(), encoding: .utf8) ?? "")
            }
            sem.signal()
        }
        task.resume()
        _ = sem.wait(timeout: .now() + timeout + 6)
        session.invalidateAndCancel()
        return out
    }

    @objc func uploadDiag(_ call: CAPPluginCall) {
        if let server = call.getString("server"), !server.isEmpty {
            UserDefaults.standard.set(server, forKey: "buick.diag.server")
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let base = self.diagServerBase
            var payload: [String: Any] = [
                "version": self.appVersionLine(),
                "time": ISO8601DateFormatter().string(from: Date()),
                "diag": self.fullDiagText(),
                "files": self.remoteCaptureList(),
            ]
            if let st = call.getObject("selfTest") { payload["selfTest"] = st }
            var uploaded: [String] = []
            var errors: [String] = []
            if let json = try? JSONSerialization.data(withJSONObject: payload) {
                let r = self.httpPostSync("\(base)/diag", body: json, contentType: "application/json", timeout: 20)
                if r.0 == 200 { uploaded.append("diag") } else { errors.append("diag: \(r.0) \(r.1)") }
            }
            if let latest = self.remoteCaptureList().first,
               let tmp = self.httpDownloadToTempSync("http://127.0.0.1:8899/captures/\(latest)", timeout: 60),
               let data = try? Data(contentsOf: tmp) {
                defer { try? FileManager.default.removeItem(at: tmp) }
                let r = self.httpPostSync("\(base)/capture?name=\(latest)", body: data, contentType: "application/octet-stream", timeout: 90)
                if r.0 == 200 { uploaded.append("capture:\(latest)") } else { errors.append("capture: \(r.0) \(r.1)") }
            }
            call.resolve(["server": base, "uploaded": uploaded, "errors": errors])
        }
    }

    private func gzipPayloadOffset(in data: Data, gzStart: Int) -> Int? {
        guard gzStart + 10 <= data.count,
              data[gzStart] == 0x1f, data[gzStart + 1] == 0x8b, data[gzStart + 2] == 0x08 else { return nil }
        let flags = data[gzStart + 3]
        var offset = gzStart + 10
        if flags & 0x04 != 0 { // FEXTRA
            guard offset + 2 <= data.count else { return nil }
            let xlen = Int(data[offset]) | (Int(data[offset + 1]) << 8)
            offset += 2 + xlen
        }
        if flags & 0x08 != 0 { // FNAME
            while offset < data.count && data[offset] != 0 { offset += 1 }
            offset += 1
        }
        if flags & 0x10 != 0 { // FCOMMENT
            while offset < data.count && data[offset] != 0 { offset += 1 }
            offset += 1
        }
        if flags & 0x02 != 0 { // FHCRC
            offset += 2
        }
        guard offset <= data.count else { return nil }
        return offset
    }

    private func incompleteUtf8SuffixCount(_ data: Data) -> Int {
        let count = data.count
        guard count > 0 else { return 0 }
        let last = data[count - 1]
        if last < 0x80 { return 0 }
        var i = count - 1
        let minIdx = max(0, count - 4)
        while i > minIdx && (data[i] & 0xC0) == 0x80 { i -= 1 }
        let lead = data[i]
        let expected: Int
        if (lead & 0xE0) == 0xC0 { expected = 2 }
        else if (lead & 0xF0) == 0xE0 { expected = 3 }
        else if (lead & 0xF8) == 0xF0 { expected = 4 }
        else { return 0 }
        let avail = count - i
        return avail < expected ? avail : 0
    }

    private func regexGroup(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return nil }
        let ns = text as NSString
        guard let match = regex.firstMatch(in: text, options: [], range: NSRange(location: 0, length: ns.length)), match.numberOfRanges > 1 else { return nil }
        let r = match.range(at: 1)
        return r.location == NSNotFound ? nil : ns.substring(with: r)
    }

    private func extractMaterial(fromLogText text: String) -> [String: Any]? {
        var searchEnd = text.endIndex
        var attempts = 0
        while attempts < 40, let range = text[..<searchEnd].range(of: "添加钥匙", options: .backwards) {
            attempts += 1
            let tail = String(text[range.lowerBound...].prefix(9000))
            if tail.contains("vkid:"), tail.contains("csk:"), let vk = regexGroup("vk:([0-9A-Fa-f]{512})", in: tail),
               let vkId = regexGroup("vkid:([0-9a-fA-F]{16})", in: tail),
               let csk = regexGroup("csk:([0-9A-Fa-f]{64})", in: tail),
               let guid = regexGroup("guid:([A-Za-z0-9]+)", in: tail) {
                var material: [String: Any] = [
                    "source": "ios-capture",
                    "vkId": vkId,
                    "vk": vk.uppercased(),
                    "csk": csk.uppercased(),
                    "guid": guid,
                ]
                if let vin = regexGroup("vin:([A-Z0-9]{17})", in: tail) { material["vin"] = vin }
                if let validTime = regexGroup("validTime:([0-9]+)", in: tail) { material["validTime"] = validTime }
                if let cp = regexGroup("consistentParameter:([0-9A-Fa-f]+)", in: tail) { material["consistentParameter"] = cp.uppercased() }
                if let sha = regexGroup("sha256:([0-9A-Fa-f]{64})", in: tail) { material["sha256"] = sha.uppercased() }
                if let cp2 = material["consistentParameter"] as? String, cp2.count == 32, cp2.hasPrefix("02") {
                    // 0201... 前面的 4 字节(8 hex) 之外暂不做推断，保留原始值
                }
                return material
            }
            searchEnd = range.lowerBound
        }
        return nil
    }

    private func parseUploadFile(_ fileURL: URL) -> ([String: Any]?, String) {
        guard let fh = FileHandle(forReadingAtPath: fileURL.path) else {
            return (nil, "无法打开抓包文件")
        }
        defer { fh.closeFile() }
        let headData = fh.readData(ofLength: 65536)
        guard let gzRange = headData.range(of: Data([0x1f, 0x8b, 0x08])) else {
            return (nil, "抓到的文件不是 gzip 数据")
        }
        guard let deflateOffset = gzipPayloadOffset(in: headData, gzStart: gzRange.lowerBound) else {
            return (nil, "gzip 头解析失败")
        }
        fh.seek(toFileOffset: UInt64(deflateOffset))

        let dummyBuf = UnsafeMutablePointer<UInt8>.allocate(capacity: 1)
        dummyBuf.initialize(to: 0)
        var stream = compression_stream(dst_ptr: dummyBuf, dst_size: 0, src_ptr: UnsafePointer(dummyBuf), src_size: 0, state: nil)
        guard compression_stream_init(&stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else {
            dummyBuf.deallocate()
            return (nil, "解压器初始化失败")
        }
        defer { compression_stream_destroy(&stream); dummyBuf.deallocate() }

        let dstSize = 1 << 16
        let dst = UnsafeMutablePointer<UInt8>.allocate(capacity: dstSize)
        defer { dst.deallocate() }

        var totalBytes = 0
        var carry = Data()
        var window = ""
        var latestMaterial: [String: Any]?
        var finished = false
        var decodeFailed = false

        func handleProduced(_ count: Int) {
            guard count > 0 else { return }
            totalBytes += count
            var buf = Data()
            if !carry.isEmpty {
                buf.append(carry)
                carry.removeAll(keepingCapacity: true)
            }
            buf.append(dst, count: count)
            let suffix = incompleteUtf8SuffixCount(buf)
            if suffix > 0 {
                carry = buf.subdata(in: (buf.count - suffix)..<buf.count)
                buf.removeLast(suffix)
            }
            guard !buf.isEmpty else { return }
            let text = String(decoding: buf, as: UTF8.self)
            window.append(text)
            if window.contains("添加钥匙") {
                if let mat = extractMaterial(fromLogText: window) {
                    latestMaterial = mat
                }
            }
            if window.count > 40_000 {
                window = String(window.suffix(14_000))
            }
        }

        while !finished {
            let inChunk: Data = autoreleasepool { fh.readData(ofLength: 65536) }
            if inChunk.isEmpty {
                stream.src_ptr = UnsafePointer(dummyBuf)
                stream.src_size = 0
                while true {
                    stream.dst_ptr = dst
                    stream.dst_size = dstSize
                    let status = compression_stream_process(&stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                    let produced = dstSize - stream.dst_size
                    autoreleasepool { handleProduced(produced) }
                    if status == COMPRESSION_STATUS_END { finished = true; break }
                    if status != COMPRESSION_STATUS_OK { decodeFailed = true; finished = true; break }
                    if produced == 0 { finished = true; break }
                }
                break
            }
            inChunk.withUnsafeBytes { (raw: UnsafeRawBufferPointer) -> Void in
                guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return }
                stream.src_ptr = base
                stream.src_size = inChunk.count
                while !finished {
                    stream.dst_ptr = dst
                    stream.dst_size = dstSize
                    let status = compression_stream_process(&stream, 0)
                    let produced = dstSize - stream.dst_size
                    autoreleasepool { handleProduced(produced) }
                    if status == COMPRESSION_STATUS_END { finished = true; break }
                    if status != COMPRESSION_STATUS_OK { decodeFailed = true; finished = true; break }
                    if stream.src_size == 0 && produced == 0 { break }
                }
            }
        }

        if !carry.isEmpty {
            window.append(String(decoding: carry, as: UTF8.self))
        }
        if window.contains("添加钥匙"), let mat = extractMaterial(fromLogText: window) {
            latestMaterial = mat
        }
        if let mat = latestMaterial { return (mat, "") }
        if totalBytes == 0 && decodeFailed { return (nil, "解压失败") }
        return (nil, "日志里没有找到钥匙物料（日志大小 \(totalBytes) 字节）")
    }

    @objc func captureImportKey(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            var sources: [(name: String, url: URL, cleanup: Bool)] = []
            for file in self.captureFiles().prefix(4) {
                sources.append((file.lastPathComponent, file, false))
            }
            if sources.isEmpty {
                for name in self.remoteCaptureList().prefix(4) {
                    let safe = (name as NSString).lastPathComponent
                    if let tmp = self.httpDownloadToTempSync("http://127.0.0.1:8899/captures/\(safe)", timeout: 25) {
                        sources.append((safe, tmp, true))
                    }
                }
            }
            defer {
                for src in sources where src.cleanup {
                    try? FileManager.default.removeItem(at: src.url)
                }
            }
            if sources.isEmpty {
                let diagText = self.httpGetSync("http://127.0.0.1:8899/diag", timeout: 3).flatMap { String(data: $0, encoding: .utf8) } ?? ""
                let tail = String(diagText.suffix(300))
                call.reject("还没有抓到上传日志（VPN 抓包联调信息：" + (tail.isEmpty ? "本机 8899 无响应，VPN 可能未在运行" : tail) + "）")
                return
            }
            var lastError = "抓到的文件里没有找到钥匙物料"
            for src in sources {
                let (material, err) = self.parseUploadFile(src.url)
                if let material = material {
                    if let dir = self.captureDir() {
                        let jsonURL = dir.appendingPathComponent("imported-material.json")
                        if let json = try? JSONSerialization.data(withJSONObject: material, options: [.prettyPrinted]) {
                            try? json.write(to: jsonURL, options: .atomic)
                        }
                    }
                    call.resolve(["material": material, "file": src.name])
                    return
                }
                if !err.isEmpty { lastError = err }
            }
            call.reject(lastError)
        }
    }

    @objc func environment(_ call: CAPPluginCall) {
        let paths = [
            "/Applications/Cydia.app", "/var/jb", "/usr/sbin/sshd", "/etc/apt",
            "/private/var/lib/apt", "/usr/bin/cycript",
        ]
        let jailbroken = paths.contains { FileManager.default.fileExists(atPath: $0) }
        let trollStorePaths = [
            "/var/mobile/Library/Preferences/com.opa334.TrollStore.plist",
            "/var/containers/Bundle/Application/.trollstore",
        ]
        let trollStore = trollStorePaths.contains { FileManager.default.fileExists(atPath: $0) }
        call.resolve([
            "platform": "ios",
            "jailbroken": jailbroken,
            "trollStore": trollStore,
            "networkExtension": false,
            "proxyPath": true,
            "note": jailbroken
                ? "已越狱：可用 Frida / SSL Kill Switch 3 处理证书钉扎"
                : "未越狱：只能依赖未做钉扎的接口，或在已越狱设备上抓",
        ])
    }

    @objc func openSafari(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw) else {
            call.reject("url 为空")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { ok in
                call.resolve(["opened": ok])
            }
        }
    }

    @objc func openSettings(_ call: CAPPluginCall) {
        guard let url = URL(string: UIApplication.openSettingsURLString) else {
            call.reject("无法打开设置")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            call.resolve(["opened": true])
        }
    }

    @objc func ibuickInstalled(_ call: CAPPluginCall) {
        let installed = UIApplication.shared.canOpenURL(URL(string: "ibuick://")!)
        call.resolve(["installed": installed, "packageName": "ibuick"])
    }

    @objc func openIbuick(_ call: CAPPluginCall) {
        let schemes = ["ibuick://", "ibuick://home", "shanghaigm://"]
        for scheme in schemes {
            if let url = URL(string: scheme), UIApplication.shared.canOpenURL(url) {
                DispatchQueue.main.async {
                    UIApplication.shared.open(url, options: [:]) { ok in
                        call.resolve(["launched": ok])
                    }
                }
                return
            }
        }
        call.resolve(["launched": false, "message": "未检测到 iBuick，请先安装并登录车主账号"])
    }

    @objc func openAppSettings(_ call: CAPPluginCall) {
        guard let url = URL(string: UIApplication.openSettingsURLString) else {
            call.reject("无法打开设置")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            call.resolve(["opened": true])
        }
    }

    @objc func saveKey(_ call: CAPPluginCall) {
        guard let payload = call.getString("payload"), let data = payload.data(using: .utf8) else {
            call.reject("payload 为空")
            return
        }
        SecItemDelete(baseQuery() as CFDictionary)
        var query = baseQuery()
        query[kSecValueData as String] = data
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(query as CFDictionary, nil)
        if status == errSecSuccess {
            call.resolve(["saved": true])
        } else {
            call.reject("Keychain 写入失败: \(status)")
        }
    }

    @objc func loadKey(_ call: CAPPluginCall) {
        var query = baseQuery()
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        guard status == errSecSuccess, let data = item as? Data, let text = String(data: data, encoding: .utf8) else {
            call.resolve(["payload": "", "hasKey": false])
            return
        }
        call.resolve(["payload": text, "hasKey": true])
    }

    @objc func clearKey(_ call: CAPPluginCall) {
        SecItemDelete(baseQuery() as CFDictionary)
        call.resolve(["cleared": true])
    }

    @objc func bleScan(_ call: CAPPluginCall) {
        let duration = call.getInt("durationMs") ?? 8000
        BuickBle.shared.scan(durationMs: duration) { devices, message in
            call.resolve([
                "devices": devices,
                "count": devices.count,
                "message": message ?? "",
            ])
        }
    }

    @objc func bleConnect(_ call: CAPPluginCall) {
        guard let address = call.getString("address"), !address.isEmpty else {
            call.reject("缺少设备标识")
            return
        }
        BuickBle.shared.connect(identifier: address) { connected, message in
            call.resolve([
                "connected": connected,
                "transcript": BuickBle.shared.transcriptSnapshot(),
                "message": message ?? "",
            ])
        }
    }

    @objc func bleTranscript(_ call: CAPPluginCall) {
        call.resolve([
            "connected": BuickBle.shared.isConnected,
            "transcript": BuickBle.shared.transcriptSnapshot(),
        ])
    }

    @objc func bleWrite(_ call: CAPPluginCall) {
        guard let service = call.getString("service"),
              let characteristic = call.getString("characteristic"),
              let payload = call.getString("data") ?? call.getString("hex") else {
            call.reject("需要 service / characteristic / data")
            return
        }
        BuickBle.shared.write(service: service, characteristic: characteristic, hex: payload) { ok, message in
            call.resolve(["ok": ok, "message": message ?? "", "transcript": BuickBle.shared.transcriptSnapshot()])
        }
    }

    @objc func bleDisconnect(_ call: CAPPluginCall) {
        BuickBle.shared.disconnect()
        call.resolve(["connected": false])
    }

    @objc func bleClearTranscript(_ call: CAPPluginCall) {
        BuickBle.shared.clearTranscript()
        call.resolve(["cleared": true])
    }

    private func baseQuery() -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: keychainAccount,
        ]
    }
}

// MARK: - 车辆 BLE 探查（CoreBluetooth）

/// 扫描 → 连接 → 发现服务/特征 → 订阅通知 → 把所有原始字节记进 transcript。
/// 这里不做协议猜测：上车握手一次，transcript 就是逆向蓝牙钥匙认证流程的原始素材。
final class BuickBle: NSObject, CBCentralManagerDelegate, CBPeripheralDelegate {
    static let shared = BuickBle()

    private var central: CBCentralManager?
    private var scanCallback: (([[String: Any]], String?) -> Void)?
    private var scanDurationMs: Int = 8000
    private var scanWork: DispatchWorkItem?
    private var peripherals: [String: CBPeripheral] = [:]
    private var found: [String: [String: Any]] = [:]
    private var foundOrder: [String] = []
    private var active: CBPeripheral?
    private var lines: [String] = []
    private var writeCompletion: ((Bool, String?) -> Void)?

    private(set) var isConnected = false

    private func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f.string(from: Date())
    }

    private func log(_ text: String) {
        lines.append("[\(stamp())] \(text)")
        if lines.count > 400 { lines.removeFirst(lines.count - 400) }
    }

    func transcriptSnapshot() -> [String] { lines }

    func clearTranscript() { lines.removeAll() }

    private func stateMessage() -> String {
        guard let cm = central else { return "蓝牙还没初始化" }
        switch cm.state {
        case .poweredOn: return ""
        case .poweredOff: return "系统蓝牙是关闭的：先打开「设置 → 蓝牙」"
        case .unauthorized: return "本 App 没有蓝牙权限：设置 → 隐私与安全性 → 蓝牙，把本 App 打开"
        case .unsupported: return "这台设备不支持蓝牙"
        case .resetting: return "蓝牙正在重置，稍后再试"
        default: return "蓝牙状态未知，稍后再试"
        }
    }

    private func ensureCentral() -> CBCentralManager {
        if let cm = central { return cm }
        let cm = CBCentralManager(delegate: self, queue: nil, options: [CBCentralManagerOptionShowPowerAlertKey: true])
        central = cm
        return cm
    }

    // MARK: 扫描

    func scan(durationMs: Int, completion: @escaping ([[String: Any]], String?) -> Void) {
        scanDurationMs = max(1000, min(30000, durationMs))
        scanCallback = completion
        found.removeAll()
        foundOrder.removeAll()

        let cm = ensureCentral()
        log("开始扫描（\(scanDurationMs)ms）")
        if cm.state == .poweredOn {
            startScanning(cm)
        }
        // 其它状态等 centralManagerDidUpdateState 回调，再决定扫描还是直接回错误
    }

    private func resolveScan(_ message: String?) {
        guard let cb = scanCallback else { return }
        scanCallback = nil
        let devices = foundOrder.compactMap { found[$0] }
        cb(devices, message)
    }

    private func startScanning(_ cm: CBCentralManager) {
        cm.stopScan()
        found.removeAll()
        foundOrder.removeAll()
        cm.scanForPeripherals(
            withServices: nil,
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
        )
        scanWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            cm.stopScan()
            self.log("扫描结束，发现 \(self.foundOrder.count) 台")
            self.resolveScan(nil)
        }
        scanWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(scanDurationMs), execute: work)
    }

    // MARK: 连接

    func connect(identifier: String, completion: @escaping (Bool, String?) -> Void) {
        let cm = ensureCentral()
        guard cm.state == .poweredOn else {
            completion(false, stateMessage())
            return
        }
        if let cached = peripherals[identifier] {
            active = cached
            cached.delegate = self
            log("连接 \(cached.name ?? identifier)")
            cm.connect(cached, options: nil)
            completion(true, nil)
            return
        }
        // 没扫过就直连：iOS 不暴露 MAC，只能用扫描拿到的 identifier。
        // 这里做一次短扫描补齐
        scan(durationMs: 6000) { [weak self] _, _ in
            guard let self = self else { return }
            if let cached = self.peripherals[identifier] {
                self.active = cached
                cached.delegate = self
                self.log("连接 \(cached.name ?? identifier)")
                cm.connect(cached, options: nil)
                completion(true, nil)
            } else {
                completion(false, "没找到这个设备（\(identifier)），先在列表里扫到它再连")
            }
        }
    }

    func disconnect() {
        if let cm = central, let p = active {
            cm.cancelPeripheralConnection(p)
            log("断开 \(p.name ?? "设备")")
        }
        active = nil
        isConnected = false
    }

    // MARK: 写入

    func write(service: String, characteristic: String, hex: String, completion: @escaping (Bool, String?) -> Void) {
        guard let p = active, let services = p.services else {
            completion(false, "还没连接")
            return
        }
        // iOS 的 CBUUID.uuidString 对 16 位 UUID 只给 4 个字符（如 FFFD），
        // 而 JS 传的是 128 位全称（0000fffd-0000-1000-8000-00805f9b34fb）——统一归一化后再比
        let wantSvc = BuickBle.normalizeUuid(service)
        let wantChr = BuickBle.normalizeUuid(characteristic)
        guard let svc = services.first(where: { BuickBle.normalizeUuid($0.uuid.uuidString) == wantSvc }),
              let chars = svc.characteristics,
              let chr = chars.first(where: { BuickBle.normalizeUuid($0.uuid.uuidString) == wantChr }) else {
            completion(false, "找不到指定的服务/特征")
            return
        }
        guard let data = BuickBle.hexToData(hex) else {
            completion(false, "data 必须是十六进制字符串")
            return
        }
        // 有 write 属性就走 withResponse（等 didWriteValueFor 再 resolve），否则用 withoutResponse
        let type: CBCharacteristicWriteType = chr.properties.contains(.write) ? .withResponse : .withoutResponse
        // 注意：这里必须是 "->"；JS 的通知解析只认 "<-"（收到），写成 "<-" 会把我们自己发的帧当成收到的
        log("写 \(characteristic) -> \(hex)")
        if type == .withResponse {
            if let old = writeCompletion { old(false, "被新的写入覆盖") }
            writeCompletion = completion
            p.writeValue(data, for: chr, type: type)
        } else {
            p.writeValue(data, for: chr, type: type)
            completion(true, nil)
        }
    }

    /// 把 4 / 8 位短 UUID 补齐成 128 位全称，便于和 JS 侧比较
    static func normalizeUuid(_ s: String) -> String {
        let u = s.uppercased().replacingOccurrences(of: "0X", with: "")
        if u.count == 4 { return "0000\(u)-0000-1000-8000-00805F9B34FB" }
        if u.count == 8 { return "\(u)-0000-1000-8000-00805F9B34FB" }
        return u
    }

    static func hexToData(_ hex: String) -> Data? {
        let cleaned = hex.replacingOccurrences(of: " ", with: "").replacingOccurrences(of: "0x", with: "")
        guard cleaned.count % 2 == 0, !cleaned.isEmpty else { return nil }
        var data = Data(capacity: cleaned.count / 2)
        var index = cleaned.startIndex
        while index < cleaned.endIndex {
            let next = cleaned.index(index, offsetBy: 2)
            guard let byte = UInt8(cleaned[index..<next], radix: 16) else { return nil }
            data.append(byte)
            index = next
        }
        return data
    }

    static func dataToHex(_ data: Data) -> String {
        return data.map { String(format: "%02X", $0) }.joined(separator: " ")
    }

    // MARK: CBCentralManagerDelegate

    func centralManagerDidUpdateState(_ central: CBCentralManager) {
        let desc: String
        switch central.state {
        case .poweredOn: desc = "poweredOn"
        case .poweredOff: desc = "poweredOff"
        case .unauthorized: desc = "unauthorized"
        case .unsupported: desc = "unsupported"
        case .resetting: desc = "resetting"
        default: desc = "unknown"
        }
        log("蓝牙状态 → \(desc)")
        if central.state == .poweredOn {
            if scanCallback != nil { startScanning(central) }
        } else if scanCallback != nil {
            resolveScan(stateMessage())
        }
    }

    func centralManager(_ central: CBCentralManager,
                        didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any],
                        rssi RSSI: NSNumber) {
        let id = peripheral.identifier.uuidString
        peripherals[id] = peripheral
        let advName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let name = advName ?? peripheral.name ?? "未知设备"
        found[id] = [
            "address": id,
            "name": name,
            "rssi": RSSI.intValue,
        ]
        if !foundOrder.contains(id) { foundOrder.append(id) }
        log("发现 \(name) \(id) rssi=\(RSSI.intValue)")
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        isConnected = true
        active = peripheral
        peripheral.delegate = self
        log("已连接 \(peripheral.name ?? peripheral.identifier.uuidString)")
        peripheral.discoverServices(nil)
    }

    func centralManager(_ central: CBCentralManager,
                        didFailToConnect peripheral: CBPeripheral,
                        error: Error?) {
        isConnected = false
        log("连接失败：\(error?.localizedDescription ?? "未知原因")")
    }

    func centralManager(_ central: CBCentralManager,
                        didDisconnectPeripheral peripheral: CBPeripheral,
                        error: Error?) {
        isConnected = false
        log("已断开 \(peripheral.name ?? "设备")\(error.map { "：\($0.localizedDescription)" } ?? "")")
    }

    // MARK: CBPeripheralDelegate

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        if let error = error {
            log("发现服务失败：\(error.localizedDescription)")
            return
        }
        for service in peripheral.services ?? [] {
            log("服务 \(service.uuid.uuidString)")
            peripheral.discoverCharacteristics(nil, for: service)
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didDiscoverCharacteristicsFor service: CBService,
                    error: Error?) {
        if let error = error {
            log("发现特征失败：\(error.localizedDescription)")
            return
        }
        for chr in service.characteristics ?? [] {
            var flags: [String] = []
            if chr.properties.contains(.read) { flags.append("read") }
            if chr.properties.contains(.write) { flags.append("write") }
            if chr.properties.contains(.writeWithoutResponse) { flags.append("writeNoRsp") }
            if chr.properties.contains(.notify) { flags.append("notify") }
            if chr.properties.contains(.indicate) { flags.append("indicate") }
            log("  特征 \(chr.uuid.uuidString) [\(flags.joined(separator: ","))]")
            if chr.properties.contains(.notify) || chr.properties.contains(.indicate) {
                peripheral.setNotifyValue(true, for: chr)
                log("  订阅 \(chr.uuid.uuidString)")
            }
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didWriteValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard let cb = writeCompletion else { return }
        writeCompletion = nil
        cb(error == nil, error?.localizedDescription)
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didUpdateValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        if let error = error {
            log("收包失败：\(error.localizedDescription)")
            return
        }
        guard let data = characteristic.value else { return }
        log("收 \(characteristic.uuid.uuidString) <- \(BuickBle.dataToHex(data))")
    }
}
