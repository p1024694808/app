const fs = require('node:fs');
const path = require('node:path');
const esbuild = require('esbuild');

const root = fs.realpathSync(path.resolve(__dirname, '..'));
const source = path.join(root, 'www');
const dist = path.join(root, 'dist');
const output = path.join(dist, 'web');
const staticFiles = ['index.html', 'icon.svg', 'icon.png', 'manifest.webmanifest'];
const assetExtensions = new Set(['.glb', '.jpg', '.mtl', '.obj', '.png']);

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
  fs.cpSync(path.join(source, 'assets'), path.join(staged, 'assets'), {
    recursive: true,
    filter: isRuntimeAsset,
  });

  esbuild.buildSync({
    entryPoints: [path.join(source, 'app.js')],
    outfile: path.join(staged, 'app.bundle.js'),
    bundle: true,
    format: 'iife',
    target: 'safari15',
    minify: true,
    sourcemap: false,
  });

  fs.rmSync(output, { recursive: true, force: true });
  fs.renameSync(staged, output);
} finally {
  fs.rmSync(staged, { recursive: true, force: true });
}

console.log('Mobile release web bundle ready in dist/web');
