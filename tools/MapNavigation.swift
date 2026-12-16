import Capacitor
import CoreLocation
import UIKit

@objc(MapNavigationPlugin)
public final class MapNavigationPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "MapNavigationPlugin"
    public let jsName = "MapNavigation"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "open", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "getSafeTop", returnType: CAPPluginReturnPromise)!,
        CAPPluginMethod(name: "reverseGeocode", returnType: CAPPluginReturnPromise)!,
    ]

    @objc public func getSafeTop(_ call: CAPPluginCall) {
        DispatchQueue.main.async {
            let view = self.bridge?.viewController?.view
            let top = max(view?.safeAreaInsets.top ?? 0, view?.window?.safeAreaInsets.top ?? 0)
            call.resolve(["top": Double(top)])
        }
    }

    @objc public func reverseGeocode(_ call: CAPPluginCall) {
        guard let lat = call.getDouble("lat"), let lon = call.getDouble("lon"),
              CLLocationCoordinate2DIsValid(CLLocationCoordinate2D(latitude: lat, longitude: lon)) else {
            call.resolve(["address": ""])
            return
        }
        DispatchQueue.main.async {
            let geocoder = CLGeocoder()
            let location = CLLocation(latitude: lat, longitude: lon)
            geocoder.reverseGeocodeLocation(location, preferredLocale: Locale(identifier: "zh_CN")) { [geocoder] places, _ in
                defer { withExtendedLifetime(geocoder) {} }
                guard let place = places?.first else {
                    call.resolve(["address": ""])
                    return
                }
                let street = [place.thoroughfare, place.subThoroughfare].compactMap { $0 }.joined()
                let parts = [place.administrativeArea, place.locality, place.subLocality, street, place.name]
                var address = ""
                for part in parts.compactMap({ $0 }) where !part.isEmpty && !address.contains(part) {
                    if part.rangeOfCharacter(from: .letters) != nil { address += part }
                }
                call.resolve([
                    "address": address,
                    "province": place.administrativeArea ?? "",
                    "city": place.locality ?? place.subAdministrativeArea ?? "",
                ])
            }
        }
    }

    @objc public func open(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"), let url = URL(string: raw),
              (url.scheme == "iosamap" && url.host == "navi") || url.scheme == "maps" || isWebDirections(url) else {
            call.resolve(["opened": false])
            return
        }
        let fallback = call.getString("fallbackUrl").flatMap { URL(string: $0) }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { opened in
                guard !opened, let fallback = fallback, fallback != url, self.isWebDirections(fallback) else {
                    call.resolve(["opened": opened])
                    return
                }
                UIApplication.shared.open(fallback, options: [:]) { opened in
                    call.resolve(["opened": opened])
                }
            }
        }
    }

    private func isWebDirections(_ url: URL) -> Bool {
        return url.scheme == "https" && ["uri.amap.com", "maps.apple.com"].contains(url.host ?? "")
    }
}

public final class MapNavigationViewController: CAPBridgeViewController {
    public override func capacitorDidLoad() {
        super.capacitorDidLoad()
        bridge?.registerPluginInstance(MapNavigationPlugin())
        bridge?.registerPluginInstance(VehicleWidgetPlugin())
        // 数字钥匙桥（蓝牙 / Keychain），源码由 prepare-ios-capture.js 注入 AppDelegate.swift
        bridge?.registerPluginInstance(DigitalKeyPlugin())
    }
}
