import type { ReactNode } from "react";
import { Separator } from "@ui/components/separator.tsx";

/**
 * One bordered surface with a titled header. Deliberately NOT the DS `Card`:
 * `Card` and `Table` each draw the `card-shadow` hairline ring, so nesting them
 * clips the inner ring at the outer corners. A single border here is the safe
 * container for panels that hold tables or their own sub-surfaces.
 */
export function Panel({
  title,
  badge,
  actions,
  children,
  className = "",
}: {
  title: string;
  badge?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section className={`overflow-hidden rounded-xl border border-border bg-card ${className}`}>
      <div className="flex flex-wrap items-center gap-2 px-3 py-2.5">
        <h3 className="min-w-0 text-sm font-semibold break-words">{title}</h3>
        {badge}
        {actions && <div className="ml-auto flex items-center gap-1.5">{actions}</div>}
      </div>
      <Separator />
      {children}
    </section>
  );
}
