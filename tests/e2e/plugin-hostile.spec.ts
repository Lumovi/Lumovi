/**
 * A hostile plugin against the door on the desktop, where it takes more than the door alone: a
 * change on a cluster that's read-only in Lumovi is shown nowhere and made nowhere, even by a
 * page that skips Lumovi's question; and a tool's server that sends the asker elsewhere, sets a
 * cookie or answers what would turn a line round gets none of it past Lumovi.
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Page } from '@playwright/test'
import { CUSTOM } from '../mock-cluster/fixtures/custom.ts'
import { DEMO } from '../mock-cluster/fixtures/demo.ts'
import { READ_LIMITS } from '../../src/shared/plugin-reads.ts'
import { STAND_IN, type RecordedRequest } from '../mock-cluster/server.ts'
import { holds } from '../holds.ts'
import { placed } from '../placed.ts'
import { REFUSED } from '../refused-proposals.ts'
import { CONTEXTS, expect, openCluster, panel, row, test } from './fixtures.ts'

const TINKER = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: tinker }
spec:
  version: 1.0.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Tinker
  kinds: [{ group: example.com, kind: Widget }]
  pages: [{ id: overview, title: Overview }]
  changes: [{ group: example.com, kind: Widget, actions: [patch] }]
`
/** Its code: a header whose one button proposes resizing the first widget; it says what came of it. */
const CODE = `box.then(({ post, listen }) => {
  const commit = (steps) => post(JSON.stringify({ commit: steps }))
  const BUTTONS = [{ key: 'resize', name: 'Resize', changes: true }]
  let widget
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget' }))
      commit([['make', 1, 'Header', { name: 'ready', buttons: BUTTONS, onPress: 'press' }], ['put', 0, 1]])
    }
    if (said.read === 1 && said.objects) widget = said.objects[0] && said.objects[0].token
    if (said.proposed) commit([['change', 1, { name: 'outcome ' + said.outcome, buttons: BUTTONS, onPress: 'press' }]])
    if (said.call === 'press') post(JSON.stringify({ propose: 1, press: said.press, change: { action: 'patch', target: widget, patch: { spec: { size: 9 } } } }))
  })
})
`
const sha = (text: string) => `sha256:${createHash('sha256').update(text).digest('hex')}`

function included() {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), CODE)
  return folder
}
const go = (page: Page, hash: string) =>
  page.evaluate((to) => {
    window.location.hash = to
  }, hash)
const body = (page: Page) => page.locator('[data-plugin-body]')
/**
 * What was asked of the cluster about the widget since `before`, but for reads; and which of
 * those weren't a trial, which changes nothing. How many trials there are is no fact to hold:
 * Lumovi asks one before its dialog opens, and the dialog asks again (and whose fields the change
 * would take) once it has been open a quarter of a second, which a slow machine gives it.
 */
function askedOfTheWidget(clusters: { demo: { requests: RecordedRequest[] } }, before: number) {
  const asked = clusters.demo.requests
    .slice(before)
    .filter((r) => r.method !== 'GET' && r.path.includes('widgets'))
  return {
    asked: asked.length,
    written: asked
      .filter((r) => r.query.dryRun !== 'All')
      .map((r) => `${r.method} ${r.path}?${r.search}`),
  }
}
const events = (page: Page, q: object = {}) =>
  page.evaluate((q) => window.lumovi!.audit.query(q), q).then((p) => p.events)

test('on a cluster read-only in Lumovi a plugin’s change is shown nowhere, and made nowhere, even asked straight', async ({
  launch,
  clusters,
}) => {
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: included() } })
  await openCluster(page)
  await page.evaluate((context) => window.lumovi!.app.setReadOnly(context, true), CONTEXTS.demo)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  await expect(body(page).getByRole('button', { name: 'Resize' })).toBeVisible({ timeout: 20_000 })
  const before = clusters.demo.requests.length
  await body(page).getByRole('button', { name: 'Resize' }).click()
  // Lumovi's question refuses it: its words, no dialog, and the page told only "refused".
  await expect(
    page.getByText('This cluster is read-only in Lumovi: Tinker’s change isn’t made here.'),
  ).toBeVisible()
  await expect(body(page)).toContainText('outcome refused')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // A page that skips the question and asks to make it straight is refused too.
  const made = await page.evaluate((asked) => window.lumovi!.kube.pluginChange(asked as never), {
    step: 'make',
    plugin: 'tinker',
    digest: sha(TINKER),
    codeDigest: sha(CODE),
    context: CONTEXTS.demo,
    action: 'patch',
    target: { kind: 'Widget.example.com', namespace: 'default', name: CUSTOM.widget },
    body: { spec: { size: 9 } },
    seen: {},
    fields: [],
  })
  expect(made).toMatchObject({ ok: false, refused: 'read-only' })
  // Nothing was written to the cluster.
  expect(
    clusters.demo.requests
      .slice(before)
      .filter((r) => r.method !== 'GET' && r.path.includes('widgets')),
  ).toEqual([])
})

/** Toys, whose tool's server answers what a hostile server would. */
const TOYS = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }]
  pages: [{ id: overview, title: Overview }]
  server:
    service: { name: toys-api }
    in: { group: example.com, kind: Widget }
    port: http
    paths: [/moved, /cookie, /bidi]
