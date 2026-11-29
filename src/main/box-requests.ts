/**
 * What the desktop's request filter lets through (plugin-box.ts): a plugin's frame and its workers
 * get their box's own document and nothing else; a request that can't be tied to a frame is
 * cancelled, but for a window's own page arriving and the page's own workers' scripts, which are
 * asked for with no frame: let through only as a script, and only from the files the build wrote
 * for the page's workers, each exactly.
 */
import type { WebFrameMain } from 'electron'
import { BOX_SCHEME, boxOf } from '@shared/plugin-box'

/**
 * Where the page's own workers' scripts are: the files the build wrote for them (its
 * workers.json), beside the page where it's a file of the app's; under `npm run dev`, the
 * development server, which hands a worker its modules one by one.
 */
export interface OwnWorkers {
  /** Each file's address, whole, without a query or a fragment. */
  files: ReadonlySet<string>
  /** The development server, under `npm run dev` alone: its scheme and its host and port. */
  dev?: { protocol: string; host: string }
}

/**
 * The page's own workers, for the page at `pageUrl`, the build's names of their files, and whether
 * the app is a packaged one (Electron's `app.isPackaged`).
 */
export function ownWorkersOf(
  pageUrl: string,
  names: readonly string[],
  packaged: boolean,
): OwnWorkers {
  const page = new URL(pageUrl)
  if (page.protocol === 'file:') {
    return { files: new Set(names.map((name) => new URL(name, page).href)) }
  }
  // Under `npm run dev` alone: Vite hands a worker its modules one by one from its own server, so
  // there's no list of files to hold them to, only that server (its scheme, host and port,
  // exactly). Never in a packaged app, whatever its environment says: it has no such server, and
  // its page is a file of its own; there, a page that isn't one has no workers let through.
  if (packaged) return { files: new Set() }
  return { files: new Set(), dev: { protocol: page.protocol, host: page.host } }
}

/** Whether `url` is one of the page's own workers' scripts: compared whole, never by its start. */
function isOwnWorker(url: string, own: OwnWorkers): boolean {
  let asked: URL
  try {
    asked = new URL(url)
  } catch {
    return false
  }
  // (By its scheme and host, never its origin: `blob:http://localhost:5173/…` has that too.)
  if (own.dev !== undefined) {
    return (
      (asked.protocol === 'http:' || asked.protocol === 'https:') &&
      asked.protocol === own.dev.protocol &&
      asked.host === own.dev.host
    )
  }
  if (asked.protocol !== 'file:') return false
  asked.search = ''
  asked.hash = ''
  return own.files.has(asked.href)
}

/** The plugin whose box a frame is, or is inside of. */
function pluginOf(frame: WebFrameMain | null | undefined): string | undefined {
  for (let at = frame; at; at = at.parent) {
    const box = boxOf(at.url)
    if (box) return box.plugin
    if (at.url.startsWith(`${BOX_SCHEME}:`)) return ''
  }
  return undefined
}

/**
 * Whether a request is let through. A plugin's frame and its workers get their box's own
 * document and nothing else. A request with no frame is cancelled unless it's a window's own page
 * arriving, or a script of the page's own workers; one whose frame is gone, or whose process is,
 * is cancelled unless it's a window's own page.
 */
export function letThrough(
  details: { url: string; resourceType: string; frame?: WebFrameMain | null },
  own: OwnWorkers,
): boolean {
  let plugin: string | undefined
  try {
    // (A frame that's gone, or whose process is, throws when it's asked anything.)
    const frame = details.frame
    if (!frame) {
      return (
        details.resourceType === 'mainFrame' ||
        (details.resourceType === 'script' && isOwnWorker(details.url, own))
      )
    }
    plugin = pluginOf(frame)
  } catch {
    return details.resourceType === 'mainFrame'
  }
  if (plugin === undefined) return true
  const asked = boxOf(details.url)
  return asked !== undefined && asked.plugin === plugin
}
