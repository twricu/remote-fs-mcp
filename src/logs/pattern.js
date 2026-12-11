// Filename wildcard match with * and ?; linear-time greedy backtracking.
export function matchesPattern(name, pattern) {
  if (pattern === undefined) return true;
  const text = Array.from(name);
  const tokens = Array.from(pattern);
  let input = 0;
  let token = 0;
  let star = -1;
  let retry = 0;
  while (input < text.length) {
    if (tokens[token] === '?' || tokens[token] === text[input]) { input++; token++; }
    else if (tokens[token] === '*') { star = token++; retry = input; }
    else if (star >= 0) { token = star + 1; input = ++retry; }
    else return false;
  }
  while (tokens[token] === '*') token++;
  return token === tokens.length;
}
