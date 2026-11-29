import { CUSTOM } from '../mock-cluster/fixtures/custom.ts'
import {
  CONTEXTS,
  DEMO,
  expect,
  goTo,
  hoverForTooltip,
  openCluster,
  panel,
  test,
} from './fixtures.ts'

test.describe('demo cluster', () => {
  test.beforeEach(async ({ page }) => {
    await openCluster(page)
  })

  test('summarises cluster health', async ({ page }) => {
    await expect(page.getByText(`· Kubernetes ${DEMO.gitVersion}`)).toContainText('127.0.0.1:')
    await expect(page).toHaveTitle(`Overview · ${CONTEXTS.demo} — Lumovi`)
    const nodes = page.getByRole('region', { name: 'Nodes ready' })
    await expect(nodes).toContainText('3/4')
    await expect(nodes).toContainText('1 not ready')
    const pods = page.getByRole('region', { name: 'Pods running' })
    await expect(pods).toContainText('28')
    await expect(pods).toContainText('8 unhealthy')
    const workloads = page.getByRole('region', { name: 'Workloads healthy' })
    await expect(workloads).toContainText('8/12')
    await expect(workloads).toContainText('4 degraded')
    await expect(page.getByRole('region', { name: 'Warnings', exact: true })).toContainText(
      'In the last hour',
    )
  })

  test('shows CPU and memory against capacity', async ({ page }) => {
    const cpu = page.getByRole('region', { name: 'CPU', exact: true })
    await expect(cpu.getByRole('meter', { name: 'CPU usage' })).toHaveAttribute(
      'aria-valuenow',
      /\d+/,
    )
    await expect(cpu).toContainText('cores in use')
    await expect(cpu.getByLabel(/^Requests: \d+%$/)).toBeAttached()
    await expect(cpu).toContainText('Limits')
    const memory = page.getByRole('region', { name: 'Memory', exact: true })
    await expect(memory).toContainText('GiB in use')
    // With Prometheus, the trend covers the last hour, and leads to the history.
    await expect(memory).toContainText('Last hour')
    await memory.getByRole('button', { name: 'History' }).click()
    await expect(page.getByRole('heading', { level: 1 })).toHaveText('Metrics')
    await expect(
      page.getByRole('group', { name: 'Metric' }).getByRole('button', { name: 'Memory' }),
    ).toHaveAttribute('aria-pressed', 'true')
  })

  test('without history, the trend is what this session saw', async ({ launch }) => {
    const { page } = await launch()
    await page.evaluate(() => window.lumovi!.app.setMetricsSource('demo', { mode: 'off' }))
    await openCluster(page)
    const cpu = page.getByRole('region', { name: 'CPU', exact: true })
    await expect(cpu).toContainText('Collecting usage…')
    await expect(cpu).toContainText('Since you opened it', { timeout: 15_000 })
    await expect(cpu.getByRole('button', { name: 'History' })).toHaveCount(0)
  })

  test('draws usage trends with a hover readout', async ({ page }) => {
    // The hour of history replaces the live trend once Prometheus answers; hover that one.
    await expect(page.getByRole('region', { name: 'CPU', exact: true })).toContainText(
      'Last hour',
      { timeout: 15_000 },
    )
    const trend = page.getByRole('img', { name: /^CPU usage trend, now \d+%$/ })
    await expect(trend).toBeVisible({ timeout: 15_000 })
    // Hovered where the trend is now: on a slow machine the page can still settle (fonts…),
    // and a shift moves the trend out from under a pointer placed earlier.
    await expect(async () => {
      await trend.hover({ position: { x: 4, y: 24 } })
      await expect(page.getByRole('tooltip').filter({ hasText: '%' })).toBeVisible({
        timeout: 1000,
      })
    }).toPass()
    const { width } = (await trend.boundingBox())!
    await trend.hover({ position: { x: width - 2, y: 24 } })
    await page.mouse.move(0, 0)
    await expect(page.getByRole('tooltip')).toHaveCount(0)
  })

  test('a namespace without running pods, picked on another page', async ({ page, clusters }) => {
    await expect(page.getByRole('list', { name: 'Top CPU' })).toBeVisible()
    await goTo(page, 'Pods')
    await page.getByRole('button', { name: 'Namespace' }).click()
    await page.getByRole('option', { name: DEMO.terminatingNamespace }).click()
    await page
      .getByRole('navigation', { name: 'Resources' })
      .getByRole('link', { name: 'Overview' })
      .click()
    // Once its usage is in: nothing to rank, and nothing breaks.
    await expect
      .poll(() =>
        clusters.demo.requests.some(
          (r) =>
            r.path === `/apis/metrics.k8s.io/v1beta1/namespaces/${DEMO.terminatingNamespace}/pods`,
        ),
      )
      .toBe(true)
    await expect(page.getByRole('region', { name: 'CPU', exact: true })).toBeVisible()
    await expect(page.getByRole('list', { name: 'Top CPU' })).toHaveCount(0)
    await expect(page.getByRole('list', { name: 'Top memory' })).toHaveCount(0)
    await expect(page.getByRole('alert')).toHaveCount(0)
  })

  test('breaks pods down by status and namespace', async ({ page }) => {
    const bar = page.getByRole('list', { name: 'Pods by status' })
    await expect(bar.getByRole('listitem', { name: 'Running: 28' })).toBeVisible()
    await expect(bar.getByRole('listitem', { name: 'Failing: 5' })).toBeVisible()
    await hoverForTooltip(bar.getByRole('listitem', { name: 'Failing: 5' }), 'Failing: 5')

    const namespaces = page.getByRole('list', { name: 'Pods by namespace' })
    await expect(namespaces.getByRole('button', { name: /shop/ })).toContainText('issues')
    await namespaces.getByRole('button', { name: /^data/ }).click()
    await expect(page.getByRole('button', { name: 'Namespace' })).toHaveText('data')
    await expect(page.getByText('Workloads, pods and events in data')).toBeVisible()
    await expect(page.getByRole('region', { name: 'Pods running' })).toContainText('1 unhealthy')
  })

  test('lists nodes and opens one', async ({ page }) => {
    const card = page.getByRole('region', { name: 'Nodes', exact: true })
    await expect(page.getByRole('meter', { name: `${DEMO.nodes.worker2} Mem` })).toHaveAttribute(
      'data-severity',
      'critical',
    )
    await expect(page.getByRole('meter', { name: `${DEMO.nodes.worker1} CPU` })).toHaveAttribute(
      'data-severity',
      'warn',
    )
    await expect(card.getByRole('button', { name: new RegExp(DEMO.nodes.worker3) })).toContainText(
      'cores',
    )
    await page.getByRole('button', { name: new RegExp(`^${DEMO.nodes.worker2}`) }).click()
    await expect(panel(page, 'Node', DEMO.nodes.worker2)).toBeVisible()
  })

  test('points at what needs attention', async ({ page }) => {
    const attention = page.getByRole('list', { name: 'Needs attention' })
    await expect(attention.getByRole('button').first()).toContainText('Unavailable')
    await attention.getByRole('button', { name: /recommendations\s*Deployment/ }).click()
    await expect(panel(page, 'Deployment', DEMO.deployments.recommendations)).toBeVisible()
  })

  test('points at cert-manager’s Certificates that expire soon or aren’t Ready, from their own status, reading no Secret', async ({
    page,
    clusters,
  }) => {
    const DAY = 24 * 60 * 60 * 1000
    const at = (offset: number) => new Date(Date.now() + offset).toISOString()
    const FAILED = 'The certificate request has failed to complete and will be retried'
    const ready = { type: 'Ready', status: 'True', reason: 'Ready', message: 'Up to date' }
    const failed = { type: 'Ready', status: 'False', reason: 'Failed', message: FAILED }
    /** A Certificate in shop whose certificate ends in `days` (and two hours). */
    const certificate = (name: string, days: number, condition: object, from = true) =>
      clusters.demo.upsert({
        apiVersion: 'cert-manager.io/v1',
        kind: 'Certificate',
        metadata: { name, namespace: 'shop', creationTimestamp: at(-80 * DAY) },
        spec: { secretName: name, issuerRef: { name: 'letsencrypt', kind: 'ClusterIssuer' } },
        status: {
          conditions: [condition],
          ...(from ? { notBefore: at(-84 * DAY) } : {}),
          notAfter: at(days * DAY + 2 * 60 * 60 * 1000),
        },
      })
    certificate('expiring-tls', 6, ready)
    // Failing to renew and near its end: the worse of the two, its end said first.
    certificate('renewing-tls', 3, failed)
    certificate('gone-tls', -3, failed)
    // Without cert-manager's own words: its reason said, where its end is the worse.
    const unsaid = { type: 'Ready', status: 'False', reason: 'Failed' }
    certificate('quiet-tls', 4, unsaid)
    certificate('silent-past-tls', -5, unsaid)
    // Its start not said: its end alone.
    certificate('startless-tls', 5, ready, false)
    const attention = page.getByRole('list', { name: 'Needs attention' })
    const more = page.getByRole('button', { name: /^Show all \d+$/ })
    const row = (name: string) => attention.getByRole('button', { name: new RegExp(name) })
    await expect(more.or(row('expiring-tls'))).toBeVisible()
    if (await more.isVisible()) await more.click()
    await expect(row('expiring-tls')).toContainText('Expires soon')
    // (Its own row names the kind once.)
    await expect(row('expiring-tls')).toContainText('Certificate · shop · Expires in 6 days')
    await expect(row('expiring-tls')).not.toContainText('Certificate expires')
    await expect(row('renewing-tls')).toContainText('Failed')
    await expect(row('renewing-tls')).not.toContainText('Expires soon')
    await expect(row('renewing-tls')).toContainText(
      `Certificate · shop · Expires in 3 days · ${FAILED}`,
    )
    await expect(row('gone-tls')).toContainText('Expired')
    await expect(row('gone-tls')).toContainText(
      `Certificate · shop · Expired 2 days ago · ${FAILED}`,
    )
    await expect(row('quiet-tls')).toContainText('Failed')
    await expect(row('quiet-tls')).toHaveText(/Certificate · shop · Expires in 4 days$/)
    await expect(row('silent-past-tls')).toContainText('Expired')
    await expect(row('silent-past-tls')).toHaveText(
      /Certificate · shop · Expired 4 days ago · Failed$/,
    )
    await expect(row('startless-tls')).toContainText('Certificate · shop · Expires in 5 days')
    // Else as its own list says it: failed, not one cert-manager is still issuing, nor a fine one.
    await expect(row(CUSTOM.certificates.failing)).toContainText('Failed')
    await expect(row(CUSTOM.certificates.failing)).toContainText('Certificate · shop')
    await expect(row(CUSTOM.certificates.issuing)).toHaveCount(0)
    await expect(row(CUSTOM.certificates.ready)).toHaveCount(0)
    await row('expiring-tls').click()
    await expect(panel(page, 'Certificate', 'expiring-tls')).toBeVisible()
    // What it says comes from the Certificates alone: no Secret is read.
    expect(clusters.demo.requests.filter((r) => /\/secrets(\/|$)/.test(r.path))).toEqual([])
  })

  test('shows recent warnings', async ({ page }) => {
    const warnings = page.getByRole('list', { name: 'Recent warnings' })
    await expect(warnings.getByRole('listitem')).toHaveCount(6)
    await warnings.getByRole('button', { name: /FailedScheduling/ }).click()
    await expect(panel(page, 'Pod', 'redis-1')).toBeVisible()
  })

  test('ranks the busiest pods', async ({ page }) => {
    const top = page.getByRole('list', { name: 'Top memory' })
    await expect(top.getByRole('listitem')).toHaveCount(5)
    await expect(page.getByRole('list', { name: 'Top CPU' }).getByRole('listitem')).toHaveCount(5)
    const first = top.getByRole('button').first()
    const name = (await first.locator('span').first().locator('span').first().textContent())!
    await first.click()
    await expect(panel(page, 'Pod', name)).toBeVisible()
  })
})

