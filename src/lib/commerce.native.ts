import { isRunningInExpoGo } from 'expo';
import { useEffect, useSyncExternalStore } from 'react';
import { AppState, Platform } from 'react-native';
import type { StoreControls } from './commerce';
import { createStore } from './commerce-core';

const store = createStore({
  enabled: process.env.EXPO_PUBLIC_TRAIL_STORE_ENABLED === '1' && !isRunningInExpoGo(),
  platform: Platform.OS,
  apiKey: (Platform.OS === 'ios'
    ? process.env.EXPO_PUBLIC_TRAIL_RC_IOS_KEY
    : process.env.EXPO_PUBLIC_TRAIL_RC_ANDROID_KEY)?.trim() ?? '',
  entitlement: 'trail_pro',
  productId: process.env.EXPO_PUBLIC_TRAIL_LIFETIME_ID?.trim() || 'lianji_pro_lifetime',
}, async apiKey => {
  const { default: purchases } = await import('react-native-purchases');
  purchases.configure({
    apiKey,
    entitlementVerificationMode: purchases.ENTITLEMENT_VERIFICATION_MODE.INFORMATIONAL,
    automaticDeviceIdentifierCollectionEnabled: false,
    diagnosticsEnabled: false,
  });
  return purchases;
});

export function useTrailPro(): StoreControls {
  const state = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  useEffect(() => {
    if (store.getSnapshot().status === 'preview') return;
    void store.refresh();
    const sub = AppState.addEventListener('change', next => {
      if (next === 'active') void store.refresh();
    });
    return () => sub.remove();
  }, []);
  return { ...state, purchase: store.purchase, restore: store.restore, retry: store.retry };
}
