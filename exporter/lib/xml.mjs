// Small XML parser for OSWorkflow descriptors. It reads elements, attributes, text, CDATA and
// the five standard entities plus numeric references. DOCTYPE declarations are skipped and
// never resolved, so external entities cannot be loaded.

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/**
 * Parses an XML document. Returns the root element { name, attrs, children, text }.
 * Throws an Error with the position on malformed input.
 */
export function parseXml(src) {
  const s = String(src).replace(/^\uFEFF/, '');
  let i = 0;
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  const fail = (msg) => { throw new Error(`${msg} at character ${i}`); };

  while (i < s.length) {
    const lt = s.indexOf('<', i);
    const top = stack[stack.length - 1];
    if (lt === -1) {
      top.text += decodeEntities(s.slice(i));
      break;
    }
    if (lt > i) top.text += decodeEntities(s.slice(i, lt));
    i = lt;
    if (s.startsWith('<!--', i)) {
      const end = s.indexOf('-->', i + 4);
      if (end === -1) fail('Unclosed comment');
      i = end + 3;
    } else if (s.startsWith('<![CDATA[', i)) {
      const end = s.indexOf(']]>', i + 9);
      if (end === -1) fail('Unclosed CDATA section');
      top.text += s.slice(i + 9, end);
      i = end + 3;
    } else if (s.startsWith('<?', i)) {
      const end = s.indexOf('?>', i + 2);
      if (end === -1) fail('Unclosed processing instruction');
      i = end + 2;
    } else if (s.startsWith('<!', i)) {
      // DOCTYPE, possibly with an internal subset in [ ].
      let depth = 0;
      let j = i + 2;
      for (; j < s.length; j += 1) {
        if (s[j] === '[') depth += 1;
        else if (s[j] === ']') depth -= 1;
        else if (s[j] === '>' && depth <= 0) break;
      }
      if (j >= s.length) fail('Unclosed declaration');
      i = j + 1;
    } else if (s[i + 1] === '/') {
      const end = s.indexOf('>', i);
      if (end === -1) fail('Unclosed end tag');
      const name = s.slice(i + 2, end).trim();
      const open = stack.pop();
      if (!open || open === root || open.name !== name) fail(`Unexpected </${name}>`);
      i = end + 1;
    } else {
      const m = /^<([A-Za-z_][\w.:-]*)/.exec(s.slice(i, i + 200));
      if (!m) fail('Invalid tag');
      const el = { name: m[1], attrs: {}, children: [], text: '' };
      i += m[0].length;
      const attrRe = /\s*([A-Za-z_][\w.:-]*)\s*=\s*("([^"]*)"|'([^']*)')/y;
      for (;;) {
        attrRe.lastIndex = i;
        const a = attrRe.exec(s);
        if (!a) break;
        el.attrs[a[1]] = decodeEntities(a[3] ?? a[4]);
        i = attrRe.lastIndex;
      }
      while (/\s/.test(s[i] || '')) i += 1;
      top.children.push(el);
      if (s.startsWith('/>', i)) {
        i += 2;
      } else if (s[i] === '>') {
        i += 1;
        stack.push(el);
      } else {
        fail(`Malformed <${el.name}> tag`);
      }
    }
  }
  if (stack.length > 1) throw new Error(`Unclosed <${stack[stack.length - 1].name}>`);
  const el = root.children[0];
  if (!el) throw new Error('No root element');
  return el;
}

export const kids = (el, name) => (el ? el.children.filter((c) => c.name === name) : []);
export const kid = (el, name) => (el ? el.children.find((c) => c.name === name) || null : null);
