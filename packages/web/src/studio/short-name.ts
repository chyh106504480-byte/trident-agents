/** Title every studio session starts with; only a session still carrying it may be auto-named. */
export const defaultShortName = '新话题'

const maxCjkChars = 6
const maxLatinChars = 8

// Politeness / intent openers that carry no topic. Longest alternatives first so
// 「我想要」 is not eaten as 「我想」 leaving a stray 「要」.
const zhPrefix =
  /^(?:你好|您好|嗨|哈喽|在吗|麻烦你|麻烦|拜托|请问|请你|请|能不能|可不可以|能否|可否|可以|帮我|帮忙|帮一下|给我|替我|我想要|我想|我要|我需要|我希望|我们要|我们想|需要|想要|想|你能|你可以|你来|你先|你|先|再|把|一下|看看|看下|看一下)[，,、！!\s]*/
const enPrefix =
  /^(?:hi|hello|hey|please|pls|kindly|can you|could you|would you|will you|help me|i want to|i need to|i'd like to|i would like to|i want|i need|let's|lets|just|also)\b[\s,.:!-]*/i
const enStop = new Set(['the', 'a', 'an', 'to', 'my', 'our', 'this', 'that', 'some', 'with', 'for', 'of', 'in', 'on'])
const zhTail = /[吧吗呢啊呀哦嘛了的一下]+$/u
const punctuation = /[，。！？；：、,.!?;:\n\r]/

const stripPrefixes = (text: string): string => {
  let current = text.trim()
  for (let guard = 0; guard < 8; guard += 1) {
    const next = current.replace(zhPrefix, '').replace(enPrefix, '').trim()
    if (next === current) break
    current = next
  }
  return current
}

/** Whether a title is the untouched default, i.e. nobody (user or earlier auto-naming) has named it. */
export const needsAutoName = (title: string): boolean => title.trim() === defaultShortName

/**
 * Derive a short name from the user's first message without calling any model.
 * Chinese keeps the first few meaningful characters (≤6); a message that starts
 * with Latin letters keeps its first meaningful word (≤8 chars). Returns null
 * when nothing usable is left, so the caller keeps the default title.
 */
export const shortNameFromPrompt = (text: string): string | null => {
  // Code fences and URLs are never a good topic.
  const cleaned = text.replace(/```[\s\S]*?```/g, ' ').replace(/https?:\/\/\S+/g, ' ')
  const stripped = stripPrefixes(cleaned)
  if (stripped === '') return null
  // Only the first clause: the rest of a long request would just be noise in a title.
  const clause = stripped.split(punctuation).map((part) => part.trim()).find((part) => part !== '') ?? ''
  const body = stripPrefixes(clause)
  if (body === '') return null

  if (/^[A-Za-z0-9]/.test(body)) {
    const words = body.match(/[A-Za-z0-9][A-Za-z0-9_.-]*/g) ?? []
    const word = words.find((candidate) => !enStop.has(candidate.toLowerCase())) ?? words[0]
    return word ? word.slice(0, maxLatinChars) : null
  }

  const chars = Array.from(body.replace(/一下/g, '').replace(/\s+/g, '')).slice(0, maxCjkChars).join('')
  // Trimming a dangling particle after the cut keeps 「帮我看看这个报错吧」 from ending in 「吧」.
  const trimmed = chars.replace(zhTail, '')
  const result = trimmed.length >= 2 ? trimmed : chars
  return Array.from(result).length >= 2 ? result : null
}

/**
 * Make `base` unique among the names already used under one employee: the first
 * clash gets 「A」, then 「B」 … Letters count toward the 6-char budget, so the base
 * shrinks to leave room for them.
 */
export const uniqueShortName = (base: string, taken: readonly string[]): string => {
  const used = new Set(taken.map((name) => name.trim().toLowerCase()))
  if (!used.has(base.toLowerCase())) return base
  const stem = Array.from(base).slice(0, Math.max(1, maxCjkChars - 1)).join('')
  for (let index = 0; index < 26; index += 1) {
    const candidate = `${stem}${String.fromCharCode(65 + index)}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
  // 27+ clashes under one employee: fall back to a number rather than loop forever.
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}${n}`
    if (!used.has(candidate.toLowerCase())) return candidate
  }
}
