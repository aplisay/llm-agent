// What a function does with a row, found from its source text, so that a test can check
// every branch of it and not only the branches one test case takes.

const KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'return', 'typeof', 'await', 'catch', 'with']);

/** `source` with comments, strings and regular expressions blanked to spaces. It keeps the code in a template's `${}`, and its length. */
export function codeOnly(source) {
  const out = source.split('');
  const blank = (from, to) => {
    for (let k = from; k < to && k < out.length; k++) if (out[k] !== '\n') out[k] = ' ';
  };
  const templates = []; // the brace depth at which each open `${` was opened
  let depth = 0;
  let last = ''; // the last character of code, to tell a regular expression from a division
  let i = 0;
  while (i < source.length) {
    const c = source[i];
    const next = source[i + 1];
    if (c === '/' && next === '/') {
      const end = source.indexOf('\n', i);
      const to = end < 0 ? source.length : end;
      blank(i, to);
      i = to;
    } else if (c === '/' && next === '*') {
      const end = source.indexOf('*/', i + 2);
      const to = end < 0 ? source.length : end + 2;
      blank(i, to);
      i = to;
    } else if (c === '\'' || c === '"') {
      let j = i + 1;
      while (j < source.length && source[j] !== c) j += source[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      i = j + 1;
      last = c;
    } else if (c === '`' || (c === '}' && templates.at(-1) === depth)) {
      if (c === '}') templates.pop();
      let j = i + 1;
      while (j < source.length && source[j] !== '`' && !(source[j] === '$' && source[j + 1] === '{')) j += source[j] === '\\' ? 2 : 1;
      blank(i + 1, j);
      if (source[j] === '$') {
        templates.push(depth);
        i = j + 2;
        last = '{';
      } else {
        i = j + 1;
        last = '`';
      }
    } else if (c === '/' && (last === '' || '(,=:[!&|?{};+-*%<>~^'.includes(last) || /\b(return|typeof|case)\s*$/.test(source.slice(Math.max(0, i - 8), i)))) {
      let j = i + 1;
      let inClass = false;
      while (j < source.length && (inClass || source[j] !== '/')) {
        if (source[j] === '\\') j++;
        else if (source[j] === '[') inClass = true;
        else if (source[j] === ']') inClass = false;
        j++;
      }
      blank(i + 1, j);
      i = j + 1;
      last = '/';
    } else {
      if (c === '{') depth++;
      if (c === '}') depth--;
      if (!/\s/.test(c)) last = c;
      i++;
    }
  }
  return out.join('');
}

/**
 * What `body` does with `self` (`this`, or a parameter's name):
 * - `members`: the names it reads as `self.name`;
 * - `calls`: `self.method('literal')`;
 * - `handedTo`: the functions it passes `self` to, as `fn(self)`;
 * - `other`: any other use, such as `self[key]`, `...self` or `const { a } = self`.
 */
export function usesOf(body, self) {
  const code = codeOnly(body);
  const found = { members: [], calls: [], handedTo: [], other: [] };
  const name = self.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const match of code.matchAll(new RegExp(`(?<![\\w$])${name}(?![\\w$])`, 'g'))) {
    const at = match.index;
    const before = code.slice(0, at);
    const after = code.slice(at + self.length);
    // A property of something else, such as `x.agent`, and not a spread.
    if (/(?<!\.\.)\.\s*$/.test(before)) continue;
    const member = /^\s*\??\.\s*([A-Za-z_$][\w$]*)/.exec(after);
    if (member) {
      const call = /^\s*\(\s*(['"`])/.exec(after.slice(member[0].length));
      if (call) {
        const start = at + self.length + member[0].length + call[0].length;
        const literal = body.slice(start, body.indexOf(call[1], start));
        if (call[1] === '`' && literal.includes('${')) found.other.push(`${self}.${member[1]}(\`${literal}\`)`);
        else found.calls.push({ method: member[1], arg: literal });
      } else {
        found.members.push(member[1]);
      }
      continue;
    }
    const handed = /([A-Za-z_$][\w$]*)\s*\(\s*$/.exec(before);
    if (handed && !KEYWORDS.has(handed[1]) && /^\s*\)/.test(after)) {
      found.handedTo.push(handed[1]);
      continue;
    }
    // An object key with the same name, as in `{ agent: x }`.
    if (/[{,]\s*$/.test(before) && /^\s*:/.test(after)) continue;
    found.other.push(code.slice(Math.max(0, at - 30), at + self.length + 30).replace(/\s+/g, ' ').trim());
  }
  return found;
}

/**
 * The function declared as `function name(...)` in `source`: its body and its first
 * parameter's name, or the names it takes from that parameter when it is destructured.
 */
export function declarationIn(source, name) {
  const code = codeOnly(source);
  const head = new RegExp(`(?<![\\w$.])(?:async\\s+)?function\\s+${name}\\s*\\(`).exec(code);
  if (!head) return null;
  let close = head.index + head[0].length;
  for (let open = 1; open; close++) {
    if (code[close] === '(') open++;
    if (code[close] === ')') open--;
  }
  const params = code.slice(head.index + head[0].length, close - 1).trim();
  const start = code.indexOf('{', close);
  let end = start;
  for (let open = 0; ; end++) {
    if (code[end] === '{') open++;
    if (code[end] === '}' && --open === 0) break;
  }
  const body = source.slice(start, end + 1);
  if (params.startsWith('{')) {
    const inner = params.slice(1, params.indexOf('}'));
    return { body, fields: inner.split(',').map((p) => p.split(/[:=]/)[0].trim()).filter(Boolean) };
  }
  return { body, param: params.split(/[,=]/)[0].trim() };
}
