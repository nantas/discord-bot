---
name: verify-web-console
description: "Drive the nantas/discord-bot local read-only Web Console over IPv4 loopback HTTP in real headless Chrome. Use for console UI, accessibility, responsive layout, SSE, or read API changes that need reproducible proof from disposable data."
---

# Verify the Web Console

Run the commands below from the `nantas/discord-bot` checkout root. Use Node.js 24 with the repository's dependencies installed (`npm ci` on a fresh checkout), an installed Google Chrome, and `lsof` on `PATH`. The driver needs Python 3.9 or newer whose `playwright.sync_api` imports and whose final `playwright` release is 1.49 or newer. `launch` and `cleanup` never import Playwright. `doctor` probes whether `playwright.sync_api` imports, keeps running when it does not, and reports the fallback `drive` will take. `drive` requires it and re-runs itself through `uv` when the active interpreter lacks it.

## Python and Playwright resolution

`drive` resolves Playwright itself, so a system `python3` without the package still works out of the box:

- The gate imports `from playwright.sync_api import sync_playwright` and reads the installed distribution version. Only a final release `>=1.49` passes: PEP 440 post and local builds such as `1.49.0.post1` or `1.49.0+local` count as that release, while a pre-release such as `1.49.0rc1`, `1.49.0b1`, or `1.49.0.dev1`, an older release, or a partial installation whose sync API fails to import does not.
- When the active Python passes, `drive` uses it directly.
- Otherwise, when `uv` is on `PATH`, the script re-executes itself as `uv run --with 'playwright>=1.49' python3 <script> drive …`. The downloaded environment is cached and needs no browser install because the driver launches the installed Google Chrome.
- With neither a usable local Playwright nor `uv`, `drive` and `doctor` print the failing resolution and exit nonzero. Install one of them: `python3 -m pip install 'playwright>=1.49'`, or install `uv` from <https://docs.astral.sh/uv/>.

`doctor` prints which one applies, for example `playwright 1.65.3 via uv python …` or `playwright missing in system python …; drive re-runs with …`.

## Google Chrome

Doctor and Drive resolve one executable: the first existing and executable path among `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome`, `/usr/bin/google-chrome`, `/usr/bin/google-chrome-stable`, and `google-chrome`, `google-chrome-stable`, `chrome` on `PATH`. Doctor requires it and prints it; Drive passes that exact path as `executable_path` with the `chrome` channel, so Doctor cannot pass on an executable that Drive would not launch.

## Launch

```sh
.agents/skills/verify-web-console/scripts/verify-web-console launch
```

`ready` prints the loopback URL, PID, git HEAD, and `state.json` path after `GET /` and the seeded snapshot succeed. The helper initializes fresh control-plane and Pi Durable SQLite databases, writes synthetic worker JSONL, and calls the checkout's `startWebConsole` and `renderWebConsolePage` with `requireViewerAuth: false` on `127.0.0.1` and port `0`. The fixture also writes `fixture.json`, the manifest of values the store derives (hashed approval IDs, Herdr fields, persisted and live ledger versions); Launch copies it into the receipt after checking the live snapshot against it. The native bot normally uses port 5432. This skill covers its default loopback mode. Optional `requireViewerAuth: true` remains covered by the HTTP suite in `web/web_console.test.ts`.

The default private directory is unique to the current user and checkout. Set `VERIFY_DIR=/tmp/verify-web-console-review` in the environment of all four commands to select a separate instance when running concurrently from the same checkout. Launch requires an absent path. The resolved `VERIFY_DIR` must be disjoint from `/tmp/verify-web-console-artifacts` and its real path. Equality and ancestor or descendant relationships are rejected. All data, identities, and redaction inputs are synthetic. No bot, relay, or authenticated external session is needed.

## Doctor

```sh
.agents/skills/verify-web-console/scripts/verify-web-console doctor
```

Require `healthy`. Doctor matches the process identity and sole IPv4 loopback listener to the receipt. It compares the checkout's Git HEAD and a SHA-256 fingerprint with the launch receipt. The fingerprint covers `discord_bot.ts`, `native_config.ts`, `event_store.ts`, `durable_store.ts`, `event_router.ts`, `web/*.ts`, and `scripts/serve-fixture.mjs`; Doctor prints that file list explicitly. If either the HEAD or the fingerprint changes, run Cleanup and Launch again before driving the browser. Doctor requires `GET /` with `200`, `Cache-Control: no-store`, and the strict CSP with matching script and style nonces. It also requires a complete `200` snapshot and `405` with `Allow: GET` for `POST /v1/view/snapshot`. Run Doctor whenever a journey looks off.

