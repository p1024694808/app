import Foundation
import CryptoKit

struct VehicleWidgetSnapshot: Codable, Equatable {
    let name: String
    let rangeKm: Int?
    let fuelPercent: Int?
    let odometerKm: Int?
    let locked: Bool?
    let updatedAt: Double

    var syncDate: Date { Date(timeIntervalSince1970: updatedAt / 1000) }
    var staleDate: Date { syncDate.addingTimeInterval(2 * 60 * 60) }
}

enum VehicleWidgetStorage {
    static let kind = "BuickVehicleStatus"

    // A profile is only a source of candidate names. iOS must grant each container.
    private static let dedicated = "group.com.buick.lacrosse3d.widget"
    private static let direct = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: dedicated)
    private static let alternatives: [URL] = {
        guard direct == nil,
              let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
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
        if let direct { return direct.appendingPathComponent(name) }
        guard let secret = key, let folder = container else { return nil }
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
    static var receiptURL: URL? { location("buick-group-receipt.json", "receipt") }
    static var fileURL: URL? { location("buick-group-status.json", "status") }
    static var artworkURL: URL? {
        location("buick-group-car.png", "car") ?? gaugeURL?.deletingLastPathComponent().appendingPathComponent("buick-widget-car-v1.png")
    }

    // General groups accept only the plate-free 720 x 390 render, never a backdrop or receipt.
    static func isCarRender(_ data: Data) -> Bool {
        data.count <= 637500 && data.starts(with: [UInt8(137),80,78,71,13,10,26,10,
            0,0,0,13,73,72,68,82,0,0,2,208,0,0,1,134])
    }
    private static func isGeneralCar(_ url: URL) -> Bool {
        url.lastPathComponent == "buick-widget-car-v1.png" && url == artworkURL
    }
    static var appearanceURL: URL? { location("buick-group-style.json", "style") }

    enum Failure: Error { case unavailable, invalid }
    private static var key: SymmetricKey? {
        guard let url = keyURL, let bytes = try? Data(contentsOf: url), bytes.count == 32 else { return nil }
        return SymmetricKey(data: bytes)
    }
    // Only the widget public key travels in the link. Pin the derived key in each sandbox.
    private typealias PrivateKey = Curve25519.KeyAgreement.PrivateKey
    private static func savePrivate(_ bytes: Data, at url: URL) throws {
        var target = url
        try bytes.write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try target.setResourceValues(flags)
    }
    static func fingerprint(_ bytes: Data) -> String {
        SHA256.hash(data: bytes).prefix(4).map { String(format: "%02X", $0) }.joined()
    }
    private static func derive(_ own: PrivateKey, peer: Data) throws -> SymmetricKey {
        let other = try Curve25519.KeyAgreement.PublicKey(rawRepresentation: peer)
        let shared = try own.sharedSecretFromKeyAgreement(with: other)
        return shared.hkdfDerivedSymmetricKey(using: SHA256.self, salt: Data("buick-widget-v3".utf8),
                                             sharedInfo: Data("snapshot".utf8), outputByteCount: 32)
    }
    private static func reply(_ folder: URL, _ bytes: Data) -> URL {
        folder.appendingPathComponent("buick-link-" + SHA256.hash(data: bytes).prefix(16).map { String(format: "%02x", $0) }.joined())
    }
    static func pendingRequest(for peer: Data) -> URL? {
        guard direct == nil, let folder = container, peer.count == 32 else { return nil }
        let request = folder.appendingPathComponent("buick-widget-request-v3")
        guard let info = try? request.resourceValues(forKeys: [.fileResourceTypeKey, .fileSizeKey]),
              info.fileResourceType == .regular, info.fileSize == 32,
              (try? Data(contentsOf: request)) == Data(SHA256.hash(data: peer)) else { return nil }
        return request
    }
    static func acceptLink(_ peer: Data) throws {
        guard let request = pendingRequest(for: peer), let folder = container,
              let target = keyURL else { throw Failure.invalid }
        let own = PrivateKey()
        let secret = try derive(own, peer: peer)
        try own.publicKey.rawRepresentation.write(to: reply(folder, peer), options: .atomic)
        let old = [fileURL, artworkURL, receiptURL, appearanceURL, gaugeURL]
        try savePrivate(secret.withUnsafeBytes { Data($0) }, at: target)
        try? FileManager.default.removeItem(at: request)
        for case let url? in old { try? FileManager.default.removeItem(at: url) }
    }
    static func widgetLink() -> Data? {
        guard direct == nil, key == nil, let folder = container, let target = keyURL,
              let seed = local?.appendingPathComponent("widget-link-v3.key") else { return nil }
        do {
            let own: PrivateKey
            if FileManager.default.fileExists(atPath: seed.path) {
                own = try PrivateKey(rawRepresentation: Data(contentsOf: seed))
            } else {
                own = PrivateKey()
                try savePrivate(own.rawRepresentation, at: seed)
            }
            let pub = own.publicKey.rawRepresentation
            let response = reply(folder, pub)
            if let info = try? response.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
               info.isRegularFile == true, info.isSymbolicLink == false, info.fileSize == 32,
               let peer = try? Data(contentsOf: response), let secret = try? derive(own, peer: peer) {
                let tag = HMAC<SHA256>.authenticationCode(for: Data("buick-file".utf8), using: secret)
                    .prefix(12).map { String(format: "%02x", $0) }.joined()
                let status = folder.appendingPathComponent("buick-" + tag + "-status.bin")
                if let data = open(status, using: secret),
                   (try? JSONDecoder().decode(VehicleWidgetSnapshot.self, from: data)) != nil {
                    try savePrivate(secret.withUnsafeBytes { Data($0) }, at: target)
                    try? FileManager.default.removeItem(at: response)
                    try? FileManager.default.removeItem(at: seed)
                    return nil
                }
            }
            try Data(SHA256.hash(data: pub)).write(to: folder.appendingPathComponent("buick-widget-request-v3"), options: .atomic)
            return pub
        } catch { return nil }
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
        if isGeneralCar(url) {
            guard let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey]),
                  info.isRegularFile == true, info.isSymbolicLink == false, (info.fileSize ?? Int.max) <= 637500,
                  let bytes = try? Data(contentsOf: url), isCarRender(bytes) else { return nil }
            return bytes
        }
        if direct != nil {
            guard let bytes = try? Data(contentsOf: url), bytes.count <= 900000 else { return nil }
            return bytes
        }
        guard let secret = key else { return nil }
        return open(url, using: secret)
    }
    static func write(_ data: Data, to url: URL) throws {
        if isGeneralCar(url) {
            guard isCarRender(data) else { throw Failure.invalid }
            try savePrivate(data, at: url)
            return
        }
        if direct != nil {
            var file = url
            try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try file.setResourceValues(flags)
            return
        }
        guard let secret = key else { throw Failure.unavailable }
        try seal(data, to: url, using: secret)
    }
    static func loadAppearance() -> VehicleWidgetAppearance {
        guard let file = appearanceURL, let data = read(file),
              let model = try? JSONDecoder().decode(VehicleWidgetAppearance.self, from: data) else {
            return VehicleWidgetAppearance(theme: "navy", jpeg: nil)
        }
        return model
    }

    // A general group is untrusted. Only these two vehicle metrics may cross it.
    private struct Gauge: Codable, Equatable {
        let rangeKm: Int?
        let fuelPercent: Int?
        var valid: Bool {
            (rangeKm != nil || fuelPercent != nil) &&
            (0...9999).contains(rangeKm ?? 0) && (0...100).contains(fuelPercent ?? 0)
        }
    }
    static var gaugeURL: URL? {
        guard direct == nil, key == nil else { return nil }
        return container?.appendingPathComponent("buick-widget-gauge-v1.json")
    }
    static func publishGauge(_ snapshot: VehicleWidgetSnapshot, to url: URL) throws {
        let value = Gauge(rangeKm: snapshot.rangeKm, fuelPercent: snapshot.fuelPercent)
        guard value.valid else { throw Failure.invalid }
        var target = url
        try JSONEncoder().encode(value).write(to: target, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try target.setResourceValues(flags)
    }
    private static func loadGauge() -> VehicleWidgetSnapshot? {
        guard let url = gaugeURL,
              let info = try? url.resourceValues(forKeys: [.isRegularFileKey, .isSymbolicLinkKey, .fileSizeKey, .contentModificationDateKey]),
              info.isRegularFile == true, info.isSymbolicLink == false, (info.fileSize ?? 257) <= 256,
              let modified = info.contentModificationDate, modified <= Date(),
              let bytes = try? Data(contentsOf: url), bytes.count <= 256,
              let value = try? JSONDecoder().decode(Gauge.self, from: bytes), value.valid else { return nil }
        return VehicleWidgetSnapshot(name: "别克 Control", rangeKm: value.rangeKm, fuelPercent: value.fuelPercent,
                                     odometerKm: nil, locked: nil, updatedAt: modified.timeIntervalSince1970 * 1000)
    }

    static func load() -> VehicleWidgetSnapshot? {
        if fileURL == nil { return loadGauge() }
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

    static func load() -> VehicleReceipt? {
        guard let url = VehicleWidgetStorage.receiptURL, let data = VehicleWidgetStorage.read(url) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
}
