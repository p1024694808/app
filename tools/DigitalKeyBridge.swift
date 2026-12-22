import Foundation
import Capacitor
import Security
import UIKit
import CoreBluetooth
import NetworkExtension
import Compression
import AVFoundation
import CoreMotion

// 蓝牙数字钥匙的 iOS 侧桥接：
//  - 钥匙加密存 Keychain（dkSecureSet / dkSecureGet / dkSecureRemove，自动迁移旧明文）
//  - 内置抓包 VPN 截获 iBuick 上传日志并流式解压提取钥匙
//  - CoreBluetooth 扫描 / 连接 / RSSI 测距（支持靠近自动解锁与离开自动落锁）/ 收发
@objc(DigitalKeyPlugin)
public class DigitalKeyPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "DigitalKeyPlugin"
    public let jsName = "DigitalKey"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "vpnStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startVpn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "stopVpn", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "installCaptureCa", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "checkCaptureCaTrusted", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureImportKey", returnType: CAPPluginReturnPromise),
        // TEMP_KEY_DEBUG
        CAPPluginMethod(name: "captureDebugInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "captureShareLatest", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearCaptures", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dkSecureSet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dkSecureGet", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "dkSecureRemove", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "ibuickInstalled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openIbuick", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openAppSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleStopScan", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleUpdateScanThreshold", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleConnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleTranscript", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleRssi", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleWrite", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "bleDisconnect", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getDrivingContext", returnType: CAPPluginReturnPromise),
    ]

    // MARK: - Keychain 加密存储（替代明文 localStorage）

    private let keychainService = "com.buick.lacrosse3d.dk"

    @objc func dkSecureSet(_ call: CAPPluginCall) {
        guard let key = call.getString("key"), let value = call.getString("value"),
              let data = value.data(using: .utf8) else {
            call.reject("缺少参数")
            return
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: key,
        ]
        SecItemDelete(query as CFDictionary)
        var add = query
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status == errSecSuccess {
            call.resolve()
        } else {
            call.reject("Keychain 存储失败: \(status)")
        }
    }

    @objc func dkSecureGet(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("缺少参数")
            return
        }
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
            kSecAttrAccount as String: key,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        let status = SecItemCopyMatching(query as CFDictionary, &item)
        if status == errSecSuccess, let data = item as? Data, let str = String(data: data, encoding: .utf8) {
            call.resolve(["value": str])
        } else {
            call.resolve(["value": NSNull()])
        }
    }

    @objc func dkSecureRemove(_ call: CAPPluginCall) {
        guard let key = call.getString("key") else {
            call.reject("缺少参数")
            return
        }
        var query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: keychainService,
        ]
        if !key.isEmpty {
            query[kSecAttrAccount as String] = key
        }
        SecItemDelete(query as CFDictionary)
        call.resolve()
    }

    private let vpnProviderBundleId = "com.buick.lacrosse3d.CaptureVPN"

    private struct EmbeddedVpnProvider {
        let bundleId: String
        let url: URL
    }

    private func embeddedProviderInfo() -> EmbeddedVpnProvider? {
        guard let pluginsURL = Bundle.main.builtInPlugInsURL,
              let urls = try? FileManager.default.contentsOfDirectory(at: pluginsURL, includingPropertiesForKeys: nil) else { return nil }
        for url in urls where url.pathExtension == "appex" {
            guard let info = NSDictionary(contentsOf: url.appendingPathComponent("Info.plist")),
                  let ext = info["NSExtension"] as? [String: Any],
                  (ext["NSExtensionPointIdentifier"] as? String) == "com.apple.networkextension.packet-tunnel",
                  let bundleId = info["CFBundleIdentifier"] as? String,
                  !bundleId.isEmpty else { continue }
            return EmbeddedVpnProvider(bundleId: bundleId, url: url)
        }
        return nil
    }

    private func mobileProvisionHasPacketTunnel(in bundleURL: URL) -> Bool? {
        let provURL = bundleURL.appendingPathComponent("embedded.mobileprovision")
        guard let data = try? Data(contentsOf: provURL),
              let startTag = "<plist".data(using: .ascii),
              let endTag = "</plist>".data(using: .ascii),
              let startRange = data.range(of: startTag),
              let endRange = data.range(of: endTag, options: [], in: startRange.lowerBound..<data.endIndex) else {
            return nil
        }
        let plistData = data.subdata(in: startRange.lowerBound..<endRange.upperBound)
        guard let root = try? PropertyListSerialization.propertyList(from: plistData, options: [], format: nil) as? [String: Any],
              let entitlements = root["Entitlements"] as? [String: Any] else {
            return nil
        }
        if let list = entitlements["com.apple.developer.networking.networkextension"] as? [String] {
            return list.contains { $0.hasPrefix("packet-tunnel-provider") }
        }
        if let single = entitlements["com.apple.developer.networking.networkextension"] as? String {
            return single.hasPrefix("packet-tunnel-provider")
        }
        return false
    }

    private func vpnSigningIssue(provider: EmbeddedVpnProvider?) -> String? {
        guard let provider = provider else {
            return "安装包缺少 CaptureVPN 扩展，可能被签名工具剥离"
        }
        if let mainId = Bundle.main.bundleIdentifier, !mainId.isEmpty,
           !provider.bundleId.hasPrefix(mainId + ".") {
            return "签名修改了主包 Bundle ID（\(mainId)），与 CaptureVPN 扩展（\(provider.bundleId)）不匹配"
        }
        if mobileProvisionHasPacketTunnel(in: Bundle.main.bundleURL) == false {
            return "当前签名证书/描述文件缺少 Network Extension（packet-tunnel-provider）权限"
        }
        if mobileProvisionHasPacketTunnel(in: provider.url) == false {
            return "CaptureVPN 扩展签名描述文件缺少 Network Extension（packet-tunnel-provider）权限"
        }
        return nil
    }

    private func isLikelyVpnSigningError(_ error: Error, stage: String, elapsedSec: TimeInterval? = nil, signingIssue: String?) -> Bool {
        if signingIssue != nil { return true }
        let ns = error as NSError
        let desc = ns.localizedDescription.lowercased()
        if desc.contains("entitlement") || desc.contains("code sign") || desc.contains("signing") {
            return true
        }
        if ns.domain == NEVPNErrorDomain {
            if ns.code == NEVPNError.configurationInvalid.rawValue {
                return true
            }
            if ns.code == NEVPNError.configurationReadWriteFailed.rawValue {
                if stage == "loadAll" { return true }
                if stage == "save", let elapsed = elapsedSec, elapsed < 0.35 { return true }
            }
        }
        if ns.domain == "NEConfigurationErrorDomain", (ns.code == 1 || ns.code == 10) {
            if stage == "loadAll" { return true }
            if stage == "save", let elapsed = elapsedSec, elapsed < 0.35 { return true }
        }
        return false
    }

    private func vpnErrorText(_ prefix: String, _ error: Error, hint: String = "") -> String {
        let ns = error as NSError
        var text = "\(prefix)：\(ns.localizedDescription)"
        if !ns.domain.isEmpty { text += "（\(ns.domain) \(ns.code)）" }
        if !hint.isEmpty { text += "；\(hint)" }
        return text
    }

    private func loadCaptureVpn(providerId: String, _ completion: @escaping (NETunnelProviderManager?, Error?) -> Void) {
        NETunnelProviderManager.loadAllFromPreferences { managers, error in
            if let error = error {
                completion(nil, error)
                return
            }
            let matched = (managers ?? []).first {
                ($0.protocolConfiguration as? NETunnelProviderProtocol)?.providerBundleIdentifier == providerId
            }
            completion(matched, nil)
        }
    }

    @objc func vpnStatus(_ call: CAPPluginCall) {
        guard let provider = embeddedProviderInfo() else {
            call.resolve([
                "supported": false,
                "installed": false,
                "active": false,
                "caTrusted": self.isCaptureCaTrusted(),
                "signingIssue": true,
                "errorCode": "VPN_SIGNING_ERROR",
                "message": "安装包缺少 CaptureVPN 扩展，可能被签名工具剥离",
            ])
            return
        }
        loadCaptureVpn(providerId: provider.bundleId) { manager, error in
            if let error = error {
                let signingIssue = self.vpnSigningIssue(provider: provider)
                let isSigning = self.isLikelyVpnSigningError(error, stage: "loadAll", signingIssue: signingIssue)
                let hint = signingIssue ?? (isSigning ? "当前签名/巨魔安装包缺少 Network Extension 权限" : "")
                call.resolve([
                    "supported": false,
                    "installed": false,
                    "active": false,
                    "signingIssue": isSigning,
                    "errorCode": isSigning ? "VPN_SIGNING_ERROR" : "VPN_LOAD_FAILED",
                    "message": self.vpnErrorText("读取 VPN 配置失败", error, hint: hint),
                ])
                return
            }
            let status = manager?.connection.status
            let active = status == .connected || status == .connecting || status == .reasserting
            call.resolve([
                "supported": true,
                "installed": manager != nil,
                "active": active,
                "caTrusted": self.isCaptureCaTrusted(),
                "status": Int(status?.rawValue ?? 0),
            ])
        }
    }

    @objc func startVpn(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let provider = self.embeddedProviderInfo() else {
                call.reject("安装包缺少 CaptureVPN 扩展，可能被签名工具剥离", "VPN_SIGNING_ERROR")
                return
            }
            self.loadCaptureVpn(providerId: provider.bundleId) { existing, error in
                if let error = error {
                    let signingIssue = self.vpnSigningIssue(provider: provider)
                    let isSigning = self.isLikelyVpnSigningError(error, stage: "loadAll", signingIssue: signingIssue)
                    let hint = signingIssue ?? (isSigning ? "当前签名/巨魔安装包缺少 Network Extension 权限，或 CaptureVPN 扩展未正确签名" : "")
                    call.reject(
                        self.vpnErrorText("读取 VPN 配置失败", error, hint: hint),
                        isSigning ? "VPN_SIGNING_ERROR" : "VPN_LOAD_FAILED",
                        error
                    )
                    return
                }
                DispatchQueue.main.async {
                    self.saveAndStartVpn(manager: existing, provider: provider, allowRecreate: true, call: call)
                }
            }
        }
    }

    private func saveAndStartVpn(manager existing: NETunnelProviderManager?, provider: EmbeddedVpnProvider, allowRecreate: Bool, call: CAPPluginCall) {
        let manager = existing ?? NETunnelProviderManager()
        let proto = (manager.protocolConfiguration as? NETunnelProviderProtocol) ?? NETunnelProviderProtocol()
        proto.providerBundleIdentifier = provider.bundleId
        proto.serverAddress = "Buick Capture"
        manager.protocolConfiguration = proto
        manager.localizedDescription = "别克抓包 VPN"
        manager.isEnabled = true
        let saveStart = Date()
        manager.saveToPreferences { saveError in
            if let saveError = saveError {
                if allowRecreate, let existing = existing {
                    existing.removeFromPreferences { _ in
                        DispatchQueue.main.async {
                            self.saveAndStartVpn(manager: nil, provider: provider, allowRecreate: false, call: call)
                        }
                    }
                    return
                }
                let elapsed = Date().timeIntervalSince(saveStart)
                let signingIssue = self.vpnSigningIssue(provider: provider)
                let isSigning = self.isLikelyVpnSigningError(saveError, stage: "save", elapsedSec: elapsed, signingIssue: signingIssue)
                let hint = signingIssue ?? (isSigning
                    ? "当前签名证书或巨魔安装包缺少 Network Extension 权限（或 CaptureVPN 扩展被剥离）"
                    : "若未点允许请重试；若未弹出授权框，请检查签名/巨魔安装包是否带 Network Extension 权限及屏幕使用时间 VPN 限制")
                call.reject(
                    self.vpnErrorText("保存 VPN 配置失败", saveError, hint: hint),
                    isSigning ? "VPN_SIGNING_ERROR" : "VPN_SAVE_FAILED",
                    saveError
                )
                return
            }
            manager.loadFromPreferences { loadError in
                if let loadError = loadError {
                    let signingIssue = self.vpnSigningIssue(provider: provider)
                    let isSigning = self.isLikelyVpnSigningError(loadError, stage: "load", signingIssue: signingIssue)
                    let hint = signingIssue ?? "请到 设置→通用→VPN与设备管理→VPN 删除旧的「别克抓包 VPN」后重试"
                    call.reject(
                        self.vpnErrorText("装载 VPN 配置失败", loadError, hint: hint),
                        isSigning ? "VPN_SIGNING_ERROR" : "VPN_LOAD_FAILED",
                        loadError
                    )
                    return
                }
                do {
                    try manager.connection.startVPNTunnel()
                    call.resolve(["supported": true, "active": true, "message": "VPN 已发起连接"])
                } catch {
                    let signingIssue = self.vpnSigningIssue(provider: provider)
                    let isSigning = self.isLikelyVpnSigningError(error, stage: "start", signingIssue: signingIssue)
                    let hint = signingIssue ?? "请到 设置→通用→VPN与设备管理→VPN 删除旧配置后重试"
                    call.reject(
                        self.vpnErrorText("启动 VPN 失败", error, hint: hint),
                        isSigning ? "VPN_SIGNING_ERROR" : "VPN_START_FAILED",
                        error
                    )
                }
            }
        }
    }

    @objc func stopVpn(_ call: CAPPluginCall) {
        guard let provider = embeddedProviderInfo() else {
            call.resolve(["active": false, "message": "安装包缺少 CaptureVPN 扩展"])
            return
        }
        loadCaptureVpn(providerId: provider.bundleId) { manager, _ in
            manager?.connection.stopVPNTunnel()
            call.resolve(["active": false])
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

    private func isGzipUpload(_ fileURL: URL) -> Bool {
        guard let fh = FileHandle(forReadingAtPath: fileURL.path) else { return false }
        defer { fh.closeFile() }
        let head = fh.readData(ofLength: 65536)
        return head.range(of: Data([0x1f, 0x8b, 0x08])) != nil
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

    private func isCaptureCaTrusted() -> Bool {
        guard let plugIns = Bundle.main.builtInPlugInsURL else { return false }
        let derURL = plugIns.appendingPathComponent("CaptureVPN.appex").appendingPathComponent("ca.der")
        guard let derData = try? Data(contentsOf: derURL),
              let cert = SecCertificateCreateWithData(nil, derData as CFData) else {
            return false
        }
        var trust: SecTrust?
        let policy = SecPolicyCreateSSL(true, nil)
        guard SecTrustCreateWithCertificates(cert, policy, &trust) == errSecSuccess,
              let secTrust = trust else {
            return false
        }
        return SecTrustEvaluateWithError(secTrust, nil)
    }

    @objc func checkCaptureCaTrusted(_ call: CAPPluginCall) {
        call.resolve(["trusted": isCaptureCaTrusted()])
    }

    @objc func installCaptureCa(_ call: CAPPluginCall) {
        let stamp = Int(Date().timeIntervalSince1970 * 1000)
        guard let url = URL(string: "http://127.0.0.1:8899/ca.crt?t=\(stamp)") else {
            call.reject("证书地址无效")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:], completionHandler: nil)
            call.resolve(["opened": true])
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

    private func regexMatches(_ pattern: String, in text: String) -> [NSTextCheckingResult] {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: []) else { return [] }
        let ns = text as NSString
        return regex.matches(in: text, options: [], range: NSRange(location: 0, length: ns.length))
    }

    private func regexGroup(at match: NSTextCheckingResult, in text: String) -> String? {
        guard match.numberOfRanges > 1 else { return nil }
        let r = match.range(at: 1)
        guard r.location != NSNotFound else { return nil }
        return (text as NSString).substring(with: r)
    }

    private func regexGroup(_ pattern: String, in text: String) -> String? {
        regexMatches(pattern, in: text).first.flatMap { regexGroup(at: $0, in: text) }
    }

    private func lastRegexGroup(_ pattern: String, in text: String) -> String? {
        regexMatches(pattern, in: text).last.flatMap { regexGroup(at: $0, in: text) }
    }

    private func mostCommonRegexGroup(_ pattern: String, in text: String) -> String? {
        var counts: [String: Int] = [:]
        for match in regexMatches(pattern, in: text) {
            if let value = regexGroup(at: match, in: text) {
                counts[value, default: 0] += 1
            }
        }
        return counts.max(by: { $0.value < $1.value })?.key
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
                if let bleName = mostCommonRegexGroup("(SGM[0-9A-Fa-f]{6})", in: text) {
                    material["bleName"] = bleName.uppercased()
                }
                if let validTime = regexGroup("validTime:([0-9]+)", in: tail) { material["validTime"] = validTime }
                if let cp = regexGroup("consistentParameter:([0-9A-Fa-f]+)", in: tail) { material["consistentParameter"] = cp.uppercased() }
                if let sha = regexGroup("sha256:([0-9A-Fa-f]{64})", in: tail) { material["sha256"] = sha.uppercased() }
                if let cap = regexGroup("(?:getCardAuthParameter|cardAuthParam(?:eter)?)[:=]\\s*([0-9A-Fa-f]{60})", in: tail) {
                    material["cardAuthParam"] = cap.uppercased()
                }
                if let duidHex = regexGroup("duidHex[:=]\\s*([0-9A-Fa-f]{8,64})", in: tail),
                   let data = BuickBle.hexToData(duidHex),
                   let duidStr = String(data: data, encoding: .utf8), !duidStr.isEmpty {
                    material["duid"] = duidStr
                } else if let duid = regexGroup("\\bduid[:=]\\s*([A-Za-z0-9_-]{8,32})", in: tail) {
                    material["duid"] = duid
                }
                // iOS 日志不输出 duid：记下钥匙绑定的设备 ID（ownerQueryCardAndKey 的 activeDevice / ownerCreateSGMKey 的 deviceId），
                // 由前端按几种猜测规则推算 cardAuthParam 并在连车时逐个尝试
                let devText = tail.contains("activeDevice") || tail.contains("\"deviceId\"") ? tail : String(text.suffix(300_000))
                // G107 是 iBuick 日志里每条请求都带的设备标识（与 activeDevice 相同），作为兜底来源
                if let dev = regexGroup("activeDevice[\"\\s:]+([0-9A-Fa-f]{32})", in: devText)
                    ?? regexGroup("\"deviceId\"\\s*:\\s*\"([0-9A-Fa-f]{32})\"", in: devText)
                    ?? regexGroup("G107[\"\\s:]+([0-9A-Fa-f]{32})", in: String(text.suffix(600_000))) {
                    material["deviceId"] = dev.uppercased()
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
        var latestVkId = ""
        var latestDeviceId = ""
        var bleNameCounts: [String: Int] = [:]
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
            if let id = lastRegexGroup("(?i)vkid[:：]\\s*([0-9a-f]{16})", in: window) {
                latestVkId = id.uppercased()
            }
            // 全流追踪 deviceId (G107/activeDevice) 与车端蓝牙名 (SGMxxxxxx)，避免超出 14KB 滑动窗口导致丢字段
            if let dev = lastRegexGroup("activeDevice[\"\\s:]+([0-9A-Fa-f]{32})", in: text)
                ?? lastRegexGroup("\"deviceId\"\\s*:\\s*\"([0-9A-Fa-f]{32})\"", in: text)
                ?? lastRegexGroup("G107[\"\\s:]+([0-9A-Fa-f]{32})", in: text) {
                latestDeviceId = dev.uppercased()
            }
            for match in regexMatches("(SGM[0-9A-Fa-f]{6})", in: text) {
                if let bn = regexGroup(at: match, in: text)?.uppercased() {
                    bleNameCounts[bn, default: 0] += 1
                }
            }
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
        if var mat = latestMaterial {
            if (mat["deviceId"] as? String ?? "").isEmpty && !latestDeviceId.isEmpty {
                mat["deviceId"] = latestDeviceId
            }
            if (mat["bleName"] as? String ?? "").isEmpty,
               let bestBle = bleNameCounts.max(by: { $0.value < $1.value })?.key {
                mat["bleName"] = bestBle
            }
            if !latestVkId.isEmpty,
               let materialId = (mat["vkId"] as? String)?.uppercased(),
               materialId != latestVkId {
                return (nil, "日志当前钥匙 ID 是 \(latestVkId)，但抓到的添加物料是旧钥匙 \(materialId)；已拒绝旧钥匙")
            }
            return (mat, "")
        }
        if totalBytes == 0 && decodeFailed { return (nil, "解压失败") }
        return (nil, "日志里没有找到钥匙物料（日志大小 \(totalBytes) 字节）")
    }

    private func clearLocalCaptureFiles() {
        for file in captureFiles() {
            try? FileManager.default.removeItem(at: file)
        }
    }

    @objc func clearCaptures(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            // VPN 扩展自己的 storeDir 也要清，避免 App 侧清空后又从扩展缓存回退到旧抓包。
            _ = self.httpGetSync("http://127.0.0.1:8899/captures/clear", timeout: 3)
            self.clearLocalCaptureFiles()
            call.resolve(["cleared": true])
        }
    }

    // 导出最近一份 iBuick 日志上传抓包文件（不删除、不导入钥匙），用于对照官方 BLE 行为。
    @objc func captureShareLatest(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            var sources: [(name: String, url: URL)] = []
            // 导出时同样优先真正的 gzip 日志，避免把 uploadId JSON 当成日志分享。
            for file in self.captureFiles().filter({ self.isGzipUpload($0) }).prefix(3) {
                sources.append((file.lastPathComponent, file))
            }
            if sources.isEmpty {
                for file in self.captureFiles().prefix(3) {
                    sources.append((file.lastPathComponent, file))
                }
            }
            if sources.isEmpty {
                for name in self.remoteCaptureList().prefix(8) {
                    let safe = (name as NSString).lastPathComponent
                    if let tmp = self.httpDownloadToTempSync("http://127.0.0.1:8899/captures/\(safe)", timeout: 25) {
                        if self.isGzipUpload(tmp) {
                            sources.append((safe, tmp))
                        } else {
                            try? FileManager.default.removeItem(at: tmp)
                        }
                    }
                }
            }
            guard !sources.isEmpty else {
                call.reject("还没有抓到上传日志：请保持抓包 VPN 开启，在 iBuick 提交一次日志后再点导出")
                return
            }
            // captureFiles()/remoteCaptureList() 都是新→旧；按最新前三个导出，避免旧的大文件挤掉新日志。
            let files: [(name: String, url: URL, size: Int)] = sources.prefix(3).map { item in
                let size = (try? FileManager.default.attributesOfItem(atPath: item.url.path)[.size] as? NSNumber)?.intValue ?? 0
                return (item.name, item.url, size)
            }
            let size = files.first?.size ?? 0
            DispatchQueue.main.async {
                guard let vc = self.bridge?.viewController else {
                    call.reject("无法打开分享界面")
                    return
                }
                let av = UIActivityViewController(activityItems: files.map { $0.url }, applicationActivities: nil)
                if let pop = av.popoverPresentationController {
                    pop.sourceView = vc.view
                    pop.sourceRect = CGRect(x: vc.view.bounds.midX, y: vc.view.bounds.midY, width: 0, height: 0)
                    pop.permittedArrowDirections = []
                }
                vc.present(av, animated: true) {
                    call.resolve(["file": files.first?.name ?? "", "size": size, "count": files.count])
                }
            }
        }
    }

    private func captureTimestampMs(_ name: String) -> Int64 {
        // upload-<ms>-<rand>.bin
        let trimmed = name.replacingOccurrences(of: "upload-", with: "")
        let head = trimmed.split(separator: "-").first.map(String.init) ?? ""
        return Int64(head) ?? 0
    }

    @objc func captureImportKey(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async {
            var seenNames = Set<String>()
            var sources: [(name: String, url: URL, cleanup: Bool, stamp: Int64)] = []
            // 同时检查本地 App Group 与 VPN 扩展本地接口（127.0.0.1:8899），避免重签/巨魔环境下 App Group 未同步漏抓
            for file in self.captureFiles().filter({ self.isGzipUpload($0) }).prefix(6) {
                let name = file.lastPathComponent
                seenNames.insert(name)
                let mtimeMs = Int64(((try? file.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate?.timeIntervalSince1970) ?? 0) * 1000)
                let stamp = max(self.captureTimestampMs(name), mtimeMs)
                sources.append((name, file, false, stamp))
            }
            for name in self.remoteCaptureList().prefix(6) {
                let safe = (name as NSString).lastPathComponent
                if seenNames.contains(safe) { continue }
                if let tmp = self.httpDownloadToTempSync("http://127.0.0.1:8899/captures/\(safe)", timeout: 25) {
                    if self.isGzipUpload(tmp) {
                        seenNames.insert(safe)
                        sources.append((safe, tmp, true, self.captureTimestampMs(safe)))
                    } else {
                        try? FileManager.default.removeItem(at: tmp)
                    }
                }
            }
            defer {
                for src in sources where src.cleanup {
                    try? FileManager.default.removeItem(at: src.url)
                }
            }
            sources.sort { $0.stamp > $1.stamp }
            if sources.isEmpty {
                call.reject("还没有抓到上传日志：请保持抓包 VPN 开启，在 iBuick 提交一次日志后再点导入")
                return
            }
            // 同一次上传可能拆分多个 gzip（或末尾附带无钥匙状态包）；仅允许检查距最新包 120 秒内的同一批次，
            // 且 parseUploadFile 严格校验 materialId == latestVkId，绝不回退旧抓包。
            let newestStamp = sources[0].stamp
            let batch = sources.prefix(4).filter { newestStamp == 0 || $0.stamp == 0 || (newestStamp - $0.stamp) <= 120_000 }
            var firstErr = ""
            for src in batch {
                let (material, err) = self.parseUploadFile(src.url)
                if let material = material {
                    _ = self.httpGetSync("http://127.0.0.1:8899/captures/clear", timeout: 2)
                    self.clearLocalCaptureFiles()
                    call.resolve(["material": material, "file": src.name])
                    return
                }
                if err.contains("已拒绝旧钥匙") {
                    call.reject(err)
                    return
                }
                if firstErr.isEmpty { firstErr = err }
            }
            call.reject(firstErr.isEmpty ? "抓到的文件里没有找到钥匙物料" : firstErr)
        }
    }

    // TEMP_KEY_DEBUG_START
    private func debugDecodeUploadText(_ fileURL: URL) -> (String?, String) {
        guard let data = try? Data(contentsOf: fileURL) else { return (nil, "读取抓包失败") }
        guard let gzRange = data.range(of: Data([0x1f, 0x8b, 0x08])),
              let offset = gzipPayloadOffset(in: data, gzStart: gzRange.lowerBound),
              offset < data.count else { return (nil, "不是 gzip 抓包") }
        let compressed = data.subdata(in: offset..<data.count)
        let capacity = 128 * 1024 * 1024
        let dst = UnsafeMutablePointer<UInt8>.allocate(capacity: capacity)
        defer { dst.deallocate() }
        let decoded = compressed.withUnsafeBytes { raw -> Int in
            guard let src = raw.bindMemory(to: UInt8.self).baseAddress else { return 0 }
            return compression_decode_buffer(dst, capacity, src, compressed.count, nil, COMPRESSION_ZLIB)
        }
        guard decoded > 0 else { return (nil, "日志解压失败或超过调试上限") }
        return (String(decoding: Data(bytes: dst, count: decoded), as: UTF8.self), "")
    }

    private func debugAddBlocks(from text: String, currentVkId: String) -> [[String: Any]] {
        var blocks: [[String: Any]] = []
        var searchStart = text.startIndex
        var index = 0
        while index < 80, let range = text.range(of: "添加钥匙", options: [], range: searchStart..<text.endIndex) {
            index += 1
            let tail = String(text[range.lowerBound...].prefix(9000))
            if let id = regexGroup("(?i)vkid[:：]\\s*([0-9a-f]{16})", in: tail) {
                let vkId = id.uppercased()
                var block: [String: Any] = [
                    "index": index,
                    "vkId": vkId,
                    "matchesCurrent": currentVkId == vkId,
                    "hasVk": regexGroup("(?i)vk[:：]\\s*[0-9A-Fa-f]{512}", in: tail) != nil,
                    "hasCsk": regexGroup("(?i)csk[:：]\\s*[0-9A-Fa-f]{64}", in: tail) != nil,
                    "hasGuid": regexGroup("(?i)guid[:：]\\s*[A-Za-z0-9]+", in: tail) != nil,
                    "hasCardAuthParam": regexGroup("(?i)(?:getCardAuthParameter|cardAuthParam(?:eter)?)[:：]\\s*[0-9A-Fa-f]{60}", in: tail) != nil,
                ]
                let devText = tail.contains("activeDevice") || tail.contains("deviceId") ? tail : String(text.suffix(300_000))
                if let dev = regexGroup("activeDevice[\"\\s:]+([0-9A-Fa-f]{32})", in: devText)
                    ?? regexGroup("\\\"deviceId\\\"\\s*:\\s*\\\"([0-9A-Fa-f]{32})\\\"", in: devText)
                    ?? regexGroup("G107[\"\\s:]+([0-9A-Fa-f]{32})", in: devText) {
                    block["deviceFingerprint"] = String(dev.suffix(8)).uppercased()
                }
                if let vin = regexGroup("(?i)vin[:：]\\s*([A-Z0-9]{17})", in: tail) {
                    block["vinSuffix"] = String(vin.suffix(6))
                }
                blocks.append(block)
            }
            searchStart = range.upperBound
        }
        return blocks
    }

    @objc func captureDebugInfo(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let files = Array(self.captureFiles().prefix(4))
            if files.isEmpty {
                call.reject("还没有抓包文件")
                return
            }
            let iso = ISO8601DateFormatter()
            var summaries: [[String: Any]] = []
            var latest: [String: Any]?
            for (index, file) in files.enumerated() {
                let attrs = try? file.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey])
                var summary: [String: Any] = [
                    "index": index + 1,
                    "file": file.lastPathComponent,
                    "mtime": iso.string(from: (attrs?.contentModificationDate ?? Date())),
                    "size": attrs?.fileSize ?? 0,
                ]
                if !self.isGzipUpload(file) {
                    summary["error"] = "非 gzip 上传请求（可能是 JSON 确认）"
                    summary["currentVkId"] = ""
                    summary["addCount"] = 0
                    summary["latestBlockVkId"] = ""
                    summary["materialMatchesCurrent"] = false
                    summaries.append(summary)
                    continue
                }
                let (text, error) = self.debugDecodeUploadText(file)
                if let text = text {
                    let current = self.lastRegexGroup("(?i)vkid[:：]\\s*([0-9a-f]{16})", in: text)?.uppercased() ?? ""
                    let blocks = self.debugAddBlocks(from: text, currentVkId: current)
                    let lastId = (blocks.last?["vkId"] as? String) ?? ""
                    summary["error"] = ""
                    summary["currentVkId"] = current
                    summary["addCount"] = blocks.count
                    summary["latestBlockVkId"] = lastId
                    summary["materialMatchesCurrent"] = !current.isEmpty && !lastId.isEmpty && current == lastId
                    if latest == nil {
                        var latestObject: [String: Any] = [
                            "file": file.lastPathComponent,
                            "mtime": summary["mtime"] ?? "",
                            "size": summary["size"] ?? 0,
                            "currentVkId": current,
                            "addCount": blocks.count,
                            "latestBlockVkId": lastId,
                            "materialMatchesCurrent": summary["materialMatchesCurrent"] ?? false,
                            "blocks": blocks,
                        ]
                        if let dev = self.lastRegexGroup("(?i)G107[\"\\s:]+([0-9A-Fa-f]{32})", in: text) {
                            latestObject["logDeviceFingerprint"] = String(dev.suffix(8)).uppercased()
                        }
                        latest = latestObject
                    }
                } else {
                    summary["error"] = error
                    summary["currentVkId"] = ""
                    summary["addCount"] = 0
                    summary["latestBlockVkId"] = ""
                    summary["materialMatchesCurrent"] = false
                }
                summaries.append(summary)
            }
            var result: [String: Any] = [
                "ok": true,
                "generatedAt": iso.string(from: Date()),
                "files": summaries,
            ]
            if let latest = latest { result["latest"] = latest }
            call.resolve(result)
        }
    }
    // TEMP_KEY_DEBUG_END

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
        // iOS 不允许直接跳到别的 App 的权限页；先尝试系统蓝牙权限列表，最后回退到本 App 设置。
        let candidates = [
            "App-Prefs:root=Privacy&path=Bluetooth",
            "App-Prefs:root=Bluetooth",
            "App-Prefs:",
            UIApplication.openSettingsURLString,
        ]
        DispatchQueue.main.async {
            func attempt(_ index: Int) {
                guard index < candidates.count, let url = URL(string: candidates[index]) else {
                    call.reject("请到系统设置 → 隐私与安全性 → 蓝牙里关闭 iBuick")
                    return
                }
                UIApplication.shared.open(url, options: [:]) { ok in
                    if ok {
                        call.resolve(["opened": true])
                    } else {
                        attempt(index + 1)
                    }
                }
            }
            attempt(0)
        }
    }

    @objc func bleScan(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleScan(call) }
            return
        }
        let duration = call.getInt("durationMs") ?? 8000
        let stopOnRssi = call.getInt("stopOnRssi") ?? Int.min
        let targetAddress = call.getString("targetAddress") ?? ""
        let targetName = call.getString("targetName") ?? ""
        BuickBle.shared.scan(durationMs: duration, stopOnRssi: stopOnRssi, targetAddress: targetAddress, targetName: targetName) { devices, message in
            call.resolve([
                "devices": devices,
                "count": devices.count,
                "message": message ?? "",
            ])
        }
    }

    @objc func bleStopScan(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleStopScan(call) }
            return
        }
        BuickBle.shared.stopScan()
        call.resolve(["stopped": true])
    }

    @objc func bleUpdateScanThreshold(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleUpdateScanThreshold(call) }
            return
        }
        let stopOnRssi = call.getInt("stopOnRssi") ?? Int.min
        let triggered = BuickBle.shared.updateScanThreshold(stopOnRssi)
        call.resolve(["updated": true, "triggered": triggered])
    }

    @objc func bleRssi(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleRssi(call) }
            return
        }
        BuickBle.shared.readRssi { rssi, connected in
            call.resolve(["rssi": rssi, "connected": connected])
        }
    }

    @objc func bleConnect(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleConnect(call) }
            return
        }
        guard let address = call.getString("address"), !address.isEmpty else {
            call.reject("缺少设备标识")
            return
        }
        BuickBle.shared.connect(identifier: address) { connected, message in
            call.resolve([
                "connected": connected,
                "startSeq": BuickBle.shared.connectStartSeq,
                "transcript": BuickBle.shared.transcriptSnapshot(),
                "message": message ?? "",
            ])
        }
    }

    @objc func bleTranscript(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleTranscript(call) }
            return
        }
        let since = Int64(call.getInt("since") ?? 0)
        let waitMs = call.getInt("waitMs") ?? 0
        BuickBle.shared.whenChanged(since: since, waitMs: waitMs) {
            self.resolveBleTranscript(call, since: since)
        }
    }

    private func resolveBleTranscript(_ call: CAPPluginCall, since: Int64) {
        let delta = BuickBle.shared.transcriptSince(since)
        var out: [String: Any] = [
            "supportsWait": true,
            "connected": BuickBle.shared.isConnected,
            "connecting": BuickBle.shared.isConnecting,
            "btEnabled": BuickBle.shared.btEnabled,
            "disconnectReason": BuickBle.shared.disconnectReason,
            "disconnectCode": BuickBle.shared.disconnectCode,
            "seq": delta.seq,
            "lines": delta.lines,
            "transcript": delta.lines,
        ]
        if let svc = BuickBle.shared.activeServiceUuid {
            out["serviceUuid"] = svc
        }
        call.resolve(out)
    }

    @objc func bleWrite(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleWrite(call) }
            return
        }
        guard let service = call.getString("service"),
              let characteristic = call.getString("characteristic"),
              let payload = call.getString("data") ?? call.getString("hex") else {
            call.reject("需要 service / characteristic / data")
            return
        }
        let compact = call.getBool("compact") == true
        let reliable = call.getBool("reliable") == true
        BuickBle.shared.write(service: service, characteristic: characteristic, hex: payload, reliable: reliable) { ok, message in
            var result: [String: Any] = ["ok": ok, "message": message ?? "", "connected": BuickBle.shared.isConnected,
                                         "writeMode": BuickBle.shared.lastWriteUsedNoResponse ? "nr" : "wr"]
            if !compact { result["transcript"] = BuickBle.shared.transcriptSnapshot() }
            call.resolve(result)
        }
    }

    private static let motionQueue = OperationQueue()
    private static let motionManager = CMMotionActivityManager()
    private static var lastAutomotive = false
    private static var lastMotionCheckAt: Date = .distantPast

    private func isCarAudioRouteActive() -> Bool {
        let outputs = AVAudioSession.sharedInstance().currentRoute.outputs
        let carNameHints = ["buick", "cadillac", "chevrolet", "sgm", "onstar", "carplay", "mybuick", "handsfree", "car audio", "别克", "凯迪拉克", "雪佛兰", "车载"]
        for port in outputs {
            if port.portType == .carAudio { return true }
            if port.portType == .bluetoothHFP || port.portType == .bluetoothA2DP {
                let lower = port.portName.lowercased()
                if carNameHints.contains(where: { lower.contains($0) }) { return true }
            }
        }
        return false
    }

    @objc func getDrivingContext(_ call: CAPPluginCall) {
        let carAudio = isCarAudioRouteActive()
        var automotive = Self.lastAutomotive
        // 仅在系统已授权运动与健身权限时静默读取最近驾驶态，绝不主动弹权限框
        if CMMotionActivityManager.isActivityAvailable(),
           CMMotionActivityManager.authorizationStatus() == .authorized,
           Date().timeIntervalSince(Self.lastMotionCheckAt) >= 4 {
            Self.lastMotionCheckAt = Date()
            let now = Date()
            Self.motionManager.queryActivityStarting(from: now.addingTimeInterval(-25), to: now, to: Self.motionQueue) { activities, _ in
                if let latest = activities?.last {
                    Self.lastAutomotive = latest.automotive && latest.confidence != .low
                }
                call.resolve([
                    "carAudio": carAudio,
                    "carMode": false,
                    "automotive": Self.lastAutomotive,
                    "interconnectActive": false,
                ])
            }
            return
        }
        call.resolve([
            "carAudio": carAudio,
            "carMode": false,
            "automotive": automotive,
            "interconnectActive": false,
        ])
    }

    @objc func bleDisconnect(_ call: CAPPluginCall) {
        guard Thread.isMainThread else {
            DispatchQueue.main.async { self.bleDisconnect(call) }
            return
        }
        BuickBle.shared.disconnect()
        call.resolve(["connected": false])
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
    private var scanStopOnRssi: Int = Int.min
    private var scanTargetAddress: String = ""
    private var scanTargetName: String = ""
    private var scanWork: DispatchWorkItem?
    private var peripherals: [String: CBPeripheral] = [:]
    private var found: [String: [String: Any]] = [:]
    private var foundOrder: [String] = []
    private struct TranscriptEntry {
        let seq: Int64
        let line: String
    }

    private var active: CBPeripheral?
    private var entries: [TranscriptEntry] = []
    private var nextSeq: Int64 = 1
    private let maxTranscript = 1200
    private var writeCompletion: ((Bool, String?) -> Void)?
    private var writeTimeoutWork: DispatchWorkItem?
    private var pendingNoRespWrite: (characteristic: CBCharacteristic, data: Data, completion: (Bool, String?) -> Void)?
    private var noRespTimeoutWork: DispatchWorkItem?
    private(set) var lastWriteUsedNoResponse = false
    private var rssiCompletion: ((Int, Bool) -> Void)?
    private var rssiTimeoutWork: DispatchWorkItem?
    private var fffcReady = false
    private var pendingFffe: CBCharacteristic?
    private var fffcFallbackWork: DispatchWorkItem?

    private(set) var isConnected = false
    private(set) var isConnecting = false
    private(set) var activeServiceUuid: String?
    private(set) var connectStartSeq: Int64 = 0
    private(set) var disconnectReason = ""
    private(set) var disconnectCode = 0
    var btEnabled: Bool { central?.state == .poweredOn }

    private func stamp() -> String {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss"
        return f.string(from: Date())
    }

    // 等待下一次通知或状态变化。只唤醒读取方，不在回调内消费数据。
    private var pendingRead: (() -> Void)?
    private var readDeadline: DispatchWorkItem?

    private func wakeReader() {
        readDeadline?.cancel()
        readDeadline = nil
        let callback = pendingRead
        pendingRead = nil
        callback?()
    }

    func whenChanged(since: Int64, waitMs: Int, completion: @escaping () -> Void) {
        guard waitMs > 0, isConnected, since == nextSeq - 1 else {
            completion()
            return
        }
        wakeReader()
        pendingRead = completion
        let timer = DispatchWorkItem { [weak self] in self?.wakeReader() }
        readDeadline = timer
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(min(waitMs, 250)), execute: timer)
    }

    private func log(_ text: String) {
        entries.append(TranscriptEntry(seq: nextSeq, line: "[\(stamp())] \(text)"))
        nextSeq += 1
        if entries.count > maxTranscript {
            entries.removeFirst(entries.count - maxTranscript)
        }
        wakeReader()
    }

    func transcriptSnapshot() -> [String] { entries.map { $0.line } }

    func transcriptSince(_ sinceSeq: Int64) -> (seq: Int64, lines: [String]) {
        let latest = nextSeq - 1
        let lines: [String] = latest == sinceSeq ? [] : entries.filter { $0.seq > sinceSeq }.map { $0.line }
        return (latest, lines)
    }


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

    func scan(durationMs: Int, stopOnRssi: Int = Int.min, targetAddress: String = "", targetName: String = "", completion: @escaping ([[String: Any]], String?) -> Void) {
        if scanCallback != nil { resolveScan("扫描已取消") }
        scanDurationMs = max(1000, min(30000, durationMs))
        scanStopOnRssi = stopOnRssi
        scanTargetAddress = targetAddress.uppercased()
        scanTargetName = targetName.uppercased()
        scanCallback = completion
        found.removeAll()
        foundOrder.removeAll()

        let cm = ensureCentral()
        switch cm.state {
        case .poweredOn: startScanning(cm)
        case .unknown, .resetting:
            let work = DispatchWorkItem { [weak self] in
                self?.resolveScan("蓝牙初始化超时，请重试")
            }
            scanWork = work
            DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
        default: resolveScan(stateMessage())
        }
    }

    func stopScan() {
        scanWork?.cancel()
        scanWork = nil
        if central?.state == .poweredOn { central?.stopScan() }
        resolveScan(nil)
    }

    func updateScanThreshold(_ stopOnRssi: Int) -> Bool {
        scanStopOnRssi = stopOnRssi
        guard scanCallback != nil, stopOnRssi > Int.min else { return false }
        for id in foundOrder {
            if let dev = found[id], matchesScanTarget(id: id, name: (dev["name"] as? String) ?? ""),
               let rssi = dev["rssi"] as? Int, rssi >= stopOnRssi {
                stopScan()
                return true
            }
        }
        return false
    }

    private func isBuickCar(id: String, name: String, advServices: [CBUUID]) -> Bool {
        let upName = name.uppercased()
        let upId = id.uppercased()
        if !scanTargetAddress.isEmpty && upId == scanTargetAddress { return true }
        if !scanTargetName.isEmpty && upName == scanTargetName { return true }
        if upName.hasPrefix("SGM") { return true }
        if advServices.contains(where: { BuickBle.normalizeUuid($0.uuidString).hasPrefix("0236FFF0") }) { return true }
        return false
    }

    private func matchesScanTarget(id: String, name: String) -> Bool {
        let upName = name.uppercased()
        let upId = id.uppercased()
        // 优先匹配车端固定广播名 SGMxxxxxx（iOS 的 peripheral UUID 可能轮换），其次匹配 UUID
        if !scanTargetName.isEmpty {
            if upName == scanTargetName { return true }
            // 尚未收到真实名称（SGM-BLE 占位）时不提前命中，等扫描响应包带回真名再停扫
            if upName == "SGM-BLE" || upName.isEmpty { return false }
            return false
        }
        if !scanTargetAddress.isEmpty && upId == scanTargetAddress { return true }
        return scanTargetAddress.isEmpty && scanTargetName.isEmpty && upName.hasPrefix("SGM")
    }

    func readRssi(completion: @escaping (Int, Bool) -> Void) {
        guard let p = active, isConnected else {
            completion(127, false)
            return
        }
        if let old = rssiCompletion {
            rssiTimeoutWork?.cancel()
            rssiCompletion = nil
            old(127, isConnected)
        }
        rssiCompletion = completion
        let timeout = DispatchWorkItem { [weak self] in
            guard let self = self, let cb = self.rssiCompletion else { return }
            self.rssiCompletion = nil
            cb(127, self.isConnected)
        }
        rssiTimeoutWork = timeout
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(1500), execute: timeout)
        p.readRSSI()
    }

    private func resolveScan(_ message: String?) {
        guard let cb = scanCallback else { return }
        scanWork?.cancel()
        scanWork = nil
        scanCallback = nil
        let devices = message == nil ? foundOrder.compactMap { found[$0] } : []
        cb(devices, message)
    }

    private func startScanning(_ cm: CBCentralManager) {
        cm.stopScan()
        found.removeAll()
        foundOrder.removeAll()
        // 补充检索已被 iOS 系统级连接的车辆（已连接设备不会出现在常规广播扫描结果中）
        let icceSvc = CBUUID(string: "0236FFF0-CF3A-11E1-EFDE-0002A5D5C51B")
        for connected in cm.retrieveConnectedPeripherals(withServices: [icceSvc]) {
            let id = connected.identifier.uuidString
            let name = connected.name ?? ""
            let displayName = name.isEmpty ? "SGM-BLE" : name
            peripherals[id] = connected
            found[id] = [
                "address": id,
                "name": displayName,
                "rssi": -65,
            ]
            if !foundOrder.contains(id) { foundOrder.append(id) }
            if scanStopOnRssi > Int.min && -65 >= scanStopOnRssi && matchesScanTarget(id: id, name: displayName) {
                resolveScan(nil)
                return
            }
        }
        cm.scanForPeripherals(
            withServices: nil,
            options: [CBCentralManagerScanOptionAllowDuplicatesKey: true]
        )
        scanWork?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            cm.stopScan()
            self.resolveScan(nil)
        }
        scanWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(scanDurationMs), execute: work)
    }

    // MARK: 连接

    private func beginConnect(_ peripheral: CBPeripheral, cm: CBCentralManager) {
        if let prev = active, prev !== peripheral {
            prev.delegate = nil
            cm.cancelPeripheralConnection(prev)
        }
        fffcFallbackWork?.cancel()
        fffcFallbackWork = nil
        pendingFffe = nil
        fffcReady = false
        activeServiceUuid = nil
        isConnected = false
        disconnectReason = ""
        disconnectCode = 0
        isConnecting = true
        connectStartSeq = nextSeq - 1
        active = peripheral
        peripheral.delegate = self
        cm.connect(peripheral, options: nil)
    }

    func connect(identifier: String, completion: @escaping (Bool, String?) -> Void) {
        let cm = ensureCentral()
        guard cm.state == .poweredOn else {
            completion(false, stateMessage())
            return
        }
        if let cached = peripherals[identifier] {
            beginConnect(cached, cm: cm)
            completion(true, nil)
            return
        }
        if let uuid = UUID(uuidString: identifier),
           let retrieved = cm.retrievePeripherals(withIdentifiers: [uuid]).first {
            peripherals[identifier] = retrieved
            beginConnect(retrieved, cm: cm)
            completion(true, nil)
            return
        }
        // 没扫过就直连：iOS 不暴露 MAC，做一次短扫描补齐
        scan(durationMs: 6000, targetAddress: identifier) { [weak self] _, error in
            if let error = error { completion(false, error); return }
            guard let self = self else { return }
            if let cached = self.peripherals[identifier] {
                self.beginConnect(cached, cm: cm)
                completion(true, nil)
            } else {
                completion(false, "没找到这个设备（\(identifier)），请靠近车辆重试")
            }
        }
    }

    func disconnect() {
        if scanCallback != nil {
            if central?.state == .poweredOn { central?.stopScan() }
            resolveScan("扫描已取消")
        }
        if let cm = central, cm.state == .poweredOn, let p = active {
            cm.cancelPeripheralConnection(p)
        }
        clearConnection()
        log("连接断开")
    }

    private func clearConnection() {
        fffcFallbackWork?.cancel()
        fffcFallbackWork = nil
        pendingFffe = nil
        fffcReady = false
        active?.delegate = nil
        active = nil
        activeServiceUuid = nil
        isConnected = false
        isConnecting = false
        writeTimeoutWork?.cancel()
        writeTimeoutWork = nil
        noRespTimeoutWork?.cancel()
        noRespTimeoutWork = nil
        rssiTimeoutWork?.cancel()
        rssiTimeoutWork = nil
        let write = writeCompletion
        let read = rssiCompletion
        let noResp = pendingNoRespWrite
        writeCompletion = nil
        rssiCompletion = nil
        pendingNoRespWrite = nil
        wakeReader()
        write?(false, "蓝牙连接已断开")
        noResp?.completion(false, "蓝牙连接已断开")
        read?(127, false)
    }

    // MARK: 写入

    func write(service: String, characteristic: String, hex: String, reliable: Bool = false, completion: @escaping (Bool, String?) -> Void) {
        guard isConnected, let p = active, let services = p.services else {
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
        guard chr.properties.contains(.write) || chr.properties.contains(.writeWithoutResponse) else {
            completion(false, "指定的特征不可写")
            return
        }
        // 官方 iPhone HCI 实测：FFFD 上从 0208、177 字节 GetProcessData、66 字节 Auth、
        // 193 字节 ReadBinary 到会话帧，全部是 ATT Write Command（0x52，无响应）。
        // 之前 >96B 强制 withResponse（0x12）虽能认证，但车端会额外发 020154/0303 等事件。
        let maxNoResp = p.maximumWriteValueLength(for: .withoutResponse)
        let useNoResp = chr.properties.contains(.writeWithoutResponse)
            && data.count <= maxNoResp
        if useNoResp {
            lastWriteUsedNoResponse = true
            if p.canSendWriteWithoutResponse {
                p.writeValue(data, for: chr, type: .withoutResponse)
                completion(true, nil)
            } else {
                guard pendingNoRespWrite == nil else { completion(false, "蓝牙写入忙"); return }
                pendingNoRespWrite = (chr, data, completion)
                let work = DispatchWorkItem { [weak self] in
                    guard let self = self, let pending = self.pendingNoRespWrite else { return }
                    self.pendingNoRespWrite = nil
                    self.noRespTimeoutWork = nil
                    self.lastWriteUsedNoResponse = false
                    pending.completion(false, "蓝牙写入超时")
                }
                noRespTimeoutWork = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
            }
            return
        }
        lastWriteUsedNoResponse = false
        guard chr.properties.contains(.write) else {
            completion(false, "写入长度超过无响应上限")
            return
        }
        // 有 write 属性就走 withResponse（等 didWriteValueFor 再 resolve）
        // 注意：这里必须是 "->"；JS 的通知解析只认 "<-"（收到），写成 "<-" 会把我们自己发的帧当成收到的
        guard writeCompletion == nil else { completion(false, "蓝牙写入忙"); return }
        writeCompletion = completion
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, let cb = self.writeCompletion else { return }
            self.writeCompletion = nil
            self.disconnectReason = "write-timeout"
            self.disconnect()
            cb(false, "蓝牙写入超时")
        }
        writeTimeoutWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4, execute: work)
        p.writeValue(data, for: chr, type: .withResponse)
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
        if central.state == .poweredOn {
            if scanCallback != nil { startScanning(central) }
        } else {
            disconnectReason = central.state == .unauthorized ? "permission" : (central.state == .poweredOff ? "" : "system")
            disconnectCode = 0
            clearConnection()
            peripherals.removeAll()
            resolveScan(stateMessage())
        }
    }

    func centralManager(_ central: CBCentralManager,
                        didDiscover peripheral: CBPeripheral,
                        advertisementData: [String: Any],
                        rssi RSSI: NSNumber) {
        guard scanCallback != nil, (-127 ... -1).contains(RSSI.intValue) else { return }
        let id = peripheral.identifier.uuidString
        let advName = advertisementData[CBAdvertisementDataLocalNameKey] as? String
        let prevName = (found[id]?["name"] as? String) ?? ""
        let rawName = advName ?? peripheral.name ?? ""
        let name = !rawName.isEmpty ? rawName : (prevName != "SGM-BLE" ? prevName : "")
        let advServices = (advertisementData[CBAdvertisementDataServiceUUIDsKey] as? [CBUUID]) ?? []
        guard isBuickCar(id: id, name: name, advServices: advServices) else { return }
        peripherals[id] = peripheral
        let rssiVal = RSSI.intValue
        let displayName = name.isEmpty ? "SGM-BLE" : name
        found[id] = [
            "address": id,
            "name": displayName,
            "rssi": rssiVal,
        ]
        if !foundOrder.contains(id) { foundOrder.append(id) }
        if scanStopOnRssi > Int.min && rssiVal >= scanStopOnRssi && matchesScanTarget(id: id, name: displayName) {
            stopScan()
        }
    }

    func centralManager(_ central: CBCentralManager, didConnect peripheral: CBPeripheral) {
        guard active === peripheral, isConnecting else { return }
        isConnected = true
        isConnecting = false
        active = peripheral
        peripheral.delegate = self
        log("连接状态 state=2 status=0")
        peripheral.discoverServices(nil)
    }

    func centralManager(_ central: CBCentralManager,
                        didFailToConnect peripheral: CBPeripheral,
                        error: Error?) {
        guard active === peripheral, isConnecting else { return }
        disconnectReason = "connect-failed"
        disconnectCode = (error as NSError?)?.code ?? 0
        clearConnection()
        log("连接断开")
    }

    func centralManager(_ central: CBCentralManager,
                        didDisconnectPeripheral peripheral: CBPeripheral,
                        error: Error?) {
        guard active === peripheral, peripheral.state == .disconnected else { return }
        disconnectCode = (error as NSError?)?.code ?? 0
        switch (error as? CBError)?.code {
        case .connectionTimeout: disconnectReason = "timeout"
        case .peripheralDisconnected: disconnectReason = "peripheral"
        default: disconnectReason = ""
        }
        clearConnection()
        log("连接断开")
    }

    // MARK: CBPeripheralDelegate

    private func subscribePendingFffe(for peripheral: CBPeripheral) {
        fffcFallbackWork?.cancel()
        fffcFallbackWork = nil
        guard let fffe = pendingFffe, isConnected, active === peripheral else { return }
        pendingFffe = nil
        peripheral.setNotifyValue(true, for: fffe)
    }

    func peripheral(_ peripheral: CBPeripheral, didDiscoverServices error: Error?) {
        guard active === peripheral, isConnected else { return }
        guard error == nil else { return }
        for service in peripheral.services ?? [] {
            let fullUuid = BuickBle.normalizeUuid(service.uuid.uuidString)
            if fullUuid.hasPrefix("0236FFF0") {
                activeServiceUuid = fullUuid
            }
            log("服务 \(fullUuid)")
            peripheral.discoverCharacteristics(nil, for: service)
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didDiscoverCharacteristicsFor service: CBService,
                    error: Error?) {
        guard active === peripheral, isConnected else { return }
        guard error == nil else { return }
        let fullSvc = BuickBle.normalizeUuid(service.uuid.uuidString)
        let isIcceSvc = fullSvc.hasPrefix("0236FFF0")
        var fffcChar: CBCharacteristic?
        var fffeChar: CBCharacteristic?
        var otherNotify: [CBCharacteristic] = []
        for chr in service.characteristics ?? [] {
            let fullChr = BuickBle.normalizeUuid(chr.uuid.uuidString)
            if chr.properties.contains(.notify) || chr.properties.contains(.indicate) {
                if isIcceSvc && fullChr.hasPrefix("0000FFFC") {
                    fffcChar = chr
                } else if isIcceSvc && fullChr.hasPrefix("0000FFFE") {
                    fffeChar = chr
                } else {
                    otherNotify.append(chr)
                }
            }
        }
        if isIcceSvc {
            log("服务发现 status=0 \(fullSvc)")
            // 与安卓一致：先订阅 FFFC，等车端发 00000101 后再订阅 FFFE（最多等 2 秒兜底）
            if let fffc = fffcChar {
                peripheral.setNotifyValue(true, for: fffc)
            }
            if let fffe = fffeChar {
                if fffcChar == nil || fffcReady {
                    peripheral.setNotifyValue(true, for: fffe)
                } else {
                    pendingFffe = fffe
                    fffcFallbackWork?.cancel()
                    let work = DispatchWorkItem { [weak self, weak peripheral] in
                        guard let self = self, let p = peripheral else { return }
                        self.subscribePendingFffe(for: p)
                    }
                    fffcFallbackWork = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(2000), execute: work)
                }
            }
        }
        for chr in otherNotify {
            peripheral.setNotifyValue(true, for: chr)
        }
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didWriteValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard active === peripheral, let cb = writeCompletion else { return }
        writeTimeoutWork?.cancel()
        writeTimeoutWork = nil
        writeCompletion = nil
        cb(error == nil, error?.localizedDescription)
    }

    func peripheralIsReady(toSendWriteWithoutResponse peripheral: CBPeripheral) {
        guard peripheral === active, isConnected else { return }
        guard let pending = pendingNoRespWrite, peripheral.canSendWriteWithoutResponse else { return }
        pendingNoRespWrite = nil
        noRespTimeoutWork?.cancel()
        noRespTimeoutWork = nil
        peripheral.writeValue(pending.data, for: pending.characteristic, type: .withoutResponse)
        pending.completion(true, nil)
    }

    func peripheral(_ peripheral: CBPeripheral,
                    didUpdateValueFor characteristic: CBCharacteristic,
                    error: Error?) {
        guard active === peripheral, isConnected else { return }
        guard error == nil else { return }
        guard let data = characteristic.value else { return }
        let fullChr = BuickBle.normalizeUuid(characteristic.uuid.uuidString)
        let hex = BuickBle.dataToHex(data)
        log("收 \(fullChr) <- \(hex)")
        // 车端 FFFC 就绪通知实际是 000101（Android 侧按 endsWith("0101") 判断）。
        // 之前这里匹配 "00000101" 永远不成立，FFFE 要等 2 秒兜底才订阅，
        // 整个握手被推迟 2 秒，超过车端约 4 秒的链路超时后被踢断。
        let fffcHex = hex.replacingOccurrences(of: " ", with: "").uppercased()
        if fullChr.hasPrefix("0000FFFC"),
           !fffcReady,
           fffcHex.hasSuffix("0101") {
            fffcReady = true
            subscribePendingFffe(for: peripheral)
        }
    }

    func peripheral(_ peripheral: CBPeripheral, didReadRSSI RSSI: NSNumber, error: Error?) {
        guard active === peripheral, isConnected else { return }
        rssiTimeoutWork?.cancel()
        rssiTimeoutWork = nil
        guard let cb = rssiCompletion else { return }
        rssiCompletion = nil
        if error != nil {
            cb(127, isConnected)
        } else {
            cb(RSSI.intValue, isConnected)
        }
    }
}
