/**
 * What a setup step does now or found, under its name: one muted line, cut by its box, whole in its title. `note` (a
 * try that failed before this one) wraps instead: cut, it would hide the part that says something went wrong. `more`: a link under them (the recording's, to its pages).
 */
import type { ReactNode } from "react";

export const StepLine = ({
  text,
  left,
  note,
  more,
}: { text: string | null; left?: string | null; note?: string | null; more?: ReactNode }) => (
  <>
    {text && (
      <span className="block truncate text-xs text-muted-foreground" title={text} data-testid="step-line">
        {text}
      </span>
    )}
    {left && (
      <span className="block text-xs text-muted-foreground" data-testid="step-left">
        {left}
      </span>
    )}
    {note && (
      <span className="block text-xs text-tone-warn" data-testid="step-retry">
        {note}
      </span>
    )}
    {more}
  </>
);
