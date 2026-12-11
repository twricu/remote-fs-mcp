const decoder = new TextDecoder('utf-8', { fatal: false, ignoreBOM: true });
const hasUnicodeCase = (value) => Array.from(value).some((char) => char.charCodeAt(0) > 127 && char.toLowerCase() !== char.toUpperCase());
const asciiLower = (value) => value.replace(/[A-Z]/gu, (char) => char.toLowerCase());
const isAscii = (value) => Buffer.byteLength(value) === value.length;

// Literal byte matching. Case-insensitive search folds ASCII in place, which is
// exact unless a term contains non-ASCII letters with case (then: slow path).
export function compileQuery({ keywords, match = 'all', exclude = [], caseSensitive = true }) {
  const fold = !caseSensitive;
  const unicode = fold && [...keywords, ...exclude].some(hasUnicodeCase);
  const prepare = (value) => {
    if (fold) return asciiLower(value);
    return value;
  };
  const terms = keywords.map((value) => Buffer.from(prepare(value)));
  let anchor = terms[0];
  for (const term of terms) { if (term.length > anchor.length) anchor = term; }
  return {
    all: match !== 'any', fold, unicode, terms, anchor,
    asciiTerms: [...keywords, ...exclude].every(isAscii),
    exclude: exclude.map((value) => Buffer.from(prepare(value))),
    lowerTerms: keywords.map((value) => value.toLowerCase()),
    lowerExclude: exclude.map((value) => value.toLowerCase())
  };
}

// With ASCII-only terms, V8's latin1 lowercase is exact for matching (it
// also folds bytes 0xC0-0xDE, which no ASCII term byte can equal) and runs
// about 3x faster than the byte loop.
export function foldAscii(source, end, target, asciiTerms = false) {
  if (asciiTerms) {
    target.write(source.latin1Slice(0, end).toLowerCase(), 0, end, 'latin1');
    return target;
  }
  for (let index = 0; index < end; index++) {
    const code = source[index];
    if (code >= 65 && code <= 90) target[index] = code | 32;
    else target[index] = code;
  }
  return target;
}

// Returns the hit offset relative to start, or -1.
export function evaluate(query, view, start, end) {
  const unit = view.subarray(start, end);
  let hit = -1;
  if (query.all) {
    for (const term of query.terms) { if (unit.indexOf(term) === -1) return -1; }
    hit = unit.indexOf(query.anchor);
  } else {
    for (const term of query.terms) {
      const found = unit.indexOf(term);
      if (found !== -1 && (hit === -1 || found < hit)) hit = found;
    }
    if (hit === -1) return -1;
  }
  for (const term of query.exclude) { if (unit.indexOf(term) !== -1) return -1; }
  return hit;
}

export function evaluateUnicode(query, bytes, start, end) {
  const original = decoder.decode(bytes.subarray(start, end));
  const folded = original.toLowerCase();
  let hit = Infinity;
  for (const term of query.lowerTerms) {
    const found = folded.indexOf(term);
    if (query.all && found < 0) return -1;
    if (found >= 0) hit = Math.min(hit, found);
  }
  if (hit === Infinity || query.lowerExclude.some((term) => folded.includes(term))) return -1;

  // Lowercasing can expand a character (İ), and UTF-16 positions aren't
  // UTF-8 byte offsets. Only translate offsets for lines that actually match.
  if (folded.length === original.length && !original.includes('\uFFFD')) return Buffer.byteLength(original.slice(0, hit));
  let offset = start;
  let index = 0;
  for (const char of original) {
    index += char.toLowerCase().length;
    if (index > hit) break;
    if (char === '\uFFFD') {
      // One replacement may represent one to three original bytes.
      let length = 1;
      while (length < 3 && offset + length < end &&
        decoder.decode(bytes.subarray(offset, offset + length + 1)) === char) length++;
      offset += length;
    } else offset += Buffer.byteLength(char);
  }
  return offset - start;
}

// Next position in [from, end) where a candidate term starts. `cache` keeps the
// next known hit per term so `any` queries do not rescan for rare terms.
export function nextCandidate(query, view, from, end, cache) {
  if (query.all) {
    const found = view.indexOf(query.anchor, from);
    if (found === -1 || found >= end) return -1;
    return found;
  }
  let best = -1;
  for (let index = 0; index < query.terms.length; index++) {
    let found = cache[index];
    if (found !== -1 && found < from) {
      found = view.indexOf(query.terms[index], from);
      cache[index] = found;
    }
    if (found !== -1 && found < end && (best === -1 || found < best)) best = found;
  }
  return best;
}
export function resetCandidates(query, view, cache) {
  for (let index = 0; index < query.terms.length; index++) cache[index] = view.indexOf(query.terms[index]);
}
