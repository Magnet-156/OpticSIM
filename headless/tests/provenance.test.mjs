// Inherited v48 files may not drift silently from the website export. Each is
// in one of three states recorded in SOURCE_MANIFEST.json:
//   identical    byte for byte the v48 file;
//   format-only  reformatted for readability, with the same syntax tree as v48
//                (formatOnly, v48Sha256 kept; the Python files are re-checked
//                here against the website copy when it sits beside this package);
//   diverged     changed on purpose, with the reason in `divergences`.
// Every inherited file is pinned to its recorded hash, so any later change has
// to be declared (scripts/update-manifest.mjs refuses otherwise).
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, access} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {join} from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const website = join(root, '../website-v48');
const sha = async path =>
  createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
const manifest = JSON.parse(await readFile(join(root, 'SOURCE_MANIFEST.json'), 'utf8'));
const divergences = manifest.divergences ?? {};
const inherited = manifest.files.filter(f => f.inheritedV48);
const sideBySide = await access(website).then(
  () => true,
  () => false,
);

test('inherited engine, model and runtime files are identical to v48, format-only or documented divergences', async () => {
  assert.ok(inherited.length > 100);
  for (const file of inherited) {
    const hash = await sha(join(root, file.path));
    if (file.v48Sha256) {
      assert.ok(
        divergences[file.path] || file.formatOnly,
        `${file.path} differs from v48 without being format-only or a documented divergence`,
      );
    }
    assert.equal(
      hash,
      file.sha256,
      `${file.path} changed since it was recorded: declare the change in the manifest`,
    );
    if (sideBySide) {
      assert.equal(
        await sha(join(website, file.path)),
        file.v48Sha256 ?? hash,
        `${file.path} differs from website-v48`,
      );
    }
  }
  for (const path of Object.keys(divergences)) {
    assert.ok(
      inherited.some(f => f.path === path && f.v48Sha256),
      `divergence ${path} is not an inherited file with a v48 hash`,
    );
  }
  assert.equal(manifest.allInheritedFilesMatchV48, !inherited.some(f => f.v48Sha256));
  if (inherited.some(f => f.formatOnly))
    assert.ok(manifest.formatting?.tools, 'format-only files need the formatting record');
});

// Same statements, same expressions, same constants: only layout (and the
// indentation inside docstrings) may differ from the v48 file.
const SAME_TREE = `
import ast, inspect, sys
def tree(path):
    module = ast.parse(open(path, encoding='utf-8').read())
    for node in ast.walk(module):
        body = getattr(node, 'body', None)
        if isinstance(node, (ast.Module, ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)) and body \\
                and isinstance(body[0], ast.Expr) and isinstance(getattr(body[0], 'value', None), ast.Constant) \\
                and isinstance(body[0].value.value, str):
            body[0].value.value = inspect.cleandoc(body[0].value.value)
    return ast.dump(module)
old_root, new_root = sys.argv[1:3]
bad = [path for path in sys.argv[3:] if tree(old_root + '/' + path) != tree(new_root + '/' + path)]
print('\\n'.join(bad))
sys.exit(1 if bad else 0)
`;

test(
  'format-only Python engine files have the same syntax tree as their v48 originals',
  {skip: sideBySide ? false : 'website-v48 is not beside this package'},
  () => {
    const files = inherited.filter(f => f.formatOnly && f.path.endsWith('.py')).map(f => f.path);
    if (!files.length) return;
    const run = spawnSync(process.env.OWB_PYTHON || 'python3', ['-c', SAME_TREE, website, root, ...files], {
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, `syntax tree differs from v48: ${run.stdout}${run.stderr}`);
  },
);
