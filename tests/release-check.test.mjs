import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { checkConfig, checkAndroid, parseAndroidManifest, checkIOSInfo, checkIOSEntitlements } from '../scripts/release-check.mjs';

const json = file => JSON.parse(readFileSync(file,'utf8'));
const { expo } = json('app.json');
const validate = (mode, env, app = expo) => checkConfig(mode, env, app, json('package.json'), json('package-lock.json'));
const enabled = { EXPO_PUBLIC_TRAIL_STORE_ENABLED: '1', EXPO_PUBLIC_TRAIL_RC_ANDROID_KEY: 'goog_synthetic' };
const preview = { id:expo.android.package, code:expo.android.versionCode, version:expo.version,
  cert:'fac61745dc0903786fb9ede62a962b399f7348f0bb6f899b8332667591033b9c', billing:true, debug:true };
const old = { ...preview, code:19, version:'3.0.0' };

test('release modes reject cross-platform, incomplete and inconsistent inputs without echoing secrets', () => {
  validate('preview',{});
  validate('android-store',enabled);
  validate('ios-store',{...enabled, EXPO_PUBLIC_TRAIL_RC_IOS_KEY:'appl_synthetic'});
  assert.throws(()=>validate('preview',enabled));
  assert.throws(()=>validate('ios-store',enabled));
  assert.throws(()=>validate('android-store',{}));
  assert.throws(()=>validate('android-store',{...enabled,EXPO_PUBLIC_TRAIL_RC_ANDROID_KEY:'sk_private'}), e => !e.message.includes('sk_private'));
  assert.throws(()=>validate('android-store',{...enabled,EXPO_PUBLIC_TRAIL_LIFETIME_ID:''}));
  assert.throws(()=>validate('upgrade',{}, {...expo,version:'3.8.0'}));
});
test('Android upgrade requires exact identity, source build and increasing version', () => {
  checkAndroid(expo,preview,old);
  for(const patch of [{code:preview.code},{code:preview.code + 1},{id:'different'},{cert:'0'.repeat(64)}])
    assert.throws(()=>checkAndroid(expo,preview,{...old,...patch}));
  assert.throws(()=>checkAndroid(expo,{...preview,version:'3.8.0'},old));
  assert.throws(() => checkAndroid(expo, {...preview, code:preview.code + 1}, old), /与源码不一致/);
});
test('Android upgrade rejects missing metadata and matching but untrusted signers', () => {
  assert.throws(() => checkAndroid(expo, undefined, old), /新 APK/);
  assert.throws(() => checkAndroid(expo, {...preview, debug:false, cert:''}, undefined), /签名指纹/);
  for (const field of ['id', 'cert', 'code']) {
    assert.throws(() => checkAndroid(expo, preview, {...old, [field]:undefined}), /不可直接覆盖升级/, `missing old ${field}`);
    assert.throws(() => checkAndroid(expo, {...preview, [field]:undefined}, old), /新 APK/, `missing new ${field}`);
  }
  const cert = 'a'.repeat(64);
  assert.throws(() => checkAndroid(expo, {...preview, cert}, {...old, cert}), /模板证书/);
});
test('Android upgrade never coerces an invalid previous versionCode to a lower number', () => {
  for (const code of [null, '', '19', false, 0, -1, 19.5]) {
    assert.throws(() => checkAndroid(expo, preview, {...old, code}), `old code ${JSON.stringify(code)}`);
  }
});
test('Android upgrade requires a numeric, safe candidate versionCode even when it matches the source', () => {
  for (const code of ['30', 30.5, Number.MAX_SAFE_INTEGER + 1]) {
    const app = {...expo, android:{...expo.android, versionCode:code}};
    assert.throws(() => checkAndroid(app, {...preview, code}, old), `new code ${JSON.stringify(code)}`);
  }
});
test('store APK cannot reuse a template, a mismatched signer or missing billing permission', () => {
  const apk = {...preview,debug:false,cert:'a'.repeat(64)};
  checkAndroid(expo,apk,null,apk.cert);
  assert.throws(()=>checkAndroid(expo,preview,null,preview.cert));
  assert.throws(()=>checkAndroid(expo,apk,null,'b'.repeat(64)));
  assert.throws(()=>checkAndroid(expo,{...apk,billing:false},null,apk.cert));
});

