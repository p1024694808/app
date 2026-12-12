// HYPERCAR_INTEGRATION
const fs = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');

const root = path.resolve(__dirname, '../../..');
const version = '0.1.0.682';
const revision = '3f645206fbf56b899699c095d58dd915c2e2c134';
const archiveHash = 'adcd20e2ee0b36514a8b4a59436bb29c96a61f015706f16793b2db6a98f61094';
const upstreamUrl = 'https://github.com/fw867/hypercar';
const entry = 'lib/arm64-v8a/libhypercar_core.so';

function replaceRequired(source, pattern, replacement) {
  const matches = typeof pattern === 'string' ? source.includes(pattern) : source.match(pattern);
  if (!matches) throw new Error(`HyperCar source changed near ${pattern}`);
  return source.replace(pattern, replacement);
}

function integratedManifest(source) {
  let manifest = source.replace(/android:name="\./g, 'android:name="io.github.hypercar.');
  manifest = replaceRequired(manifest, /<application\b[^>]*>/,
    '<application android:name="io.github.hypercar.HyperCarApp">');
  manifest = replaceRequired(manifest, /<activity\s+android:name="io\.github\.hypercar\.ui\.MainActivity"[\s\S]*?<\/activity>/,
    activity => activity.replace('android:exported="true"', 'android:exported="false"')
      .replace('android:launchMode="singleTask"', 'android:launchMode="singleTop" android:theme="@style/Theme.HyperCar"')
      .replace(/\s*<intent-filter>[\s\S]*?<\/intent-filter>/, ''));
  manifest = manifest.replace(/<activity\s+android:name="io\.github\.hypercar\.carui\.CarHomeActivity"[^>]*\/>/, '');
  manifest = manifest.replace(/<receiver\s+android:name="io\.github\.hypercar\.debug\.AmapLinkDebugReceiver"[\s\S]*?<\/receiver>/, '');
  return manifest.replace(/<(activity|service|receiver|provider)\s+android:name="([^\"]+)"/g,
    '<$1 android:name="$2" android:process=":android_interconnect"');
}

function integrateHostNavigation(source) {
  let activity = replaceRequired(source, 'class MainActivity : ComponentActivity() {', `class MainActivity : ComponentActivity() {
    private fun returnToBuick() {
        if (isTaskRoot) {
            packageManager.getLaunchIntentForPackage(packageName)?.let { launcher ->
                startActivity(launcher.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
            }
        }
        finish()
    }
`);
  activity = replaceRequired(activity, '        super.onCreate(savedInstanceState)', `        super.onCreate(savedInstanceState)
        onBackPressedDispatcher.addCallback(this, object : androidx.activity.OnBackPressedCallback(true) {
            override fun handleOnBackPressed() = returnToBuick()
        })`);
  activity = replaceRequired(activity, '                    projectionHomeRequest = projectionHomeRequest.intValue,',
    '                    onReturnToBuick = ::returnToBuick,\n                    projectionHomeRequest = projectionHomeRequest.intValue,');
  activity = replaceRequired(activity, 'private fun MainContent(projectionHomeRequest: Int, onStart: () -> Unit, systemPrompt: SystemDiscoverabilityPrompt) {',
    `private fun MainContent(
    onReturnToBuick: () -> Unit,
    projectionHomeRequest: Int,
    onStart: () -> Unit,
    systemPrompt: SystemDiscoverabilityPrompt,
) {`);
  activity = replaceRequired(activity, 'StatusStrip(link = currentLink)', 'StatusStrip(link = currentLink, onReturnToBuick = onReturnToBuick)');
  activity = replaceRequired(activity, 'private fun StatusStrip(link: LinkState, modifier: Modifier = Modifier) {',
    'private fun StatusStrip(link: LinkState, onReturnToBuick: () -> Unit, modifier: Modifier = Modifier) {');
  const status = activity.indexOf('private fun StatusStrip(');
  const header = replaceRequired(activity.slice(status), /        Box\([\s\S]*?(?=        Text\((?:\n\s*)?text = carAbbreviation)/,
    `        TextButton(onClick = onReturnToBuick) {
            Icon(Icons.AutoMirrored.Rounded.ArrowBack, contentDescription = null, modifier = Modifier.size(18.dp))
            Spacer(Modifier.width(6.dp))
            Text(stringResource(R.string.phone_back_to_buick))
        }
        Spacer(Modifier.weight(1f))
        Box(Modifier.size(8.dp).background(dotColor, CircleShape))
        Spacer(Modifier.width(8.dp))
`)
    .replace('.padding(horizontal = 20.dp, vertical = 10.dp)', '.padding(horizontal = 12.dp)')
    .replace('modifier = Modifier.weight(1f),', 'modifier = Modifier.widthIn(max = 100.dp),');
  return (activity.slice(0, status) + header)
    .replace('import androidx.compose.foundation.layout.width\n', 'import androidx.compose.foundation.layout.width\nimport androidx.compose.foundation.layout.widthIn\n')
    .replace('import androidx.compose.material.icons.Icons\n', 'import androidx.compose.material.icons.Icons\nimport androidx.compose.material.icons.automirrored.rounded.ArrowBack\n')
    .replace('import androidx.compose.ui.text.font.FontFamily\n', '')
    .replace('import androidx.compose.ui.unit.sp\n', '');
}

function integrateSourceSettings(source) {
  let output = replaceRequired(source, '        if (source == "car_ui" && !ShizukuTools.isReady) return\n', '');
  output = replaceRequired(output, 'if (carWithLabel != null) add("carwith" to carWithLabel)',
    'add("carwith" to (carWithLabel ?: "CarWith / Car+"))');
  output = replaceRequired(output, '"car_ui" -> startup.shizukuReady', '"carwith" -> carWithProvider != null');
  output = replaceRequired(output,
    '                    !startup.shizukuReady -> stringResource(R.string.phone_hypercar_authorization_needed)\n', '');
  return replaceRequired(output, '                if (current == "carwith" && carWithProvider == CarWithSourceProvider.Xiaomi) {',
    `                if (!connected && current != "carwith" && carWithProvider == null) {
                    Text(stringResource(R.string.phone_carwith_unavailable),
                        color = TextSecondary, style = MaterialTheme.typography.bodySmall)
                }
                if (current == "carwith" && carWithProvider == CarWithSourceProvider.Xiaomi) {`);
}

function adaptSource(app) {
  function change(relative, transform, sourceSet = 'main') {
    const file = path.join(app, 'src', sourceSet, relative);
    const original = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
    fs.writeFileSync(file, transform(original));
  }

  const kotlin = 'java/io/github/hypercar/';
  change('AndroidManifest.xml', integratedManifest);
  change(kotlin + 'ui/MainActivity.kt', integrateHostNavigation);
  for (const [locale, label] of [['values', 'Back to Buick Control'], ['values-b+zh+Hans', '返回别克 Control']]) {
    change(`res/${locale}/phone_strings.xml`, source => replaceRequired(source, '</resources>',
      `    <string name="phone_back_to_buick">${label}</string>\n</resources>`));
  }
  change(kotlin + 'HyperCarApp.kt', source => source
    .replace('        super.onCreate()', '        super.onCreate()\n        if (!inProjectionProcess()) return')
    .replace('        super.onConfigurationChanged(newConfig)', '        super.onConfigurationChanged(newConfig)\n        if (!inProjectionProcess()) return')
    .replace('        SettingsStore.init(this)', '        SettingsStore.init(this)\n        if (!SettingsStore.carSourceSelected) SettingsStore.carSource = "car_ui"\n        SettingsStore.projectionTarget = io.github.hypercar.settings.ProjectionTarget.CarPlay')
    .replace('    companion object {', '    private fun inProjectionProcess() = getProcessName() == "$packageName:android_interconnect"\n\n    companion object {'));
  change(kotlin + 'settings/SettingsStore.kt', source => replaceRequired(source, /"bmw_id85"\) \?: "bmw_id85"/, '"generic") ?: "generic"'));
  change(kotlin + 'session/StartupReadiness.kt', source => replaceRequired(source, /"car_ui" -> if \(!shizukuReady\) add\([^\n]+\)/, '"car_ui" -> Unit'));
  change(kotlin + 'session/StartupReadinessTest.kt', source => source
    .replace('selfUiAlwaysRequiresRunningGrantedShizuku', 'selfUiStartsWithoutShizuku')
    .replace('assertFalse(ready.copy(shizukuReady = false).manualReady)', 'assertTrue(ready.copy(shizukuReady = false).manualReady)')
    .replace('assertFalse(ready.copy(shizukuReady = false, carWithInstalled = true).automaticReady)',
      'assertTrue(ready.copy(shizukuReady = false, carWithInstalled = false).automaticReady)')
    .replace('assertFalse(oppo.copy(source = "car_ui").manualReady)', 'assertTrue(oppo.copy(source = "car_ui").manualReady)'), 'test');
  change(kotlin + 'session/ConnectionPreflight.kt', source => source.replace(
    'Shizuku 未就绪：连接可走现有降级路径，自绘界面与系统音频需要授权', '车机热点首次接入时可能需要系统确认'));
  change(kotlin + 'ui/screens/SettingsScreen.kt', source => integrateSourceSettings(source)
    .replace(/^[ \t]+SettingsMenuItem\(stringResource\(R.string.phone_projection_apps\)[^\n]+\n[ \t]+showProjectionApps = true\n[ \t]+\}\n[ \t]+HorizontalDivider[^\n]+\n/m, '')
    .replace(/^\s+ShizukuSection\(startup\)$/m, ''));
  change(kotlin + 'ui/screens/HomeScreen.kt', source => source
    .replace(/^[ \t]+CarSourceSection\(startup = startup,[\s\S]*?snapshot.link is io.github.hypercar.core.LinkState.Negotiating\)\n/m, '')
    .replace(/^[ \t]+StatGrid\(\n[\s\S]*?degradedHint = degradedChipHint\(snapshot, startup\),\n[ \t]+\)\n/gm, ''));
  change(kotlin + 'ui/screens/HeadUnitPickerScreen.kt', source => replaceRequired(source,
    /val electricVehicles = if \(searching\)[^\n]*\n\s+else group\?\.electricVehicles\.orEmpty\(\)/,
    'val electricVehicles = emptyList<ElectricVehicleProfile>()'));
  change(kotlin + 'update/UpdateChecker.kt', source => source
    .replace(/fun shouldAutoCheck\(context: Context\): Boolean \{[\s\S]*?\n    \}/, 'fun shouldAutoCheck(context: Context): Boolean = false')
    .replace(/suspend fun check\(context: Context\) \{[\s\S]*?\n    \}/,
      'suspend fun check(context: Context) {\n        _state.value = UpdateUiState.Failed("安卓互联随别克 Control 安卓安装包更新")\n    }'));
  change(kotlin + 'carui/CarHomeScreen.kt', source => source
    .replace(/^[ \t]+val mapProvider = MapApps.selected\(context\)[\s\S]*?\{ enterMap\(\) \}\n/m, '')
    .replace('if (!limits.nonMusicLists || !onHome) Box(', 'if (!onHome) Box(')
    .replaceAll('ShortVideoApps.installed(context)',
      'if (io.github.hypercar.shizuku.ShizukuTools.isReady) ShortVideoApps.installed(context) else emptyList<MusicApps.Entry>()')
    .replace('val shortVideo = ShortVideoApps.isSupported(app.packageName)',
      'val shortVideo = ShortVideoApps.isSupported(app.packageName)\n        if (shortVideo && !io.github.hypercar.shizuku.ShizukuTools.isReady) return')
    .replace(/MapCard\((Modifier[^\n]+), limits.blockMapApp\)/g, 'InterconnectCard($1)')
    .replace(/private fun MapCard\([\s\S]*?(?=\/\*\* Read-only overlay)/,
      `private fun InterconnectCard(modifier: Modifier) {
    Box(modifier.clip(CardShape).background(Color(0xFF1B2637)), contentAlignment = Alignment.Center) {
        Text("安卓互联已连接", color = Color.White, fontSize = 28.sp, fontWeight = FontWeight.Medium)
    }
}

`));
  change(kotlin + 'carui/CarUiCaster.kt', source => {
    let output = replaceRequired(source,
      /        val bind = SpikeShell.connect\(context\)[\s\S]*?(?=        if \(launch == null\))/,
      '        val launch = startPrivateHome(context, c, surface, current)\n');
    output = output
      .replace('return "shell 建屏失败: $created（bind=$bind）"', 'return "自绘首页未能输出首帧"')
      .replace(' | bind=$bind | create=$created | launch=$launch', ' | launch=$launch')
      .replace('    private var privateFallbackTicket = -1L\n', '')
      .replace(/if \(recovery == null && originalService != null &&[\s\S]*?\(privateHomeUnavailable && !sourcePage.map\)\)\)/,
        'if (recovery == null && privateHomeUnavailable && !sourcePage.map)')
      .replace('recovery == null && mainAlive && now >= retryAt', 'recovery == null && now >= retryAt')
      .replace(/                            if \(!ShizukuTools.isReady\) \{[\s\S]*?(?=                            val result = if \(stalledSource\))/, '')
      .replace(/                                    if \(privateHome != null && !keyguardShowing && !sourcePage.map\) \{\n\s+privateFallbackTicket = ticket\n\s+\}\n/, '')
      .replace(/^\s+if \(privateHomeUnavailable\) privateFallbackTicket = ticket\n/m, '\n');
    // Ask the existing encoder for a fresh frame after the receiver brings video back.
    output = replaceRequired(output, '        var followUpFrameAt = 0L',
      '        var followUpFrameAt = 0L\n        var videoWasOnline = false');
    output = replaceRequired(output, '                val online = videoOnline(pipeline, now)',
      `                val online = videoOnline(pipeline, now)
                if (online && !videoWasOnline && running && !privateHomeUnavailable) {
                    requestKeyFrame()
                    log("event=video_resumed request=keyframe")
                }
                videoWasOnline = online`);
    output = replaceRequired(output, /    private suspend fun startHomeDisplay\([\s\S]*?(?=    fun requestKeyFrame\()/,
      `    private suspend fun startPrivateHome(context: Context, encoder: SpikeCaster, surface: android.view.Surface,
                                         current: () -> Boolean): String? {
        encoder.setPushing(false)
        val before = encoder.encodedFrameCount
        val presentation = withContext(Dispatchers.Main.immediate) {
            if (!current()) return@withContext null
            runCatching { CarHomePresentation.open(context.applicationContext, surface, width, height, DPI) }
                .onFailure { HyperCarRepo.log("CARUI: 私有首页启动失败 " + it.message) }
                .getOrNull()?.also { privateHome = it; displayId = it.displayId }
        } ?: return null
        val rendered = awaitProjectionFirstFrame(
            current = { current() && presentation.active },
            drawn = { presentation.hasDrawn },
            encoded = { encoder.encodedFrameCount > before },
        )
        if (!rendered || !current() || !presentation.active) return null
        encoder.setPushing(true)
        encoder.requestSyncFrame()
        return "private Presentation"
    }

`);
    return output;
  });
}

function prepare() {
  const android = path.join(root, 'android');
  const cache = path.join(root, 'dist', 'hypercar-build');
  const checkout = path.join(cache, `source-${revision}`);
  const apk = path.join(cache, `HyperCar-${version}-release.apk`);
  const embedded = path.join(android, 'hypercar');
  const app = path.join(embedded, 'app');
  const run = (binary, args, cwd = root) => execFileSync(binary, args, { cwd, stdio: 'inherit' });

  fs.mkdirSync(cache, { recursive: true });
  if (!fs.existsSync(checkout)) run('git', ['clone', '--depth', '1', '--branch', `v${version}`, `${upstreamUrl}.git`, checkout]);
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: checkout, encoding: 'utf8' }).trim();
  if (head !== revision || execFileSync('git', ['status', '--porcelain'], { cwd: checkout, encoding: 'utf8' }).trim()) {
    throw new Error(`Expected a clean HyperCar checkout at ${revision}`);
  }
  if (!fs.existsSync(apk)) {
    const url = `${upstreamUrl}/releases/download/v${version}/HyperCar-${version}-release.apk`;
    const download = apk + '.download';
    if (process.platform === 'win32') {
      execFileSync('powershell.exe', ['-NoProfile', '-Command',
        'Invoke-WebRequest -UseBasicParsing -Uri $env:BUICK_HYPERCAR_URL -OutFile $env:BUICK_HYPERCAR_APK'], {
        cwd: root, stdio: 'inherit', env: { ...process.env, BUICK_HYPERCAR_URL: url, BUICK_HYPERCAR_APK: download },
      });
    } else {
      run('curl', ['-fL', '--retry', '2', '-o', download, url]);
    }
    fs.renameSync(download, apk);
  }
  const digest = createHash('sha256').update(fs.readFileSync(apk)).digest('hex');
  if (digest !== archiveHash) throw new Error(`HyperCar release checksum mismatch: ${apk}`);

  const src = path.join(checkout, 'app');
  fs.mkdirSync(app, { recursive: true });
  fs.cpSync(path.join(src, 'src'), path.join(app, 'src'), { recursive: true });
  fs.copyFileSync(path.join(src, 'proguard-rules.pro'), path.join(app, 'proguard-rules.pro'));
  fs.copyFileSync(path.join(checkout, 'LICENSE'), path.join(app, 'src/main/assets/HYPERCAR-LICENSE.txt'));
  const jni = path.join(app, 'src/main/jniLibs');
  fs.mkdirSync(path.join(jni, 'arm64-v8a'), { recursive: true });
  const jar = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'jar') : 'jar';
  run(jar, ['xf', apk, entry], jni);
  fs.copyFileSync(path.join(jni, entry), path.join(jni, 'arm64-v8a/libhypercar_core.so'));
  fs.unlinkSync(path.join(jni, entry));
  adaptSource(app);

  const originalBuild = fs.readFileSync(path.join(src, 'build.gradle.kts'), 'utf8');
  const dependencies = originalBuild.slice(originalBuild.indexOf('\ndependencies {'));
  if (!dependencies.includes('implementation(composeBom)')) throw new Error('HyperCar Gradle dependencies were not found');
  const build = fs.readFileSync(path.join(__dirname, 'library.gradle.kts'), 'utf8');
  fs.writeFileSync(path.join(app, 'build.gradle.kts'), build + dependencies);
  console.log(`HyperCar ${version} prepared.`);
  if (process.argv.includes('--prepare-only')) return;

  const java = process.env.JAVA_HOME ? path.join(process.env.JAVA_HOME, 'bin', 'java') : 'java';
  const wrapper = path.join(checkout, 'gradle', 'wrapper', 'gradle-wrapper.jar');
  const gradleArgs = ['-p', android, '-PbuickHyperCar', ':app:assembleDebug', '--console=plain'];
  if (process.platform === 'win32') gradleArgs.push('--no-watch-fs', '--max-workers=2');
  run(java, ['-classpath', wrapper, 'org.gradle.wrapper.GradleWrapperMain', ...gradleArgs]);
  const artifact = path.join(root, 'dist', 'BuickControl-AndroidInterconnect-debug.apk');
  fs.copyFileSync(path.join(android, 'app/build/outputs/apk/debug/app-debug.apk'), artifact);
  console.log(artifact);
}

if (require.main === module) prepare();
module.exports = { integratedManifest, integrateHostNavigation, integrateSourceSettings };
