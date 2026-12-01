// Expo's web worker eagerly initializes both SQLite VFS implementations.
// In the account-only build, both must be in-memory so separate tabs do not
// compete for origin-private filesystem handles before obtaining a server lease.
export { MemoryVFS as AccessHandlePoolVFS } from '../node_modules/expo-sqlite/web/wa-sqlite/MemoryVFS.js';
