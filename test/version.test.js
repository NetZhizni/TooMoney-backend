// A push to main tags the commit `v<version>` from package.json and publishes
// a GitHub release with that version's section of CHANGELOG.md
// (.github/workflows/release.yml). Bump it with
// `npm version patch|minor --no-git-tag-version`, which keeps
// package-lock.json in step and neither commits nor tags, and add the section
// with it.
import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const read = (name) => readFileSync(new URL(`../${name}`, import.meta.url), 'utf8')
const readJson = (name) => JSON.parse(read(name))

describe('package version', () => {
  const pkg = readJson('package.json')
  const lock = readJson('package-lock.json')

  test('is a plain X.Y.Z version, which the release workflow requires', () => {
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/)
  })

  test('is the same in package-lock.json', () => {
    assert.equal(lock.version, pkg.version)
    assert.equal(lock.packages[''].version, pkg.version)
  })

  test('has its section in CHANGELOG.md, which becomes the release notes', () => {
    const headings = read('CHANGELOG.md').split('\n').filter((line) => line.startsWith('## ['))
    const heading = new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\] - \\d{4}-\\d{2}-\\d{2}$`)
    assert.ok(headings.some((line) => heading.test(line)), `CHANGELOG.md has no "## [${pkg.version}] - YYYY-MM-DD" section; its sections are:\n${headings.join('\n')}`)
  })
})
