import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { createReadStream, existsSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'
import { seoShellHtml } from './src/utils/seoContent.js'
import { stripSourceNoindex } from './scripts/source-noindex.mjs'

const rootDir = path.dirname(fileURLToPath(import.meta.url))
const LOCAL_SCHEDULE_PATH = '/schedule-data/latest.json'

// Local-only (dev server and `vite preview`): serve the repo's daily-updated
// schedule-data/latest.json at the URL the app requests on localhost. Previously
// a stale copy lived in public/, which drifted from the real data and was
// shipped in every deploy. Production never hits this path (it uses the GitHub
// Pages URL, see src/utils/environment.js).
function localScheduleMiddleware(req, res, next) {
  if (req.url?.split('?')[0] !== LOCAL_SCHEDULE_PATH) return next()
  const file = path.join(rootDir, 'schedule-data', 'latest.json')
  if (!existsSync(file)) {
    res.statusCode = 404
    res.end('schedule-data/latest.json not found — run `git pull` or the schedule processor')
    return
  }
  res.setHeader('Content-Type', 'application/json')
  res.setHeader('Cache-Control', 'no-store')
  createReadStream(file).pipe(res)
}

// `vite preview` only: serve the generated dist/terminal/<slug>/index.html for
// /terminal/<slug> without a trailing slash, like the vercel.json rewrite.
function terminalPageMiddleware(req, res, next) {
  const match = /^\/terminal\/([a-z0-9-]+)$/.exec(req.url?.split('?')[0] || '')
  if (match) req.url = `/terminal/${match[1]}/index.html`
  next()
}

function serveLocalSchedule() {
  return {
    name: 'serve-local-schedule',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(localScheduleMiddleware)
    },
    configurePreviewServer(server) {
      server.middlewares.use(localScheduleMiddleware)
      server.middlewares.use(terminalPageMiddleware)
    },
  }
}

// Bake crawlable content (h1, intro, terminal links) plus a static copy of the
// loading screen into #root, so it is in the raw HTML. React's createRoot
// replaces it on mount. See src/utils/seoContent.js.
function seoShell() {
  return {
    name: 'seo-shell',
    transformIndexHtml(html) {
      const empty = '<div id="root"></div>'
      if (!html.includes(empty)) throw new Error('seo-shell: <div id="root"></div> not found in index.html')
      return html.replace(empty, `<div id="root">${seoShellHtml()}</div>`)
    },
  }
}

// The source index.html is noindex for its unbuilt copy on GitHub Pages; the built app is not
// (scripts/source-noindex.mjs). Dev server too, so it shows what the build does.
function sourceNoindex() {
  return {
    name: 'source-noindex',
    transformIndexHtml: stripSourceNoindex,
  }
}

// https://vite.dev/config/
export default defineConfig({
  plugins: [react(), serveLocalSchedule(), seoShell(), sourceNoindex()],
  server: {
    proxy: {
      '/api/gtfs-proxy': {
        target: 'https://gtfsrt.api.translink.com.au',
        changeOrigin: true,
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            // Extract endpoint from query parameter
            const url = new URL(req.url, 'http://localhost');
            const endpoint = url.searchParams.get('endpoint');
            if (endpoint) {
              // Rewrite the path to the actual API endpoint
              proxyReq.path = `/api/realtime/SEQ/${endpoint}`;
            }
          });
        }
      },
      '/api/gtfs-static': {
        target: 'https://gtfsrt.api.translink.com.au',
        changeOrigin: true,
        rewrite: () => '/GTFS/SEQ_GTFS.zip'
      }
    }
  }
})
