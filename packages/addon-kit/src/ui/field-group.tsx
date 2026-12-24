import type { KeyboardEvent, ReactNode } from "react";

/**
 * Fields with one submit action: use it instead of a `<form>`. Wealthfolio shows add-ons in a frame
 * sandboxed without `allow-forms`, where the browser drops a form's submit before any `onSubmit`
 * runs. Pressing Enter in a field calls `onSubmit`; give the button the same function as `onClick`.
 * Enter does not look at the button, so `onSubmit` itself must return early while it is disabled.
 */
export function FieldGroup({
  label,
  onSubmit,
  className,
  children,
}: {
  /** Names the group for screen readers. */
  label: string;
  onSubmit: () => void;
  className?: string;
  children: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent) => {
    const field = e.target as HTMLInputElement;
    if (e.key !== "Enter" || e.repeat || e.nativeEvent.isComposing || field.tagName !== "INPUT") return;
    // A date field's calendar button sends its keys as the field's own, and Enter there opens the calendar.
    if (field.type === "date") return;
    e.preventDefault();
    onSubmit();
  };
  return (
    <div role="group" aria-label={label} className={className} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}
