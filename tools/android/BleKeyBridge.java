package com.buick.lacrosse3d;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothGatt;
import android.bluetooth.BluetoothGattCallback;
import android.bluetooth.BluetoothGattCharacteristic;
import android.bluetooth.BluetoothGattDescriptor;
import android.bluetooth.BluetoothGattService;
import android.bluetooth.BluetoothManager;
import android.bluetooth.BluetoothProfile;
import android.bluetooth.le.BluetoothLeScanner;
import android.bluetooth.le.ScanCallback;
import android.bluetooth.le.ScanRecord;
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.os.ParcelUuid;

import java.util.ArrayList;
import java.util.Arrays;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 车辆 BLE 通道桥接：扫描、动态阈值更新、连接、串行订阅、串行写入与序列号增量日志。
 */
public final class BleKeyBridge {
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final UUID UUID_FFFC = UUID.fromString("0000fffc-0000-1000-8000-00805f9b34fb");
    private static final UUID UUID_FFFE = UUID.fromString("0000fffe-0000-1000-8000-00805f9b34fb");
    private static final String ICCE_SERVICE_PREFIX = "0236fff0";
    private static final int MAX_TRANSCRIPT = 1200;
    private static final int MAX_FFFC_WAIT_TICKS = 40; // 40 * 50ms = 2000ms
    private static final long SCAN_WINDOW_MS = 30_000L;
    private static final int MAX_SCANS_PER_WINDOW = 4; // Android 限制 30 秒 5 次，这里留 1 次余量

    public static final class TranscriptDelta {
        public final long seq;
        public final List<String> lines;

        public TranscriptDelta(long seq, List<String> lines) {
            this.seq = seq;
            this.lines = lines;
        }
    }

    private static final class TranscriptEntry {
        final long seq;
        final String line;

        TranscriptEntry(long seq, String line) {
            this.seq = seq;
            this.line = line;
        }
    }

    private static final List<TranscriptEntry> TRANSCRIPT = new ArrayList<>();
    private static long nextSeq = 1L;

    private static final Object GATT_LOCK = new Object();
    private static final Object WRITE_LOCK = new Object();
    private static final Object SCAN_LOCK = new Object();
    private static final Object GATT_TOKEN = new Object();
    private static final Handler MAIN = new Handler(Looper.getMainLooper());

    private static volatile BluetoothGatt gatt;
    private static volatile boolean connected = false;
    private static volatile boolean connecting = false;
    private static volatile String activeServiceUuid = null;
    private static volatile long connectStartSeq = 0L;
    private static volatile boolean fffcReady = false;
    private static volatile int fffcWaitCount = 0;
    private static volatile boolean mtuDone = false;

    private static final List<BluetoothGattCharacteristic> pendingSubscribe = new ArrayList<>();

    private static volatile int lastRssi = 127;
    private static volatile CountDownLatch rssiLatch = null;

    private static volatile CountDownLatch writeLatch = null;
    private static volatile int lastWriteStatus = -1;

    private static volatile CountDownLatch activeScanLatch = null;
    private static volatile int activeStopOnRssi = Integer.MIN_VALUE;
    private static volatile String activeTargetAddress = "";
    private static volatile String activeTargetName = "";
    private static final ConcurrentHashMap<String, Map<String, Object>> activeMatched = new ConcurrentHashMap<>();
    private static final List<Long> scanStartTimes = new ArrayList<>();

    private BleKeyBridge() {}

    private static void postGattDelayed(Runnable action, long delayMs) {
        Message msg = Message.obtain(MAIN, action);
        msg.obj = GATT_TOKEN;
        MAIN.sendMessageDelayed(msg, delayMs);
    }

    private static void cancelGattCallbacks() {
        MAIN.removeCallbacksAndMessages(GATT_TOKEN);
    }

    public static boolean isConnected() {
        return connected;
    }

    public static boolean isConnecting() {
        return connecting;
    }

