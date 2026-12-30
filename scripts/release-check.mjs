// Read-only. No keystore, provisioning API, store, account or device access.
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const appId = 'com.allenwang.lianji';
const previewCert = 'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c';
const json = file => JSON.parse(readFileSync(file, 'utf8'));
const check = (condition, message) => { if (!condition) throw new Error(message); };
const cleanFingerprint = value => (value || '').replace(/:/g, '').toLowerCase();
const validVersionCode = code => Number.isSafeInteger(code) && code > 0;
/** @param {unknown} value */
const hasText = value => typeof value === 'string' && value.trim().length > 0;
/** @param {{id?: unknown, version?: unknown, code?: unknown} | null | undefined} apk */
const validApkMetadata = apk => apk != null && hasText(apk.id) && hasText(apk.version) && validVersionCode(apk.code);

export function checkConfig(mode, env, app, pkg, lock) {
  check(['preview', 'upgrade', 'android-store', 'ios-store'].includes(mode), '请选择 preview、upgrade、android-store 或 ios-store。');
  const versions = [app?.version, pkg?.version, lock?.version, lock?.packages?.['']?.version];
  check(versions.every(hasText), '应用、依赖清单或锁文件缺少有效版本号。');
  check(versions.every(version => version === app.version), '应用、依赖清单和锁文件的版本不一致。');
  check(app.ios?.bundleIdentifier === appId && app.android?.package === appId, '应用标识与已有版本不符。');
  check(Number.isSafeInteger(app.android.versionCode) && /^\d+$/.test(app.ios.buildNumber),
    '缺少有效的 Android 或 iOS 构建号。');
  check(app.android.versionCode > 28 && Number(app.ios.buildNumber) > 28, '构建号未高于 3.8。');
  const purchases = pkg.dependencies?.['react-native-purchases'];
  check(hasText(purchases) && purchases === lock.packages['node_modules/react-native-purchases']?.version,
    '商店 SDK 没有锁定到精确版本。');
  const enabled = env.EXPO_PUBLIC_TRAIL_STORE_ENABLED;
  if (!mode.endsWith('-store')) {
    check(!enabled || enabled === '0', '预览或覆盖升级时请关闭商店。');
    return;
  }
  check(enabled === '1', '商店构建缺少明确的启用开关。');
  const ios = mode === 'ios-store';
  const key = ios ? env.EXPO_PUBLIC_TRAIL_RC_IOS_KEY : env.EXPO_PUBLIC_TRAIL_RC_ANDROID_KEY;
  check((ios ? /^appl_[A-Za-z0-9]{8,}$/ : /^goog_[A-Za-z0-9]{8,}$/).test(key || ''), '缺少对应商店的公开 SDK Key 或格式错误。');
  check(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(env.EXPO_PUBLIC_TRAIL_LIFETIME_ID ?? 'lianji_pro_lifetime'), '商品 ID 为空或格式错误。');
}

function command(name, args) {
  try { return execFileSync(name, args, { encoding:'utf8', stdio:['ignore','pipe','pipe'] }); }
  catch { throw new Error(name + ' 校验失败，请检查工具、路径与签名。'); }
}

