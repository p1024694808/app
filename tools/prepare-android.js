const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '..');
const android = path.join(root, 'android');
const app = path.join(android, 'app');
const resources = path.join(app, 'src', 'main', 'res');
const { appId, appName } = require('../capacitor.config.json');
const cap = require.resolve('@capacitor/cli/bin/capacitor');
const shellOptions = { cwd: root, stdio: 'inherit' };
const nativeBuild = process.env.BUICK_NATIVE_BUILD || '261';
const nativeVersion = process.env.BUICK_NATIVE_VERSION || require('../package.json').version;
if (!/^[1-9]\d*$/.test(nativeBuild) || Number(nativeBuild) > 2100000000 || !/^\d+\.\d+(\.\d+)?$/.test(nativeVersion)) {
  throw new Error('Invalid Android package build or version');
}

if (!fs.existsSync(android)) execFileSync(process.execPath, [cap, 'add', 'android'], shellOptions);
execFileSync(process.execPath, [cap, 'sync', 'android'], shellOptions);

function update(file, transform) {
  const resolved = path.join(app, file);
  const source = fs.readFileSync(resolved, 'utf8');
  fs.writeFileSync(resolved, transform(source));
}

update('build.gradle', source => source
  .replace(/versionCode \d+/, `versionCode ${nativeBuild}`)
  .replace(/versionName "[^"]+"/, `versionName "${nativeVersion}"`)
  .replace(/(        versionName "[^"]+"\r?\n)(?:        manifestPlaceholders\.buickLaunchMode[^\r\n]*\r?\n)?/,
    '$1        manifestPlaceholders.buickLaunchMode = \'singleTask\'\n')
  .replace(/minifyEnabled (true|false)/, 'minifyEnabled true')
  .replace("getDefaultProguardFile('proguard-android.txt')", "getDefaultProguardFile('proguard-android-optimize.txt')"));

