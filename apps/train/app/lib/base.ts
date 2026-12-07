/**
 * URL prefix for this app's pages. Empty in the standalone BrisbaneTrain app. BrisbaneTransit mounts the same route modules
 * under "/train" and sets the prefix at build time (Vite define of `import.meta.env.VITE_TRAIN_BASE`), so it is fixed per
 * build, never a runtime mode switch. Canonical URLs (seo.ts) keep the unprefixed paths.
 */
// import.meta.env is absent under tsx (data scripts); Vite replaces the member expression statically.
export const BASE: string = import.meta.env ? (import.meta.env.VITE_TRAIN_BASE ?? '') : ''

/**
 * An in-app link: "/alerts" → "/train/alerts" inside BrisbaneTransit; "/" is this app's home, "/train/" there: the hub's
 * canonical URL keeps its trailing slash (apps/transit/workers/security.ts canonicalPagePath), so a link without it
 * would cost a 301.
 */
export const at = (path: string): string => (BASE ? `${BASE}${path}` : path)
