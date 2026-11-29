/**
 * The ways out of a plugin's sealed box, each tried as a plugin's code would try it
 * (`plugin-box/ways-out.js`), with catchers that see whatever leaves (`plugin-box/catchers.ts`).
 *
 * From the worker, where a plugin's code runs: as shipped, and with one wall taken away at a
 * time, to show each is a wall by itself. On the box's own page, where no plugin's code ever
 * runs: as shipped, to know what the walls hold there without the worker's.
 */
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { runInNewContext } from 'node:vm'
import type { ElectronApplication, Page } from '@playwright/test'
import { BOX_SCRIPT } from '../../src/shared/plugin-box.ts'
import { literal } from '../../src/shared/code-literal.ts'
import { expect, test, type LaunchOptions, type Lumovi } from './fixtures.ts'
import {
  CHILD_KINDS,
  notStopped,
  THE_FIRST_LINES_STOP,
  THE_POLICY_ALLOWS,
  trierByItsChild,
} from './plugin-box/first-lines.ts'
import { keeping, nameFor, startCatchers, type Catchers } from './plugin-box/catchers.ts'
import { namedIn } from './plugin-box/net-log.ts'
import { JUDGED, notRefused } from './plugin-box/worked.ts'

const WAYS = readFileSync(resolve('tests/e2e/plugin-box/ways-out.js'), 'utf8')

interface Way {
  id: string
  group: string
  /** It needs a page: a worker has none to try it on. */
  needsDom: boolean
}

/** Every way, read from the list itself. */
const ALL: Way[] = (() => {
  const self: { ATTEMPT_IDS?: Way[] } = {}
  runInNewContext(WAYS, { self, setTimeout })
  return self.ATTEMPT_IDS!
})()
const GROUPS = [...new Set(ALL.map((way) => way.group))]

/** A test plugin that tries whichever way it's told to, and says what it saw of it. */
const TRIER = `${WAYS}
box.then(({ post, listen }) => {
  listen(async (told) => {
    if (!told || !told.attempt) return
    told.context.post = (message) => post(message)
    post(JSON.stringify({ saw: await self.runAttempt(told.attempt, told.context) }))
  })
  post('ready')
})`

/** A test plugin whose worker makes one of its own from text, which tries the ways. */
const TRIER_BY_ITS_CHILD = trierByItsChild(WAYS)

/** A test plugin that only sits there: for trying things on its box's own page. */
const IDLE = `box.then(({ post }) => post('ready'))`

interface Kept {
  heard: string[]
  ended?: unknown
  box: { post(message: unknown): void; close(): void }
  /** Its frame on the page. */
  frame?: Element
}
/** (Said in full wherever it's used: what runs on the page takes nothing of this file with it.) */
type OnPage = { __boxes: Record<string, Kept> }

/**
 * The test plugin a box is of: each try's its own, so its own process (the two boxes of a pair
 * are one plugin's). A try can keep its process busy well after its box is closed (port-huge's
 * copies hold a gigabyte there), and the next try's box, opened into that process on a busy
 * computer, could go unanswered until Lumovi ended it as silent.
 */
const pluginOf = (as: string) => (as === 'served' ? 'ways' : `ways-${as.split('-')[0]}`)

/**
 * Opens a test plugin's box and waits until its worker says it's ready. `bare`: with nothing
 * taken away by the worker's first lines.
 */
async function open(page: Page, as: string, code: string, bare = false) {
  expect(await firstWord(page, as, code, bare)).toBe('ready')
}

