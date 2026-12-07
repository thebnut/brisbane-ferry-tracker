/** Where each standalone app's screens are mounted in BrisbaneTransit (also read by modes.config.ts at build time). */
export const MODE_BASES = { ferry: '/ferry', train: '/train', bus: '/bus' } as const
export type MountedMode = keyof typeof MODE_BASES

/**
 * Each mode's hub page as a link: its canonical URL keeps the trailing slash (workers/security.ts canonicalPagePath
 * 301s "/ferry" to "/ferry/"), so links to a hub use these, never a bare MODE_BASES value.
 */
export const MODE_HOMES = { ferry: '/ferry/', train: '/train/', bus: '/bus/' } as const satisfies Record<
  MountedMode,
  `${(typeof MODE_BASES)[MountedMode]}/`
>
