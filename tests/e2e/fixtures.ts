/**
 * Test fixtures: every worker gets its own mock clusters and kubeconfig, every
 * test gets a fresh Lumovi window with an isolated user-data directory.
 * When the build is instrumented, coverage from the main, preload and
 * renderer processes is written to `.nyc_output/` for `nyc report`.
 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { execFileSync } from 'node:child_process'
import { cpus, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  _electron as electron,
  expect,
  type ElectronApplication,
  type Locator,
  type Page,
  type TestInfo,
} from '@playwright/test'
import { CONTEXTS, startTestClusters, type TestClusters } from '../mock-cluster/kubeconfig.ts'
import { startMockDownloads, type MockDownloads } from '../mock-downloads/server.ts'
import { endedNaming, endedWhole, test as base, testTempFolder } from '../temp-folders.ts'

export { CONTEXTS, expect }
export { DEMO, LARGE, SANDBOX, DEMO_TOKEN, MISSING_PLUGIN } from '../mock-cluster/kubeconfig.ts'

export const COVERAGE_DIR = resolve('.nyc_output')

export interface LaunchOptions {
  /** Extra or overridden environment variables; `undefined` removes a variable. */
  env?: Record<string, string | undefined>
  /** Reuse a user-data directory, e.g. to test persistence across restarts. */
  userDataDir?: string
  /** Told the app's user data before it starts (the launch fixture's, to end one cut short). */
  starting?: (userDataDir: string) => void
  /** Theme to seed into settings.json before launch. */
  theme?: 'system' | 'light' | 'dark'
  args?: string[]
  /**
   * Lay the app out at the default window size even on a smaller screen, by
   * zooming out (true unless a test is about narrow windows). Off for a
   * picture at another size: on, a smaller window shows the 1440 layout
   * zoomed out, not that size's own.
   */
  fullLayout?: boolean
}

/** Whether the suite runs against a packaged app (LUMOVI_E2E_EXECUTABLE), not the build in out/. */
export const PACKAGED = Boolean(process.env.LUMOVI_E2E_EXECUTABLE)

/** The app's default content size; tests are written against this layout. */
const REFERENCE_SIZE = { width: 1440, height: 920 }

export interface Lumovi {
  app: ElectronApplication
  page: Page
  userDataDir: string
  /** Where the stand-in helm records its calls and reads scripted answers (tests/e2e/helm). */
  helmDir?: string
  close(): Promise<void>
}

/** Keeps test windows and copies out of your way (see the file). */
const HARNESS = ['-r', resolve('tests/e2e/harness.cjs')]

/** The stand-in for helm the e2e tests run, instead of a real one. */
const FAKE_HELM = resolve('tests/e2e/helm', process.platform === 'win32' ? 'helm.cmd' : 'helm')

/** Lets every helm held in `dir` (its holds.json) go on, as the test that held it would have. */
export function letGoOfHolds(dir: string): void {
  let holds: Record<string, string>
  try {
    holds = JSON.parse(readFileSync(join(dir, 'holds.json'), 'utf8')) as Record<string, string>
  } catch {
    return
  }
  for (const released of Object.values(holds)) {
    if (!existsSync(released)) writeFileSync(released, '')
  }
}

/**
 * A step of closing the app, given at most `ms`: past that, it's said (with what it was) and
 * given up on, so a test that passed isn't failed by an app that's slow to go.
 */
async function within(what: string, ms: number, step: () => Promise<unknown>): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined
  const late = new Promise<false>((resolve) => {
    timer = setTimeout(() => resolve(false), ms)
  })
  try {
    const done = await Promise.race([step().then(() => true as const), late])
    if (!done) console.warn(`Closing the app: ${what} took more than ${ms / 1000} s.`)
    return done
  } finally {
    clearTimeout(timer)
  }
}

