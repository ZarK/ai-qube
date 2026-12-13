function normalizePath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "");
}

const PATTERN_REGEX_CACHE_LIMIT = 256;
const patternRegexCache = new Map<string, RegExp | true>();

function patternToRegex(pattern: string): RegExp | true {
  const normalizedPattern = normalizePath(pattern);
  const cacheKey = normalizedPattern.toLowerCase();
  const cached = patternRegexCache.get(cacheKey);
  if (cached) return cached;
  if (normalizedPattern === "**" || normalizedPattern === "**/*") {
    if (patternRegexCache.size >= PATTERN_REGEX_CACHE_LIMIT) patternRegexCache.clear();
    patternRegexCache.set(cacheKey, true);
    return true;
  }
  let regex = "";
  for (let index = 0; index < normalizedPattern.length;) {
    const char = normalizedPattern[index];
    if (normalizedPattern.startsWith("**/", index)) {
      regex += "(?:.*/)?";
      index += 3;
      continue;
    }
    if (normalizedPattern.startsWith("**", index)) {
      regex += ".*";
      index += 2;
      continue;
    }
    if (char === "*") regex += "[^/]*";
    else if (char === "?") regex += "[^/]";
    else regex += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    index += 1;
  }
  const compiled = new RegExp(`^${regex}$`, "i");
  if (patternRegexCache.size >= PATTERN_REGEX_CACHE_LIMIT) patternRegexCache.clear();
  patternRegexCache.set(cacheKey, compiled);
  return compiled;
}

/** Case-insensitive glob matcher shared across review-lane and risk-card activation. */
export function simpleGlobMatch(path: string, pattern: string): boolean {
  const normalizedPath = normalizePath(path);
  const matcher = patternToRegex(pattern);
  if (matcher === true) return true;
  return matcher.test(normalizedPath);
}

export function pathsTouchPatterns(paths: readonly string[], patterns: readonly string[]): boolean {
  if (patterns.length === 0 || paths.length === 0) return false;
  const matchers = patterns.map(pattern => patternToRegex(pattern));
  return paths.some(path => {
    const normalizedPath = normalizePath(path);
    return matchers.some(matcher => matcher === true || matcher.test(normalizedPath));
  });
}
