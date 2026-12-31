/** One hub process of `hub-killed.test.ts`: `bun hub-killed.child.ts <dir> <work> <point>`. Prints `OUT <outcome>`. */
import { type Point, hub } from "./hub-killed.world.ts";

const [dir = "", work = "", point = "none"] = process.argv.slice(2);
const out = await hub(dir, work, point as Point);
console.log(`OUT ${JSON.stringify(out)}`);
