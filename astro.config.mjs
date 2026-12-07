// @ts-check
import { defineConfig } from 'astro/config';
import mdx from '@astrojs/mdx';
import sitemap from '@astrojs/sitemap';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';

const buildDate = new Date().toISOString();

/**
 * Committed lastmods for subdivision sources (#58). Used when `git log` cannot
 * see the file's history — Netlify (and other CI) builds often use a shallow
 * clone, so git would otherwise return empty and lastmod would fall back to
 * the build timestamp. Prefer live git dates when history is available; keep
 * this map in sync when a listed file is updated.
 */
const subdivisionLastmodFallback = existsSync('src/data/subdivision-lastmods.json')
  ? JSON.parse(readFileSync('src/data/subdivision-lastmods.json', 'utf8'))
  : {};

/** True when this checkout does not have full history (e.g. Netlify). */
function isShallowRepo() {
  try {
    return execSync('git rev-parse --is-shallow-repository', { encoding: 'utf8' }).trim() === 'true';
  } catch {
    return false;
  }
}
const shallowRepo = isShallowRepo();

/**
 * Last git commit date for a file, or the committed fallback, or null.
 * On a shallow clone, `git log -- file` attributes every file to HEAD, which
 * would move lastmods on every deploy. Prefer the committed fallback map in
 * that case; use git only when history is complete, or when the file is not
 * in the map (new source).
 */
function gitDate(file) {
  if (shallowRepo && subdivisionLastmodFallback[file]) {
    return subdivisionLastmodFallback[file];
  }
  try {
    const out = execSync(`git log -1 --format=%cI -- "${file}"`, { encoding: 'utf8' }).trim();
    if (out) return new Date(out).toISOString();
  } catch {
    // git missing, or the file has no history in this clone
  }
  return subdivisionLastmodFallback[file] || null;
}

/** Frontmatter updatedDate/pubDate from a content file, or null. */
function frontmatterDate(file) {
  const fm = readFileSync(file, 'utf8').match(/^---\n([\s\S]*?)\n---/);
  if (!fm) return null;
  const m = fm[1].match(/^updatedDate:\s*["']?([^"'\n]+)/m) || fm[1].match(/^pubDate:\s*["']?([^"'\n]+)/m);
  const d = m ? new Date(m[1].trim()) : null;
  return d && !isNaN(d.getTime()) ? d.toISOString() : null;
}

/** lastmod: content pubDate/updatedDate (insights), else git date of the source file, else build date. */
function lastmodFor(url) {
  const path = new URL(url).pathname.replace(/^\/|\/$/g, '');
  const candidates = [];
  const insight = path.match(/^insights\/(.+)$/);
  const area = path.match(/^areas\/([^/]+)$/);
  const areaSub = path.match(/^areas\/([^/]+)\/subdivisions$/);
  // /insights/ index: newest insight pubDate/updatedDate, so it moves when a post is added (#29).
  if (path === 'insights') {
    const dir = 'src/content/insights';
    const dates = readdirSync(dir)
      .filter((f) => /\.mdx?$/.test(f))
      .map((f) => frontmatterDate(`${dir}/${f}`))
      .filter(Boolean)
      .sort();
    if (dates.length) return dates[dates.length - 1];
  }
  if (insight) {
    for (const ext of ['md', 'mdx']) {
      const f = `src/content/insights/${insight[1]}.${ext}`;
      if (existsSync(f)) {
        const d = frontmatterDate(f);
        if (d) return d;
        candidates.push(f);
      }
    }
  }
  if (area) candidates.push(`src/content/areas/${area[1]}.md`);
  // /areas/*/subdivisions/ (#58): do not use the shared [slug] template or the
  // build timestamp. Prefer a dedicated page file (Flower Mound), then the
  // city subdivision data file, then the parent city content file.
  if (areaSub) {
    const slug = areaSub[1];
    candidates.push(
      `src/pages/areas/${slug}/subdivisions.astro`,
      `src/pages/areas/${slug}/subdivisions/index.astro`,
    );
    if (slug === 'flower-mound') {
      candidates.push('src/data/flowerMoundSubdivisions.ts');
    }
    candidates.push(`src/data/subdivisions/${slug}.ts`, `src/content/areas/${slug}.md`);
  }
  if (path === '') candidates.push('src/pages/index.astro');
  candidates.push(`src/pages/${path}.astro`, `src/pages/${path}/index.astro`);
  for (const f of candidates) {
    if (!existsSync(f)) continue;
    const useFrontmatter = Boolean(area) || Boolean(areaSub && f.startsWith('src/content/areas/'));
    const d = (useFrontmatter ? frontmatterDate(f) : null) || gitDate(f);
    if (d) return d;
  }
  return buildDate;
}

export default defineConfig({
  site: 'https://alvaradorealtygroup.com',
  integrations: [
    mdx(),
    // /rental-tour pages are noindex (sent directly to renters); keep them out of the sitemap.
    sitemap({
      // /thank-you/ is a noindex form confirmation (#29); keep it out too.
      filter: (page) => {
        const p = new URL(page).pathname;
        return !p.startsWith('/rental-tour') && !p.startsWith('/thank-you');
      },
      serialize(item) {
        item.lastmod = lastmodFor(item.url);
        return item;
      },
    }),
  ],
  output: 'static',
});
