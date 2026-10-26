# WorkPilot

An AI-native desktop browser with a built-in, approval-gated teammate. Everything here is free and open source (Electron, Chromium, Node, Express, Playwright). No paid APIs, no keys, no accounts.


## Quick start (Windows, Node 18+)

```powershell
npm install --include=dev
node node_modules\electron\install.js   # only if node_modules\electron\dist is missing
npx playwright install chromium          # only if Playwright has no browser yet (free browser download, not a model)
npm run desktop                          # launch WorkPilot
```

`npm run desktop` opens the window and starts the local Express backend on a random free port (no `npm start` needed). `npm start` serves the older web UI on http://localhost:3000.

| Command | What it does |
|---|---|
| `npm run desktop` | Desktop browser + approval-gated companion panel |
| `npm test` | Research-to-CSV end-to-end test. **Needs internet and rewrites `output/report.csv`** (back it up first) |
| `npm run test:taskview` / `test:browser` / `test:agent` / `test:data` / `test:files` / `test:planning` / `test:orchestration` / `test:llm` / `test:sales` / `test:desktop` | Per-area suites, offline/local. `test:desktop` opens a real Electron window |

## 60-90 second demo

1. `npm run desktop`. Open a page in a tab via the address bar to show it is a real browser.
2. In the companion panel type `create a folder called demo-notes` and press **Plan**. Show the plan and risk label; nothing has run yet.
3. **Approve**. Watch step progress, then the result. It is only marked done after the file system is re-read.
4. Ask for an edit, e.g. `replace "hello" with "goodbye" in notes.txt`, approve the plan, then **Cancel** at the step gate: nothing changes.
5. Ask for a simulated CRM email (e.g. `email` plus a contact name from /demo/crm). Approve and see the send verified from the Sent folder. The fault-injection test (`npm run test:sales`) shows `FAILED / VERIFICATION FAILED` instead of a fake success.
6. Type an unsupported request such as `control the calculator`: it is declined, not faked.

## Supported capabilities

- Rule-based planner for fixed request shapes: workspace file list + Markdown/CSV report, create folder, find/replace in a file, move/delete/stat, CSV/JSON summary and filter/sort, Wikipedia research to CSV, browser read/click/fill/submit on a URL, simulated CRM email.
- Optional model planner through a **local** OpenAI-compatible server (Ollama, LM Studio, llama.cpp) via `WORKPILOT_LLM_PROVIDER` / `WORKPILOT_LLM_MODEL`. Nothing is bundled or downloaded; if unset only the rule planner runs. Model output is validated and cannot self-approve.
- Approval gates (plan, plus per-step for external/destructive actions), cancel, retry, and read-back verification (VERIFIED / UNVERIFIED / FAILED).

## Honest limitations

- Not a general agent: unrecognised requests are declined. No OCR, desktop/mouse control, logins, CAPTCHAs, uploads/downloads, payments, Excel/PDF/Word.
- The CRM/email workflow is a **local simulation**, not Gmail or a commercial CRM.
- The model planner is tested only against fake local servers, not a real model.
- Not packaged as an installer; run from source.
- Security gaps (DNS rebinding, WebSockets) are listed in the sections below.

## What the desktop app has

- Real Chromium page area with **tabs**, **address bar** (URL or search), **back / forward / reload / stop**, and shortcuts (Ctrl+L, Ctrl+T, Ctrl+W, Ctrl+R, Alt+←/→).
- A persistent **WorkPilot companion panel** on the right (toggle with the panel button). Flow: plan → explicit approval → execution with live step status → independent read-back verification. Planning is rule-based by default; a local model is optional.

## Security model (summary)

- Remote websites run in their own sandboxed session with `contextIsolation`, no `nodeIntegration`, and **no preload**, so they have no bridge into the app.
- Tabs can only navigate to `http:`/`https:`; `javascript:`, `file:`, `data:` and similar are blocked. Permission prompts (camera, mic, location, ...) are denied.
- The local API (`/api/*`) requires a per-launch random token that only the companion panel's session carries, and rejects foreign `Host`/`Origin` headers. Web pages in tabs get `401`/`403`.
- The token is attached by the Electron main process and is never visible to page scripts.

## Desktop shell limitations

- Basic browser only: no bookmarks, history UI, downloads UI, extensions or password manager.
- The research API is not reachable from tabs by design, so opening the old UI (`/`) inside a tab cannot run tasks; use the companion panel.
- Not packaged as an installer; run from source.

## Sales demo (local only)
Simulated CRM + inbox at /demo/crm (NOT Gmail/commercial CRM). API: POST /api/sales/plan {contactId:'c1'} -> approve -> Playwright fills/sends -> fresh-session read-back verification. Fault test: demoFault:'drop_send'. Run: npm run test:sales.