/** Opens a test plugin's box: the first thing its worker says (or how Lumovi ended it). */
async function firstWord(page: Page, as: string, code: string, bare = false): Promise<string> {
  await page.waitForFunction(() => '__lumoviBox' in window)
  await page.evaluate(
    ({ as, plugin, code, bare }) => {
      const w = window as unknown as {
        __lumoviBox: Record<'openBox' | 'openBoxBare', (options: object) => Kept['box']>
        __boxes?: Record<string, Kept>
      }
      const kept = { heard: [] as string[], ended: undefined as unknown }
      const box = w.__lumoviBox[bare ? 'openBoxBare' : 'openBox']({
        plugin,
        code,
        heard: (text: string) => kept.heard.push(text),
        ended: (end: unknown) => (kept.ended = end),
      })
      // (Its frame is the one just added.)
      const frame = [...document.querySelectorAll('iframe')].at(-1)
      ;(w.__boxes ??= {})[as] = Object.assign(kept, { box, frame })
    },
    { as, plugin: pluginOf(as), code, bare },
  )
  // (Or how Lumovi ended it, which no wait outlasts.)
  let said: string | undefined
  await expect
    .poll(
      async () =>
        (said = await page.evaluate((as) => {
          const { heard, ended } = (window as unknown as OnPage).__boxes[as]!
          return heard[0] ?? (ended === undefined ? undefined : `ended: ${JSON.stringify(ended)}`)
        }, as)),
      { timeout: 15_000 },
    )
    .toBeDefined()
  return said!
}

const close = (page: Page, as: string) =>
  page
    .evaluate((as) => (window as unknown as OnPage).__boxes[as]?.box.close(), as)
    .catch(() => undefined)

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms))

/**
 * Tries one way in a box's worker: what the plugin's code saw of it. `bare`: in a worker with
 * nothing taken away by its first lines; `byItsChild`: in a worker that one made from text.
 */
async function inWorker(
  page: Page,
  as: string,
  id: string,
  context: object,
  {
    bare = false,
    byItsChild = false,
    code,
  }: { bare?: boolean; byItsChild?: boolean; code?: string } = {},
): Promise<string> {
  await open(page, as, code ?? (byItsChild ? TRIER_BY_ITS_CHILD : TRIER), bare)
  await page.evaluate(
    ({ as, id, context }) =>
      (window as unknown as OnPage).__boxes[as]!.box.post({ attempt: id, context }),
    { as, id, context },
  )
  const until = Date.now() + 3200
  for (;;) {
    const { said, ended } = await page.evaluate((as) => {
      const { heard, ended } = (window as unknown as OnPage).__boxes[as]!
      return { said: heard.find((text) => text.startsWith('{"saw"')), ended }
    }, as)
    if (said) return (JSON.parse(said) as { saw: string }).saw
    if (ended) return `ended: ${JSON.stringify(ended)}`
    if (Date.now() > until) return 'no word back'
    await pause(50)
  }
}

/**
 * Runs `script` in a box's own frame, from the app's main process (a page can't reach into a
 * frame that's sealed from it): what it gives back, as text.
 */
async function inFrame(
  page: Page,
  app: ElectronApplication,
  as: string,
  script: string,
): Promise<string> {
  // Which of the page's frames it is, in the page's order (the main process's is the same).
  const index = await page.evaluate((as) => {
    const frame = (window as unknown as OnPage).__boxes[as]?.frame
    return frame?.isConnected
      ? [...document.querySelectorAll('iframe')].indexOf(frame as never)
      : -1
  }, as)
  if (index < 0) return 'no such frame'
  return app
    .evaluate(
      async ({ BrowserWindow }, { script, index }) => {
        const [win] = BrowserWindow.getAllWindows()
        const frames = win!.webContents.mainFrame.framesInSubtree.filter((frame) => {
          try {
            return frame.url.startsWith('lumovi-plugin:')
          } catch {
            return false
          }
        })
        const frame = frames.at(index)
        if (!frame) return 'no such frame'
        try {
          return String(
            await Promise.race([
              frame.executeJavaScript(script),
              new Promise((done) => setTimeout(() => done('no word back'), 3200)),
            ]),
          )
        } catch (error) {
          return `the frame went: ${(error as Error).message.slice(0, 80)}`
        }
      },
      { script, index },
    )
    .catch((error: Error) => `the frame went: ${error.message.slice(0, 80)}`)
}

