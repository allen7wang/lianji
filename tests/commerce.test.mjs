import assert from 'node:assert/strict';
import test from 'node:test';
import { resolve } from 'node:path';
import { loadSource } from '../scripts/qa/load-source.mjs';

const { createStore } = loadSource(resolve('src/lib/commerce-core.ts'));
const { useTrailPro } = loadSource(resolve('src/lib/commerce.ts'));

const config = { enabled: true, platform: 'ios', apiKey: 'appl_unitTestKey', entitlement: 'trail_pro', productId: 'lianji_pro_lifetime' };
const product = { identifier: config.productId, priceString: 'CHF 9.90', price: 9.9, productCategory: 'NON_SUBSCRIPTION', productType: 'NON_CONSUMABLE', subscriptionPeriod: null };
const entitlement = { identifier: config.entitlement, isActive: true, productIdentifier: config.productId, store: 'APP_STORE', expirationDate: null, verification: 'VERIFIED' };
function info(active = null, verification = 'VERIFIED', day = 1) {
  return { requestDate: new Date(2026, 0, day).toISOString(), entitlements: {
    verification, active: active ? { [config.entitlement]: active } : {},
  }};
}
function setup(changes = {}) {
  const calls = [];
  const pkg = { packageType: 'LIFETIME', product };
  const sdk = {
    addCustomerInfoUpdateListener: next => { sdk.emit = next; },
    getCustomerInfo: async () => info(),
    canMakePayments: async () => true,
    getOfferings: async () => ({ current: { lifetime: pkg } }),
    purchasePackage: async item => {
      assert.equal(item, pkg);
      calls.push('pay');
      return { customerInfo: info(entitlement) };
    },
    restorePurchases: async () => { calls.push('restore'); return info(entitlement); },
  };
  const store = createStore({ ...config, ...changes }, async () => { calls.push('init'); return sdk; });
  return { store, sdk, pkg, calls, state: store.getSnapshot };
}

test('disabled and web builds never initialize the SDK or trigger payment', async () => {
  assert.equal(useTrailPro().status, 'preview');
  for (const changes of [{ enabled: false }, { platform: 'web' }]) {
    const { store, calls, state } = setup(changes);
    await store.retry(); await store.purchase(); await store.restore();
    assert.equal(state().status, 'preview');
    assert.deepEqual(calls, []);
  }
});

test('invalid, private, test-store or wrong-platform keys fail closed without SDK traffic', async () => {
  for (const apiKey of ['', 'sk_doNotUseThis', 'test_notAStore', 'goog_notForApple']) {
    const { store, calls, state } = setup({ apiKey });
    await store.refresh(); await store.purchase(); await store.restore();
    assert.equal(state().status, 'error');
    assert.equal(state().canRestore, false);
    assert.deepEqual(calls, []);
  }
});

test('localized store price, purchase single-flight and entitlement changes across screens', async () => {
  const { store, calls, state, sdk } = setup();
  const states = [];
  const stop = store.subscribe(() => states.push(state().status));
  await store.refresh();
  assert.equal(state().price, 'CHF 9.90');
  await Promise.all([store.purchase(), store.purchase(), store.restore(), store.refresh()]);
  assert.deepEqual(calls, ['init', 'pay']);
  assert.equal(state().status, 'owned');
  assert.ok(states.includes('busy'));
  stop();
  sdk.emit(info());
  assert.equal(state().status, 'error');
  assert.equal(states.at(-1), 'owned');
  sdk.emit(info(entitlement));
  assert.equal(state().status, 'owned');
  await store.purchase();
  assert.deepEqual(calls, ['init', 'pay']);
});

test('missing, subscription, consumable iOS or mispriced products cannot be charged, restore remains available', async () => {
  for (const patch of [null, { identifier:'other' }, { priceString:' ' }, { price:0 }, { productCategory:'SUBSCRIPTION' }, { productType:'CONSUMABLE' }, { subscriptionPeriod:'P1Y' }]) {
    const { store, sdk, pkg, calls, state } = setup();
    if (patch) pkg.product = { ...product, ...patch };
    else sdk.getOfferings = async () => ({ current:null });
    await store.refresh();
    assert.equal(state().status, 'error');
    assert.equal(state().canRestore, true);
    await store.purchase(); await store.restore();
    assert.deepEqual(calls, ['init', 'restore']);
    assert.equal(state().status, 'owned');
  }
});

test('payment restrictions do not prevent restore, empty restore never grants access', async () => {
  const { store, sdk, state } = setup();
  sdk.canMakePayments = async () => false;
  sdk.restorePurchases = async () => info();
  await store.refresh(); await store.restore();
  assert.equal(state().status, 'error');
  assert.match(state().error, /没有可恢复/);
});

test('reject mismatched product, store, expiry, inactive or unverified entitlement after checkout', async () => {
  for (const record of [info(), info(entitlement, 'FAILED'), ...[
    { productIdentifier: 'wrong' }, { identifier:'other' }, { store:'TEST_STORE' },
    { expirationDate:'2027-01-01' }, { verification:'NOT_REQUESTED' }, { verification:'FAILED' }, { isActive:false },
  ].map(patch => info({ ...entitlement, ...patch }))]) {
    const { store, sdk, state } = setup();
    sdk.purchasePackage = async () => ({ customerInfo: record });
    await store.refresh(); await store.purchase();
    assert.equal(state().status, 'error');
    assert.equal(state().canRestore, true);
    assert.equal(state().price, '');
  }
});

