#!/usr/bin/env node
/**
 * Inject the CarPlay no-reboot refresh bridge into the CI-generated iOS app.
 *
 * This adds:
 *   - CarPlayRefreshBridge.swift (on-device pairing, loopback VPN start,
 *     CoreDevice AppService process refresh);
 *   - the MIT idevice FFI module/header/static library used by that bridge;
 *   - local-network Bonjour and background-audio Info.plist entries needed
 *     while the user is in Settings completing the one-time pairing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { createPbxprojEditor, readPlist, writePlist } = require('./ios-pbxproj');

const appDir = path.join(process.cwd(), 'ios', 'App', 'App');
const appDelegatePath = path.join(appDir, 'AppDelegate.swift');
const sourcePath = path.join(process.cwd(), 'tools', 'ios-refresh', 'CarPlayRefreshBridge.swift');
const ideviceSource = path.join(process.cwd(), 'tools', 'ios-refresh', 'idevice');
const ideviceDestination = path.join(appDir, 'idevice');

if (!fs.existsSync(appDelegatePath)) {
  console.log('[ios-refresh] ios/App/App/AppDelegate.swift not found, skipping.');
  process.exit(0);
}
if (!fs.existsSync(sourcePath)) {
  console.error('[ios-refresh] CarPlayRefreshBridge.swift missing!');
  process.exit(1);
}

let delegate = fs.readFileSync(appDelegatePath, 'utf8');
for (const line of [
  'import Network',
  'import NetworkExtension',
  'import UserNotifications',
  'import idevice',
]) {
  if (!delegate.includes(line + '\n') && !delegate.includes(line + '\r\n')) {
    delegate = line + '\n' + delegate;
  }
}

const marker = '// CarPlay refresh bridge';
if (!delegate.includes(marker)) {
  const bridgeCode = fs.readFileSync(sourcePath, 'utf8')
    .replace(/^import\s+\w+\r?\n/gm, '')
    .trim();
  delegate = delegate.trimEnd() + '\n\n' + marker + '\n' + bridgeCode + '\n';
}
fs.writeFileSync(appDelegatePath, delegate, 'utf8');

fs.mkdirSync(ideviceDestination, { recursive: true });
for (const name of ['idevice.h', 'module.modulemap', 'libidevice_ffi.a', 'LICENSE.txt']) {
  const source = path.join(ideviceSource, name);
  if (!fs.existsSync(source)) {
    console.error(`[ios-refresh] missing idevice file: ${source}`);
    process.exit(1);
  }
  fs.copyFileSync(source, path.join(ideviceDestination, name));
}

const infoPath = path.join(appDir, 'Info.plist');
if (fs.existsSync(infoPath)) {
  const info = readPlist(infoPath);
  const backgroundModes = Array.isArray(info.UIBackgroundModes) ? info.UIBackgroundModes : [];
  info.UIBackgroundModes = [...new Set([...backgroundModes, 'audio'])];

  const bonjour = (Array.isArray(info.NSBonjourServices) ? info.NSBonjourServices : [])
    .filter(item => typeof item !== 'string' || !/^_(remotepairing|stikpairprobe).*_tcp\.?$/.test(item));
  info.NSBonjourServices = [...new Set([
    ...bonjour,
    '_remotepairing-pairable-host._tcp',
    '_remotepairing._tcp',
    '_remotepairing-manual-pairing._tcp',
    '_stikpairprobe._tcp',
  ])];
  if (!info.NSLocalNetworkUsageDescription) {
    info.NSLocalNetworkUsageDescription = '用于在本机配对壁纸刷新服务，并向 CarPlay 壁纸进程发送刷新信号。';
  }
  writePlist(infoPath, info);
}

const projectFile = path.join(process.cwd(), 'ios', 'App', 'App.xcodeproj', 'project.pbxproj');
if (fs.existsSync(projectFile)) {
  const proj = createPbxprojEditor(projectFile);
  const { hostConfigs } = proj.findHostTarget();
  const settings = {
    OTHER_LDFLAGS: '$(inherited) -L$(PROJECT_DIR)/App/idevice -lidevice_ffi',
    SWIFT_INCLUDE_PATHS: '$(inherited) $(PROJECT_DIR)/App/idevice',
  };
  for (const config of hostConfigs) {
    let blob = proj.object(config.objectId);
    for (const [key, value] of Object.entries(settings)) {
      const pattern = new RegExp(`^\\s*${key} = [^;]*;`, 'm');
      const line = `\t\t\t\t${key} = "${value}";`;
      if (pattern.test(blob)) {
        blob = blob.replace(pattern, line);
      } else {
        blob = blob.replace(/(buildSettings = \{\r?\n)/, `$1${line}\n`);
      }
    }
    proj.replace(proj.object(config.objectId), blob);
  }
  proj.save();
}

console.log('[ios-refresh] CarPlay refresh bridge injected; idevice FFI copied and linked.');
