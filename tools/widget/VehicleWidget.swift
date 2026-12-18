import SwiftUI
import UIKit
import WidgetKit
import AppIntents

@available(iOSApplicationExtension 17.0, *)
struct PairBuickWidget: AppIntent {
    static var title: LocalizedStringResource = "生成小组件配对码"
    static var isDiscoverable: Bool { false }
    static var authenticationPolicy: IntentAuthenticationPolicy { .requiresAuthentication }
    func perform() async throws -> some IntentResult {
        try VehicleWidgetStorage.startPairing()
        WidgetCenter.shared.reloadTimelines(ofKind: VehicleWidgetStorage.kind)
        return .result()
    }
}

@available(iOSApplicationExtension 17.0, *)
struct ToggleWidgetMileage: AppIntent {
    static var title: LocalizedStringResource = "切换续航与总里程"
    static var isDiscoverable: Bool { false }
    func perform() async throws -> some IntentResult {
        if let url = VehicleWidgetStorage.metricURL {
            if FileManager.default.fileExists(atPath: url.path) {
                try FileManager.default.removeItem(at: url)
            } else {
                try Data([1]).write(to: url, options: .atomic)
            }
        }
        return .result()
    }
}


private struct VehicleEntry: TimelineEntry {
    let pairing: (String, Date)?
    let mileage: Bool
    let receipt: VehicleReceipt?
    let date: Date
    let snapshot: VehicleWidgetSnapshot?
    let artwork: UIImage?
    let appearance: VehicleWidgetAppearance
    let backdrop: UIImage?

    init(date: Date, snapshot: VehicleWidgetSnapshot?) {
        self.date = date
        if snapshot == nil { VehicleWidgetStorage.reconcileMissingKey(widget: true) }
        pairing = VehicleWidgetStorage.pairingDisplay()
        mileage = VehicleWidgetStorage.metricURL.map { FileManager.default.fileExists(atPath: $0.path) } ?? false
        receipt = VehicleReceipt.load()
        self.snapshot = snapshot ?? VehicleWidgetStorage.load()
        artwork = VehicleWidgetStorage.artworkURL.flatMap { VehicleWidgetStorage.read($0) }.flatMap { UIImage(data: $0) } ?? UIImage(named: "BuickFallback")
        let settings = VehicleWidgetStorage.loadAppearance()
        appearance = settings
        backdrop = settings.jpeg.flatMap { UIImage(data: $0) }
    }

    private init(date: Date, previous: Self) {
        self.date = date
        pairing = previous.pairing
        mileage = previous.mileage
        receipt = previous.receipt
        snapshot = previous.snapshot
        artwork = previous.artwork
        appearance = previous.appearance
        backdrop = previous.backdrop
    }

    func dated(_ date: Date) -> Self { Self(date: date, previous: self) }

    static var sample: Self {
        let now = Date()
        return Self(date: now, snapshot: VehicleWidgetSnapshot(
            name: "别克君越", rangeKm: 288, fuelPercent: 62, odometerKm: 18342,
            locked: true, updatedAt: now.timeIntervalSince1970 * 1000
        ))
    }
}

private struct VehicleProvider: TimelineProvider {
    func placeholder(in context: Context) -> VehicleEntry { .sample }

    func getSnapshot(in context: Context, completion: @escaping (VehicleEntry) -> Void) {
        completion(context.isPreview ? .sample : VehicleEntry(date: Date(), snapshot: VehicleWidgetStorage.load()))
    }

    func getTimeline(in context: Context, completion: @escaping (Timeline<VehicleEntry>) -> Void) {
        let now = Date()
        let entry = VehicleEntry(date: now, snapshot: nil)
        var entries = [entry]
        if let expiry = entry.pairing?.1, expiry > now { entries.append(entry.dated(expiry)) }
        if let snapshot = entry.snapshot, snapshot.staleDate > now {
            entries.append(entry.dated(snapshot.staleDate))
        }
        let receiptExpiry = entry.receipt?.expiry
        if let expiry = receiptExpiry, expiry > now {
            entries.append(entry.dated(expiry))
        }
        completion(Timeline(entries: entries.sorted { $0.date < $1.date }, policy: receiptExpiry.map { .after(max(now.addingTimeInterval(5), $0)) } ?? .after(now.addingTimeInterval(900))))
    }
}

