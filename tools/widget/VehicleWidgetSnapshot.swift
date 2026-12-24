import Foundation
import WidgetKit
import CryptoKit

struct VehicleWidgetSnapshot: Codable, Equatable {
    let name: String
    let rangeKm: Int?
    let fuelPercent: Int?
    let odometerKm: Int?
    let locked: Bool?
    let updatedAt: Double
    let batteryPercent: Int?
    let batteryRangeKm: Int?
    let fuelRangeKm: Int?
    let windowsOpen: Bool?
    let trunkOpen: Bool?
    let engineOn: Bool?

    init(
        name: String,
        rangeKm: Int?,
        fuelPercent: Int?,
        odometerKm: Int?,
        locked: Bool?,
        updatedAt: Double,
        batteryPercent: Int? = nil,
        batteryRangeKm: Int? = nil,
        fuelRangeKm: Int? = nil,
        windowsOpen: Bool? = nil,
        trunkOpen: Bool? = nil,
        engineOn: Bool? = nil
    ) {
        self.name = name
        self.rangeKm = rangeKm
        self.fuelPercent = fuelPercent
        self.odometerKm = odometerKm
        self.locked = locked
        self.updatedAt = updatedAt
        self.batteryPercent = batteryPercent
        self.batteryRangeKm = batteryRangeKm
        self.fuelRangeKm = fuelRangeKm
        self.windowsOpen = windowsOpen
        self.trunkOpen = trunkOpen
        self.engineOn = engineOn
    }

    func applyingCommand(_ cmd: String) -> VehicleWidgetSnapshot {
        let nowMs = Date().timeIntervalSince1970 * 1000
        var nextLocked = locked
        var nextWindows = windowsOpen
        var nextTrunk = trunkOpen
        var nextEngine = engineOn
        switch cmd {
        case "lockDoor": nextLocked = true
        case "unlockDoor": nextLocked = false
        case "openWindows": nextWindows = true
        case "closeWindows": nextWindows = false
        case "openTrunk", "unlockTrunk": nextTrunk = true
        case "closeTrunk", "lockTrunk": nextTrunk = false
        case "start": nextEngine = true
        case "cancelStart": nextEngine = false
        default: break
        }
        return VehicleWidgetSnapshot(
            name: name, rangeKm: rangeKm, fuelPercent: fuelPercent, odometerKm: odometerKm,
            locked: nextLocked, updatedAt: max(updatedAt, nowMs),
            batteryPercent: batteryPercent, batteryRangeKm: batteryRangeKm, fuelRangeKm: fuelRangeKm,
            windowsOpen: nextWindows, trunkOpen: nextTrunk, engineOn: nextEngine
        )
    }

    var isPHEV: Bool { (fuelPercent != nil || fuelRangeKm != nil) && (batteryPercent != nil || batteryRangeKm != nil) }
    var isEV: Bool { fuelPercent == nil && fuelRangeKm == nil && (batteryPercent != nil || batteryRangeKm != nil) }
    var metricTitle: String { isPHEV ? "综合续航" : (isEV ? "纯电续航" : "预计续航") }
    var syncDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
    var staleDate: Date { syncDate.addingTimeInterval(2 * 60 * 60) }
}

enum VehicleWidgetStorage {
    static let kind = "BuickVehicleStatus"