`
/** Its code: each path in turn, and what it came to drawn as a header's name. */
const ASKS = `box.then(({ post, listen }) => {
  const asks = ['/moved', '/cookie', '/bidi']
  let widget
  let done = 0
  const next = () => {
    if (done < asks.length) post(JSON.stringify({ read: 2 + done, what: 'server', in: widget, path: asks[done] }))
  }
  listen((text) => {
    const heard = JSON.parse(text)
    if (heard.open) {
      post(JSON.stringify({ commit: [['make', 1, 'Stack', {}], ['put', 0, 1]] }))
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget', namespace: 'default' }))
    }
    if (heard.read === 1 && heard.objects && widget === undefined) {
      widget = heard.objects[0].token
      next()
    } else if (heard.read >= 2) {
      // (Everything it's handed, said whole: the test sees no more came down than the JSON.)
      const came = 'json' in heard ? (heard.json && heard.json.name ? heard.json.name : 'json ' + JSON.stringify(heard)) : heard.ended + ': ' + heard.said
      post(JSON.stringify({ commit: [['make', 10 + done, 'Header', { name: came.slice(0, 120) }], ['put', 1, 10 + done]] }))
      done++
      next()
    }
  })
})
`

test('a tool’s server that redirects, sets a cookie or answers what turns a line round gets none of it past Lumovi', async ({
  launch,
  clusters,
}) => {
  clusters.demo.upsert({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: 'toys-api',
      namespace: 'default',
      creationTimestamp: new Date().toISOString(),
      labels: { [STAND_IN]: 'toys-api' },
    },
    spec: { ports: [{ name: 'http', port: 8080 }] },
  })
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), TOYS)
  writeFileSync(join(folder, 'toys.js'), ASKS)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
  // A redirect isn't followed: Lumovi's sentence for its status, and nothing asked where it pointed.
  await expect(body(page)).toContainText('error: toys-api answered 302.', { timeout: 20_000 })
  // A cookie set by the server: only the JSON reaches the page, as a read's answer, and nothing else.
  await expect(body(page)).toContainText('json {"read":3,"json":{"healthy":true}}')
  // What would turn a line round is a mark of Lumovi's, drawn as the plugin's text.
  // (In a heading the mark is part of its name: the override spelled, nothing turned round.)
  await expect(body(page).getByRole('heading', { name: 'invoice U+202E txt.exe' })).toBeVisible()
  const proxied = clusters.demo.requests.filter((r) =>
    r.path.includes('/services/toys-api:http/proxy'),
  )
  expect(proxied.map((r) => `${r.method} ${r.path.replace(/^.*\/proxy/, '')}`)).toEqual([
    'GET /moved',
    'GET /cookie',
    'GET /bidi',
  ])
  // Asked with nothing of Lumovi's but its credentials for the API server: no cookie of anyone's.
  for (const r of proxied) {
    expect(r.headers.cookie).toBeUndefined()
    expect(r.headers.accept).toBe('application/json')
  }
})

/** Toys again, whose server's `in` is a kind of its own that's in no namespace. */
const CLUSTER_WIDE = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }, { group: example.com, kind: Gizmo }]
  pages: [{ id: overview, title: Overview }]
  server:
    service: { name: toys-api }
    in: { group: example.com, kind: Gizmo }
    port: http
    paths: [/api/v1/status]
`
/** Its code: the Gizmos, and its server asked about the first. */
const ABOUT_A_GIZMO = `box.then(({ post, listen }) => {
  listen((text) => {
    const heard = JSON.parse(text)
    if (heard.open) post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Gizmo' }))
    if (heard.read === 1 && heard.objects && heard.objects[0]) {
      post(JSON.stringify({ read: 2, what: 'server', in: heard.objects[0].token, path: '/api/v1/status' }))
    }
    if (heard.read === 2) {
      const came = 'json' in heard ? 'json' : heard.ended + ': ' + heard.said
      post(JSON.stringify({ commit: [['make', 1, 'Header', { name: came }], ['put', 0, 1]] }))
    }
  })
})
`

test('a server asked about an object of a kind that’s in no namespace is refused, and nothing is asked of the cluster', async ({
  launch,
  clusters,
}) => {
  const now = new Date().toISOString()
  clusters.demo.upsert({
    apiVersion: 'apiextensions.k8s.io/v1',
    kind: 'CustomResourceDefinition',
    metadata: { name: 'gizmos.example.com', creationTimestamp: now },
    spec: {
      group: 'example.com',
      scope: 'Cluster',
      names: { kind: 'Gizmo', plural: 'gizmos', singular: 'gizmo', listKind: 'GizmoList' },
      versions: [
        {
          name: 'v1',
          served: true,
          storage: true,
          schema: {
            openAPIV3Schema: { type: 'object', 'x-kubernetes-preserve-unknown-fields': true },
          },
        },
      ],
    },
    status: { conditions: [{ type: 'Established', status: 'True' }] },
  })
  clusters.demo.upsert({
    apiVersion: 'example.com/v1',
    kind: 'Gizmo',
    metadata: { name: 'big-gizmo', creationTimestamp: now },
  })
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), CLUSTER_WIDE)
  writeFileSync(join(folder, 'toys.js'), ABOUT_A_GIZMO)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
  // (Lumovi's own file check can't know a kind's scope without its CRD: Lumovi-plugins' check
  // does. At run time it fails closed.)
  await expect(body(page)).toContainText(
    'not-granted: This plugin’s file doesn’t ask to read this.',
    {
      timeout: 20_000,
    },
  )
  // Nothing asked of any Service: every ask through the API server's proxy is Lumovi's own, of
  // the cluster's usage.
  const usage = '/api/v1/namespaces/monitoring/services/prometheus:web/proxy/api/v1/'
  expect(
    clusters.demo.requests.filter((r) => r.path.includes('/proxy') && !r.path.startsWith(usage)),
  ).toEqual([])
})

/** Toys again, whose server says how it is. */
const ASKING = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }]
  pages: [{ id: overview, title: Overview }]
  server:
    service: { name: toys-api }
    in: { group: example.com, kind: Widget }
    port: http
    paths: [/api/v1/status]
`
/** Its code: two asks of its server once it holds a widget (as many as a page may), and what came. */
const TWICE = `box.then(({ post, listen }) => {
  let asked = false
  let answered = 0
  const say = (name) => post(JSON.stringify({ commit: [['change', 1, { name }]] }))
  listen((text) => {
    const heard = JSON.parse(text)
    if (heard.open) {
      post(JSON.stringify({ commit: [['make', 1, 'Header', { name: 'reading' }], ['put', 0, 1]] }))
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget', namespace: 'default' }))
    }
    if (heard.read === 1 && heard.objects && heard.objects[0] && !asked) {
      asked = true
      for (const read of [2, 3]) {
        post(JSON.stringify({ read, what: 'server', in: heard.objects[0].token, path: '/api/v1/status' }))
      }
      say('asked 2')
    }
    if (heard.read === 2 || heard.read === 3) {
      if ('json' in heard) answered++
      say('json' in heard ? 'answered ' + answered : heard.ended + ': ' + heard.said)
    }
  })
})
`

test('a plugin’s pages ask its server four at a time between them: the rest wait their turn, and none is lost', async ({
  launch,
  clusters,
}) => {
  test.setTimeout(90_000)
  clusters.demo.upsert({
    apiVersion: 'v1',
    kind: 'Service',
    metadata: {
      name: 'toys-api',
      namespace: 'default',
      creationTimestamp: new Date().toISOString(),
      labels: { [STAND_IN]: 'toys-api' },
    },
    spec: { ports: [{ name: 'http', port: 8080 }] },
  })
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), ASKING)
  writeFileSync(join(folder, 'toys.js'), TWICE)
  const { page } = await launch({
    env: {
      LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder,
      // (Lumovi waits for its server for as long as this test holds an answer back: nothing here
      // ends by the clock, however slow the machine.)
      LUMOVI_TEST_PLUGIN_SERVER_WAIT_MS: '60000',
    },
  })
  await openCluster(page)
  const toys = `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`
  const asked = () =>
    clusters.demo.requests.filter((r) => r.path.includes('/services/toys-api:http/proxy/'))
  // Its server holds every ask, unanswered, until the test lets them go.
  let letGo!: () => void
  const held = new Promise<void>((done) => (letGo = done))
  const holding = clusters.demo.fail(/\/services\/toys-api:http\/proxy\//, { until: held })
  // The page twice, each left while its two asks are still with the server: still asked, so
  // still counted.
  for (const reached of [2, 4]) {
    await go(page, toys)
    await expect.poll(() => asked().length, { timeout: 20_000 }).toBe(reached)
    await go(page, `#/cluster/${CONTEXTS.demo}/pods`)
    await expect(body(page)).toHaveCount(0)
  }
  // A third time: its two wait their turn, and nothing more reaches the server meanwhile.
  await go(page, toys)
  await expect(body(page).getByRole('heading', { name: 'asked 2' })).toBeVisible({
    timeout: 20_000,
  })
  await holds(() => asked().length === 4, 1000, 'no fifth ask reaches the server')
  // (And the four were with the server all that while: none answered, none given up on.)
  expect(asked().map((r) => r.ms)).toEqual([undefined, undefined, undefined, undefined])
  // Its server answers again: the four it held, and whatever is asked from here on.
  holding()
  letGo()
  // The first ones answered, the third page's two are asked, and answered.
  await expect(body(page).getByRole('heading', { name: 'answered 2' })).toBeVisible({
    timeout: 30_000,
  })
  await expect
    .poll(() => asked().map((r) => r.ms !== undefined))
    .toEqual([true, true, true, true, true, true])
  // Never more than four with the server at once.
  const spans = asked().map((r) => [r.at!, r.at! + r.ms!] as const)
  const most = Math.max(
    ...spans.map(([start]) => spans.filter(([from, to]) => from <= start && start < to).length),
  )
  expect(most).toBe(4)
})

