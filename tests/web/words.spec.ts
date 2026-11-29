/**
 * How Lumovi speaks of itself, wherever its own words are: the app's text and the README. Lumovi
 * is a Kubernetes dashboard with a built-in MCP server, never "an MCP server" (LMV-380).
 */
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test } from '../temp-folders.ts'

const ROOT = join(import.meta.dirname, '..', '..')

/** Every file of the app's own, the README, and the chart's. */
const OWN = [
  ...readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
    .filter((path) => /\.(ts|tsx)$/.test(path))
    .map((path) => join('src', path)),
  'README.md',
  ...readdirSync(join(ROOT, 'charts'), { recursive: true, encoding: 'utf8' })
    .filter((path) => /(^|[\\/])README\.md$/.test(path))
    .map((path) => join('charts', path)),
]

test('Lumovi says it has a built-in MCP server, never that it is one', () => {
  expect(OWN.length).toBeGreaterThan(100)
  const saying = OWN.filter((path) =>
    // (However its lines are broken.)
    /\bis\s+an\s+MCP\s+server\b/i.test(readFileSync(join(ROOT, path), 'utf8')),
  )
  expect(saying).toEqual([])
  const page = readFileSync(
    join(ROOT, 'src', 'renderer', 'src', 'features', 'assistants', 'AssistantsPage.tsx'),
    'utf8',
  )
  expect(page.match(/Lumovi has a built-in MCP server, so/g)).toHaveLength(2)
})