const app = { version:'4.2.1', android:{package:preview.id, versionCode:45}, ios:{bundleIdentifier:preview.id, buildNumber:'45'} };
const pkg = { version:app.version, dependencies:{'react-native-purchases':'1.2.3'} };
const lock = { version:app.version, packages:{'':{version:app.version}, 'node_modules/react-native-purchases':{version:'1.2.3'}} };
const missingVersion = { message:'应用、依赖清单或锁文件缺少有效版本号。' };

test('matching absent versions are not evidence of a release version', () => {
  checkConfig('preview', {}, app, pkg, lock);
  for (const version of [undefined, null, '', '  ']) {
    const packages = {...lock.packages, '':{version}};
    assert.throws(() => checkConfig('preview', {}, {...app, version}, {...pkg, version}, {version, packages}), missingVersion);
  }
});

test('missing lock records and mismatched versions have distinct diagnostics', () => {
  for (const packages of [undefined, {}]) {
    assert.throws(() => checkConfig('preview', {}, app, pkg, {...lock, packages}), missingVersion);
  }
  for (const version of [undefined, '4.2.0']) {
    const error = version === undefined ? missingVersion : { message:'应用、依赖清单和锁文件的版本不一致。' };
    for (const [source, manifest, snapshot] of [
      [{...app, version}, pkg, lock],
      [app, {...pkg, version}, lock],
      [app, pkg, {...lock, version}],
      [app, pkg, {...lock, packages:{...lock.packages, '':{version}}}],
    ]) {
      assert.throws(() => checkConfig('preview', {}, source, manifest, snapshot), error);
    }
  }
});

test('missing Purchases evidence and a different locked version report the SDK error', () => {
  for (const [dependencies, record] of [
    [{}, {}],
    [undefined, {version:'1.2.3'}],
    [pkg.dependencies, undefined],
    [pkg.dependencies, {version:'1.2.2'}],
  ]) {
    const packages = {...lock.packages, 'node_modules/react-native-purchases':record};
    assert.throws(() => checkConfig('preview', {}, app, {...pkg, dependencies}, {...lock, packages}),
      { message:'商店 SDK 没有锁定到精确版本。' });
  }
});

test('missing platform metadata and builds at or below the release floor report the right checks', () => {
  for (const code of [27, 28, undefined]) {
    const error = { message:code === undefined ? '缺少有效的 Android 或 iOS 构建号。' : '构建号未高于 3.8。' };
    const android = {...app.android, versionCode:code};
    const ios = {...app.ios, buildNumber:code?.toString()};
    assert.throws(() => checkConfig('preview', {}, {...app, android}, pkg, lock), error);
    assert.throws(() => checkConfig('preview', {}, {...app, ios}, pkg, lock), error);
  }
  for (const platform of ['android', 'ios']) {
    assert.throws(() => checkConfig('preview', {}, {...app, [platform]:undefined}, pkg, lock),
      { message:'应用标识与已有版本不符。' });
  }
});

test('an old APK without a version name fails before signer or upgrade checks', () => {
  for (const version of [undefined, '', ' ']) {
    assert.throws(() => checkAndroid(expo, preview, {...old, version}), /不可直接覆盖升级，旧 APK 缺少.*版本名/);
  }
});

