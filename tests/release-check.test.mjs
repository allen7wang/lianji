import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { checkConfig, checkAndroid } from '../scripts/release-check.mjs';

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
  for(const patch of [{code:preview.code},{id:'different'},{cert:'0'.repeat(64)}])
    assert.throws(()=>checkAndroid(expo,preview,{...old,...patch}));
  assert.throws(()=>checkAndroid(expo,{...preview,version:'3.8.0'},old));
});
test('store APK cannot reuse a template, a mismatched signer or missing billing permission', () => {
  const apk = {...preview,debug:false,cert:'a'.repeat(64)};
  checkAndroid(expo,apk,null,apk.cert);
  assert.throws(()=>checkAndroid(expo,preview,null,preview.cert));
  assert.throws(()=>checkAndroid(expo,apk,null,'b'.repeat(64)));
  assert.throws(()=>checkAndroid(expo,{...apk,billing:false},null,apk.cert));
});
