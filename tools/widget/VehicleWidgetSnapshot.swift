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

    private static var container: URL? {
        guard let group = Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String else { return nil }
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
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
    static var receiptURL: URL? { container?.appendingPathComponent("buick-control-v2-receipt.bin") }
    static var fileURL: URL? { container?.appendingPathComponent("buick-control-v2-status.bin") }
    static var artworkURL: URL? { container?.appendingPathComponent("buick-control-v2-car.bin") }
    static var appearanceURL: URL? { container?.appendingPathComponent("buick-control-v2-style.bin") }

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
    static func startPairing() throws {
        guard var pending = pendingURL, let proof = proofURL else { throw Failure.unavailable }
        let code = SymmetricKey(size: .bits128).withUnsafeBytes { bytes in
            bytes.prefix(12).map { String(format: "%02X", $0) }.joined()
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
        guard let proof = proofURL else { throw Failure.unavailable }
        let secret = derive(code)
        guard code.count == 24, code.allSatisfy({ $0.isHexDigit }),
              let bytes = open(proof, using: secret),
              let expiry = try? JSONDecoder().decode(Date.self, from: bytes),
              expiry > Date(), expiry.timeIntervalSinceNow <= 601 else { throw Failure.invalid }
        try persist(secret)
        try seal(Data("paired".utf8), to: proof, using: secret)
    }
    @available(iOS 14.0, *)
    static func pairingDisplay() -> (String, Date)? {
        guard let pending = pendingURL, let bytes = try? Data(contentsOf: pending),
              let request = try? JSONDecoder().decode(Pending.self, from: bytes), let proof = proofURL else { return nil }
        let secret = derive(request.code)
        if open(proof, using: secret) == Data("paired".utf8) {
            do { try persist(secret) } catch { return nil }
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

    static func load() -> VehicleReceipt? {
        guard let url = VehicleWidgetStorage.receiptURL, let data = VehicleWidgetStorage.read(url) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
}
