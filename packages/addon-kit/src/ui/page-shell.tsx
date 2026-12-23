import { Button, Icons, cn } from "@wealthfolio/ui";
import type { IconName } from "@wealthfolio/ui";
import type { ReactNode } from "react";

interface PageShellProps {
  /** A link back to the add-on's main page, shown above the heading ("← Monzo"). */
  back?: { label: string; onClick: () => void };
  iconName?: IconName;
  heading: string;
  description?: string;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}

/**
 * Consistent page frame shared by every add-on page. Renders a Wealthfolio-style
 * header (Phosphor icon + heading + subtitle + action slot) over the page content. Kept
 * deliberately light — doesn't use `@wealthfolio/ui`'s `Page`/`PageHeader` because those
 * assume the host app shell's scroll context and rendered oddly inside the addon outlet.
 */
export function PageShell({ back, iconName, heading, description, actions, children, className }: PageShellProps) {
  const Icon = iconName ? Icons[iconName] : null;
  return (
    <div className={cn("mx-auto max-w-3xl space-y-6 p-4 sm:p-6", className)}>
      {back && (
        <Button variant="link" size="sm" className="text-muted-foreground -ms-3" onClick={back.onClick}>
          <Icons.ArrowLeft size={16} className="me-1" weight="bold" aria-hidden="true" />
          {back.label}
        </Button>
      )}
      {/* Stacks on phones: the title takes the full width and the actions wrap below it.
          From `sm` up the actions sit on the right. Only classes present in the host's
          stylesheet work here (add-ons ship no CSS of their own). */}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
        <div className="flex min-w-0 items-start gap-3">
          {Icon && (
            <div className="shrink-0 rounded-xl bg-muted p-2 text-foreground/80" aria-hidden="true">
              <Icon size={22} weight="duotone" />
            </div>
          )}
          <div className="min-w-0">
            <h1 className="break-words text-xl font-semibold tracking-tight sm:text-2xl">{heading}</h1>
            {description && <p className="text-muted-foreground mt-1 text-sm">{description}</p>}
          </div>
        </div>
        {actions && <div className="flex flex-wrap items-center gap-2 sm:flex-nowrap">{actions}</div>}
      </div>
      {children}
    </div>
  );
}
