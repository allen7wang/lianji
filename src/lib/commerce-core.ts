import type { CustomerInfo, PurchasesPackage } from 'react-native-purchases';
import type { StoreSnapshot, StoreStatus } from './commerce';

type SDK = Pick<typeof import('react-native-purchases')['default'],
  'addCustomerInfoUpdateListener' | 'getCustomerInfo' | 'canMakePayments' |
  'getOfferings' | 'restorePurchases' | 'purchasePackage'>;

type StoreConfig = {
  enabled: boolean;
  platform: string;
  apiKey: string;
  entitlement: string;
  productId: string;
};

const pending = '商店正在等待付款确认。确认后请恢复购买，请勿重复支付。';
const unconfirmed = '未能确认买断权益。已付款请先恢复购买，不要重复付款。';
const verified = (result: string) => result === 'VERIFIED' || result === 'VERIFIED_ON_DEVICE';

// Never derive access from a locally stored flag, a transaction alone, or an unrelated entitlement.
function access(info: CustomerInfo, config: StoreConfig): 'owned' | 'free' | 'unverified' {
  const rights = info.entitlements;
  const item = rights.active[config.entitlement];
  if (rights.verification === 'FAILED') return 'unverified';
  if (!item?.isActive) return 'free';
  const store = config.platform === 'ios' ? 'APP_STORE' : 'PLAY_STORE';
  return verified(rights.verification) && verified(item.verification) &&
    item.identifier === config.entitlement && item.productIdentifier === config.productId &&
    item.expirationDate === null && item.store === store ? 'owned' : 'unverified';
}

function checkoutAllowed(pkg: PurchasesPackage, config: StoreConfig) {
  const p = pkg.product;
  return pkg.packageType === 'LIFETIME' && p.identifier === config.productId &&
    p.productCategory === 'NON_SUBSCRIPTION' && p.subscriptionPeriod == null &&
    (config.platform !== 'ios' || p.productType === 'NON_CONSUMABLE') &&
    Number.isFinite(p.price) && p.price > 0 && !!p.priceString?.trim();
}

// One controller per app process, shared by all mounted screens. Only explicit actions open a store sheet.
export function createStore(config: StoreConfig, connect: (key: string) => Promise<SDK>) {
  const native = config.platform === 'ios' || config.platform === 'android';
  const enabled = config.enabled && native;
  const keyPattern = config.platform === 'ios' ? /^appl_[A-Za-z0-9]{8,}$/ : /^goog_[A-Za-z0-9]{8,}$/;
  const listeners = new Set<() => void>();
  let sdk: SDK | undefined;
  let offer: PurchasesPackage | null = null;
  let running = false;
  let waiting = '';
  let knownAt = -Infinity;
  let latest: ReturnType<typeof access> = 'free';
  let state: StoreSnapshot = { status: enabled ? 'loading' : 'preview', error: '', price: '', canRestore: false };

  function show(status: StoreStatus, error = '') {
    state = {
      status, error,
      price: status === 'available' && offer ? offer.product.priceString : '',
      canRestore: !!sdk && (status === 'available' || status === 'error'),
    };
    listeners.forEach(listener => listener());
  }

  // Store only the decision and request time. A stale SDK cache cannot undo a newer refund.
  function remember(info: CustomerInfo) {
    const timestamp = Date.parse(info.requestDate);
    if (!Number.isFinite(timestamp)) {
      // An undated response cannot grant access or authorize the first checkout.
      if (knownAt === -Infinity) latest = 'unverified';
      return false;
    }
    if (timestamp < knownAt) return false;
    knownAt = timestamp;
    latest = access(info, config);
    if (latest === 'owned') waiting = '';
    return true;
  }
  function changed(info: CustomerInfo) {
    if (!remember(info) || running) return;
    if (latest === 'owned') show('owned');
    else if (latest === 'unverified') show('error', unconfirmed);
    else if (state.status === 'owned') show('error', '当前商店账号已不再享有买断权益。请重新核对。');
  }

  async function run(action: 'refresh' | 'purchase' | 'restore') {
    if (!enabled || running) return;
    if (action === 'purchase' && (waiting || !offer || state.status !== 'available')) return;
    if (action === 'restore' && !state.canRestore) return;
    if (!keyPattern.test(config.apiKey) || !config.productId.trim()) {
      show('error', '此版本的商店配置不完整，请联系开发者。');
      return;
    }

    running = true;
    const alreadyOwned = state.status === 'owned';
    if (!alreadyOwned) show(action === 'refresh' ? 'loading' : 'busy');
    let result: CustomerInfo;
    try {
      if (!sdk) {
        const billing = await connect(config.apiKey);
        billing.addCustomerInfoUpdateListener(changed);
        sdk = billing;
      }
      if (action === 'purchase' && offer) {
        result = (await sdk.purchasePackage(offer)).customerInfo;
      } else if (action === 'restore') {
        result = await sdk.restorePurchases();
      } else {
        result = await sdk.getCustomerInfo();
      }

      const previousAt = knownAt;
      const fresh = remember(result);
      if (latest === 'owned') return show('owned');
      if (action === 'purchase') waiting = unconfirmed;
      if (latest === 'unverified') return show('error', unconfirmed);
      // No receipt yet does not mean Ask to Buy or a deferred Play payment was cancelled.
      if (waiting === pending) return show('error', pending);
      const emptyRestore = action === 'restore' && fresh;
      // A cached empty receipt predating checkout cannot settle an uncertain payment.
      if (emptyRestore && knownAt > previousAt) waiting = '';
      if (waiting) return show('error', waiting);
      const notice = emptyRestore ? '此商店账号没有可恢复的买断记录。' : '';
      if (emptyRestore && !offer) return show('error', notice);

      // The previous package may have been repriced or withdrawn while restoring.
      offer = null;
      if (!await sdk.canMakePayments()) return show('error', '此设备暂不允许购买，可尝试恢复已有权益。');
      const pkg = (await sdk.getOfferings()).current?.lifetime;
      if (!pkg || !checkoutAllowed(pkg, config)) return show('error', '买断商品暂不可用，请稍后重试。');
      offer = pkg;
      show('available', notice);
    } catch (error) {
      // RevenueCat 11 PURCHASE_CANCELLED_ERROR / PAYMENT_PENDING_ERROR. Never surface raw SKU or account errors.
      const code = String((error as { code?: string } | null)?.code);
      if (action === 'purchase' && code === '1') return show('available', '已取消购买。');
      if (code === '20') waiting = pending;
      else if (action === 'purchase') waiting = unconfirmed;
      if (alreadyOwned && latest === 'owned') show('owned', '商店暂时无法连接，保留本次已验证的权益。');
      else show('error', waiting || '暂时无法核对商店信息，请检查网络后重试。');
    } finally {
      running = false;
      // A newer asynchronous approval or refund may have arrived while awaiting the catalog.
      if (latest === 'owned' && state.status !== 'owned') show('owned');
      if (latest === 'unverified') show('error', unconfirmed);
    }
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    purchase: () => run('purchase'),
    restore: () => run('restore'),
    retry: () => run('refresh'),
    refresh: () => run('refresh'),
  };
}