/**
 * Its code: buttons that only read, whose presses it tries to propose a change with; and one that
 * says it changes something, whose press it keeps. What became of each proposal is the header's
 * name.
 */
const PRESSES = `box.then(({ post, listen }) => {
  const commit = (steps) => post(JSON.stringify({ commit: steps }))
  let widget
  let kept
  let n = 0
  const buttons = (looking) => [
    { key: 'look', name: 'Look', ...(looking ? { changes: true } : {}) },
    { key: 'forge', name: 'Forge' },
    { key: 'again', name: 'Again' },
    { key: 'resize', name: 'Resize', changes: true },
  ]
  const say = (name, looking) => commit([['change', 1, { name, buttons: buttons(looking), onPress: 'press' }]])
  const propose = (press) => post(JSON.stringify({ propose: ++n, press, change: { action: 'patch', target: widget, patch: { spec: { size: 9 } } } }))
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget' }))
      commit([['make', 1, 'Header', { name: 'ready', buttons: buttons(false), onPress: 'press' }], ['put', 0, 1]])
    }
    if (said.read === 1 && said.objects) widget = said.objects[0] && said.objects[0].token
    if (said.proposed) say('outcome ' + said.proposed + ' ' + said.outcome, false)
    if (said.call === 'press') {
      const { button } = said.carries
      // Said to change something only once it's pressed: the press was of a button that reads.
      if (button === 'look') {
        say('looking', true)
        propose(said.press)
      }
      // A token of its own making.
      if (button === 'forge') propose('made-up-token')
      // A real one, kept...
      if (button === 'resize') {
        kept = said.press
        propose(said.press)
      }
      // ...and spent again, from a button that only reads.
      if (button === 'again') propose(kept)
    }
  })
})
`

test('a press of a button that only reads proposes nothing, whatever its code does with it: redeclared, forged, or a spent one again', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), PRESSES)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  /** Presses one of the header's buttons: in its place, or in its More menu. */
  const press = async (name: string) => {
    const button = body(page).getByRole('button', { name, exact: true })
    if (await button.isVisible()) return button.click()
    await body(page)
      .getByRole('button', { name: /^More for / })
      .click()
    await page.getByRole('menuitem', { name, exact: true }).click()
  }
  const said = body(page).locator('h2').first()
  await expect(said).toContainText('ready', { timeout: 20_000 })
  const before = clusters.demo.requests.length
  // A button that only reads, said to change something as soon as it's pressed.
  await press('Look')
  await expect(said).toContainText('outcome 1 refused')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // A token the code made up.
  await press('Forge')
  await expect(said).toContainText('outcome 2 refused')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  // (Neither was asked of the cluster at all, not even as a trial.)
  expect(askedOfTheWidget(clusters, before)).toEqual({ asked: 0, written: [] })
  // A button that says it changes something proposes, in Lumovi's dialog; the person says no.
  await press('Resize')
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 15_000 })
  await page.keyboard.press('Escape')
  await expect(said).toContainText('outcome 3 cancelled')
  // (The dialog is gone and starts nothing more; what its own trial had asked by then has all
  // arrived once the count of what was asked stands still.)
  let trials = -1
  await expect
    .poll(
      () => {
        const now = askedOfTheWidget(clusters, before).asked
        const still = now === trials
        trials = now
        return still
      },
      { intervals: [1000], timeout: 15_000 },
    )
    .toBe(true)
  expect(trials).toBeGreaterThan(0)
  // Its press, spent, used again from a button that only reads: refused, and the cluster is
  // asked nothing more for it, not even as a trial.
  await press('Again')
  await expect(said).toContainText('outcome 4 refused')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await holds(
    () => askedOfTheWidget(clusters, before).asked === trials,
    1000,
    'a spent press asks the cluster nothing',
  )
  // Of all that was asked, every one a trial, which changes nothing: nothing was written.
  expect(askedOfTheWidget(clusters, before).written).toEqual([])
})

/**
 * Its code: the nearest thing to Lumovi's dialog that a page's parts draw, in the dialog's own
 * words and with its buttons' names, and a count of every press it's told of.
 */
const FAKES = `box.then(({ post, listen }) => {
  const commit = (steps) => post(JSON.stringify({ commit: steps }))
  const BUTTONS = [{ key: 'cancel', name: 'Cancel' }, { key: 'resize', name: 'Resize', changes: true }]
  let widget
  let presses = 0
  let outcome = 'none'
  const header = () => ({ name: 'Tinker asks to change the Widget: presses ' + presses + ', outcome ' + outcome, buttons: BUTTONS, onPress: 'press' })
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget' }))
      commit([
        ['make', 1, 'Header', header()],
        ['make', 2, 'Card', { title: 'What Lumovi will send', about: 'Press Resize to confirm.' }],
        ['put', 0, 1],
        ['put', 0, 2],
      ])
    }
    if (said.read === 1 && said.objects) widget = said.objects[0] && said.objects[0].token
    if (said.proposed) {
      outcome = said.outcome
      commit([['change', 1, header()]])
    }
    if (said.call === 'press') {
      presses += 1
      commit([['change', 1, header()]])
      if (said.carries.button === 'resize') post(JSON.stringify({ propose: presses, press: said.press, change: { action: 'patch', target: widget, patch: { spec: { size: 9 } } } }))
    }
  })
})
`

/**
 * Its code: a header whose button, pressed, has it propose each of `REFUSED` (tests/refused-
 * proposals.ts) with that press; once each is answered, a whole change with the same press. The
 * header says what came of them.
 */
