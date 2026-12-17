const fs = require('node:fs');
const path = require('node:path');
const plist = require('plist');
const { appId } = require('../capacitor.config.json');

const appDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'ios', 'App', 'App'));
const projectDir = path.dirname(appDir);
const projectFile = path.join(projectDir, 'App.xcodeproj', 'project.pbxproj');
const widgetDir = path.join(projectDir, 'VehicleWidget');
const sourceDir = path.join(__dirname, 'widget');
const groupId = process.env.BUICK_WIDGET_APP_GROUP || 'group.' + appId + '.widget';
if (!/^group\.[A-Za-z0-9.-]+$/.test(groupId)) throw new Error('Invalid BUICK_WIDGET_APP_GROUP');

const targetName = 'VehicleWidget';
const id = {
  target: 'B01C00100000000000000001', product: 'B01C00100000000000000002',
  group: 'B01C00100000000000000003', source: 'B01C00100000000000000004',
  snapshot: 'B01C00100000000000000005', sourceBuild: 'B01C00100000000000000006',
  snapshotBuild: 'B01C00100000000000000007', sources: 'B01C00100000000000000008',
  frameworks: 'B01C00100000000000000009', resources: 'B01C0010000000000000000A',
  configurations: 'B01C0010000000000000000B', debug: 'B01C0010000000000000000C',
  release: 'B01C0010000000000000000D', embed: 'B01C0010000000000000000E',
  embedBuild: 'B01C0010000000000000000F', proxy: 'B01C00100000000000000010',
  dependency: 'B01C00100000000000000011', widgetKit: 'B01C00100000000000000012',
  swiftUI: 'B01C00100000000000000013', widgetKitBuild: 'B01C00100000000000000014',
  swiftUIBuild: 'B01C00100000000000000015',
  icons: 'B01C00100000000000000016', iconsBuild: 'B01C00100000000000000017',
};

let project = fs.readFileSync(projectFile, 'utf8');
const infoPath = path.join(appDir, 'Info.plist');
const hostInfo = plist.parse(fs.readFileSync(infoPath, 'utf8'));
const delegatePath = path.join(appDir, 'AppDelegate.swift');
const delegate = fs.readFileSync(delegatePath, 'utf8');
const marker = '// Buick vehicle widget bridge';
if (!delegate.includes('registerPluginInstance(VehicleWidgetPlugin())')) {
  throw new Error('Run the Capacitor native bridge setup before preparing the widget');
}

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

const groups = new Set();
for (const config of hostConfigs) {
  const content = object(config.objectId);
  const existing = field(content, 'CODE_SIGN_ENTITLEMENTS');
  config.entitlements = existing || 'App/BuickWidget.entitlements';
  config.version = /^\d/.test(hostInfo.CFBundleShortVersionString) ? hostInfo.CFBundleShortVersionString
    : field(content, 'MARKETING_VERSION') || '1.0';
  config.build = /^\d/.test(hostInfo.CFBundleVersion) ? hostInfo.CFBundleVersion
    : field(content, 'CURRENT_PROJECT_VERSION') || '1';
  config.team = field(content, 'DEVELOPMENT_TEAM');
  if (!existing) project = project.replace(content, content.replace(
    '\n\t\t\tbuildSettings = {', '\n\t\t\tbuildSettings = {\n\t\t\t\tCODE_SIGN_ENTITLEMENTS = ' + config.entitlements + ';'
  ));
  groups.add(config.entitlements);
}