test('explains missing metrics and a calm cluster', async ({ page, clusters }) => {
  await openCluster(page, CONTEXTS.sandbox)
  await expect(page.getByRole('region', { name: 'Nodes ready' })).toContainText('All ready')
  await expect(page.getByRole('region', { name: 'Pods running' })).toContainText('No pods yet')
  await expect(page.getByRole('region', { name: 'Workloads healthy' })).toContainText(
    'No workloads yet',
  )
  await expect(page.getByRole('region', { name: 'Warnings', exact: true })).toContainText('0')
  const cpu = page.getByRole('region', { name: 'CPU', exact: true })
  await expect(cpu).toContainText('Live usage needs metrics-server')
  await expect(cpu).toContainText('requested')
  await expect(cpu.getByRole('meter', { name: 'CPU requested' })).toBeVisible()
  await expect(page.getByText('Everything looks healthy.')).toBeVisible()
  await expect(page.getByText('No warnings. Nice.')).toBeVisible()
  await expect(page.getByRole('list', { name: 'Top CPU' })).toHaveCount(0)
  // Without cert-manager, nothing is asked of certificates.
  expect(clusters.sandbox.requests.filter((r) => r.path.includes('certificates'))).toEqual([])
})

test('shows an error when the cluster is unreachable', async ({ page }) => {
  // Windows takes about two seconds to give up on each refused connection.
  const timeout = 20_000
  await openCluster(page, CONTEXTS.offline)
  await expect(page.getByRole('alert')).toContainText('Can’t reach the cluster', { timeout })
  await expect(page.getByRole('button', { name: 'Switch cluster' })).toContainText('Unavailable')
  await page.getByRole('button', { name: 'Try again' }).click()
  // Each card may say so too, while the cluster stays unreachable.
  await expect(page.getByRole('alert').filter({ hasText: 'ECONNREFUSED' }).first()).toBeVisible({
    timeout,
  })
})

