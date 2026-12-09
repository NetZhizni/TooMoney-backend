// A push to main tags the commit `v<version>` from package.json
// (.github/workflows/tag-version.yml). Bump it with
// `npm version patch|minor --no-git-tag-version`, which keeps
// package-lock.json in step and neither commits nor tags.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const readJson = (name) => JSON.parse(readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'))

describe('package version', () => {
  const pkg = readJson('package.json')
  const lock = readJson('package-lock.json')

  test('is a plain X.Y.Z version, which the tag workflow requires', () => {
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  })

  test('is the same in package-lock.json', () => {
    assert.equal(lock.version, pkg.version)
    assert.equal(lock.packages[''].version, pkg.version)
  })
})
