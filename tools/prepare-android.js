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

if (!fs.existsSync(android)) execFileSync(process.execPath, [cap, 'add', 'android'], shellOptions);
execFileSync(process.execPath, [cap, 'sync', 'android'], shellOptions);

function update(file, transform) {
  const resolved = path.join(app, file);
  const source = fs.readFileSync(resolved, 'utf8');
  fs.writeFileSync(resolved, transform(source));
}

update('build.gradle', source => source
  .replace(/versionCode \d+/, 'versionCode 4')
  .replace(/versionName "[^"]+"/, 'versionName "1.2.3"')
  .replace(/minifyEnabled (true|false)/, 'minifyEnabled true')
  .replace("getDefaultProguardFile('proguard-android.txt')", "getDefaultProguardFile('proguard-android-optimize.txt')"));

update('src/main/AndroidManifest.xml', source => {
  let manifest = source.replace(/android:(icon|roundIcon)="[^"]+"/g, 'android:$1="@drawable/buick_control"');
  if (!manifest.includes('android.permission.ACCESS_FINE_LOCATION')) {
    manifest = manifest.replace('</manifest>', '    <uses-permission android:name="android.permission.ACCESS_COARSE_LOCATION" />\n    <uses-permission android:name="android.permission.ACCESS_FINE_LOCATION" />\n</manifest>');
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