private struct VehicleWidgetView: View {
    @Environment(\.widgetFamily) private var family
    let entry: VehicleEntry

    private var medium: Bool { family == .systemMedium }
    private var light: Bool { entry.appearance.theme == "light" }
    private var night: Bool { entry.appearance.theme == "night" }
    private var ink: Color { light ? Color(red: 0.06, green: 0.12, blue: 0.22) : .white }
    private var muted: Color { ink.opacity(light ? 0.76 : 0.82) }
    private var accent: Color {
        if night { return Color(red: 0.52, green: 0.91, blue: 0.76) }
        return light ? Color(red: 0.06, green: 0.31, blue: 0.70) : Color(red: 0.53, green: 0.78, blue: 1)
    }

    var body: some View {
        let content = Group {
            if entry.snapshot == nil {
                if #available(iOSApplicationExtension 17.0, *), VehicleWidgetStorage.supportsPairing,
                   VehicleWidgetStorage.needsPairing || entry.pairing != nil {
                    pairingContent
                } else { showcase }
            } else if night { nightContent } else { standardContent }
        }
        .padding(legacyPadding)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
        .widgetURL(URL(string: "buickcontrol://widget"))
        .privacySensitive()

        if #available(iOSApplicationExtension 17.0, *) {
            content.containerBackground(for: .widget) { background }
        } else {
            content.background(background)
        }
    }

    private var showcase: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Spacer(minLength: 1)
            if medium { controls }
        }
    }

    private var pairingContent: some View {
        VStack(alignment: .leading, spacing: 5) {
            header
            Spacer(minLength: 1)
            if let (code, expiry) = entry.pairing, entry.date < expiry {
                Text(code).font(.system(size: medium ? 16 : 12, weight: .bold, design: .monospaced))
                    .foregroundStyle(ink).lineLimit(medium ? 1 : 2).minimumScaleFactor(0.7)
                if #available(iOSApplicationExtension 17.0, *) {
                    Button(intent: PairBuickWidget()) {
                        Label("重新生成 · 10 分钟有效", systemImage: "arrow.clockwise")
                            .font(.system(size: 11, weight: .medium)).foregroundStyle(accent)
                    }.buttonStyle(.plain)
                }
            } else if #available(iOSApplicationExtension 17.0, *) {
                Button(intent: PairBuickWidget()) {
                    Text("生成配对码").font(.system(size: 13, weight: .semibold))
                        .foregroundStyle(ink).padding(8).background(accent.opacity(0.22), in: Capsule())
                }.buttonStyle(.plain)
            } else {
                EmptyView()
            }
            Text("回到 App → 我的 → 小组件").font(.system(size: 11)).foregroundStyle(muted)
            Spacer(minLength: 1)
            if medium { controls }
        }
    }

    private var standardContent: some View {
        VStack(alignment: .leading, spacing: 0) {
            header
            Spacer(minLength: 1)
            if let snapshot = entry.snapshot {
                if #available(iOSApplicationExtension 17.0, *), snapshot.odometerKm != nil, snapshot.rangeKm != nil {
                    Button(intent: ToggleWidgetMileage()) { range(snapshot) }
                        .buttonStyle(.plain).accessibilityHint("切换续航和总里程")
                } else {
                    range(snapshot)
                }
                fuel(snapshot.fuelPercent)
                if !medium { lockStatus(snapshot.locked).padding(.top, 4) }
            }
            Spacer(minLength: 2)
            if medium { controls.padding(.top, 3) }
        }
    }

    private var nightContent: some View {
        VStack(spacing: 4) {
            nightSilhouette
                .frame(maxHeight: .infinity)
                .layoutPriority(-1)
            if medium { controls }
            VStack(alignment: .leading, spacing: 3) {
                header
                if let snapshot = entry.snapshot {
                    HStack(alignment: .firstTextBaseline, spacing: 4) {
                        Text(snapshot.rangeKm.map { $0.formatted() } ?? "—")
                            .font(.system(size: 23, weight: .semibold)).monospacedDigit()
                            .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.6)
                        Text("km").font(.system(size: 10)).foregroundStyle(muted)
                        Spacer(minLength: 1)
                        if medium { fuel(snapshot.fuelPercent) }
                    }
                    if !medium { fuel(snapshot.fuelPercent) }
                } else {
                    Text("打开 App 同步车况").font(.system(size: 10)).foregroundStyle(muted)
                }
            }
            .padding(.horizontal, 8).padding(.vertical, 4)
            .background(
                RoundedRectangle(cornerRadius: 11)
                    .fill(LinearGradient(colors: [accent.opacity(0.06), accent.opacity(0.12)],
                                         startPoint: .topLeading, endPoint: .bottomTrailing))
            )
            .overlay(RoundedRectangle(cornerRadius: 11).strokeBorder(accent.opacity(0.20), lineWidth: 0.5))
        }
    }

    private var nightSilhouette: some View {
        Canvas { context, size in
            let width = min(size.width * 0.87, size.height * 8)
            let height = width / 8
            let left = (size.width - width) / 2
            let top = (size.height - height) / 2
            let point: (CGFloat, CGFloat) -> CGPoint = { x, y in
                CGPoint(x: left + x * width, y: top + y * height)
            }
            var roof = Path()
            roof.move(to: point(0, 0.90))
            roof.addQuadCurve(to: point(0.27, 0.57), control: point(0.12, 0.59))
            roof.addCurve(to: point(0.76, 0.34), control1: point(0.40, -0.13), control2: point(0.61, 0.06))
            roof.addQuadCurve(to: point(1, 0.52), control: point(0.94, 0.70))
            var belt = Path()
            belt.move(to: point(0.05, 0.84))
            belt.addCurve(to: point(0.69, 0.68), control1: point(0.22, 0.48), control2: point(0.52, 0.78))
            belt.addQuadCurve(to: point(0.95, 0.61), control: point(0.84, 0.49))
            var glow = context
            glow.addFilter(.shadow(color: accent.opacity(0.85), radius: 4, x: 0, y: 0))
            glow.stroke(roof, with: .linearGradient(
                Gradient(colors: [accent.opacity(0.32), Color.white, accent.opacity(0.55)]),
                startPoint: point(0, 0), endPoint: point(1, 0)
            ), style: StrokeStyle(lineWidth: 0.9, lineCap: .round))
            context.stroke(belt, with: .color(accent.opacity(0.50)), style: StrokeStyle(lineWidth: 0.65, lineCap: .round))
        }
        .accessibilityHidden(true)
    }

    private var legacyPadding: CGFloat {
        if #available(iOSApplicationExtension 17.0, *) { return 0 }
        return 14
    }

    private var baseColors: [Color] {
        if night { return [Color(red: 0.03, green: 0.16, blue: 0.15), Color(red: 0.008, green: 0.025, blue: 0.027)] }
        if light { return [Color(red: 0.94, green: 0.97, blue: 0.99), Color(red: 0.83, green: 0.90, blue: 0.97)] }
        if entry.appearance.theme == "graphite" {
            return [Color(red: 0.21, green: 0.23, blue: 0.26), Color(red: 0.07, green: 0.08, blue: 0.10)]
        }
        return [Color(red: 0.14, green: 0.28, blue: 0.51), Color(red: 0.035, green: 0.07, blue: 0.14)]
    }

    private var background: some View {
        GeometryReader { proxy in
            let width = proxy.size.width
            let height = proxy.size.height
            let shade = night ? Color(red: 0.008, green: 0.025, blue: 0.027)
                : (light ? Color(red: 0.91, green: 0.95, blue: 1) : Color(red: 0.02, green: 0.05, blue: 0.11))
            ZStack {
                LinearGradient(colors: baseColors, startPoint: .topTrailing, endPoint: .bottomLeading)
                if night {
                    RadialGradient(colors: [accent.opacity(0.17), .clear], center: .topTrailing,
                                   startRadius: 0, endRadius: width * 0.70)
                }
                if let photo = entry.backdrop {
                    Image(uiImage: photo)
                        .resizable().scaledToFill().frame(width: width, height: height).clipped()
                }
                if !night {
                    RadialGradient(colors: [accent.opacity(0.43), .clear], center: UnitPoint(x: 0.79, y: 0.44),
                                   startRadius: 0, endRadius: width * 0.52)
                    Ellipse().fill(accent.opacity(0.28)).frame(width: width * 0.56, height: height * 0.065)
                        .blur(radius: 5).position(x: width * 0.76, y: height * 0.615)
                }
                if entry.snapshot == nil && entry.pairing != nil {
                    EmptyView()
                } else if !night, let car = entry.artwork {
                    Image(uiImage: car)
                        .resizable().scaledToFit()
                        .frame(width: width * (medium ? (entry.snapshot == nil && !VehicleWidgetStorage.needsPairing ? 0.62 : 0.52) : 0.86))
                        .shadow(color: .black.opacity(0.22), radius: 5, x: 0, y: 4)
                        .position(x: width * (medium ? (entry.snapshot == nil && !VehicleWidgetStorage.needsPairing ? 0.50 : 0.73) : 0.50), y: height * (medium ? 0.405 : 0.62))
                }
                LinearGradient(stops: [
                    .init(color: shade.opacity(light ? 0.72 : 0.84), location: 0),
                    .init(color: shade.opacity(light ? 0.40 : 0.50), location: medium ? 0.29 : 0.42),
                    .init(color: .clear, location: medium ? 0.61 : 0.90),
                ], startPoint: .leading, endPoint: .trailing)
                LinearGradient(stops: [
                    .init(color: shade.opacity(0.72), location: 0),
                    .init(color: .clear, location: 0.34),
                    .init(color: .clear, location: 0.64),
                    .init(color: shade.opacity(light ? 0.74 : 0.92), location: 1),
                ], startPoint: .top, endPoint: .bottom)
            }
            .frame(width: width, height: height)
            .clipped()
        }
        .accessibilityHidden(true)
    }

    private var header: some View {
        HStack(spacing: 5) {
            if medium && !night {
                Text("BUICK").tracking(1.8).font(.system(size: 10, weight: .heavy)).foregroundStyle(accent)
                Rectangle().fill(ink.opacity(0.3)).frame(width: 1, height: 9)
            }
            Text(entry.snapshot?.name ?? "别克 Control")
                .font(.system(size: medium ? 12 : 13, weight: .medium))
                .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.8)
            Spacer(minLength: 0)
            if let snapshot = entry.snapshot {
                if medium, let result = entry.receipt, result.confirmationID != nil,
                   result.path == "start", entry.date < result.expiry {
                    Text("仅限室外安全启动").font(.system(size: 9)).foregroundStyle(.orange)
                } else if medium, let result = entry.receipt, !result.pending, entry.date < result.expiry {
                    Text(result.action + " · " + (result.status ?? (result.confirmed ? "已确认" : "未确认")))
                        .lineLimit(1).minimumScaleFactor(0.75).layoutPriority(1)
                        .font(.system(size: 10, weight: .semibold)).foregroundStyle(result.pending ? accent : (result.confirmed ? .green : .orange))
                } else if entry.date >= snapshot.staleDate {
                    Text("数据较旧").font(.system(size: 9, weight: .medium)).foregroundStyle(muted)
                } else if medium {
                    (Text("更新于 ") + Text(snapshot.syncDate, style: .time))
                        .font(.system(size: 9)).foregroundStyle(muted).monospacedDigit()
                }
            }
        }
    }

    private func range(_ snapshot: VehicleWidgetSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            let showMileage = entry.mileage && snapshot.odometerKm != nil && snapshot.rangeKm != nil
            HStack(spacing: 4) {
                Text(showMileage ? "总里程" : "预计续航")
                if #available(iOSApplicationExtension 17.0, *), snapshot.odometerKm != nil, snapshot.rangeKm != nil {
                    Image(systemName: "arrow.left.arrow.right").font(.system(size: 8))
                }
            }.font(.system(size: 10)).foregroundStyle(muted)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text((showMileage ? snapshot.odometerKm : snapshot.rangeKm).map { $0.formatted() } ?? "—")
                    .font(.system(size: showMileage ? 23 : 31, weight: .bold, design: .rounded)).monospacedDigit()
                    .foregroundStyle(ink).minimumScaleFactor(0.55).lineLimit(1)
                Text("km").font(.system(size: 11, weight: .medium)).foregroundStyle(muted)
            }
        }
    }

    private func fuel(_ percent: Int?) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "fuelpump.fill").foregroundStyle(accent)
            if !night && medium {
                HStack(spacing: 2) {
                    ForEach(0..<10, id: \.self) { index in
                        RoundedRectangle(cornerRadius: 1).fill(ink.opacity(0.17))
                            .frame(width: 3, height: 7)
                            .overlay(alignment: .leading) {
                                Rectangle().fill((percent ?? 100) <= 15 ? Color.orange : accent)
                                    .frame(width: 3 * CGFloat(min(10, max(0, (percent ?? 0) - index * 10))) / 10)
                            }
                    }
                }
            } else { Text("油量").foregroundStyle(muted) }
            Text(percent.map { "\($0)%" } ?? "—").foregroundStyle(ink)
            if medium, let snapshot = entry.snapshot, snapshot.locked != nil {
                Circle().fill(muted.opacity(0.5)).frame(width: 2, height: 2)
                lockStatus(snapshot.locked)
            }
        }
        .font(.system(size: 10, weight: .medium)).monospacedDigit()
    }

    private func lockStatus(_ locked: Bool?) -> some View {
        let label = locked == nil ? "车锁未知" : (locked == true ? "已锁车" : "未锁车")
        let symbol = locked == true ? "lock.fill" : (locked == false ? "lock.open.fill" : "lock")
        return Label(label, systemImage: symbol)
            .font(.system(size: 9, weight: .semibold))
            .foregroundStyle(locked == false ? Color.orange : accent).lineLimit(1)
    }

    @ViewBuilder private var controls: some View {
        if #available(iOSApplicationExtension 17.0, *), let receipt = entry.receipt,
           let id = receipt.confirmationID, entry.date < receipt.expiry {
            HStack(spacing: 5) {
                Button(intent: BuickDesktopCommand("confirm:" + id)) {
                    desktopLabel(receipt.path ?? "", "确认" + receipt.action)
                }
                Button(intent: BuickDesktopCommand("cancel:" + id)) {
                    desktopLabel("", "取消")
                }
            }
            .buttonStyle(.plain)
        } else {
            actionButtons
        }
    }

    private var actionButtons: some View {
        HStack(spacing: 5) {
            if entry.snapshot?.locked == true {
                control("unlock", "解锁")
            } else {
                control("lock", "锁车")
            }
            control("windows", "降车窗")
            control("trunk", "开后备箱")
            control("start", "远程启动")
            control("find", "寻车")
        }
    }

    @ViewBuilder private func control(_ path: String, _ title: String) -> some View {
        if #available(iOSApplicationExtension 17.0, *) {
            Button(intent: BuickDesktopCommand(path)) {
                desktopLabel(path, title)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
        } else {
            desktopLabel(path, title)
        }
    }

    private func desktopLabel(_ path: String, _ title: String) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12)
        return Group {
            if night {
                HStack(spacing: 2) { if !path.isEmpty { controlIcon(path) }; controlLabel(title) }
            } else {
                VStack(spacing: 2) { if !path.isEmpty { controlIcon(path) }; controlLabel(title) }
            }
        }
        .frame(maxWidth: .infinity, minHeight: night ? 32 : 39)
        .background(ink.opacity(0.085), in: shape)
        .overlay(shape.strokeBorder(ink.opacity(0.14), lineWidth: 0.5))
        .contentShape(Rectangle())
    }

    private func controlIcon(_ path: String) -> some View {
        Image("control-" + path + (night ? "-night" : (light ? "-light" : "-dark")))
            .renderingMode(.original).resizable().scaledToFit()
            .frame(width: night ? 13 : 19, height: night ? 13 : 19)
    }

    private func controlLabel(_ title: String) -> some View {
        Text(title).font(.system(size: night ? 8 : 9, weight: .medium))
            .foregroundStyle(ink).lineLimit(1).minimumScaleFactor(0.80)
    }
}

@main
struct BuickVehicleWidget: Widget {
    var body: some WidgetConfiguration {
        StaticConfiguration(kind: VehicleWidgetStorage.kind, provider: VehicleProvider()) { entry in
            VehicleWidgetView(entry: entry)
        }
        .configurationDisplayName("别克车况")
        .description("查看车辆续航、油量和车锁。中号小组件提供五个车控入口。")
        .supportedFamilies([.systemSmall, .systemMedium])
    }
}
