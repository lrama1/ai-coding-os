/** Minimal glob matcher (supports *, **, ?). Falls back to substring match. */
export function minimatch(input: string, pattern: string): boolean {
  if (!pattern) return false;
  const regex = globToRegex(pattern);
  return regex.test(input.replace(/\\/g, "/"));
}

function globToRegex(pattern: string): RegExp {
  let re = "";
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "*") {
      if (pattern[i + 1] === "*") {
        re += ".*";
        i += 2;
        if (pattern[i] === "/") i++;
      } else {
        re += "[^/]*";
        i++;
      }
    } else if (c === "?") {
      re += "[^/]";
      i++;
    } else if (".+()[]{}^$|\\".includes(c)) {
      re += "\\" + c;
      i++;
    } else {
      re += c;
      i++;
    }
  }
  return new RegExp("^" + re + "$", "i");
}