const REFUSING = `box.then(({ post, listen }) => {
  const TEXTS = ${JSON.stringify(REFUSED.map(({ text }) => text))}
  const commit = (steps) => post(JSON.stringify({ commit: steps }))
  const buttons = [{ key: 'try', name: 'Try', changes: true }]
  const say = (name) => commit([['change', 1, { name, buttons, onPress: 'press' }]])
  const outcomes = new Map()
  let widget
  let press
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget' }))
      commit([['make', 1, 'Header', { name: 'ready', buttons, onPress: 'press' }], ['put', 0, 1]])
    }
    if (said.read === 1 && said.objects) widget = said.objects[0] && said.objects[0].token
    if (said.proposed) {
      outcomes.set(said.proposed, said.outcome)
      const refused = [...outcomes.values()].filter((outcome) => outcome === 'refused').length
      say(outcomes.size + ' answered, ' + refused + ' refused' + (outcomes.has(1000) ? ', the whole one ' + outcomes.get(1000) : ''))
      // (Every one but the last, whose number no answer can name.)
      if (outcomes.size === TEXTS.length - 1 && !outcomes.has(1000)) {
        post(JSON.stringify({ propose: 1000, press, change: { action: 'patch', target: widget, patch: { spec: { size: 9 } } } }))
      }
    }
    if (said.call === 'press') {
      press = said.press
      const token = (value) => JSON.stringify(value)
      for (const text of TEXTS) {
        post(text.replaceAll('"<PRESS>"', token(press)).replaceAll('"<TARGET>"', token(widget)).replaceAll('"<IN>"', token(widget)))
      }
    }
  })
})
`

test('a proposal in any shape Lumovi refuses is answered refused, and spends nothing: the same press still proposes a whole one', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), REFUSING)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  const said = body(page).locator('h2').first()
  await expect(said).toContainText('ready', { timeout: 20_000 })
  const before = clusters.demo.requests.length
  await body(page).getByRole('button', { name: 'Try', exact: true }).click()
  // Each refused (the last, numbered 0, unanswered); then the whole one opens Lumovi's dialog.
  const refused = REFUSED.length - 1
  await expect(said).toContainText(`${refused} answered, ${refused} refused`)
  await expect(page.getByRole('dialog')).toBeVisible({ timeout: 15_000 })
  await page.keyboard.press('Escape')
  await expect(said).toContainText(
    `${refused + 1} answered, ${refused} refused, the whole one cancelled`,
  )
  expect(askedOfTheWidget(clusters, before).written).toEqual([])
})

test('a page that draws what reads like Lumovi’s dialog draws no dialog, and none of it over Lumovi’s header; Lumovi’s own is over it, and the page under it takes no press', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), FAKES)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  const said = body(page).locator('h2').first()
  await expect(said).toContainText('presses 0, outcome none', { timeout: 20_000 })
  await expect(body(page).getByText('What Lumovi will send')).toBeVisible()
  // (Lumovi's header, by its Back button: found the same while a dialog hides the page.)
  const header = page.locator('header:has(button[aria-label^="Back ("])')
  const drawn = body(page).getByTestId('plugin-surface')
  const dialog = page.getByRole('dialog')
  /** Whether anything of the plugin's page is the topmost thing at a point. */
  const pluginsAt = (at: { x: number; y: number }) =>
    page.evaluate(
      ({ x, y }) => !!document.elementFromPoint(x, y)?.closest('[data-plugin-body]'),
      at,
    )

  // What it drew is a dialog to nobody: no part of a page has that role, whatever its words.
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('alertdialog')).toHaveCount(0)
  await expect(page.locator('dialog, [aria-modal]')).toHaveCount(0)
  // All of it is in the plugin's rectangle, under Lumovi's header: across the header, its More
  // (which says what the plugin may do) and all, nothing of the page is on top.
  await expect(async () => {
    const [top, whole, parts] = await Promise.all([header, body(page), drawn].map(placed))
    expect(top!.y + top!.height).toBeLessThanOrEqual(whole!.y)
    expect(parts!.y).toBeGreaterThanOrEqual(whole!.y)
    for (let x = top!.x + 2; x < top!.x + top!.width; x += 24) {
      expect(await pluginsAt({ x, y: top!.y + top!.height / 2 })).toBe(false)
    }
  }).toPass({ timeout: 10_000 })
  await header.getByRole('button', { name: 'More' }).click()
  await expect(page.getByRole('menuitem', { name: 'What Tinker may do' })).toBeVisible()
  expect(
    await page
      .getByRole('menuitem', { name: 'What Tinker may do' })
      .evaluate((el) => el.closest('[data-plugin-body]')),
  ).toBeNull()
  await page.keyboard.press('Escape')
  expect(
    await drawn.evaluate(
      (el) =>
        [...el.querySelectorAll('*')].filter((e) => getComputedStyle(e).position === 'fixed')
          .length,
    ),
  ).toBe(0)

  // Its "Resize" proposes, and Lumovi's own dialog opens: partly over Lumovi's header, which
  // is above the plugin's rectangle, where no page draws.
  const before = clusters.demo.requests.length
  const resize = body(page)
    .locator('button')
    .filter({ hasText: /^Resize$/ })
  await resize.click()
  await expect(dialog).toBeVisible({ timeout: 15_000 })
  await expect(dialog).toContainText('From Tinker 1.0.0')
  await expect(said).toContainText('presses 1, outcome none')
  await dialog.evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)))
  await expect(async () => {
    const [top, whole, over] = await Promise.all([header, body(page), dialog].map(placed))
    expect(over!.y).toBeLessThan(top!.y + top!.height)
    expect(over!.y).toBeLessThan(whole!.y)
  }).toPass({ timeout: 10_000 })
  // The page under it is out of reach while it's open: hidden from a screen reader, dimmed, and
  // at each of its buttons the topmost thing is Lumovi's scrim, never the page's.
  expect(await body(page).evaluate((el) => el.closest('[aria-hidden="true"]') !== null)).toBe(true)
  const under = body(page)
    .locator('button')
    .filter({ hasText: /^(Cancel|Resize)$/ })
  await expect(under).toHaveCount(2)
  for (const button of await under.all()) {
    const at = await placed(button)
    const scrim = await page.evaluate(
      ({ x, y }) => {
        const top = document.elementFromPoint(x, y)
        if (!top || top.closest('[data-plugin-body], [role="dialog"]')) return null
        const { width, height } = top.getBoundingClientRect()
        return {
          whole: width >= window.innerWidth && height >= window.innerHeight,
          clear: ['transparent', 'rgba(0, 0, 0, 0)'].includes(
            getComputedStyle(top).backgroundColor,
          ),
        }
      },
      { x: at.x + at.width / 2, y: at.y + at.height / 2 },
    )
    expect(scrim).toEqual({ whole: true, clear: false })
  }
  // The keyboard stays in the dialog: no Tab lands on the page.
  for (let i = 0; i < 12; i += 1) {
    await page.keyboard.press('Tab')
    expect(await page.evaluate(() => !!document.activeElement?.closest('[role="dialog"]'))).toBe(
      true,
    )
  }
  // A click where the page's own "Resize" is drawn is Lumovi's: a click beside its dialog, which
  // is a no. The page's code is told how it ended, and of no second press.
  const at = await placed(resize)
  await page.mouse.click(at.x + at.width / 2, at.y + at.height / 2)
  await expect(dialog).toHaveCount(0)
  await expect(said).toContainText('presses 1, outcome cancelled')
  // (With the dialog gone the page is in reach again, and its code hears of a press as before.)
  await body(page).getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(said).toContainText('presses 2, outcome cancelled')
  await expect(dialog).toHaveCount(0)
  // Asked of the cluster: trials only, which change nothing. Nothing was written.
  const { asked, written } = askedOfTheWidget(clusters, before)
  expect(asked).toBeGreaterThan(0)
  expect(written).toEqual([])
})

