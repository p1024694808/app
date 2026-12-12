import Capacitor
import UIKit
import WidgetKit

@objc(VehicleWidgetPlugin)
public final class VehicleWidgetPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "VehicleWidgetPlugin"
    public let jsName = "VehicleWidget"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "widgetMode", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "pairWidget", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "setReceipt", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "setSnapshot", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "clearSnapshot", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "setArtwork", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "setAppearance", returnType: CAPPluginReturnPromise)!,
    ]

    @objc public func widgetMode(_ call: CAPPluginCall) {
        call.resolve(["pairing": false])
    }

    @objc public func pairWidget(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let peer = Self.pendingPeer, VehicleWidgetStorage.pendingRequest(for: peer) != nil,
                  let presenter = self.bridge?.viewController,
                  presenter.presentedViewController == nil else {
                call.resolve(["status": "unavailable"]); return
            }
            Self.pendingPeer = nil
            let code = VehicleWidgetStorage.fingerprint(peer)
            UIPasteboard.general.setItems([["public.utf8-plain-text": code]],
                options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
            let alert = UIAlertController(title: "已复制校验码 · " + code,
                message: "配对信息已自动导入，无需粘贴。请核对小组件上的 8 位字符。仅在你刚刚点击配对且字符完全一致时确认。确认后会同步车模、里程和车锁状态。",
                preferredStyle: .alert)
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in call.resolve(["status": "cancel"]) })
            alert.addAction(UIAlertAction(title: "一致，确认配对", style: .default) { _ in
                do {
                    try VehicleWidgetStorage.acceptLink(peer)
                    call.resolve(["status": "paired"])
                } catch { call.resolve(["status": "unavailable"]) }
            })
            presenter.present(alert, animated: true)
        }
    }

    @objc public func setSnapshot(_ call: CAPPluginCall) {
        guard let name = call.getString("name"), let updatedAt = call.getDouble("updatedAt"),
              updatedAt.isFinite, updatedAt > 0 else {
            call.reject("Invalid vehicle widget snapshot")
            return
        }
        let snapshot = VehicleWidgetSnapshot(
            name: String(name.prefix(28)), rangeKm: call.getInt("rangeKm"), fuelPercent: call.getInt("fuelPercent"),
            odometerKm: call.getInt("odometerKm"), locked: call.getBool("locked"), updatedAt: updatedAt
        )
        DispatchQueue.main.async {
            if let url = VehicleWidgetStorage.gaugeURL {
                do {
                    try VehicleWidgetStorage.publishGauge(snapshot, to: url)
                    self.reloadWidget()
                    call.resolve(["available": true])
                } catch {
                    try? FileManager.default.removeItem(at: url)
                    self.reloadWidget()
                    call.resolve(["available": false])
                }
                return
            }
            guard let file = VehicleWidgetStorage.fileURL else {
                call.resolve(["available": false])
                return
            }
            do {
                let previous = VehicleWidgetStorage.load()
                if previous != snapshot && (previous?.updatedAt ?? 0) <= snapshot.updatedAt {
                    try VehicleWidgetStorage.write(JSONEncoder().encode(snapshot), to: file)
                    self.reloadWidget()
                }
                call.resolve(["available": true])
            } catch {
                call.reject("Could not save vehicle widget snapshot")
            }
        }
    }

    @objc public func clearSnapshot(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            guard let file = VehicleWidgetStorage.fileURL ?? VehicleWidgetStorage.gaugeURL else {
                call.resolve(["available": false])
                return
            }
            do {
                if let style = VehicleWidgetStorage.appearanceURL { try? FileManager.default.removeItem(at: style) }
                if let car = VehicleWidgetStorage.artworkURL { try? FileManager.default.removeItem(at: car) }
                if let receipt = VehicleWidgetStorage.receiptURL { try? FileManager.default.removeItem(at: receipt) }
                if FileManager.default.fileExists(atPath: file.path) {
                    try FileManager.default.removeItem(at: file)
                    self.reloadWidget()
                }
                call.resolve(["available": true])
            } catch {
                call.reject("Could not clear vehicle widget snapshot")
            }
        }
    }

    private static var pendingPeer: Data?
    private static var pendingAction: String?
    private static weak var activePlugin: VehicleWidgetPlugin?

    public override func load() {
        DispatchQueue.main.async {
            Self.activePlugin = self
            if let pending = Self.pendingAction {
                Self.pendingAction = nil
                self.notifyListeners("widgetAction", data: ["action": pending], retainUntilConsumed: true)
            }
        }
    }

    static func receive(_ url: URL) -> Bool {
        guard url.scheme == "buickcontrol", url.host == "widget" else { return false }
        let action = String(url.path.dropFirst())
        if action == "pair" {
            guard let value = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "key" })?.value,
                  value.count == 44, let peer = Data(base64Encoded: value), peer.count == 32 else { return true }
            pendingPeer = peer
        }
        if ["pair", "lock", "windows", "trunk", "start", "find"].contains(action) {
            if let plugin = activePlugin {
                plugin.notifyListeners("widgetAction", data: ["action": action], retainUntilConsumed: true)
            } else {
                pendingAction = action
            }
        }
        return true
    }

    @objc public func setReceipt(_ call: CAPPluginCall) {
        guard let key = call.getString("action"),
              let title = ["lock":"锁车", "windows":"车窗", "trunk":"后备箱", "start":"启动", "find":"寻车"][key],
              let confirmed = call.getBool("confirmed"),
              let data = try? JSONEncoder().encode(VehicleReceipt(action: title, confirmed: confirmed, date: Date()))
        else { call.reject("Invalid widget receipt"); return }
        savePreference(data, to: VehicleWidgetStorage.receiptURL, call: call)
    }

    @objc public func setArtwork(_ call: CAPPluginCall) {
        guard let encoded = call.getString("png"), encoded.count < 850_000,
              let data = Data(base64Encoded: encoded),
              data.starts(with: [UInt8(137), 80, 78, 71, 13, 10, 26, 10]) else {
            call.reject("Invalid widget artwork")
            return
        }
        if VehicleWidgetStorage.gaugeURL != nil && call.getBool("plateFree") != true {
            call.resolve(["available": false])
            return
        }
        savePreference(data, to: VehicleWidgetStorage.artworkURL, call: call)
    }

    @objc public func setAppearance(_ call: CAPPluginCall) {
        guard let theme = call.getString("theme"),
              ["navy", "light", "graphite", "night", "global", "custom"].contains(theme) else {
            call.reject("Invalid widget appearance")
            return
        }
        let jpeg = call.getString("jpeg").flatMap { value -> Data? in
            guard value.count < 600_000, let bytes = Data(base64Encoded: value),
                  bytes.starts(with: [UInt8(255), 216, 255]) else { return nil }
            return bytes
        }
        guard let data = try? JSONEncoder().encode(VehicleWidgetAppearance(theme: theme, jpeg: jpeg)) else {
            call.reject("Could not encode widget appearance")
            return
        }
        savePreference(data, to: VehicleWidgetStorage.appearanceURL, call: call)
    }

    private func savePreference(_ data: Data, to file: URL?, call: CAPPluginCall) {
        guard let file else { call.resolve(["available": false]); return }
        DispatchQueue.main.async {
            do {
                if VehicleWidgetStorage.read(file) != data {
                    try VehicleWidgetStorage.write(data, to: file)
                    self.reloadWidget()
                }
                call.resolve(["available": true])
            } catch {
                call.reject("Could not save widget preference")
            }
        }
    }

    private func reloadWidget() {
        if #available(iOS 14.0, *) {
            WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
        }
    }
}
