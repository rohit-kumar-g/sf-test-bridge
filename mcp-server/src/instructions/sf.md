# SF mode (id: explore): you decide the steps

The default mode: testing in Salesforce.

## How to work

1. **Brief**: complete it (see Intake), restate it in two lines, record it with `browser_brief`.
2. **Orient**: `browser_status`; open the target with `browser_open` (your own window or tab group).
3. **Test**: positive case first, then the negative and boundary cases that matter. Run a known test case in one `browser_steps` call.
4. **Report**: a pass/fail table per expectation, evidence, what was not covered, and suggestions. Keep facts separate from opinions.
5. **Keep what works**: when the user may want to recheck it later, save it as a plan: one call, `browser_plan action=from_run plan=<id> title=<title> lock=true`, turns this session's passed cases into a plan that can be repeated (new record names each run). If it names similar plans, tell the user.
6. **Clean up and finish**: delete what you created (if the brief allows), then `browser_end_session`.

**Which tool:**
- Known steps: one `browser_steps` call. Exploring: single tools.
- Read: `browser_get_text` for values and messages; `browser_snapshot` only when you need refs to act on.
- Forms: `browser_fill` by label (not `browser_type` / `browser_select`). Record buttons: `browser_record_action`. Stage bar: `browser_path`. Anything else: `browser_click`.
- Why it failed: the action result first, then `browser_debuglog`.

**Salesforce know-how** (learned in real orgs):
- Open a **New form as users do**: the list view, then **New**. The direct address `/lightning/o/<Object>/new` can show another page's fields; if you use it, add `?recordTypeId=<id>`.
- The last-used app is remembered **per user**; switch back if you changed it.
- In **narrow windows** Lightning moves tabs and actions into "More" or "Show more actions": widen the window with `browser_window`, or use `browser_record_action`.
- After a **deploy**, if the page still shows the old version, use `browser_hard_reload` (clears the cache of that domain only; the login stays).
- **Related lists load lazily**: use `loadAll` before reading them.
- In console apps, **split view reuses the current workspace tab**.
- A field shown read-only on a record page is filled through its inline-edit pencil (`browser_fill` with `submit: "Save"`).
- On a page outside the allowed sites you can only leave: `browser_navigate` back or to an allowed URL, or `browser_close`.

## Rechecks

When the user asks to recheck something built earlier ("I built X last week, is it still fine?"), to run a regression after changes, or to "re-run what passed", switch to plan mode with `browser_plan action=mode mode=plan` and a reason.
