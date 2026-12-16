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
const nativeBuild = process.env.BUICK_NATIVE_BUILD || '116';
const nativeVersion = process.env.BUICK_NATIVE_VERSION || '2.1.2';
if (!/^[1-9]\d*$/.test(nativeBuild) || Number(nativeBuild) > 2100000000 || !/^\d+\.\d+\.\d+$/.test(nativeVersion)) {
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
  if (!manifest.includes('android:name=".VehicleWidgetProvider"')) {
    manifest = manifest.replace('</application>', `  <receiver android:name=".VehicleWidgetProvider" android:exported="false" android:label="别克车况">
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

// ANDROID_INTERCONNECT_CARPLAY: 无线 CarPlay 桥接（BLE EIR -> L2CAP/iAP2 -> Wi-Fi P2P -> CarPlay RTSP/H.264/Audio -> MediaProjection/CarLife Hook）
fs.copyFileSync(path.join(__dirname, 'android', 'AndroidInterconnectPlugin.java'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'AndroidInterconnectPlugin.java'));
fs.cpSync(path.join(__dirname, 'android', 'carplay'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'carplay'),
  { recursive: true });

fs.cpSync(path.join(__dirname, 'android', 'widget'), resources, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'widget', 'BuickFallback.png'), path.join(iconDir, 'buick_fallback.png'));
for (const file of ['VehicleWidgetProvider.java', 'VehicleWidgetPlugin.java', 'WidgetConfirmActivity.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}

// DIGITAL_KEY_INTEGRATION: 蓝牙数字钥匙（Shizuku 取钥匙 + Keystore 加密存储 + BLE 控车）
for (const file of ['DigitalKeyPlugin.java', 'BleKeyBridge.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}
// SHIZUKU_INTEGRATION: 借用 adb shell 权限读 iBuick 日志里的钥匙（不需要 root）
{
  for (const file of ['ShizukuLogReader.java', 'ShizukuLogCore.java', 'ShizukuBridgeService.java', 'LogService.java']) {
    fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
  }
  const aidlDir = path.join(app, 'src', 'main', 'aidl', ...appId.split('.'));
  fs.mkdirSync(aidlDir, { recursive: true });
  fs.copyFileSync(path.join(__dirname, 'android', 'aidl', 'com', 'buick', 'lacrosse3d', 'ILogService.aidl'), path.join(aidlDir, 'ILogService.aidl'));
  const appGradle = path.join(app, 'build.gradle');
  let g = fs.readFileSync(appGradle, 'utf8');
  if (!g.includes('dev.rikka.shizuku:api')) {
    g = g.replace('    implementation project(\':capacitor-android\')',
      '    implementation project(\':capacitor-android\')\n    implementation "dev.rikka.shizuku:api:13.1.5"\n    implementation "dev.rikka.shizuku:provider:13.1.5"');
  }
  if (!g.includes('aidl true')) {
    g = g.replace('    buildTypes {', '    buildFeatures {\n        aidl true\n    }\n    buildTypes {');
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
  if (!manifest.includes('android:name=".carplay.CarPlayForegroundService"')) {
    manifest = manifest.replace('</application>',
      '        <service android:name=".carplay.CarPlayForegroundService" android:exported="false" android:foregroundServiceType="connectedDevice|mediaProjection" />\n</application>');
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
  const interconnectPackages = ['com.miui.carlink', 'com.baidu.carlife']
    .filter(packageName => !manifest.includes(`android:name="${packageName}"`));
  if (interconnectPackages.length) {
    const entries = interconnectPackages.map(packageName => `        <package android:name="${packageName}" />`).join('\n');
    manifest = manifest.replace('</queries>', `${entries}\n    </queries>`);
  }
  // Shizuku provider 必须在 <application> 内部，且 multiprocess 必须为 false（库强校验），
  // 并与 hypercar 模块一致锁定在 :android_interconnect 进程；主进程通过 ShizukuBridgeService 转发。
  manifest = manifest.replace(/    <provider\r?\n        android:name="rikka\.shizuku\.ShizukuProvider"[\s\S]*?\/>\r?\n/, '');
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
      '        <service android:name=".ShizukuBridgeService"',
      '            android:process=":android_interconnect"',
      '            android:exported="false" />',
      '</application>',
    ].join('\n'));
  }
  if (!manifest.includes('.ShizukuBridgeService')) {
    manifest = manifest.replace('</application>',
      '        <service android:name=".ShizukuBridgeService" android:process=":android_interconnect" android:exported="false" />\n</application>');
  }
  // 内置 Shizuku 安装包：没装 Shizuku 时 App 直接拉起系统安装器（需要 REQUEST_INSTALL_PACKAGES + FileProvider）
  if (!manifest.includes('android.permission.REQUEST_INSTALL_PACKAGES')) {
    manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />\n</manifest>');
  }
  if (!manifest.includes('androidx.core.content.FileProvider')) {
    manifest = manifest.replace('</application>', [
      '        <provider',
      '            android:name="androidx.core.content.FileProvider"',
      '            android:authorities="${applicationId}.fileprovider"',
      '            android:exported="false"',
      '            android:grantUriPermissions="true">',
      '            <meta-data android:name="android.support.FILE_PROVIDER_PATHS" android:resource="@xml/buick_file_paths" />',
      '        </provider>',
      '</application>',
    ].join('\n'));
  }
  return manifest;
});

// 内置 Shizuku 安装包（tools/android/shizuku.apk）复制到 assets，并生成 FileProvider 路径配置
{
  const assetsDir = path.join(app, 'src', 'main', 'assets');
  fs.mkdirSync(assetsDir, { recursive: true });
  const srcApk = path.join(__dirname, 'android', 'shizuku.apk');
  if (fs.existsSync(srcApk)) fs.copyFileSync(srcApk, path.join(assetsDir, 'shizuku.apk'));
  const xmlDir = path.join(resources, 'xml');
  fs.mkdirSync(xmlDir, { recursive: true });
  fs.writeFileSync(path.join(xmlDir, 'buick_file_paths.xml'),
    '<?xml version="1.0" encoding="utf-8"?>\n<paths>\n    <cache-path name="dk_apk" path="." />\n</paths>\n');
}
