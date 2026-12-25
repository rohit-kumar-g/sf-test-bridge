// The agent charter: the instructions every AI agent session must read
// (browser_guide) before it can use the browser tools. One shared file plus one
// per mode:
//   src/instructions/<name>.md          the defaults, updated with the product
//   ~/.sf-test-bridge/instructions/     the user's own text, same file names:
//                                       added after the default, or replacing it
//                                       when its first line is "replace"
// A charter.md the user edited (or a team file in BROWSER_BRIDGE_CHARTER) still
// works: it takes the place of all the defaults.
// Sessions remember the hash of what they read per mode; when the text or the
// mode changes, the next tool call asks them to read it again.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { STATE_DIR } from './hub.js';

export const CHARTER_FILE = process.env.BROWSER_BRIDGE_CHARTER || path.join(STATE_DIR, 'charter.md');
export const USER_DIR = process.env.BROWSER_BRIDGE_INSTRUCTIONS || path.join(path.dirname(CHARTER_FILE), 'instructions');
export const DEFAULT_DIR = fileURLToPath(new URL('./instructions/', import.meta.url));

// Mode id -> its instructions file. "explore" is shown to users as SF mode.
export const MODE_FILES = { explore: 'sf', plan: 'plan', guided: 'guided', free: 'free' };
export const NAMES = ['core', ...Object.values(MODE_FILES)];
const MODE_LABELS = { explore: 'SF', plan: 'plan', guided: 'guided', free: 'free walk' };

// charter.md defaults shipped up to 0.6.0: an unedited copy is not the user's text.
const OLD_DEFAULTS = new Set(['7c82b86109442372', 'b995f520ef4dcdea', 'f039182ccbead19f', '76949d6a0b3f8bb1']);

const norm = (t) => String(t).replace(/\r\n/g, '\n').trim();
const hash = (t) => crypto.createHash('sha256').update(norm(t)).digest('hex').slice(0, 16);
const read = (f) => { try { return norm(fs.readFileSync(f, 'utf8')); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } };
const userFile = (name) => path.join(USER_DIR, `${name}.md`);

export function defaultText(name) {
  return read(path.join(DEFAULT_DIR, `${name}.md`));
}

const stub = (name) => `<!--
Your own instructions for ${name === 'core' ? 'every mode' : `${name} mode`}. Write them below this comment.
They are added after the default text and win where the two disagree.
To replace the default instead, make "replace" the first line below this comment.
Comments are not sent to the agent. The default: ${path.join(DEFAULT_DIR, `${name}.md`)}
-->
`;

// Create the user's folder with one empty file per mode, so it is easy to find.
export function ensureCharter() {
  fs.mkdirSync(USER_DIR, { recursive: true });
  for (const name of NAMES) {
    try { fs.writeFileSync(userFile(name), stub(name), { flag: 'wx' }); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  }
  return USER_DIR;
}

// The user's text for one file: { text, replace }, or null if there is none.
function ownText(name) {
  let text = read(userFile(name)).replace(/<!--[\s\S]*?-->/g, '').trim();
  const replace = /^replace[ \t]*(\n|$)/i.test(text);
  if (replace) text = text.replace(/^.*\n?/, '').trim();
  return text ? { text, replace } : null;
}

function legacyText() {
  const text = read(CHARTER_FILE);
  return text && !OLD_DEFAULTS.has(hash(text)) ? text : null;
}

function part(name, base) {
  const own = ownText(name);
  if (!own) return base;
  if (own.replace) return own.text;
  return [base, `## Added by the user (${name}.md): this wins over the text above\n\n${own.text}`].filter(Boolean).join('\n\n');
}

// The instructions for one mode: { text, hash, customised, file, edited, mode }.
export function loadCharter(mode = 'explore') {
  ensureCharter();
  const id = MODE_FILES[mode] ? mode : 'explore';
  const names = ['core', MODE_FILES[id]];
  const legacy = legacyText();
  const text = [
    ...(legacy ? [legacy] : []),
    ...names.map((n) => part(n, legacy ? '' : defaultText(n))),
  ].filter(Boolean).join('\n\n---\n\n');
  const changed = [...(legacy ? [CHARTER_FILE] : []), ...NAMES.filter(ownText).map(userFile)];
  const edited = changed.length ? new Date(Math.max(...changed.map((f) => fs.statSync(f).mtimeMs))).toISOString() : null;
  return { text, hash: hash(text), customised: changed.length > 0, file: legacy ? CHARTER_FILE : USER_DIR, edited, mode: id };
}

// Set the user's text aside (kept as .bak files) and go back to the defaults.
export function resetCharter() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backups = [...(legacyText() ? [CHARTER_FILE] : []), ...NAMES.filter(ownText).map(userFile)].map((f) => {
    const to = `${f}.${stamp}.bak`;
    fs.renameSync(f, to);
    return to;
  });
  return { ...loadCharter(), backups };
}

// What differs from the defaults: the user's own lines, file by file.
export function charterDiff() {
  ensureCharter();
  const out = [];
  const legacy = legacyText();
  if (legacy) {
    const shipped = new Set(NAMES.flatMap((n) => defaultText(n).split('\n')));
    out.push(`${CHARTER_FILE} is used in place of the defaults. Lines that no default file has:`,
      ...legacy.split('\n').filter((l) => l.trim() && !shipped.has(l)).map((l) => `+ ${l}`));
  }
  for (const name of NAMES) {
    const own = ownText(name);
    if (own) out.push(`${name}.md (${own.replace ? 'replaces the default' : 'added to the default'}):`, ...own.text.split('\n').map((l) => `+ ${l}`));
  }
  return out.length ? out.join('\n') : '(no differences: the instructions are the default)';
}

// Tools an agent may call before reading the charter.
export const GATE_FREE = new Set(['browser_guide', 'browser_tool_help', 'browser_status', 'browser_end_session', 'browser_doctor']);

// The per-session gate. seen: Map of mode -> hash this session read.
// mode: the session's mode now. Returns null when the tool may run, or the refusal text.
export function gate(toolName, seen, mode) {
  if (GATE_FREE.has(toolName)) return null;
  if (!seen.size) return 'Read the SF Test Bridge instructions first: call browser_guide (once per session). Browser tools stay refused until then.';
  const current = loadCharter(mode);
  if (!seen.has(current.mode)) return `This session is now in ${MODE_LABELS[current.mode]} mode: call browser_guide to read its instructions, then continue.`;
  if (seen.get(current.mode) !== current.hash) return 'The SF Test Bridge instructions changed since you read them: call browser_guide again, then continue.';
  return null;
}
