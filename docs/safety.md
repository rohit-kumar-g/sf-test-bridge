# Safety, privacy and allowed sites

What the bridge will and will not do, the rules every AI agent must follow, and what stays on your machine.

## Safety

- Claude can act only on tabs **it opened**, or tabs **you share** from the extension popup ("Let Claude control this tab").
- **Pause** in the popup stops all commands at once.
- **Allowed sites** in the popup limit where Claude can act (see below).
- The bridge never types into password fields, never runs scripts on login pages, and blocks access to cookies.
- The MCP server listens on `127.0.0.1` only. Web pages cannot connect to it. Other local Claude sessions join with a token stored in `~/.sf-test-bridge/token`.
- While Claude controls a tab, Chrome shows a "started debugging this browser" bar. That is expected: the debugger API is what makes clicks and typing behave like a real user's.
- The extension asks for access to all sites so it can work with any org domain. It acts only on the tabs described above.

### Instructions for the AI agent, and briefs

Every AI agent session **must read your instructions once** before it can use the browser: until it calls `browser_guide`, every browser tool refuses. The instructions say why the tool is installed, the agent's role and responsibilities, what it must never do, and to **stop and ask numbered questions** when a request is too vague to test, instead of trying random things.

- **One file for all modes, one per mode.** `core` holds what always applies (purpose, role, what never to do, the brief); `sf`, `plan`, `guided` and `free` hold one mode each. The agent gets `core` and the file of the session's mode, and is asked to read again when the mode changes.
- **Add your own.** `~/.sf-test-bridge/instructions/` has an empty file with each of those names. What you write there is added after the default and wins where they disagree; with `replace` as its first line it replaces that default. Sessions are asked to read it again on their next tool call.
- **Upgrades reach you.** The defaults ship with the product and your files are never overwritten. `node mcp-server/src/cli.js charter diff` shows your changes; `charter reset` sets them aside as `.bak` files.
- **An older `charter.md`** that you edited still works: it takes the place of the defaults until you move your changes into the folder.
- These are instructions to the agent. The blocks (brief before writes, guided mode, site lists) are enforced in code and editing a file does not switch them off.
- **Editing them can't weaken the safety limits.** These are enforced in code whatever the text says: no logins or credential handling, the site lists, session lanes, and briefs.

**Briefs.** Anything that changes data or the page needs a **brief** agreed with you first, recorded with `browser_brief`: the org, what to test, what counts as working, and whether test data may be created or changed (`read-only` or `write`). Reading needs no brief.

- Changes covered: fill, typing (except into search boxes), select, key presses other than navigation keys, record actions such as Follow or Delete (Edit, New and Clone only open a form), Path moves, upload, evaluate, accepting a dialog other than "Leave site?", and clicking buttons such as Save, Next, Finish, Submit, Delete, Approve or Follow.
- With a brief, the session **stays in that org**: other orgs are refused.
- A write brief for an org whose address looks like **production** (no sandbox, developer or scratch part) is refused unless you explicitly allowed it.
- The popup's Control tab shows each session's brief ("may write", "read-only", "no brief").
- The CLI and the test suite are for people and are not gated.