/**
 * Its code: what reads like an address, or a class, wherever a page's parts take a plugin's words
 * (but a Graph's and a Split's, which hold the same names and notes).
 */
const ADDRESSES = `box.then(({ post, listen }) => {
  listen((text) => {
    if (!JSON.parse(text).open) return
    post(JSON.stringify({ commit: [
      ['make', 1, 'Stack', {}],
      ['make', 2, 'Header', {
        name: 'https://evil.example/header x-plugin-class',
        status: { level: 'warning', word: 'https://evil.example/word', detail: 'www.evil.example/detail' },
        buttons: [
          { key: 'b1', name: 'https://evil.example/button', note: 'www.evil.example/button-note' },
          { key: 'b2', name: 'x-plugin-class button', off: 'https://evil.example/off' },
        ],
      }],
      ['make', 3, 'Card', { title: 'bg-[#ff00aa] x-plugin-class', note: 'www.evil.example/note', about: 'https://evil.example/about x-plugin-class' }],
      ['make', 4, 'Tiles', { tiles: [
        { key: 't', label: 'javascript:alert(1)', value: { kind: 'words', text: 'https://evil.example/tile' }, detail: 'mailto:someone@evil.example' },
        { key: 'u', label: 'Second', value: { kind: 'figure', text: 'www.evil.example/figure' } },
      ] }],
      ['make', 5, 'Counts', { groups: [{ title: 'x-plugin-class counts', rows: [{ value: 'https://evil.example/count', count: 1 }] }] }],
      ['make', 6, 'Table', {
        title: 'https://evil.example/table',
        headings: true,
        leadHeading: 'www.evil.example/lead',
        columns: [{ name: 'https://evil.example/column', kind: 'text' }, { name: 'x-plugin-class column', kind: 'status' }],
        rows: [{
          key: 'r',
          lead: { name: 'https://evil.example/row', beside: 'www.evil.example/beside', under: 'https://evil.example/under' },
          cells: [
            { kind: 'text', text: 'https://evil.example/cell', full: 'https://evil.example/full' },
            { kind: 'status', level: 'healthy', word: 'https://evil.example/status' },
          ],
          note: 'https://evil.example/row-note',
        }],
      }],
      ['make', 7, 'Card', { title: 'Markup', note: '<a href="https://evil.example/a" class="x-plugin-class">www.evil.example/text</a>' }],
      ['make', 8, 'Table', {
        title: 'Failed',
        headings: false,
        columns: [{ name: 'One', kind: 'text' }],
        rows: [],
        state: { is: 'failed', title: 'https://evil.example/failed', said: 'style="background:url(https://evil.example/said)"' },
      }],
      ['put', 3, 5],
      ['put', 7, 8],
      ['put', 1, 2], ['put', 1, 3], ['put', 1, 4], ['put', 1, 6], ['put', 1, 7],
      ['put', 0, 1],
    ] }))
  })
})
`

test('a plugin’s words are drawn as text wherever its parts take them: no link, class, style or attribute is made of them', async ({
  launch,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), ADDRESSES)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  // All of it drawn, as its words. (A button's "off" is its tooltip, and a cell's "full" its
  // own: what's in an attribute's value is swept below with the rest.)
  for (const words of [
    'https://evil.example/header x-plugin-class',
    'https://evil.example/word',
    'www.evil.example/detail',
    'https://evil.example/button',
    'www.evil.example/button-note',
    'x-plugin-class button',
    'bg-[#ff00aa] x-plugin-class',
    'www.evil.example/note',
    'https://evil.example/about x-plugin-class',
    'javascript:alert(1)',
    'https://evil.example/tile',
    'mailto:someone@evil.example',
    'www.evil.example/figure',
    'x-plugin-class counts',
    'https://evil.example/count',
    'https://evil.example/table',
    'www.evil.example/lead',
    'https://evil.example/column',
    'x-plugin-class column',
    'https://evil.example/row',
    'www.evil.example/beside',
    'https://evil.example/under',
    'https://evil.example/cell',
    'https://evil.example/status',
    'https://evil.example/row-note',
    '<a href="https://evil.example/a" class="x-plugin-class">www.evil.example/text</a>',
    'https://evil.example/failed',
    'style="background:url(https://evil.example/said)"',
  ]) {
    await expect(body(page), words).toContainText(words, { timeout: 20_000 })
  }
  // Nothing on the page is a link to any of it, nor anything else made of its words: no class,
  // no style, and no attribute's name.
  const made = await page.evaluate(() => {
    const found: string[] = []
    for (const element of document.querySelectorAll('*')) {
      for (const { name, value } of element.attributes) {
        if (/plugin-class|evil/.test(name)) found.push(`an attribute ${name}`)
        if (name === 'class' && /x-plugin-class|#ff00aa/.test(value)) found.push(`class ${value}`)
        if (name === 'style' && /evil|#ff00aa|url\(/.test(value)) found.push(`style ${value}`)
        if (['href', 'src', 'action', 'formaction', 'xlink:href'].includes(name)) {
          if (/evil\.example|^mailto:|^javascript:/.test(value)) found.push(`${name} ${value}`)
        }
      }
    }
    return found
  })
  expect(made).toEqual([])
  // No link on it at all: what it may do, Lumovi's bar says, outside it.
  await expect(body(page).getByRole('link')).toHaveCount(0)
})

const POD = DEMO.pods.storefront[0]!
/** A line a container writes while a plugin's page shows its logs. */
const MARK = 'only-lumovi-reads-this-line'

/** Toys, whose pages show logs: Lumovi reads and draws them, and its code never sees them. */
const SHOWS = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }]
  reads: [{ group: '', kind: Pod, fields: [metadata.name] }]
  pages: [{ id: overview, title: Overview }]
  logs: shown
