# Tools and test evidence

Every tool the MCP server offers, how a whole test case runs in one call, and the evidence dashboard.

## Tools

| Tool | What it does |
|---|---|
| `browser_open`, `browser_navigate`, `browser_tabs`, `browser_close` | Open and manage tabs. Each Claude session's tabs open in its own window and a "Claude · <session>" tab group |
| `browser_hard_reload` | Clear the cache of the tab's domain and reload, e.g. when a deploy doesn't show yet (IndexedDB too, so Lightning component data goes). You stay logged in |
| `browser_end_session` | The session's browser work is done: release (or close) its tabs |
| `browser_tool_help` | Full usage of named tools. The tool list itself has only a short line each, to save tokens |
| `browser_guide` | **Required first, once per session**: your instructions for the agent (purpose, role, rules, when to stop and ask) plus the current state |
| `browser_brief` | Record the brief agreed with you (org, what to test, expected result, read-only or write). Required before any write |
| `browser_doctor` | Check the setup and say what to fix |
| `browser_snapshot`, `browser_get_text` | Read the page as text, including shadow DOM (LWC) and iframes |
| `browser_click` | Click by visible text, a ref from a snapshot, or CSS |
| `browser_fill` | Fill fields by label: text, date, checkbox, radio, picklist, lookup, multi-select. Optional `submit: "Save"` |
| `browser_record_action` | Click a record action, including ones under **Show more actions** |
| `browser_path` | Read and move the Salesforce Path, and fill its key fields |
| `browser_steps` | Run a whole test case (several actions with expected results) in one call; returns PASS/FAIL per step |
| `browser_evidence` | Save annotated screenshots for test reports and open the evidence dashboard |
| `browser_plan` | Test plans and plan mode: save fixed cases, lock them, run them exactly as saved, compare with the previous run |
| `browser_highlight` | Show you where to act: a highlight, an arrow, what to do and why, and text to copy or paste. Used in guided mode |
| `browser_wait_for`, `browser_options`, `browser_type`, `browser_select`, `browser_press_key`, `browser_hover`, `browser_scroll`, `browser_window` | Waiting and lower-level input |
| `browser_console`, `browser_network`, `browser_dialog`, `browser_evaluate`, `browser_upload` | Debugging and testing helpers |
| `browser_screenshot` | Visual UI review only. Every other tool returns text |
| `browser_status`, `browser_reload_extension` | Bridge status; reload the extension after editing its code |

Each action's result includes what happened afterwards: URL, toasts, field errors, the open modal, console errors and failed requests.

### Example: one test case in one call

```json
{"steps": [
  {"action": "navigate", "url": "https://yourdomain.lightning.force.com/lightning/o/Account/new"},
  {"action": "fill", "fields": [{"label": "Account Name", "value": "Test Co"}], "submit": "Save", "expect": {"toast": "was created"}},
  {"action": "get_text", "expect": {"text": "Test Co"}}
]}
```

`expect` takes `toast`, `error`, `fieldError`, `text`, `textGone`, `url`, `outcome` and `current` (Path stage). The run stops at the first failed step. The first `navigate` opens a tab if the session has none. When a step saves a record, its line also says what the server answered (`server saved Account 001...`), so a save is confirmed even when no toast shows.

## Plans and plan mode (rechecks and regressions)

Exploring is the default: the agent decides each step as it goes. For a **recheck** ("I built this last week, does it still work?") or a **regression** after changes, you want the same steps every time instead. That's what plans are for.

A **plan** is a set of test cases saved once and **locked** as a version. Each run of it:

- runs every case exactly as saved, and lists every case even when it is not run (as untested);
- uses fresh test data: `{{run}}` gives each run its own record names, and `save: "opp"` keeps the Id of a record a step created, for `{{opp.url}}` later;
- runs the case's `cleanup` steps afterwards, even when the case failed;
- retries a step once only when its command could not act at all (element not found, timeout). A wrong result is never retried;
- compares each case with the last run that ran it: **newly failing**, **fixed**, **still failing**, **flaky**.