async function collectCoverage(app: ElectronApplication): Promise<void> {
  for (const window of app.windows()) {
    try {
      // (As JSON, made in the page: one text crosses to here, rather than the whole object, a
      // field at a time, which took two seconds of every test.)
      const coverage = await window.evaluate(() => {
        const w = window as unknown as {
          __coverage__?: object
          __lumoviCoverage__?: () => object | undefined
        }
        return [w.__coverage__, w.__lumoviCoverage__?.()].map((data) =>
          data ? JSON.stringify(data) : undefined,
        )
      })
      for (const text of coverage) {
        if (!text) continue
        mkdirSync(COVERAGE_DIR, { recursive: true })
        writeFileSync(join(COVERAGE_DIR, `${randomUUID()}.json`), text)
      }
    } catch {
      // The window may already be gone (e.g. a test closed it).
    }
  }
}

export async function launchApp(
  /** The kubeconfig the app sees: the mock clusters', or a test cluster's. */
  kubeconfig: string,
  options: LaunchOptions = {},
): Promise<Lumovi> {
  const userDataDir = options.userDataDir ?? mkdtempSync(join(tmpdir(), 'lumovi-user-'))
  // (Said before it starts: an app whose start is cut short has no handle to end it by.)
  options.starting?.(userDataDir)
  if (options.theme) {
    mkdirSync(userDataDir, { recursive: true })
    writeFileSync(join(userDataDir, 'settings.json'), JSON.stringify({ theme: options.theme }))
  }
  const env: Record<string, string> = {}
  const merged = {
    ...process.env,
    KUBECONFIG: kubeconfig,
    LUMOVI_COVERAGE_DIR: COVERAGE_DIR,
    // Never the developer's own plugins.
    LUMOVI_PLUGINS_DIR: join(userDataDir, 'plugins'),
    // Never GitHub's sponsor.json: a closed port, so Lumovi's own card (sponsor.spec.ts serves one).
    LUMOVI_SPONSOR_URL: 'http://127.0.0.1:9/',
    // Where the harness writes why a page or the app went away (harness.cjs).
    LUMOVI_E2E_EVENTS: join(userDataDir, 'app-events.log'),
    // Keep tests independent of the developer's login shell, and their proxy.
    SHELL: undefined,
    ELECTRON_RENDERER_URL: undefined,
    HTTPS_PROXY: undefined,
    https_proxy: undefined,
    HTTP_PROXY: undefined,
    http_proxy: undefined,
    NO_PROXY: undefined,
    no_proxy: undefined,
    ...options.env,
  }
  for (const [key, value] of Object.entries(merged)) {
    if (value !== undefined) env[key] = value
  }
  // LUMOVI_E2E_EXECUTABLE runs the suite against a packaged app instead of the build in out/.
  const executablePath = process.env.LUMOVI_E2E_EXECUTABLE
  const app = await electron.launch({
    ...(executablePath ? { executablePath } : {}),
    args: [
      ...HARNESS,
      ...(executablePath ? [] : ['.']),
      `--user-data-dir=${userDataDir}`,
      // Parallel test windows cover each other. Like Playwright does for browsers,
      // keep covered windows rendering at full speed: otherwise animation frames
      // stop (dialogs never finish closing, clicks wait for stability) and timers slow.
      '--disable-renderer-backgrounding',
      '--disable-backgrounding-occluded-windows',
      '--disable-background-timer-throttling',
      '--disable-features=CalculateNativeWinOcclusion',
      // Numbers and dates as the tests expect them, whatever this computer's language is.
      '--lang=en-US',
      ...(options.args ?? []),
    ],
    env,
    // Let the app's own theme (nativeTheme) drive prefers-color-scheme.
    colorScheme: null,
  })
  const page = await app.firstWindow()
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.setBackgroundThrottling(false)
  })
  // Transitions are shortened under reduced motion, which keeps the tests quick and stable.
  await page.emulateMedia({ reducedMotion: 'reduce' })
  // Reproduce a smaller screen (e.g. LUMOVI_E2E_WINDOW=1024x768, like CI runners).
  const size = (
    'LUMOVI_E2E_WINDOW' in (options.env ?? {})
      ? options.env!.LUMOVI_E2E_WINDOW
      : process.env.LUMOVI_E2E_WINDOW
  )
    ?.split('x')
    .map(Number)
  if (size) {
    await app.evaluate(({ BrowserWindow }, [width, height]) => {
      BrowserWindow.getAllWindows()[0]!.setSize(width!, height!)
    }, size)
  }
  if (options.fullLayout ?? true) {
    // Small screens (CI runners have 1024x768) would otherwise show fewer
    // table columns than the tests expect. macOS shrinks the window to the
    // screen only when it is shown, so fit again whenever the size changes.
    await app.evaluate(({ BrowserWindow }, reference) => {
      const win = BrowserWindow.getAllWindows()[0]!
      const fit = () => {
        const [width, height] = win.getContentSize()
        win.webContents.setZoomFactor(
          Math.min(1, width! / reference.width, height! / reference.height),
        )
      }
      fit()
      win.on('show', fit)
      win.on('resize', fit)
    }, REFERENCE_SIZE)
  }
  let closed = false
  return {
    app,
    page,
    userDataDir,
    async close() {
      if (closed) return
      closed = true
      await within('collecting coverage', 15_000, () => collectCoverage(app))
      // What its main process has running as it's asked to quit, to say if it doesn't (once
      // it's asked, it can't be asked anything else).
      let running = '(it doesn’t answer)'
      await within('asking what it has running', 5_000, async () => {
        running = (await app.evaluate(() => process.getActiveResourcesInfo())).join(', ')
      }).catch(() => undefined)
      // The app may already have quit on its own (e.g. a test closed its window).
      const quit = await within('quitting', 15_000, () => app.close().catch(() => undefined))
      if (!quit) {
        console.warn(`The app didn’t quit: it had ${running}. It’s stopped.`)
        // With all it started, which would keep its user data open, and its test's folder there.
        await endedWhole(app.process(), userDataDir)
      }
    },
  }
}

