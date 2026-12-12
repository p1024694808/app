// HYPERCAR_INTEGRATION
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { integratedManifest } = require('../tools/android/hypercar/prepare');

test('projection runs in its own process with no second launcher', () => {
  const manifest = integratedManifest(`<manifest xmlns:android="http://schemas.android.com/apk/res/android">
    <application android:name=".HyperCarApp" android:icon="@mipmap/ic_launcher" android:theme="@style/Theme.HyperCar">
      <activity android:name=".ui.MainActivity" android:exported="true" android:launchMode="singleTask">
        <intent-filter><action android:name="android.intent.action.MAIN" /><category android:name="android.intent.category.LAUNCHER" /></intent-filter>
      </activity>
      <receiver android:name=".autowake.CarBluetoothReceiver" android:exported="true">
        <intent-filter>
          <action android:name="android.bluetooth.device.action.ACL_CONNECTED" />
          <action android:name="android.bluetooth.device.action.ACL_DISCONNECTED" />
        </intent-filter>
      </receiver>
      <service android:name=".autowake.HyperCarService" android:exported="false" android:foregroundServiceType="connectedDevice" />
    </application>
  </manifest>`);
  assert.doesNotMatch(manifest, /LAUNCHER|android:icon|singleTask/);
  assert.match(manifest, /android:name="io\.github\.hypercar\.ui\.MainActivity"[^>]*android:exported="false"[^>]*android:theme="@style\/Theme.HyperCar"/);
  for (const name of ['ui.MainActivity', 'autowake.CarBluetoothReceiver', 'autowake.HyperCarService']) {
    assert.ok(manifest.split('\n').some(line => line.includes(`io.github.hypercar.${name}`) && line.includes('android:process=":android_interconnect"')));
  }
  assert.match(manifest, /CarBluetoothReceiver[^>]*>[\s\S]*?ACL_CONNECTED[\s\S]*?ACL_DISCONNECTED[\s\S]*?<\/receiver>/);
  assert.match(manifest, /HyperCarService[^>]*android:foregroundServiceType="connectedDevice"/);
  assert.match(manifest, /<application android:name="io\.github\.hypercar\.HyperCarApp">/);
});
