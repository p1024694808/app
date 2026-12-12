const fs = require('node:fs');
const path = require('node:path');

const appDir = path.resolve(process.argv[2] || path.join(__dirname, '..', 'ios', 'App', 'App'));
const delegate = path.join(appDir, 'AppDelegate.swift');
const storyboard = path.join(appDir, 'Base.lproj', 'Main.storyboard');
const nativeSource = fs.readFileSync(path.join(__dirname, 'MapNavigation.swift'), 'utf8');
const marker = '// Buick native map navigation';
const existingDelegate = fs.readFileSync(delegate, 'utf8');
const existingStoryboard = fs.readFileSync(storyboard, 'utf8');
const bridgeController = /customClass="CAPBridgeViewController"(?:\s+customModule="Capacitor")?/;
if (!existingStoryboard.includes('customClass="MapNavigationViewController"') && !bridgeController.test(existingStoryboard)) {
    throw new Error('Could not locate the Capacitor bridge in the iOS storyboard');
}
fs.writeFileSync(delegate, existingDelegate.split(marker)[0].trimEnd() + '\n\n' + marker + '\n' + nativeSource);
fs.writeFileSync(storyboard, existingStoryboard.replace(bridgeController, 'customClass="MapNavigationViewController" customModule="App"'));