interface Fixtures {
  clusters: TestClusters
  /** The stand-in for dl.k8s.io terminals get kubectl from (LUMOVI_KUBECTL_MIRROR). */
  downloads: MockDownloads
  launch: (options?: LaunchOptions) => Promise<Lumovi>
  lumovi: Lumovi
  page: Page
}

/**
 * Starts CPU profiles of the app's main process and page; the returned
 * function saves them next to the test's other output.
 */
async function profile({ app, page }: Lumovi, testInfo: TestInfo, i: number) {
  await app.evaluate(() => {
    const { Session } = process.getBuiltinModule('node:inspector')
    const session = new Session()
    session.connect()
    session.post('Profiler.enable')
    session.post('Profiler.start')
    Object.assign(globalThis, { __lumoviProfiler__: session })
  })
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Profiler.enable')
  await cdp.send('Profiler.start')
  return async () => {
    const main = await app.evaluate(
      () =>
        new Promise<string>((resolve) => {
          const { __lumoviProfiler__: session } = globalThis as unknown as {
            __lumoviProfiler__: import('node:inspector').Session
          }
          session.post('Profiler.stop', (_error, result) => resolve(JSON.stringify(result.profile)))
        }),
    )
    writeFileSync(testInfo.outputPath(`main-${i}.cpuprofile`), main)
    const { profile } = await cdp.send('Profiler.stop')
    writeFileSync(testInfo.outputPath(`page-${i}.cpuprofile`), JSON.stringify(profile))
  }
}

/**
 * Writes what a failed CI test left behind: the windows' state and the mock
 * clusters' last requests with their timing, to tell a slow cluster from a stuck app.
 */
