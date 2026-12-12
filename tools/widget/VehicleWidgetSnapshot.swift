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

    static var metricURL: URL? { container?.appendingPathComponent("vehicle-mileage.flag") }
    static var receiptURL: URL? { container?.appendingPathComponent("vehicle-receipt.json") }

    static var fileURL: URL? { container?.appendingPathComponent("vehicle-widget-v1.json") }
    static var artworkURL: URL? { container?.appendingPathComponent("vehicle-artwork.png") }
    static var appearanceURL: URL? { container?.appendingPathComponent("vehicle-appearance.json") }

    static func loadAppearance() -> VehicleWidgetAppearance {
        guard let file = appearanceURL, let data = try? Data(contentsOf: file),
              let model = try? JSONDecoder().decode(VehicleWidgetAppearance.self, from: data) else {
            return VehicleWidgetAppearance(theme: "navy", jpeg: nil)
        }
        return model
    }

    static func load() -> VehicleWidgetSnapshot? {
        guard let file = fileURL, let data = try? Data(contentsOf: file) else { return nil }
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
        guard let url = VehicleWidgetStorage.receiptURL, let data = try? Data(contentsOf: url) else { return nil }
        return try? JSONDecoder().decode(Self.self, from: data)
    }
}
