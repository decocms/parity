// Prints the version to publish for the package in <dir>: its package.json version when that is
// ahead of npm (an intentional minor/major), otherwise npm's latest with the patch bumped. A package
// npm has never seen counts as 0.0.0, so its first publish uses the package.json version.
const cp = require("node:child_process");
const path = require("node:path");

const dir = process.argv[2];
const { name, version: local } = require(path.resolve(dir, "package.json"));
let npmv = "0.0.0";
try {
  const o = cp
    .execSync(`npm view ${name} version`, { encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] })
    .trim();
  if (o) npmv = o;
} catch {}
const parts = (v) => v.split("-")[0].split(".").map(Number);
const cmp = (a, b) => {
  const A = parts(a);
  const B = parts(b);
  for (let i = 0; i < 3; i++) if ((A[i] || 0) !== (B[i] || 0)) return (A[i] || 0) - (B[i] || 0);
  return 0;
};
if (cmp(local, npmv) > 0) console.log(local);
else {
  const p = parts(npmv);
  p[2]++;
  console.log(p.join("."));
}
