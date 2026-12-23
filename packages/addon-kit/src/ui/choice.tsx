import { ToggleGroup, ToggleGroupItem } from "@wealthfolio/ui";
import { useId, type ReactNode } from "react";

/** One choice out of a few, always visible: a label, the options side by side, and a hint below. */
export function Choice<V extends string>({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string;
  value: V;
  options: { value: V; label: string }[];
  onChange: (value: V) => void;
  hint?: ReactNode;
}) {
  const id = useId();
  return (
    <div className="space-y-1.5">
      <p className="text-sm font-medium" id={id}>
        {label}
      </p>
      <ToggleGroup
        aria-labelledby={id}
        value={[value]}
        onValueChange={(v) => v[0] && onChange(v[0] as V)}
        variant="outline"
        className="w-fit"
      >
        {options.map((o) => (
          // The host dims a selected toggle's text, which reads as disabled; keep it full strength.
          <ToggleGroupItem
            key={o.value}
            value={o.value}
            style={o.value === value ? { color: "var(--foreground)", fontWeight: 600 } : undefined}
          >
            {o.label}
          </ToggleGroupItem>
        ))}
      </ToggleGroup>
      {hint && <p className="text-muted-foreground text-xs">{hint}</p>}
    </div>
  );
}
