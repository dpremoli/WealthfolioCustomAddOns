import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import type { Frame } from "@playwright/test";

export type Check = "sideways-scroll" | "cut-off-text" | "contrast" | "no-name" | "no-label";

export interface Finding {
  check: Check;
  what: string;
}

/** axe-core's rules, and what each is reported as. */
const AXE_RULES: Record<string, Check> = {
  "color-contrast": "contrast",
  "button-name": "no-name",
  "select-name": "no-name",
  "aria-toggle-field-name": "no-name",
  "aria-input-field-name": "no-name",
};

let axeSource: string | undefined;
const axe = () =>
  (axeSource ??= readFileSync(createRequire(import.meta.url).resolve("axe-core/axe.min.js"), "utf8"));

/**
 * What axe could not decide about contrast (its `incomplete` list), counted by axe's reason for it (`bgGradient`,
 * `imgNode`, `elmPartiallyObscured`…). On the real pages this is 0 to 37 elements per look, 176 over the 44 looks of
 * `audit.spec.ts` on 3.14.0: table cells, badges and chart labels that sit over a gradient or an image, or are
 * partly covered by another element. That is too many, and too much the same sort of thing, to list as findings,
 * so the caller logs the count and a person looks at the screenshots.
 */
export type Undecided = Record<string, number>;

interface Own {
  scroll: string[];
  cutOff: string[];
  noLabel: string[];
}

/**
 * Looks at the page the way `DESIGN.md` asks: no sideways scrolling, no cut-off text, text contrast
 * of 4.5:1, every button and switch named, every visible input labelled. Contrast and names are
 * axe-core's. A cut-off, a label that is only a placeholder (axe accepts one, `DESIGN.md` does not)
 * and the page's width are our own. Contrast that axe cannot decide is not a finding: it is added to `undecided`.
 */