    public static String getActiveServiceUuid() {
        return activeServiceUuid;
    }

    public static int getLastRssi() {
        return lastRssi;
    }

    public static boolean isBluetoothEnabled(Context context) {
        try {
            BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
            BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
            return adapter != null && adapter.isEnabled();
        } catch (Exception ignored) {
            return false;
        }
    }

    public static long getConnectStartSeq() {
        return connectStartSeq;
    }

    public static long currentSeq() {
        synchronized (TRANSCRIPT) {
            return nextSeq - 1L;
        }
    }

    public static List<String> transcript() {
        synchronized (TRANSCRIPT) {
            List<String> out = new ArrayList<>(TRANSCRIPT.size());
            for (TranscriptEntry entry : TRANSCRIPT) {
                out.add(entry.line);
            }
            return out;
        }
    }

    /** 按单调递增序号取增量日志，彻底避免列表满截断后漏收车端通知 */
    public static TranscriptDelta transcriptSince(long sinceSeq) {
        synchronized (TRANSCRIPT) {
            long latest = nextSeq - 1L;
            List<String> out = new ArrayList<>();
            for (TranscriptEntry entry : TRANSCRIPT) {
                if (entry.seq > sinceSeq) {
                    out.add(entry.line);
                }
            }
            return new TranscriptDelta(latest, out);
        }
    }

    public static void log(String line) {
        android.util.Log.i("BleKey", line);
        synchronized (TRANSCRIPT) {
            TRANSCRIPT.add(new TranscriptEntry(nextSeq++, line));
            while (TRANSCRIPT.size() > MAX_TRANSCRIPT) {
                TRANSCRIPT.remove(0);
            }
        }
    }

    public static void clearTranscript() {
        synchronized (TRANSCRIPT) {
            TRANSCRIPT.clear();
        }
    }

    /** 读取当前链路的 RSSI（dBm），最多等 1.5 秒；读不到返回 127 */
    public static int readRssi() {
        BluetoothGatt g = gatt;
        if (g == null || !connected) {
            return 127;
        }
        lastRssi = 127;
        CountDownLatch latch = new CountDownLatch(1);
        rssiLatch = latch;
        boolean started;
        try {
            started = g.readRemoteRssi();
        } catch (Exception err) {
            log("读取 RSSI 异常: " + err.getMessage());
            rssiLatch = null;
            return 127;
        }
        if (!started) {
            rssiLatch = null;
            return 127;
        }
        try {
            latch.await(1500, TimeUnit.MILLISECONDS);
        } catch (InterruptedException ignored) {
            Thread.currentThread().interrupt();
        } finally {
            if (rssiLatch == latch) {
                rssiLatch = null;
            }
        }
        return lastRssi;
    }

    private static void subscribeNext(final BluetoothGatt g) {
        if (g == null || g != gatt || !connected) {
            return;
        }
        BluetoothGattCharacteristic ch;
        synchronized (pendingSubscribe) {
            ch = pendingSubscribe.isEmpty() ? null : pendingSubscribe.get(0);
        }
        if (ch == null) {
            return;
        }
        // FFFE 必须等车端先在 FFFC 发 00000101 之后再订阅（触发车端发 02 08），最多等 2 秒
        if (UUID_FFFE.equals(ch.getUuid()) && !fffcReady && fffcWaitCount < MAX_FFFC_WAIT_TICKS) {
            fffcWaitCount += 1;
            postGattDelayed(() -> subscribeNext(g), 50);
            return;
        }
        synchronized (pendingSubscribe) {
            if (pendingSubscribe.isEmpty() || pendingSubscribe.get(0) != ch) {
                return;
            }
            pendingSubscribe.remove(0);
        }
        if (g != gatt || !connected) {
            return;
        }
        if (UUID_FFFE.equals(ch.getUuid())) {
            log("  车端 FFFC 就绪=" + fffcReady + "，订阅 FFFE");
        }
        g.setCharacteristicNotification(ch, true);
        BluetoothGattDescriptor descriptor = ch.getDescriptor(CCCD);
        if (descriptor == null) {
            log("  订阅 " + ch.getUuid() + "（无 CCCD）");
            subscribeNext(g);
            return;
        }
        boolean indicate = (ch.getProperties() & BluetoothGattCharacteristic.PROPERTY_NOTIFY) == 0;
        byte[] value = indicate
            ? BluetoothGattDescriptor.ENABLE_INDICATION_VALUE
            : BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE;
        descriptor.setValue(value);
        boolean ok = g.writeDescriptor(descriptor);
        log("  订阅 " + ch.getUuid() + (ok ? "" : " 失败(写入被拒)"));
        if (!ok) {
            postGattDelayed(() -> subscribeNext(g), 100);
        }
    }