test('keeps working when one resource is forbidden', async ({ page, clusters }) => {
  const clear = clusters.demo.fail('/api/v1/events', {
    status: 403,
    contentType: 'application/json',
    body: JSON.stringify({
      kind: 'Status',
      message: 'events is forbidden: User "demo" cannot list resource "events"',
    }),
  })
  await openCluster(page)
  const warnings = page.getByRole('region', { name: 'Recent warnings' })
  await expect(warnings.getByRole('alert')).toContainText('Access denied')
  await expect(warnings.getByRole('alert')).toContainText('events is forbidden')
  await expect(page.getByRole('region', { name: 'Warnings', exact: true })).toContainText('—')
  await expect(page.getByRole('region', { name: 'Nodes ready' })).toContainText('3/4')

  clear()
  await warnings.getByRole('button', { name: 'Try again' }).click()
  await expect(warnings.getByRole('list', { name: 'Recent warnings' })).toBeVisible()
})

test('an account that may not list nodes has the rest of the page, the node parts saying why', async ({
  page,
  clusters,
}) => {
  // As Kubernetes' own `view` role: everything in the namespaces, no nodes.
  clusters.demo.deny({ verb: 'list', resource: 'nodes' })
  await openCluster(page)
  const tile = page.getByRole('region', { name: 'Nodes ready' })
  await expect(tile).toContainText('Not allowed to list nodes')
  await expect(tile).toContainText('—')
  for (const title of ['Nodes', 'CPU', 'Memory']) {
    await expect(page.getByRole('region', { name: title, exact: true })).toContainText(
      'Your account isn’t allowed to list nodes.',
    )
  }
  await expect(page.getByRole('region', { name: 'Pods running' })).not.toContainText('—')
  await expect(
    page.getByRole('region', { name: 'Recent warnings' }).getByRole('list'),
  ).toBeVisible()
})
