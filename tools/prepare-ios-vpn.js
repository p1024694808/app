const fs = require('node:fs');
const path = require('node:path');
const plist = require('plist');
const { appId } = require('../capacitor.config.json');

// 在 Capacitor 生成的 iOS 工程里追加一个 Packet Tunnel 扩展（CaptureVPN.appex），
// 并把 Network Extension 权限写进 App 与扩展的 entitlements。
const appDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'ios', 'App', 'App'));
const projectDir = path.dirname(appDir);
const projectFile = path.join(projectDir, 'App.xcodeproj', 'project.pbxproj');
const vpnDir = path.join(projectDir, 'CaptureVPN');
const sourceDir = path.join(__dirname, 'ios-vpn');
const assetDir = path.join(sourceDir, 'assets');
const assetFiles = ['ca.crt', 'ca.der', 'leaf.p12'];

const targetName = 'CaptureVPN';
const id = {
  target: 'B02C00100000000000000001', product: 'B02C00100000000000000002',
  group: 'B02C00100000000000000003', source: 'B02C00100000000000000004',
  sourceBuild: 'B02C00100000000000000005', sources: 'B02C00100000000000000006',
  frameworks: 'B02C00100000000000000007', resources: 'B02C00100000000000000008',
  configurations: 'B02C00100000000000000009', debug: 'B02C0010000000000000000A',
  release: 'B02C0010000000000000000B', embed: 'B02C0010000000000000000C',
  embedBuild: 'B02C0010000000000000000D', proxy: 'B02C0010000000000000000E',
  dependency: 'B02C0010000000000000000F',
  caRef: 'B02C00100000000000000010', caBuild: 'B02C00100000000000000011',
  caDerRef: 'B02C00100000000000000012', caDerBuild: 'B02C00100000000000000013',
  p12Ref: 'B02C00100000000000000014', p12Build: 'B02C00100000000000000015',
};

let project = fs.readFileSync(projectFile, 'utf8');

function object(objectId) {
  const pattern = new RegExp('^\\t\\t' + objectId + '(?: /\\*.*?\\*/)? = \\{\\n[\\s\\S]*?^\\t\\t\\};', 'm');
  const match = project.match(pattern);
  if (!match) throw new Error('Missing Xcode project object ' + objectId);
  return match[0];
}
function field(blob, name) {
  const found = blob.match(new RegExp('^\\s*' + name + ' = ([^;]+);', 'm'));
  return found?.[1].split(' /*')[0].replace(/^"|"$/g, '');
}
function appendList(objectId, name, value) {
  const before = object(objectId);
  const anchor = '\n\t\t\t' + name + ' = (';
  if (!before.includes(anchor)) throw new Error('Missing Xcode list ' + name);
  const close = before.indexOf('\n\t\t\t);', before.indexOf(anchor));
  if (close < 0) throw new Error('Unclosed Xcode list ' + name);
  const updated = before.slice(0, close) + '\n\t\t\t\t' + value + ',' + before.slice(close);
  project = project.replace(before, updated);
}
function addSection(name, entries) {
  const end = '/* End ' + name + ' section */';
  if (project.includes(end)) {
    project = project.replace(end, entries + '\n' + end);
  } else {
    const anchor = '/* Begin PBXFileReference section */';
    project = project.replace(anchor, '/* Begin ' + name + ' section */\n' + entries + '\n/* End ' + name + ' section */\n\n' + anchor);
  }
}

