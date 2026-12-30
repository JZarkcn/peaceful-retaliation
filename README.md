# peaceful-retaliation

Some accounts on X ask for a follow — the follow-for-follow grind — and then never follow back. It's been going viral on timelines: small accounts are finally calling them out instead of guessing.

So I built a script (and an agent skill) to actually **check** my own list. Turned out quite a number of them exist.

**This is a peaceful retaliation.** It doesn't auto-unfollow anyone — it finds everyone you follow who doesn't follow you back, makes a ranked list, and you decide what to do, by hand. Browser-only. Zero API cost. Zero mutations. Report only.

## Why a browser script (and not an API)

X's API lost its free tier in Feb 2026 (a one-off scan costs ~$0.5 in credits), and X blocks almost every "who follows whom" endpoint for plain browser sessions — the followers list returns a cryptic `400 Bad Authentication data` (error 215). The relationship endpoints (`friendships/lookup`, `friends/ids`, …) are gated the same way.

So there is exactly one route that is **free and works with a normal logged-in session**: enumerate your *following* list (the one graph endpoint that still answers, `friends/list.json`), then visit each followed profile and read the **"Follows you"** badge. That's it. No paid API, no browser extension, no third-party service touching your account.

## How it works

1. **Enumerate** your following list via `api.x.com/1.1/friends/list.json` (cursor pagination; the only graph endpoint that cookie-auth allows).
2. **Visit** each followed profile in a background tab and read the mutual signal: the follow-button state (`Unfollow @x` = you follow them) and the **"Follows you"** chip.
3. **Classify** with evidence tiers — primary signal first, then a render-integrity fallback, else an `unknown` bucket. It never silently guesses.
4. **Report** — a markdown table ranked by follower count (descending), plus JSON and a plain handle list.

The whole design degrades safely: if X changes its UI or localizes it, the tool reports `unknown` or refuses to scan rather than producing a wrong answer.

## Safety design (non-negotiable)

- **Report-only.** The tool contains **no** unfollow/follow/like code path. Every action is a manual human decision.
- **Never touches your credentials.** It does not read, print, or persist login cookies or tokens. (The UI *language* preference is the only cookie it touches — a display setting it saves, switches to English for detection, and restores.)
- **Never automates login.** It requires a session you logged into yourself. If it expired, it stops and tells you.
- **Silent.** One persistent background tab; it never steals focus, never launches your browser, and fails cleanly if the debugging endpoint is unreachable.
- **Polite.** ≥600ms between profile visits — slower than manual browsing. A few hundred profiles take ~25 minutes, run in the background.
- **Resumable.** Progress is checkpointed; a re-run only visits follows you've added since last time (seconds).
- **Locale-safe.** Detection matches English UI strings, so it saves your language, switches to English, verifies, scans, and restores — aborting rather than mis-reporting on an unverified locale.

## Requirements

- **Node.js ≥ 20** (zero npm dependencies — standard library only).
- A **logged-in** browser session reachable over the Chrome DevTools Protocol. Launch Chrome with remote debugging, e.g.:

  ```bash
  # macOS — a separate profile so it doesn't disturb your main browser
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    --remote-debugging-port=9222 --user-data-dir=/tmp/chrome-debug
  ```

  Log in to X in that window **yourself** (the tool will never log in for you), then keep it open.

## Usage

### The simplest way: hand it to your agent

This repo is built to be run **by an AI agent**, not just by hand. If your assistant has browser access (Hermes, Claude, or similar) and you have a logged-in X session, the simplest path is two steps:

1. Paste this repo's link to your agent.
2. Tell it: *"Read this repo and run a non-follower audit on my X account @your_handle."*

The agent reads the README and the script, checks your environment (Node ≥20 + a logged-in browser over CDP — see Requirements), and runs the scan for you. There's nothing to install but Node; the tool is a single dependency-free file. It will never log in for you and never touches your credentials.

### Or run it yourself

```bash
git clone https://github.com/JZarkcn/peaceful-retaliation.git
cd peaceful-retaliation

# scan your own account (replace with your handle)
node follow-audit.js scan your_handle

# optional flags / env:
#   AUDIT_DIR=/some/dir              where outputs go (default ~/follow-audit)
#   CDP_HTTP=http://127.0.0.1:9222   CDP endpoint
#   --max-visits N                   stop after N profile visits (testing)
#   --fresh                          ignore the checkpoint and rescan everyone

# re-print the latest report
node follow-audit.js report
```

Outputs land in `$AUDIT_DIR/data/`:

- `latest.md` — the ranked report (the artifact you act on)
- `latest.json` — machine-readable counts + results
- `latest-handles.txt` — bare handle list

### Protecting accounts from the candidate list

Add handles you deliberately follow (friends, collaborators, brands you want to keep) to `$AUDIT_DIR/keep.txt`, one per line. They're excluded from candidates. See [`keep.example.txt`](keep.example.txt).

## Adapting to other platforms

The X implementation is one instantiation of a platform-agnostic method: *probe what the logged-in session can actually read → enumerate the following list → read a per-profile mutual indicator → classify with evidence tiers → checkpoint → report.* The validated X specifics (endpoint allowlist, degradation patterns, the 215 wall, badge signals) are documented in [`docs/x-findings.md`](docs/x-findings.md). Other platforms need their own probe — the architecture transfers, the selectors and endpoints don't.

## A note on terms of service

This tool drives **your own** logged-in browser session to read **your own** follow graph. It makes no changes and issues no requests your browser wouldn't. That said, automating a logged-in session can sit outside a platform's terms of service — **you are responsible for how you use it.** The pacing is deliberately slow and human-like to keep load minimal, and the tool is read-only by design. Use your judgment.

## License

MIT — see [LICENSE](LICENSE).