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
import android.bluetooth.le.ScanResult;
import android.bluetooth.le.ScanSettings;
import android.content.Context;
import android.os.Build;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;

/**
 * 车辆 BLE 通道的探查桥：扫描、连接、订阅通知，并把所有 GATT 读写原始字节记进 transcript。
 *
 * 这里不做协议猜测：上车握手一次，transcript 就是逆向蓝牙钥匙认证流程的原始素材。
 * 之后可以在 App 里用 bleWrite 重放某帧，逐步定位钥匙校验字段。
 */
public final class BleKeyBridge {
    private static final UUID CCCD = UUID.fromString("00002902-0000-1000-8000-00805f9b34fb");
    private static final List<String> TRANSCRIPT = Collections.synchronizedList(new ArrayList<String>());
    private static BluetoothGatt gatt;
    private static volatile boolean connected = false;

    private BleKeyBridge() {}

    public static boolean isConnected() {
        return connected;
    }

    public static List<String> transcript() {
        synchronized (TRANSCRIPT) {
            return new ArrayList<>(TRANSCRIPT);
        }
    }

    public static void log(String line) {
        synchronized (TRANSCRIPT) {
            TRANSCRIPT.add(line);
            while (TRANSCRIPT.size() > 900) {
                TRANSCRIPT.remove(0);
            }
        }
    }

    public static void clearTranscript() {
        synchronized (TRANSCRIPT) {
            TRANSCRIPT.clear();
        }
    }

    public static List<Map<String, Object>> scan(Context context, long durationMs) throws Exception {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null || !adapter.isEnabled()) {
            throw new IllegalStateException("蓝牙未开启");
        }
        final BluetoothLeScanner scanner = adapter.getBluetoothLeScanner();
        if (scanner == null) {
            throw new IllegalStateException("设备不支持 BLE 扫描");
        }
        final Map<String, Map<String, Object>> found = new LinkedHashMap<>();
        final CountDownLatch latch = new CountDownLatch(1);
        ScanCallback callback = new ScanCallback() {
            @Override
            public void onScanResult(int callbackType, ScanResult result) {
                BluetoothDevice device = result.getDevice();
                if (device == null) {
                    return;
                }
                Map<String, Object> item = new LinkedHashMap<>();
                item.put("address", device.getAddress());
                String name = result.getScanRecord() != null ? result.getScanRecord().getDeviceName() : null;
                item.put("name", name != null ? name : device.getName());
                item.put("rssi", result.getRssi());
                found.put(device.getAddress(), item);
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
        ScanSettings settings = new ScanSettings.Builder()
            .setScanMode(ScanSettings.SCAN_MODE_LOW_LATENCY)
            .build();
        scanner.startScan(null, settings, callback);
        try {
            latch.await(Math.max(1500L, durationMs), TimeUnit.MILLISECONDS);
        } finally {
            try {
                scanner.stopScan(callback);
            } catch (Exception ignored) {
                // ignore
            }
        }
        return new ArrayList<>(found.values());
    }

    public static boolean connect(Context context, String address) throws Exception {
        BluetoothManager manager = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = manager != null ? manager.getAdapter() : null;
        if (adapter == null || !adapter.isEnabled()) {
            throw new IllegalStateException("蓝牙未开启");
        }
        BluetoothDevice device = adapter.getRemoteDevice(address);
        disconnect();
        clearTranscript();
        log("连接车辆 " + address);
        BluetoothGattCallback callback = new BluetoothGattCallback() {
            @Override
            public void onConnectionStateChange(BluetoothGatt g, int status, int newState) {
                connected = newState == BluetoothProfile.STATE_CONNECTED;
                log("连接状态 state=" + newState + " status=" + status);
                if (connected) {
                    g.discoverServices();
                } else {
                    log("连接断开");
                }
            }

            @Override
            public void onServicesDiscovered(BluetoothGatt g, int status) {
                log("服务发现 status=" + status);
                for (BluetoothGattService service : g.getServices()) {
                    log("service " + service.getUuid());
                    for (BluetoothGattCharacteristic ch : service.getCharacteristics()) {
                        log("  char " + ch.getUuid() + " props=" + ch.getProperties());
                        int props = ch.getProperties();
                        boolean notifiable = (props & (BluetoothGattCharacteristic.PROPERTY_NOTIFY
                            | BluetoothGattCharacteristic.PROPERTY_INDICATE)) != 0;
                        if (notifiable) {
                            g.setCharacteristicNotification(ch, true);
                            BluetoothGattDescriptor descriptor = ch.getDescriptor(CCCD);
                            if (descriptor != null) {
                                descriptor.setValue(BluetoothGattDescriptor.ENABLE_NOTIFICATION_VALUE);
                                g.writeDescriptor(descriptor);
                                log("  订阅 " + ch.getUuid());
                            }
                        }
                    }
                }
            }

            @Override
            public void onCharacteristicChanged(BluetoothGatt g, BluetoothGattCharacteristic ch) {
                log("notify " + ch.getUuid() + " <- " + toHex(ch.getValue()));
            }

            @Override
            public void onCharacteristicWrite(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
                log("write " + ch.getUuid() + " -> " + toHex(ch.getValue()) + " status=" + status);
            }

            @Override
            public void onCharacteristicRead(BluetoothGatt g, BluetoothGattCharacteristic ch, int status) {
                log("read " + ch.getUuid() + " -> " + toHex(ch.getValue()) + " status=" + status);
            }

            @Override
            public void onDescriptorWrite(BluetoothGatt g, BluetoothGattDescriptor descriptor, int status) {
                log("descriptor " + descriptor.getUuid() + " status=" + status);
            }
        };
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            gatt = device.connectGatt(context, false, callback, BluetoothDevice.TRANSPORT_LE);
        } else {
            gatt = device.connectGatt(context, false, callback);
        }
        return gatt != null;
    }

    public static void disconnect() {
        connected = false;
        if (gatt != null) {
            try {
                gatt.disconnect();
                gatt.close();
            } catch (Exception ignored) {
                // ignore
            }
            gatt = null;
            log("已主动断开");
        }
    }

    public static boolean write(String serviceUuid, String characteristicUuid, String hex) {
        if (gatt == null) {
            return false;
        }
        try {
            UUID service = UUID.fromString(serviceUuid);
            UUID characteristic = UUID.fromString(characteristicUuid);
            BluetoothGattService target = gatt.getService(service);
            if (target == null) {
                log("找不到服务 " + serviceUuid);
                return false;
            }
            BluetoothGattCharacteristic ch = target.getCharacteristic(characteristic);
            if (ch == null) {
                log("找不到特征 " + characteristicUuid);
                return false;
            }
            ch.setValue(hexToBytes(hex));
            boolean ok = gatt.writeCharacteristic(ch);
            log("发送 " + characteristicUuid + " -> " + hex + " ok=" + ok);
            return ok;
        } catch (Exception err) {
            log("发送失败: " + err.getMessage());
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