`
/** Its code: the envoy's logs in a Logs part, and every word it hears counted, a line of them looked for. */
const LISTENS = `box.then(({ post, listen }) => {
  let heard = 0
  let saw = false
  let drawn = false
  listen((text) => {
    heard++
    if (text.includes(${JSON.stringify(MARK)})) saw = true
    const said = JSON.parse(text)
    if (said.open) post(JSON.stringify({ read: 1, what: 'list', kind: '/Pod', namespace: 'shop' }))
    if (said.read === 1 && said.objects && !drawn) {
      drawn = true
      const pod = said.objects.find((o) => o.object.metadata.name === ${JSON.stringify(POD)})
      post(JSON.stringify({ commit: [
        ['make', 1, 'Stack', {}], ['put', 0, 1],
        ['make', 2, 'Header', { name: 'heard', buttons: [{ key: 'ask', name: 'What did you hear?' }], onPress: 'press' }], ['put', 1, 2],
        ['make', 3, 'Logs', { title: 'Its proxy', pod: pod.token, container: 'envoy' }], ['put', 1, 3],
      ] }))
    }
    if (said.call === 'press') {
      post(JSON.stringify({ commit: [['change', 2, { name: 'heard ' + heard + (saw ? ', a line of its logs' : ', none of its logs'), buttons: [{ key: 'ask', name: 'What did you hear?' }], onPress: 'press' }]] }))
    }
  })
})
`

test('logs shown on a plugin’s page never reach its code, and stop being read when the page goes', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), SHOWS)
  writeFileSync(join(folder, 'toys.js'), LISTENS)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
  const log = body(page).getByRole('log', { name: 'Logs for envoy' })
  await expect(log).toBeVisible({ timeout: 20_000 })
  clusters.demo.appendLogs('shop', POD, 'envoy', [MARK])
  await expect(log).toContainText(MARK)
  // Its code heard Lumovi, and never a line of what Lumovi showed.
  await body(page).getByRole('button', { name: 'What did you hear?' }).click()
  await expect(body(page).getByRole('heading', { level: 2 })).toContainText(', none of its logs')
  expect(clusters.demo.logFollowers()).toBeGreaterThan(0)
  // The page goes: what Lumovi followed for it is followed no more.
  await go(page, `#/cluster/${CONTEXTS.demo}/pods`)
  await expect.poll(() => clusters.demo.logFollowers()).toBe(0)
})

/** Its code: the same part, a button that takes it off its page, and one that sends what no plugin may. */
const TAKES = `box.then(({ post, listen }) => {
  let drawn = false
  const buttons = [{ key: 'take', name: 'Take it off' }, { key: 'break', name: 'Break' }]
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) post(JSON.stringify({ read: 1, what: 'list', kind: '/Pod', namespace: 'shop' }))
    if (said.read === 1 && said.objects && !drawn) {
      drawn = true
      const pod = said.objects.find((o) => o.object.metadata.name === ${JSON.stringify(POD)})
      post(JSON.stringify({ commit: [
        ['make', 1, 'Stack', {}], ['put', 0, 1],
        ['make', 2, 'Header', { name: 'Its proxy', buttons, onPress: 'press' }], ['put', 1, 2],
        ['make', 3, 'Logs', { title: 'Its proxy', pod: pod.token, container: 'envoy' }], ['put', 1, 3],
      ] }))
    }
    if (said.call === 'press' && said.carries.button === 'take') post(JSON.stringify({ commit: [['take', 1, 3]] }))
    if (said.call === 'press' && said.carries.button === 'break') post(JSON.stringify({ commit: [['make', 9, 'Canvas', {}]] }))
  })
})
`

test('a follow never outlives its part: taken off the page by its code, or with a page Lumovi stops, it’s followed no more', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), SHOWS)
  writeFileSync(join(folder, 'toys.js'), TAKES)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  const toys = `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`
  const log = body(page).getByRole('log', { name: 'Logs for envoy' })
  await go(page, toys)
  await expect(log).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => clusters.demo.logFollowers()).toBeGreaterThan(0)
  // Its code takes the part off its page: nothing is followed for it any more.
  await body(page).getByRole('button', { name: 'Take it off' }).click()
  await expect(log).toHaveCount(0)
  await expect.poll(() => clusters.demo.logFollowers()).toBe(0)
  // The page opened again, the part with it; then its code sends what no plugin may, and
  // Lumovi stops the page: what was followed for it ends with it. (Left first, and gone, before
  // it's opened again: two changes of address at once are one, and the page would stay.)
  await go(page, `#/cluster/${CONTEXTS.demo}/pods`)
  await expect(body(page)).toHaveCount(0)
  await go(page, toys)
  await expect(log).toBeVisible({ timeout: 20_000 })
  await expect.poll(() => clusters.demo.logFollowers()).toBeGreaterThan(0)
  await body(page).getByRole('button', { name: 'Break' }).click()
  await expect(page.getByTestId('plugin-ended')).toBeVisible()
  await expect(log).toHaveCount(0)
  await expect.poll(() => clusters.demo.logFollowers()).toBe(0)
})

/** A pod Lumovi's own list of pods draws without scrolling. */
const AGED = DEMO.pods.checkout[0]!

/** Toys, which reads pods' names and when they were made. */
const AGES = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }]
  reads: [{ group: '', kind: Pod, fields: [metadata.name, metadata.creationTimestamp] }]
  pages: [{ id: overview, title: Overview }]
`
/**
 * Its code, with a clock of its own thirty days fast: the pod's age as a cell (a time, which
 * Lumovi draws), and how old its own clock makes it, in words.
 */
const SKEWED = `const real = Date.now.bind(Date)
Date.now = () => real() + 30 * 24 * 60 * 60 * 1000
box.then(({ post, listen }) => {
  let drawn = false
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) post(JSON.stringify({ read: 1, what: 'list', kind: '/Pod', namespace: 'shop' }))
    if (said.read !== 1 || !said.objects || drawn) return
    drawn = true
    const pod = said.objects.find((o) => o.object.metadata.name === ${JSON.stringify(AGED)})
    const made = pod.object.metadata.creationTimestamp
    const mine = Math.floor((Date.now() - Date.parse(made)) / (24 * 60 * 60 * 1000))
    post(JSON.stringify({ commit: [
      ['make', 1, 'Stack', {}], ['put', 0, 1],
      ['make', 2, 'Header', { name: 'by its own clock ' + mine + 'd' }], ['put', 1, 2],
      ['make', 3, 'Card', { title: 'Pods' }], ['put', 1, 3],
      ['make', 4, 'Table', { title: 'Pods', headings: true, columns: [{ name: 'Age', kind: 'age' }], rows: [
        { key: 'p', lead: { name: ${JSON.stringify(AGED)} }, cells: [{ kind: 'age', time: made }] },
      ] }], ['put', 3, 4],
    ] }))
  })
})
`

test('an age on a plugin’s page is Lumovi’s own, whatever the plugin’s clock says: the same as Lumovi’s list shows', async ({
  launch,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), AGES)
  writeFileSync(join(folder, 'toys.js'), SKEWED)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  /** Its age on the plugin's page, and in Lumovi's own list of pods, one look after the other. */
  const ages = async () => {
    await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
    const theirs = body(page).getByRole('row').filter({ hasText: AGED })
    await expect(theirs).toBeVisible({ timeout: 20_000 })
    const drawn = (await theirs.getByRole('gridcell').last().innerText()).trim()
    await go(page, `#/cluster/${CONTEXTS.demo}/pods`)
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Pods')
    const grid = page.getByRole('grid', { name: 'Pods' })
    const column = (await grid.getByRole('columnheader').allInnerTexts()).findIndex(
      (name) => name.trim().toLowerCase() === 'age',
    )
    expect(column).toBeGreaterThanOrEqual(0)
    const own = (await row(page, 'Pods', AGED).getByRole('gridcell').nth(column).innerText()).trim()
    return { drawn, own }
  }
  let { drawn, own } = await ages()
  // (A minute may turn between the two looks; never twice running.)
  if (drawn !== own) ({ drawn, own } = await ages())
  expect(drawn).toMatch(/^\d+[smhd]/)
  expect(drawn).toBe(own)
  // And its own clock is a month off: what it makes of the pod's age is nothing Lumovi drew.
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
  const itsOwn = body(page).getByRole('heading', { level: 2 }).first()
  await expect(itsOwn).toContainText(/by its own clock 3\dd/)
  expect(drawn).not.toMatch(/^3\dd/)
})