update('src/main/AndroidManifest.xml', source => {
  let manifest = source
    .replace(/<activity([^>]*?android:name="\.MainActivity")(?:\s+android:enableOnBackInvokedCallback="[^"]*")?/, '<activity$1 android:enableOnBackInvokedCallback="true"')
    .replace(/android:(icon|roundIcon)="[^"]+"/g, 'android:$1="@drawable/buick_control"')
    // The bundled projection Activity shares this task. Reopening the launcher must keep it on top.
    .replace(/(android:name="\.MainActivity"[^>]*?android:launchMode=)"singleTask"/,
      '$1"${buickLaunchMode}"');
  if (!manifest.includes('android.permission.ACCESS_FINE_LOCATION')) {
    manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />\n    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />\n</manifest>');
  }
  if (!manifest.includes('android:name=".WidgetConfirmActivity"')) {
    manifest = manifest.replace('</application>', '<activity android:name=".WidgetConfirmActivity" android:exported="false" android:excludeFromRecents="true" android:taskAffinity="" android:theme="@android:style/Theme.Translucent.NoTitleBar" /></application>');
  }
  manifest = manifest.replace(
    /(<receiver[^>]*android:name="\.VehicleWidgetProvider"[^>]*?)android:exported="false"/,
    '$1android:exported="true"'
  );
  if (!manifest.includes('android:name=".VehicleWidgetProvider"')) {
    manifest = manifest.replace('</application>', `  <receiver android:name=".VehicleWidgetProvider" android:exported="true" android:label="别克车况">
            <intent-filter><action android:name="android.appwidget.action.APPWIDGET_UPDATE" /></intent-filter>
            <meta-data android:name="android.appwidget.provider" android:resource="@xml/buick_widget_info" />
        </receiver>
    </application>`);
  }
  return manifest;
});

update('src/main/res/values/strings.xml', source =>
  source.replace(/(<string name="(?:app_name|title_activity_main)">)[^<]*/g, `$1${appName}`));

const iconDir = path.join(resources, 'drawable-nodpi');
fs.mkdirSync(iconDir, { recursive: true });
fs.copyFileSync(path.join(root, 'www', 'icon.png'), path.join(iconDir, 'buick_control.png'));
fs.copyFileSync(path.join(__dirname, 'android', 'MainActivity.java'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'MainActivity.java'));
fs.copyFileSync(path.join(__dirname, 'android', 'MapNavigationPlugin.java'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'MapNavigationPlugin.java'));

// ANDROID_INTERCONNECT: 别克Car（内置 CarPToCarL 源码，底部弹窗操作）
fs.copyFileSync(path.join(__dirname, 'android', 'AndroidInterconnectPlugin.java'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'AndroidInterconnectPlugin.java'));
const staleCarplay = path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'carplay');
fs.rmSync(staleCarplay, { recursive: true, force: true });
fs.cpSync(path.join(__dirname, 'android', 'widget'), resources, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'widget', 'BuickFallback.png'), path.join(iconDir, 'buick_fallback.png'));
for (const file of ['VehicleWidgetProvider.java', 'VehicleWidgetPlugin.java', 'WidgetConfirmActivity.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}

// DIGITAL_KEY_INTEGRATION: 蓝牙数字钥匙（内置抓包 VPN 取钥匙 + Keystore 加密存储 + BLE 控车）
for (const file of ['DigitalKeyPlugin.java', 'BleKeyBridge.java', 'CaptureVpnService.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}
// 复制与 iOS 共用的抓包证书资源（ca.crt / leaf.p12）到 Android assets/capture/
{
  const capAssets = path.join(app, 'src', 'main', 'assets', 'capture');
  fs.mkdirSync(capAssets, { recursive: true });
  for (const name of ['ca.crt', 'leaf.p12']) {
    const src = path.join(__dirname, 'ios-vpn', 'assets', name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(capAssets, name));
  }
}
// SHIZUKU_PROVIDER: 仅保留给 buickcar（安卓互联）模块使用；数字钥匙已迁至内置抓包 VPN
{
  const appGradle = path.join(app, 'build.gradle');
  let g = fs.readFileSync(appGradle, 'utf8');
  if (!g.includes('dev.rikka.shizuku:api')) {
    g = g.replace('    implementation project(\':capacitor-android\')',
      '    implementation project(\':capacitor-android\')\n    implementation "dev.rikka.shizuku:api:13.1.5"\n    implementation "dev.rikka.shizuku:provider:13.1.5"');
  }
  fs.writeFileSync(appGradle, g);
}

update('src/main/AndroidManifest.xml', source => {
  let manifest = source;
  for (const permission of [
    'android.permission.POST_NOTIFICATIONS',
    'android.permission.BLUETOOTH_ADVERTISE',
    'android.permission.ACCESS_WIFI_STATE',
    'android.permission.CHANGE_WIFI_STATE',
    'android.permission.NEARBY_WIFI_DEVICES',
    'android.permission.RECORD_AUDIO',
    'android.permission.WAKE_LOCK',
    'android.permission.FOREGROUND_SERVICE',
    'android.permission.FOREGROUND_SERVICE_CONNECTED_DEVICE',
    'android.permission.FOREGROUND_SERVICE_MEDIA_PROJECTION',
  ]) {
    if (!manifest.includes(`android:name="${permission}"`)) {
      manifest = manifest.replace('</manifest>', `    <uses-permission android:name="${permission}" />\n</manifest>`);
    }
  }
    if (!manifest.includes('android.permission.BLUETOOTH_SCAN')) {
    manifest = manifest.replace('</manifest>', [
      '    <uses-permission android:name="android.permission.BLUETOOTH" android:maxSdkVersion="30" />',
      '    <uses-permission android:name="android.permission.BLUETOOTH_ADMIN" android:maxSdkVersion="30" />',
      '    <uses-permission android:name="android.permission.BLUETOOTH_SCAN" android:usesPermissionFlags="neverForLocation" />',
      '    <uses-permission android:name="android.permission.BLUETOOTH_CONNECT" />',
      '</manifest>',
    ].join('\n'));
  }
  if (!manifest.includes('android:name="com.buick"')) {
    manifest = manifest.replace('</manifest>', [
      '    <queries>',
      '        <package android:name="com.buick" />',
      '        <package android:name="com.shanghaigm.android.ibuick" />',
      '        <package android:name="com.shanghaigm.ibuick" />',
      '        <package android:name="com.saicmotor.ibuick" />',
      '        <package android:name="com.gm.ibuick" />',
      '    </queries>',
      '</manifest>',
    ].join('\n'));
  }
  if (!manifest.includes('moe.shizuku.manager.permission.API_V13')) {
    manifest = manifest.replace('</manifest>',
      '    <uses-permission android:name="moe.shizuku.manager.permission.API_V13" />\n    <queries><package android:name="moe.shizuku.privileged.api" /></queries>\n</manifest>');
  }
  // Shizuku provider 必须在 <application> 内部，且 multiprocess 必须为 false（供 buickcar 使用）
  manifest = manifest.replace(/    <provider\r?\n        android:name="rikka\.shizuku\.ShizukuProvider"[\s\S]*?\/>\r?\n/, '');
  manifest = manifest.replace(/\s*<service android:name="\.ShizukuBridgeService"[\s\S]*?\/>/g, '');
  if (!manifest.includes('rikka.shizuku.ShizukuProvider')) {
    manifest = manifest.replace('</application>', [
      '        <provider',
      '            android:name="rikka.shizuku.ShizukuProvider"',
      '            android:process=":android_interconnect"',
      '            android:authorities="${applicationId}.shizuku"',
      '            android:multiprocess="false"',
      '            android:enabled="true"',
      '            android:exported="true"',
      '            android:permission="android.permission.INTERACT_ACROSS_USERS_FULL" />',
      '</application>',
    ].join('\n'));
  }
  if (!manifest.includes('.CaptureVpnService')) {
    manifest = manifest.replace('</application>', [
      '        <service',
      '            android:name=".CaptureVpnService"',
      '            android:permission="android.permission.BIND_VPN_SERVICE"',
      '            android:exported="false">',
      '            <intent-filter>',
      '                <action android:name="android.net.VpnService" />',
      '            </intent-filter>',
      '        </service>',
      '</application>',
    ].join('\n'));
  }
  return manifest;
});

// LINKPLUS_INTEGRATION: 当前「安卓互联」只走 LinkPlus；旧 CarPToCarL 模块不再参与构建。
{
  const settingsFile = path.join(android, 'settings.gradle');
  let s = fs.readFileSync(settingsFile, 'utf8');
  s = s
    .replace(/\r?\ninclude ':buickcar'/g, '')
    .replace(/\r?\ninclude ':aap'/g, '');
  if (!s.includes("':linkplus'")) s += "\ninclude ':linkplus'\n";
  fs.writeFileSync(settingsFile, s);

  const rootGradleFile = path.join(android, 'build.gradle');
  let rg = fs.readFileSync(rootGradleFile, 'utf8');
  if (!rg.includes('org.jetbrains.kotlin:kotlin-gradle-plugin')) {
    rg = rg.replace("classpath 'com.android.tools.build:gradle:8.2.1'",
      "classpath 'com.android.tools.build:gradle:8.2.1'\n        classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21'");
    fs.writeFileSync(rootGradleFile, rg);
  }

  const appGradle = path.join(app, 'build.gradle');
  let g = fs.readFileSync(appGradle, 'utf8');
  g = g
    .split('\n')
    .filter(line =>
      !line.includes("implementation project(':buickcar')") &&
      !line.includes('iccoa-stubs/icar-sdk-stubs.jar') &&
      !line.includes('androidx.room:room-runtime:2.4.3'))
    .join('\n');
  if (!g.includes("implementation project(':linkplus')")) {
    g = g.replace("    implementation project(':capacitor-android')",
      "    implementation project(':capacitor-android')\n    implementation project(':linkplus')");
  }
  fs.writeFileSync(appGradle, g);

  // 清理旧桥接残留生成物
  fs.rmSync(path.join(app, 'iccoa-stubs'), { recursive: true, force: true });
  fs.rmSync(path.join(app, 'libs', 'icar-sdk.dex'), { force: true });
  fs.rmSync(path.join(app, 'src', 'main', 'assets', 'ccd.data'), { force: true });
  fs.rmSync(path.join(app, 'src', 'main', 'jniLibs'), { recursive: true, force: true });

  update('src/main/AndroidManifest.xml', source => {
    let manifest = source
      .replace(/\s+android:name="io\.github\.shaonialife\.carptocar\.SenderApp"/g, '')
      .replace(/\s+<service android:name="\.carplay\.CarPlayForegroundService"[^>]*\/>/g, '')
      .replace(/<activity android:name="\.WidgetConfirmActivity"/g, '<activity android:name=".WidgetConfirmActivity"');
    if (!manifest.includes('io.github.shaonialife.buicklinkplus.SenderApp')) {
      manifest = manifest.replace(/(<application(?![^>]*android:name=))/, '$1 android:name="io.github.shaonialife.buicklinkplus.SenderApp"');
      if (!manifest.includes('io.github.shaonialife.buicklinkplus.SenderApp')) {
        manifest = manifest.replace(/(<application[^>]*android:name=")[^"]*"/, '$1io.github.shaonialife.buicklinkplus.SenderApp"');
      }
    }
    return manifest;
  });
}
