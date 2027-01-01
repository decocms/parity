/** What a setup step does now or found, under its name: one muted line, cut by its box, whole in its title. */
export const StepLine = ({ text }: { text: string | null }) =>
  text ? (
    <span className="block truncate text-xs text-muted-foreground" title={text} data-testid="step-line">
      {text}
    </span>
  ) : null;
