import Capacitor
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
        VehicleWidgetStorage.preparePairing()
        call.resolve(["pairing": VehicleWidgetStorage.supportsPairing, "paired": VehicleWidgetStorage.paired,
                      "ready": VehicleWidgetStorage.suggestedCode() != nil])
    }

    @objc public func pairWidget(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            if VehicleWidgetStorage.paired {
                call.resolve(["status": "paired"]); return
            }
            guard VehicleWidgetStorage.supportsPairing else {
                call.resolve(["status": "unavailable"]); return
            }
            guard let presenter = self.bridge?.viewController, presenter.presentedViewController == nil else {
                call.resolve(["status": "busy"]); return
            }
            VehicleWidgetStorage.preparePairing()
            let suggestion = VehicleWidgetStorage.suggestedCode()
            let message = suggestion == nil
                ? "请在桌面小组件点「生成配对码」后重新打开这里，或手动粘贴配对码。"
                : "已自动填入。请逐组核对桌面小组件上的配对码，完全一致再确认。请勿分享。"
            let alert = UIAlertController(title: "配对桌面小组件", message: message, preferredStyle: .alert)
            alert.addTextField { field in
                field.keyboardType = .asciiCapable
                field.autocorrectionType = .no
                field.placeholder = "输入或粘贴配对码"
                field.font = .monospacedSystemFont(ofSize: 13, weight: .medium)
                field.adjustsFontSizeToFitWidth = true
                field.minimumFontSize = 10
                if let code = suggestion {
                    let chars = Array(code)
                    field.text = stride(from: 0, to: 24, by: 4).map { String(chars[$0..<($0+4)]) }.joined(separator: " ")
                }
            }
            if let code = suggestion, #available(iOS 14.0, *) {
                alert.addAction(UIAlertAction(title: "复制配对码", style: .default) { _ in
                    guard VehicleWidgetStorage.suggestedCode() == code else {
                        call.resolve(["status": "invalid"]); return
                    }
                    UIPasteboard.general.setItems([["public.utf8-plain-text": code]],
                        options: [.localOnly: true, .expirationDate: Date().addingTimeInterval(60)])
                    call.resolve(["status": "copied"])
                })
            }
            alert.addAction(UIAlertAction(title: "取消", style: .cancel) { _ in call.resolve(["status":"cancel"]) })
            alert.addAction(UIAlertAction(title: "配对", style: .default) { [weak alert] _ in
                do {
                    try VehicleWidgetStorage.accept(alert?.textFields?.first?.text ?? "")
                    self.reloadWidget()
                    call.resolve(["status":"paired"])
                } catch {
                    call.resolve(["status":"invalid"])
                }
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
            odometerKm: call.getInt("odometerKm"), locked: call.getBool("locked"), updatedAt: updatedAt,
            batteryPercent: call.getInt("batteryPercent"), batteryRangeKm: call.getInt("batteryRangeKm"),
            fuelRangeKm: call.getInt("fuelRangeKm"),
            windowsOpen: call.getBool("windowsOpen"),
            trunkOpen: call.getBool("trunkOpen"),
            engineOn: call.getBool("engineOn")
        )
        DispatchQueue.main.async {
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
            guard let file = VehicleWidgetStorage.fileURL else {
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

    private var generation = 0
    @MainActor @objc private func desktopReset() {
        generation += 1
        BuickDesktopSession.current = nil
        reloadWidget()
    }
    @MainActor @objc private func desktopPause() {
        desktopReset()
        let id = generation
        guard VehicleWidgetStorage.paired else { return }
        bridge?.webView?.evaluateJavaScript("window.buickDesktopSession?.()") { [weak self] value, _ in
            guard self?.generation == id, let session = BuickDesktopSession(value) else { return }
            BuickDesktopSession.current = session
            DispatchQueue.main.asyncAfter(deadline: .now() + 300) { [weak session] in
                if BuickDesktopSession.current === session { BuickDesktopSession.current = nil }
            }
        }
    }

    private static var pendingAction: String?
    private static weak var activePlugin: VehicleWidgetPlugin?

    public override func load() {
        DispatchQueue.main.async {
            if #available(iOS 14.0, *) { VehicleWidgetStorage.clearLegacyDisplay() }
            VehicleWidgetStorage.reconcileMissingKey(widget: false)
            VehicleWidgetStorage.preparePairing()
            if VehicleWidgetStorage.needsPairing { self.reloadWidget() }
            Self.activePlugin = self
            NotificationCenter.default.addObserver(self, selector: #selector(self.desktopPause), name: UIApplication.willResignActiveNotification, object: nil)
            NotificationCenter.default.addObserver(self, selector: #selector(self.desktopReset), name: UIApplication.didBecomeActiveNotification, object: nil)
            if let pending = Self.pendingAction {
                Self.pendingAction = nil
                self.notifyListeners("widgetAction", data: ["action": pending], retainUntilConsumed: true)
            }
        }
    }

    static func receive(_ url: URL) -> Bool {
        guard url.scheme == "buickcontrol", url.host == "widget" else { return false }
        let action = String(url.path.dropFirst())
        if ["unlock", "lock", "windows", "openWindows", "closeWindows", "trunk", "openTrunk", "closeTrunk", "start", "stop", "find"].contains(action) {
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
              let title = [
                "unlock":"解锁", "lock":"锁车",
                "windows":"降车窗", "openWindows":"降车窗", "closeWindows":"关车窗",
                "trunk":"开后备箱", "openTrunk":"开后备箱", "closeTrunk":"关后备箱",
                "start":"启动", "stop":"熄火", "find":"寻车"
              ][key],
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

@available(iOS 17.0, *)
extension BuickDesktopCommand: ForegroundContinuableIntent {}
@available(iOS 17.0, *)
extension RefreshBuickWidget: ForegroundContinuableIntent {}

private final class BuickNoRedirect: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@MainActor private final class BuickDesktopSession {
    static var current: BuickDesktopSession?
    static var busy = false
    static let labels = [
        "unlockDoor":"解锁", "lockDoor":"锁车",
        "openWindows":"降车窗", "closeWindows":"关车窗",
        "openTrunk":"开后备箱", "closeTrunk":"关后备箱",
        "unlockTrunk":"开后备箱", "lockTrunk":"关后备箱",
        "start":"远程启动", "cancelStart":"远程熄火",
        "alert":"闪灯鸣笛"
    ]
    let wallEnd: Date
    let vin: String, pin: String, headers: [String:String], commands: [String:String], end: TimeInterval
    init?(_ obj: Any?) {
        guard let o = obj as? [String:Any], let v = o["vin"] as? String, let p = o["pin"] as? String,
              let h = o["headers"] as? [String:String], let c = o["commands"] as? [String:String],
              let ttl = o["ttl"] as? Double, ttl > 0 else { return nil }
        vin = v; pin = p; headers = h; commands = c
        wallEnd = Date().addingTimeInterval(min(ttl / 1000, 300))
        end = ProcessInfo.processInfo.systemUptime + min(ttl / 1000, 300)
    }
    var valid: Bool { Self.current === self && Date() < wallEnd && ProcessInfo.processInfo.systemUptime < end && VehicleWidgetStorage.paired }
    func run(_ cmd: String) async -> String {
        let session = URLSession(configuration: .ephemeral, delegate: BuickNoRedirect(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        func post(_ path: String, _ fields: [String:Any]) async throws -> [String:Any] {
            var r = URLRequest(url: URL(string:"https://api.shanghaionstar.com/sos/" + path)!)
            r.timeoutInterval = 4
            r.httpMethod = "POST"
            r.allHTTPHeaderFields = headers
            r.httpBody = try JSONSerialization.data(withJSONObject: fields)
            try Task.checkCancellation()
            guard valid else { throw URLError(.cancelled) }
            let (data, response) = try await session.data(for: r)
            guard (response as? HTTPURLResponse)?.statusCode == 200,
                  let obj = try JSONSerialization.jsonObject(with: data) as? [String:Any],
                  obj["bizCode"] as? String == "E0000" else { throw URLError(.badServerResponse) }
            return obj["data"] as? [String:Any] ?? [:]
        }
        var sent = false
        do {
            _ = try await post("personoa/v1/pin/verifyPin", ["vin":vin,"pin":pin])
            guard valid, !Task.isCancelled else { return "已取消" }
            sent = true
            let result: [String:Any]
            if let r = try? await post("vehoa/v2/remote/control", ["vin":vin,"type":cmd,"requestChannel":"microService"]) {
                result = r
            } else if let r = try? await post("vehoa/v2/remote/control", ["vin":vin,"type":cmd,"requestChannel":"legacy"]) {
                result = r
            } else if cmd == "openTrunk", let r = try? await post("vehoa/v2/remote/control", ["vin":vin,"type":"unlockTrunk","requestChannel":"legacy"]) {
                result = r
            } else if cmd == "closeTrunk", let r = try? await post("vehoa/v2/remote/control", ["vin":vin,"type":"lockTrunk","requestChannel":"legacy"]) {
                result = r
            } else {
                throw URLError(.badServerResponse)
            }
            guard let id = result["requestId"] else { return "回执未知，请核实车况" }
            for _ in 0..<4 {
                try await Task.sleep(nanoseconds: 1_500_000_000)
                let data = try await post("vehoa/v2/remote/result", ["vin":vin,"requestId":id,"requestChannel":result["requestChannel"] as? String ?? "microService"])
                let response = data["commandResponse"] as? [String:Any]
                let status = (response?["status"] as? String ?? "").lowercased()
                if ["success","succeeded","complete","completed"].contains(status) {
                    return ["openTrunk", "closeTrunk", "lockTrunk", "unlockTrunk"].contains(cmd) ? "已回执，状态待核实" : "执行成功"
                }
                if ["failed","failure","rejected"].contains(status) { return "执行失败" }
            }
        } catch {}
        return sent ? "回执未知，请核实车况" : "校验未通过，未发送"
    }
}
