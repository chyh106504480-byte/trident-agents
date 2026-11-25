/**
 * Pure matching rule for the session-list filter box.
 *
 * It lives here rather than inline in the component so the semantics — blank
 * means "no filter", every whitespace-separated term must hit, and casing is
 * ignored — can be tested without rendering the list.
 */

/** Whether a session survives the filter query; a blank query keeps everything. */
export const matchesSessionFilter = (
  query: string,
  session: { title: string; cwd: string },
): boolean => {
  const terms = query
    .trim()
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)
  if (terms.length === 0) return true

  const title = session.title.toLocaleLowerCase()
  const cwd = session.cwd.toLocaleLowerCase()
  return terms.every((term) => title.includes(term) || cwd.includes(term))
}
