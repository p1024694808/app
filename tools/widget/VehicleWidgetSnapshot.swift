import Foundation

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

    // The mileage preference belongs to the widget only.
    private static var local: URL? {
        try? FileManager.default.url(for: .applicationSupportDirectory, in: .userDomainMask,
                                     appropriateFor: nil, create: true)
    }
    static var metricURL: URL? { local?.appendingPathComponent("vehicle-mileage.flag") }
    // Only the dedicated, signed App Group is used. No fallback to unrelated groups.
    static var receiptURL: URL? { container?.appendingPathComponent("buick-group-receipt.json") }
    static var fileURL: URL? { container?.appendingPathComponent("buick-group-status.json") }
    static var artworkURL: URL? { container?.appendingPathComponent("buick-group-car.png") }
    static var appearanceURL: URL? { container?.appendingPathComponent("buick-group-style.json") }

    static func read(_ url: URL) -> Data? {
        guard let bytes = try? Data(contentsOf: url), bytes.count <= 900000 else { return nil }
        return bytes
    }

    static func write(_ data: Data, to url: URL) throws {
        var file = url
        try data.write(to: file, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
        var flags = URLResourceValues()
        flags.isExcludedFromBackup = true
        try file.setResourceValues(flags)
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