async function diagnose(
  path: string,
  clusters: TestClusters,
  launched: Lumovi[],
  notes: readonly { type: string; description?: string }[] = [],
) {
  const within = <T>(promise: Promise<T>) =>
    Promise.race([
      promise,
      new Promise<string>((r) => setTimeout(() => r('(no answer in 3s)'), 3_000)),
    ])
  // What the test noted of itself first (how long a shell took to start before it, say).
  const lines: string[] = [
    `at ${new Date().toISOString()}`,
    ...notes.map(({ type, description }) => `${type}: ${description ?? ''}`),
  ]
  for (const [i, { app, page }] of launched.entries()) {
    const started = Date.now()
    const window = await within(
      app.evaluate(({ BrowserWindow }) => {
        const win = BrowserWindow.getAllWindows()[0]
        return win
          ? JSON.stringify({
              visible: win.isVisible(),
              minimized: win.isMinimized(),
              focused: win.isFocused(),
              bounds: win.getBounds(),
              throttling: win.webContents.getBackgroundThrottling(),
            })
          : 'no window'
      }),
    ).catch((error: Error) => error.message)
    const mainMs = Date.now() - started
    const state = await within(
      page.evaluate(() =>
        JSON.stringify({ visibility: document.visibilityState, focus: document.hasFocus() }),
      ),
    ).catch((error: Error) => error.message)
    lines.push(`app ${i}: main answered in ${mainMs}ms ${window}; page ${state}`)
    // Why its page or itself went away, if either did: as the harness wrote it, the app gone or not.
    const events = join(launched[i]!.userDataDir, 'app-events.log')
    lines.push(
      `app ${i} events: ${existsSync(events) ? readFileSync(events, 'utf8').trim() || 'none' : 'none'}`,
    )
    // Its terminals: what each pty gave the main process, what the page was handed of it (and
    // how it began), how much of it is drawn, and what the page sent back. (Where a terminal's
    // output stopped, if it did; and whether its shell asked something and was answered.)
    const ptys = await within(
      app.evaluate(() =>
        JSON.stringify((globalThis as { __ptys?: unknown }).__ptys ?? 'not counted'),
      ),
    ).catch((error: Error) => error.message)
    const heard = await within(
      page.evaluate(() =>
        JSON.stringify({
          handed: (window as { __terminalHeard?: unknown }).__terminalHeard ?? 'not counted',
          drawn: [...document.querySelectorAll<HTMLElement>('.xterm-rows')].map(
            (rows) => rows.innerText.trim().length,
          ),
        }),
      ),
    ).catch((error: Error) => error.message)
    const sent = await within(
      app.evaluate(() =>
        JSON.stringify(
          (globalThis as { __terminalSent?: unknown }).__terminalSent ?? 'not counted',
        ),
      ),
    ).catch((error: Error) => error.message)
    lines.push(`app ${i} terminals: ptys ${ptys}; page ${heard}; sent back ${sent}`)
  }
  for (const [i, { app }] of launched.entries()) {
    const metrics = await within(
      app.evaluate(({ app }) =>
        app
          .getAppMetrics()
          .map((m) => `${m.type} ${m.pid}: ${(m.cpu.cumulativeCPUUsage ?? 0).toFixed(1)}s of CPU`)
          .join(', '),
      ),
    ).catch((error: Error) => error.message)
    lines.push(`app ${i} processes: ${metrics}`)
  }
  for (const name of ['demo', 'sandbox', 'large'] as const) {
    const { requests } = clusters[name]
    lines.push(`${name}: ${requests.length} requests`)
    for (const r of requests.slice(-80)) {
      const at = r.at ? new Date(r.at).toISOString().slice(11, 23) : '?'
      lines.push(
        `  ${at} ${r.status ?? '…'} ${r.ms ?? '…'}ms ${r.method} ${r.path}${r.search ? '?' + r.search : ''}`,
      )
    }
  }
  writeFileSync(path, lines.join('\n'))
}

/**
 * Adds to a failed test's diagnostics, on Windows, what only PowerShell can say: what the
 * shells there are are doing, what keeps the machine busy, every shell there is, and how long
 * one takes to start. Asked last of all that's kept of a failure and while Lumovi still runs
 * (its terminals' shells with it): PowerShell is slow to start in the very failure this is most
 * wanted for, so each answer is written as it comes, and a teardown that runs out of time has
 * lost only what wasn't asked yet.
 */