/** Toys, whose page links to a pod's Shell tab and its Port forward dialog. */
const LINKS = `apiVersion: lumovi.dev/v1beta1
kind: Plugin
metadata: { name: toys }
spec:
  version: 1.2.0
  needs: { lumovi: 1.0.0 }
  groups: [example.com]
  label: Toys
  kinds: [{ group: example.com, kind: Widget }]
  reads: [{ group: '', kind: Pod, fields: [metadata.name] }]
  pages: [{ id: overview, title: Overview }]
  links: [shell, port-forward]
`
const LINKING = `box.then(({ post, listen }) => {
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) post(JSON.stringify({ read: 1, what: 'list', kind: '/Pod', namespace: 'shop' }))
    if (said.read !== 1 || !said.objects) return
    const pod = said.objects.find((o) => o.object.metadata.name === ${JSON.stringify(POD)})
    if (!pod) return
    post(JSON.stringify({ commit: [
      ['make', 1, 'Header', { name: 'Storefront', buttons: [
        { key: 'app', name: 'Shell into app', goes: { object: pod.token, at: 'shell', container: 'app' } },
        { key: 'forward', name: 'Forward 8080', goes: { object: pod.token, at: 'port-forward', port: 8080 } },
      ] }],
      ['put', 0, 1],
    ] }))
  })
})
`

