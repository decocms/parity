// set-version.cjs <package.json> <version> [dep=range ...] — writes the version field and pins the
// given dependencies. `npm version` fails inside a workspace member, so this edits the file itself.
const fs = require("node:fs");

const [file, version, ...pins] = process.argv.slice(2);
const j = JSON.parse(fs.readFileSync(file, "utf8"));
j.version = version;
for (const pin of pins) {
  const at = pin.lastIndexOf("=");
  const dep = pin.slice(0, at);
  if (!j.dependencies?.[dep]) throw new Error(`${file} has no dependency ${dep} to pin`);
  j.dependencies[dep] = pin.slice(at + 1);
}
fs.writeFileSync(file, `${JSON.stringify(j, null, 2)}\n`);
