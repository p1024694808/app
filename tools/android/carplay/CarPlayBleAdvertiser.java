package com.buick.lacrosse3d.carplay;

import android.bluetooth.BluetoothAdapter;
import android.bluetooth.BluetoothDevice;
import android.bluetooth.BluetoothManager;
import android.bluetooth.le.AdvertiseCallback;
import android.bluetooth.le.AdvertiseData;
import android.bluetooth.le.AdvertiseSettings;
import android.bluetooth.le.BluetoothLeAdvertiser;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.os.ParcelUuid;

import java.util.UUID;

/**
 * Stage 1: Emits iPhone-style BLE advertising packets (Apple 0x004C Manufacturer Data / EIR)
 * so the head unit discovers the phone, initiates Bluetooth pairing, and opens L2CAP/iAP2.
 */
public final class CarPlayBleAdvertiser {
    public interface Listener {
        void onBleStarted(String payloadHex);
        void onBleError(String reason);
        void onPeerBonded(String address, String name);
        void onPeerAclConnected(String address, String name);
        void onPeerAclDisconnected(String address);
    }

    private final Context context;
    private final Listener listener;
    private BluetoothLeAdvertiser advertiser;
    private AdvertiseCallback callback;
    private BroadcastReceiver btReceiver;
    private boolean running;

    public CarPlayBleAdvertiser(Context context, Listener listener) {
        this.context = context.getApplicationContext();
        this.listener = listener;
    }

    public synchronized void start(CarPlayConfig config) {
        stop();
        BluetoothManager bm = (BluetoothManager) context.getSystemService(Context.BLUETOOTH_SERVICE);
        BluetoothAdapter adapter = bm != null ? bm.getAdapter() : BluetoothAdapter.getDefaultAdapter();
        if (adapter == null || !adapter.isEnabled()) {
            listener.onBleError("蓝牙未开启或设备不支持 BLE 广播");
            return;
        }
        advertiser = adapter.getBluetoothLeAdvertiser();
        if (advertiser == null) {
            listener.onBleError("当前手机蓝牙芯片不支持 BLE Peripheral 广播");
            return;
        }

        byte[] eirPayload = CarPlayProtocol.hexToBytes(config.bleEirHex);
        if (eirPayload.length == 0) {
            eirPayload = CarPlayProtocol.hexToBytes(CarPlayConfig.DEFAULT_BLE_EIR_HEX);
        }

        AdvertiseSettings settings = new AdvertiseSettings.Builder()
                .setAdvertiseMode(AdvertiseSettings.ADVERTISE_MODE_LOW_LATENCY)
                .setTxPowerLevel(AdvertiseSettings.ADVERTISE_TX_POWER_HIGH)
                .setConnectable(true)
                .setTimeout(0)
                .build();

        AdvertiseData advData = new AdvertiseData.Builder()
                .setIncludeDeviceName(false)
                .setIncludeTxPowerLevel(true)
                .addManufacturerData(CarPlayConfig.APPLE_COMPANY_ID, eirPayload)
                .build();

        AdvertiseData scanResponse = new AdvertiseData.Builder()
                // The 128-bit UUID already uses 18 of the 31 legacy scan-response bytes.
                .setIncludeDeviceName(false)
                .addServiceUuid(new ParcelUuid(UUID.fromString(CarPlayConfig.IAP2_SERVICE_UUID)))
                .build();

        final String payloadHex = CarPlayProtocol.bytesToHex(eirPayload, 32);
        callback = new AdvertiseCallback() {
            @Override
            public void onStartSuccess(AdvertiseSettings settingsInEffect) {
                running = true;
                listener.onBleStarted(payloadHex);
            }

            @Override
            public void onStartFailure(int errorCode) {
                running = false;
                listener.onBleError("BLE 广播启动失败 (code=" + errorCode + ")");
            }
        };

        try {
            registerBluetoothReceiver();
            advertiser.startAdvertising(settings, advData, scanResponse, callback);
        } catch (SecurityException se) {
            listener.onBleError("缺少 BLUETOOTH_ADVERTISE / BLUETOOTH_CONNECT 权限: " + se.getMessage());
        } catch (Exception e) {
            listener.onBleError("启动 BLE 广播异常: " + e.getMessage());
        }
    }

    public synchronized void stop() {
        running = false;
        if (advertiser != null && callback != null) {
            try {
                advertiser.stopAdvertising(callback);
            } catch (Exception ignored) {}
        }
        callback = null;
        if (btReceiver != null) {
            try {
                context.unregisterReceiver(btReceiver);
            } catch (Exception ignored) {}
            btReceiver = null;
        }
    }

    public boolean isRunning() {
        return running;
    }

    private void registerBluetoothReceiver() {
        IntentFilter filter = new IntentFilter();
        filter.addAction(BluetoothDevice.ACTION_BOND_STATE_CHANGED);
        filter.addAction(BluetoothDevice.ACTION_ACL_CONNECTED);
        filter.addAction(BluetoothDevice.ACTION_ACL_DISCONNECTED);
        btReceiver = new BroadcastReceiver() {
            @Override
            public void onReceive(Context ctx, Intent intent) {
                if (intent == null) return;
                String action = intent.getAction();
                BluetoothDevice dev = intent.getParcelableExtra(BluetoothDevice.EXTRA_DEVICE);
                String addr = dev != null ? dev.getAddress() : "unknown";
                String name = "HeadUnit";
                try {
                    if (dev != null && dev.getName() != null) name = dev.getName();
                } catch (SecurityException ignored) {}

                if (BluetoothDevice.ACTION_BOND_STATE_CHANGED.equals(action)) {
                    int state = intent.getIntExtra(BluetoothDevice.EXTRA_BOND_STATE, BluetoothDevice.BOND_NONE);
                    if (state == BluetoothDevice.BOND_BONDED) {
                        listener.onPeerBonded(addr, name);
                    }
                } else if (BluetoothDevice.ACTION_ACL_CONNECTED.equals(action)) {
                    listener.onPeerAclConnected(addr, name);
                } else if (BluetoothDevice.ACTION_ACL_DISCONNECTED.equals(action)) {
                    listener.onPeerAclDisconnected(addr);
                }
            }
        };
        context.registerReceiver(btReceiver, filter);
    }
}