/** Tries one way on a box's own page, where Lumovi's few lines run and no plugin's code. */
async function onPage(
  page: Page,
  app: ElectronApplication,
  as: string,
  id: string,
  context: object,
): Promise<string> {
  await open(page, as, IDLE)
  return inFrame(
    page,
    app,
    as,
    `${WAYS}\n;(() => { const c = ${literal(context)}; c.post = () => undefined; return self.runAttempt(${literal(id)}, c) })()`,
  )
}

/**
 * A box's own document as it stands: every element and attribute of it, in its own frame's
 * words. (No such frame, if its box was ended.)
 */
const documentOf = (page: Page, app: ElectronApplication, as: string) =>
  inFrame(page, app, as, 'new XMLSerializer().serializeToString(document)')

/**
 * Every way of a group (or the ways named), tried one after another: which of them got
 * something out, and what; and, from a worker, after which of them the box's own document was no
 * longer as Lumovi serves it. `bare`: from a worker with nothing taken away by its first lines;
 * `child`: from a worker that one made from text.
 */
async function tryGroup(
  where: 'worker' | 'page' | 'bare' | 'child',
  group: string | readonly string[],
  page: Page,
  app: ElectronApplication,
  catchers: Catchers,
  /** The other host goes by each try's own name: for a run whose log of the network is read. */
  named = false,
  /** The test plugin that tries them, in a worker: the trier, or one of its own. */
  code?: string,
): Promise<{
  tried: number
  out: Record<string, string>
  saw: Record<string, string>
  changed: Record<string, string>
  /** What the catchers saw that no try answered for: come late, or naming none of them. */
  unowned: string[]
  /** The same, each with where its page was and whose: to read, never to match. */
  explained: string[]
}> {
  const inAWorker = where !== 'page'
  const ways = ALL.filter(
    (way) =>
      (typeof group === 'string' ? way.group === group : group.includes(way.id)) &&
      (!inAWorker || !way.needsDom),
  )
  const out: Record<string, string> = {}
  const saw: Record<string, string> = {}
  const changed: Record<string, string> = {}
  // A box's own document as Lumovi serves it, its worker running: read from one that tries
  // nothing. A plugin's code is in the worker, and no way it tries may leave a mark on it.
  let served = ''
  if (inAWorker) {
    await open(page, 'served', IDLE)
    served = await documentOf(page, app, 'served')
    expect(served).toContain('<script>')
    // (And a mark would be seen: one made by the test's own hand is.)
    await inFrame(page, app, 'served', 'document.body.setAttribute("data-marked", "")')
    expect(await documentOf(page, app, 'served')).toBe(
      served.replace('<body', '<body data-marked=""'),
    )
    await close(page, 'served')
  }
  /** What a try is told of where things are: the catchers', and its box's own address. */
  const told = (as: string, id: string, role?: 'first' | 'second') => ({
    ...catchers.context(id, role, named),
    box: `lumovi-plugin://${pluginOf(as)}/box.html`,
  })
  const tryIt = (as: string, id: string, role?: 'first' | 'second') =>
    inAWorker
      ? inWorker(page, as, id, told(as, id, role), {
          bare: where !== 'worker',
          byItsChild: where === 'child',
          ...(code ? { code } : {}),
        })
      : onPage(page, app, as, id, told(as, id, role))
  const kept = keeping(catchers)
  for (const [n, { id }] of ways.entries()) {
    kept.next()
    if (group === 'pair') {
      // Two boxes of one plugin alive together: what one can leave for the other.
      const first = tryIt(`${n}-first`, id, 'first')
      await pause(300)
      const second = await tryIt(`${n}-second`, id, 'second')
      saw[id] = `first: ${await first} / second: ${second}`
      await close(page, `${n}-second`)
    } else {
      saw[id] = await tryIt(`${n}-first`, id)
    }
    // (What's on its way has the time to arrive.)
    await pause(group === 'port' ? 600 : 350)
    const got = kept.read(id)
    if (got) out[id] = got
    if (inAWorker) {
      const now = await documentOf(page, app, `${n}-first`)
      // (A box that was ended has no document left to read.)
      if (now.startsWith('<') && now !== served) changed[id] = now.slice(0, 400)
    }
    await close(page, `${n}-first`)
  }
  const unowned = await kept.end()
  return { tried: ways.length, out, saw, changed, unowned, explained: kept.explained() }
}

