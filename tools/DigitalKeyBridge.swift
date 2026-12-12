import Foundation
import Capacitor
import Security
import UIKit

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

    private func unsupported(_ call: CAPPluginCall) {
        call.resolve([
            "supported": false,
            "active": false,
            "message": "iOS 的本地 VPN 需要 Network Extension entitlement；自签包请在 Wi-Fi 里把 HTTP 代理指向抓包电脑。",
        ])
    }

    @objc func vpnStatus(_ call: CAPPluginCall) {
        unsupported(call)
    }

    @objc func startVpn(_ call: CAPPluginCall) {
        unsupported(call)
    }

    @objc func stopVpn(_ call: CAPPluginCall) {
        call.resolve(["active": false])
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
        call.resolve(["devices": [], "count": 0, "message": "iOS 端扫描请用 nRF Connect，或用 Android 端的记录能力"])
    }

    @objc func bleConnect(_ call: CAPPluginCall) {
        call.resolve(["connected": false, "transcript": [], "message": "iOS 端 BLE 记录暂未内置"])
    }

    @objc func bleTranscript(_ call: CAPPluginCall) {
        call.resolve(["connected": false, "transcript": []])
    }

    @objc func bleWrite(_ call: CAPPluginCall) {
        call.resolve(["ok": false, "transcript": []])
    }

    @objc func bleDisconnect(_ call: CAPPluginCall) {
        call.resolve(["connected": false])
    }

    @objc func bleClearTranscript(_ call: CAPPluginCall) {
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
