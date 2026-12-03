import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import ts from 'typescript';

const loaded = new Map();

// Execute the project TypeScript source on Node builds without built-in type stripping.
// Type-only Expo imports disappear on transpilation; native modules are not mocked.
export function loadSource(filename) {
  if (loaded.has(filename)) return loaded.get(filename).exports;
  if (filename.endsWith('.json')) return JSON.parse(fs.readFileSync(filename, 'utf8'));
  // Native asset modules resolve to a bundler handle; use the existing path in this harness.
  if (filename.endsWith('.gif')) { fs.accessSync(filename); return filename; }
  const module = { exports: {} };
  loaded.set(filename, module);
  const require = specifier => {
    if (!specifier.startsWith('.')) return createRequire(filename)(specifier);
    let target = path.resolve(path.dirname(filename), specifier);
    if (!path.extname(target)) target += '.ts';
    return loadSource(target);
  };
  const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: filename,
  });
  new Function('require', 'module', 'exports', outputText)(require, module, module.exports);
  return module.exports;
}
