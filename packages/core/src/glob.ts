const REGEXP_META = /[\\^$+?.()|{}\[\]]/

/** `**`, `*` and `?` over `/`-separated relative paths (architecture §6.6). */
export function matchGlob(glob: string, path: string): boolean {
  let source = '^'

  for (let index = 0; index < glob.length; index += 1) {
    const char = glob[index]
    if (char === '*') {
      if (glob[index + 1] === '*') {
        index += 1
        if (glob[index + 1] === '/') {
          index += 1
          source += '(?:[^/]+/)*'
        } else {
          source += '.*'
        }
      } else {
        source += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      source += '[^/]'
      continue
    }
    source += REGEXP_META.test(char) ? `\\${char}` : char
  }

  return new RegExp(`${source}$`).test(path)
}
