import { readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { MARK_PATH } from './Logo'

it('the tab icon draws the same mark as the app, and the page links it', () => {
  expect(readFileSync('public/favicon.svg', 'utf8')).toContain(`d="${MARK_PATH}"`)
  expect(readFileSync('index.html', 'utf8')).toContain('href="/favicon.svg"')
})