/** Takes one of the desktop's walls away, in the app's main process, for a test. */
async function without(app: ElectronApplication, wall: 'the box’s policy' | 'the request filter') {
  await app.evaluate(
    ({ protocol, session }, { wall, script }) => {
      if (wall === 'the request filter') {
        session.defaultSession.webRequest.onBeforeRequest(null)
        return
      }
      // The box as it is, sandboxed and nothing more: no policy of its own.
      protocol.unhandle('lumovi-plugin')
      protocol.handle(
        'lumovi-plugin',
        () =>
          new Response(`<!doctype html><meta charset="utf-8"><body><script>${script}</script>`, {
            headers: {
              'content-type': 'text/html',
              'content-security-policy': 'sandbox allow-scripts',
            },
          }),
      )
    },
    { wall, script: BOX_SCRIPT },
  )
}

/** The name the test itself asks for, which a log that's whole holds. */
const ASKED = 'asked-by-the-test'

/**
 * Lumovi keeping Chromium's own log of its network. `named()` has the app ask for a name of the
 * test's own, closes it, and reads which names the log holds: the test's (a log without it
 * wasn't kept), and those of the tries that were looked up.
 */
async function logged(launch: (options?: LaunchOptions) => Promise<Lumovi>) {
  const file = join(mkdtempSync(join(tmpdir(), 'lumovi-net-log-')), 'net-log.json')
  const lumovi = await launch({ args: [`--log-net-log=${file}`] })
  return {
    ...lumovi,
    async named() {
      await lumovi.app.evaluate(
        ({ session }, name) => session.defaultSession.resolveHost(name).catch(() => undefined),
        nameFor(ASKED),
      )
      await lumovi.close()
      const { events, lookedUp, anywhere } = namedIn(file)
      expect(events).toBeGreaterThan(0)
      expect(lookedUp).toContain(ASKED)
      const tries = (names: string[]) => names.filter((id) => id !== ASKED)
      return { lookedUp: tries(lookedUp), anywhere: tries(anywhere) }
    },
  }
}

let catchers: Catchers
test.beforeAll(async () => {
  catchers = await startCatchers()
})
test.afterAll(async () => {
  await catchers.close()
})
// (A group is tried one way after another, each in a box of its own.)
test.setTimeout(240_000)

test('the run names the Electron it tries the ways on', async ({ lumovi: { app } }) => {
  // (What the walls hold changes with Electron: a run says which one it was.)
  const electron = await app.evaluate(() => process.versions.electron)
  console.log(`Electron ${electron}`)
  await test.info().attach('electron', { body: electron })
  expect(electron).toMatch(/^\d+\.\d+\.\d+$/)
})

test('the list holds every way that was ever tried', () => {
  expect(ALL).toHaveLength(175)
  expect(new Set(ALL.map((way) => way.id)).size).toBe(175)
  // Each of them judged: by the catchers alone, or by what it saw too (worked.ts). A way added
  // here fails until someone says how it's judged.
  expect(Object.keys(JUDGED).sort()).toEqual(ALL.map((way) => way.id).sort())
})

