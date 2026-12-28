# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Versions here are those of the npm package (the MCP server); since 0.7.2 the extension has its own version number.

## [Unreleased]

## [0.7.2] - 2026-12-29

### Added
- The server accepts the extension from Microsoft Edge Add-ons, next to the one from npm.
- Privacy policy of the extension (`PRIVACY.md`).

### Changed
- **The extension has its own version number, starting at 0.1.0** (same code as 0.7.1). The server works with every 0.1.x, so a server update no longer asks for a new extension.
- New store name and descriptions: Salesforce first, other web apps too.

## [0.7.1] - 2026-12-26

### Security
- `ws` updated to 8.23.4: older versions can run out of memory when flooded with pings (GHSA-37g9-w4hg-h9qr).

## [0.7.0] - 2026-12-26

### Changed
- **Faster steps:** a save, Next or Finish returns as soon as its outcome is known (before, the page had to settle first). A page load in `browser_steps` ends when what the next step needs is there. Typed text, action modals and fields on a closed Details tab no longer wait for the network. In the timing run a flow with two screens went from 27 s to 14 s.
- **Fewer calls:** the first `navigate` of `browser_steps` opens the tab; `browser_steps` carries its own example, so no help call is needed; `browser_plan action=from_run plan=<id> lock=true` turns this session's passed cases into a locked plan in one call.
- **Plans made from a run can be repeated:** they open the page the run started on, give created records a new name each run (`{{run}}`) and use the new record's Id in later steps. Saving a plan names existing plans that test much the same.
- **Evidence files itself:** without a project or run name it goes under the brief's org, in a run named after what is tested. `browser_end_session` marks the run finished and returns its folder.
- Shorter agent instructions; tests cap the size of the guide and of the tool list.
- **Dashboard:** opens on the recent runs, grouped by org, with pass/fail, search and filters. A run starts with a summary in plain words (what was checked, records created with links, what had no expected result), and screenshots are large enough to read.
- **Dashboard, a run:** the steps are listed by name beside one large screenshot, and a step fits the window without scrolling. A failed step says what was expected and what came instead, in plain words. Newer / Older go from run to run and keep the list's filter; Back returns to the same place in the list. Keys: left / right for steps, Shift + left / right for runs. Swiping on a touchpad over the screenshot goes through the pictures and on to the next step; pointing at a small picture shows it large. Pointing at a small picture shows it large, and a touchpad swipe over the large one goes through the pictures and on to the next step.
- **Dashboard settings** (icon at the top right): delete chosen runs or plans, those older than 7, 30 or 90 days, or all of them. Deleted items go to a trash (`.trash` in the evidence and plans folders) and can be restored until it is emptied; a run still being written is kept. Also a light or dark theme. Only you can delete: there is no tool for the agent.
- **Results saved with the run:** `browser_end_session` takes the agent's result table (`results`: check, pass / fail / not checked, what was seen). The dashboard shows it first, failures on top, and the run's status comes from it. An agent that forgets the table is asked for it once.
- **Faster clicks:** after a click, key or field the bridge now waits for the requests that action caused and for the page to stop changing (an observer in the page tells), instead of for the whole network to go quiet. About 40% less time over ten kinds of clicks; small ones take a third.
- **Faster page opening:** a page counts as open when the requests it made are answered and it stopped changing; endless loading images, live streams, polling and trackers no longer hold it up. The same in all four modes and on any site. How much it saves depends on the org: 6% to 20% in our tests.
- A message box with only text is recognised as ready at once (was 4 seconds).
- **Performance page** in the dashboard: what stands out in plain words, a verdict per area, where the time goes (agent, Salesforce, the bridge's own waiting, screenshots, the bridge working), calls and time per test, page speed per org, problems with what to do, tools and recent sessions. Made from the log the tools write themselves; the agent does nothing for it.
- **Report to the developer** (Performance page): a report without org names, records, values or texts, shown in full before you save it. Nothing is sent by itself. Received reports can be opened and compared at `#/reports`.
- **Clearer steps for single actions:** each is its own step, named after what was clicked, with what the page showed; dropdown values that were read are kept.
- **Dashboard home:** a small screenshot per run (the failure, if there is one), runs grouped by today, yesterday, last 7 days and month, and repeats of the same test folded into one row with the results of the earlier runs. New runs appear by themselves.
- **Dashboard, runs of a plan:** a plan lists its runs; a run shows one test step at a time (previous / next), with the tool calls of that step below each other. Calls are grouped into steps automatically (a step ends at a check, a save or a failure), for old runs too; `stepTitle` optionally names one.
- **Slow saves and flows are no longer failures:** while a spinner is visible or a request is running, the extension keeps waiting while the save request is unanswered or a spinner is on screen, and returns as soon as Salesforce finishes. A save the server refuses is reported at once. A spinner with no network activity for 60 s, or 180 s in all, fails as unresponsive and is not retried. Nothing for the agent to set.
- **Faster waits:** telemetry pings no longer keep the page counting as busy. `browser_snapshot` returns at most 20,000 characters by default (was 40,000).
- **Easier for new agents:** `browser_steps` help has the parameters of each action and an example; SF mode says which tool to use when.
- **Lower token use:** the tool list carries one short line per tool and bare parameters (descriptions are in `tools.json`; `browser_tool_help` gives the full text when needed, and `browser_steps`, `browser_plan` and `browser_highlight` return it on their first call instead of running), compact JSON results, and the session mode is only looked up before tools that act.
- Agent instructions are split into a shared `core` file and one file per mode (`sf`, `plan`, `guided`, `free`). The agent gets only its mode's rules and reads again when the mode changes. Your own text goes in `~/.sf-test-bridge/instructions/` and is added to the default (or replaces it), so upgrades reach you. An edited `charter.md` keeps working.
- **Explore** mode is now called **SF mode** (its id in `browser_plan` is still `explore`).

### Fixed
- **A short toast is no longer missed after a save:** it is watched for from the click on. The server's answer to the save is read too: the result names the saved record and its Id, and a toast that was not seen is reported together with that confirmation.
- `browser_get_text` with `scope: "modal"` or `"header"` reads only that part. A parameter a tool does not have is named in the result instead of being ignored silently.
- A radio group with one option accepts `true`.
- `browser_options` reads several dropdowns in one call (`labels`), never returns the values of another dropdown that was left open, and closes the dropdown again.
- `browser_options` no longer returns the "Available" list of a two-sided multi-select for another field.
- Closing a tab, or ending a session, no longer hangs for a minute when a form has unsaved text. In guided mode such a tab stays open.
- The agent is told to open New forms with the New button: the direct address can show a different form than users get.
- `browser_fill` with a `submit` and no fields clicks the button, to test a required field left empty.
- `browser_plan action=from_run` finds this session's run under any project name, names the plan after its title when no id is given, and says what to do when the plan is already locked.
- **Another extension's frame no longer cuts the debugger off:** Chrome and Edge refuse the debugger while such a frame is on the page, which broke screenshots, console, network capture, server-reply and stall detection. The frame is now removed from that one controlled tab (a reload brings it back), and the result and `browser_doctor` say which extension it was. Not on login pages or in guided mode.
- **Screen flow field errors** ("Please enter some valid input") are now reported; before, the click saw none and waited until it gave up.
- **Flow screens:** moving to the next screen is now seen; before, it was reported as "still open" after 18 s, because every screen has the same modal title.
- **Page opens are faster:** Lightning's probe of the Setup domain is often never answered, so every open and navigation waited out the 8 s network limit. It no longer counts as page activity.
- A new Claude window is widened to at least 1280px. In your own window nothing is resized; `browser_open` says when it is too narrow.
- `browser_steps` before a tab is open no longer leaves an empty, failed evidence case.
- **Evidence without `browser_steps`:** under a write brief, single clicks, fills and record actions are saved with a screenshot in a "Single actions" run. No expected results, so no pass/fail. `BROWSER_BRIDGE_EVIDENCE=off` turns it off.

### Added
- **Guided steps are saved, with a picture:** each highlight is photographed as you see it (ring, arrow, card), and the element can be used only once the picture is on disk (a fraction of a second). If it can't be saved, the highlight is removed and the agent is told. The new **Guided** page of the dashboard shows each step with why it was shown and what you did. With `BROWSER_BRIDGE_EVIDENCE=off` nothing is saved and nothing waits.
- The action log has the duration of every call (`ms`) and, for page commands, where the time went (`phases`).
- `browser_hard_reload`: clears the cached files, Cache Storage and service workers of the tab's domain (only that origin), then reloads bypassing the cache. It also clears IndexedDB, where Lightning keeps component data. Cookies and local storage are kept, so you stay logged in. The extension now asks for the `browsingData` permission.
- **Free walk** mode, for work on sites outside Salesforce. Only you turn it on, in the popup (the mode picker next to a session, or Settings for new sessions); it stays on until you turn it off, and the agent cannot turn it on. Outside Salesforce the agent works as in explore mode with no brief; destructive clicks still wait for your approval. The site lists still apply. Salesforce pages keep every rule (brief, production read-only, approvals, the brief's org).

## [0.6.0] - 2026-12-14

### Added
- **Guided mode**: you do every click, the agent shows you where. On the page itself the agent highlights the element, draws an arrow from a card that says what to do and why, and offers text to type or search with **Copy** and **Paste & search**. You just do the step: the extension sees it (a click on the element, Enter or Space, typing the text from the card, a changed value, Paste & search) and tells the agent, with no button to press. **Stop** ends the guidance. The answers: `clicked`, `pasted`, `entered`, `typed`, `changed`, `stopped`, `navigated`, `gone`.
  - Every command that acts on the page is refused in guided mode, even ones that look harmless: an allow list of reading commands decides, and planned steps get no exception.
  - Only you can turn guided mode off (in the popup). An agent can turn it on; ending its session does not end it.
  - The site lists don't apply to reading and highlighting in the session's tabs, so the agent can guide you through Setup. Lists set by your organization's policy still apply.
  - The card's buttons respond only to real clicks, and Paste & search pastes only the text shown on the card, never into a password field.
- `browser_highlight`: show, wait for the user's answer, clear. Works in every mode.
- **JS paths** as targets (`jsPath`), as DevTools "Copy JS path" gives them. Only element lookups are accepted; the path is parsed, never run.
- Popup: each Claude session has a mode picker (Explore, Plan, Guided); new sessions can start in guided mode.

## [0.5.0] - 2026-12-03

### Added
- **Plans and plan mode**, for rechecks and regressions. A plan is a set of fixed test cases, saved once (written by the agent, or promoted from the passed steps of an earlier run with `browser_plan action=from_run`) and locked as a version. `browser_plan action=run` runs every case exactly as saved and compares each case with the last run that ran it: newly failing, fixed, still failing, flaky.
  - Fresh test data each run: `{{run}}`, `{{stamp}}`, `{{today+N}}` in step text; `save: "opp"` keeps the Id of the record a step created, for `{{opp}}` / `{{opp.url}}` later; `cleanup` steps always run after the case.
  - A step whose command could not act (element not found, timeout) is retried once; a wrong result is never retried.
  - Every planned case is listed in the run from the start, in a folder named after its caseId; cases not run show as untested.
  - Each case needs at least one checked result (`expect`), so "passed" never means only "the clicks worked".
- **Plan mode** per Claude session: only planned steps can act on the page; reading stays allowed. Switch it in the extension popup (the button next to each session), set the mode of new sessions in Settings, or let the agent switch it with `browser_plan action=mode`.
- **Dashboard** button in the extension popup: starts the evidence dashboard if needed and opens it.
- Dashboard: a **Plans** page (versions, cases, steps, runs), plan badges, each step's expected result, and what changed since the previous run.

### Fixed
- Evidence runs no longer lose or duplicate cases when several windows or agents write to the same run at once ([#6](https://github.com/rohit-kumar-g/sf-test-bridge/issues/6)): every update of `run.json` and `case.json` holds a lock file. A reviewer's result saved in the dashboard while a test runs is kept.
- Run totals are worked out from the case files when read, instead of a stored copy that went stale.

## [0.4.0] - 2026-11-15

### Added
- **npm package.** `npx -y sf-test-bridge` runs the MCP server: `claude mcp add --scope user browser -- npx -y sf-test-bridge` (on Windows `cmd /c npx -y sf-test-bridge`). No clone or path needed.
- `npx -y sf-test-bridge extension` copies the browser extension to `~/.sf-test-bridge/extension` for **Load unpacked**, and says whether it was installed or updated.
- `npx -y sf-test-bridge <command>` runs the command line (`doctor`, `charter`, `debuglog setup`, …); `--help` and `--version`.

### Changed
- Installed from npm, evidence and the raw traffic log are kept in `~/.sf-test-bridge/` (the npm cache is cleared from time to time). Running from a git checkout keeps `evidence/` and `mcp-server/logs/`.
- `browser_doctor` says how to update the extension when it was installed from npm.
- The README's quick start uses npm; installing from source is still described.

### Fixed
- `sf_verify_change` found no changes when the project was opened through another path to the same folder: a Windows short (8.3) name, a junction, a symlink or a `subst` drive.

## [0.3.0] - 2026-11-15

### Added
- **Log a user** (Debug logs card): add debug logging for any active user, whatever their licence: integration and API-only users, Automated Process, Platform Integration User, site guests, portal users. Search by name, username or email; with no text, the users background work usually runs as. Added users show as chips, and **×** stops one.
- `.mcp.json` (Claude Code) and `.vscode/mcp.json` (VS Code) register the MCP server when you work inside this repository.
- Continuous integration on GitHub Actions (Linux and Windows, Node.js 20 and 22), contribution guide, security policy, code of conduct, and issue and pull request templates.

### Changed
- Renewing your own debug logging now renews the logging of the users you added, too.
- Adding a user from the popup turns your own logging on first when it's off.
- The README is now a short overview; the reference documentation lives in [`docs/`](docs/).

### Fixed
- Inactive users are refused with a clear message instead of getting a trace flag that never logs anything.

## [0.2.0] - 2026-11-15

### Added
- **Agent instructions and briefs:** every agent session reads your instructions first (`browser_guide`); anything that changes data needs a brief agreed with you (`browser_brief`); vague requests get numbered questions.
- **Org type and production rules:** production is read-only for agents unless you open a write window; destructive actions need your approval; `browser_doctor` checks the setup.
- `browser_org_info`: an object's fields, picklist values, layouts and record types, read with your own login and your consent per org.
- `sf_verify_change`: checks a local change against the org.
- **Debug logs** through your own Salesforce CLI, set up from the popup: root cause of a failed step.
- **Change trace:** what changed on a record and why (flow element, trigger or Apex line, workflow rule, the LWC that called the Apex).
- **Capture** (popup or Claude): the logs of any change, including API calls, scheduled flows, platform events, batch jobs and other users; instant search, Explain, Download, Send to Claude.

## [0.1.0] - 2026-11-09

### Added
- First public release: MCP server, Chrome/Edge extension and evidence dashboard. Claude reads pages as text, fills fields by label, runs test cases in one call and saves annotated screenshots as test evidence.

[0.7.1]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.6.0...v0.7.0
[0.6.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/rohit-kumar-g/sf-test-bridge/releases/tag/v0.1.0
