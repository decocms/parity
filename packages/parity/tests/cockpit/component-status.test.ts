import { describe, expect, it } from "vitest";
import type { LibComponent } from "../../../cockpit/src/lib/hub.ts";
import { notPorted, shownStatus } from "../../../cockpit/src/lib/progress.ts";
import { statusTone, statusWord } from "../../../cockpit/src/lib/strings.ts";

describe("the status a component shows", () => {
  const word = (status: string, verdict: string | null, measured = true) => statusWord(shownStatus({ status, verdict, measured }));
  it("is Pronto only when it was measured identical", () => {
    expect(word("done", "pass")).toBe("Pronto");
    expect(word("done", "fail")).toBe("Portado, difere");
    expect(word("done", null, false)).toBe("Portado, sem medição");
    expect(word("done", "inconclusive")).toBe("Portado, sem medição");
    // A QA approved or refused a pull request: nobody compared the component.
    expect(word("done", "pass", false)).toBe("Portado, sem medição");
    expect(word("done", "fail", false)).toBe("Portado, sem medição");
    expect(statusTone(shownStatus({ status: "done", verdict: "fail", measured: true }))).toBe("bad");
  });
  it("any other status is said as it is", () => {
    for (const s of ["pending", "as-is", "vanished"]) expect(shownStatus({ status: s, verdict: null })).toBe(s);
  });
});

describe("a page nobody ported", () => {
  const c = (name: string, status: string, scope = "page") => ({ name, status, scope, pages: ["/a"], verdict: null, inUse: true }) as unknown as LibComponent;
  it("is one whose own components have no code, whatever the header's state", () => {
    expect(notPorted("/a", [c("header", "done", "global"), c("hero", "pending")], [])).toBe(true);
    expect(notPorted("/a", [c("hero", "pending"), c("shelf", "done")], [])).toBe(false);
  });
  it("nothing known about the page is not a claim that it was not ported", () => {
    expect(notPorted("/a", [c("header", "pending", "global")], [])).toBe(false);
    expect(notPorted("/b", [c("hero", "pending")], [])).toBe(false);
  });
});
