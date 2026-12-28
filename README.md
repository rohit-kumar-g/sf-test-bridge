<p align="center">
  <img src="docs/images/hero.png" alt="SF Test Bridge: your AI agent tests Salesforce and other web apps in your own browser, with your login" width="100%">
</p>

<h1 align="center">SF Test Bridge</h1>

<p align="center">
  <b>Your AI agent tests Salesforce and other web apps in your own browser, with your login.</b><br>
  Expert in Salesforce, and works on any other site you allow. For Chrome and Edge.<br>
  Works with Claude Code, GitHub Copilot in VS Code, or any agent that supports MCP.
</p>

<p align="center">
  <a href="https://github.com/rohit-kumar-g/sf-test-bridge/actions/workflows/ci.yml"><img alt="CI" src="https://github.com/rohit-kumar-g/sf-test-bridge/actions/workflows/ci.yml/badge.svg"></a>
  <a href="https://www.npmjs.com/package/sf-test-bridge"><img alt="npm" src="https://img.shields.io/npm/v/sf-test-bridge"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue.svg"></a>
  <img alt="Node.js 20+" src="https://img.shields.io/badge/node-%3E%3D20-339933">
  <img alt="Chrome / Edge 120+" src="https://img.shields.io/badge/chrome%20%7C%20edge-120%2B-4285F4">
  <img alt="MCP server" src="https://img.shields.io/badge/MCP-server-8A2BE2">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#features">Features</a> ·
  <a href="#how-it-works">How it works</a> ·
  <a href="docs/safety.md">Safety</a> ·
  <a href="#documentation">Docs</a> ·
  <a href="CHANGELOG.md">Changelog</a>
</p>

---

## Why

AI coding agents are good at writing code, but checking the result means clicking through the app. Embedded and automated browsers break on SSO and MFA logins, and handing an agent your password is not an option.

SF Test Bridge connects your AI agent (Claude Code, GitHub Copilot in VS Code, or any MCP client) to **the browser you already use**. The agent opens its own tabs next to yours, reads pages as text, fills fields by their label and runs whole test cases, all inside your existing session. It never logs in and never sees a password.

It's built for the **developer's inner loop**: build something, then have the agent check that it works.