function diagnoseShells(path: string) {
  if (process.platform !== 'win32') return
  // (Each ask's answer is short where PowerShell answers at all: what it said before it ran out
  // of time is kept, and a failure's teardown stays well inside a minute.)
  const SHELL_MS = 8_000
  /** What PowerShell says of `command`, added to the file as soon as it's known. */
  const ask = (title: string, command: string) => {
    let said: string
    let answered = true
    try {
      said = execFileSync('powershell', ['-NoProfile', '-Command', command], {
        encoding: 'utf8',
        timeout: SHELL_MS,
      })
    } catch (error) {
      answered = false
      const { message, stdout } = error as Error & { stdout?: string }
      said = `${stdout ?? ''}${message}`
    }
    appendFileSync(path, `\n${title}:\n${said}`)
    return answered
  }
  // Whether PowerShell hangs as it loads a module, and not before: a silent shell has, each time,
  // beside every cmdlet asked at that moment, while a bare start and exit took a second
  // (LMV-237). The processes are listed by .NET alone, then a module is loaded, each timed, and
  // each said as soon as it's known.
  const loads = ask(
    'what PowerShell gets through',
    // (Each format in parentheses of its own: in a method's call, a comma ends its argument, and
    // -f would be given one value of two, failing every time.)
    "$w = [Diagnostics.Stopwatch]::StartNew(); [Console]::WriteLine(('{0} processes listed by .NET in {1}ms' -f [Diagnostics.Process]::GetProcesses().Length, $w.ElapsedMilliseconds)); $w.Restart(); Import-Module Microsoft.PowerShell.Utility; [Console]::WriteLine(('a module loaded in {0}ms' -f $w.ElapsedMilliseconds))",
  )
  if (!loads) {
    appendFileSync(path, '\n(PowerShell hangs just now: no cmdlet is asked anything more.)')
  }
  // First, what a shell that says nothing is doing, asked without listing every process (which
  // has run out of time in the very failure this is for): the shells' and console hosts' threads
  // by state, what the virus scanner is using, and how busy the machine is, each with how long
  // its answer took. One PowerShell asks all three, and leaves itself out by its own id; it is
  // still one more process at that moment, which is to be read beside the numbers.
  // (It is the slowest of the asks, by what it is: two seconds of watching the scanner, a
  // counter's sample, and PowerShell's own start, well inside one ask's time. So where a
  // teardown's time is short, what's lost now is the asks after it. A silent shell's failure
  // needs these three most.)
  const timed = (title: string, command: string) =>
    `$w = [Diagnostics.Stopwatch]::StartNew(); $said = try { $(${command}) -join ' | ' } catch { 'failed: ' + $_.Exception.Message }; '${title} ({0}ms): {1}' -f $w.ElapsedMilliseconds, $said`
  if (loads) {
    ask(
      'what the shells are doing',
      [
        timed(
          'threads',
          "Get-Process powershell,pwsh,conhost,OpenConsole -ErrorAction SilentlyContinue | Where-Object { $_.Id -ne $PID } | ForEach-Object { $p = $_; $t = $p.Threads | Group-Object { if ($_.ThreadState -eq 'Wait') { 'Wait-' + $_.WaitReason } else { [string]$_.ThreadState } } | ForEach-Object { '{0}x{1}' -f $_.Count, $_.Name }; $s = try { $p.StartTime.ToUniversalTime().ToString('HH:mm:ss.fff') } catch { '?' }; '{0} {1} started {2}, {3:n2}s of CPU, threads {4}' -f $p.ProcessName, $p.Id, $s, $p.CPU, ($t -join ' ') }",
        ),
        timed(
          'scanner',
          "$a = (Get-Process MsMpEng -ErrorAction SilentlyContinue).CPU; Start-Sleep -Milliseconds 2000; $b = (Get-Process MsMpEng -ErrorAction SilentlyContinue).CPU; 'MsMpEng used {0:n2}s of CPU in 2s, {1:n1}s so far' -f ($b - $a), $b",
        ),
        timed(
          'machine',
          "'{0:n0}% of all processors busy' -f (Get-Counter '\\Processor(_Total)\\% Processor Time').CounterSamples[0].CookedValue",
        ),
      ].join('; '),
    )
    // What else keeps the machine busy (total CPU seconds so far).
    ask(
      `busiest processes (of ${cpus().length} cpus)`,
      'Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Name,Id,CPU,WorkingSet | Format-Table -AutoSize | Out-String -Width 200',
    )
    // Every shell and console host there is: when each started, from what, and as what. (Whether
    // a terminal's shell exists, how long it has been starting, and whose the others are.)
    ask(
      'shells and console hosts',
      "Get-CimInstance Win32_Process | Where-Object { $_.Name -match '^(powershell|pwsh|conhost|OpenConsole)' } | Sort-Object CreationDate | ForEach-Object { $line = [string]$_.CommandLine; $since = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('HH:mm:ss.fff') } else { '?' }; '{0} {1} from {2}, started {3}, {4:n1}s of CPU: {5}' -f $_.Name, $_.ProcessId, $_.ParentProcessId, $since, (($_.KernelModeTime + $_.UserModeTime) / 1e7), $line.Substring(0, [Math]::Min(160, $line.Length)) }",
    )
  }
  // How long Windows PowerShell takes to start just now, as a terminal's does (with the
  // profile) and without: a terminal's first line can't come sooner than that. (Eight
  // seconds says as much as a longer wait would.)
  for (const profile of [[], ['-NoProfile']]) {
    const from = Date.now()
    let took: string
    try {
      execFileSync('powershell', ['-NoLogo', ...profile, '-Command', 'exit'], { timeout: SHELL_MS })
      took = `starts and ends in ${Date.now() - from}ms`
    } catch {
      took = `hadn’t started and ended in ${Date.now() - from}ms`
    }
    appendFileSync(path, `\npowershell ${profile.join(' ')} ${took}`)
  }
}