const hostId = project.match(/^\t\t([A-F0-9]{24}) \/\* App \*\/ = {\n\t\t\tisa = PBXNativeTarget;/m)?.[1];
const projectId = field(project, 'rootObject');
if (!hostId || !projectId) throw new Error('Missing Capacitor App target');
const configList = object(field(object(hostId), 'buildConfigurationList'));
const hostConfigs = [...configList.matchAll(/^\s*([A-F0-9]{24}) \/\* (Debug|Release) \*\/,/gm)]
  .map(match => ({ objectId: match[1], name: match[2] }));
if (hostConfigs.length !== 2) throw new Error('Expected Debug and Release App configurations');

const infoPath = path.join(appDir, 'Info.plist');
const hostInfo = plist.parse(fs.readFileSync(infoPath, 'utf8'));
const groupId = hostInfo.BuickWidgetAppGroup || process.env.BUICK_WIDGET_APP_GROUP || ('group.' + appId + '.widget');

const hostEntitlements = new Set();
for (const config of hostConfigs) {
  const content = object(config.objectId);
  const existing = field(content, 'CODE_SIGN_ENTITLEMENTS');
  if (existing) hostEntitlements.add(existing);
  config.version = /^\d/.test(hostInfo.CFBundleShortVersionString) ? hostInfo.CFBundleShortVersionString
    : field(content, 'MARKETING_VERSION') || '1.0';
  config.build = /^\d/.test(hostInfo.CFBundleVersion) ? hostInfo.CFBundleVersion
    : field(content, 'CURRENT_PROJECT_VERSION') || '1';
  config.team = field(content, 'DEVELOPMENT_TEAM');
}

if (!project.includes(id.target)) {
  const projectObject = object(projectId);
  appendList(field(projectObject, 'mainGroup'), 'children', id.group + ' /* CaptureVPN */');
  appendList(field(projectObject, 'productRefGroup'), 'children', id.product + ' /* CaptureVPN.appex */');
  appendList(projectId, 'targets', id.target + ' /* CaptureVPN */');
  appendList(hostId, 'buildPhases', id.embed + ' /* Embed VPN Extension */');
  appendList(hostId, 'dependencies', id.dependency + ' /* PBXTargetDependency */');

  addSection('PBXFileReference', [
    '\t\t' + id.product + ' /* CaptureVPN.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = CaptureVPN.appex; sourceTree = BUILT_PRODUCTS_DIR; };',
    '\t\t' + id.source + ' = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = PacketTunnelProvider.swift; sourceTree = "<group>"; };',
    '\t\t' + id.caRef + ' = {isa = PBXFileReference; lastKnownFileType = file; path = ca.crt; sourceTree = "<group>"; };',
    '\t\t' + id.caDerRef + ' = {isa = PBXFileReference; lastKnownFileType = file; path = ca.der; sourceTree = "<group>"; };',
    '\t\t' + id.p12Ref + ' = {isa = PBXFileReference; lastKnownFileType = file; path = leaf.p12; sourceTree = "<group>"; };',
  ].join('\n'));
  addSection('PBXBuildFile', [
    '\t\t' + id.sourceBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.source + '; };',
    '\t\t' + id.embedBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.product + '; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };',
    '\t\t' + id.caBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.caRef + '; };',
    '\t\t' + id.caDerBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.caDerRef + '; };',
    '\t\t' + id.p12Build + ' = {isa = PBXBuildFile; fileRef = ' + id.p12Ref + '; };',
  ].join('\n'));
  addSection('PBXGroup', '\t\t' + id.group + ' = {isa = PBXGroup; children = (' + id.source + ', ' + id.caRef + ', ' + id.caDerRef + ', ' + id.p12Ref + ', ); path = CaptureVPN; sourceTree = "<group>"; };');
  addSection('PBXSourcesBuildPhase', '\t\t' + id.sources + ' = {isa = PBXSourcesBuildPhase; buildActionMask = 2147483647; files = (' + id.sourceBuild + ', ); runOnlyForDeploymentPostprocessing = 0; };');
  addSection('PBXFrameworksBuildPhase', '\t\t' + id.frameworks + ' = {isa = PBXFrameworksBuildPhase; buildActionMask = 2147483647; files = (); runOnlyForDeploymentPostprocessing = 0; };');
  addSection('PBXResourcesBuildPhase', '\t\t' + id.resources + ' = {isa = PBXResourcesBuildPhase; buildActionMask = 2147483647; files = (' + id.caBuild + ', ' + id.caDerBuild + ', ' + id.p12Build + ', ); runOnlyForDeploymentPostprocessing = 0; };');
  addSection('PBXCopyFilesBuildPhase', '\t\t' + id.embed + ' = {isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = ""; dstSubfolderSpec = 13; files = (' + id.embedBuild + ', ); name = "Embed VPN Extension"; runOnlyForDeploymentPostprocessing = 0; };');
  addSection('PBXContainerItemProxy', '\t\t' + id.proxy + ' = {isa = PBXContainerItemProxy; containerPortal = ' + projectId + '; proxyType = 1; remoteGlobalIDString = ' + id.target + '; remoteInfo = CaptureVPN; };');
  addSection('PBXTargetDependency', '\t\t' + id.dependency + ' = {isa = PBXTargetDependency; target = ' + id.target + '; targetProxy = ' + id.proxy + '; };');
  addSection('PBXNativeTarget', '\t\t' + id.target + ' /* CaptureVPN */ = {isa = PBXNativeTarget; buildConfigurationList = ' + id.configurations + '; buildPhases = (' + id.sources + ', ' + id.frameworks + ', ' + id.resources + ', ); buildRules = (); dependencies = (); name = CaptureVPN; productName = CaptureVPN; productReference = ' + id.product + '; productType = "com.apple.product-type.app-extension"; };');
  addSection('XCConfigurationList', '\t\t' + id.configurations + ' = {isa = XCConfigurationList; buildConfigurations = (' + id.debug + ', ' + id.release + ', ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };');
}

for (const config of hostConfigs) {
  const targetConfig = config.name === 'Debug' ? id.debug : id.release;
  const settings = {
    APPLICATION_EXTENSION_API_ONLY: 'YES',
    CODE_SIGN_ENTITLEMENTS: 'CaptureVPN/CaptureVPN.entitlements',
    CURRENT_PROJECT_VERSION: config.build,
    GENERATE_INFOPLIST_FILE: 'NO',
    INFOPLIST_FILE: 'CaptureVPN/Info.plist',
    IPHONEOS_DEPLOYMENT_TARGET: '15.0',
    LD_RUNPATH_SEARCH_PATHS: '("$(inherited)", "@executable_path/Frameworks", "@executable_path/../../Frameworks", )',
    MARKETING_VERSION: config.version,
    PRODUCT_BUNDLE_IDENTIFIER: appId + '.CaptureVPN',
    PRODUCT_NAME: targetName,
    SDKROOT: 'iphoneos',
    SKIP_INSTALL: 'YES',
    SWIFT_VERSION: '5.0',
    TARGETED_DEVICE_FAMILY: '"1,2"',
  };
  if (config.team) settings.DEVELOPMENT_TEAM = config.team;
  const entry = '\t\t' + targetConfig + ' = {\n\t\t\tisa = XCBuildConfiguration;\n\t\t\tbuildSettings = {\n' +
    Object.entries(settings).map(([key, value]) => '\t\t\t\t' + key + ' = ' + value + ';').join('\n') +
    '\n\t\t\t};\n\t\t\tname = ' + config.name + ';\n\t\t};';
  if (project.includes(targetConfig + ' = {')) project = project.replace(object(targetConfig), entry);
  else addSection('XCBuildConfiguration', entry);
}

function writePlist(filename, data) {
  fs.writeFileSync(filename, plist.build(data) + '\n');
}
function readPlist(filename) {
  return fs.existsSync(filename) ? plist.parse(fs.readFileSync(filename, 'utf8')) : {};
}
function addNetworkExtensionEntitlement(filename) {
  const data = readPlist(filename);
  const key = 'com.apple.developer.networking.networkextension';
  data[key] = [...new Set([...(Array.isArray(data[key]) ? data[key] : []), 'packet-tunnel-provider'])];
  const groupKey = 'com.apple.security.application-groups';
  data[groupKey] = [...new Set([...(Array.isArray(data[groupKey]) ? data[groupKey] : []), groupId])];
  writePlist(filename, data);
}

fs.mkdirSync(vpnDir, { recursive: true });
fs.copyFileSync(path.join(sourceDir, 'PacketTunnelProvider.swift'), path.join(vpnDir, 'PacketTunnelProvider.swift'));
for (const file of assetFiles) fs.copyFileSync(path.join(assetDir, file), path.join(vpnDir, file));
writePlist(path.join(vpnDir, 'Info.plist'), {
  CFBundleDisplayName: '抓包服务',
  CFBundleExecutable: '$(EXECUTABLE_NAME)',
  CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)',
  CFBundleInfoDictionaryVersion: '6.0',
  CFBundleName: '$(PRODUCT_NAME)',
  CFBundlePackageType: 'XPC!',
  CFBundleShortVersionString: '$(MARKETING_VERSION)',
  CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
  BuickWidgetAppGroup: groupId,
  NSExtension: {
    NSExtensionPointIdentifier: 'com.apple.networkextension.packet-tunnel',
    NSExtensionPrincipalClass: '$(PRODUCT_MODULE_NAME).PacketTunnelProvider',
  },
});
addNetworkExtensionEntitlement(path.join(vpnDir, 'CaptureVPN.entitlements'));
for (const rel of hostEntitlements) addNetworkExtensionEntitlement(path.resolve(projectDir, rel));

fs.writeFileSync(projectFile, project);
console.log('[ios-vpn] CaptureVPN target prepared.');