'use strict';
// Prints short snippets around regex matches in a (possibly minified) file.
// Usage: node tools/snippet.js <file> <regex> [contextChars] [maxMatches]
const fs = require('fs');
const [, , file, pattern, ctxArg, maxArg] = process.argv;
if (!file || !pattern) {
  console.error('Usage: node tools/snippet.js <file> <regex> [contextChars] [maxMatches]');
  process.exit(2);
}
const text = fs.readFileSync(file, 'utf8');
const ctx = Number(ctxArg || 300);
const max = Number(maxArg || 20);
const re = new RegExp(pattern, 'g');
let m, count = 0;
while ((m = re.exec(text)) && count < max) {
  const start = Math.max(0, m.index - ctx);
  const end = Math.min(text.length, m.index + m[0].length + ctx);
  console.log(`\n--- match ${++count} @ ${m.index} (${m[0].slice(0, 120)}) ---`);
  console.log(text.slice(start, end).replace(/\s+/g, ' '));
  if (m.index === re.lastIndex) re.lastIndex++;
}
if (!count) console.log('No matches.');
