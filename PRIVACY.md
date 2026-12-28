# Privacy policy: SF Test Bridge browser extension

Last updated: 29 December 2026

SF Test Bridge is a browser extension that lets an AI agent that you run test Salesforce, and other websites you allow, in your own Microsoft Edge browser. This policy covers the extension and its free local server.

## In short

- The developer of this extension receives no data from you. There are no analytics, ads or trackers, and no developer servers.
- The extension sends page data only to the SF Test Bridge server on your own computer (`127.0.0.1`).
- That server passes results to the AI agent **you** connected. If your agent uses a cloud AI model, its provider receives that content under its own terms.

## What the extension handles

When your agent works on a tab it opened, or a tab you shared from the popup, the extension can read:

- page text, field labels and values, page addresses and titles
- screenshots of those pages
- console messages and network request details of those pages, when your agent asks for them
- if you allow it for an org, setup details such as fields and picklists

These pages can contain personal or customer information from your Salesforce org or the other sites you allow.

The extension does not log in for you, does not type into password fields, and blocks the browser's debugging commands for reading cookies. One optional command lets your agent run JavaScript in the page under test. Like the page's own scripts, that code can see what the page can see, including cookies the site leaves open to scripts. It is refused on pages with a password field. Requests it makes to your Salesforce org use the session you already opened in the browser.

## What is stored, and where

- **In the browser:** your settings (site lists, options, permissions you gave per org) and the state of the agent's tabs. Removing the extension deletes them.
- **On your computer, by the local server:** an action log, a raw traffic log and test evidence. The raw log and evidence can include page text, field values and screenshots. They are kept until you delete them.

## Sharing

The developer does not collect, sell or share your data. Data leaves your computer only through the websites you use, the AI agent you connect, or files you choose to share.

## Your controls

- **Allowed and blocked sites** limit where the agent can work.
- **Pause** in the popup stops everything. You can stop sharing a tab at any time.
- Reading an org's setup details needs your permission, and you can withdraw it.
- The action log can be turned off with `BROWSER_BRIDGE_ACTION_LOG=off` and automatic evidence with `BROWSER_BRIDGE_EVIDENCE=off`. You can delete the log and evidence folders at any time.
- Removing the extension ends its access to your browser.

See [Safety, privacy and allowed sites](docs/safety.md) for details.

## Changes and contact

Changes to this policy are published on this page with a new date. Questions: open an issue at <https://github.com/rohit-kumar-g/sf-test-bridge/issues>, without including org data. Report security problems privately, as described in [SECURITY.md](SECURITY.md).

This is an independent project, not affiliated with, endorsed or sponsored by Microsoft, Salesforce or Anthropic.