export const test = base.extend<
  Fixtures,
  { workerClusters: TestClusters; workerDownloads: MockDownloads }
>({
  // Each test's temp folder (../temp-folders.ts), made after what the worker keeps for all its
  // tests, which goes in the worker's.
  testTemp: async ({ workerTemp, workerClusters: _clusters, workerDownloads: _downloads }, use) =>
    testTempFolder(workerTemp, use),
  workerClusters: [
    async ({ workerTemp: _temp }, use) => {
      const dir = mkdtempSync(join(tmpdir(), 'lumovi-clusters-'))
      const clusters = await startTestClusters(dir)
      await use(clusters)
      await clusters.close()
      rmSync(dir, { recursive: true, force: true })
    },
    { scope: 'worker' },
  ],
  workerDownloads: [
    async ({ workerTemp: _temp }, use) => {
      const downloads = await startMockDownloads()
      // A packaged app takes no stand-in for Sigstore: what it downloads from the tests' dl.k8s.io
      // is as from a mirror that keeps no signatures (the tests of signatures don't run there).
      if (PACKAGED) {
        downloads.defaultSigning = 'unsigned'
        downloads.reset()
      }
      await use(downloads)
      await downloads.close()
    },
    { scope: 'worker' },
  ],
  downloads: async ({ workerDownloads }, use) => {
    await use(workerDownloads)
    workerDownloads.reset()
  },
  clusters: async ({ workerClusters }, use) => {
    await use(workerClusters)
    // Undo faults and object changes a test made.
    workerClusters.demo.reset()
    workerClusters.sandbox.reset()
    workerClusters.large.reset()
  },
  launch: async ({ clusters, downloads }, use, testInfo) => {
    const launched: Lumovi[] = []
    // Every app's user data, from before it starts: what's left of one that never finished.
    const starting: string[] = []
    // And its helm's folder: a hold a test left behind is let go of as it ends.
    const helmDirs: string[] = []
    // On CI, failures keep a trace (DOM snapshots, actions, console) to see what happened.
    const trace = Boolean(process.env.CI)
    const profiles: (() => Promise<void>)[] = []
    await use(async (options = {}) => {
      const helmDir = mkdtempSync(join(tmpdir(), 'lumovi-helm-'))
      helmDirs.push(helmDir)
      const instance = await launchApp(clusters.kubeconfigPath, {
        ...options,
        starting: (dir) => starting.push(dir),
        env: {
          LUMOVI_HELM: FAKE_HELM,
          FAKE_HELM_DIR: helmDir,
          // What Lumovi's metrics stack is made of, which the stand-in makes in the cluster.
          FAKE_HELM_STACK: resolve('tests/e2e/helm/metrics-stack.yaml'),
          // Never dl.k8s.io itself, nor Sigstore's trust root: their stand-ins.
          LUMOVI_KUBECTL_MIRROR: downloads.url,
          LUMOVI_KUBECTL_OFFICIAL: downloads.url,
          LUMOVI_SIGSTORE_ROOT: downloads.sigstoreRoot,
          // Nor GitHub, for Lumovi-plugins' latest release: its stand-in.
          LUMOVI_PLUGIN_STORE: downloads.url,
          ...options.env,
        },
      })
      instance.helmDir = helmDir
      if (trace) {
        await instance.app.context().tracing.start({ screenshots: true, snapshots: true })
        profiles.push(await profile(instance, testInfo, launched.length))
      }
      launched.push(instance)
      return instance
    })
    const failed = testInfo.status !== testInfo.expectedStatus
    if (trace && failed) {
      await diagnose(
        testInfo.outputPath('diagnostics.txt'),
        clusters,
        launched,
        testInfo.annotations,
      )
      for (const save of profiles) await save().catch(() => undefined)
    }
    for (const [i, instance] of launched.entries()) {
      if (trace) {
        const path = failed ? testInfo.outputPath(`trace-${i}.zip`) : undefined
        // The app may have quit already, taking its trace with it.
        await within('stopping the trace', 10_000, () =>
          instance.app
            .context()
            .tracing.stop({ path })
            .catch(() => undefined),
        )
      }
    }
    // (After the traces, which a failure is read from too; before Lumovi closes its terminals.)
    if (trace && failed) diagnoseShells(testInfo.outputPath('diagnostics.txt'))
    for (const instance of launched) await instance.close()
    // An app whose start the test's time cut short (or that failed as it started) was never
    // handed back, and nothing else would end it: with its user data still open, its test's folder
    // couldn't go (EPERM on Windows, LMV-409). Ended by what names its user data.
    for (const dir of starting.filter(
      (dir) => !launched.some((done) => done.userDataDir === dir),
    )) {
      console.warn(`An app this test started never finished starting: it's ended (${dir}).`)
      await endedNaming(dir)
    }
    // A helm a test held (tests/e2e/helm/helm) and never let go of goes on and ends: so none
    // outlives its test, holding its folder open, as the worker's teardown waits (LMV-409).
    for (const dir of helmDirs) letGoOfHolds(dir)
  },
  lumovi: async ({ launch }, use) => {
    await use(await launch())
  },
  page: async ({ lumovi }, use) => {
    await use(lumovi.page)
  },
})