- **Salesforce is its specialty.** It understands Lightning forms, record actions, related lists and the Path, and explains what your automation changed.
- **Other web apps work too:** an internal tool, a website, an app on `localhost`. You allow the site and switch on Free walk ([how](#test-other-web-apps)).

## Features

| | |
|---|---|
| **Your real browser** | Works in your own Chrome or Edge profile: SSO, MFA and every org you're logged into. The agent gets its own window and tab group, so your tabs stay yours. |
| **Any web app you allow** | Open, read, click, fill forms and run test cases with expected results on other sites too, in [Free walk](docs/tools.md#free-walk-other-sites-no-brief). |
| **Lightning-aware actions** | Reads pages as text (shadow DOM and iframes included), fills fields by label (picklists, lookups, dates, multi-selects), clicks record actions, moves the Path. |
| **Test cases in one call** | `browser_steps` runs a whole test case with expected results and returns PASS/FAIL per step, plus annotated screenshots as evidence and a review dashboard. |
| **Plan mode for rechecks** | Save the cases that passed as a plan, then re-run them exactly as saved after your next change. Each run says what is newly failing, fixed or flaky. Switch it on from the extension, or let the agent switch it on for a regression. |
| **Guided mode: you click, Claude points** | The agent highlights where to click on the page, with an arrow, what to do and why, and text to copy or **Paste & search**. You do every click; anything the agent tries itself is refused. Works in Setup too. |
| **What changed, and why** | From Salesforce debug logs: each field's before → after and what set it (a flow element, an Apex line, a workflow rule or your input), with a timeline and a shareable `trace.md`. |
| **Capture any change** | Catch the logs of an API call, an integration, a scheduled flow or a colleague's edit. Add logging for **any user**: integration and API-only users, Automated Process, guest and portal users. |
| **Verify your deployment** | `sf_verify_change` reads your git diff and checks each change in the real org: deployed, matches the source, on the layout, and shows on the form. |
| **Safe by design** | Production is read-only for agents, destructive actions need your click, agents must follow your rules and agree a brief before changing data, and site lists limit where the agent can act. |
| **Local only** | Everything runs on your machine over `127.0.0.1`. Logs and evidence never leave it. |

<p align="center">
  <img src="docs/images/steps.png" alt="One test case in one call: steps with expected results, PASS per step" width="49%">
  <img src="docs/images/change-trace.png" alt="What changed and why: field before and after, and the flow or Apex line that set it" width="49%">
</p>

## How it works

```mermaid
flowchart LR
  A["Your AI agent<br/>Claude Code, Copilot, any MCP client"] -- stdio --> B["MCP server + hub<br/>Node.js, on your machine"]
  B -- "ws://127.0.0.1" --> C["Browser extension<br/>Chrome / Edge"]
  C --> D["Your tabs: Salesforce, other web apps<br/>your login, your SSO"]
  B -. "your own sf CLI login<br/>(optional, debug logs)" .-> E[("Salesforce<br/>debug logs")]
```

- The **extension** acts only on tabs the agent opened or tabs you share, using Chrome's debugger API so clicks and typing behave like a real user's.
- The **MCP server** gives the agent its tools, enforces the safety rules, and runs a small hub so several agent sessions can share one browser, each in its own lane.
- **Debug logs** are optional and read through your own Salesforce CLI login. The browser session is never used for that.

## Quick start

**Requirements:** [Node.js](https://nodejs.org) 20+, Chrome or Edge 120+, and an AI agent that supports MCP: [Claude Code](https://claude.com/claude-code), GitHub Copilot in VS Code, or another MCP client.

**1. Get the browser extension**

```bash
npx -y sf-test-bridge extension
```

It copies the extension to `~/.sf-test-bridge/extension` and prints the folder. Open `chrome://extensions` (or `edge://extensions`), turn on **Developer mode**, click **Load unpacked** and choose that folder. Its ID is always `kokfnnhacmipalbbndbpnbhpfhilopef`; the MCP server accepts only that ID.

**2. Add the MCP server to your AI agent.** For Claude Code, once for all your projects:

```bash
# macOS / Linux
claude mcp add --scope user browser -- npx -y sf-test-bridge

# Windows
claude mcp add --scope user browser -- cmd /c npx -y sf-test-bridge
```

For GitHub Copilot in VS Code, add it to `.vscode/mcp.json` (or your user MCP settings):

```json
{ "servers": { "browser": { "type": "stdio", "command": "npx", "args": ["-y", "sf-test-bridge"] } } }
```

Other MCP clients take the same command: `{ "mcpServers": { "browser": { "command": "npx", "args": ["-y", "sf-test-bridge"] } } }`.

**3. Restart your agent and check.** The extension's toolbar icon shows **on** when it's connected. Ask the agent to *"run browser_doctor"*: it checks the setup and says what to fix.

**4. Log in to Salesforce yourself** in that browser, then ask your agent something like:

> Open my org, create an Account named Test Co, and check that it saved.

### Test other web apps

A new install allows only Salesforce pages. For any other site:

1. In the extension popup, open **Sites**, add the site under **Allow** (for example `localhost` or `app.example.com`) and click **Save**.
2. On the **Control** tab, switch the session to **Free walk**. To start every new session that way, use **Settings → New Claude sessions start in**.
3. Ask your agent, for example: *"Open http://localhost:3000, fill in the sign-up form and check that it shows a welcome message."*

Log in to the site yourself first if it needs a login. Deployment checks, org setup, debug logs and change traces are for Salesforce only.

### Optional: debug logs

Log the Salesforce CLI into your org (`sf org login web`), then use **Debug logs → Set up…** in the extension popup. See [Debug logs](docs/debug-logs.md).

**Updating.** `npx -y` always runs the latest version of the server. When it changes, run `npx -y sf-test-bridge extension` again and reload the extension on `chrome://extensions`; `browser_doctor` tells you when the two do not fit together. The extension has its own version number.

<details>
<summary><b>Install from source instead</b> (to change the code, or without npm)</summary>

```bash
git clone https://github.com/rohit-kumar-g/sf-test-bridge.git
cd sf-test-bridge/mcp-server
npm install
```

Load the `extension/` folder with **Load unpacked**, and register the server with its full path:

```bash
claude mcp add --scope user browser -- node /path/to/sf-test-bridge/mcp-server/src/index.js
```

Inside the repository, `.mcp.json` (Claude Code) and `.vscode/mcp.json` (VS Code) already register it. To update: `git pull`, reload the extension, restart your agent.
</details>

### Example: one test case in one call

```json
{"steps": [
  {"action": "navigate", "url": "https://yourdomain.lightning.force.com/lightning/o/Account/new"},
  {"action": "fill", "fields": [{"label": "Account Name", "value": "Test Co"}], "submit": "Save", "expect": {"toast": "was created"}},
  {"action": "get_text", "expect": {"text": "Test Co"}}
]}
```

## Safety at a glance

- **No credentials, ever.** The bridge never logs in, never types into password fields and blocks cookie access. It only works inside sessions you opened.
- **Your rules first.** Every agent session must read your instructions (one set for all modes plus one per mode, with your additions in `~/.sf-test-bridge/instructions/`) before any browser tool works, and agree a **brief** with you before changing data.
- **Production is read-only** for agents until you allow writes for a set time. **Delete, Merge, Convert, Change Owner and mass updates** wait for your click in the popup, in any org.
- **Allowed and blocked sites.** By default the agent works on record, list and app pages; Setup, builders and developer tools are blocked.
- **Guided mode** refuses every click, keystroke and choice by the agent; only you can turn it off.
- **Free walk** (only you turn it on) lets the agent work on other sites you allow, without a brief; Salesforce keeps every rule.
- **Pause** in the popup stops everything at once.

Full details: [Safety, privacy and allowed sites](docs/safety.md).

## Share it with your team

Each person installs it on their own machine (steps above); nobody shares logins.

- **Same rules for every agent.** Keep an instructions folder in a team repo and point everyone at it: `claude mcp add --scope user -e BROWSER_BRIDGE_INSTRUCTIONS=/path/to/team/instructions browser -- npx -y sf-test-bridge`
- **Central settings.** IT can set the site lists, block production writes and turn off setup reading through Chrome policy ([`extension/managed_schema.json`](extension/managed_schema.json)).
- **Never share** `evidence/`, `logs/` or the debug log cache: they can contain customer data from the org.
- **Updating:** `npx -y sf-test-bridge extension` again and reload the extension (from source: `git pull`, reload, restart your agent). `browser_doctor` warns when the extension and server do not fit together.

## Documentation

| Guide | What's in it |
|---|---|
| [Tools and test evidence](docs/tools.md) | Every tool, test cases in one call, the evidence dashboard |
| [Safety, privacy and allowed sites](docs/safety.md) | Agent instructions and briefs, production and destructive actions, site lists, logs |
| [Debug logs, change trace and capture](docs/debug-logs.md) | Root cause of failures, what changed and why, capturing any user's changes |
| [Checking your changes against the org](docs/org-checks.md) | `sf_verify_change`, reading an object's setup |
| [Configuration, sessions and the command line](docs/configuration.md) | Environment variables, several agent sessions, the CLI |

## Limits

- Chromium browsers only (Chrome, Edge; Brave should work). Firefox and Safari are not supported.
- `browser_evaluate` runs in the top frame only; reading, clicking and typing work in every frame.
- `browser_upload` can't reach file inputs inside cross-origin iframes.
- A screenshot of an allowed page still shows the pixels of a blocked iframe inside it.
- Developed and tested mainly on Windows; plain Node.js, and CI runs on Linux and Windows.

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the setup, the tests and the project layout. Please report security issues privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)

SF Test Bridge is an independent open-source project. It is not affiliated with, endorsed or sponsored by Salesforce, Inc. or Anthropic. Salesforce and Lightning are trademarks of Salesforce, Inc.; Claude is a trademark of Anthropic.
