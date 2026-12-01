import fs from 'node:fs/promises';
import path from 'node:path';
import ts from 'typescript';
const base=path.resolve(process.argv[2]??'dist-account-validator');
const files=['account-state','backup','database','builtin-exercises','training-schedule','training-progress','types','write-transaction'];
await fs.mkdir(path.join(base,'src/lib'),{recursive:true});
await fs.mkdir(path.join(base,'assets/exercises'),{recursive:true});
await fs.writeFile(path.join(base,'package.json'),'{"type":"commonjs"}\n');
for (const name of files) {
  const text=await fs.readFile('src/lib/'+name+'.ts','utf8');
  const {outputText}=ts.transpileModule(text,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}});
  await fs.writeFile(path.join(base,'src/lib',name+'.js'),outputText);
}
await fs.copyFile('assets/exercises/extra-exercises.json',path.join(base,'assets/exercises/extra-exercises.json'));
await fs.copyFile('scripts/account-validator.mjs',path.join(base,'account-validator.mjs'));
