/**
 * The desktop's request filter (src/main/box-requests.ts): what it lets through with no frame to
 * tie a request to, as a worker's own script is asked for, and what a plugin's frame gets.
 */
import { letThrough, ownWorkersOf } from '../../src/main/box-requests.ts'
import { expect, test } from './fixtures.ts'

const PAGE = 'file:///Applications/Lumovi.app/Contents/Resources/app.asar/out/renderer/index.html'
const WORKER =
  'file:///Applications/Lumovi.app/Contents/Resources/app.asar/out/renderer/assets/match.worker-BxewrvyD.js'
const own = ownWorkersOf(
  PAGE,
  ['assets/match.worker-BxewrvyD.js', 'assets/histogram.worker-B9CMQg_b.js'],
  true,
)

/** A frame of a plugin's box, as Electron hands one over (its address, and what holds it). */
const boxFrame = { url: 'lumovi-plugin://trivy/box.html', parent: null } as never
/** One that's gone: asked anything, it throws. */
const gone = new Proxy(
  {},
  {
    get: () => {
      throw new Error('gone')
    },
  },
) as never

test('with no frame, only the page arriving and its own workers’ scripts, each a file the build wrote, exactly', () => {
  const frameless = (url: string, resourceType: string) =>
    letThrough({ url, resourceType, frame: null }, own)
  // The page itself, and a worker's script: through.
  expect(frameless(PAGE, 'mainFrame')).toBe(true)
  expect(frameless(WORKER, 'script')).toBe(true)
  // (As asked for with a query or a fragment: compared without them.)
  expect(frameless(`${WORKER}?worker_file&type=module`, 'script')).toBe(true)
  expect(frameless(`${WORKER}#x`, 'script')).toBe(true)
  // The same file asked for as anything but a script: cancelled.
  for (const type of ['xhr', 'fetch', 'other', 'subFrame', 'image', 'webSocket']) {
    expect(frameless(WORKER, type), type).toBe(false)
  }
  // Any other file of the app, beside them or above, or one only starting as theirs: cancelled.
  for (const url of [
    PAGE.replace('index.html', 'assets/index-abc.js'),
    `${WORKER}.js`,
    `${WORKER}/x`,
    WORKER.replace('/assets/', '/assets/../../main/'),
    WORKER.replace('match.worker-BxewrvyD.js', 'yaml-check.worker-B2gyFXIn.js'),
    'file:///etc/passwd',
  ]) {
    expect(frameless(url, 'script'), url).toBe(false)
  }
  // Anywhere else, by any scheme: cancelled.
  for (const url of [
    'http://localhost:5173/assets/match.worker-BxewrvyD.js',
    'https://example.com/assets/match.worker-BxewrvyD.js',
    'ws://localhost:1234/',
    'wss://example.com/',
    'data:text/javascript,postMessage(1)',
    'blob:file:///0b8e7f9c-1d2e-4f3a-9b8c-7d6e5f4a3b2c',
    'lumovi-plugin://trivy/box.html',
    'not a url',
  ]) {
    expect(frameless(url, 'script'), url).toBe(false)
  }
  // A frame that's gone: only a window's page.
  expect(letThrough({ url: WORKER, resourceType: 'script', frame: gone }, own)).toBe(false)
  expect(letThrough({ url: PAGE, resourceType: 'mainFrame', frame: gone }, own)).toBe(true)
})

test('a plugin’s frame gets its box’s own document, never the page’s workers’ files', () => {
  expect(letThrough({ url: WORKER, resourceType: 'script', frame: boxFrame }, own)).toBe(false)
  expect(
    letThrough({ url: 'https://example.com/', resourceType: 'xhr', frame: boxFrame }, own),
  ).toBe(false)
  expect(
    letThrough(
      { url: 'lumovi-plugin://trivy/box.html', resourceType: 'subFrame', frame: boxFrame },
      own,
    ),
  ).toBe(true)
  expect(
    letThrough(
      { url: 'lumovi-plugin://other/box.html', resourceType: 'subFrame', frame: boxFrame },
      own,
    ),
  ).toBe(false)
})

test('with no list of the build’s workers, none of their scripts is let through', () => {
  const none = ownWorkersOf(PAGE, [], true)
  expect(letThrough({ url: WORKER, resourceType: 'script', frame: null }, none)).toBe(false)
  expect(letThrough({ url: PAGE, resourceType: 'mainFrame', frame: null }, none)).toBe(true)
})

test('under npm run dev, a script with no frame comes only from the development server; never in a packaged app', () => {
  // A packaged app with a development server's address (its environment set so): none.
  const packaged = ownWorkersOf('http://localhost:5173/', [], true)
  expect(
    letThrough(
      {
        url: 'http://localhost:5173/src/features/logs/match.worker.ts',
        resourceType: 'script',
        frame: null,
      },
      packaged,
    ),
  ).toBe(false)
  // Not packaged, with no development server: the page is the build's file, and its list alone.
  const built = ownWorkersOf(PAGE, ['assets/match.worker-BxewrvyD.js'], false)
  expect(letThrough({ url: WORKER, resourceType: 'script', frame: null }, built)).toBe(true)
  expect(
    letThrough({ url: 'http://localhost:5173/x.js', resourceType: 'script', frame: null }, built),
  ).toBe(false)
  // Not packaged, under the development server: its origin's scripts, exactly, and nothing more.
  const dev = ownWorkersOf('http://localhost:5173/', [], false)
  const frameless = (url: string, resourceType: string) =>
    letThrough({ url, resourceType, frame: null }, dev)
  expect(
    frameless(
      'http://localhost:5173/src/features/logs/match.worker.ts?worker_file&type=module',
      'script',
    ),
  ).toBe(true)
  expect(frameless('http://localhost:5173/node_modules/.vite/deps/x.js', 'script')).toBe(true)
  expect(frameless('http://localhost:5173/src/features/logs/match.worker.ts', 'xhr')).toBe(false)
  expect(frameless('http://localhost:5174/x.js', 'script')).toBe(false)
  expect(frameless('https://localhost:5173/x.js', 'script')).toBe(false)
  expect(frameless('http://127.0.0.1:5173/x.js', 'script')).toBe(false)
  // (What has its origin but isn't from it: an object's or a file system's address made there.)
  expect(
    frameless('blob:http://localhost:5173/0b8e7f9c-1d2e-4f3a-9b8c-7d6e5f4a3b2c', 'script'),
  ).toBe(false)
  expect(frameless('filesystem:http://localhost:5173/temporary/x.js', 'script')).toBe(false)
  expect(frameless('https://example.com/x.js', 'script')).toBe(false)
  expect(frameless(WORKER, 'script')).toBe(false)
})