test('Google Play Android uses a verified lifetime entitlement, including on-device verification', async () => {
  const { store, sdk, state } = setup({ platform:'android', apiKey:'goog_unitTestKey' });
  sdk.getCustomerInfo = async () => info({ ...entitlement, verification:'VERIFIED_ON_DEVICE', store:'PLAY_STORE' }, 'VERIFIED_ON_DEVICE');
  await store.refresh();
  assert.equal(state().status, 'owned');
  sdk.getCustomerInfo = async () => { throw new Error('offline'); };
  await store.refresh();
  assert.equal(state().status, 'owned');
});

test('cancel, delayed approval and unknown payment errors do not leak purchase data', async () => {
  for (const code of ['1', '20', '6', '10', 'unknown']) {
    const { store, sdk, state } = setup();
    sdk.purchasePackage = async () => { throw Object.assign(new Error('private_receipt'), { code }); };
    await store.refresh(); await store.purchase();
    assert.equal(state().status, code === '1' ? 'available' : 'error');
    assert.doesNotMatch(state().error, /private_receipt/);
    if (code === '20') {
      assert.match(state().error, /等待/);
      sdk.emit(info(entitlement));
      assert.equal(state().status, 'owned');
    }
  }
});

test('update during product lookup wins over older customer info', async () => {
  const { store, sdk, pkg, state } = setup();
  sdk.getOfferings = async () => {
    sdk.emit(info(entitlement, 'VERIFIED', 2));
    return { current:{ lifetime:pkg } };
  };
  await store.refresh();
  assert.equal(state().status, 'owned');
});

test('network error retries reuse a single SDK and recognize a purchase before fetching prices', async () => {
  const { store, sdk, calls, state } = setup();
  sdk.getCustomerInfo = async () => { throw new Error('private identifier'); };
  await store.refresh();
  assert.equal(state().status, 'error');
  assert.doesNotMatch(state().error, /private/);
  sdk.getCustomerInfo = async () => info(entitlement);
  sdk.getOfferings = async () => { throw Error('no catalog'); };
  await store.retry();
  assert.equal(state().status, 'owned');
  assert.deepEqual(calls, ['init']);
});

test('pending payments cannot be submitted twice after a refresh or a failed or empty restore', async () => {
  const { store, sdk, state } = setup();
  let purchases = 0;
  sdk.purchasePackage = async () => { purchases++; throw { code:'20' }; };
  await store.refresh(); await store.purchase();
  await store.refresh(); await store.retry(); await store.purchase();
  assert.equal(state().status, 'error');
  assert.match(state().error, /等待/);
  sdk.restorePurchases = async () => { throw new Error('offline'); };
  await store.restore(); await store.purchase();
  sdk.restorePurchases = async () => info();
  await store.restore(); await store.retry(); await store.purchase();
  assert.match(state().error, /等待/);
  assert.equal(purchases, 1);
  sdk.emit(info(entitlement, 'VERIFIED', 2));
  assert.equal(state().status, 'owned');
});

test('stale refresh or out-of-order callback cannot undo approval or refund', async () => {
  const { store, sdk, state } = setup();
  await store.refresh();
  sdk.emit(info(entitlement, 'VERIFIED', 3));
  await store.refresh();
  assert.equal(state().status, 'owned');
  sdk.emit(info(null, 'VERIFIED', 5));
  sdk.emit(info(entitlement, 'VERIFIED', 4));
  assert.notEqual(state().status, 'owned');
  sdk.getCustomerInfo = async () => info(entitlement, 'VERIFIED', 4);
  await store.refresh();
  assert.notEqual(state().status, 'owned');
});

test('invalid receipt times cannot unlock or authorize checkout on startup', async () => {
  for (const rights of [entitlement, null]) {
    const { store, sdk, state, calls } = setup();
    sdk.getCustomerInfo = async () => ({ ...info(rights), requestDate: 'invalid' });
    await store.refresh(); await store.purchase();
    assert.equal(state().status, 'error');
    assert.equal(state().canRestore, true);
    assert.deepEqual(calls, ['init']);
    sdk.restorePurchases = async () => info(entitlement, 'VERIFIED', 2);
    await store.restore();
    assert.equal(state().status, 'owned');
  }
});

test('empty restore must not reuse the previous price after a product is withdrawn', async () => {
  const { store, sdk, state, calls } = setup();
  await store.refresh();
  sdk.restorePurchases = async () => { calls.push('restore'); return info(null, 'VERIFIED', 2); };
  sdk.getOfferings = async () => ({ current: null });
  await store.restore(); await store.purchase();
  assert.equal(state().status, 'error');
  assert.equal(state().price, '');
  assert.equal(state().canRestore, true);
  assert.deepEqual(calls, ['init', 'restore']);
});

test('stale restore after uncertain purchase cannot re-enable payment', async () => {
  const { store, sdk, state, calls } = setup();
  sdk.purchasePackage = async () => { calls.push('pay'); throw { code: '6' }; };
  sdk.restorePurchases = async () => info();
  await store.refresh(); await store.purchase(); await store.restore(); await store.purchase();
  assert.equal(state().status, 'error');
  assert.deepEqual(calls, ['init', 'pay']);
  sdk.emit(info(entitlement, 'VERIFIED', 2));
  assert.equal(state().status, 'owned');
});
