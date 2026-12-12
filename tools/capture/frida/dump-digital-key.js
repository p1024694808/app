/*
 * 蓝牙数字钥匙落点 dump（Frida）
 * 目标：iBuick 把钥匙物料写到哪里、用什么算法加密、内存里的明文长什么样。
 *
 * 用法：
 *   frida -U -f com.shanghaigm.android.ibuick -l tools/capture/frida/dump-digital-key.js --no-pause
 *
 * 抓到的内容只用于本机自备车辆的数字钥匙迁移；请勿外传。
 */
Java.perform(function () {
  var TAG = '[dk-dump]';

  function hex(bytes) {
    if (!bytes) return '';
    var out = [];
    for (var i = 0; i < bytes.length; i++) {
      out.push(('0' + (bytes[i] & 0xff).toString(16)).slice(-2));
    }
    return out.join('');
  }

  function printable(s) {
    return String(s).replace(/[^\x20-\x7e\u4e00-\u9fa5]/g, '.');
  }

  // 1) SharedPreferences 读写
  try {
    var Editor = Java.use('android.app.SharedPreferencesImpl$EditorImpl');
    Editor.putString.implementation = function (key, value) {
      if (/key|ble|token|vin|pin|secret|sign|pair/i.test(key)) {
        console.log(TAG + ' prefs.putString ' + key + ' = ' + printable(value).slice(0, 400));
      }
      return this.putString(key, value);
    };
  } catch (e) {
    console.log(TAG + ' SharedPreferences hook 失败: ' + e);
  }

  // 2) AES / RSA 的密钥与 IV
  try {
    var Cipher = Java.use('javax.crypto.Cipher');
    var init = Cipher.init.overload('int', 'java.security.Key');
    init.implementation = function (mode, key) {
      try {
        var alg = key.getAlgorithm();
        var encoded = key.getEncoded();
        if (encoded && encoded.length) {
          console.log(TAG + ' Cipher.init alg=' + alg + ' key=' + hex(encoded));
        }
      } catch (e) { /* ignore */ }
      return init.call(this, mode, key);
    };
    var SecretKeySpec = Java.use('javax.crypto.spec.SecretKeySpec');
    SecretKeySpec.$init.overload('[B', 'java.lang.String').implementation = function (bytes, alg) {
      console.log(TAG + ' SecretKeySpec alg=' + alg + ' key=' + hex(bytes));
      return this.$init(bytes, alg);
    };
    var IvParameterSpec = Java.use('javax.crypto.spec.IvParameterSpec');
    IvParameterSpec.$init.overload('[B').implementation = function (iv) {
      console.log(TAG + ' IvParameterSpec iv=' + hex(iv));
      return this.$init(iv);
    };
  } catch (e) {
    console.log(TAG + ' Cipher hook 失败: ' + e);
  }

  // 3) Android Keystore 里的对称密钥（取到句柄就能导出，前提是没设 setUserAuthenticationRequired）
  try {
    var KeyStore = Java.use('java.security.KeyStore');
    var getKey = KeyStore.getKey.overload('java.lang.String', '[C');
    getKey.implementation = function (alias, password) {
      var key = getKey.call(this, alias, password);
      try {
        if (key && key.getEncoded) {
          console.log(TAG + ' KeyStore.getKey alias=' + alias + ' type=' + key.getAlgorithm() + ' bytes=' + hex(key.getEncoded()));
        }
      } catch (e) { /* 不可导出 */ }
      return key;
    };
  } catch (e) {
    console.log(TAG + ' KeyStore hook 失败: ' + e);
  }

  // 4) BLE 特征值写入：把上车握手的每一帧打出来
  try {
    var Gatt = Java.use('android.bluetooth.BluetoothGatt');
    var writeCharacteristic = Gatt.writeCharacteristic.overload('android.bluetooth.BluetoothGattCharacteristic');
    writeCharacteristic.implementation = function (ch) {
      try {
        console.log(TAG + ' gatt.write ' + ch.getUuid() + ' -> ' + hex(ch.getValue()));
      } catch (e) { /* ignore */ }
      return writeCharacteristic.call(this, ch);
    };
    var Callback = Java.use('android.bluetooth.BluetoothGattCallback');
    Callback.onCharacteristicChanged.overload('android.bluetooth.BluetoothGatt', 'android.bluetooth.BluetoothGattCharacteristic').implementation = function (gatt, ch) {
      try {
        console.log(TAG + ' gatt.notify ' + ch.getUuid() + ' <- ' + hex(ch.getValue()));
      } catch (e) { /* ignore */ }
      return this.onCharacteristicChanged(gatt, ch);
    };
  } catch (e) {
    console.log(TAG + ' BLE hook 失败: ' + e);
  }

  // 5) 顺手把带 key 字样的 SQLite 语句打出来
  try {
    var SQLiteDatabase = Java.use('android.database.sqlite.SQLiteDatabase');
    var execSQL = SQLiteDatabase.execSQL.overload('java.lang.String');
    execSQL.implementation = function (sql) {
      if (/key|ble|digital|token/i.test(sql)) console.log(TAG + ' sql=' + printable(sql).slice(0, 400));
      return execSQL.call(this, sql);
    };
  } catch (e) { /* ignore */ }

  console.log(TAG + ' 已注入，去 iBuick 里走一遍「蓝牙数字钥匙」流程');
});
