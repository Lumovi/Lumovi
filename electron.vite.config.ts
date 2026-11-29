import { resolve } from 'node:path'
import tailwindcss from '@tailwindcss/vite'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'electron-vite'
import type { Plugin } from 'vite'
import { coverage } from './scripts/vite-coverage'
import { licenses } from './scripts/vite-licenses'
import { lumoviPlugins } from './scripts/vite-plugins'

const withCoverage = process.env.LUMOVI_COVERAGE === 'true'

/**
 * The dev server injects an inline React Refresh preamble and talks to the page
 * over a websocket, so the Content Security Policy is relaxed for `npm run dev`
 * only. Builds keep the strict policy from index.html.
 */
const devContentSecurityPolicy: Plugin = {
  name: 'lumovi:dev-csp',
  apply: 'serve',
  transformIndexHtml: (html) =>
    html
      .replace("script-src 'self'", "script-src 'self' 'unsafe-inline'")
      .replace("connect-src 'self'", "connect-src 'self' ws: wss:"),
}
/**
 * The page's workers' files, as their builds write them (and any chunk one of them shares): the
 * renderer's workers.json lists them, the one place the desktop's request filter lets a script
 * with no frame come from (src/main/box-requests.ts).
 */
const workerFiles = new Set<string>()
const workerFilesWritten: Plugin = {
  name: 'lumovi:worker-files',
  generateBundle(_options, bundle) {
    for (const file of Object.values(bundle)) workerFiles.add(file.fileName)
  },
}
const workersList: Plugin = {
  name: 'lumovi:workers-list',
  apply: 'build',
  generateBundle() {
    this.emitFile({
      type: 'asset',
      fileName: 'workers.json',
      source: `${JSON.stringify([...workerFiles].sort(), null, 2)}\n`,
    })
  },
}
const alias = { '@shared': resolve('src/shared'), '@backend': resolve('src/backend') }

export default defineConfig({
  main: {
    resolve: { alias },
    plugins: [...coverage('main', withCoverage), licenses(), lumoviPlugins({ code: true })],
    // The chart of Lumovi's metrics stack is built in (src/backend/helm/metrics-stack).
    assetsInclude: ['**/*.tgz'],
    // The tests' stand-ins (backend/sponsor/source.ts) are in test builds only.
    define: { LUMOVI_TEST_BUILD: JSON.stringify(withCoverage) },
    build: {
      externalizeDeps: true,
      sourcemap: withCoverage ? false : 'hidden',
    },
  },
  preload: {
    resolve: { alias },
    plugins: [...coverage('preload', withCoverage), licenses()],
    build: {
      externalizeDeps: true,
      rollupOptions: {
        // Sandboxed preload scripts must be CommonJS.
        output: { format: 'cjs', entryFileNames: '[name].cjs' },
      },
    },
  },
  renderer: {
    resolve: {
      alias: { ...alias, '@renderer': resolve('src/renderer/src') },
    },
    // The tests' stand-in for plugins that came inside the build (hooks/plugins.ts).
    define: { LUMOVI_TEST_BUILD: JSON.stringify(withCoverage) },
    plugins: [
      react(),
      tailwindcss(),
      devContentSecurityPolicy,
      ...coverage('renderer', withCoverage),
      licenses(),
      // (The plugins' files, and never their code: the backend hands a page that.)
      lumoviPlugins(),
      workersList,
    ],
    // A page's workers are bundled as modules, and counted in coverage builds as the page is.
    worker: {
      format: 'es',
      plugins: () => [...coverage('worker', withCoverage), workerFilesWritten],
    },
    build: {
      minify: true,
      sourcemap: false,
    },
  },
})