The quickest way to a plan is from tests that just passed: `browser_plan action=from_run plan=<id> lock=true`. Each checked case becomes a plan case that opens its own start page and gives the records it creates a new name in every run.

**Plan mode** makes a session keep to its plans: only planned steps can act on the page (reading stays allowed), and any other click, fill or record action is refused with the call to make instead. Turn it on:

- in the extension popup: the mode picker (**SF / Plan / Guided / Free walk**) next to each Claude session, or **Settings > New Claude sessions start in**;
- by asking the agent ("re-run the Opportunity checks"), or the agent turns it on itself for a recheck (`browser_plan action=mode mode=plan`).

### Example

```text
browser_plan action=from_run project=dev plan=opp run=adhoc-20261203 into={caseId: "TC01", title: "Create an Opportunity"}
browser_plan action=save project=dev plan=opp cases=[...]      # names -> "Bridge Test {{run}}", add save / cleanup
browser_plan action=lock project=dev plan=opp                  # v1 = the baseline
browser_plan action=mode mode=plan reason="recheck after the Discount change"
browser_plan action=run project=dev plan=opp
```

A case in a plan:

```json
{"caseId": "TC01", "title": "Create an Opportunity",
 "steps": [
  {"action": "navigate", "url": "/lightning/o/Opportunity/new"},
  {"action": "fill", "fields": [{"label": "Opportunity Name", "value": "Bridge Test {{run}}"}, {"label": "Close Date", "value": "{{today+30}}"}, {"label": "Stage", "value": "Prospecting"}],
   "submit": "Save", "expect": {"toast": "was created"}, "expected": "Saved; the new record opens", "save": "opp"},
  {"action": "get_text", "expect": {"text": "Prospecting"}, "expected": "Stage is Prospecting"}],
 "cleanup": [{"action": "navigate", "url": "{{opp.url}}"}, {"action": "record_action", "label": "Delete"}, {"action": "click", "text": "Delete", "scope": "modal"}]}
```

Run output:

```text
TC01 PASSED (3 steps)
TC02 FAILED: step 2 FAIL Save: fill (3.1s): expected toast "was saved"; alerts: Discount needs an approver
Totals: 1 passed, 1 failed
Compared with opp-v1-r3:
  NEWLY FAILING (regression): TC02
```

Plans are kept in `plans/<project>/<plan>/v<N>.json` (installed from npm: `~/.sf-test-bridge/plans`; set `BROWSER_BRIDGE_PLANS_DIR` to keep them elsewhere, for example in your project). A locked version never changes: `action=revise` starts the next one. `action=run draft=true` tries a draft as a **trial** that is never compared.

## Guided mode (you click, Claude points)

In guided mode **you do every click, keystroke and choice**. The agent reads the page and shows you, on the page itself, where to act and why:

- the element is highlighted (the rest of the page is dimmed), with an arrow from a card;
- the card says what to do, why, and the step number;
- text to type or search is on the card, with **Copy**, and **Paste & search** when the element takes typing (it pastes the text and presses Enter for you, only when you click it);
- you just do the step: the extension sees it (a click on the element, Enter or Space on it, typing the text from the card, changing a value, Paste & search) and tells the agent. There is no Done button. **Stop** tells the agent to stop and ask you. You can drag the card out of the way.
- a picture of the step is saved first, so the element takes your click a fraction of a second after it lights up. The dashboard's **Guided** page shows every step: the picture, why it was shown, and what you did. Set `BROWSER_BRIDGE_EVIDENCE=off` to save none.

Every command that acts on the page is refused in guided mode, even ones that look harmless: clicks, fills, typing, keys, picklists, record actions, the Path tool (it clicks even to read), dialogs, uploads, JavaScript, hover, and going to another address in an open tab. Planned steps are refused too. Reading is allowed, and `browser_open` can still open a new tab on an allowed page.

