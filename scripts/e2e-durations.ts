/**
 * How long each test took on CI, by platform, from a run's logs (the `list` reporter says it of
 * each test): tests/durations.json, which splits the tests over CI's shards (e2e-shard.ts). Run
 * it on a full run of main from time to time, as tests come and go:
 *
 *   npm run test:durations -- <run id>
 *
 * Needs the GitHub CLI, signed in. It fails, saying which, where a test of this checkout has no time
 * of its own on any system and wasn't skipped on all of them: one renamed or added since the run,
 * whose shard would be chosen blind.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { listed } from './new-tests.ts'

/** A test's line: `✓  12 [desktop] › tests/e2e/x.spec.ts:10:1 › title (12.3s)` (`ok` on Windows). */
const LINE =
  /(?:✓|✘|ok|x)\s+\d+\s+(?:(\[[^\]]+\]) › )?(\S+?):\d+:\d+ › (.+?) \((\d+(?:\.\d+)?)(ms|s|m)\)\s*$/
/** A skipped test's line: `-  12 [desktop] › tests/e2e/x.spec.ts:10:1 › title`, its time or not. */
const SKIPPED =
  /^\s*-\s+\d+\s+(?:(\[[^\]]+\]) › )?(\S+?):\d+:\d+ › (.+?)(?: \(\d+(?:\.\d+)?(?:ms|s|m)\))?\s*$/
const UNIT = { ms: 0.001, s: 1, m: 60 }

const nameOf = (project: string | undefined, file: string, title: string) =>
  [project, file.split('\\').join('/'), title].filter(Boolean).join(' › ')

/** What a job's log says of its tests: how long each took (its first try), and which were skipped. */
export function timesIn(log: string): { took: Record<string, number>; skipped: string[] } {
  const took: Record<string, number> = {}
  const skipped: string[] = []
  for (const raw of log.split('\n')) {
    // (What gh puts in front of a line, the job and its step; GitHub's time; Playwright's colours.)
    const line = raw
      // eslint-disable-next-line no-control-regex
      .replace(/\x1b\[[0-9;]*m/g, '')
      .replace(/^[^\t\n]*\t[^\t\n]*\t/, '')
      .replace(/^\d{4}-\d\d-\d\dT[\d:.]+Z /, '')
    if (line.includes('(retry #')) continue
    const ran = LINE.exec(line)
    if (ran) {
      const [, project, file, title, amount, unit] = ran
      took[nameOf(project, file!, title!)] =
        Math.round(Number(amount) * UNIT[unit as keyof typeof UNIT] * 10) / 10
      continue
    }
    const skip = SKIPPED.exec(line)
    if (skip) skipped.push(nameOf(skip[1], skip[2]!, skip[3]!))
  }
  return { took, skipped }
}

/**
 * Of the tests `listed`, those with no time on any system that weren't skipped on all of them
 * either: `found` by system, and what each system skipped.
 */
export function withoutATime(
  tests: string[],
  found: Record<string, Record<string, number>>,
  skipped: Record<string, string[]>,
): string[] {
  const timed = new Set(Object.values(found).flatMap((times) => Object.keys(times)))
  const systems = Object.keys(found)
  return tests.filter(
    (name) =>
      !timed.has(name) &&
      !(systems.length > 0 && systems.every((system) => skipped[system]?.includes(name))),
  )
}

if (import.meta.main) {
  const run = process.argv[2]
  if (!run) {
    console.error('Usage: npm run test:durations -- <run id>')
    process.exit(1)
  }
  const gh = (...args: string[]) =>
    execFileSync('gh', [...args, '-R', 'Lumovi/Lumovi'], {
      encoding: 'utf8',
      maxBuffer: 256 * 1024 * 1024,
    })

  const PLATFORMS = { ubuntu: 'linux', macos: 'darwin', windows: 'win32' } as const
  const jobs = (
    JSON.parse(gh('run', 'view', run, '--json', 'jobs')) as {
      jobs: { databaseId: number; name: string }[]
    }
  ).jobs.flatMap(({ databaseId, name }) => {
    // E2E (macos-latest, 2/4), and the integration tests', which run on Linux.
    const os = /^E2E \((\w+)-/.exec(name)?.[1] as keyof typeof PLATFORMS | undefined
    if (os && PLATFORMS[os]) return [{ id: databaseId, platform: PLATFORMS[os] }]
    if (name.startsWith('Integration')) return [{ id: databaseId, platform: 'linux' }]
    return []
  })

  const durations = JSON.parse(readFileSync('tests/durations.json', 'utf8')) as Record<
    string,
    Record<string, number>
  >
  const found: Record<string, Record<string, number>> = {}
  const skipped: Record<string, string[]> = {}
  for (const { id, platform } of jobs) {
    const { took, skipped: none } = timesIn(gh('run', 'view', run, '--log', '--job', String(id)))
    Object.assign((found[platform] ??= {}), took)
    ;(skipped[platform] ??= []).push(...none)
  }
  for (const [platform, tests] of Object.entries(found)) {
    durations[platform] = Object.fromEntries(
      Object.entries(tests).sort(([a], [b]) => (a < b ? -1 : 1)),
    )
    console.log(`${platform}: ${Object.keys(tests).length} tests`)
  }
  writeFileSync('tests/durations.json', `${JSON.stringify(durations, null, 2)}\n`)
  const untimed = withoutATime(listed(resolve('.')), found, skipped)
  if (untimed.length > 0) {
    console.error(
      `${untimed.length} tests have no time of their own in run ${run}: run it on a full run of this commit.\n${untimed.join('\n')}`,
    )
    process.exitCode = 1
  }
}
