import Foundation
import UIKit
import AVFoundation
import Capacitor

// The KAMUI-derived bridge is compiled as Objective-C in CarPlayKamuiCore.m.
// These C symbols are added to the same app target by prepare-ios-carplay-wallpaper.js.
@_silgen_name("CarPlayKamuiOpenWallpaperDirectory")
private func CarPlayKamuiOpenWallpaperDirectory(
    _ linkOut: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>,
    _ errorOut: UnsafeMutablePointer<UnsafeMutablePointer<CChar>?>
) -> Int64

@_silgen_name("CarPlayKamuiClose")
private func CarPlayKamuiClose(_ handle: Int64)

@_silgen_name("CarPlayKamuiFree")
private func CarPlayKamuiFree(_ pointer: UnsafeMutablePointer<CChar>?)

@_silgen_name("CarPlayKamuiCopyGroupID")
private func CarPlayKamuiCopyGroupID() -> UnsafeMutablePointer<CChar>?

private struct CPWError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

private struct CPWCacheAccess {
    let handle: Int64
    let directory: URL
}

private struct CPWBitmapDetails {
    let width: Int
    let height: Int
    let image: UIImage?
}

private struct CPWClassicBitmap {
    let width: Int
    let height: Int
    let bytesPerRow: Int
    let pixelLength: Int
    let pixelData: Data
    let trailer: Data
}