    private static boolean matchesTarget(String address, String name, boolean hasIcceService) {
        String targetAddr = activeTargetAddress;
        String targetName = activeTargetName;
        if (targetAddr != null && !targetAddr.isEmpty() && targetAddr.equalsIgnoreCase(address)) {
            return true;
        }
        if (targetName != null && !targetName.isEmpty() && name != null && targetName.equalsIgnoreCase(name)) {
            return true;
        }
        boolean hasExplicitTarget = (targetAddr != null && !targetAddr.isEmpty())
            || (targetName != null && !targetName.isEmpty());
        if (hasExplicitTarget) {
            return false;
        }
        return hasIcceService || (name != null && name.toUpperCase(Locale.ROOT).startsWith("SGM"));
    }

    /** 拖动蓝牙连接范围时实时调用：动态刷新当前扫描的 stopOnRssi，若已扫到的目标车满足新阈值则毫秒级唤醒 */
    public static boolean updateScanThreshold(int newStopOnRssi) {
        activeStopOnRssi = newStopOnRssi;
        CountDownLatch latch = activeScanLatch;
        if (latch == null) {
            return false;
        }
        long now = System.currentTimeMillis();
        for (Map<String, Object> item : activeMatched.values()) {
            Object addrObj = item.get("address");
            Object nameObj = item.get("name");
            Object rssiObj = item.get("rssi");
            Object seenObj = item.get("seenAt");
            Object icceObj = item.get("hasIcceService");
            if (!(addrObj instanceof String) || !(rssiObj instanceof Integer)) {
                continue;
            }
            long seenAt = seenObj instanceof Long ? (Long) seenObj : 0L;
            if (now - seenAt > 15_000L) {
                continue;
            }
            int rssi = (Integer) rssiObj;
            String addr = (String) addrObj;
            String name = nameObj instanceof String ? (String) nameObj : null;
            boolean hasIcce = Boolean.TRUE.equals(icceObj);
            if (matchesTarget(addr, name, hasIcce) && rssi >= newStopOnRssi) {
                log("动态更新连接范围=" + newStopOnRssi + " dBm，缓存车辆 " + addr + " (" + rssi + " dBm) 立即命中");
                latch.countDown();
                return true;
            }
        }
        return false;
    }

    /** 主动中止正在进行中的 BLE 扫描（如关闭总开关或切换模式时） */
    public static void stopScan() {
        CountDownLatch latch = activeScanLatch;
        if (latch != null) {
            latch.countDown();
        }
    }

