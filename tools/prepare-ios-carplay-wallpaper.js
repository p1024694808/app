#!/usr/bin/env node
/**
 * Inject CarPlayWallpaperPlugin.swift into the CI-generated Capacitor iOS AppDelegate.swift
 * and register it with the Capacitor bridge (iOS-only; Android is untouched).
 */
const fs = require('fs');
const path = require('path');

const appDelegatePath = path.join(process.cwd(), 'ios', 'App', 'App', 'AppDelegate.swift');
const pluginSrcPath = path.join(process.cwd(), 'plugins', 'carplay-wallpaper', 'ios', 'CarPlayWallpaperPlugin.swift');

if (!fs.existsSync(appDelegatePath)) {
  console.log('[prepare-ios-carplay-wallpaper] ios/App/App/AppDelegate.swift not found, skipping.');
  process.exit(0);
}
if (!fs.existsSync(pluginSrcPath)) {
  console.error('[prepare-ios-carplay-wallpaper] CarPlayWallpaperPlugin.swift missing!');
  process.exit(1);
}

let delegate = fs.readFileSync(appDelegatePath, 'utf8');
if (!delegate.includes('import AVFoundation')) delegate = 'import AVFoundation\n' + delegate;
if (!delegate.includes('class CarPlayWallpaperPlugin')) {
  const pluginCode = fs.readFileSync(pluginSrcPath, 'utf8')
    .replace(/^import\s+\w+\r?\n/gm, '')
    .trim();
  delegate = delegate.trimEnd() + '\n\n// --- CarPlayWallpaperPlugin (Injected) ---\n' + pluginCode + '\n';
}

// Register plugin alongside VehicleWidgetPlugin if present
if (!delegate.includes('CarPlayWallpaperPlugin()')) {
  const regAnchor = 'bridge?.registerPluginInstance(VehicleWidgetPlugin())';
  if (delegate.includes(regAnchor)) {
    delegate = delegate.replace(regAnchor, `${regAnchor}\n        bridge?.registerPluginInstance(CarPlayWallpaperPlugin())`);
  }
}

fs.writeFileSync(appDelegatePath, delegate, 'utf8');
console.log('[prepare-ios-carplay-wallpaper] Injected CarPlayWallpaperPlugin into AppDelegate.swift');
