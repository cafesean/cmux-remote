'use strict';
// HMX-216 pwfix: `cmux send` turns a backslash followed by n, r or t into Enter or Tab (cmux send --help), and
// has no escape for it: '\\' is not special to it, so doubling backslashes does not help (measured on x, cmux
// 0.65). A password 'ab\\tcd' arrived as 'ab' Tab 'cd'. Cut the text right after each such backslash: no piece
// holds a backslash with n/r/t after it, so cmux types every piece as written and the pieces, sent in order,
// are the text byte for byte. Text with no such pair is one piece, sent exactly as before.
function verbatimChunks(text) {
  const s = String(text == null ? '' : text);
  return s ? s.split(/(?<=\\)(?=[nrt])/) : [s];
}

module.exports = { verbatimChunks };
