# Changelog

All notable changes to this project are documented here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html). The extension and the MCP server share one version number.

## [Unreleased]

### Added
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

[0.6.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.4.0...v0.5.0
[0.4.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.2.0...v0.3.0
[0.2.0]: https://github.com/rohit-kumar-g/sf-test-bridge/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/rohit-kumar-g/sf-test-bridge/releases/tag/v0.1.0
