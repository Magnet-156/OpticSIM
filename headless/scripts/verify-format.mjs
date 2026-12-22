// Formatting must not change meaning: compare each file before and after by
// (1) Prettier's own normalised syntax tree and (2) Bun's parser and printer.
import {readFileSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
const [oldRoot, newRoot, listing, prettierPath] = process.argv.slice(2);
const prettier = await import(prettierPath);
const files = readFileSync(listing, 'utf8')
  .split('\n')
  .filter(f => /\.(mjs|js|ts)$/.test(f));
let same = 0;
const different = [];
for (const file of files) {
  const [a, b] = [readFileSync(`${oldRoot}/${file}`, 'utf8'), readFileSync(`${newRoot}/${file}`, 'utf8')];
  const tree = async text =>
    JSON.stringify((await prettier.__debug.parse(text, {filepath: file}, {massage: true})).ast);
  if ((await tree(a)) === (await tree(b))) same++;
  else different.push(file);
}
console.log(
  `prettier syntax tree: ${same} of ${files.length} identical${different.length ? '; DIFFERENT: ' + different.join(', ') : ''}`,
);
const bun = spawnSync(
  process.env.BUN_BIN || 'bun',
  [
    '-e',
    `
const fs = require('fs');
const files = fs.readFileSync(${JSON.stringify(listing)}, 'utf8').split('\\n').filter(f => /\\.(mjs|js|ts)$/.test(f));
let same = 0; const bad = [];
for (const file of files) {
  const t = new Bun.Transpiler({loader: file.endsWith('.ts') ? 'ts' : 'js', minifyWhitespace: true, trimUnusedImports: false});
  const [a, b] = [${JSON.stringify(oldRoot)}, ${JSON.stringify(newRoot)}].map(root => t.transformSync(fs.readFileSync(root + '/' + file, 'utf8')));
  if (a === b) same++; else bad.push(file);
}
console.log('bun parser and printer: ' + same + ' of ' + files.length + ' identical' + (bad.length ? '; DIFFERENT: ' + bad.join(', ') : ''));
`,
  ],
  {encoding: 'utf8'},
);
process.stdout.write(bun.stdout + bun.stderr.slice(0, 600));
process.exit(different.length ? 1 : 0);