## Evidence log
- 2026-10-26 final pass: `test.js`, `test-taskview`, `test-browser`, `test-agent`, `test-data`, `test-files`, `test-planning`, `test-orchestration`, `test-llm`, `test-sales`, `test-desktop` all exited 0 (desktop smoke: 48 passed, 0 failed). Electron launched and stayed running.

## Browser tool (browser.run)

Playwright/headless Chromium in a fresh isolated context per call. Actions: read_text, extract(selector), extract_links, click_link, fill, submit, click_button. Not supported: login/passwords, CAPTCHAs, uploads/downloads, purchases, mouse/desktop control, OCR. Run: npm run test:browser

**Approval.** Every click (links included, since a plain link can log out or delete), submit and click_button is `external`: plan approval plus a separate step approval. fill needs plan approval. Risk is derived from the actions, never from HTTP method or URL, and a planner cannot self-declare a lower risk. Non-GET/HEAD requests the page makes on its own are blocked.

**Untrusted content.** Page text is returned as data only. It cannot add plan steps, change permissions or approve anything; instruction-like text is flagged.

**Network policy.** Only http(s) is allowed (javascript:, data:, file:, ftp:, chrome:, blob: and credentialed URLs are rejected). Localhost, private, CGNAT and link-local ranges are blocked unless local access is explicitly enabled for a controlled test; cloud-metadata addresses are blocked always. The WorkPilot API origin is always blocked. Each request's hostname is resolved and rejected if any answer is private/metadata (fail-closed, resolved again on every request, no cache).

**Redirects.** Every request is fetched with redirects disabled; the `Location` is checked and the 3xx is handed back to Chromium, so each hop is a new request that passes the same checks before any connection to the target is made. Tested for page, image and fetch redirects to the API origin, metadata and file://.

**Cookies.** The fetch used for this goes through Playwright's request API for the same browser context, so the context's cookies are sent and stored as normal within one call. Nothing persists between calls.

**Known limitations (not fully closed; do not treat this as complete SSRF protection).**
- *DNS check-to-connection gap.* The address is checked just before the request, but the actual connection is made by Playwright, which resolves the name again. A hostile DNS server could answer differently in that short window (DNS rebinding). Playwright does not expose the connected IP for these requests, so it cannot be verified afterwards. The rebinding test covers a changed answer that is seen by our own re-resolution, not an answer changed only at connect time. Closing it needs a filtering proxy that pins the IP at connect time; not implemented.
- *WebSockets.* WebSocket connections are not intercepted by the request handler and are not covered by the address checks above. A page could open one to an address the policy would otherwise block. Not tested or mitigated.
- Requests that Playwright's route handler never sees (for example some browser-internal traffic) are not checked.
- Service workers are disabled; downloads and popups are refused.

**Verification.** `VERIFIED` for a submit/click_button needs `confirm_url` + `confirm_text`, read statelessly before and after, with the text absent before and present after. A success message shown by the page is never proof of saving: no confirmation gives `UNVERIFIED`, an unreachable or already-present confirmation gives `UNVERIFIED` (ambiguous), and a confirmation page that does not show the change gives `FAILED`. After any click or submit the final URL is not re-fetched (a replay could repeat the state change), so click-only tasks are `UNVERIFIED`. Read-only visits are `VERIFIED` only if the expected text is seen in the browser and in a stateless re-read of the final URL.


## File tools (fs.*, doc.write_markdown, sheet.write_csv)

Operations: list, read (text only; binary and credential-like files refused), stat, mkdir, create, edit (exact single replacement), move/rename, delete, Markdown report, CSV. Everything is confined to the granted workspace (default `./workspace`, or `WORKPILOT_WORKSPACE` / `WORKPILOT_GRANTS`). Path is re-resolved at execution time; `..`, outside absolute paths and links that resolve outside are refused, and a symlink as the final path component is never followed. Creating never overwrites (atomic create-only); `overwrite:true` and delete are `destructive` (separate step approval), and replaced/edited/deleted versions are kept in `.trash`. Every write is verified by re-reading the file (SHA-256 / cell-by-cell). Not supported: Excel, PDF, Word.

Limitations: a check-then-use race remains if another local process swaps a directory for a link between validation and the write (no `openat`/`O_NOFOLLOW` in Node); file-symlink tests are skipped where the OS forbids creating them (Windows without privilege). The rule planner only recognises fixed request shapes (list+summary.md+csv workflow, create folder, replace "x" with "y" in file, plus the earlier ones); other requests are reported unsupported. Run: `npm run test:files`
