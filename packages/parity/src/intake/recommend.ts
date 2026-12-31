/**
 * Which FastStore target a store gets, from what we can open of it. Pure: the detection returns it and the intake form
 * shows it; the person can always pick the other one, which comes back with its own reason.
 *
 * The rule is what each target needs to render, not a preference:
 *   - `faststore-v4` fetches its CMS content from the client's VTEX account at runtime (the Headless CMS). Without
 *     access to that account's configuration it builds and renders nothing of the store.
 *   - `faststore-deco-file` keeps its content as decofiles in the repository and reads only the store's public
 *     commerce APIs: it renders with no access to anything but the live site.
 * So access to the VTEX configuration is what decides. The source repository alone does not open the account, and an
 * access nobody stated is not assumed: both recommend the target that renders without it.
 */

/** What the person said about one access: `yes`, `none`, or nothing (absent). */
export type Access = "yes" | "none" | undefined;

export interface FastStoreRecommendation {
  target: "faststore-v4" | "faststore-deco-file";
  reason: string;
  /** The target not recommended, and what choosing it takes. */
  other: { target: "faststore-v4" | "faststore-deco-file"; reason: string };
}

const V4_NEEDS =
  "FastStore v4 renders its pages from the client's VTEX account (the Headless CMS), so it needs access to that account's configuration";
const DECO_FILE =
  "FastStore + decofile keeps the content as decofiles in the repository and reads only the store's public commerce APIs, so it renders with nothing but the live site";

export function recommendFastStoreTarget(access: {
  /** The store's source repository (the intake's `source.codeAccess`: `repo` is `yes`). */
  repo?: Access;
  /** The store's VTEX IO configuration: its account's admin, where its content and settings are. */
  config?: Access;
}): FastStoreRecommendation {
  if (access.config === "yes")
    return {
      target: "faststore-v4",
      reason: `We have access to the store's VTEX configuration${access.repo === "yes" ? " and its repository" : ""}: ${V4_NEEDS}, and keeps the VTEX-native editing the client already knows.`,
      other: {
        target: "faststore-deco-file",
        reason: `${DECO_FILE}; the client then edits in Deco Studio.`,
      },
    };
  const why =
    access.config === "none"
      ? access.repo === "yes"
        ? "We have the repository but not the store's VTEX configuration, and the repository alone does not open the account"
        : "We have neither the store's repository nor its VTEX configuration"
      : "Access to the store's VTEX configuration was not stated, so it is not assumed";
  return {
    target: "faststore-deco-file",
    reason: `${why}: ${DECO_FILE}.`,
    other: {
      target: "faststore-v4",
      reason: `${V4_NEEDS}: choose it once that access is granted.`,
    },
  };
}

/** The intake's `source.codeAccess` as an `Access`. */
export const repoAccess = (codeAccess: "repo" | "none" | undefined): Access =>
  codeAccess === "repo" ? "yes" : codeAccess === "none" ? "none" : undefined;