    // A profile is only a source of candidate names. iOS must grant each container.
    private static let dedicated = "group.com.buick.lacrosse3d.widget"
    private static let direct = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: dedicated)
    private static let alternatives: [URL] = {
        if let direct { return [direct] }
        guard let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: url),
              let start = data.range(of: Data("<?xml".utf8)),
              let end = data.range(of: Data("</plist>".utf8), in: start.upperBound..<data.endIndex),
              let profile = try? PropertyListSerialization.propertyList(from: data.subdata(in: start.lowerBound..<end.upperBound), format: nil) as? [String: Any],
              let rights = profile["Entitlements"] as? [String: Any],
              let names = rights["com.apple.security.application-groups"] as? [String] else { return [] }
        return names.sorted().filter {
            $0 != dedicated && $0.range(of: "^group[.][A-Za-z0-9.-]+$", options: .regularExpression) != nil
        }.prefix(32).compactMap { FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0) }
    }()
    static var supportsPairing: Bool { !alternatives.isEmpty }
    static var needsPairing: Bool { supportsPairing && !paired }
    private static let selected = "buick.widget.selectedContainer.v1"
    private static func identifier(_ folder: URL) -> String {
        SHA256.hash(data: Data(folder.lastPathComponent.utf8)).map { String(format: "%02x", $0) }.joined()
    }
    private static var container: URL? {
        if let direct { return direct }
        if let saved = UserDefaults.standard.string(forKey: selected),
           let folder = alternatives.first(where: { identifier($0) == saved }) { return folder }
        return alternatives.first
    }
    private static func location(_ name: String, _ shared: String) -> URL? {
        guard paired, let secret = key, let folder = container else { return nil }
        let tag = HMAC<SHA256>.authenticationCode(for: Data("buick-file".utf8), using: secret)
            .prefix(12).map { String(format: "%02x", $0) }.joined()
        return folder.appendingPathComponent("buick-" + tag + "-" + shared + ".bin")
    }

    // Application Support is private to each executable. Never write the secret to the group.
    private static var local: URL? {
        try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                     appropriateFor: nil, create: true)
    }
    static var metricURL: URL? { local?.appendingPathComponent("vehicle-mileage.flag") }
    private static var keyURL: URL? { local?.appendingPathComponent("buick-widget-v2.key") }
    private static var pendingURL: URL? { local?.appendingPathComponent("buick-widget-pending") }
    private static var proofURL: URL? { container?.appendingPathComponent("buick-control-v2-proof.bin") }
    static var receiptURL: URL? { location("buick-group-receipt.json", "receipt") }
    static var refreshURL: URL? { location("buick-group-refresh.json", "refresh") }
    static var fileURL: URL? { location("buick-group-status.json", "status") }
    static var artworkURL: URL? { location("buick-group-car.png", "car") }
    static var appearanceURL: URL? { location("buick-group-style.json", "style") }

    static var paired: Bool {
        guard let secret = key, let proof = proofURL else { return false }
        return open(proof, using: secret) == Data("paired".utf8)
    }

    // If only one sandbox survived reinstall, invalidate the old acknowledgement.
    // A pending request is a sealed date, not the six-byte acknowledgement.
    static func reconcileMissingKey(widget: Bool) {
        guard let localKey = keyURL, !FileManager.default.fileExists(atPath: localKey.path),
              let proof = proofURL,
              let info = try? proof.resourceValues(forKeys: [.fileResourceTypeKey, .fileSizeKey]),
              info.fileResourceType == .regular, info.fileSize == 12 + 6 + 16 else { return }
        if widget, let pending = pendingURL, FileManager.default.fileExists(atPath: pending.path) { return }
        try? FileManager.default.removeItem(at: proof)
    }

    private struct Pending: Codable {
        let code: String
        let expiry: Date
    }
    enum Failure: Error { case unavailable, invalid }
    private static var key: SymmetricKey? {
        guard let url = keyURL, let bytes = try? Data(contentsOf: url), bytes.count == 32 else { return nil }
        return SymmetricKey(data: bytes)
    }
    @available(iOS 14.0, *)
    private static func derive(_ code: String) -> SymmetricKey {
        HKDF<SHA256>.deriveKey(inputKeyMaterial: SymmetricKey(data: Data(code.utf8)),
            salt: Data("BuickControl.Widget.2".utf8), info: Data("pairing".utf8), outputByteCount: 32)
    }
    private static func persist(_ value: SymmetricKey) throws {
        guard var url = keyURL else { throw Failure.unavailable }
        try value.withUnsafeBytes { try Data($0).write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]) }
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try url.setResourceValues(flags)
    }
    private static func seal(_ data: Data, to url: URL, using secret: SymmetricKey) throws {
        let box = try AES.GCM.seal(data, using: secret, authenticating: Data(url.lastPathComponent.utf8))
        guard let bytes = box.combined else { throw Failure.invalid }
        try bytes.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
    private static func open(_ url: URL, using secret: SymmetricKey) -> Data? {
        guard let bytes = try? Data(contentsOf: url), bytes.count <= 900000,
              let box = try? AES.GCM.SealedBox(combined: bytes) else { return nil }
        return try? AES.GCM.open(box, using: secret, authenticating: Data(url.lastPathComponent.utf8))
    }
    static func read(_ url: URL) -> Data? {
        guard let secret = key else { return nil }
        return open(url, using: secret)
    }
    static func write(_ data: Data, to url: URL) throws {
        guard let secret = key else { throw Failure.unavailable }
        try seal(data, to: url, using: secret)
    }
    @available(iOS 14.0, *)
    static func clearLegacyDisplay() {
        guard let folder = container else { return }
        let names = direct == nil ? ["buick-widget-gauge-v1.json", "buick-widget-car-v1.png", "buick-widget-request-v3"] :
            ["buick-group-status.json", "buick-group-car.png", "buick-group-style.json", "buick-group-receipt.json"]
        for name in names {
            let file = folder.appendingPathComponent(name)
            if (try? file.resourceValues(forKeys: [.fileResourceTypeKey]))?.fileResourceType == .regular {
                try? FileManager.default.removeItem(at: file)
            }
        }
    }
    // Exchange public keys only. The app and extension each derive the same
    // time-limited code. The user must compare both displays before accepting.
    private typealias AgreementKey = Curve25519.KeyAgreement.PrivateKey
    private static func appKey() throws -> AgreementKey {
        guard var url = local?.appendingPathComponent("widget-app-kex-v1") else { throw Failure.unavailable }
        if FileManager.default.fileExists(atPath: url.path) {
            return try AgreementKey(rawRepresentation: Data(contentsOf: url))
        }
        let own = AgreementKey()
        try own.rawRepresentation.write(to: url, options: [.atomic, .completeFileProtection])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try url.setResourceValues(flags)
        return own
    }
    private static func peerBytes(_ url: URL) -> Data? {
        guard let info = try? url.resourceValues(forKeys: [.fileResourceTypeKey, .fileSizeKey]),
              info.fileResourceType == .regular, info.fileSize == 32,
              let bytes = try? Data(contentsOf: url), bytes.count == 32 else { return nil }
        return bytes
    }
    static func preparePairing() {
        guard let folder = container, !paired, let own = try? appKey() else { return }
        let url = folder.appendingPathComponent("buick-pair-app.pub")
        if peerBytes(url) != own.publicKey.rawRepresentation {
            try? own.publicKey.rawRepresentation.write(to: url, options: .atomic)
        }
    }
    @available(iOS 14.0, *)
    private static func sharedCode(_ own: AgreementKey, _ peer: Data) throws -> String {
        let other = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
        let shared = try own.sharedSecretFromKeyAgreement(with: other)
        let material = shared.hkdfDerivedSymmetricKey(using: SHA256.self,
            salt: Data("buick-widget-kex-v1".utf8), sharedInfo: Data("pair".utf8), outputByteCount: 12)
        return material.withUnsafeBytes { $0.map { String(format: "%02X", $0) }.joined() }
    }
    static func suggestedCode() -> String? {
        guard #available(iOS 14.0, *), let folder = container, let proof = proofURL,
              let own = try? appKey(),
              let peer = peerBytes(folder.appendingPathComponent("buick-pair-widget.pub")),
              let code = try? sharedCode(own, peer),
              let bytes = open(proof, using: derive(code)),
              let expiry = try? JSONDecoder().decode(Date.self, from: bytes),
              expiry > Date(), expiry.timeIntervalSinceNow <= 601 else { return nil }
        return code
    }
    @available(iOS 14.0, *)
    static func startPairing() throws {
        guard needsPairing, var pending = pendingURL, let proof = proofURL, let folder = container else { throw Failure.unavailable }
        let own = AgreementKey()
        let code: String
        if let peer = peerBytes(folder.appendingPathComponent("buick-pair-app.pub")),
           let derived = try? sharedCode(own, peer) {
            code = derived
            try own.publicKey.rawRepresentation.write(to: folder.appendingPathComponent("buick-pair-widget.pub"), options: .atomic)
        } else {
            // The widget can be added before the first app launch.
            code = SymmetricKey(size: .bits128).withUnsafeBytes { bytes in
                bytes.prefix(12).map { String(format: "%02X", $0) }.joined()
            }
        }
        let request = Pending(code: code, expiry: Date().addingTimeInterval(600))
        try JSONEncoder().encode(request).write(to: pending, options: [.atomic, .completeFileProtection])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try pending.setResourceValues(flags)
        try seal(JSONEncoder().encode(request.expiry), to: proof, using: derive(code))
    }
    static func accept(_ input: String) throws {
        guard #available(iOS 14.0, *) else { throw Failure.unavailable }
        let code = input.uppercased().filter { !$0.isWhitespace && $0 != "-" }
        guard supportsPairing else { throw Failure.unavailable }
        let secret = derive(code)
        guard code.count == 24, code.allSatisfy({ $0.isHexDigit }),
              let folder = alternatives.first(where: { open($0.appendingPathComponent("buick-control-v2-proof.bin"), using: secret) != nil }),
              let bytes = open(folder.appendingPathComponent("buick-control-v2-proof.bin"), using: secret),
              let expiry = try? JSONDecoder().decode(Date.self, from: bytes),
              expiry > Date(), expiry.timeIntervalSinceNow <= 601 else { throw Failure.invalid }
        let proof = folder.appendingPathComponent("buick-control-v2-proof.bin")
        try persist(secret)
        UserDefaults.standard.set(identifier(folder), forKey: selected)
        try seal(Data("paired".utf8), to: proof, using: secret)
        try? FileManager.default.removeItem(at: folder.appendingPathComponent("buick-pair-widget.pub"))
    }
    @available(iOS 14.0, *)
    static func pairingDisplay() -> (String, Date)? {
        guard supportsPairing, let pending = pendingURL, let bytes = try? Data(contentsOf: pending),
              let request = try? JSONDecoder().decode(Pending.self, from: bytes), let proof = proofURL else { return nil }
        let secret = derive(request.code)
        if open(proof, using: secret) == Data("paired".utf8) {
            do { try persist(secret) } catch { return nil }
            if let folder = container { UserDefaults.standard.set(identifier(folder), forKey: selected) }
        } else if request.expiry > Date() {
            let chars = Array(request.code)
            let display = stride(from: 0, to: 24, by: 4).map { String(chars[$0..<($0+4)]) }.joined(separator: " ")
            return (display, request.expiry)
        }
        try? FileManager.default.removeItem(at: pending)
        return nil
    }

    static func loadAppearance() -> VehicleWidgetAppearance {
        guard let file = appearanceURL, let data = read(file),
              let model = try? JSONDecoder().decode(VehicleWidgetAppearance.self, from: data) else {
            return VehicleWidgetAppearance(theme: "navy", jpeg: nil)
        }
        return model
    }

    static func load() -> VehicleWidgetSnapshot? {
        guard let file = fileURL, let data = read(file) else { return nil }
        return try? JSONDecoder().decode(VehicleWidgetSnapshot.self, from: data)
    }
}



