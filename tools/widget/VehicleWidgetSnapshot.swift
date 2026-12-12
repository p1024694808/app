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
    private static var envelopeURL: URL? { container?.appendingPathComponent("buick-control-v3-transfer.bin") }
    private static var ackURL: URL? { container?.appendingPathComponent("buick-control-v3-ready.bin") }
    private static var bootstrap: SymmetricKey? {
        guard let string = Bundle.main.object(forInfoDictionaryKey: "BuickWidgetBootstrap") as? String,
              let bytes = Data(base64Encoded: string), bytes.count == 32 else { return nil }
        return SymmetricKey(data: bytes)
    }
    static var receiptURL: URL? { container?.appendingPathComponent("buick-control-v2-receipt.bin") }
    static var fileURL: URL? { container?.appendingPathComponent("buick-control-v2-status.bin") }
    static var artworkURL: URL? { container?.appendingPathComponent("buick-control-v2-car.bin") }
    static var appearanceURL: URL? { container?.appendingPathComponent("buick-control-v2-style.bin") }

    enum Failure: Error { case unavailable, invalid }
    private static var key: SymmetricKey? {
        guard let url = keyURL, let bytes = try? Data(contentsOf: url), bytes.count == 32 else { return nil }
        return SymmetricKey(data: bytes)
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
    // The host can publish before the extension is first launched. Only a sealed
    // envelope is exchanged. Once imported, both targets use their own private copy.
    static func prepareHost() throws {
        guard let transfer = envelopeURL, let ack = ackURL, let wrappingKey = bootstrap else {
            throw Failure.unavailable
        }
        let secret: SymmetricKey
        if let existing = key {
            secret = existing
        } else {
            guard let url = keyURL, !FileManager.default.fileExists(atPath: url.path) else { throw Failure.unavailable }
            secret = SymmetricKey(size: .bits256)
            try persist(secret)
        }
        if open(ack, using: secret) == Data("ready".utf8) { return }
        let bytes = secret.withUnsafeBytes { Data($0) }
        if open(transfer, using: wrappingKey) != bytes {
            try seal(bytes, to: transfer, using: wrappingKey)
        }
    }

    static func prepareExtension() {
        guard let transfer = envelopeURL, let ack = ackURL, let wrappingKey = bootstrap else { return }
        do {
            if let bytes = open(transfer, using: wrappingKey), bytes.count == 32 {
                let imported = SymmetricKey(data: bytes)
                try persist(imported)
                try seal(Data("ready".utf8), to: ack, using: imported)
                try? FileManager.default.removeItem(at: transfer)
            } else if let existing = key, open(ack, using: existing) != Data("ready".utf8) {
                try seal(Data("ready".utf8), to: ack, using: existing)
            } else if key == nil, let url = keyURL, !FileManager.default.fileExists(atPath: url.path) {
                // A removed extension may have lost its private copy.
                try? FileManager.default.removeItem(at: ack)
            }
        } catch { return }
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
