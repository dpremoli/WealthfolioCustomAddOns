/**
 * Findings of the page checks that are accepted for now, by page and check, never by text, so rewording a
 * label does not break the list: `"<addon>:<path> <check>"`, the reason as the value (`audit.ts` has the
 * checks, `pages.ts` the pages). An entry that no longer occurs fails the run, like a known gap that closed:
 * delete it. A finding with no entry here fails the run.
 */
export const uiKnownIssues: Record<string, string> = {
  "payslips:/tax cut-off-text":
    "at 360px the legend of the month-by-month chart is cut to a few letters per item (\"N p\", \"Em NI\", \"Othe dedu\"); at 1280px it fits",
  "revolut:/import cut-off-text":
    "at 360px a long account name is cut short in the closed Savings account selector (the host's Select shows one line); the full name shows in the open list",
  "trading212:/settings cut-off-text":
    "a long account name is cut short in the Connected accounts list at every width (h3 with `truncate`); the page predates the design rule \"don't truncate a label\"",
};