if (!project.includes(id.target)) {
  const projectObject = object(projectId);
  appendList(field(projectObject, 'mainGroup'), 'children', id.group + ' /* VehicleWidget */');
  appendList(field(projectObject, 'productRefGroup'), 'children', id.product + ' /* VehicleWidget.appex */');
  appendList(projectId, 'targets', id.target + ' /* VehicleWidget */');
  appendList(hostId, 'buildPhases', id.embed + ' /* Embed Widget Extension */');
  appendList(hostId, 'dependencies', id.dependency + ' /* PBXTargetDependency */');

  addSection('PBXFileReference', [
    '\t\t' + id.product + ' /* VehicleWidget.appex */ = {isa = PBXFileReference; explicitFileType = "wrapper.app-extension"; includeInIndex = 0; path = VehicleWidget.appex; sourceTree = BUILT_PRODUCTS_DIR; };',
    '\t\t' + id.source + ' = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = VehicleWidget.swift; sourceTree = "<group>"; };',
    '\t\t' + id.snapshot + ' = {isa = PBXFileReference; lastKnownFileType = sourcecode.swift; path = VehicleWidgetSnapshot.swift; sourceTree = "<group>"; };',
    '\t\t' + id.widgetKit + ' = {isa = PBXFileReference; lastKnownFileType = wrapper.framework; name = WidgetKit.framework; path = System/Library/Frameworks/WidgetKit.framework; sourceTree = SDKROOT; };',
    '\t\t' + id.swiftUI + ' = {isa = PBXFileReference; lastKnownFileType = wrapper.framework; name = SwiftUI.framework; path = System/Library/Frameworks/SwiftUI.framework; sourceTree = SDKROOT; };',
  ].join('\n'));
  addSection('PBXBuildFile', [
    '\t\t' + id.sourceBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.source + '; };',
    '\t\t' + id.snapshotBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.snapshot + '; };',
    '\t\t' + id.widgetKitBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.widgetKit + '; };',
    '\t\t' + id.swiftUIBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.swiftUI + '; };',
    '\t\t' + id.embedBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.product + '; settings = {ATTRIBUTES = (RemoveHeadersOnCopy, ); }; };',
  ].join('\n'));
  addSection('PBXGroup', '\t\t' + id.group + ' = {isa = PBXGroup; children = (' + id.source + ', ' + id.snapshot + ', ' + id.widgetKit + ', ' + id.swiftUI + ', ); path = VehicleWidget; sourceTree = "<group>"; };');
  for (const [phase, phaseId, files] of [
    ['PBXSourcesBuildPhase', id.sources, id.sourceBuild + ', ' + id.snapshotBuild + ', '],
    ['PBXFrameworksBuildPhase', id.frameworks, id.widgetKitBuild + ', ' + id.swiftUIBuild + ', '],
    ['PBXResourcesBuildPhase', id.resources, ''],
  ]) {
    addSection(phase, '\t\t' + phaseId + ' = {isa = ' + phase + '; buildActionMask = 2147483647; files = (' + files + '); runOnlyForDeploymentPostprocessing = 0; };');
  }
  addSection('PBXCopyFilesBuildPhase', '\t\t' + id.embed + ' = {isa = PBXCopyFilesBuildPhase; buildActionMask = 2147483647; dstPath = ""; dstSubfolderSpec = 13; files = (' + id.embedBuild + ', ); name = "Embed Widget Extension"; runOnlyForDeploymentPostprocessing = 0; };');
  addSection('PBXContainerItemProxy', '\t\t' + id.proxy + ' = {isa = PBXContainerItemProxy; containerPortal = ' + projectId + '; proxyType = 1; remoteGlobalIDString = ' + id.target + '; remoteInfo = VehicleWidget; };');
  addSection('PBXTargetDependency', '\t\t' + id.dependency + ' = {isa = PBXTargetDependency; target = ' + id.target + '; targetProxy = ' + id.proxy + '; };');
  addSection('PBXNativeTarget', '\t\t' + id.target + ' /* VehicleWidget */ = {isa = PBXNativeTarget; buildConfigurationList = ' + id.configurations + '; buildPhases = (' + id.sources + ', ' + id.frameworks + ', ' + id.resources + ', ); buildRules = (); dependencies = (); name = VehicleWidget; productName = VehicleWidget; productReference = ' + id.product + '; productType = "com.apple.product-type.app-extension"; };');
  addSection('XCConfigurationList', '\t\t' + id.configurations + ' = {isa = XCConfigurationList; buildConfigurations = (' + id.debug + ', ' + id.release + ', ); defaultConfigurationIsVisible = 0; defaultConfigurationName = Release; };');
}

