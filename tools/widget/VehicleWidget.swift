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

    private var evAccent: Color {
        light ? Color(red: 0.04, green: 0.56, blue: 0.39) : Color(red: 0.20, green: 0.83, blue: 0.60)
    }

    private var showcase: some View {
        VStack(alignment: .leading, spacing: 4) {
            header
            Spacer(minLength: 1)
            if !VehicleWidgetStorage.supportsPairing {
                Label("小组件权限未匹配", systemImage: "exclamationmark.triangle.fill")
                    .font(.system(size: medium ? 12 : 11, weight: .semibold))
                    .foregroundStyle(.orange)
                    .lineLimit(1).minimumScaleFactor(0.8)
                Text(medium ? "重签需同时勾选 App Group · 点此进 App 诊断" : "签名缺少 App Group")
                    .font(.system(size: 10)).foregroundStyle(muted).lineLimit(2)
            } else if VehicleWidgetStorage.paired {
                Text("小组件已配对").font(.system(size: medium ? 12 : 11, weight: .semibold)).foregroundStyle(ink)
                Text("打开 App 登录安吉星自动同步车况")
                    .font(.system(size: 10)).foregroundStyle(muted).lineLimit(2)
            } else {
                Text("点击打开 App 配对").font(.system(size: medium ? 12 : 11, weight: .semibold)).foregroundStyle(accent)
                Text("回到 App → 我的 → 小组件")
                    .font(.system(size: 10)).foregroundStyle(muted).lineLimit(2)
            }
            Spacer(minLength: 1)
            if medium { controls.opacity(0.62) }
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
                energyView(snapshot)
                if !medium { lockStatus(snapshot.locked).padding(.top, 3) }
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
                        if medium { energyView(snapshot) }
                    }
                    if !medium { energyView(snapshot) }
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
                        .frame(width: width * (medium ? 0.52 : 0.86))
                        .shadow(color: .black.opacity(0.22), radius: 5, x: 0, y: 4)
                        .position(x: width * (medium ? 0.73 : 0.50), y: height * (medium ? 0.405 : 0.62))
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
                    if #available(iOSApplicationExtension 17.0, *) {
                        Button(intent: RefreshBuickWidget()) {
                            HStack(spacing: 3) {
                                Text("数据较旧")
                                Image(systemName: "arrow.clockwise")
                            }
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(.orange)
                            .padding(.horizontal, 5).padding(.vertical, 2)
                            .background(Color.orange.opacity(0.16), in: Capsule())
                        }
                        .buttonStyle(.plain)
                        .accessibilityLabel("刷新车况")
                    } else {
                        Text("数据较旧").font(.system(size: 9, weight: .medium)).foregroundStyle(.orange)
                    }
                } else if medium {
                    HStack(spacing: 4) {
                        if snapshot.isPHEV, snapshot.locked != nil {
                            lockStatus(snapshot.locked)
                            Text("·").font(.system(size: 9)).foregroundStyle(muted)
                        }
                        (Text("更新于 ") + Text(snapshot.syncDate, style: .time))
                            .font(.system(size: 9)).foregroundStyle(muted).monospacedDigit()
                        if #available(iOSApplicationExtension 17.0, *) {
                            Button(intent: RefreshBuickWidget()) {
                                Image(systemName: "arrow.clockwise")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(accent)
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("刷新车况")
                        }
                    }
                }
            } else if medium {
                let tagText = !VehicleWidgetStorage.supportsPairing ? "未授权共享组" : (VehicleWidgetStorage.paired ? "待同步" : "待配对")
                let tagColor: Color = !VehicleWidgetStorage.supportsPairing ? .orange : (VehicleWidgetStorage.paired ? evAccent : accent)
                Text(tagText)
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundStyle(tagColor)
                    .padding(.horizontal, 6).padding(.vertical, 2)
                    .background(tagColor.opacity(0.18), in: Capsule())
            }
        }
    }

    private func range(_ snapshot: VehicleWidgetSnapshot) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            let showMileage = entry.mileage && snapshot.odometerKm != nil && snapshot.rangeKm != nil
            HStack(spacing: 4) {
                Text(showMileage ? "总里程" : snapshot.metricTitle)
                if #available(iOSApplicationExtension 17.0, *), snapshot.odometerKm != nil, snapshot.rangeKm != nil {
                    Image(systemName: "arrow.left.arrow.right").font(.system(size: 8))
                }
            }.font(.system(size: 10)).foregroundStyle(muted)
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text((showMileage ? snapshot.odometerKm : snapshot.rangeKm).map { $0.formatted() } ?? "—")
                    .font(.system(size: showMileage ? 22 : (snapshot.isPHEV && medium ? 27 : 30), weight: .bold, design: .rounded)).monospacedDigit()
                    .foregroundStyle(ink).minimumScaleFactor(0.55).lineLimit(1)
                Text("km").font(.system(size: 11, weight: .medium)).foregroundStyle(muted)
            }
        }
    }

    @ViewBuilder private func energyView(_ snapshot: VehicleWidgetSnapshot) -> some View {
        if snapshot.isPHEV {
            if medium && !night {
                VStack(alignment: .leading, spacing: 2.5) {
                    energyBarRow(symbol: "fuelpump.fill", percent: snapshot.fuelPercent, subKm: snapshot.fuelRangeKm, barColor: accent, cells: 6)
                    energyBarRow(symbol: "bolt.fill", percent: snapshot.batteryPercent, subKm: snapshot.batteryRangeKm, barColor: evAccent, cells: 6)
                }
            } else {
                HStack(spacing: 6) {
                    HStack(spacing: 2) {
                        Image(systemName: "fuelpump.fill").foregroundStyle(accent)
                        Text(snapshot.fuelPercent.map { "\($0)%" } ?? "—").foregroundStyle(ink)
                    }
                    HStack(spacing: 2) {
                        Image(systemName: "bolt.fill").foregroundStyle(evAccent)
                        Text(snapshot.batteryPercent.map { "\($0)%" } ?? "—").foregroundStyle(ink)
                    }
                }
                .font(.system(size: 10, weight: .medium)).monospacedDigit()
            }
        } else if snapshot.isEV {
            HStack(spacing: 4) {
                Image(systemName: "bolt.fill").foregroundStyle(evAccent)
                if !night && medium {
                    segmentedBar(percent: snapshot.batteryPercent, color: evAccent, cells: 10)
                } else { Text("电量").foregroundStyle(muted) }
                Text(snapshot.batteryPercent.map { "\($0)%" } ?? "—").foregroundStyle(ink)
                if medium, snapshot.locked != nil {
                    Circle().fill(muted.opacity(0.5)).frame(width: 2, height: 2)
                    lockStatus(snapshot.locked)
                }
            }
            .font(.system(size: 10, weight: .medium)).monospacedDigit()
        } else {
            fuel(snapshot.fuelPercent)
        }
    }

    private func energyBarRow(symbol: String, percent: Int?, subKm: Int?, barColor: Color, cells: Int) -> some View {
        HStack(spacing: 3.5) {
            Image(systemName: symbol).font(.system(size: 9, weight: .semibold)).foregroundStyle(barColor).frame(width: 10)
            segmentedBar(percent: percent, color: barColor, cells: cells)
            Text(percent.map { "\($0)%" } ?? "—").foregroundStyle(ink)
            if let km = subKm {
                Text("\(km)km").foregroundStyle(muted)
            }
        }
        .font(.system(size: 9.5, weight: .medium)).monospacedDigit().lineLimit(1)
    }

    private func segmentedBar(percent: Int?, color: Color, cells: Int) -> some View {
        let perCell = 100.0 / Double(cells)
        let pct = Double(percent ?? 0)
        return HStack(spacing: 2) {
            ForEach(0..<cells, id: \.self) { index in
                let fill = min(1.0, max(0.0, (pct - Double(index) * perCell) / perCell))
                RoundedRectangle(cornerRadius: 1).fill(ink.opacity(0.17))
                    .frame(width: cells <= 6 ? 4 : 3, height: 6.5)
                    .overlay(alignment: .leading) {
                        Rectangle().fill((percent ?? 100) <= 15 ? Color.orange : color)
                            .frame(width: (cells <= 6 ? 4 : 3) * CGFloat(fill))
                    }
            }
        }
    }

    private func fuel(_ percent: Int?) -> some View {
        HStack(spacing: 4) {
            Image(systemName: "fuelpump.fill").foregroundStyle(accent)
            if !night && medium {
                segmentedBar(percent: percent, color: accent, cells: 10)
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
        let snap = entry.snapshot
        let isUnlocked = snap?.locked == false
        let isWinOpen = snap?.windowsOpen == true
        let isTrunkOpen = snap?.trunkOpen == true
        let isEngineOn = snap?.engineOn == true
        return HStack(spacing: 5) {
            control(isUnlocked ? "lock" : "unlock", isUnlocked ? "锁车" : "解锁", active: isUnlocked)
            control(isWinOpen ? "closeWindows" : "windows", isWinOpen ? "关车窗" : "降车窗", active: isWinOpen)
            control(isTrunkOpen ? "closeTrunk" : "trunk", isTrunkOpen ? "关后备箱" : "开后备箱", active: isTrunkOpen)
            control(isEngineOn ? "stop" : "start", isEngineOn ? "熄火" : "远程启动", active: isEngineOn)
            control("find", "寻车", active: false)
        }
    }

    @ViewBuilder private func control(_ path: String, _ title: String, active: Bool = false) -> some View {
        if #available(iOSApplicationExtension 17.0, *) {
            Button(intent: BuickDesktopCommand(path)) {
                desktopLabel(path, title, active: active)
            }
            .buttonStyle(.plain)
            .accessibilityLabel(title)
        } else {
            desktopLabel(path, title, active: active)
        }
    }

    private func desktopLabel(_ path: String, _ title: String, active: Bool = false) -> some View {
        let shape = RoundedRectangle(cornerRadius: 12)
        let fillColor = active ? accent.opacity(light ? 0.22 : 0.28) : ink.opacity(0.085)
        let strokeColor = active ? accent.opacity(light ? 0.55 : 0.65) : ink.opacity(0.14)
        return Group {
            if night {
                HStack(spacing: 2) { if !path.isEmpty { controlIcon(path) }; controlLabel(title) }
            } else {
                VStack(spacing: 2) { if !path.isEmpty { controlIcon(path) }; controlLabel(title) }
            }
        }
        .frame(maxWidth: .infinity, minHeight: night ? 32 : 39)
        .background(fillColor, in: shape)
        .overlay(shape.strokeBorder(strokeColor, lineWidth: active ? 0.9 : 0.5))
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
