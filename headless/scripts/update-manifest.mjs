#!/usr/bin/env node
// Refresh SOURCE_MANIFEST.json for the current package contents.
//
// A file inherited from the v48 website is in one of three states:
//   identical    its hash is the v48 hash;
//   format-only  reformatted (black, Prettier) and checked at that time to have
//                the same syntax tree as v48: formatOnly true, v48Sha256 kept;
//   diverged     changed on purpose, with the reason in `divergences`.
// The script refuses to re-record an inherited file that changed without one of
// these being declared (see tests/provenance.test.mjs).
//
//   node scripts/update-manifest.mjs
//   node scripts/update-manifest.mjs --format-only "black 25.9.0, prettier 3.10.2"
//
// Pass --format-only only right after a formatting pass that
// scripts/verify-format.py and scripts/verify-format.mjs have checked.
import {readFile, writeFile, readdir, stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {join, relative} from 'node:path';
import {fileURLToPath} from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manifestPath = join(root, 'SOURCE_MANIFEST.json');
const previous = JSON.parse(await readFile(manifestPath, 'utf8'));
const inherited = new Map(previous.files.filter(f => f.inheritedV48).map(f => [f.path, f]));
const divergences = previous.divergences ?? {};
const flag = process.argv.indexOf('--format-only');
const formatTools = flag >= 0 ? process.argv[flag + 1] : null;
if (flag >= 0 && !formatTools)
  throw new Error('--format-only needs the tools used, for example "black 25.9.0, prettier 3.10.2".');
const skip = new Set([
  'SOURCE_MANIFEST.json',
  'node_modules',
  'results',
  '.venv',
  '.DS_Store',
  '__pycache__',
]);

async function walk(dir) {
  const out = [];
  for (const entry of await readdir(dir, {withFileTypes: true})) {
    if (skip.has(entry.name) || entry.name.endsWith('.pyc') || entry.name.endsWith('.node')) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...(await walk(path)));
    else out.push(path);
  }
  return out;
}

const files = [];
for (const path of (await walk(root)).sort()) {
  const rel = relative(root, path).split('\\').join('/');
  const sha256 = createHash('sha256')
    .update(await readFile(path))
    .digest('hex');
  const original = inherited.get(rel);
  const v48Sha256 = original?.v48Sha256 ?? original?.sha256;
  const entry = {path: rel, bytes: (await stat(path)).size, sha256, inheritedV48: Boolean(original)};
  if (original && v48Sha256 !== sha256) {
    entry.v48Sha256 = v48Sha256;
    if (divergences[rel]) {
      // Diverged on purpose; the reason is in `divergences`.
    } else if (formatTools || (original.formatOnly && original.sha256 === sha256)) {
      entry.formatOnly = true;
    } else {
      throw new Error(
        `Inherited v48 file changed: ${rel}. Restore it, document the divergence (divergences in SOURCE_MANIFEST.json), ` +
          'or, after a verified formatting pass, run with --format-only.',
      );
    }
  }
  files.push(entry);
}

const missing = [...inherited.keys()].filter(path => !files.some(f => f.path === path));
if (missing.length) throw new Error('Inherited files missing: ' + missing.join(', '));
const stale = Object.keys(divergences).filter(path => !files.some(f => f.path === path && f.v48Sha256));
if (stale.length) {
  throw new Error('Divergences listed for files that match v48 or are not inherited: ' + stale.join(', '));
}

const pkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const today = new Date().toISOString().slice(0, 10);
const manifest = {
  ...previous,
  updated: today,
  headlessVersion: pkg.version,
  allInheritedFilesMatchV48: !files.some(f => f.v48Sha256),
  ...(formatTools
    ? {
        formatting: {
          date: today,
          tools: formatTools,
          rule: 'Format-only files have the same syntax tree as their v48 original (checked with scripts/verify-format.py and scripts/verify-format.mjs when they were formatted); docstring indentation and redundant parentheses may differ.',
        },
      }
    : {}),
  files,
};
await writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
console.log(
  JSON.stringify({
    files: files.length,
    inherited: files.filter(f => f.inheritedV48).length,
    identical: files.filter(f => f.inheritedV48 && !f.v48Sha256).length,
    formatOnly: files.filter(f => f.formatOnly).length,
    diverged: files.filter(f => f.v48Sha256 && !f.formatOnly).length,
    headlessVersion: pkg.version,
  }),
);
