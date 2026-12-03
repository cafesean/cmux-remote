'use strict';
// p41 A11 — session title choice. A cmux tab title is the terminal's process title ("cswap", "zsh",
// "user@host:~/x"): it changes with the wrapper or Claude account and is not an identity. Priority:
//   0 user name (A16, sessions/names.js)   1 transcript custom-title   2 tmux session name (stable)   3 workspace title + short surface ref
//   4 tab.title, only when it is not a volatile process/shell/prompt title
// Non-agent terminals prefer the tab title (preferTab) so a plain `vim x` pane keeps its own title.
// One config object, no inline lists (LIMITS.md row: titleMax).
const TITLES = {
  titleMax: 120,
  volatileNames: ['cswap', 'claude', 'claude-code', 'node', 'nodejs', 'bun', 'deno', 'npx', 'tsx', 'uv', 'tmux', 'zsh', 'bash', 'sh', 'fish', 'dash', 'ksh', 'login'],
  volatilePatterns: [/^python[\d.]*$/i, /^\S+@\S+:.*$/, /^-?(zsh|bash|sh|fish)\b/i],
  attachCmdMax: 1024,          // HMX25-01: longest tab title parsed as a tmux attach command
  unnamedTmux: /^\d+$/,        // tmux's default session names (0, 1, ...) are not a name
};

function isVolatileTitle(t, cfg) {
  const c = cfg || TITLES;
  const s = String(t == null ? '' : t).trim();
  if (!s) return true;
  const word = s.split(/\s+/)[0].replace(/^.*[\\/]/, '').toLowerCase();
  if (c.volatileNames.includes(word)) return true;
  return c.volatilePatterns.some((re) => re.test(s) || re.test(word));
}

// HMX25-01: a terminal running `tmux [-S path | -L label] attach[-session] -t '=NAME'` shows that tmux
// session, and cmux titles such a tab with the raw command. -> {name, socket?, label?} | null (no -t: the
// session tmux would pick is unknown). Quotes are shell quotes; '=' (exact match) and a ':window.pane'
// suffix are not part of the name.
const ATTACH_VERBS = new Set(['attach', 'attach-session', 'a', 'at']);
function shellWords(s) {
  const out = [];
  const re = /'([^']*)'|"((?:[^"\\]|\\.)*)"|(\S+)/g;
  let m;
  let cur = null;
  let last = -1;
  while ((m = re.exec(s))) {
    const part = m[1] != null ? m[1] : m[2] != null ? m[2].replace(/\\(.)/g, '$1') : m[3];
    if (cur != null && m.index === last) cur += part; else { if (cur != null) out.push(cur); cur = part; }
    last = re.lastIndex;
  }
  if (cur != null) out.push(cur);
  return out;
}
function tmuxAttachTarget(cmd) {
  const s = String(cmd == null ? '' : cmd).trim();
  if (!s || s.length > TITLES.attachCmdMax) return null;
  const w = shellWords(s);
  if (!w.length || w[0].replace(/^.*[\\/]/, '') !== 'tmux') return null;
  let socket = null; let label = null; let i = 1;
  for (; i < w.length && w[i].startsWith('-'); i++) {
    if (w[i] === '-S') socket = w[++i] || null;
    else if (w[i] === '-L') label = w[++i] || null;
    else if (w[i] === '-f' || w[i] === '-c' || w[i] === '-T') i++;   // options that take a value
  }
  if (!ATTACH_VERBS.has(w[i])) return null;
  for (i++; i < w.length; i++) {
    if (w[i] !== '-t') continue;
    const name = String(w[i + 1] || '').replace(/^=/, '').replace(/:.*$/, '').trim();
    return name ? { name, ...(socket ? { socket } : {}), ...(label ? { label } : {}) } : null;
  }
  return null;
}
const attachName = (t) => { const a = tmuxAttachTarget(t); return a ? a.name : null; };

function pickTitle(o, cfg) {
  const c = cfg || TITLES;
  const clip = (s) => String(s).trim().slice(0, c.titleMax);
  const named = o.userName && String(o.userName).trim();
  if (named) return clip(named);
  const custom = o.customTitle && String(o.customTitle).trim();
  if (custom) return clip(custom);
  const tmux = o.tmuxName && String(o.tmuxName).trim();
  if (tmux && !c.unnamedTmux.test(tmux)) return clip(tmux);
  // HMX25-01: never a raw `tmux … attach -t =NAME` command as a title; the session it shows is the name.
  const att = attachName(o.tabTitle) || attachName(o.workspaceTitle);
  if (att && !c.unnamedTmux.test(att)) return clip(att);
  const tabOk = o.tabTitle && !isVolatileTitle(o.tabTitle, c);
  if (o.preferTab && tabOk) return clip(o.tabTitle);
  const ref = o.surfaceRef || o.surface;
  if (o.workspaceTitle) return clip(ref ? `${o.workspaceTitle} ${ref}` : o.workspaceTitle);
  if (tabOk) return clip(o.tabTitle);
  return clip(ref || o.surface || '');
}

module.exports = { pickTitle, isVolatileTitle, tmuxAttachTarget, TITLES };