struct VehicleWidgetAppearance: Codable, Equatable {
    let theme: String
    let jpeg: Data?
}

struct VehicleReceipt: Codable {
    let action: String
    let confirmed: Bool
    let date: Date

    var path: String? = nil
    var status: String? = nil
    var confirmationID: String? = nil
    var pending: Bool { status == "执行中" || confirmationID != nil }
    var expiry: Date { date.addingTimeInterval(confirmationID != nil ? 20 : (pending ? 45 : 10)) }
    @available(iOS 17.0, *)
    func publish() {
        guard VehicleWidgetStorage.paired, let url = VehicleWidgetStorage.receiptURL,
              let data = try? JSONEncoder().encode(self) else { return }
        try? VehicleWidgetStorage.write(data, to: url)
        WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
    }

    static func load() -> VehicleReceipt? {
        guard let url = VehicleWidgetStorage.receiptURL, let data = VehicleWidgetStorage.read(url),
              let receipt = try? JSONDecoder().decode(Self.self, from: data), receipt.expiry > Date() else { return nil }
        return receipt
    }
}

// Shared intent metadata. Only the host process has access to a live session.
import AppIntents
@available(iOS 17.0, *)
struct BuickDesktopCommand: AppIntent {
    static var title: LocalizedStringResource = "确认别克车控"
    static var isDiscoverable: Bool { false }
    static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
    @Parameter(title: "动作") var action: String
    init() {}
    init(_ value: String) { action = value }
    #if !BUICK_WIDGET_EXTENSION
    @MainActor private static var selection: (id: String, session: BuickDesktopSession, command: String, path: String, deadline: Date)?
    #endif
    @MainActor func perform() async throws -> some IntentResult {
        #if !BUICK_WIDGET_EXTENSION
        if action.hasPrefix("cancel:") {
            if Self.selection?.id == String(action.dropFirst(7)) {
                Self.selection = nil
                if let url = VehicleWidgetStorage.receiptURL { try? FileManager.default.removeItem(at: url) }
                WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
            }
            return .result()
        }
        if !action.hasPrefix("confirm:") {
            guard let s = BuickDesktopSession.current, s.valid, !BuickDesktopSession.busy,
                  let cmd = s.commands[action], let label = BuickDesktopSession.labels[cmd] else {
                if !BuickDesktopSession.busy {
                    VehicleReceipt(action: "车控", confirmed: false, date: Date(), status: "请打开 App 刷新").publish()
                }
                return .result()
            }
            guard Self.selection.map({ $0.session !== s || $0.deadline <= Date() }) ?? true else { return .result() }
            let id = UUID().uuidString
            let now = Date()
            Self.selection = (id, s, cmd, action, now.addingTimeInterval(20))
            VehicleReceipt(action: label, confirmed: false, date: now, path: action, confirmationID: id).publish()
            return .result()
        }
        guard let selected = Self.selection, selected.id == String(action.dropFirst(8)) else { return .result() }
        Self.selection = nil
        if let url = VehicleWidgetStorage.receiptURL { try? FileManager.default.removeItem(at: url) }
        WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
        try Task.checkCancellation()
        let s = selected.session
        let cmd = selected.command
        guard s.valid, Date() < selected.deadline, !BuickDesktopSession.busy,
              let label = BuickDesktopSession.labels[cmd] else {
            return .result()
        }
        BuickDesktopSession.busy = true
        defer { BuickDesktopSession.busy = false }
        VehicleReceipt(action: label, confirmed: false, date: Date(), path: selected.path, status: "执行中").publish()
        let message = await s.run(cmd)
        if BuickDesktopSession.current === s {
            let short = ["已回执，状态待核实":"待核实", "执行成功":"成功", "执行失败":"失败", "已取消":"已取消", "校验未通过，未发送":"未发送"][message] ?? "回执未知"
            let succeeded = message == "执行成功" || message == "已回执，状态待核实"
            if succeeded, let current = VehicleWidgetStorage.load(), let file = VehicleWidgetStorage.fileURL {
                let updated = current.applyingCommand(cmd)
                if let encoded = try? JSONEncoder().encode(updated) {
                    try? VehicleWidgetStorage.write(encoded, to: file)
                }
            }
            VehicleReceipt(action: label, confirmed: message == "执行成功", date: Date(), path: selected.path, status: short).publish()
        }
        return .result()
        #else
        return .result()
        #endif
    }
}

