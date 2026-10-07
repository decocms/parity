import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cssModulesCommand, scanCssModules } from "../../src/commands/css-modules.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SCSS = `
/* .commented { } */
.field { background: url(a.png); }
.field--half { width: 50%; }
.hasError { color: red; }
`;

let tmp: ReturnType<typeof makeTmpDir>;
afterEach(() => tmp?.cleanup());

function project(tsx: string) {
  tmp = makeTmpDir();
  mkdirSync(join(tmp.path, "Form"));
  writeFileSync(join(tmp.path, "Form", "Form.module.scss"), SCSS);
  writeFileSync(join(tmp.path, "Form", "Form.tsx"), tsx);
  return tmp.path;
}

describe("css-modules: literal class that the module declares", () => {
  it("flags the dead literal", () => {
    const root = project(
      `import styles from "./Form.module.scss";\nhandle("field", "field--half");\nx(1, "hasError");`,
    );
    const scan = scanCssModules(root);
    expect(scan.components).toBe(1); // floor: the fixture was actually read
    expect(scan.findings.map((f) => f.className).sort()).toEqual(["field--half", "hasError"]); // "field" is a helper's first arg: resolved against styles, correct
    expect(cssModulesCommand({ dir: root })).toBe(1);
  });

  it("stays quiet on styles[...] and on global utilities (false-positive fixture)", () => {
    const root = project(
      `import styles from "./Form.module.scss";\nhandle(styles["field"], styles['field--half'], "layout__content", "png");`,
    );
    const scan = scanCssModules(root);
    expect(scan.components).toBe(1);
    expect(scan.findings).toEqual([]);
    expect(cssModulesCommand({ dir: root })).toBe(0);
  });

  it("is inconclusive, not clean, when no component imports a module", () => {
    tmp = makeTmpDir();
    expect(cssModulesCommand({ dir: tmp.path })).toBe(2);
  });
});