    private static void throttleScanStartIfNeeded() {
        long waitMs = 0L;
        synchronized (scanStartTimes) {
            long now = System.currentTimeMillis();
            while (!scanStartTimes.isEmpty() && now - scanStartTimes.get(0) >= SCAN_WINDOW_MS) {
                scanStartTimes.remove(0);
            }
            if (scanStartTimes.size() >= MAX_SCANS_PER_WINDOW) {
                long oldest = scanStartTimes.get(0);
                waitMs = Math.max(0L, SCAN_WINDOW_MS - (now - oldest) + 300L);
            }
        }
        if (waitMs > 0L) {
            log("避让 Android 扫描限流，等待 " + waitMs + "ms");
            try {
                Thread.sleep(Math.min(waitMs, 8000L));
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
        }
        synchronized (scanStartTimes) {
            scanStartTimes.add(System.currentTimeMillis());
        }
    }

    public static List<Map<String, Object>> scan(Context context, long durationMs) throws Exception {
        return scan(context, durationMs, Integer.MIN_VALUE, "balanced", "", "");
    }

    public static List<Map<String, Object>> scan(Context context, long durationMs, final int stopOnRssi, boolean balanced) throws Exception {
        return scan(context, durationMs, stopOnRssi, balanced ? "balanced" : "low_latency", "", "");
    }

    /**
     * 扫描车辆广播（支持 SGM* 广播名、ICCE 服务 UUID 或目标地址），并支持运行中动态更新 stopOnRssi。
     */
    public static List<Map<String, Object>> scan(
        Context context,
        long durationMs,
        final int stopOnRssi,
        String scanMode,
        String targetAddress,
        String targetName
    ) throws Exception {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null || !adapter.isEnabled()) {
            throw new IllegalStateException("蓝牙未开启");
        }
        final BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) {
            throw new IllegalStateException("设备不支持 BLE 扫描");
        }

        // 避免并发双扫，先中止旧扫描
        stopScan();

        synchronized (SCAN_LOCK) {
            throttleScanStartIfNeeded();
            activeMatched.clear();
            activeStopOnRssi = stopOnRssi;
            activeTargetAddress = targetAddress == null ? "" : targetAddress.trim();
            activeTargetName = targetName == null ? "" : targetName.trim();
            final CountDownLatch latch = new CountDownLatch(1);
            activeScanLatch = latch;

            ScanCallback callback = new ScanCallback() {
                @Override
                public void onScanResult(int callbackType, ScanResult result) {
                    BluetoothDevice device = result.getDevice();
                    if (device == null) {
                        return;
                    }
                    String address = device.getAddress();
                    if (address == null || address.isEmpty()) {
                        return;
                    }
                    ScanRecord record = result.getScanRecord();
                    String name = record != null ? record.getDeviceName() : null;
                    if (name == null || name.isEmpty()) {
                        try {
                            name = device.getName();
                        } catch (SecurityException ignored) {
                            name = null;
                        }
                    }
                    boolean hasIcceService = false;
                    if (record != null && record.getServiceUuids() != null) {
                        for (ParcelUuid pu : record.getServiceUuids()) {
                            if (pu != null && pu.getUuid() != null
                                && pu.getUuid().toString().toLowerCase(Locale.ROOT).startsWith(ICCE_SERVICE_PREFIX)) {
                                hasIcceService = true;
                                break;
                            }
                        }
                    }
                    boolean isCar = hasIcceService
                        || (name != null && name.toUpperCase(Locale.ROOT).startsWith("SGM"))
                        || (!activeTargetAddress.isEmpty() && activeTargetAddress.equalsIgnoreCase(address))
                        || (!activeTargetName.isEmpty() && name != null && activeTargetName.equalsIgnoreCase(name));
                    if (!isCar) {
                        return;
                    }

                    int rssi = result.getRssi();
                    Map<String, Object> item = new LinkedHashMap<>();
                    item.put("address", address);
                    item.put("name", name != null ? name : "");
                    item.put("rssi", rssi);
                    item.put("seenAt", System.currentTimeMillis());
                    item.put("hasIcceService", hasIcceService);
                    activeMatched.put(address, item);

                    android.util.Log.i("BleKey", "scan car " + address + " name=" + name + " rssi=" + rssi);
                    if (matchesTarget(address, name, hasIcceService) && rssi >= activeStopOnRssi) {
                        latch.countDown();
                    }
                }

                @Override
                public void onBatchScanResults(List<ScanResult> results) {
                    for (ScanResult result : results) {
                        onScanResult(ScanSettings.CALLBACK_TYPE_ALL_MATCHES, result);
                    }
                }

                @Override
                public void onScanFailed(int errorCode) {
                    log("扫描失败 errorCode=" + errorCode);
                    latch.countDown();
                }
            };

            int mode = ScanSettings.SCAN_MODE_BALANCED;
            if ("low_latency".equals(scanMode)) {
                mode = ScanSettings.SCAN_MODE_LOW_LATENCY;
            } else if ("low_power".equals(scanMode)) {
                mode = ScanSettings.SCAN_MODE_LOW_POWER;
            }
            ScanSettings settings = new ScanSettings.Builder().setScanMode(mode).build();
            scanner.startScan(null, settings, callback);
            try {
                latch.await(Math.max(1500L, durationMs), TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            } finally {
                try {
                    scanner.stopScan(callback);
                } catch (Exception ignored) {
                    // ignore
                }
                if (activeScanLatch == latch) {
                    activeScanLatch = null;
                }
            }
            return new ArrayList<>(activeMatched.values());
        }
    }

