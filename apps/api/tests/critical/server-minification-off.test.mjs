// Production must run the code the tests run. Next 14's SWC minifier corrupts regex sources built from plain template
// literals (`\\b` folded into a join), which broke every agent text on 2026-12-25 while all source tests passed.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const require = createRequire(import.meta.url)
const apiDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')

test('the server bundle is never minified', async () => {
  let config = require(path.join(apiDir, 'next.config.js'))
  if (typeof config === 'function') config = await config('phase-production-build', { defaultConfig: {} })
  assert.equal(config.experimental?.serverMinification, false)
  assert.equal(config.output, 'standalone')
})