/** Opens a cluster from the welcome screen and waits for the overview. */
export async function openCluster(page: Page, context: string = CONTEXTS.demo): Promise<void> {
  const switcher = page.getByRole('button', { name: 'Switch cluster' })
  const option = clusterOption(page, context)
  const there = new RegExp(`^${context}\\b`)
  // (A window opened again is where it was: on that cluster already, or another, or the start
  // screen. From another, the start screen first. And it goes there a moment after it opens, once
  // it knows its clusters: what was pressed before that may be gone, so it’s tried again.)
  await expect(async () => {
    await expect(switcher.or(option).first()).toBeVisible({ timeout: 5_000 })
    if (await switcher.isVisible()) {
      if (there.test((await switcher.textContent()) ?? '')) return
      await page.evaluate(() => (window.location.hash = '#/'))
    }
    await option.click({ timeout: 5_000 })
    await expect(switcher).toContainText(context, { timeout: 5_000 })
  }).toPass({ timeout: 30_000 })
}

/** A cluster on the start screen, in the list (Recent has some again). */
export function clusterOption(page: Page, context: string) {
  return page
    .getByRole('group', { name: /^(?!Recent$)/ })
    .getByRole('option', { name: new RegExp(`^${context}\\b`) })
}

/** The kinds of workload, each a tab of Workloads. */
const WORKLOAD_TABS = ['Deployments', 'StatefulSets', 'DaemonSets', 'Jobs', 'CronJobs']
/** Lists the sidebar doesn't show, found with ⌘K. */
const PALETTE_ONLY = ['ReplicaSets', 'Autoscalers']

