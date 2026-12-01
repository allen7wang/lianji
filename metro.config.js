const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');
const config = getDefaultConfig(__dirname);
config.resolver.assetExts.push('wasm');

if (process.env.TRAIL_ACCOUNT === '1') {
  const sqlitePackage = path.dirname(require.resolve('expo-sqlite/package.json'));
  const sqliteWorker = path.join(sqlitePackage, 'web', 'worker.ts');
  const memoryVfs = path.join(__dirname, 'scripts', 'trail-memory-vfs.js');
  const existingResolver = config.resolver.resolveRequest;

  config.resolver.resolveRequest = (context, moduleName, platform) => {
    if (platform === 'web' &&
        context.originModulePath === sqliteWorker &&
        moduleName === './wa-sqlite/AccessHandlePoolVFS') {
      return context.resolveRequest(context, memoryVfs, platform);
    }
    return existingResolver
      ? existingResolver(context, moduleName, platform)
      : context.resolveRequest(context, moduleName, platform);
  };
}

module.exports = config;
