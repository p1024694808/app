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
const nativeBuild = process.env.BUICK_NATIVE_BUILD || '11';
const nativeVersion = process.env.BUICK_NATIVE_VERSION || '1.6.1';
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
    '$1        manifestPlaceholders.buickLaunchMode = project.hasProperty(\'buickHyperCar\') ? \'singleTop\' : \'singleTask\'\n')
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

// HYPERCAR_INTEGRATION
fs.copyFileSync(path.join(__dirname, 'android', 'AndroidInterconnectPlugin.java'),
  path.join(app, 'src', 'main', 'java', ...appId.split('.'), 'AndroidInterconnectPlugin.java'));
const rootBuild = path.join(android, 'build.gradle');
const rootSource = fs.readFileSync(rootBuild, 'utf8');
if (!rootSource.includes("classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21'")) {
  fs.writeFileSync(rootBuild, rootSource.replace("classpath 'com.android.tools.build:gradle:8.2.1'", `if (gradle.startParameter.projectProperties.containsKey('buickHyperCar')) {
            classpath 'com.android.tools.build:gradle:8.5.2'
            classpath 'org.jetbrains.kotlin:kotlin-gradle-plugin:2.0.21'
            classpath 'org.jetbrains.kotlin:compose-compiler-gradle-plugin:2.0.21'
        } else {
            classpath 'com.android.tools.build:gradle:8.2.1'
        }`));
}
for (const [file, hook] of [
  [path.join(android, 'settings.gradle'), "if (startParameter.projectProperties.containsKey('buickHyperCar')) {\n    include ':hypercar'\n    project(':hypercar').projectDir = file('hypercar/app')\n}"],
  [path.join(android, 'build.gradle'), "if (findProperty('buickHyperCar') != null) apply from: '../tools/android/hypercar/root.gradle'"],
  [path.join(app, 'build.gradle'), "if (findProperty('buickHyperCar') != null) apply from: '../../tools/android/hypercar/host.gradle'"],
]) {
  const source = fs.readFileSync(file, 'utf8');
  if (!source.includes('// HYPERCAR_INTEGRATION')) {
    fs.appendFileSync(file, `\n// HYPERCAR_INTEGRATION\n${hook}\n`);
  }
}

fs.cpSync(path.join(__dirname, 'android', 'widget'), resources, { recursive: true });
fs.copyFileSync(path.join(__dirname, 'widget', 'BuickFallback.png'), path.join(iconDir, 'buick_fallback.png'));
for (const file of ['VehicleWidgetProvider.java', 'VehicleWidgetPlugin.java', 'WidgetConfirmActivity.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}

// DIGITAL_KEY_INTEGRATION: 蓝牙数字钥匙（本地拦截 VPN + 加密存储 + BLE 记录）
for (const file of ['DigitalKeyPlugin.java', 'DigitalKeyStore.java', 'BleKeyBridge.java', 'CaptureVpnService.java']) {
  fs.copyFileSync(path.join(__dirname, 'android', file), path.join(app, 'src', 'main', 'java', ...appId.split('.'), file));
}

update('src/main/AndroidManifest.xml', source => {
  let manifest = source;
  for (const permission of ['android.permission.FOREGROUND_SERVICE', 'android.permission.FOREGROUND_SERVICE_SPECIAL_USE', 'android.permission.POST_NOTIFICATIONS']) {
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
  if (!manifest.includes('com.shanghaigm.android.ibuick')) {
    manifest = manifest.replace('</manifest>', [
      '    <queries>',
      '        <package android:name="com.shanghaigm.android.ibuick" />',
      '        <package android:name="com.shanghaigm.ibuick" />',
      '        <package android:name="com.saicmotor.ibuick" />',
      '        <package android:name="com.gm.ibuick" />',
      '    </queries>',
      '</manifest>',
    ].join('\n'));
  }
  if (!manifest.includes('android:name=".CaptureVpnService"')) {
    manifest = manifest.replace('</application>', [
      '        <service android:name=".CaptureVpnService"',
      '            android:permission="android.permission.BIND_VPN_SERVICE"',
      '            android:exported="false"',
      '            android:foregroundServiceType="specialUse">',
      '            <intent-filter><action android:name="android.net.VpnService" /></intent-filter>',
      '            <property android:name="android.app.PROPERTY_SPECIAL_USE_FGS_SUBTYPE" android:value="local traffic capture" />',
      '        </service>',
      '</application>',
    ].join('\n'));
  }
  return manifest;
});
