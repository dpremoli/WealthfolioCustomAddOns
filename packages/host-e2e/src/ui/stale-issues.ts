/** The looks `audit.spec.ts` takes at each page: empty 360px light, filled 360px light, filled 1280px light, filled 360px dark. */
export const LOOKS_PER_PAGE = 4;

/**
 * The known issues (`"<addon>:<path> <check>"`) that did not occur, of the pages every look of which was
 * audited. A page that failed to open, threw, or showed the wrong theme in some look was not fully
 * looked at, so its issue may merely have gone unseen: it is not called gone. `audited` is, per page
 * (`"<addon>:<path>"`), the looks that were audited.
 */
export function staleKnownIssues(
  known: Iterable<string>,
  occurred: ReadonlySet<string>,
  audited: ReadonlyMap<string, ReadonlySet<string>>
): string[] {
  return [...known].filter((key) => {
    if (occurred.has(key)) return false;
    // The page key has no space, and neither has a check's name.
    const page = key.slice(0, key.lastIndexOf(" "));
    return (audited.get(page)?.size ?? 0) >= LOOKS_PER_PAGE;
  });
}