if (!project.includes(id.iconsBuild + ' =')) {
  addSection('PBXFileReference', '\t\t' + id.icons + ' = {isa = PBXFileReference; lastKnownFileType = folder.assetcatalog; path = ControlIcons.xcassets; sourceTree = "<group>"; };');
  addSection('PBXBuildFile', '\t\t' + id.iconsBuild + ' = {isa = PBXBuildFile; fileRef = ' + id.icons + '; };');
  project = project.replace(new RegExp('(' + id.group + ' = [^\n]+children = \\()'), '$1' + id.icons + ', ');
  project = project.replace(new RegExp('(' + id.resources + ' = [^\n]+files = \\()'), '$1' + id.iconsBuild + ', ');
}

for (const config of hostConfigs) {
  const targetConfig = config.name === 'Debug' ? id.debug : id.release;
  const settings = {
    APPLICATION_EXTENSION_API_ONLY: 'YES',
    SWIFT_ACTIVE_COMPILATION_CONDITIONS: 'BUICK_WIDGET_EXTENSION',
    CODE_SIGN_ENTITLEMENTS: 'VehicleWidget/VehicleWidget.entitlements',
    CURRENT_PROJECT_VERSION: config.build,
    INFOPLIST_FILE: 'VehicleWidget/Info.plist',
    IPHONEOS_DEPLOYMENT_TARGET: '15.0',
    LD_RUNPATH_SEARCH_PATHS: '("$(inherited)", "@executable_path/Frameworks", "@executable_path/../../Frameworks", )',
    MARKETING_VERSION: config.version,
    PRODUCT_BUNDLE_IDENTIFIER: appId + '.VehicleWidget',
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

function addEntitlement(filename) {
  const data = fs.existsSync(filename) ? plist.parse(fs.readFileSync(filename, 'utf8')) : {};
  const key = 'com.apple.security.application-groups';
  const previous = hostInfo.BuickWidgetAppGroup;
  data[key] = [...new Set([...(data[key] || []).filter(value => value !== previous), groupId])];
  writePlist(filename, data);
}

fs.mkdirSync(widgetDir, { recursive: true });
const catalog = path.join(widgetDir, 'ControlIcons.xcassets');
const homePage = fs.readFileSync(path.join(__dirname, '../www/index.html'), 'utf8');
const iconInfo = { author: 'xcode', version: 1 };
fs.mkdirSync(catalog, { recursive: true });
fs.writeFileSync(path.join(catalog, 'Contents.json'), JSON.stringify({ info: iconInfo }));
const fallback = path.join(catalog, 'BuickFallback.imageset');
fs.mkdirSync(fallback, { recursive: true });
fs.copyFileSync(path.join(sourceDir, 'BuickFallback.png'), path.join(fallback, 'BuickFallback.png'));
fs.writeFileSync(path.join(fallback, 'Contents.json'), JSON.stringify({
  images: [{ filename: 'BuickFallback.png', idiom: 'universal', scale: '3x' }], info: iconInfo,
}));
const customControlIcons = {
  unlock: `<svg width="24" height="24" viewBox="0 0 24 24" fill="none">
    <path d="M8 10V6.8a4 4 0 0 1 7.7-1.5" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"/>
    <rect x="4.5" y="10" width="15" height="10.5" rx="2.8" fill="currentColor" fill-opacity="0.88"/>
    <circle cx="12" cy="14.8" r="1.35" fill="#101520"/>
    <rect x="11.35" y="15.4" width="1.3" height="2.6" rx="0.6" fill="#101520"/>
  </svg>`,
};
for (const [action, button] of Object.entries({
  unlock: null, lock: 'Lock', windows: 'Win', trunk: 'Trunk', start: 'Start', find: 'Horn',
})) {
  const icon = customControlIcons[action] || homePage.match(new RegExp('id="quick' + button + 'Btn">[\\s\\S]*?(<svg[\\s\\S]*?</svg>)'))?.[1];
  if (!icon) throw new Error('Missing home control icon: ' + action);
  for (const [theme, color, cutout] of [
    ['light', '#172a43', '#e4eefb'],
    ['dark', '#f4f7fe', '#172a43'],
    ['night', '#86e7c2', '#102423'],
  ]) {
    const name = 'control-' + action + '-' + theme;
    const folder = path.join(catalog, name + '.imageset');
    fs.mkdirSync(folder, { recursive: true });
    fs.writeFileSync(path.join(folder, name + '.svg'), icon.replace('<svg ', '<svg xmlns="http://www.w3.org/2000/svg" ')
      .replace(/width="\d+" height="\d+"/, 'width="24" height="24"')
      .replaceAll('currentColor', color).replaceAll('#101520', cutout));
    fs.writeFileSync(path.join(folder, 'Contents.json'), JSON.stringify({
      images: [{ filename: name + '.svg', idiom: 'universal' }],
      info: iconInfo,
      properties: { 'preserves-vector-representation': true },
    }));
  }
}
for (const file of ['VehicleWidget.swift', 'VehicleWidgetSnapshot.swift']) {
  fs.copyFileSync(path.join(sourceDir, file), path.join(widgetDir, file));
}
delete hostInfo.BuickWidgetBootstrap;
writePlist(path.join(widgetDir, 'Info.plist'), {
  CFBundleDisplayName: '别克车况', CFBundleExecutable: '$(EXECUTABLE_NAME)',
  CFBundleIdentifier: '$(PRODUCT_BUNDLE_IDENTIFIER)', CFBundleInfoDictionaryVersion: '6.0',
  CFBundleName: '$(PRODUCT_NAME)', CFBundlePackageType: 'XPC!',
  CFBundleShortVersionString: '$(MARKETING_VERSION)', CFBundleVersion: '$(CURRENT_PROJECT_VERSION)',
  BuickWidgetAppGroup: groupId, NSExtension: { NSExtensionPointIdentifier: 'com.apple.widgetkit-extension' },
});
addEntitlement(path.join(widgetDir, 'VehicleWidget.entitlements'));
for (const file of groups) addEntitlement(path.resolve(projectDir, file));

hostInfo.BuickWidgetAppGroup = groupId;
hostInfo.CFBundleURLTypes ??= [];
if (!hostInfo.CFBundleURLTypes.some(type => type.CFBundleURLSchemes?.includes('buickcontrol'))) {
  hostInfo.CFBundleURLTypes.push({ CFBundleURLName: appId, CFBundleURLSchemes: ['buickcontrol'] });
}
writePlist(infoPath, hostInfo);
const bridgeFiles = ['VehicleWidgetSnapshot.swift', 'VehicleWidgetBridge.swift'];
const openURL = '        return ApplicationDelegateProxy.shared.application(app, open: url, options: options)';
const intercept = '        if VehicleWidgetPlugin.receive(url) { return true }';
let appDelegate = delegate.split(marker)[0].trimEnd();
if (!appDelegate.includes(intercept)) {
  if (!appDelegate.includes(openURL)) throw new Error('Could not locate the iOS URL handler');
  appDelegate = appDelegate.replace(openURL, intercept + '\n' + openURL);
}
fs.writeFileSync(delegatePath, appDelegate + '\n\n' + marker + '\n' +
  bridgeFiles.map(file => fs.readFileSync(path.join(sourceDir, file), 'utf8')).join('\n'));
fs.writeFileSync(projectFile, project);
console.log('WidgetKit target and shared App Group prepared.');
