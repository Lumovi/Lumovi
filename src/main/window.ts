import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { app, BrowserWindow, nativeTheme, screen, type Rectangle } from 'electron'
import type { WindowState } from '@shared/api'
import icon from '../../build/icon.png?asset'
import { guardFrames } from './plugin-box'

/** Keep in sync with the `--app-bg`/`--text-2` tokens in the renderer's theme. */
const CHROME = {
  dark: { color: '#0a0a0a', symbolColor: '#a3a3a3' },
  light: { color: '#f5f5f5', symbolColor: '#525252' },
}
const TITLE_BAR_HEIGHT = 52

/**
 * The dev server URL under `electron-vite dev`, otherwise the bundled page.
 * A packaged app never loads another page, whatever its environment says.
 */
export function rendererUrl(): string {
  return (
    (!app.isPackaged && process.env.ELECTRON_RENDERER_URL) ||
    pathToFileURL(join(import.meta.dirname, '../renderer/index.html')).href
  )
}

/**
 * The files the build wrote for the page's workers (its renderer's workers.json), by their
 * names beside the page: none where there's no list, so no worker's script is let through.
 */
export function builtWorkers(): string[] {
  try {
    const names: unknown = JSON.parse(
      readFileSync(join(import.meta.dirname, '../renderer/workers.json'), 'utf8'),
    )
    return Array.isArray(names) ? names.filter((name) => typeof name === 'string') : []
  } catch {
    return []
  }
}

function chrome() {
  return nativeTheme.shouldUseDarkColors ? CHROME.dark : CHROME.light
}

function applyTitleBarColors(win: BrowserWindow): void {
  // macOS draws native traffic lights that follow the theme on their own.
  if (process.platform === 'darwin') return
  win.setTitleBarOverlay({ ...chrome(), height: TITLE_BAR_HEIGHT })
}

const DEFAULT_SIZE = { width: 1440, height: 920 }
/** The least a window of Lumovi's own pages is. */
const MIN_SIZE = { width: 1024, height: 640 }

function overlaps(a: Rectangle, b: Rectangle): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height
}

/**
 * Where a window opens: where it was kept, if that's still on a connected display (monitors come
 * and go), else its size (Lumovi's, or a window of one tab's), centred over what it opens over or
 * on the main display. Either way wholly on its display, as small as that needs (down to its
 * least): never with its top above the screen's edge, whatever the system would do with that.
 */
function restorableBounds(saved: WindowState | undefined, shape?: WindowShape): Rectangle {
  const least = shape ? { width: shape.minWidth, height: shape.minHeight } : MIN_SIZE
  const display = saved && screen.getAllDisplays().find((d) => overlaps(d.workArea, saved))
  if (saved && display) return onto(saved, display.workArea, least)
  const size = shape ?? DEFAULT_SIZE
  const over = shape?.over
  const area = (over ? screen.getDisplayMatching(over) : screen.getPrimaryDisplay()).workArea
  const around = over ?? area
  const width = Math.min(size.width, area.width)
  const height = Math.min(size.height, area.height)
  return onto(
    {
      width,
      height,
      x: around.x + Math.round((around.width - width) / 2),
      y: around.y + Math.round((around.height - height) / 2),
    },
    area,
    least,
  )
}

/** `box` moved (and made smaller, down to `least`) to be wholly on `area`. */
function onto(
  box: Rectangle,
  area: Rectangle,
  least: { width: number; height: number },
): Rectangle {
  const width = Math.max(least.width, Math.min(box.width, area.width))
  const height = Math.max(least.height, Math.min(box.height, area.height))
  const within = (start: number, size: number, from: number, room: number) =>
    Math.max(from, Math.min(start, from + room - size))
  return {
    width,
    height,
    x: within(box.x, width, area.x, area.width),
    y: within(box.y, height, area.y, area.height),
  }
}

/**
 * Where a window opens beside `at`: `by` down and to the right, its size, as far as the display
 * `at` is on has room; else back as far as it must to be on it (on a display no wider than the
 * window, where `at` is). Never partly off the screen, whatever the system would do with that.
 */
export function cascaded(at: WindowState, by: number): WindowState {
  const area = screen.getDisplayMatching(at).workArea
  const within = (start: number, size: number, from: number, room: number) =>
    Math.max(from, Math.min(start, from + room - size))
  return {
    ...at,
    x: within(at.x + by, at.width, area.x, area.width),
    y: within(at.y + by, at.height, area.y, area.height),
    maximized: false,
  }
}

/**
 * A window of one tab made a window of Lumovi's own pages: their size, centred on where it was,
 * within its display.
 */
export function asMainWindow(win: BrowserWindow): void {
  const at = win.getBounds()
  const area = screen.getDisplayMatching(at).workArea
  const width = Math.min(DEFAULT_SIZE.width, area.width)
  const height = Math.min(DEFAULT_SIZE.height, area.height)
  const within = (start: number, size: number, from: number, room: number) =>
    Math.max(from, Math.min(Math.round(start), from + room - size))
  win.setMinimumSize(MIN_SIZE.width, MIN_SIZE.height)
  win.setBounds({
    width,
    height,
    x: within(at.x + (at.width - width) / 2, width, area.x, area.width),
    y: within(at.y + (at.height - height) / 2, height, area.y, area.height),
  })
}

/** Where a window is, to open it there again. */
export function windowState(win: BrowserWindow): WindowState {
  return { ...win.getNormalBounds(), maximized: win.isMaximized() }
}

/** A window's own size where it isn't Lumovi's main page (a window of one tab), and over what. */
export interface WindowShape {
  width: number
  height: number
  minWidth: number
  minHeight: number
  /** The window it opens over, centred on it. */
  over?: Rectangle
}

export function createMainWindow(
  url: string,
  saved: WindowState | undefined,
  onSaveState: (state: WindowState) => void,
  shape?: WindowShape,
): BrowserWindow {
  const win = new BrowserWindow({
    ...restorableBounds(saved, shape),
    minWidth: shape?.minWidth ?? MIN_SIZE.width,
    minHeight: shape?.minHeight ?? MIN_SIZE.height,
    show: false,
    title: 'Lumovi',
    backgroundColor: chrome().color,
    titleBarStyle: 'hidden',
    titleBarOverlay: { ...chrome(), height: TITLE_BAR_HEIGHT },
    trafficLightPosition: { x: 18, y: 18 },
    // Linux takes a window's icon from the window; macOS and Windows from the app.
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      spellcheck: false,
    },
  })

  const onThemeUpdated = () => applyTitleBarColors(win)
  nativeTheme.on('updated', onThemeUpdated)
  win.on('closed', () => nativeTheme.off('updated', onThemeUpdated))
  win.once('ready-to-show', () => {
    if (saved?.maximized) win.maximize()
    win.show()
  })
  win.on('close', () => onSaveState(windowState(win)))
  // Recover from a crashed or killed renderer instead of leaving a blank window, and say why it
  // went (in the app's log, where a crash in the field or on CI can be read).
  win.webContents.on('render-process-gone', (_event, details) => {
    console.warn(
      `The page's process ended (${details.reason}, exit code ${details.exitCode}): reloading it`,
    )
    win.webContents.reload()
  })

  // Only the app's own page is ever shown: block pop-ups and navigation
  // elsewhere, but let the page reload itself (e.g. from the error page).
  const page = (href: string) => href.split('#')[0]
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  win.webContents.on('will-navigate', (event) => {
    if (page(event.url) !== page(url)) event.preventDefault()
  })
  // Nor does a frame of it go anywhere but to a plugin's sealed box.
  guardFrames(win)

  void win.loadURL(url)
  return win
}
