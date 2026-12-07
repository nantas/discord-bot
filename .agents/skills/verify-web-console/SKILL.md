---
name: verify-web-console
description: "Drive the nantas/discord-bot local read-only Web Console over IPv4 loopback HTTP in real headless Chrome. Use for console UI, accessibility, responsive layout, SSE, or read API changes that need reproducible proof from disposable data."
---

# Verify the Web Console

Run the commands below from the `nantas/discord-bot` checkout root. Use Node.js 24 with the repository's dependencies installed (`npm ci` on a fresh checkout), an installed Google Chrome, and `lsof` on `PATH`. The driver needs Python 3.9 or newer with Playwright 1.49 or newer. `launch`, `doctor`, and `cleanup` do not import Playwright; `drive` does.

## Python and Playwright resolution

`drive` resolves Playwright itself, so a system `python3` without the package still works out of the box:

- When the active Python already imports `playwright>=1.49`, `drive` uses it directly.
- Otherwise, when `uv` is on `PATH`, the script re-executes itself as `uv run --with 'playwright>=1.49' python3 <script> drive …`. The downloaded environment is cached and needs no browser install because the driver launches the installed Google Chrome through the `chrome` channel.
- With neither local Playwright nor `uv`, `drive` and `doctor` print the failing resolution and exit nonzero. Install one of them: `python3 -m pip install 'playwright>=1.49'`, or install `uv` from <https://docs.astral.sh/uv/>.

`doctor` prints which one applies, for example `playwright 1.65.3 via uv python …` or `playwright missing in system python …; drive re-runs with …`.

## Launch

```sh
.agents/skills/verify-web-console/scripts/verify-web-console launch
```

`ready` prints the loopback URL, PID, git HEAD, and `state.json` path after `GET /` and the seeded snapshot succeed. The helper initializes fresh control-plane and Pi Durable SQLite databases, writes synthetic worker JSONL, and calls the checkout's `startWebConsole` and `renderWebConsolePage` with `requireViewerAuth: false` on `127.0.0.1` and port `0`. The native bot normally uses port 5432. This skill covers its default loopback mode. Optional `requireViewerAuth: true` remains covered by the HTTP suite in `web/web_console.test.ts`.

The default private directory is unique to the current user and checkout. Set `VERIFY_DIR=/tmp/verify-web-console-review` in the environment of all four commands to select a separate instance when running concurrently from the same checkout. Launch requires an absent path. The resolved `VERIFY_DIR` must be disjoint from `/tmp/verify-web-console-artifacts` and its real path. Equality and ancestor or descendant relationships are rejected. All data, identities, and redaction inputs are synthetic. No bot, relay, or authenticated external session is needed.

## Doctor

```sh
.agents/skills/verify-web-console/scripts/verify-web-console doctor
```

Require `healthy`. Doctor matches the process identity and sole IPv4 loopback listener to the receipt. It compares the checkout's Git HEAD and a SHA-256 fingerprint with the launch receipt. The fingerprint covers `discord_bot.ts`, `native_config.ts`, `event_store.ts`, `durable_store.ts`, `event_router.ts`, `web/*.ts`, and `scripts/serve-fixture.mjs`; Doctor prints that file list explicitly. If either the HEAD or the fingerprint changes, run Cleanup and Launch again before driving the browser. Doctor requires `GET /` with `200`, `Cache-Control: no-store`, and the strict CSP with matching script and style nonces. It also requires a complete `200` snapshot and `405` with `Allow: GET` for `POST /v1/view/snapshot`. Run Doctor whenever a journey looks off.

After the `healthy` line, Doctor reports the runtime it resolved:

- `python <version> <executable> …`: the interpreter and whether Playwright comes from it, from `uv`, or is still missing.
- `chrome <path>`: the Google Chrome executable used for the browser journeys.
- `lsof <path>`: the listener-ownership check used by Launch, Doctor, and Cleanup.
- `fingerprint <count> files: …`: every source file in the launch fingerprint.

Doctor exits nonzero when `lsof`, Google Chrome, or an available Playwright (local or through `uv`) is missing.

## Drive

```sh
.agents/skills/verify-web-console/scripts/verify-web-console drive --feature all
.agents/skills/verify-web-console/scripts/verify-web-console drive --feature transactions-scene --artifacts /tmp/verify-web-console-proof-scene
```

Read the [feature map](features/README.md) for exact feature IDs, user paths, checkpoint names, and assertions. Each journey starts with a fresh headless Chrome context at 1440×900, 1024×768, and 390×844. The helper runs Doctor before opening the recorded URL. It clicks named controls, follows in-console jumps and disclosures, and records local GETs from the real browser. GitHub and Discord links are checked in the DOM against their exact HTTPS targets and relationship attributes.

## Evidence

Use the `proof artifacts` path printed by Drive. The default is a new `run-*` directory under `/tmp/verify-web-console-artifacts/`. `--artifacts` or `ARTIFACTS_DIR` can select an empty directory. Every resolved proof directory must be disjoint from `VERIFY_DIR`. Drive sets the default artifacts root to `0700` for both default and explicit output within that root. The root must be owned by the current user and cannot be a symlink. `report.json` indexes each feature, size, checkpoint, viewport and full-page PNG, ARIA snapshot, and visible-text capture. It also records window geometry, browser requests and API response statuses, CSP violations, console and page errors, Doctor results, and the resolved runtime.

Use the before and after checkpoints together. In the Raw JSON journey, the persisted callback body must match its redacted value in the open drawer and the drawer must release its DOM content on close. The ledger, ACK, slot, queue, approval, session-history, startup-document, and channel-dialogue checks read persisted fixtures through production endpoints and UI. The driver verifies browser requests stay on the fixture's origin and use GET. External links use synthetic destinations and remain unopened. The skill verifies read-side behavior without external delivery or workflow mutations.

A failed checkpoint returns a nonzero exit and records its feature, viewport, and error. Inspect its failure screenshots, DOM metrics, ARIA, and API statuses before rerunning. Label an unreachable journey with the attempted command and unmet precondition.

## Cleanup

```sh
.agents/skills/verify-web-console/scripts/verify-web-console cleanup
```

Use the same `VERIFY_DIR` as Launch. Cleanup checks the PID and listener against the process receipt, stops that process, and removes the disposable directory including `state.json`. Run Cleanup after every attempt. The proof location printed by Drive survives cleanup. Check the screenshots and `report.json` at that path after teardown. Confirm no fixture server or headless Chrome process is left: `lsof -nP -a -iTCP -sTCP:LISTEN` and `pgrep -fl serve-fixture.mjs`.

## Helpers

- `scripts/verify-web-console` dispatches the four commands above. Run `.agents/skills/verify-web-console/scripts/verify-web-console --help` for the command list.
- `scripts/serve-fixture.mjs` is the executable child invoked by Launch. Its invocation is `.agents/skills/verify-web-console/scripts/serve-fixture.mjs "$VERIFY_DIR"` with the private directory and lifecycle already managed by Launch. It seeds four transactions, delivery ACKs, leases, approvals, runner generations, three UTC hours, and one Beijing-window dialogue bucket from `bucket_schedule.ts`. Use Launch as the operator entry point.

Use `/maintain-verification-skill` to update the map and journeys as the console changes.