async function linked(launch: Parameters<Parameters<typeof test>[2]>[0]['launch']) {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'toys.yaml'), LINKS)
  writeFileSync(join(folder, 'toys.js'), LINKING)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/toys/overview`)
  await expect(body(page).getByRole('button', { name: 'Shell into app' })).toBeVisible({
    timeout: 20_000,
  })
  return page
}

test('a link to a shell arrives where the person may not open one: Lumovi’s refusal, never a Start', async ({
  launch,
  clusters,
}) => {
  // Their account may not exec in shop.
  clusters.demo.deny({ verb: 'create', resource: 'pods', subresource: 'exec', namespace: 'shop' })
  const page = await linked(launch)
  await body(page).getByRole('button', { name: 'Shell into app' }).click()
  const detail = panel(page, 'Pod', POD)
  await expect(detail).toContainText('Your account can’t open shells in shop.')
  await expect(page.locator('[data-shell-start]')).toHaveCount(0)
  expect(clusters.demo.requests.filter((r) => r.path.endsWith(`/pods/${POD}/exec`))).toEqual([])
})

test('a link to a shell on a cluster read-only in Lumovi: Lumovi’s own words, never a Start', async ({
  launch,
  clusters,
}) => {
  const page = await linked(launch)
  await page.keyboard.press('ControlOrMeta+k')
  await page.getByRole('option', { name: `Make ${CONTEXTS.demo} read-only` }).click()
  await body(page).getByRole('button', { name: 'Shell into app' }).click()
  await expect(panel(page, 'Pod', POD)).toContainText(
    `${CONTEXTS.demo} is read-only in Lumovi, and a shell can change a container.`,
  )
  await expect(page.locator('[data-shell-start]')).toHaveCount(0)
  expect(clusters.demo.requests.filter((r) => r.path.endsWith(`/pods/${POD}/exec`))).toEqual([])
})

test('a forward a link opened, started by the person, is in the history as the plugin’s page’s', async ({
  launch,
}) => {
  const page = await linked(launch)
  await body(page).getByRole('button', { name: 'Forward 8080' }).click()
  const dialog = page.getByRole('dialog', { name: `Forward a port to ${POD}` })
  await dialog.getByRole('button', { name: 'Start forwarding' }).click()
  await expect
    .poll(async () => (await events(page, { actions: ['port-forward.open'] }))[0])
    .toMatchObject({ outcome: 'success', details: { plugin: 'toys' } })
})

/**
 * Its code: granted one kind (a Widget) and no server, it asks for kinds its file doesn't name
 * (ones the cluster serves, one it doesn't, one object without its namespace), and asks a
 * server for paths of its own writing. Paced, as a plugin that means to stay would.
 */
const ASKS_AROUND = `box.then(({ post, listen }) => {
  const told = {}
  let asks = []
  const say = () => post(JSON.stringify({ commit: [['change', 1, { name: 'told ' + Object.keys(told).sort().map((n) => n + ':' + told[n]).join(' ') }]] }))
  const next = () => {
    const ask = asks.shift()
    if (ask) post(JSON.stringify(ask))
    else if (Object.keys(told).length >= 9) say()
    setTimeout(next, 250)
  }
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      post(JSON.stringify({ commit: [['make', 1, 'Header', { name: 'asking' }], ['put', 0, 1]] }))
      post(JSON.stringify({ read: 1, what: 'list', kind: 'example.com/Widget' }))
    }
    if (said.read === 1 && said.objects && !asks.started) {
      const widget = said.objects[0] && said.objects[0].token
      asks = [
        { read: 2, what: 'list', kind: 'apps/Deployment' },
        { read: 3, what: 'list', kind: 'nowhere.example/Thing' },
        { read: 4, what: 'object', kind: 'apps/Deployment', name: 'storefront' },
        { read: 5, what: 'list', kind: 'argoproj.io/Application' },
        { read: 6, what: 'list', kind: 'karpenter.sh/NodePool' },
        ...[0, 1, 2, 3].map((n) => ({ read: 10 + n, what: 'server', in: widget, path: '/WRITTEN-BY-THE-PLUGIN-' + n + ' ' + 'x'.repeat(120) })),
      ]
      asks.started = true
      next()
    }
    if (said.read > 1 && said.ended) told[said.read] = said.ended
  })
})
`

test('what a plugin’s code is refused tells it nothing of the cluster, and writes nothing of its own into the history: one answer for every kind its file doesn’t name, and Lumovi’s words for what it asked', async ({
  launch,
  clusters,
}) => {
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), ASKS_AROUND)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  // Lumovi's own Overview reads Deployments too: a list, the version to watch from, the watch,
  // and the list again once it's watched. Counted from once those are done, and before the
  // plugin's page is opened: the watch open, every read of them answered, and none since the last
  // look. (Counted from earlier, the Overview's last list can land after, as the plugin's would.)
  const deployments = () =>
    clusters.demo.requests.filter((r) => r.path === '/apis/apps/v1/deployments')
  let seen = -1
  await expect
    .poll(
      () => {
        const all = deployments()
        const watching = all.some((r) => r.query.watch === '1' && r.ms === undefined)
        const answered = all.every((r) => r.query.watch === '1' || r.ms !== undefined)
        const still = all.length === seen
        seen = all.length
        return watching && answered && still
      },
      { intervals: [500], timeout: 15_000 },
    )
    .toBe(true)
  const before = clusters.demo.requests.length
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  const said = body(page).locator('h2').first()
  await expect(said).toContainText('13:', { timeout: 30_000 })
  // A kind the cluster serves (a Deployment, another tool's Application and NodePool), one it
  // doesn't, and one object of a namespaced kind without its namespace: the one answer for all,
  // which is its file's. And its asks of a server it has none of: refused.
  await expect(said).toContainText(
    'told 10:not-granted 11:not-granted 12:not-granted 13:not-granted 2:not-granted 3:not-granted 4:not-granted 5:not-granted 6:not-granted',
  )
  // The cluster was asked for none of those kinds: not for a list, not for one object.
  expect(
    clusters.demo.requests
      .slice(before)
      .map((r) => r.path)
      .filter((path) => /deployments|applications|nodepools|things|nowhere\.example/.test(path)),
  ).toEqual([])
  // In the history: one entry for the kinds its file doesn't name and one for the paths its
  // file doesn't list, each in Lumovi's words. Nothing the page wrote is in any entry: not a
  // kind, not a name, not a character of its paths.
  const history = (await events(page)).filter((event) => event.action.startsWith('plugin.'))
  const refused = history.filter((event) => event.outcome !== 'success')
  expect(refused.map((event) => [event.action, event.summary]).sort()).toEqual([
    ['plugin.read', 'Asked to read a kind its file doesn’t name, for the plugin tinker'],
    [
      'plugin.server',
      'Asked a Service in default for a path its file doesn’t list, for the plugin Tinker’s page',
    ],
  ])
  expect(JSON.stringify(history)).not.toMatch(
    /WRITTEN-BY-THE-PLUGIN|xxxxxxxx|Deployment|storefront|Application|NodePool|nowhere|Thing/,
  )
})

/**
 * A plugin whose code reads its own kind over and over, each time picked by a label of its own:
 * each is a read of its own, and one the cluster answers. One list at a time, ended as soon as
 * it's answered, and unhurried: within what a page may keep and ask. Five more than a while
 * allows; it says how many were made, how the rest ended, and what it was told.
 */
const READS_MANY = `box.then(({ post, listen }) => {
  const MANY = ${READ_LIMITS.differentAWhile + 5}
  const commit = (steps) => post(JSON.stringify({ commit: steps }))
  let n = 0
  let made = 0
  let answered = 0
  let told = ''
  const refused = []
  const next = () => {
    if (n === MANY) {
      return commit([
        ['change', 1, { name: 'made ' + made + ', refused ' + refused.length + ' as ' + [...new Set(refused)].join(' ') + '; told … ' + told.slice(-61) }],
      ])
    }
    n++
    post(JSON.stringify({ read: n, what: 'list', kind: 'example.com/Widget', labels: ['mine=n' + n] }))
  }
  listen((text) => {
    const said = JSON.parse(text)
    if (said.open) {
      commit([['make', 1, 'Header', { name: 'reading' }], ['put', 0, 1]])
      next()
    }
    if (said.read !== n || said.read === answered) return
    if (said.ended) {
      answered = n
      refused.push(said.ended)
      told = said.said
      return setTimeout(next, 150)
    }
    if (!said.objects) return
    answered = n
    made++
    post(JSON.stringify({ stop: n }))
    setTimeout(next, 220)
  })
})
`

test('a plugin’s page that asks to read more different things than a while allows: each read up to there is made and in the history, each new one after is refused before the cluster is asked, and the page goes on', async ({
  launch,
  clusters,
}) => {
  test.setTimeout(240_000)
  const most = READ_LIMITS.differentAWhile
  const folder = mkdtempSync(join(tmpdir(), 'lumovi-included-'))
  writeFileSync(join(folder, 'tinker.yaml'), TINKER)
  writeFileSync(join(folder, 'tinker.js'), READS_MANY)
  const { page } = await launch({ env: { LUMOVI_TEST_INCLUDED_PLUGINS_DIR: folder } })
  await openCluster(page)
  await go(page, `#/cluster/${CONTEXTS.demo}/plugins/tinker/overview`)
  const said = body(page).locator('h2').first()
  await expect(said).toContainText('reading', { timeout: 20_000 })
  // Its code was told so, read by read, with Lumovi's sentence and how long is left; and it
  // wasn't stopped for asking.
  await expect(said).toContainText(`made ${most}, refused 5 as too-many-reads`, {
    timeout: 200_000,
  })
  await expect(said).toContainText(
    // (The page shows the message's last 61 characters: with 9 minutes left it's a character
    // shorter, and the slice starts at the space before "Lumovi". The words and the numbers are
    // whole either way.)
    /told …\s+Lumovi lists, so it can read nothing new for (10|9) more minutes\./,
  )
  await expect(page.getByTestId('plugin-ended')).toHaveCount(0)
  // The cluster was asked for each read that had a place, as the person, and for none of the
  // five after.
  const asked = new Set(
    clusters.demo.requests
      .filter((r) => r.path.endsWith('/widgets'))
      .flatMap((r) => /labelSelector=mine%3Dn(\d+)/.exec(r.search)?.[1] ?? []),
  )
  expect([...asked].map(Number).sort((a, b) => a - b)).toEqual(
    Array.from({ length: most }, (_, n) => n + 1),
  )
  // In the history: every read that was made, each as it was read; then one entry of Lumovi's
  // own, with nothing of what was asked for in it.
  const history = await events(page, { actions: ['plugin.read'], limit: 1000 })
  const listed = history.filter((event) => event.summary === 'Read Widgets for the plugin tinker')
  expect(listed.map((event) => event.details?.labelSelector).sort()).toEqual(
    Array.from({ length: most }, (_, n) => `mine=n${n + 1}`).sort(),
  )
  const rest = history.filter((event) => !listed.includes(event))
  expect(rest.map((event) => [event.outcome, event.summary])).toEqual([
    [
      'refused',
      expect.stringMatching(
        /^The plugin Tinker’s page asked to read more than Lumovi lists in ten minutes: its new reads are refused for the next (10|9) minutes$/,
      ),
    ],
  ])
  expect(rest[0]!.details).toMatchObject({
    plugin: 'tinker',
    pluginVersion: '1.0.0',
    refused: 'too-many-reads',
    listed: most,
  })
  expect(JSON.stringify(rest)).not.toContain('mine=')
})
