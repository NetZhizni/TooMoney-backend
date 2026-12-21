# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

## [1.0.2] - 2026-12-21

### Fixed
- Receipt scans no longer fail as soon as Gemini's free tier is busy. At busy hours Gemini turns down most requests with a 503 in a second or two, and the API gave up once every model had refused once. It now tries the overloaded models again, waiting a little longer each time, until one answers or 90 seconds have passed. A model that hasn't answered within 10 seconds gets another one started next to it, and whichever answers first is used.
- A model whose daily quota is spent is skipped for the rest of the scan, and one over its per-minute limit is tried again when Google says it may be.
- A scan that no model answered fails with `GEMINI_OVERLOADED` (HTTP 503) when Gemini was overloaded, and with `GEMINI_RATE_LIMITED` (429) only when every model was out of quota.
- Long receipts are read correctly. `POST /api/receipts/scan` takes a long receipt as its parts, top to bottom (`parts: [{ image, mimeType }]`, up to 10), so that each stays legible; `image` is then ignored. Shrunk into one picture, a long receipt's text was too small to read, and amounts were misread.
- When the app closes a receipt scan, the API stops asking Gemini. It used to go on with the scan for no one, using up the free tier's quota.
- A failed receipt scan says why, where `GEMINI_REQUEST_FAILED` covered it all: `GEMINI_KEY_INVALID` when Google rejects the API key (the other models aren't tried then, as they share the key), `GEMINI_UNREACHABLE` when the server can't connect to Google, and `GEMINI_MODELS_UNAVAILABLE` when every model it uses is gone (404) and the server needs an update. `GEMINI_REQUEST_FAILED` remains for any other refusal.
- An empty answer from Gemini, or one that isn't JSON with a list of items, no longer ends the scan: the next model is asked. `GEMINI_EMPTY_RESPONSE` and `GEMINI_INVALID_JSON` now mean that every model that answered did so. An answer Gemini splits into several parts is read whole, where only its first part was read before.

## [1.0.1] - 2026-12-21

### Fixed
- Receipt scans take seconds again instead of minutes. The first model tried, `gemini-4-hydrogen`, was overloaded: it answered with 503 or not at all, and the API waited up to two minutes on it, with retries, before moving on. A scan could take over five minutes and end in an error. Receipt scans now use `gemini-3-flash-preview`, `gemini-4-helium`, `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite`, the models that read every test receipt correctly in 2–18 seconds.
- An overloaded model (503) is no longer retried: the API moves on to the next model at once. A model gets 40 seconds at most, and a whole scan 90 seconds, after which the API answers with an error.
- Categories are sent to Gemini under short ids instead of UUIDs. The lighter models sometimes copied a UUID wrong, which left the line without a category. The answers are also shorter, so scans are faster.

## [1.0.0] - 2026-12-09

The first tagged version of the TooMoney API.

### Added
- A REST API for the TooMoney app on Express 5 and PostgreSQL 17, one worker per CPU. Database migrations run when the container starts.
- Google sign-in, verified with Firebase Admin. The `users` table is the allowlist: the first person to sign in becomes the owner, who adds the other family members. Only the owner can manage users and restore a whole-family backup.
- Offline-first sync for accounts, categories, tags, transactions, recurring templates, budgets and receipts. A client-generated UUIDv7 makes every write an idempotent upsert, so a replayed offline change is safe. Deletes are soft, and `?since=` returns only what changed, deleted records included. Every family member sees the whole family's data.
- Operations across currencies keep their second amount with its own currency (`toCurrency`), filled in for apps from before the field existed. An account's currency can't be changed once operations are booked against it, and an account or category in use can't be deleted (the app offers archiving or merging instead).
- Exchange rates for every day, stored on the server: fetched twice a day, with past days filled in, so statistics never wait on a download.
- Receipt scans with Gemini: the currency, the printed total, the amount the card was charged (when the terminal converted it), discounts taken off their lines, and a suggested category for lines that fit none of the family's. Lines past the limit on operations per receipt are merged instead of dropped, so the operations still add up to the receipt.
- `GET /api/config/public` hands the Firebase web config to whichever app connects, so a single app build works with any server.
- Deleted records are removed for good after 90 days.
- A Docker image, `ghcr.io/netzhizni/toomoney-backend`, listening on port 3100.
