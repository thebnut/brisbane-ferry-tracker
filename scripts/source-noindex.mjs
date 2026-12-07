// GitHub Pages serves the `main` branch root as it is (AGENTS.md): its only job is hosting schedule-data/latest.json,
// but it also serves this unbuilt index.html at thebnut.github.io/brisbane-ferry-tracker/, with the old title. So the
// source index.html carries a robots noindex, and the Vite build removes it (vite.config.js): the legacy Vercel build,
// its terminal pages and the iOS app are built exactly as before. Pages cannot send an X-Robots-Tag header, and a
// robots.txt in a project site is not at the host root, so crawlers never read it: the meta tag is the only lever.
export const SOURCE_NOINDEX_META = '<meta name="robots" content="noindex, nofollow" data-source-only="" />';

const escaped = SOURCE_NOINDEX_META.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** The tag on its own line, with the HTML comment just above it that explains it (if there is one). */
const BLOCK = new RegExp(`\\n[ \\t]*(?:<!--(?:(?!-->)[\\s\\S])*-->[ \\t]*\\n[ \\t]*)?${escaped}`);

/** The built index.html: the source's noindex (and its comment) removed. Throws if it is missing, so they can't drift. */
export function stripSourceNoindex(html) {
  if (!BLOCK.test(html)) throw new Error('source-noindex: the source-only robots meta is not in index.html');
  return html.replace(BLOCK, '');
}
