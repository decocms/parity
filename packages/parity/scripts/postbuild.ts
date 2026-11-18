import { chmodSync, cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const target = "dist/cli.js";
const shebang = "#!/usr/bin/env node\n";

const current = readFileSync(target, "utf8");
if (!current.startsWith("#!")) {
  writeFileSync(target, shebang + current);
}
chmodSync(target, 0o755);

// The cockpit app `parity hub` serves. `files: ["dist"]` is what puts it in the tarball; an
// absent build must fail the package build, not ship a hub that quietly falls back to /lite.
const cockpit = "../cockpit/dist";
if (!existsSync(`${cockpit}/index.html`)) {
  console.error(`postbuild: ${cockpit}/index.html is missing — build packages/cockpit first`);
  process.exit(1);
}
rmSync("dist/cockpit", { recursive: true, force: true });
// `sample/` is the app's offline demo data; the hub always has real URLs or says it has none.
cpSync(cockpit, "dist/cockpit", {
  recursive: true,
  filter: (src) => !src.endsWith("/sample") && !src.includes("/sample/"),
});

console.log(`postbuild: shebang + chmod +x on ${target}; cockpit app → dist/cockpit`);
