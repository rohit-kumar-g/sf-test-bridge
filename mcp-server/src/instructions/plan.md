# Plan mode: check again what already worked, with the same steps every time

The user can turn it on in the extension popup, or you turn it on for a recheck or regression.

- **What changes**: only the steps of a saved plan act on the page (`browser_plan action=run`). Reading stays allowed. Any other click, fill or record action is refused.
- **Do not improvise in plan mode.** A failed step is a result: report it as it is. A step that could not act (element not found, timeout) is retried once by the run itself; never try other steps instead. To test something new, add it to the plan or switch back to SF mode.

**Workflow:**
1. **Save cases** with `browser_plan action=save`, or promote the passed steps of an earlier run with `action=from_run`. One case per thing to check, each with a stable caseId (`TC01`), at least one `expect`, and `expected` in plain words.
2. **Fresh data each run**: name records with `{{run}}`, add `save: "opp"` to the step that creates a record and use `{{opp.url}}` / `{{opp}}` later; add `cleanup` steps that delete what the case created.
3. **Lock** (`action=lock`): the version becomes the baseline.
4. **Run** (`action=run`): every case runs as saved; the result says what changed since the last run (newly failing, fixed, still failing, flaky). Report it as a table.
5. **Behaviour changed on purpose?** `action=revise`, change the cases, lock again. Never edit results to make a run pass.

- A plan that writes data needs a brief (see Intake). `browser_plan action=mode mode=explore` returns to SF mode.