export async function audit(frame: Frame, undecided?: Undecided): Promise<Finding[]> {
  // The same frame is audited at several widths: inject once.
  if (!(await frame.evaluate(() => "axe" in window))) await frame.evaluate(axe());

  const { violations, incomplete } = await frame.evaluate(async (rules) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const result = await (window as any).axe.run(document, {
      runOnly: { type: "rule", values: rules },
      resultTypes: ["violations", "incomplete"],
    });
    return {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      violations: result.violations.flatMap((v: any) =>
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        v.nodes.map((n: any) => ({
          rule: v.id as string,
          html: String(n.html).slice(0, 110),
          ratio: n.any?.[0]?.data?.contrastRatio as number | undefined,
          needed: n.any?.[0]?.data?.expectedContrastRatio as string | undefined,
        }))
      ),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      incomplete: result.incomplete.flatMap((v: any) =>
        v.id !== "color-contrast"
          ? []
          : // eslint-disable-next-line @typescript-eslint/no-explicit-any
            v.nodes.map((n: any) => String(n.any?.[0]?.data?.messageKey ?? "unknown"))
      ) as string[],
    };
  }, Object.keys(AXE_RULES));
  if (undecided) for (const why of incomplete) undecided[why] = (undecided[why] ?? 0) + 1;

  const own = await frame.evaluate((): Own => {
    const out: Own = { scroll: [], cutOff: [], noLabel: [] };
    const show = (el: Element) => {
      const attrs = ["type", "id", "name", "placeholder"]
        .map((a) => (el.getAttribute(a) ? ` ${a}="${el.getAttribute(a)}"` : ""))
        .join("");
      return `<${el.tagName.toLowerCase()}${attrs}>`;
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return el.getClientRects().length > 0 && r.width > 1 && r.height > 1;
    };

    // Sideways scrolling: the page itself, not a table that scrolls inside its own card.
    const root = document.documentElement;
    const wider = Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth;
    if (wider > 1) out.scroll.push(`the page is ${wider}px wider than the window (${root.clientWidth}px)`);

    // Cut-off text: text that lies outside a box which hides what overflows it. Judged by the text's own
    // rectangles, not by scroll sizes, which also count a decoration or a visually hidden input. A box that
    // scrolls (a table in its own card) keeps its text reachable, so the walk up stops there.
    const hides = (v: string) => v === "hidden" || v === "clip";
    const scrolls = (v: string) => v === "auto" || v === "scroll";
    const seen = new Set<string>();
    const texts = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    for (let node = texts.nextNode(); node; node = texts.nextNode()) {
      const text = (node.textContent ?? "").replace(/\s+/g, " ").trim();
      const parent = node.parentElement;
      if (!text || !parent || ["SCRIPT", "STYLE", "NOSCRIPT"].includes(parent.tagName)) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      const rects = Array.from(range.getClientRects()).filter((r) => r.width > 0 && r.height > 0);
      if (rects.length === 0) continue;
      const box = {
        left: Math.min(...rects.map((r) => r.left)),
        right: Math.max(...rects.map((r) => r.right)),
        top: Math.min(...rects.map((r) => r.top)),
        bottom: Math.max(...rects.map((r) => r.bottom)),
      };
      let doneX = false;
      let doneY = false;
      for (let a: Element | null = parent; a && a !== document.body && !(doneX && doneY); a = a.parentElement) {
        const r = a.getBoundingClientRect();
        const style = getComputedStyle(a);
        if (style.display === "contents") continue;
        // A visually hidden element (1px, clipped) is read by screen readers and not meant to be seen.
        if (r.width <= 1 || r.height <= 1) break;
        if (style.display === "inline") continue;
        const left = r.left + a.clientLeft;
        const top = r.top + a.clientTop;
        const right = left + a.clientWidth;
        const bottom = top + a.clientHeight;
        let cut = "";
        if (!doneX) {
          if (scrolls(style.overflowX)) doneX = true;
          else if (hides(style.overflowX) && (box.right > right + 1 || box.left < left - 1))
            cut = `needs ${Math.round(box.right - box.left)}px of width, has ${a.clientWidth}px`;
        }
        if (!cut && !doneY) {
          if (scrolls(style.overflowY)) doneY = true;
          else if (hides(style.overflowY) && (box.bottom > bottom + 1 || box.top < top - 1))
            cut = `needs ${Math.round(box.bottom - box.top)}px of height, has ${a.clientHeight}px`;
        }
        if (cut) {
          const line = `"${text.slice(0, 50)}" (${show(a)}) ${cut}`;
          if (!seen.has(line)) {
            seen.add(line);
            out.cutOff.push(line);
          }
          break;
        }
      }
    }

    // Visible inputs without a label of their own. A placeholder and a title are not labels.
    const textOf = (id: string) => (document.getElementById(id)?.textContent ?? "").trim();
    for (const el of document.querySelectorAll('input, select, textarea, [role="switch"]')) {
      if (el instanceof HTMLInputElement && el.type === "hidden") continue;
      if (el.closest('[hidden], [aria-hidden="true"]') || !visible(el)) continue;
      const labelled =
        (el.getAttribute("aria-label") ?? "").trim() !== "" ||
        (el.getAttribute("aria-labelledby") ?? "").split(/\s+/).some((id) => id && textOf(id) !== "") ||
        Array.from((el as HTMLInputElement).labels ?? []).some((l) => (l.textContent ?? "").trim() !== "") ||
        // A switch that is a span or div has no `labels`: its own label wraps it or points at it.
        (el.getAttribute("role") === "switch" &&
          ((el.closest("label")?.textContent ?? "").trim() !== "" ||
            (!!el.id && (document.querySelector(`label[for="${el.id}"]`)?.textContent ?? "").trim() !== "")));
      if (!labelled) out.noLabel.push(`${show(el)} has no label, aria-label or aria-labelledby`);
    }
    return out;
  });

  return [
    ...own.scroll.map((what): Finding => ({ check: "sideways-scroll", what })),
    ...own.cutOff.map((what): Finding => ({ check: "cut-off-text", what })),
    ...violations.map(
      (v: { rule: string; html: string; ratio?: number; needed?: string }): Finding =>
        AXE_RULES[v.rule] === "contrast"
          ? { check: "contrast", what: `${v.ratio ?? "?"}:1, needs ${v.needed ?? "4.5:1"}: ${v.html}` }
          : { check: "no-name", what: `${v.rule}: ${v.html}` }
    ),
    ...own.noLabel.map((what): Finding => ({ check: "no-label", what })),
  ];
}