struct VehicleWidgetRefreshCreds: Codable {
    let vin: String
    let headers: [String: String]
}

@available(iOS 17.0, *)
struct RefreshBuickWidget: AppIntent {
    static var title: LocalizedStringResource = "刷新别克车况"
    static var isDiscoverable: Bool { false }
    static var openAppWhenRun: Bool { false }

    @MainActor func perform() async throws -> some IntentResult {
        #if !BUICK_WIDGET_EXTENSION
        let vin: String
        let headers: [String: String]
        if let s = BuickDesktopSession.current, s.valid {
            vin = s.vin
            headers = s.headers
        } else if let url = VehicleWidgetStorage.refreshURL,
                  let data = VehicleWidgetStorage.read(url),
                  let creds = try? JSONDecoder().decode(VehicleWidgetRefreshCreds.self, from: data),
                  !creds.vin.isEmpty, !creds.headers.isEmpty {
            vin = creds.vin
            headers = creds.headers
        } else {
            VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "请点卡片打开同步").publish()
            return .result()
        }
        VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "执行中").publish()
        do {
            guard let endpoint = URL(string: "https://api.shanghaionstar.com/sos/vehoa/v1/remote/result/lastDiagnostics") else {
                VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "同步失败").publish()
                return .result()
            }
            var req = URLRequest(url: endpoint)
            req.httpMethod = "POST"
            req.timeoutInterval = 8
            for (k, v) in headers { req.setValue(v, forHTTPHeaderField: k) }
            req.httpBody = try JSONSerialization.data(withJSONObject: ["vin": vin])
            let (raw, resp) = try await URLSession.shared.data(for: req)
            let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
            if code == 401 || code == 403 {
                VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "会话过期·点卡片刷新").publish()
                return .result()
            }
            guard code == 200,
                  let root = try JSONSerialization.jsonObject(with: raw) as? [String: Any],
                  (root["bizCode"] as? String) == "E0000",
                  let data = root["data"] as? [String: Any],
                  var snap = VehicleWidgetStorage.load(),
                  let fileURL = VehicleWidgetStorage.fileURL else {
                VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "同步失败").publish()
                return .result()
            }
            let groups = (data["diagnosticResponse"] as? [[String: Any]])
                ?? (((data["commandResponse"] as? [String: Any])?["body"] as? [String: Any])?["diagnosticResponse"] as? [[String: Any]])
                ?? []
            var totalRange: Double?
            var fuelRange: Double?
            var battRange: Double?
            var odo: Double?
            var fuelPct: Double?
            var fuelLiters: Double?
            var battPct: Double?
            for g in groups {
                guard let elems = g["diagnosticElement"] as? [[String: Any]] else { continue }
                for el in elems {
                    let name = String(describing: el["name"] ?? "").uppercased()
                    let rawVal = String(describing: el["value"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                    guard let num = Double(rawVal), num.isFinite else { continue }
                    if name.contains("TOTAL") && name.contains("RANGE") { totalRange = num }
                    else if name.contains("FUEL") && name.contains("RANGE") { fuelRange = num }
                    else if !name.contains("FUEL") && (name.hasPrefix("EV ") || name.contains(" EV ") || name.contains("EV_") || name.contains("HIGH VOLTAGE") || name.contains("HV ") || name.contains("BATTERY")) && name.contains("RANGE") { battRange = num }
                    else if name.contains("ODOMETER") { odo = num }
                    else if name.contains("FUEL") && name.contains("LEVEL") && !name.contains("AMOUNT") && !name.contains("VOLUME") {
                        let unit = String(describing: el["unit"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).uppercased()
                        if unit == "L" || unit.contains("LITER") || unit.contains("LITRE") { fuelLiters = num }
                        else if unit.isEmpty || unit.contains("%") || unit.contains("PCT") || unit.contains("PERCENT") { fuelPct = num }
                    }
                    else if !name.contains("FUEL") && (name.hasPrefix("EV ") || name.contains(" EV ") || name.contains("EV_") || name.contains("HIGH VOLTAGE") || name.contains("HV ")) && !name.contains("12V") && !name.contains("AUX") && !name.contains("FOB") && !name.contains("KEY") && (name.contains("LEVEL") || name.contains("SOC")) { battPct = num }
                }
            }
            let resolvedFuelPct = fuelPct.map { max(0, min(100, Int($0.rounded()))) } ?? snap.fuelPercent
            if fuelRange == 0, (fuelPct ?? Double(snap.fuelPercent ?? 0)) >= 5 || (fuelLiters ?? 0) >= 2 {
                fuelRange = nil
            }
            let nextRange: Int?
            if fuelRange != nil || battRange != nil {
                let fuel = fuelRange.map { Int($0.rounded()) } ?? snap.fuelRangeKm ?? 0
                let battery = battRange.map { Int($0.rounded()) } ?? snap.batteryRangeKm ?? 0
                nextRange = fuel + battery
            } else if snap.batteryRangeKm == nil, let totalRange, totalRange > 0 {
                nextRange = Int(totalRange.rounded())
            } else {
                nextRange = snap.rangeKm
            }
            snap = VehicleWidgetSnapshot(
                name: snap.name,
                rangeKm: nextRange,
                fuelPercent: resolvedFuelPct,
                odometerKm: odo.map { Int($0.rounded()) } ?? snap.odometerKm,
                locked: snap.locked,
                updatedAt: Date().timeIntervalSince1970 * 1000,
                batteryPercent: battPct.map { max(0, min(100, Int($0.rounded()))) } ?? snap.batteryPercent,
                batteryRangeKm: battRange.map { Int($0.rounded()) } ?? snap.batteryRangeKm,
                fuelRangeKm: fuelRange.map { Int($0.rounded()) } ?? snap.fuelRangeKm,
                windowsOpen: snap.windowsOpen,
                trunkOpen: snap.trunkOpen,
                engineOn: snap.engineOn
            )
            let encoded = try JSONEncoder().encode(snap)
            try VehicleWidgetStorage.write(encoded, to: fileURL)
            VehicleReceipt(action: "车况", confirmed: true, date: Date(), status: "已刷新").publish()
        } catch {
            VehicleReceipt(action: "车况", confirmed: false, date: Date(), status: "同步失败").publish()
        }
        #else
        WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
        #endif
        return .result()
    }
}
