import {
  Badge,
  CardTitle,
  Icons,
  ScrollArea,
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
  cn,
} from "@wealthfolio/ui";
import type { IconName } from "@wealthfolio/ui";
import type { ComponentProps, ReactNode } from "react";
import { relativeTime } from "../format";

/**
 * Shared status pieces, so every add-on says "how is it going" the same way.
 * Colours come from the host theme (`text-success`, `text-warning`, Badge `*-subtle`), never from
 * the Tailwind palette: add-ons ship no CSS, and the host follows the user's theme.
 */

type Tone = "neutral" | "success" | "warning";

const TONE_TEXT: Record<Tone, string> = {
  neutral: "text-muted-foreground",
  success: "text-success",
  warning: "text-warning",
};
const TONE_ICON: Record<Tone, IconName> = {
  neutral: "Info",
  success: "CheckCircle",
  warning: "AlertTriangle",
};

/**
 * A short result line ("Saved.", "3 rows imported") that screen readers announce without
 * interrupting (`role="status"`). For errors use `AlertFeedback variant="error"` (it is `role="alert"`).
 */
export function StatusMessage({ tone = "neutral", children, className }: { tone?: Tone; children: ReactNode; className?: string }) {
  const Icon = Icons[TONE_ICON[tone]];
  return (
    <p role="status" className={cn("flex items-center gap-1.5 text-sm", TONE_TEXT[tone], className)}>
      <Icon size={16} weight="duotone" aria-hidden="true" className="shrink-0" />
      <span>{children}</span>
    </p>
  );
}

/**
 * "Last synced: 4 mins ago", with the full date on hover and keyboard focus and for screen
 * readers. `never` is the text shown when there is no time yet.
 */
export function LastSynced({
  iso,
  label = "Last synced",
  never = "never",
  className,
}: {
  iso: string | null | undefined;
  label?: string;
  never?: string;
  className?: string;
}) {
  const icon = <Icons.Clock size={12} weight="duotone" aria-hidden="true" className="shrink-0" />;
  if (!iso) {
    return (
      <span className={cn("text-muted-foreground inline-flex items-center gap-1", className)}>
        {icon}
        {label}: {never}
      </span>
    );
  }
  const full = new Date(iso).toLocaleString();
  return (
    <TooltipProvider>
      <Tooltip>
        <TooltipTrigger
          render={<span tabIndex={0} className={cn("text-muted-foreground inline-flex items-center gap-1 rounded-sm", className)} />}
        >
          {icon}
          <span>
            {label}: <time dateTime={iso}>{relativeTime(iso)}</time>
            <span className="sr-only"> ({full})</span>
          </span>
        </TooltipTrigger>
        <TooltipContent side="bottom">{full}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export type StatusState = "ok" | "attention" | "error" | "busy" | "off";

const STATE_VARIANT = {
  ok: "success-subtle",
  attention: "warning-subtle",
  error: "destructive-subtle",
  busy: "secondary",
  off: "outline",
} as const;
/**
 * A connection's state as a badge. The label carries the meaning; the dot only repeats it in
 * colour (hidden from screen readers). Labels: "Connected", "Not connected", "Needs attention",
 * "Checking…" (see DESIGN.md).
 */
export function StatusBadge({ state, children, title }: { state: StatusState; children: ReactNode; title?: string }) {
  return (
    <Badge variant={STATE_VARIANT[state]} className="gap-1.5" title={title}>
      {state === "busy" ? (
        <Icons.Spinner size={10} className="animate-spin" aria-hidden="true" />
      ) : (
        <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-current" />
      )}
      {children}
    </Badge>
  );
}

/** A sync or import log: monospaced lines in a scrollable box. */
export function SyncLog({ lines, label = "Sync log", className }: { lines: string[]; label?: string; className?: string }) {
  // A few lines don't need a tall, mostly empty box.
  const height = lines.length > 8 ? "h-48" : "h-auto";
  return (
    <ScrollArea className={cn("bg-muted/30 rounded-md border", height, className)}>
      <pre aria-label={label} className="text-muted-foreground whitespace-pre-wrap break-words p-3 font-mono text-xs leading-relaxed">
        {lines.join("\n")}
      </pre>
    </ScrollArea>
  );
}

/**
 * A card's title as a level-2 heading: the host's `CardTitle` is a `div`, so without this a
 * page has no heading below its `h1` for screen readers to jump between.
 */
export function SectionTitle({ className, ...props }: ComponentProps<typeof CardTitle>) {
  return <CardTitle role="heading" aria-level={2} className={cn("flex items-center gap-2", className)} {...props} />;
}

const NOTICE_CLASSES = {
  info: "border-border bg-muted/40 text-foreground",
  warning: "border-warning/40 bg-warning/10 text-foreground",
} as const;

/**
 * A standing note on a page (a welcome, "needs a new key", how something works). Unlike
 * `AlertFeedback`, which is `role="alert"` and is read out as soon as it appears, a notice is
 * plain content: use it for anything that is there when the page opens.
 */
export function Notice({
  tone = "info",
  title,
  children,
  className,
  role,
}: {
  tone?: keyof typeof NOTICE_CLASSES;
  title?: ReactNode;
  children: ReactNode;
  className?: string;
  /** `"status"` for a notice that appears after an action, so screen readers say it (politely). */
  role?: "status";
}) {
  const Icon = tone === "warning" ? Icons.AlertTriangle : Icons.Info;
  return (
    <div role={role} className={cn("flex items-start gap-2 rounded-md border p-3 text-sm", NOTICE_CLASSES[tone], className)}>
      <Icon size={16} weight="duotone" aria-hidden="true" className={cn("mt-0.5 shrink-0", tone === "warning" ? "text-warning" : "text-muted-foreground")} />
      <div className="space-y-1">
        {title && <p className="font-medium">{title}</p>}
        <div className="text-muted-foreground">{children}</div>
      </div>
    </div>
  );
}