Turn it on in the popup (the mode picker next to each Claude session, or **Settings > New Claude sessions start in**), or ask the agent to guide you (`browser_plan action=mode mode=guided`). **Only you can turn it off**, in the popup.

The agent finds the element by a ref from a snapshot, by its text, by a CSS selector, or by a **JS path** as DevTools "Copy JS path" gives it (`document.querySelector("one-app").shadowRoot.querySelector("#q")`). A JS path is only looked up, never run: anything other than element lookups is refused.

```text
browser_plan action=mode mode=guided reason="walk me through creating a permission set"
browser_highlight text="Setup" role=["button"] step="1" title="Click the gear, then Setup" reason="Permission sets are in Setup." waitMs=120000
  -> {"user": "clicked", "url": ".../lightning/setup/SetupOneHome/home"}
browser_highlight selector="input[placeholder='Quick Find']" step="2" title="Search for Permission Sets" reason="Quick Find jumps to the page." paste="Permission Sets" waitMs=120000
  -> {"user": "pasted"}
```

The answers: `clicked`, `pasted`, `entered`, `typed`, `changed` (the step is done: go on), `navigated`, `gone` (read the page again), `stopped` (stop and ask), `waiting` (no answer yet: `action=wait` waits again).

## Free walk (other sites, no brief)

**Free walk** lets the agent work on sites outside Salesforce: a docs site, an internal tool, a test page.

- **Only you turn it on**, in the popup: the mode picker next to the Claude session (Control tab), or **Settings > New Claude sessions start in** for every new session. It stays on until you switch it off. The agent can't turn it on.
- **Outside Salesforce** the agent works as in SF mode, with **no brief**. Delete-type clicks (Delete, Merge, mass updates…) still wait for your **Approve** in the popup.
- **The site lists still apply.** Add the sites you want in the popup's **Sites** tab: the default lists allow only Salesforce record and app pages.
- **Salesforce pages keep every usual rule**: a brief before writes, production read-only, approvals, and staying in the brief's org.
- Password fields and logins stay refused everywhere.

## Test evidence dashboard

`browser_steps` saves an annotated screenshot after each step into `evidence/<project>/<run>/<case>/`. Without a project and run name, the org and the target of the brief are used. Single actions under a write brief are saved too, without pass/fail. It marks the element acted on, errors in red and toasts in green. Claude gets back only the file path, not the image.

To view the evidence, click **Dashboard** in the extension popup, ask Claude to start it, or run `node dashboard/server.js` and open http://127.0.0.1:17380. It opens on the recent runs, grouped by org, with pass/fail, search and filters. A run lists its steps beside one large screenshot; a failed step says what was expected and what came instead. The records it created are linked. **Newer** and **Older** go from run to run; the arrow keys go through the steps. A reviewer can mark a case passed, failed, blocked or retest, with a comment. **Plans** lists each plan's versions, cases and runs; a plan run shows every planned case, each step's expected result, and what changed since the previous run.

**Settings** (the icon at the top right) deletes runs and plans: the ones you choose, old runs, or all. They go to a trash first, where you can restore them until you empty it.

---

[← Back to the README](../README.md)

**Results.** When the agent ends its session it saves one row per check (pass, fail or not checked, and what was seen). A run opens on that table.

**Performance** (`#/performance`) shows how your setup performs: a verdict per area (page speed, clicks, agent, reliability and more), where the time goes (agent, Salesforce, the bridge making sure pages are ready, screenshots, the bridge working), calls and time per test, page speed per org, problems and what to do, tools and recent sessions. It is made from the action log every tool writes itself (`BROWSER_BRIDGE_ACTION_LOG`); it stays on your computer and costs the agent nothing. **Report to the developer** on that page saves an anonymous report to send yourself; `#/reports` opens reports you received.
