// Metro selects commerce.native.ts for iOS and Android. This web entry never loads a billing SDK.
export type StoreStatus = 'preview' | 'loading' | 'available' | 'owned' | 'busy' | 'error';

export type StoreSnapshot = {
  status: StoreStatus;
  price: string;
  error: string;
  canRestore: boolean;
};

export type StoreControls = StoreSnapshot & {
  purchase: () => Promise<void>;
  restore: () => Promise<void>;
  retry: () => Promise<void>;
};

const unavailable = async () => {};
const preview: StoreControls = {
  status: 'preview', price: '', error: '', canRestore: false,
  purchase: unavailable, restore: unavailable, retry: unavailable,
};

export function useTrailPro(): StoreControls {
  return preview;
}
