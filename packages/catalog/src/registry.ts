/**
 * Every module, by name. Registering one is the only edit outside its own directory; the command
 * line picks the pair (`--from <source> --to <target>`, `catalog assets … --to <sink>`).
 */
import type { Sink, Source, Target } from "./modules.ts";
import { decoTanstack } from "./sinks/deco-tanstack/index.ts";
import { vtex } from "./sources/vtex/index.ts";
import { nuvemshop } from "./targets/nuvemshop/index.ts";

export const sources: Record<string, Source> = { [vtex.name]: vtex };
export const targets: Record<string, Target> = { [nuvemshop.name]: nuvemshop };
export const sinks: Record<string, Sink> = { [decoTanstack.name]: decoTanstack };
