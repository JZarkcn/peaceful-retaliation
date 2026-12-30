# X (Twitter) Web — Validated Findings

Environment: logged-in desktop Chrome driven via CDP (default port 9222), desktop UA (mobile UA also tested). Validated 2026-12-30. Re-probe after major X frontend changes.

## 1. DOM degradation in automated browsers
- `/home`, `/following`, `/followers`, profile timelines: header-only shells — 0 `article[data-testid="tweet"]`, 0 `UserCell` rows, identical with mobile UA. List pages fire NO list GraphQL.
- Who-to-follow / sidebar modules may still render text.
- BUT other users' profile headers render fully: name/handle/bio/stats + follow button + mutual chip. This is the only reliable UI surface for relationship checks.

## 2. API allowlist (in-page fetch with cookies, from an x.com document)
| Endpoint | Result |
|---|---|
| `api.x.com/1.1/friends/list.json` | ✅ 200 — the ONLY working graph endpoint |
| `api.x.com/1.1/users/lookup.json` | ✅ 200 (basic user object, no relationship fields) |
| `api.x.com/1.1/followers/list.json` | ❌ 400 `{"errors":[{"code":215,"message":"Bad Authentication data."}]}` |
| `api.x.com/1.1/followers/ids.json`, `friends/ids.json` | ❌ 400/215 |
| `api.x.com/1.1/friendships/show.json`, `friendships/lookup.json` (batch) | ❌ 400/215 |
| `x.com/i/api/1.1/*` (legacy proxy) | ❌ 403 |
| `api.x.com/graphql/*` replayed from Runtime.evaluate | ❌ 403 — the app injects `Authorization` + `x-client-transaction-id`; `x-csrf-token` alone is not enough |

The 215 "Bad Authentication data" is a cookie-auth ALLOWLIST, not rate limiting and not a per-document first-request restriction (verified by reordering requests within a clean document).

## 3. friends/list.json specifics
- Params: `screen_name`, `cursor` (start `-1`), `count`, `skip_status=true`.
- `count=200` works (returns 200); `count=1000` degrades to 20 per page — keep ≤200.
- Response: `users[]`, `next_cursor`, `next_cursor_str`, `previous_cursor`, `total_count`. Terminates naturally (`next_cursor "0"`).
- **Cursors are 19-digit ints (> 2^53)** — extract via regex / use `next_cursor_str`; `JSON.parse` into a Number loses precision and corrupts pagination.
- User object fields used: `id_str`, `screen_name`, `name`, `followers_count`, `friends_count`, `statuses_count`, `created_at`, `protected`, `verified`, plus `following`/`follow_request_sent`/`muting`/`blocking`/`blocked_by`. **No `followed_by` field** — hence the per-profile badge walk.
- `created_at` format: `"Tue Mar 15 14:22:01 +0000 2020"` (weekday, month, day, time, offset, year).

## 4. Profile header detection signals
- Follow button: `<button aria-label="Unfollow @handle">` (you follow them) / `"Follow @handle"` (you don't) / `"Requested @handle"` (pending on protected). Display text: "Following" / "Follow" / "Requested".
- Mutual chip: text `"Follows you"` inside the header region.
- Caveat: ~3% of profiles render the follow button WITHOUT aria-label → fall back to badge + render-integrity (skill Phase 2). Validated on a batch of 15 such profiles: 8 mutual (chip present), 7 non-mutual (no chip, header fully rendered) — all correctly reclassified from stored raw signals without revisiting.
- Suspended accounts: page contains "suspended" and no follow button. Deactivated: "account doesn't exist" / "accounts may have been deactivated".

## 5. friends/list staleness
- ~3% of listed accounts showed a "Follow @" button on their profile — already unfollowed but the list hadn't caught up. Classify as `already_unfollowed`, exclude from candidates.

## 6. Performance
- ~2.8s per profile visit (navigate + poll + 600ms pacing). 500 follows ≈ 24 min. In-page API pages: ~0.8s each.
- Pacing is slower than manual browsing; no rate-limit observed during a full 515-account scan.

## 7. UI language
- X's UI language is controlled by the `lang` cookie on x.com. The detector matches English strings only — a scan MUST save the original `lang`, switch to `en`, verify English UI on a profile header, then restore (crash-safe backup file). Implemented in scripts/follow-audit.js (ensureEnglishUi / restoreLocaleFromBackup).

## 8. Data archive — ground-truth alternative route (partially verified)
The official data archive (Settings → Account → "Download an archive of your data") contains BOTH the following and followers lists (help.x.com + multiple sources). Local set difference (following − followers) = the exact non-follower list: zero profile visits, zero detection risk, X's own ground truth. INVESTIGATED AND SET ASIDE by the user (2026-12-30): the hard password gate below makes it impractical for agent-driven periodic use, so the badge walk remains the solution. Retained here so this route is not re-probed from scratch.

Page mechanics (probed live):
- Route is `/settings/download_your_data`. Don't guess settings URLs — read the nav link on `/settings` (a similar-looking `/settings/content/download-your-archive` renders no archive UI).
- Direct navigation to the route can bounce the SPA to the home timeline; reach it by clicking the nav link from `/settings` (client-side routing).
- The page body is a "Verify your password — Re-enter your X password to continue" modal rendered OUTSIDE `<main>` — a `main`-scoped probe misses it. On settings/overlay pages search `document.body.innerText` + leaf-element text, not just `<main>`.
- HARD GATE: requesting an archive requires the user's password (+ possibly 2FA). The agent navigates and reads state; the USER types credentials. Never fill it (safety rules 2-3).

Not verified in this environment: ZIP format, generation time, list completeness. To measure generation time when asked: user requests manually → note request time → X's "archive ready" email carries the ready timestamp → duration = email time − request time. Never quote the official "~24h max" as a measured number.