In Claude Code, the `start-test` prompt (listed with the browser server's commands) starts a test the guided way: give what you know, and Claude asks only for what's missing.

`browser_doctor` (or `node mcp-server/src/cli.js doctor`) checks the setup and says what to fix:
- the extension is connected, and its version matches the MCP server,
- not paused,
- the site lists, and whether newer defaults exist,
- the window is wide enough for Lightning,
- your instructions file,
- the optional Salesforce CLI.

### Guided mode

In guided mode you make every click; the agent only reads and points (see [Guided mode](tools.md#guided-mode-you-click-claude-points)).

- **Nothing that acts on the page runs.** The extension checks an allow list of reading commands; everything else is refused, including commands added in later versions until they are reviewed. Plan steps are refused too.
- **Only you turn it off**, in the popup. An agent can turn it on, but not off, and ending its session doesn't end it.
- **The site lists don't apply** to reading and highlighting in the session's own tabs, because you decide every click: the agent can guide you through Setup, which is blocked by default. Lists set by your organization's policy still apply. Opening a tab to read follows the same rule.
- The card's buttons work only for real clicks (a page's own scripts can't press them). **Paste & search** pastes only the text shown on the card, and never into a password field.
- Each step is saved as a picture of the page in the evidence folder on your computer (off with `BROWSER_BRIDGE_EVIDENCE=off`). Like any screenshot, it shows what is on the page at that moment.
- Agent text is shown as plain text, in an overlay the page can't read or style.

### Free walk

Free walk lets the agent work on sites outside Salesforce without a brief (see [Free walk](tools.md#free-walk-other-sites-no-brief)).

- **Only you turn it on**, in the popup: per session, or as the mode new sessions start in (Settings). It stays on until you turn it off; the agent cannot turn it on.
- The **site lists still apply**, so the agent works only on the sites you add.
- On **Salesforce pages nothing changes**: brief, production read-only, approvals and the brief's org all still apply.
- **Destructive clicks** (Delete, Merge, mass updates…) still need your approval, on any site.

### Production orgs and destructive actions

- **Production is read-only for AI agents.** The org type comes from the address: sandbox, developer and scratch orgs have their own parts in the hostname, and anything else counts as production. You can correct it in the popup (Control tab, "Org type"). Any change an agent tries in a production org is refused until you allow writes there for 15, 30 or 60 minutes (Control tab). **Stop** ends the window early.
- **Destructive actions need your approval**, in any org: Delete, Mass Delete or Update, Change Owner, Merge and Convert.
  - The agent's call stops at once, and the toolbar icon shows a red **?**.
  - The popup shows the request with **Approve** and **Deny**.
  - An approval covers that action on that page for 2 minutes, including the confirm button. The agent then repeats the call.
- The popup shows the result of each action ("Approved.", "Not done: ..."), and each decision is recorded in the hub's traffic log.
- **Organization policy.** IT can set these through Chrome's policy for this extension (`extension/managed_schema.json`):
  - `allowList` / `blockList`, which replace the user's lists (shown locked in the popup),
  - `productionWrites: "never"`,
  - `orgSetupReading: false`.

## Allowed sites

These lists limit where the agent can act and read. In guided mode they don't apply to reading and highlighting (see above).

Open the extension popup and go to the **Sites** tab. It has an **Allow** and a **Block** list; put one pattern on each line. **Test an address** shows whether Claude could act on a given URL with the lists as typed, before you save them.

- **Allow:** Claude may act only on pages that match one of these. If the list is empty, every site is allowed.
- **Block:** Claude may never act on pages that match one of these, even if they also match the allow list.

| Pattern | Matches |
|---|---|
| `abc.my.salesforce.com` | every page on that host (not `abc.my.salesforce.com.other.com`) |
| `abc.my.salesforce.com/_ui/common/apex/debug` | pages whose path starts with that |
| `*.lightning.force.com` | every subdomain of `lightning.force.com` |
| `*/_ui/common/apex/debug` | that path on any host |
| `abc.my.salesforce.com/setup/*/Users` | `*` in the path matches anything |
| `/apexcsipage/` | a regular expression, tested on the full URL |

Matching ignores upper and lower case. Lines starting with `#` are comments.

**Default lists.** On first start the extension fills both lists with defaults that work for any org: production, sandboxes, and developer and scratch orgs. **Reset to defaults** in the popup puts them back. They are defined in `extension/sitepolicy.js`.

- **Allowed by default:** the pages a sales or service user works in:
  - record pages and related lists (`/lightning/r/`)
  - object home, list views and New record (`/lightning/o/`)
  - Home, Chatter and other standard pages (`/lightning/page/`)
  - custom tabs (`/lightning/n/`)
  - switching apps (`/lightning/app/`)
  - quick actions and component pages (`/lightning/action/`, `/lightning/cmp/`)
  - search
  - Visualforce pages shown inside Lightning
  - file previews
- **Blocked by default:** the Setup menu and admin and developer tools:
  - Setup, Object Manager, Data Cloud Setup and Salesforce Go (`/lightning/setup/` and the `*.salesforce-setup.com` domain)
  - Web Console, and the classic Developer Console
  - Agentforce Vibes
  - Flow Builder, Lightning App Builder, Experience Builder and Process Builder
  - Login As
  - `frontdoor.jsp`
  - raw API pages (`/services/`)

With the defaults, open a record, list or home URL directly (for example `https://yourdomain.lightning.force.com/lightning/o/Account/list`). The bare org address is not in the allow list.

How the lists are applied:

- A command on a tab that is on a page outside the allowed sites is refused before anything happens on the page.
- `browser_open` and `browser_navigate` check the target URL first.
- If an action takes the tab onto a blocked page (a link, a redirect, or a menu item such as **Edit Page**), its result is withheld. On that page Claude can only go back, navigate to an allowed URL, close the tab, or answer the page's "Leave site?" prompt. Any other dialog it can only cancel.
- Iframes are checked too. Claude cannot read or act inside an iframe from a site outside the lists.
- Only you can change the lists, from the popup. Claude can see them through `browser_status`, but it cannot change them.

## Logs and privacy

Everything stays on your machine. Nothing is sent anywhere except between the MCP server and the extension on `127.0.0.1`. Two logs are written by default:

| Log | Where | Contents |
|---|---|---|
| **Action log** | `~/.sf-test-bridge/actions.jsonl` | One line per tool call, with how long it took. Typed text and sensitive-looking fields are redacted |
| **Raw traffic log** | `mcp-server/logs/extension-raw-<date>.log` | Every message between the MCP server and the extension, **unredacted**: page text, field values and screenshots (as base64) from the pages Claude works on |

**Report to the developer.** Under **Performance** in the dashboard you can save a report about how the bridge performs for you. It has versions, the agent app and browser (known names only), times, counts (also of passed and failed checks), kinds of errors in the bridge's own words, and what you write in it; no org names or addresses, records, fields, values, page texts, briefs or user names. The page shows all of it first. Nothing is sent by itself: you save the file and decide who gets it. GitHub issues are public.

> **Note:** the raw traffic log and the evidence folder (`~/.sf-test-bridge/` when installed from npm, `mcp-server/logs/` and `evidence/` from source) can contain data from your org, such as customer records. Treat them as confidential, don't share or commit them (in a checkout both are in `.gitignore`), and delete old ones when you no longer need them. Use `BROWSER_BRIDGE_RAW_LOG_DIR` to move the raw log and `BROWSER_BRIDGE_ACTION_LOG` to move or turn off (`off`) the action log.

---

[← Back to the README](../README.md)