    public static boolean connect(Context context, String address) throws Exception {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null || !adapter.isEnabled()) {
            throw new IllegalStateException("蓝牙未开启");
        }
        BluetoothDevice device = adapter.getRemoteDevice(address);
        stopScan();
        disconnect();
        clearTranscript();
        connectStartSeq = currentSeq();
        log("连接车辆 " + address);
        synchronized (GATT_LOCK) {
            fffcReady = false;
            fffcWaitCount = 0;
            mtuDone = false;
            activeServiceUuid = null;
            lastRssi = 127;
            connecting = true;
            connected = false;
            synchronized (pendingSubscribe) {
                pendingSubscribe.clear();
            }
            openGattLocked(context.getApplicationContext(), device);
            return gatt != null;
        }
    }

    private static void openGattLocked(Context appContext, BluetoothDevice targetDevice) {
        BluetoothGattCallback callback = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
                if (g != gatt) {
                    try {
                        g.close();
                    } catch (Exception ignored) {
                        // ignore
                    }
                    return;
                }
                boolean nowConnected = (newState == BluetoothProfile.STATE_CONNECTED && status == BluetoothGatt.GATT_SUCCESS);
                connected = nowConnected;
                connecting = false;
                log("连接状态 state=" + newState + " status=" + status);
                if (nowConnected) {
                    fffcReady = false;
                    fffcWaitCount = 0;
                    mtuDone = false;
                    activeServiceUuid = null;
                    try {
                        g.requestConnectionPriority(BluetoothGatt.CONNECTION_PRIORITY_HIGH);
                    } catch (Exception ignored) {
                        // ignore
                    }
                    g.discoverServices();
                } else {
                    log("连接断开");
                    cancelGattCallbacks();
                    synchronized (pendingSubscribe) {
                        pendingSubscribe.clear();
                    }
                    releasePendingLatches();
                    synchronized (GATT_LOCK) {
                        if (gatt == g) {
                            gatt = null;
                        }
                    }
                    try {
                        g.close();
                    } catch (Exception ignored) {
                        // ignore
                    }
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt g, int status) {
                if (g != gatt || !connected) return;
                log("服务发现 status=" + status);
                if (status != BluetoothGatt.GATT_SUCCESS) {
                    log("服务发现失败 status=" + status);
                    return;
                }
                List<BluetoothGattCharacteristic> others = new ArrayList<>();
                synchronized (pendingSubscribe) {
                    pendingSubscribe.clear();
                    for (BluetoothGattService service : g.getServices()) {
                        String svcUuid = service.getUuid().toString();
                        log("service " + svcUuid);
                        if (svcUuid.toLowerCase(Locale.ROOT).startsWith(ICCE_SERVICE_PREFIX)) {
                            activeServiceUuid = svcUuid;
                        }
                        for (BluetoothGattCharacteristic ch : service.getCharacteristics()) {
                            log("  char " + ch.getUuid() + " props=" + ch.getProperties());
                            int props = ch.getProperties();
                            boolean notifiable = (props & (BluetoothGattCharacteristic.PROPERTY_NOTIFY
                                | BluetoothGattCharacteristic.PROPERTY_INDICATE)) != 0;
                            if (!notifiable) {
                                continue;
                            }
                            if (UUID_FFFC.equals(ch.getUuid())) {
                                pendingSubscribe.add(ch);
                            } else if (UUID_FFFE.equals(ch.getUuid())) {
                                others.add(0, ch);
                            } else {
                                others.add(ch);
                            }
                        }
                    }
                    pendingSubscribe.addAll(others);
                }
                mtuDone = false;
                if (g.requestMtu(250)) {
                    log("请求 MTU 250");
                    postGattDelayed(() -> {
                        if (g == gatt && connected && !mtuDone) {
                            log("MTU 协商无响应，继续订阅");
                            mtuDone = true;
                            subscribeNext(g);
                        }
                    }, 1500);
                } else {
                    log("requestMtu 被拒，直接订阅");
                    mtuDone = true;
                    subscribeNext(g);
                }
            }

            @Override
            public void onMtuChanged(BluetoothGatt g, int mtu, int status) {
                if (g != gatt || !connected) return;
                log("MTU 变化 mtu=" + mtu + " status=" + status);
                if (!mtuDone) {
                    mtuDone = true;
                    subscribeNext(g);
                }
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch) {
                if (g != gatt) return;
                byte[] raw = ch.getValue();
                byte[] copy = raw != null ? Arrays.copyOf(raw, raw.length) : null;
                String hex = toHex(copy);
                log("notify " + ch.getUuid() + " <- " + hex);
                if (UUID_FFFC.equals(ch.getUuid()) && hex.toUpperCase(Locale.US).endsWith("0101")) {
                    fffcReady = true;
                }
            }

            @Override
            public void onReadRemoteRssi(BluetoothGatt g, int rssi, int status) {
                if (g != gatt) return;
                if (status == BluetoothGatt.GATT_SUCCESS) {
                    lastRssi = rssi;
                }
                log("RSSI " + rssi + " dBm status=" + status);
                CountDownLatch latch = rssiLatch;
                if (latch != null) {
                    latch.countDown();
                }
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
                if (g != gatt) return;
                lastWriteStatus = status;
                log("write " + ch.getUuid() + " -> status=" + status);
                CountDownLatch latch = writeLatch;
                if (latch != null) {
                    latch.countDown();
                }
            }

            @Override
            public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
                if (g != gatt) return;
                log("read " + ch.getUuid() + " -> " + toHex(ch.getValue()) + " status=" + status);
            }

            @Override
            public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor descriptor, int status) {
                if (g != gatt || !connected) return;
                log("descriptor " + descriptor.getUuid() + " status=" + status);
                subscribeNext(g);
            }
        };

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            gatt = targetDevice.connectGatt(appContext, false, callback, BluetoothDevice.TRANSPORT_LE);
        } else {
            gatt = targetDevice.connectGatt(appContext, false, callback);
        }
    }

    private static void releasePendingLatches() {
        CountDownLatch rl = rssiLatch;
        if (rl != null) {
            rl.countDown();
        }
        CountDownLatch wl = writeLatch;
        if (wl != null) {
            lastWriteStatus = -1;
            wl.countDown();
        }
    }

    public static void disconnect() {
        BluetoothGatt old;
        synchronized (GATT_LOCK) {
            connected = false;
            connecting = false;
            activeServiceUuid = null;
            fffcReady = false;
            fffcWaitCount = 0;
            mtuDone = false;
            old = gatt;
            gatt = null;
        }
        cancelGattCallbacks();
        synchronized (pendingSubscribe) {
            pendingSubscribe.clear();
        }
        releasePendingLatches();
        if (old != null) {
            try {
                old.disconnect();
            } catch (Exception ignored) {
                // ignore
            }
            try {
                old.close();
            } catch (Exception ignored) {
                // ignore
            }
            log("已主动断开");
        }
    }

    /** 串行写入特征并等待 onCharacteristicWrite 完成，避免弱信号下连续发帧被 Android GATT 丢弃 */
    public static boolean write(String serviceUuid, String characteristicUuid, String hex) {
        synchronized (WRITE_LOCK) {
            BluetoothGatt g = gatt;
            if (g == null || !connected) {
                return false;
            }
            try {
                String resolvedService = (serviceUuid == null || serviceUuid.isEmpty()) ? activeServiceUuid : serviceUuid;
                if (resolvedService == null || resolvedService.isEmpty()) {
                    log("找不到服务（未就绪）");
                    return false;
                }
                UUID service = UUID.fromString(resolvedService);
                UUID characteristic = UUID.fromString(characteristicUuid);
                BluetoothGattService target = g.getService(service);
                if (target == null) {
                    log("找不到服务 " + resolvedService);
                    return false;
                }
                BluetoothGattCharacteristic ch = target.getCharacteristic(characteristic);
                if (ch == null) {
                    log("找不到特征 " + characteristicUuid);
                    return false;
                }
                byte[] bytes = hexToBytes(hex);
                CountDownLatch latch = new CountDownLatch(1);
                writeLatch = latch;
                lastWriteStatus = -1;

                ch.setValue(bytes);
                boolean started = g.writeCharacteristic(ch);
                log("发送 " + characteristicUuid + " (" + bytes.length + "B) ok=" + started);
                if (!started) {
                    if (writeLatch == latch) {
                        writeLatch = null;
                    }
                    return false;
                }
                boolean finished = latch.await(2000, TimeUnit.MILLISECONDS);
                if (writeLatch == latch) {
                    writeLatch = null;
                }
                if (!finished) {
                    log("写入回调超时");
                    return false;
                }
                return connected && lastWriteStatus == BluetoothGatt.GATT_SUCCESS;
            } catch (Exception err) {
                log("发送失败: " + err.getMessage());
                writeLatch = null;
                return false;
            }
        }
    }

    public static boolean read(String serviceUuid, String characteristicUuid) {
        BluetoothGatt g = gatt;
        if (g == null || !connected) {
            return false;
        }
        try {
            String resolvedService = (serviceUuid == null || serviceUuid.isEmpty()) ? activeServiceUuid : serviceUuid;
            if (resolvedService == null || resolvedService.isEmpty()) {
                return false;
            }
            BluetoothGattService service = g.getService(UUID.fromString(resolvedService));
            if (service == null) {
                log("找不到服务 " + resolvedService);
                return false;
            }
            BluetoothGattCharacteristic ch = service.getCharacteristic(UUID.fromString(characteristicUuid));
            if (ch == null) {
                log("找不到特征 " + characteristicUuid);
                return false;
            }
            boolean ok = g.readCharacteristic(ch);
            log("读取 " + characteristicUuid + " ok=" + ok);
            return ok;
        } catch (Exception err) {
            log("读取失败: " + err.getMessage());
            return false;
        }
    }

    private static byte[] hexToBytes(String hex) {
        String clean = String.valueOf(hex).replaceAll("[^0-9a-fA-F]", "");
        int length = clean.length() / 2;
        byte[] out = new byte[length];
        for (int i = 0; i < length; i += 1) {
            out[i] = (byte) Integer.parseInt(clean.substring(i * 2, i * 2 + 2), 16);
        }
        return out;
    }

    private static String toHex(byte[] data) {
        if (data == null || data.length == 0) {
            return "(empty)";
        }
        StringBuilder builder = new StringBuilder(data.length * 2);
        for (byte b : data) {
            builder.append(String.format(Locale.US, "%02X", b & 0xFF));
        }
        return builder.toString();
    }
}
