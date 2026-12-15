# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

TooMoney backend: the Express 5 + PostgreSQL API of the TooMoney family finance tracker (see `README.md`). The frontend is a separate repo at `../TooMoney-frontend`.

## Commands

```bash
npm run dev          # node --watch, settings from .env
npm run migrate:up   # apply migrations/ to the database in .env
npm test             # node --test test/**/*.test.js, on an in-memory Postgres (PGlite): no database or .env needed
```

## Versioning
- The version is `version` in `package.json` (plain `X.Y.Z`), mirrored in `package-lock.json`. Nothing in the app reads it.
- **Bump it with every change to what ships**: `src/`, `migrations/`, `Dockerfile`, `docker-entrypoint.sh`, dependencies. A new feature bumps MINOR (`1.0.0` → `1.1.0`); anything else (a fix, perf, refactor, a dependency update) bumps PATCH (`1.0.0` → `1.0.1`). MAJOR only when the user asks. Docs, tests, CI or CLAUDE.md alone don't bump it.
  - First check `git diff HEAD -- package.json`. If `version` is already changed there but not committed, **don't bump it again**: all uncommitted changes go into one version. The one exception: a feature added on top of an uncommitted PATCH bump turns it into the MINOR one, counted from the committed version (`1.0.0` → `1.0.1` becomes `1.1.0`, not `1.1.1`).
  - Bump with `npm version patch --no-git-tag-version` (or `minor`): it updates `package-lock.json` too and neither commits nor tags.
  - With the bump, add a `## [X.Y.Z] - YYYY-MM-DD` section to `CHANGELOG.md` ([Keep a Changelog](https://keepachangelog.com/en/1.1.0/): `### Added`, `### Changed`, `### Fixed`, `### Removed`), in English, for the people who run the server and the app's users: what changed for them (API, configuration, behaviour), not which files. If the section for the current uncommitted version is already there, add to it; when an uncommitted PATCH becomes MINOR, rename its heading. It becomes the release notes. `test/version.test.js` checks that `package-lock.json` has the same version and that `CHANGELOG.md` has its section.
- `.github/workflows/release.yml` runs on every push to `main`, merged PRs included. Once the tests pass, it tags the pushed commit `v<version>` and publishes a GitHub release with the version's `CHANGELOG.md` section, each unless it already exists, so a push without a bump is a no-op and a failed run is retried by the next push. A new tag also starts `docker-publish.yml` on it, which publishes the `X.Y.Z`, `X.Y` and `X` images (a tag pushed with `GITHUB_TOKEN` starts no workflow by itself). Don't create version tags or releases yourself.