After the `healthy` line, Doctor reports the runtime it resolved:

- `python <version> <executable> …`: the interpreter and whether its `playwright.sync_api` imports at a final release `>=1.49`, or whether `drive` will re-run through `uv`, or that Playwright is missing.
- `chrome <path>`: the executable Google Chrome that Doctor verified and Drive launches.
- `lsof <path>`: the listener-ownership check used by Launch, Doctor, and Cleanup.
- `fingerprint <count> files: …`: every source file in the launch fingerprint.

Doctor exits nonzero when `lsof`, an executable Google Chrome, or a usable Playwright (local or through `uv`) is missing.

## Drive

```sh
.agents/skills/verify-web-console/scripts/verify-web-console drive --feature all
.agents/skills/verify-web-console/scripts/verify-web-console drive --feature transactions-scene --artifacts /tmp/verify-web-console-proof-scene
```

Read the [feature map](features/README.md) for exact feature IDs, user paths, checkpoint names, and assertions. Each journey starts with a fresh headless Chrome context at 1440×900, 1024×768, and 390×844, launched from the executable Doctor reported. The helper runs Doctor before opening the recorded URL. It clicks named controls, follows in-console jumps and disclosures, and records local GETs from the real browser. GitHub and Discord links are checked in the DOM against their exact HTTPS targets and relationship attributes. Field-level assertions pair each label with the value from the launch receipt's fixture manifest.

## Evidence

Use the `proof artifacts` path printed by Drive. The default is a new `run-*` directory under `/tmp/verify-web-console-artifacts/`. `--artifacts` or `ARTIFACTS_DIR` can select an empty directory. Every resolved proof directory must be disjoint from `VERIFY_DIR`. Drive sets the default artifacts root to `0700` for both default and explicit output within that root. The root must be owned by the current user and cannot be a symlink. `report.json` indexes each feature, size, checkpoint, viewport and full-page PNG, ARIA snapshot, and visible-text capture. It also records window geometry, browser requests and API response statuses, CSP violations, console and page errors, Doctor results, and the resolved runtime.

Use the before and after checkpoints together. In the Raw JSON journey, the persisted callback body must match its redacted value in the open drawer and the drawer must release its DOM content on close. The ledger, ACK, slot, queue, approval, session-history, startup-document, and channel-dialogue checks read persisted fixtures through production endpoints and UI. The driver verifies browser requests stay on the fixture's origin and use GET. External links use synthetic destinations and remain unopened. The skill verifies read-side behavior without external delivery or workflow mutations.

A failed checkpoint returns a nonzero exit and records its feature, viewport, and error. Inspect its failure screenshots, DOM metrics, ARIA, and API statuses before rerunning. Label an unreachable journey with the attempted command and unmet precondition.

## Cleanup

```sh
.agents/skills/verify-web-console/scripts/verify-web-console cleanup
```

Use the same `VERIFY_DIR` as Launch. Cleanup reads only the process receipt (`state.json` plus `server.pid`), so it also stops and removes fixtures launched by an earlier version of this skill that wrote no `fixture.json`. It checks the PID and listener against the process receipt, stops that process, and removes the disposable directory including `state.json`. Run Cleanup after every attempt. The proof location printed by Drive survives cleanup. Check the screenshots and `report.json` at that path after teardown. Confirm no fixture server or headless Chrome process is left: `lsof -nP -a -iTCP -sTCP:LISTEN` and `pgrep -fl serve-fixture.mjs`.

## Helpers

- `scripts/verify-web-console` dispatches the four commands above. Run `.agents/skills/verify-web-console/scripts/verify-web-console --help` for the command list.
- `scripts/serve-fixture.mjs` is the executable child invoked by Launch. Its invocation is `.agents/skills/verify-web-console/scripts/serve-fixture.mjs "$VERIFY_DIR"` with the private directory and lifecycle already managed by Launch. It seeds four transactions, delivery ACKs, leases, approvals, runner generations, three UTC hours, one Beijing-window dialogue bucket from `bucket_schedule.ts`, and the `fixture.json` manifest. Use Launch as the operator entry point.

Use `/maintain-verification-skill` to update the map and journeys as the console changes.
