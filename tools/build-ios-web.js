const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = fs.realpathSync(path.resolve(__dirname, '..'));
const source = path.join(root, 'www');
const dist = path.join(root, 'dist');
const output = path.join(dist, 'web');
const staticFiles = ['index.html', 'icon.svg', 'icon.png', 'buick-official-logo.png', 'startup-opening.mp4', 'manifest.webmanifest', 'carplay-wallpaper-catalog.json'];
const assetExtensions = new Set(['.glb', '.jpg', '.png']);

function isRuntimeAsset(file) {
  const entry = fs.lstatSync(file);
  return entry.isDirectory() || (entry.isFile() && assetExtensions.has(path.extname(file).toLowerCase()));
}

fs.mkdirSync(dist, { recursive: true });
if (path.relative(root, fs.realpathSync(dist)) !== 'dist') {
  throw new Error('The iOS build output must be inside the project dist directory.');
}

const staged = fs.mkdtempSync(path.join(dist, 'ios-web-'));
try {
  for (const file of staticFiles) {
    fs.copyFileSync(path.join(source, file), path.join(staged, file));
  }
  fs.cpSync(path.join(source, 'assets', 'scenes'), path.join(staged, 'assets', 'scenes'), {
    recursive: true,
    filter: isRuntimeAsset,
  });
  if (fs.existsSync(path.join(source, 'carplay-previews'))) {
    fs.cpSync(path.join(source, 'carplay-previews'), path.join(staged, 'carplay-previews'), { recursive: true });
  }
  // 关于页的微信讨论群二维码（assets 根下的单张图）
  for (const name of ['about-wx-group-qr.png']) {
    fs.copyFileSync(path.join(source, 'assets', name), path.join(staged, 'assets', name));
  }

  // OTA 启动器的 BASE_VER 必须跟随当前包版本，否则旧 OTA 热更包可能覆盖新内置版本。
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const stagedIndex = path.join(staged, 'index.html');
  const indexHtml = fs.readFileSync(stagedIndex, 'utf8').replace(/var BASE_VER = '[^']*';/, `var BASE_VER = '${pkg.version}';`);
  fs.writeFileSync(stagedIndex, indexHtml);

  esbuild.buildSync({
    entryPoints: [path.join(source, 'app.js')],
    outfile: path.join(staged, 'app.bundle.js'),
    bundle: true,
    format: 'iife',
    target: 'safari15',
    minify: true,
    define: { __BUICK_HIDE_ANDROID_INTERCONNECT__: JSON.stringify(process.env.BUICK_HIDE_ANDROID_INTERCONNECT === '1') },
    sourcemap: false,
  });

  fs.rmSync(output, { recursive: true, force: true });
  fs.renameSync(staged, output);
} finally {
  fs.rmSync(staged, { recursive: true, force: true });
}

console.log('Mobile release web bundle ready in dist/web');