/// CarPlay 原厂壁纸 + DIY Capacitor 6 原生插件（仅 iOS）
///
/// Cache writes go through KAMUI's container escape. The bridge only resolves the
/// fixed CarPlayApp wallpaper directory; no general file browser is exposed.
@objc(CarPlayWallpaperPlugin)
public final class CarPlayWallpaperPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "CarPlayWallpaperPlugin"
    public let jsName = "CarPlayWallpaper"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getCapabilities", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listTargets", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "applyWallpaper", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "restoreTarget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getRefreshStatus", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "startRefreshPairing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "cancelRefreshPairing", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openRefreshSettings", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "refreshCarPlay", returnType: CAPPluginReturnPromise),
    ]

    private static let targetRegex = try! NSRegularExpression(pattern: "^CARWallpaper[A-Za-z0-9]+-(Dark|Light)-([0-9]+)\\.cpbitmap$")
    private static let operationQueue = DispatchQueue(label: "com.buick.carplaywallpaper.operation", qos: .userInitiated)
    private static let minSystemMajor = 27
    private static let maxBase64Characters = 60_000_000

    // MARK: - Public plugin methods

    @objc public func getCapabilities(_ call: CAPPluginCall) {
        Self.operationQueue.async {
            let major = ProcessInfo.processInfo.operatingSystemVersion.majorVersion
            let mainInfo: (String, Bool) = DispatchQueue.main.sync {
                (UIDevice.current.systemVersion, self.isCarPlayScreenConnected())
            }
            let systemVersion = mainInfo.0
            let connected = mainInfo.1
            let appGroup = self.resolveAppGroupId()
            var cacheAccessible = false
            var reason = ""

            if major < Self.minSystemMajor {
                reason = "CarPlay 壁纸功能需要 iOS 27 或更高版本（当前 iOS \(systemVersion)）"
            } else if appGroup == nil {
                reason = "未检测到 App Group 权限；重签时请保留 App Group"
            } else {
                do {
                    let access = try self.openCarPlayCache()
                    cacheAccessible = true
                    CarPlayKamuiClose(access.handle)
                } catch {
                    reason = self.describe(error)
                }
            }

            call.resolve([
                "supported": major >= Self.minSystemMajor && appGroup != nil,
                "iosVersion": systemVersion,
                "iosMajor": major,
                "appGroup": appGroup ?? "",
                "carPlayConnected": connected,
                "cacheAccessible": cacheAccessible,
                "reason": reason,
                "requiresRestart": false,
                "refreshPaired": CarPlayRefreshBridge.shared.hasPairingFile,
            ])
        }
    }

    @objc public func listTargets(_ call: CAPPluginCall) {
        Self.operationQueue.async {
            let connected: Bool = DispatchQueue.main.sync { self.isCarPlayScreenConnected() }
            do {
                let access = try self.openCarPlayCache()
                defer { CarPlayKamuiClose(access.handle) }

                let files = try FileManager.default.contentsOfDirectory(atPath: access.directory.path).sorted()
                var targets: [[String: Any]] = []

                for file in files {
                    guard self.isValidTargetId(file) else { continue }
                    let targetURL = access.directory.appendingPathComponent(file)
                    guard let data = try? Data(contentsOf: targetURL) else { continue }
                    let details = self.inspectBitmap(data)

                    let mode = self.targetMode(file) ?? "dark"
                    let index = self.targetIndex(file) ?? 0
                    let width = details.width
                    let height = details.height
                    let previewData = details.image.flatMap { self.previewDataURL($0) } ?? ""
                    let backupURL = self.backupDirectoryURL()?.appendingPathComponent(file)
                    let hasBackup = backupURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
                    let geometry: [String: Any] = [
                        "canvasWidth": width,
                        "canvasHeight": height,
                        "coordinateOrigin": "top-left",
                        "contentRect": [
                            "x": 0,
                            "y": 0,
                            "width": width,
                            "height": height,
                        ],
                        "offsetX": 0,
                        "offsetY": 0,
                        "scale": 1.0,
                        "orientation": width >= height ? "landscape" : "portrait",
                    ]

                    targets.append([
                        "id": file,
                        "filename": file,
                        "mode": mode,
                        "index": index,
                        "hasBackup": hasBackup,
                        "preview": previewData,
                        "geometry": geometry,
                    ])
                }

                call.resolve([
                    "targets": targets,
                    "carPlayConnected": connected,
                    "cacheAccessible": true,
                ])
            } catch {
                call.resolve([
                    "targets": [],
                    "carPlayConnected": connected,
                    "cacheAccessible": false,
                    "error": self.describe(error),
                ])
            }
        }
    }

    @objc public func applyWallpaper(_ call: CAPPluginCall) {
        guard let targetId = call.getString("targetId"), self.isValidTargetId(targetId) else {
            call.reject("缺少有效的 CarPlay 目标槽位")
            return
        }
        guard let imageDataUrl = call.getString("imageBase64"), !imageDataUrl.isEmpty else {
            call.reject("缺少壁纸图片数据")
            return
        }
        guard imageDataUrl.count <= Self.maxBase64Characters else {
            call.reject("壁纸图片数据过大")
            return
        }
        let geometry = call.getObject("geometry")

        Self.operationQueue.async {
            do {
                let access = try self.openCarPlayCache()
                defer { CarPlayKamuiClose(access.handle) }

                let targetURL = access.directory.appendingPathComponent(targetId)
                guard let originalData = try? Data(contentsOf: targetURL), !originalData.isEmpty else {
                    throw CPWError(message: "未找到目标壁纸缓存文件：\(targetId)")
                }
                guard let backupDirectory = self.backupDirectoryURL() else {
                    throw CPWError(message: "未能创建壁纸备份目录")
                }
                let backupURL = backupDirectory.appendingPathComponent(targetId)
                if !FileManager.default.fileExists(atPath: backupURL.path) {
                    try originalData.write(to: backupURL, options: .atomic)
                }

                guard let imageData = self.decodeDataURL(imageDataUrl), let sourceImage = UIImage(data: imageData) else {
                    throw CPWError(message: "壁纸图片解码失败")
                }

                let originalDetails = self.inspectBitmap(originalData)
                var width = originalDetails.width
                var height = originalDetails.height
                if width <= 0 || height <= 0 {
                    let fallbackWidth = self.number(geometry?["canvasWidth"]).map { Int($0) } ?? 0
                    let fallbackHeight = self.number(geometry?["canvasHeight"]).map { Int($0) } ?? 0
                    width = fallbackWidth
                    height = fallbackHeight
                }
                guard width > 0, height > 0, width <= 16384, height <= 16384 else {
                    throw CPWError(message: "未能读取目标壁纸的像素尺寸")
                }

                let rendered = self.renderImageToTargetGeometry(
                    sourceImage,
                    targetWidth: width,
                    targetHeight: height,
                    geometry: geometry
                )
                guard let output = self.encodeWallpaper(
                    rendered,
                    originalData: originalData,
                    width: width,
                    height: height,
                    directory: access.directory
                ) else {
                    throw CPWError(message: "当前系统未能生成可用的 CPBitmap 壁纸")
                }

                do {
                    try self.writeWallpaperData(output, to: targetURL)
                    guard let checkData = try? Data(contentsOf: targetURL), !checkData.isEmpty else {
                        throw CPWError(message: "壁纸写入后读回失败")
                    }
                    let check = self.inspectBitmap(checkData)
                    guard check.width == width, check.height == height else {
                        throw CPWError(message: "壁纸写入后尺寸校验失败")
                    }
                } catch {
                    try? self.writeWallpaperData(originalData, to: targetURL)
                    throw error
                }

                call.resolve([
                    "ok": true,
                    "targetId": targetId,
                    "canvasWidth": width,
                    "canvasHeight": height,
                    "needsRestart": false,
                    "message": "已写入 CarPlay 壁纸（原槽位已备份）",
                ])
            } catch {
                call.reject(self.describe(error))
            }
        }
    }

    @objc public func restoreTarget(_ call: CAPPluginCall) {
        guard let targetId = call.getString("targetId"), self.isValidTargetId(targetId) else {
            call.reject("缺少有效的 CarPlay 目标槽位")
            return
        }
        Self.operationQueue.async {
            do {
                guard let backupDirectory = self.backupDirectoryURL() else {
                    throw CPWError(message: "未能访问壁纸备份目录")
                }
                let backupURL = backupDirectory.appendingPathComponent(targetId)
                guard let backupData = try? Data(contentsOf: backupURL), !backupData.isEmpty else {
                    throw CPWError(message: "该槽位没有可用的原厂备份")
                }

                let access = try self.openCarPlayCache()
                defer { CarPlayKamuiClose(access.handle) }
                let targetURL = access.directory.appendingPathComponent(targetId)
                try self.writeWallpaperData(backupData, to: targetURL)

                guard let checkData = try? Data(contentsOf: targetURL), !checkData.isEmpty else {
                    throw CPWError(message: "原厂壁纸恢复后读回失败")
                }
                let check = self.inspectBitmap(checkData)
                guard check.width > 0, check.height > 0 else {
                    throw CPWError(message: "原厂壁纸恢复后校验失败")
                }

                call.resolve([
                    "ok": true,
                    "targetId": targetId,
                    "needsRestart": false,
                    "message": "已恢复原厂系统壁纸",
                ])
            } catch {
                call.reject(self.describe(error))
            }
        }
    }

    @objc public func getRefreshStatus(_ call: CAPPluginCall) {
        call.resolve(CarPlayRefreshBridge.shared.status())
    }

    @objc public func startRefreshPairing(_ call: CAPPluginCall) {
        CarPlayRefreshBridge.shared.startPairing()
        call.resolve(CarPlayRefreshBridge.shared.status())
    }

    @objc public func cancelRefreshPairing(_ call: CAPPluginCall) {
        CarPlayRefreshBridge.shared.cancelPairing()
        call.resolve(CarPlayRefreshBridge.shared.status())
    }

    @objc public func openRefreshSettings(_ call: CAPPluginCall) {
        CarPlayRefreshBridge.shared.openPairingSettings()
        call.resolve(["ok": true])
    }

    @objc public func refreshCarPlay(_ call: CAPPluginCall) {
        Self.operationQueue.async {
            do {
                let result = try CarPlayRefreshBridge.shared.refreshCarPlay()
                call.resolve(result)
            } catch {
                call.reject(error.localizedDescription)
            }
        }
    }

    // MARK: - KAMUI cache access

    private func resolveAppGroupId() -> String? {
        if let pointer = CarPlayKamuiCopyGroupID() {
            let group = String(cString: pointer)
            CarPlayKamuiFree(pointer)
            if !group.isEmpty,
               FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil {
                return group
            }
        }
        if let group = Bundle.main.object(forInfoDictionaryKey: "BuickWidgetAppGroup") as? String,
           !group.isEmpty,
           FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group) != nil {
            return group
        }
        let fallback = "group.com.buick.lacrosse3d.widget"
        if FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: fallback) != nil {
            return fallback
        }
        return nil
    }

    private func openCarPlayCache() throws -> CPWCacheAccess {
        var linkPointer: UnsafeMutablePointer<CChar>?
        var errorPointer: UnsafeMutablePointer<CChar>?
        let handle = CarPlayKamuiOpenWallpaperDirectory(&linkPointer, &errorPointer)

        var errorMessage: String?
        if let errorPointer {
            errorMessage = String(cString: errorPointer)
            CarPlayKamuiFree(errorPointer)
        }

        guard handle >= 0, let linkPointer else {
            if let linkPointer { CarPlayKamuiFree(linkPointer) }
            throw CPWError(message: errorMessage ?? "未能访问 CarPlay 系统壁纸缓存")
        }
        let path = String(cString: linkPointer)
        CarPlayKamuiFree(linkPointer)
        return CPWCacheAccess(
            handle: handle,
            directory: URL(fileURLWithPath: path, isDirectory: true)
        )
    }

    private func describe(_ error: Error) -> String {
        if let error = error as? LocalizedError, let description = error.errorDescription {
            return description
        }
        return error.localizedDescription
    }

    private func isCarPlayScreenConnected() -> Bool {
        if #available(iOS 13.0, *) {
            let hasCarPlayScene = UIApplication.shared.connectedScenes.contains { scene in
                String(describing: type(of: scene)).contains("CPTemplateApplicationScene") ||
                scene.session.role.rawValue.contains("CarPlay")
            }
            if hasCarPlayScene { return true }
        }
        let audioRoute = AVAudioSession.sharedInstance().currentRoute
        if audioRoute.outputs.contains(where: { $0.portType == .carAudio }) ||
           audioRoute.inputs.contains(where: { $0.portType == .carAudio }) {
            return true
        }
        return UIScreen.screens.count > 1
    }

    // MARK: - Target ID, backups, and writes

    private func isValidTargetId(_ value: String) -> Bool {
        guard !value.isEmpty, !value.contains("/"), !value.contains("..") else { return false }
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        guard let match = Self.targetRegex.firstMatch(in: value, options: [], range: range) else { return false }
        return match.range == range
    }

    private func targetMode(_ value: String) -> String? {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        guard let match = Self.targetRegex.firstMatch(in: value, options: [], range: range),
              let modeRange = Range(match.range(at: 1), in: value) else { return nil }
        return String(value[modeRange]).lowercased()
    }

    private func targetIndex(_ value: String) -> Int? {
        let range = NSRange(value.startIndex..<value.endIndex, in: value)
        guard let match = Self.targetRegex.firstMatch(in: value, options: [], range: range),
              let indexRange = Range(match.range(at: 2), in: value) else { return nil }
        return Int(value[indexRange])
    }

    private func backupDirectoryURL() -> URL? {
        guard let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first else {
            return nil
        }
        let directory = appSupport.appendingPathComponent("CarPlayWallpaperBackups", isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            return directory
        } catch {
            return nil
        }
    }

    private func writeWallpaperData(_ data: Data, to targetURL: URL) throws {
        let directory = targetURL.deletingLastPathComponent()
        let tempURL = directory.appendingPathComponent(".cpwp-\(UUID().uuidString).tmp")
        try data.write(to: tempURL, options: [])
        do {
            if FileManager.default.fileExists(atPath: targetURL.path) {
                _ = try FileManager.default.replaceItemAt(targetURL, withItemAt: tempURL)
            } else {
                try FileManager.default.moveItem(at: tempURL, to: targetURL)
            }
        } catch {
            try? FileManager.default.removeItem(at: tempURL)
            throw error
        }
    }

    // MARK: - Image helpers

    private func number(_ value: Any?) -> CGFloat? {
        if let number = value as? NSNumber { return CGFloat(number.doubleValue) }
        if let value = value as? Double { return CGFloat(value) }
        if let value = value as? Int { return CGFloat(value) }
        return nil
    }

    private func renderImageToTargetGeometry(_ source: UIImage, targetWidth: Int, targetHeight: Int, geometry: [String: Any]?) -> UIImage {
        let width = max(1, targetWidth)
        let height = max(1, targetHeight)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format)
        return renderer.image { _ in
            UIColor.black.setFill()
            UIRectFill(CGRect(x: 0, y: 0, width: width, height: height))

            let sourceWidth = max(1, source.size.width * source.scale)
            let sourceHeight = max(1, source.size.height * source.scale)
            let baseScale = max(CGFloat(width) / sourceWidth, CGFloat(height) / sourceHeight)
            let userScale = self.number(geometry?["scale"]).map { max(0.5, min(3.0, $0)) } ?? 1.0
            let scale = baseScale * userScale
            let drawWidth = sourceWidth * scale
            let drawHeight = sourceHeight * scale
            let offsetX = self.number(geometry?["offsetX"]) ?? 0
            let offsetY = self.number(geometry?["offsetY"]) ?? 0
            let drawRect = CGRect(
                x: (CGFloat(width) - drawWidth) / 2.0 + offsetX,
                y: (CGFloat(height) - drawHeight) / 2.0 + offsetY,
                width: drawWidth,
                height: drawHeight
            )
            source.draw(in: drawRect)
        }
    }

    private func previewDataURL(_ image: UIImage) -> String? {
        let pixelWidth = image.size.width * image.scale
        let pixelHeight = image.size.height * image.scale
        guard pixelWidth > 0, pixelHeight > 0 else { return nil }
        let maxPixel: CGFloat = 960
        let ratio = min(1.0, maxPixel / max(pixelWidth, pixelHeight))
        let targetSize = CGSize(width: max(1, pixelWidth * ratio), height: max(1, pixelHeight * ratio))
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1.0
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
        let thumbnail = renderer.image { _ in
            UIColor.black.setFill()
            UIRectFill(CGRect(origin: .zero, size: targetSize))
            image.draw(in: CGRect(origin: .zero, size: targetSize))
        }
        guard let jpeg = thumbnail.jpegData(compressionQuality: 0.72) else { return nil }
        return "data:image/jpeg;base64," + jpeg.base64EncodedString()
    }

    private func decodeDataURL(_ value: String) -> Data? {
        let base64: String
        if let comma = value.firstIndex(of: ",") {
            base64 = String(value[value.index(after: comma)...])
        } else {
            base64 = value
        }
        return Data(base64Encoded: base64, options: .ignoreUnknownCharacters)
    }

    // MARK: - CPBitmap reading

    private typealias CPKDecodeFunction = @convention(c) (CFData, UnsafeMutableRawPointer?, Int32, UnsafeMutableRawPointer?) -> Unmanaged<CFArray>?

    private func decodeCPBitmapData(_ data: Data) -> UIImage? {
        if let image = decodeCPBitmapWithSystem(data) {
            return image
        }
        if let classic = parseClassicBitmap(data), let image = makeImage(from: classic) {
            return image
        }
        return nil
    }

    private func decodeCPBitmapWithSystem(_ data: Data) -> UIImage? {
        guard let handle = dlopen("/System/Library/PrivateFrameworks/AppSupport.framework/AppSupport", RTLD_LAZY)
                ?? dlopen(nil, RTLD_LAZY),
              let symbol = dlsym(handle, "CPBitmapCreateImagesFromData") else {
            return nil
        }
        let function = unsafeBitCast(symbol, to: CPKDecodeFunction.self)
        guard let unmanaged = function(data as CFData, nil, 1, nil) else { return nil }
        let array = unmanaged.takeRetainedValue()
        guard CFArrayGetCount(array) > 0,
              let raw = CFArrayGetValueAtIndex(array, 0) else {
            return nil
        }
        let image = unsafeBitCast(raw, to: CGImage.self)
        return UIImage(cgImage: image)
    }

    private func parseClassicBitmap(_ data: Data) -> CPWClassicBitmap? {
        let bytes = [UInt8](data)
        guard bytes.count > 128 else { return nil }
        let marker = Array("bplist00".utf8)
        var markerOffset: Int?
        if bytes.count >= marker.count {
            for offset in stride(from: bytes.count - marker.count, through: 0, by: -1) {
                if Array(bytes[offset..<(offset + marker.count)]) == marker {
                    markerOffset = offset
                    break
                }
            }
        }
        guard let markerOffset, markerOffset > 0 else { return nil }

        func readU16(_ offset: Int) -> Int {
            guard offset >= 0, offset + 1 < bytes.count else { return 0 }
            return Int(bytes[offset]) | (Int(bytes[offset + 1]) << 8)
        }
        func readU32(_ offset: Int) -> Int {
            guard offset >= 0, offset + 3 < bytes.count else { return 0 }
            return Int(bytes[offset]) | (Int(bytes[offset + 1]) << 8) |
                   (Int(bytes[offset + 2]) << 16) | (Int(bytes[offset + 3]) << 24)
        }

        var width = readU16(bytes.count - 20)
        var height = readU16(bytes.count - 16)
        if width == 0 || height == 0 {
            width = readU32(bytes.count - 20)
            height = readU32(bytes.count - 16)
        }
        guard width > 0, height > 0, width <= 16384, height <= 16384 else { return nil }

        let pixelLength = markerOffset
        var bytesPerRow = height > 0 ? pixelLength / height : 0
        if bytesPerRow < width * 4 || pixelLength % height != 0 {
            bytesPerRow = ((width + 15) / 16) * 16 * 4
        }
        guard bytesPerRow >= width * 4, bytesPerRow * height == pixelLength else { return nil }

        let pixelData = data.subdata(in: 0..<markerOffset)
        let trailer = data.subdata(in: markerOffset..<data.count)
        return CPWClassicBitmap(
            width: width,
            height: height,
            bytesPerRow: bytesPerRow,
            pixelLength: pixelLength,
            pixelData: pixelData,
            trailer: trailer
        )
    }

    private func makeImage(from bitmap: CPWClassicBitmap) -> UIImage? {
        var pixels = bitmap.pixelData
        let image: CGImage? = pixels.withUnsafeMutableBytes { raw -> CGImage? in
            guard let base = raw.baseAddress,
                  let context = CGContext(
                    data: base,
                    width: bitmap.width,
                    height: bitmap.height,
                    bitsPerComponent: 8,
                    bytesPerRow: bitmap.bytesPerRow,
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue |
                                CGBitmapInfo.byteOrder32Little.rawValue
                  ) else {
                return nil
            }
            return context.makeImage()
        }
        return image.map { UIImage(cgImage: $0) }
    }

    private func parseAAPLSize(_ data: Data) -> (Int, Int)? {
        let bytes = [UInt8](data)
        guard bytes.count > 8,
              Array(bytes[0..<8]) == [0x41, 0x41, 0x50, 0x4C, 0x0D, 0x0A, 0x1A, 0x0A] else {
            return nil
        }
        func readU32(_ offset: Int) -> Int {
            guard offset >= 0, offset + 3 < bytes.count else { return 0 }
            return Int(bytes[offset]) | (Int(bytes[offset + 1]) << 8) |
                   (Int(bytes[offset + 2]) << 16) | (Int(bytes[offset + 3]) << 24)
        }
        var offset = 8
        while offset + 8 <= bytes.count {
            let length = readU32(offset)
            let tagStart = offset + 4
            let dataStart = offset + 8
            let tag = String(bytes: bytes[tagStart..<(tagStart + 4)], encoding: .ascii) ?? ""
            if tag == "HEAD", dataStart + 32 <= bytes.count {
                let width = readU32(dataStart + 24)
                let height = readU32(dataStart + 28)
                if width > 0, height > 0, width <= 16384, height <= 16384 {
                    return (width, height)
                }
            }
            if length == 0 { break }
            if dataStart + length > bytes.count { break }
            offset = dataStart + length
        }
        return nil
    }

    private func inspectBitmap(_ data: Data) -> CPWBitmapDetails {
        if let image = decodeCPBitmapData(data) {
            let width = Int((image.size.width * image.scale).rounded())
            let height = Int((image.size.height * image.scale).rounded())
            return CPWBitmapDetails(width: width, height: height, image: image)
        }
        if let classic = parseClassicBitmap(data) {
            return CPWBitmapDetails(width: classic.width, height: classic.height, image: nil)
        }
        if let size = parseAAPLSize(data) {
            return CPWBitmapDetails(width: size.0, height: size.1, image: nil)
        }
        return CPWBitmapDetails(width: 0, height: 0, image: nil)
    }

    // MARK: - CPBitmap writing

    private func encodeWallpaper(_ image: UIImage, originalData: Data, width: Int, height: Int, directory: URL) -> Data? {
        if let classic = parseClassicBitmap(originalData),
           classic.width == width, classic.height == height,
           let pixels = renderBGRA(image, width: width, height: height, bytesPerRow: classic.bytesPerRow),
           pixels.count == classic.pixelLength {
            var output = pixels
            output.append(classic.trailer)
            return output
        }

        if let privateOutput = writePrivateCPBitmap(image, directory: directory) {
            let details = inspectBitmap(privateOutput)
            if details.width == width, details.height == height {
                return privateOutput
            }
        }
        return nil
    }

    private func renderBGRA(_ image: UIImage, width: Int, height: Int, bytesPerRow: Int) -> Data? {
        guard let cgImage = image.cgImage else { return nil }
        var pixels = Data(count: bytesPerRow * height)
        let rendered = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress,
                  let context = CGContext(
                    data: base,
                    width: width,
                    height: height,
                    bitsPerComponent: 8,
                    bytesPerRow: bytesPerRow,
                    space: CGColorSpaceCreateDeviceRGB(),
                    bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue |
                                CGBitmapInfo.byteOrder32Little.rawValue
                  ) else {
                return false
            }
            context.interpolationQuality = .high
            context.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return rendered ? pixels : nil
    }

    private func writePrivateCPBitmap(_ image: UIImage, directory: URL) -> Data? {
        let selector = NSSelectorFromString("writeToCPBitmapFile:flags:")
        guard image.responds(to: selector) else { return nil }
        typealias WriteIMP = @convention(c) (AnyObject, Selector, NSString, Int32) -> ObjCBool
        guard let imp = image.method(for: selector) else { return nil }
        let function = unsafeBitCast(imp, to: WriteIMP.self)

        let temporaryURL = directory.appendingPathComponent(".cpwp-\(UUID().uuidString).cpbitmap")
        let ok = function(image, selector, temporaryURL.path as NSString, 1).boolValue
        defer { try? FileManager.default.removeItem(at: temporaryURL) }
        guard ok, let data = try? Data(contentsOf: temporaryURL), !data.isEmpty else { return nil }
        return data
    }
}
