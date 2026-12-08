// The account edition is web-only. Native and original browser editions retain their local database.
import type { SQLiteDatabase } from 'expo-sqlite';
export type AccountStatus = { phase: 'local' | 'loading' | 'ready' | 'blocked' | 'failed' | 'signed-out'; email: string; message: string; pending: number; hasDraft: boolean };
const local: AccountStatus = { phase: 'local', email: '', message: '', pending: 0, hasDraft: false };
export const isAccountEdition = () => false;
export const accountStatus = () => local;
export const subscribeAccount = (_listener: () => void) => () => {};
export const initializeAccount = async (_db: SQLiteDatabase) => {};
export const accountWrite = <T,>(_db: SQLiteDatabase, operation: () => Promise<T>) => operation();
export const accountRead = <T,>(operation: () => Promise<T>) => operation();
export const releaseAccount = async () => {};
export const logoutAccount = async () => {};
export const reopenAccount = () => {};
export const exportAccountDraft = () => {};
