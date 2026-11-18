// Run once (`bun scripts/gen-avatars.ts`); the SVGs are committed. Nothing draws at runtime.
// Each avatar is composed by hand as one team-photo series: deco-lime disc, black t-shirt shoulders with
// a small green "deco" wordmark, and a DiceBear "notionists" head (CC0) seeded by the persona's name so
// the face never changes. The persona colour is for chips and borders in the UI, never the background.
import { mkdirSync, writeFileSync } from "node:fs";
import { notionists } from "@dicebear/collection";
import { createAvatar } from "@dicebear/core";
import { PERSONAS } from "../src/lib/personas.ts";

const LIME = "#d0ec1a"; // deco brand green
const SHIRT = "#0b0b0b";
const out = new URL("../src/assets/agents/", import.meta.url);
mkdirSync(out, { recursive: true });

for (const [key, p] of Object.entries(PERSONAS)) {
  const raw = createAvatar(notionists, { seed: p.name, body: ["variant01"], bodyIcon: [], gesture: [], size: 96 }).toString();
  // Keep only the drawing: drop the outer <svg> and the licence <metadata> (NOTICE carries it).
  const head = raw.replace(/<metadata[\s\S]*?<\/metadata>/, "").replace(/^<svg[^>]*>/, "").replace(/<\/svg>$/, "");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" width="96" height="96"><defs><clipPath id="c"><circle cx="50" cy="50" r="50"/></clipPath></defs><g clip-path="url(#c)"><rect width="100" height="100" fill="${LIME}"/><svg x="-8" y="-6" width="116" height="116" viewBox="0 0 1744 1744">${head}</svg><path d="M-4 104V84C-4 70 14 62 36 60Q50 70 64 60C86 62 104 70 104 84V104Z" fill="${SHIRT}"/><text x="50" y="91" text-anchor="middle" font-family="system-ui,sans-serif" font-weight="700" font-size="9" fill="${LIME}">deco</text></g></svg>`;
  writeFileSync(new URL(`${key}.svg`, out), svg);
}
