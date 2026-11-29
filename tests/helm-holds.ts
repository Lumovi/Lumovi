/**
 * The holds of the tests' stand-in for helm (tests/e2e/helm/helm): a test that holds a helm
 * names, in its folder's holds.json, a file that lets it go on. Shared by the launch fixture,
 * which lets go of every hold a test left as it ends, and the stand-in's own test.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** Lets every helm held in `dir` (its holds.json) go on, as the test that held it would have. */
export function letGoOfHolds(dir: string): void {
  let holds: Record<string, string>
  try {
    holds = JSON.parse(readFileSync(join(dir, 'holds.json'), 'utf8')) as Record<string, string>
  } catch {
    return
  }
  // (Made if it isn't there, and left as it is if it is: appended to, with nothing.)
  for (const released of Object.values(holds)) writeFileSync(released, '', { flag: 'a' })
}
