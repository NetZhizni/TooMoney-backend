# Changelog

All notable changes to this project are documented here.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses [Semantic Versioning](https://semver.org/).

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
