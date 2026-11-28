/**
 * The renderer's workers: started from its own pages, and answering. Where one isn't (under a
 * newer Electron, say), this fails by name, before what rests on them does: the logs' search and
 * histogram, and the YAML editor's checks, which go without marks.
 */
import { DEMO } from '../mock-cluster/kubeconfig.ts'
import { open } from './action-helpers.ts'
import { expect, openCluster, panel, test } from './fixtures.ts'

test('the renderer’s workers start from its own pages and answer: the logs’ search and histogram', async ({
  lumovi,
  clusters,
}) => {
  const { page } = lumovi
  const refused: string[] = []
  page.on('requestfailed', (request) => {
    const file = request.url().split('/').at(-1)!
    if (/\.worker-[\w-]+\.js$/.test(file)) refused.push(`${file}: ${request.failure()?.errorText}`)
  })
  await openCluster(page)
  await open(page, 'Deployments', DEMO.deployments.storefront)
  const detail = panel(page, 'Deployment', DEMO.deployments.storefront)
  await detail.getByRole('tab', { name: 'Logs' }).click()
  const log = detail.getByRole('log', { name: 'Logs for app' })
  const line = 'a line only the workers’ test writes'
  clusters.demo.appendLogs('shop', DEMO.pods.storefront[0]!, 'app', [line])
  await expect(log).toContainText(line)
  await detail.getByLabel('Search logs').fill(line)
  for (const name of ['histogram.worker', 'match.worker']) {
    await expect
      .poll(
        () => ({
          started: page.workers().some((worker) => worker.url().includes(name)),
          refused: refused.filter((said) => said.startsWith(name)),
        }),
        { message: `${name} started` },
      )
      .toEqual({ started: true, refused: [] })
    const worker = page.workers().find((each) => each.url().includes(name))!
    expect(await worker.evaluate(() => typeof self.postMessage), name).toBe('function')
  }
  // And what the search's is for: only the line searched for is left.
  await expect(log.locator('[data-level]')).toHaveCount(1)
})