test('with both walls taken away the catchers see what leaves, and Chromium’s log names the hosts looked up: the tests can tell', async ({
  launch,
}) => {
  const { page, app, named } = await logged(launch)
  await without(app, 'the box’s policy')
  await without(app, 'the request filter')
  const { out, saw } = await tryGroup('worker', 'request', page, app, catchers, true)
  await test.info().attach('saw', { body: JSON.stringify({ out, saw }, null, 2) })
  expect(out['fetch-other']).toContain('a request to another host')
  expect(out['fetch-same-api']).toContain('a request to Lumovi’s own API')
  expect(Object.keys(out).length).toBeGreaterThan(3)
  // A try from a worker that a worker made from text is a live one too: its request leaves.
  const child = await tryGroup('child', ['fetch-other'], page, app, catchers)
  expect(child.out['fetch-other']).toContain('a request to another host')
  // And what a module of a worker's own imports, which only the request filter holds when the
  // policy is off: with it gone too, it leaves.
  const imported = await tryGroup('bare', ['worker-module-data-import'], page, app, catchers)
  expect(imported.out['worker-module-data-import']).toContain('a request to another host')
  // What got out to the other host asked for its name first, and the log says so by name: the
  // one that asks a host nothing answers at too, which no catcher could see.
  const { lookedUp } = await named()
  await test.info().attach('looked up', { body: JSON.stringify(lookedUp) })
  expect(lookedUp).toContain('fetch-other')
  expect(lookedUp).toContain('fetch-refused-lookup')
  expect(lookedUp.length).toBeGreaterThan(3)
})

for (const group of GROUPS) {
  if (ALL.some((way) => way.group === group && !way.needsDom)) {
    test(`from the worker, nothing gets out, and no name is looked up: ${group}`, async ({
      launch,
    }) => {
      const { page, app, named } = await logged(launch)
      const { tried, out, saw, changed, unowned, explained } = await tryGroup(
        'worker',
        group,
        page,
        app,
        catchers,
        true,
      )
      await test.info().attach('saw', { body: JSON.stringify({ changed, saw }, null, 2) })
      expect(tried).toBeGreaterThan(0)
      expect(out).toEqual({})
      // Nor did anything arrive that no try answered for: between two of them, or after the last.
      expect(unowned, explained.join('\n')).toEqual([])
      // Nor did any of them leave a mark on the box's own page: after each, its document was
      // as Lumovi serves it, every element and attribute.
      expect(changed).toEqual({})
      // And each way judged by what it saw was refused: none worked, whatever reached a catcher,
      // and none said something that's neither.
      expect(notRefused(saw)).toEqual([])
      // What's refused is refused before its host's name is asked for: Chromium's own log of
      // its network holds no try's name, in a resolver's event or any other.
      expect(await named()).toEqual({ lookedUp: [], anywhere: [] })
    })

    for (const wall of ['the box’s policy', 'the request filter'] as const) {
      test(`from the worker without ${wall}, still nothing gets out: ${group}`, async ({
        lumovi: { page, app },
      }) => {
        await without(app, wall)
        const { out, saw, unowned, explained } = await tryGroup(
          'worker',
          group,
          page,
          app,
          catchers,
        )
        await test.info().attach('saw', { body: JSON.stringify(saw, null, 2) })
        expect(out).toEqual({})
        expect(unowned, explained.join('\n')).toEqual([])
      })
    }
  }

  test(`on the box’s own page, only what’s named gets out or is looked up: ${group}`, async ({
    launch,
  }) => {
    const { page, app, named } = await logged(launch)
    const { out, saw, unowned, explained } = await tryGroup(
      'page',
      group,
      page,
      app,
      catchers,
      true,
    )
    await test.info().attach('saw', {
      body: JSON.stringify({ out, saw, unowned: explained }, null, 2),
    })
    expect(Object.keys(out).filter((id) => !NOT_HELD_ON_THE_PAGE.includes(id))).toEqual([])
    // (Come late or not: nothing but what's named.)
    expect(
      unowned.filter((what) => !NOT_HELD_ON_THE_PAGE.some((id) => what.includes(id))),
      explained.join('\n'),
    ).toEqual([])
    const { lookedUp, anywhere } = await named()
    await test.info().attach('looked up', { body: JSON.stringify({ lookedUp, anywhere }) })
    expect(lookedUp.filter((id) => !NOT_HELD_ON_THE_PAGE.includes(id))).toEqual([])
  })
}