test('a store APK cannot match missing source metadata by omission', () => {
  const apk = {...preview, version:app.version, code:app.android.versionCode, debug:false, cert:'a'.repeat(64)};
  checkAndroid(app, apk, null, apk.cert);
  assert.throws(() => checkAndroid({...app, version:undefined}, {...apk, version:undefined}, null, apk.cert), /新 APK 缺少.*版本名/);
  assert.throws(() => checkAndroid({...app, android:{}}, {...apk, code:undefined}, null, apk.cert), /新 APK 缺少.*构建号/);
  assert.throws(() => checkAndroid({...app, android:undefined}, apk, null, apk.cert), /新 APK .*与源码不一致/);
});

test('a build rollback warns against uninstalling while a source mismatch identifies the new APK', () => {
  for (const code of [preview.code, preview.code + 1]) {
    assert.throws(() => checkAndroid(expo, preview, {...old, code}),
      { message:'不可直接覆盖升级，请检查包名、同签名及递增构建号。不要卸载旧版。' });
  }
  for (const patch of [{id:'other'}, {version:old.version}, {code:preview.code - 1}]) {
    assert.throws(() => checkAndroid(expo, {...preview, ...patch}, old),
      { message:'新 APK 标识、版本名或构建号与源码不一致。' });
  }
});

test('incomplete APK package lines fail during manifest parsing', () => {
  const fields = [`name='${app.android.package}'`, `versionCode='${app.android.versionCode}'`, `versionName='${app.version}'`];
  for (const missing of fields) {
    const manifest = 'package: ' + fields.filter(field => field !== missing).join(' ');
    assert.throws(() => parseAndroidManifest(manifest), { message:'Android 清单无效或应用允许调试。' }, missing);
  }
});

test('only a uses-permission line supplies Play Billing metadata', () => {
  const cert = 'a'.repeat(64);
  const manifest = `package: name='${app.android.package}' versionCode='${app.android.versionCode}' versionName='${app.version}'`;
  /** @param {string} kind */
  const verify = kind => {
    const parsed = parseAndroidManifest(`${manifest}\n${kind}: name='com.android.vending.BILLING'\n`);
    checkAndroid(app, {...parsed, cert, debug:false}, null, cert);
  };
  verify('uses-permission');
  for (const kind of ['uses-feature', 'permission']) {
    assert.throws(() => verify(kind), { message:'未声明 Play Billing 权限。' });
  }
});

test('iOS package metadata must identify the source build and list the device platform', () => {
  const info = { CFBundleIdentifier:app.ios.bundleIdentifier, CFBundleShortVersionString:app.version,
    CFBundleVersion:app.ios.buildNumber, CFBundleSupportedPlatforms:['iPhoneOS'] };
  const error = { message:'iOS 包版本、标识或平台不匹配。' };
  checkIOSInfo(app, info);
  for (const bad of [null, {...info, CFBundleIdentifier:'other'}, {...info, CFBundleShortVersionString:undefined},
    {...info, CFBundleVersion:'44'}, {...info, CFBundleSupportedPlatforms:'noiPhoneOS'}]) {
    assert.throws(() => checkIOSInfo(app, bad), error);
  }
  assert.throws(() => checkIOSInfo({...app, version:undefined}, {...info, CFBundleShortVersionString:undefined}), error);
  assert.throws(() => checkIOSInfo({...app, ios:{}}, {...info, CFBundleVersion:undefined}), error);
});

test('iOS application identifiers require a prefix, which may differ from the team', () => {
  const team = 'TESTTEAM01';
  const dict = {'com.apple.developer.team-identifier':team, 'application-identifier':'HISTORY123.' + preview.id};
  const error = { message:'iOS 签名团队、调试权限或应用标识异常。' };
  checkIOSEntitlements(dict, team);
  for (const id of ['.' + preview.id, '  .' + preview.id, undefined, true, 'HISTORY123.other']) {
    assert.throws(() => checkIOSEntitlements({...dict, 'application-identifier':id}, team), error);
  }
  assert.throws(() => checkIOSEntitlements(null, team), error);
  assert.throws(() => checkIOSEntitlements(dict, 'TESTTEAM02'), error);
  assert.throws(() => checkIOSEntitlements({...dict, 'get-task-allow':true}, team), error);
});
