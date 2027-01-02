/**
 * What a porter and a fixer are told so that the target navigates and renders as the source does (#999 c): the
 * facts recorded in the plan and one rule each, only while the contract keeps the source's and something is
 * recorded. No fact, no rule: "as the source" with nothing to look at is an invitation to guess. The HTML
 * structure (`markup`) is the exception: its fact is production's page, which every porter already reads.
 */
import { skillPart } from "../llm/skill.ts";
import type { MigrationPlan, PlanComponent } from "../migrate/plan.ts";
import { runSettings } from "./contract.ts";
import type { Json } from "./page-loop-record.ts";

export function sourceRules(state: Json, plan: MigrationPlan, rows: PlanComponent[]): string[] {
  const keep = runSettings(state);
  // Every route, not only this page's: what matters is where a link goes.
  const routes = plan.pages.flatMap((p) =>
    p.navigation ? [`- ${p.template ?? p.path}: ${p.navigation.mode}`] : [],
  );
  const sections = rows.flatMap((c) =>
    c.rendering ? [`- ${c.name}: ${JSON.stringify(c.rendering)}`] : [],
  );
  return [
    ...(keep.navigation === "as-source" && routes.length
      ? ["", skillPart("dispatch", "keep-navigation", { routes: routes.join("\n") })]
      : []),
    ...(keep.rendering === "as-source" && sections.length
      ? ["", skillPart("dispatch", "keep-rendering", { sections: sections.join("\n") })]
      : []),
    // The fact here is production's HTML itself, which the agent reads: no plan field to wait for.
    ...(keep.markup === "as-source" ? ["", skillPart("dispatch", "keep-markup")] : []),
  ];
}