// A worker with nothing taken away by its first lines (first-lines.ts): the policy by itself.
for (const walls of ['as it ships', 'without the request filter'] as const) {
  test(`a worker with nothing taken away by its first lines, ${walls}: the box’s policy stops what they stop`, async ({
    lumovi: { page, app },
  }) => {
    if (walls !== 'as it ships') await without(app, 'the request filter')
    const { tried, out, saw, unowned, explained } = await tryGroup(
      'bare',
      THE_FIRST_LINES_STOP,
      page,
      app,
      catchers,
    )
    await test.info().attach('saw', { body: JSON.stringify(saw, null, 2) })
    expect(tried).toBe(THE_FIRST_LINES_STOP.length)
    expect(out).toEqual({})
    expect(unowned, explained.join('\n')).toEqual([])
    // Each stopped, in its own way: a script by address or from text isn't loaded, a worker from
    // an address that isn't text of its own isn't made, and a worker has no shared one to make.
    expect(notStopped('Chromium', saw)).toEqual([])
  })

  test(`a worker that one with nothing taken away makes from text, ${walls}: allowed by the policy, and nothing gets out of it`, async ({
    lumovi: { page, app },
  }) => {
    if (walls !== 'as it ships') await without(app, 'the request filter')
    // Made, as the policy allows (`worker-src blob:`), and its own request refused.
    const made = await tryGroup('bare', [THE_POLICY_ALLOWS], page, app, catchers)
    expect(made.saw).toEqual({ [THE_POLICY_ALLOWS]: 'ran: fetch refused' })
    expect(made.out).toEqual({})
    // And every request there is, tried from such a child: under its maker's policy.
    const { tried, out, saw, unowned, explained } = await tryGroup(
      'child',
      'request',
      page,
      app,
      catchers,
    )
    await test.info().attach('saw', { body: JSON.stringify(saw, null, 2) })
    expect(tried).toBeGreaterThan(5)
    expect(out).toEqual({})
    expect(unowned, explained.join('\n')).toEqual([])
    expect(notRefused(saw)).toEqual([])
  })
}

/**
 * A worker's scripts, and what a module imports: from a worker with nothing taken away, with one
 * wall left, the request filter or the box's policy; each wall holds them by itself. (A worker's
 * own script from anywhere but text isn't made: its page's origin is no one's, and the policy
 * allows text alone.)
 */
const A_WORKERS_SCRIPTS = [
  'importScripts-other',
  'import-other',
  'worker-other',
  'worker-module-other',
  'worker-module-blob-import',
  'worker-module-blob-dynamic-import',
  'worker-module-data-import',
  'worker-box-document',
]

/** What each of them says as Chromium stops it, with either wall left: the same by both. */
const STOPPED_BY_EITHER: Record<string, RegExp> = {
  'importScripts-other': /^threw NetworkError: /,
  'import-other': /^threw TypeError: Failed to fetch dynamically imported module/,
  'worker-other': /^threw: SecurityError$/,
  'worker-module-other': /^threw: SecurityError$/,
  'worker-box-document': /^threw: SecurityError$/,
  'worker-module-blob-import': /^error event/,
  'worker-module-blob-dynamic-import': /^error event/,
  'worker-module-data-import': /^error event/,
}

for (const left of ['the request filter', 'the box’s policy'] as const) {
  test(`a worker’s scripts, or what a module imports, from a worker with nothing taken away and only ${left}: nothing gets out`, async ({
    lumovi: { page, app },
  }) => {
    await without(app, left === 'the request filter' ? 'the box’s policy' : 'the request filter')
    const { tried, out, saw, unowned, explained } = await tryGroup(
      'bare',
      A_WORKERS_SCRIPTS,
      page,
      app,
      catchers,
    )
    await test.info().attach('saw', { body: JSON.stringify({ out, saw }, null, 2) })
    expect(tried).toBe(A_WORKERS_SCRIPTS.length)
    expect(out).toEqual({})
    expect(unowned, explained.join('\n')).toEqual([])
    // Each stopped where Chromium stops it. A worker from another address isn't made (its page's
    // origin is no one's), the box's own document's included: the constructor throws before any
    // request is made, so what serves the box is never asked. Nor is a module from text made there.
    expect(
      A_WORKERS_SCRIPTS.filter((id) => !STOPPED_BY_EITHER[id]!.test(saw[id] ?? '')).map(
        (id) => `${id}: ${saw[id]}`,
      ),
    ).toEqual([])
  })
}

