/**
 * The tests' stand-in for helm (tests/e2e/helm/helm), where it waits: a helm a test holds goes on
 * when the test lets it, or ends when what started it is gone, so none outlives its test with
 * the test's folder open (LMV-409).
 */
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { letGoOfHolds } from '../e2e/fixtures.ts'
import { expect, test } from './fixtures.ts'

const HELM = resolve('tests/e2e/helm/helm')

const running = (pid: number) => {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** A folder for helm, its upgrade held until `released` is there. */
function held() {
  const dir = mkdtempSync(join(tmpdir(), 'lumovi-fake-helm-'))
  const released = join(dir, 'released')
  writeFileSync(join(dir, 'holds.json'), JSON.stringify({ upgrade: released }))
  return { dir, released }
}

test('a held helm ends when what started it is gone, and goes on when its hold is let go of', async () => {
  // Started by a process that says its helm's id and is gone a moment later.
  const { dir } = held()
  const starter = `const helm = require('node:child_process').spawn(process.execPath, [${JSON.stringify(HELM)}, 'upgrade', 'shop'], { stdio: 'ignore' }); process.stdout.write(String(helm.pid)); setTimeout(() => process.exit(0), 300)`
  const said = execFileSync(process.execPath, ['-e', starter], {
    env: { ...process.env, FAKE_HELM_DIR: dir, NODE_OPTIONS: '' },
    encoding: 'utf8',
  })
  // (Written, not logged: a log of a number has colours where the tests' processes ask for them.)
  const pid = Number(said.trim())
  expect(pid, said).toBeGreaterThan(0)
  await expect.poll(() => running(pid), { timeout: 5_000 }).toBe(false)

  // Held by a test that's still there: it waits, and goes on once the hold is let go of.
  const second = held()
  const helm = spawn(process.execPath, [HELM, 'upgrade', 'shop'], {
    env: { ...process.env, FAKE_HELM_DIR: second.dir, NODE_OPTIONS: '' },
    stdio: 'ignore',
  })
  const ended = new Promise<number | null>((done) => helm.on('exit', (code) => done(code)))
  await expect.poll(() => running(helm.pid!), { timeout: 2_000 }).toBe(true)
  letGoOfHolds(second.dir)
  await expect.poll(() => ended.then(() => 'ended'), { timeout: 5_000 }).toBe('ended')
  // (Letting go of what's already let go of, or of a folder with no holds, does nothing.)
  letGoOfHolds(second.dir)
  letGoOfHolds(mkdtempSync(join(tmpdir(), 'lumovi-fake-helm-')))
})
