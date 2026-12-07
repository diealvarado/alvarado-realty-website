#!/usr/bin/env node
/**
 * Regenerates src/data/subdivision-lastmods.json from full git history.
 * Used as a fallback when a build has a shallow clone (#58).
 * Run after changing any subdivision data, page, or parent city file:
 *   npm run lastmods
 */
import { execSync } from 'node:child_process';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
process.chdir(root);

function isShallow() {
  try {
    return execSync('git rev-parse --is-shallow-repository', { encoding: 'utf8' }).trim() === 'true';
  } catch {
    return false;
  }
}

if (isShallow()) {
  console.error('npm run lastmods needs a full git clone; this checkout is shallow.');
  process.exit(1);
}

// Same source set lastmodFor() consults for /areas/*/subdivisions/ URLs.
function sourceFiles() {
  const files = [];
  const dataDir = 'src/data/subdivisions';
  if (existsSync(dataDir)) {
    for (const f of readdirSync(dataDir).filter((n) => n.endsWith('.ts') && n !== 'types.ts')) {
      files.push(`${dataDir}/${f}`);
    }
  }
  if (existsSync('src/data/flowerMoundSubdivisions.ts')) {
    files.push('src/data/flowerMoundSubdivisions.ts');
  }
  if (existsSync('src/pages/areas/flower-mound/subdivisions/index.astro')) {
    files.push('src/pages/areas/flower-mound/subdivisions/index.astro');
  }
  const areasDir = 'src/content/areas';
  if (existsSync(areasDir)) {
    for (const f of readdirSync(areasDir).filter((n) => n.endsWith('.md'))) {
      files.push(`${areasDir}/${f}`);
    }
  }
  return files.sort();
}

const out = {};
const missing = [];
for (const file of sourceFiles()) {
  const raw = execSync(`git log -1 --format=%cI -- "${file}"`, { encoding: 'utf8' }).trim();
  if (!raw) {
    missing.push(file);
    continue;
  }
  out[file] = new Date(raw).toISOString();
}

if (missing.length) {
  console.error('No git date for:');
  for (const f of missing) console.error('  ' + f);
  process.exit(1);
}

const dest = 'src/data/subdivision-lastmods.json';
writeFileSync(dest, JSON.stringify(out, null, 2) + '\n');
console.log(`Wrote ${Object.keys(out).length} lastmods to ${dest}`);