/** Navigates as a user would: with the sidebar, Workloads' tabs, or ⌘K. */
export async function goTo(page: Page, label: string): Promise<void> {
  const sidebar = page.getByRole('navigation', { name: 'Resources' })
  if (WORKLOAD_TABS.includes(label)) {
    await sidebar.getByRole('link', { name: 'Workloads', exact: true }).click()
    await page
      .getByRole('navigation', { name: 'Workload types' })
      .getByRole('link', { name: new RegExp(`^${label}\\b`) })
      .click()
  } else if (PALETTE_ONLY.includes(label)) {
    await page.keyboard.press('ControlOrMeta+k')
    // Options are named with their hint ("Autoscalers Workloads").
    await page.getByRole('option', { name: new RegExp(`^${label}\\b`) }).click()
  } else {
    await sidebar.getByRole('link', { name: label, exact: true }).click()
  }
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(label)
}

/** What the app last copied (to its own clipboard: see harness.cjs). */
export function clipboardText(page: Page): Promise<string> {
  return page.evaluate(() => (window as { __clipboard?: string }).__clipboard ?? '')
}

/**
 * Hovers `target` until its tooltip says `text`. A page that's still settling (data
 * arriving, fonts) can move what's under the pointer, and the tooltip closes with it.
 */
export async function hoverForTooltip(target: Locator, text: string | RegExp): Promise<void> {
  const tooltip = target.page().getByRole('tooltip')
  await expect(async () => {
    await target.hover()
    await expect(tooltip).toContainText(text, { timeout: 1000 })
  }).toPass()
}

/**
 * Lengthens Lumovi's waits in a window (its tests' build alone: lib/timings.ts), for steps that
 * must land inside one: a slow machine takes longer over them than the wait is. A test then waits
 * on what the wait marks (the link card's `data-answering`, say), not on time.
 */
export async function lengthen(
  page: Page,
  timings: Partial<Record<'answerAfter' | 'typing' | 'poll', number>>,
): Promise<void> {
  await page.evaluate((set) => {
    ;(window as unknown as { __lumoviTimings: object }).__lumoviTimings = set
  }, timings)
}

/** The detail panel for an object. */
export function panel(page: Page, kind: string, name: string) {
  return page.getByRole('complementary', { name: `${kind} ${name}` })
}

/** Every tab of a row, in order: those in it, then More's (whose menu it opens and closes). */
export async function tabNames(where: Locator): Promise<string[]> {
  const inRow = await where.getByRole('tab').allInnerTexts()
  const more = where.getByRole('button', { name: 'More tabs' })
  if (!(await more.count())) return inRow
  await more.click()
  const items = where.page().getByRole('menuitem')
  await expect(items.first()).toBeVisible()
  const inMore = await items.allInnerTexts()
  await where.page().keyboard.press('Escape')
  await expect(where.page().getByRole('menu')).toHaveCount(0)
  return [...inRow, ...inMore]
}

/** Opens a tab of a row, wherever it is: in the row, or in More. */
export async function openTab(where: Locator, name: string): Promise<void> {
  const tab = where.getByRole('tab', { name, exact: true })
  if (await tab.count()) return tab.click()
  await where.getByRole('button', { name: 'More tabs' }).click()
  await where.page().getByRole('menuitem', { name, exact: true }).click()
  await expect(tab).toHaveAttribute('aria-selected', 'true')
}

/** Replaces shell.openExternal in the main process; returns a reader for the URLs it received. */
export async function mockOpenExternal(app: ElectronApplication): Promise<() => Promise<string[]>> {
  await app.evaluate(({ shell }) => {
    const opened: string[] = []
    ;(globalThis as { __opened?: string[] }).__opened = opened
    shell.openExternal = async (url: string) => {
      opened.push(url)
    }
  })
  return () => app.evaluate(() => (globalThis as { __opened?: string[] }).__opened ?? [])
}

/** A data row of the resource table labelled `label`, found by its text. */
export function row(page: Page, label: string, text: string | RegExp) {
  return page
    .getByRole('grid', { name: label })
    .getByRole('row')
    .filter({ has: page.getByRole('gridcell') })
    .filter({ hasText: text })
}

/** All data rows of the resource table labelled `label`. */
export function rows(page: Page, label: string) {
  return page
    .getByRole('grid', { name: label })
    .getByRole('row')
    .filter({ has: page.getByRole('gridcell') })
}
