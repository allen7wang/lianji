import type { SQLiteDatabase } from 'expo-sqlite';
// SQLite on web has no exclusive-connection API. Serialize writes on this connection.
const queues = new WeakMap<SQLiteDatabase, Promise<void>>();
export function enqueueWrite(db: SQLiteDatabase, write: () => Promise<void>) {
  const result = (queues.get(db) || Promise.resolve()).then(write);
  queues.set(db, result.catch(() => {}));
  return result;
}
export function withWriteTransaction(db: SQLiteDatabase, task: (transaction: SQLiteDatabase) => Promise<void>) {
  return enqueueWrite(db, () => db.withTransactionAsync(() => task(db)));
}