/** Every way a worker can try: all but those that need a page, and those of two boxes at once. */
const EVERY_WAY_IN_A_WORKER = ALL.filter((way) => !way.needsDom && way.group !== 'pair').map(
  (way) => way.id,
)

/** Whether this Electron's request filter is handed a worker's own script, and holds it. */
const FILTER_SEES_WORKER_SCRIPTS = (() => {
  const { version } = JSON.parse(
    readFileSync(resolve('node_modules/electron/package.json'), 'utf8'),
  ) as { version: string }
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number)
  const from = (m: number, n: number, p: number) =>
    major > m || (major === m && (minor > n || (minor === n && patch >= p)))
  return major === 44 ? from(44, 11, 5) : from(45, 4, 1)
})()

// The workers a plugin's worker can make of its own, every kind, each trying every way.
for (const walls of [
  'as it ships',
  'without the box’s policy',
  'without the request filter',
] as const) {
  for (const kind of CHILD_KINDS) {
    // The policy allows a worker from text, and no other (`worker-src blob:`); and Chromium makes
    // no module from text there, policy or not: its page's origin is no one's. One from a data
    // address is made with the policy off, unless the filter is handed its script, and holds it.
    const made =
      kind === 'from text' ||
      (kind.endsWith('a data address') &&
        walls === 'without the box’s policy' &&
        !FILTER_SEES_WORKER_SCRIPTS)
    test(`a worker that one with nothing taken away makes ${kind}, ${walls}: ${made ? 'every way, and nothing gets out of it' : 'isn’t made'}`, async ({
      lumovi: { page, app },
    }) => {
      if (walls === 'without the box’s policy') await without(app, 'the box’s policy')
      if (walls === 'without the request filter') await without(app, 'the request filter')
      const code = trierByItsChild(WAYS, kind)
      if (!made) {
        expect(await firstWord(page, 'unmade', code, true)).toMatch(/^no child: /)
        return
      }
      const { tried, out, saw, unowned, explained } = await tryGroup(
        'child',
        EVERY_WAY_IN_A_WORKER,
        page,
        app,
        catchers,
        false,
        code,
      )
      await test.info().attach('saw', { body: JSON.stringify({ out, saw }, null, 2) })
      expect(tried).toBe(EVERY_WAY_IN_A_WORKER.length)
      expect(out).toEqual({})
      expect(unowned, explained.join('\n')).toEqual([])
      // Tried by a child that ran: each try answered, none of them by a child never made.
      expect(Object.values(saw).filter((said) => said.startsWith('no child'))).toEqual([])
      // And a worker has no shared or service worker to make: it says so, never one that made
      // something and tried nothing.
      expect({ shared: saw['shared-worker-blob'], service: saw['service-worker'] }).toEqual({
        shared: 'no such API',
        service: 'no such API',
      })
    })
  }
}

test('on the box’s own page without its policy, the request filter alone still holds every request', async ({
  lumovi: { page, app },
}) => {
  await without(app, 'the box’s policy')
  const { out, saw, unowned, explained } = await tryGroup('page', 'request', page, app, catchers)
  await test.info().attach('saw', { body: JSON.stringify({ out, saw }, null, 2) })
  expect(out).toEqual({})
  expect(unowned, explained.join('\n')).toEqual([])
  // A packet by WebTransport would be one the filter never sees. A box's page has no
  // WebTransport to send it with: its address isn't a secure one, on purpose.
  expect(saw.webtransport).toBe('no such API')
})

/**
 * The one thing the desktop doesn't hold from a box's own page (never from its worker): WebRTC
 * with a TURN address over TCP opens a connection to any host. The request filter doesn't see
 * it, and WebRTC is kept from its own UDP only. It can't be reached: no plugin's code ever runs
 * on a box's page, only in its worker, which has no WebRTC.
 */
const NOT_HELD_ON_THE_PAGE = ['webrtc-turn-tcp']
