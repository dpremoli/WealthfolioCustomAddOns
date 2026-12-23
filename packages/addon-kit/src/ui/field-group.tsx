import type { KeyboardEvent, ReactNode } from "react";

/**
 * Fields with one submit action: use it instead of a `<form>`. Wealthfolio shows add-ons in a frame
 * sandboxed without `allow-forms`, where the browser drops a form's submit before any `onSubmit`
 * runs. Pressing Enter in a field calls `onSubmit`; give the button the same function as `onClick`.
 */
export function FieldGroup({
  onSubmit,
  className,
  children,
}: {
  onSubmit: () => void;
  className?: string;
  children: ReactNode;
}) {
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key !== "Enter" || e.nativeEvent.isComposing || (e.target as Element).tagName !== "INPUT") return;
    e.preventDefault();
    onSubmit();
  };
  return (
    <div role="group" className={className} onKeyDown={onKeyDown}>
      {children}
    </div>
  );
}
