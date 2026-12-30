import type { SQLiteDatabase } from 'expo-sqlite';
// Exclusive transactions use a separate connection, so single statements can run directly.
export function enqueueWrite(_db: SQLiteDatabase, write: () => Promise<void>) {
  return write();
}
export function withWriteTransaction(db: SQLiteDatabase, task: (transaction: SQLiteDatabase) => Promise<void>) {
  return db.withExclusiveTransactionAsync(task);
}
