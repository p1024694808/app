#!/usr/bin/env node
/**
 * Inject CarPlayWallpaperPlugin.swift into the CI-generated Capacitor iOS AppDelegate.swift
 * and register it with the Capacitor bridge (iOS-only; Android is untouched).
 */
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { createPbxprojEditor } = require('./ios-pbxproj');

const appDir = path.join(process.cwd(), 'ios', 'App', 'App');
const appDelegatePath = path.join(appDir, 'AppDelegate.swift');
const pluginSrcPath = path.join(process.cwd(), 'plugins', 'carplay-wallpaper', 'ios', 'CarPlayWallpaperPlugin.swift');
const kamuiSrcPath = path.join(process.cwd(), 'plugins', 'carplay-wallpaper', 'ios', 'CarPlayKamuiCore.m');
const kamuiCopyPath = path.join(appDir, 'CarPlayKamuiCore.m');
const projectFile = path.join(process.cwd(), 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');

if (!fs.existsSync(appDelegatePath)) {
  console.log('[prepare-ios-carplay-wallpaper] ios/App/App/AppDelegate.swift not found, skipping.');
  process.exit(0);
}
if (!fs.existsSync(pluginSrcPath)) {
  console.error('[prepare-ios-carplay-wallpaper] CarPlayWallpaperPlugin.swift missing!');
  process.exit(1);
}
if (!fs.existsSync(kamuiSrcPath)) {
  console.error('[prepare-ios-carplay-wallpaper] CarPlayKamuiCore.m missing!');
  process.exit(1);
}

let delegate = fs.readFileSync(appDelegatePath, 'utf8');
if (!delegate.includes('import AVFoundation')) delegate = 'import AVFoundation\n' + delegate;
if (!delegate.includes('import Darwin')) delegate = 'import Darwin\n' + delegate;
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
  } else {
    console.warn('[prepare-ios-carplay-wallpaper] VehicleWidgetPlugin registration anchor not found; plugin registration skipped.');
  }
}

fs.writeFileSync(appDelegatePath, delegate, 'utf8');

// The KAMUI bridge is Objective-C. Swift reaches its exported C functions
// through @_silgen_name, so no bridging header or Swift import is required.
// Add the .m file to the generated App target's Sources build phase.
fs.copyFileSync(kamuiSrcPath, kamuiCopyPath);

const proj = createPbxprojEditor(projectFile);
if (!proj.includes('CarPlayKamuiCore.m')) {
  const { hostId, projectId } = proj.findHostTarget();
  const { object, field, appendList, addSection } = proj;
  const idFor = seed => crypto.createHash('md5').update(seed).digest('hex').slice(0, 24).toUpperCase();
  const fileRefId = idFor('carplay-kamui-core-file');
  const buildFileId = idFor('carplay-kamui-core-build');

  addSection('PBXBuildFile',
    `\t\t${buildFileId} /* CarPlayKamuiCore.m in Sources */ = {isa = PBXBuildFile; fileRef = ${fileRefId} /* CarPlayKamuiCore.m */; };`);
  addSection('PBXFileReference',
    `\t\t${fileRefId} /* CarPlayKamuiCore.m */ = {isa = PBXFileReference; lastKnownFileType = sourcecode.c.objc; path = App/CarPlayKamuiCore.m; sourceTree = "<group>"; };`);

  // Place the file reference under the project's main group. Path is relative
  // to the .xcodeproj directory (ios/App), hence App/CarPlayKamuiCore.m.
  const mainGroupId = field(object(projectId), 'mainGroup');
  appendList(mainGroupId, 'children', `${fileRefId} /* CarPlayKamuiCore.m */`);

  const targetObject = object(hostId);
  const sourcesMatch = targetObject.match(/([A-F0-9]{24}) \/\* Sources \*\//);
  if (!sourcesMatch) {
    throw new Error('[prepare-ios-carplay-wallpaper] Could not find app Sources build phase');
  }
  appendList(sourcesMatch[1], 'files', `${buildFileId} /* CarPlayKamuiCore.m in Sources */`);

  proj.save();
  console.log('[prepare-ios-carplay-wallpaper] Added CarPlayKamuiCore.m to the App target');
} else {
  console.log('[prepare-ios-carplay-wallpaper] CarPlayKamuiCore.m already present in project');
}

console.log('[prepare-ios-carplay-wallpaper] Injected CarPlayWallpaperPlugin into AppDelegate.swift');