function apk(file) {
  const path = resolve(file);
  const signature = command('apksigner', ['verify','--print-certs',path]);
  const certs = [...signature.matchAll(/^Signer #\d+ certificate SHA-256 digest: ([a-f0-9]{64})$/gmi)];
  check(certs.length === 1, '仅支持一张签名证书的 APK。');
  const manifest = command('aapt', ['dump','badging',path]);
  return { ...parseAndroidManifest(manifest), cert:cleanFingerprint(certs[0][1]),
    debug:/certificate DN:.*CN=Android Debug/i.test(signature) };
}

/** @param {string} manifest */
export function parseAndroidManifest(manifest) {
  const match = /^package: name='([^']+)' versionCode='(\d+)' versionName='([^']+)'/m.exec(manifest);
  check(match && !manifest.includes('application-debuggable'), 'Android 清单无效或应用允许调试。');
  return { id:match[1], code:Number(match[2]), version:match[3],
    billing:/^uses-permission:[ \t]+name='com\.android\.vending\.BILLING'(?=\s|$)/m.test(manifest) };
}

export function checkAndroid(app, candidate, previous, expected) {
  check(validApkMetadata(candidate), '新 APK 缺少有效的包名、版本名或构建号。');
  check(candidate.id === appId && candidate.code === app?.android?.versionCode && candidate.version === app.version,
    '新 APK 标识、版本名或构建号与源码不一致。');
  check(candidate.cert, '新 APK 缺少签名指纹。');
  if (previous) {
    check(validApkMetadata(previous) && previous.cert,
      '不可直接覆盖升级，旧 APK 缺少有效的包名、版本名、构建号或签名指纹。不要卸载旧版。');
    check(previous.id === candidate.id && previous.cert === candidate.cert && previous.code < candidate.code,
      '不可直接覆盖升级，请检查包名、同签名及递增构建号。不要卸载旧版。');
    check(candidate.cert === previewCert, '预览包未使用 3.0 以来的模板证书。');
  } else {
    check(candidate.billing, '未声明 Play Billing 权限。');
    check(!candidate.debug && candidate.cert !== previewCert && candidate.cert === cleanFingerprint(expected),
      '商店包须匹配独立指定的应用签名指纹，不能使用模板或调试证书。');
  }
}

function checkIOS(app, directory, expectedTeam) {
  const bundle = resolve(directory);
  check(/^[A-Z0-9]{10}$/.test(expectedTeam || ''), '请设置期望的 Apple 团队标识。');
  command('codesign', ['--verify','--deep','--strict',bundle]);
  const info = JSON.parse(command('plutil', ['-convert','json','-o','-',join(bundle,'Info.plist')]));
  checkIOSInfo(app, info);
  const xml = command('codesign', ['-d','--entitlements',':-',bundle]);
  const dict = JSON.parse(execFileSync('plutil',['-convert','json','-o','-','-'],{input:xml,encoding:'utf8',stdio:['pipe','pipe','pipe']}));
  checkIOSEntitlements(dict, expectedTeam);
}

/**
 * @param {{version?: string, ios?: {buildNumber?: string}}} app
 * @param {Record<string, unknown> | null} info
 */
export function checkIOSInfo(app, info) {
  check(info?.CFBundleIdentifier === appId &&
    hasText(info.CFBundleShortVersionString) && info.CFBundleShortVersionString === app?.version &&
    hasText(info.CFBundleVersion) && info.CFBundleVersion === app.ios?.buildNumber &&
    Array.isArray(info.CFBundleSupportedPlatforms) && info.CFBundleSupportedPlatforms.includes('iPhoneOS'),
    'iOS 包版本、标识或平台不匹配。');
}

/**
 * @param {Record<string, unknown> | null} dict
 * @param {string} expectedTeam
 */
export function checkIOSEntitlements(dict, expectedTeam) {
  const identifier = dict?.['application-identifier'];
  const prefix = typeof identifier === 'string' ? identifier.split('.')[0] : '';
  check(dict && dict['com.apple.developer.team-identifier'] === expectedTeam && dict['get-task-allow'] !== true &&
    /^\S+$/.test(prefix) && identifier === prefix + '.' + appId,
    'iOS 签名团队、调试权限或应用标识异常。');
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    const [mode='preview', ...files] = process.argv.slice(2);
    const { expo: app } = json('app.json');
    checkConfig(mode, process.env, app, json('package.json'), json('package-lock.json'));
    check(files.length === (mode === 'preview' ? 0 : mode === 'upgrade' ? 2 : 1),
      '用法：preview | upgrade 旧.apk 新.apk | android-store 新.apk | ios-store 已签名.app');
    if (mode === 'upgrade') checkAndroid(app, apk(files[1]), apk(files[0]));
    if (mode === 'android-store') checkAndroid(app, apk(files[0]), null, process.env.TRAIL_ANDROID_CERT_SHA256);
    if (mode === 'ios-store') checkIOS(app, files[0], process.env.TRAIL_IOS_TEAM_ID);
    console.log(app.version + ' ' + mode + (mode === 'preview' ? ' 源配置预检通过，未检查产物。' : ' 本地预检通过。'));
    console.log('不验证商店后台、打包时实际注入的变量或安装结果，请继续按文档验收。');
  } catch (error) {
    console.error(error instanceof Error && !('code' in error) ? error.message : '预检失败，请核对文件和工具。');
    process.exitCode = 1;
  }
}
