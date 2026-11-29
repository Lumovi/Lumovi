/**
 * A change dialog's diff, and the manifest an assistant gave, wrap a long line whole (LMV-297):
 * nothing of it scrolls sideways or is cut at the box's edge, and its end is reached by scrolling
 * down alone.
 */
import type { Locator } from '@playwright/test'
import { expect } from '@playwright/test'

/** A value of two lines, as a manifest may give it: `first`, then `value`, set in. */
export const twoLines = (value: string) => `first\n${' '.repeat(200)}${value}`

/** A ConfigMap's manifest whose value `LONG` is `twoLines(value)`, written as a block. */
export const twoLinesManifest = (name: string, value: string) =>
  `apiVersion: v1\nkind: ConfigMap\nmetadata:\n  name: ${name}\n  namespace: default\ndata:\n  LONG: |\n    ${twoLines(value).split('\n').join('\n    ')}\n`

/** A value of `length` characters with no space among them, ending in `Z`. */
export const longValue = (length = 2000) => `${'a'.repeat(length - 1)}Z`

/**
 * The `pre` wraps its line of `value` whole (a diff's added line, or the `row` given): none
 * sideways, its end a scroll away.
 */
export async function expectWrappedWhole(
  pre: Locator,
  value: string,
  row = '[data-change="added"]',
) {
  const added = pre.locator(row).filter({ hasText: value.slice(-40) })
  await expect(added).toHaveCount(1)
  // Nothing wider than the box: no sideways scroll, nothing cut at its edge.
  expect(await pre.evaluate((box) => box.scrollWidth - box.clientWidth)).toBeLessThanOrEqual(0)
  expect(await added.evaluate((row) => row.getBoundingClientRect().right)).toBeLessThanOrEqual(
    await pre.evaluate((box) => box.getBoundingClientRect().right + 0.5),
  )
  // Many rows of it, under one another.
  expect(await added.evaluate((row) => row.getBoundingClientRect().height)).toBeGreaterThan(100)
  // Scrolled down alone, its last character is in view.
  await pre.evaluate((box) => box.scrollTo({ top: box.scrollHeight, left: 0 }))
  await expect
    .poll(() =>
      added.evaluate((row) => {
        const text = [...row.childNodes].at(-1)!
        const last = document.createRange()
        last.setStart(text, text.textContent!.length - 1)
        last.setEnd(text, text.textContent!.length)
        const [at, view] = [
          last.getBoundingClientRect(),
          row.closest('pre')!.getBoundingClientRect(),
        ]
        return [
          last.toString(),
          at.bottom <= view.bottom + 0.5 &&
            at.top >= view.top - 0.5 &&
            at.right <= view.right + 0.5,
        ]
      }),
    )
    .toEqual(['Z', true])
  expect(await pre.evaluate((box) => box.scrollLeft)).toBe(0)
}
