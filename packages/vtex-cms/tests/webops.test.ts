import { describe, expect, it } from "vitest";
import type { Config } from "../src/client.ts";
import {
  type WebopsCaller,
  type WebopsRequest,
  createSecret,
  deleteSecret,
  getDeployment,
  getDeploymentStep,
  listDeployments,
  listSecretKeys,
  maskValue,
  parseAssignments,
  planEnvChanges,
  redeploy,
  resolveProject,
  updateSecret,
} from "../src/webops.ts";

const cfg: Config = { account: "acme", store: "", token: "tok" };

function recorder(answer: (req: WebopsRequest) => unknown = () => ({})) {
  const calls: WebopsRequest[] = [];
  const call: WebopsCaller = async <T>(_c: Config, req: WebopsRequest) => {
    calls.push(req);
    return answer(req) as T;
  };
  return { calls, call };
}

describe("resolveProject", () => {
  it("returns the only project of the account", async () => {
    const { call, calls } = recorder(() => [{ id: "p1", name: "Store" }]);
    await expect(resolveProject(cfg, undefined, call)).resolves.toMatchObject({ id: "p1" });
    expect(calls[0]?.path).toBe("account/acme/projects");
  });

  it("refuses to guess between several projects", async () => {
    const { call } = recorder(() => [{ id: "p1" }, { id: "p2" }]);
    await expect(resolveProject(cfg, undefined, call)).rejects.toThrow(/--project/);
    await expect(resolveProject(cfg, "p2", call)).resolves.toMatchObject({ id: "p2" });
  });

  it("fails when the account has no project", async () => {
    const { call } = recorder(() => []);
    await expect(resolveProject(cfg, undefined, call)).rejects.toThrow(/no FastStore WebOps/);
  });
});

describe("secret calls", () => {
  it("lists keys from the secrets payload", async () => {
    const { call } = recorder(() => ({
      secrets: [{ key: "A", type: "text" }],
      secretsVersion: "v",
    }));
    await expect(listSecretKeys(cfg, "p1", call)).resolves.toEqual([{ key: "A", type: "text" }]);
  });

  it("sends the shapes the WebOps Admin sends", async () => {
    const { call, calls } = recorder();
    await createSecret(cfg, "p1", "NEXT_PUBLIC_STORE_ID", "acme", call);
    await updateSecret(cfg, "p1", "A B", "2", "text", call);
    await updateSecret(cfg, "p1", "S", "3", "secret", call);
    await deleteSecret(cfg, "p1", "A", call);
    await redeploy(cfg, "p1", "d1", call);
    expect(calls).toEqual([
      {
        path: "projects/p1/secrets",
        method: "POST",
        body: { secretKey: "NEXT_PUBLIC_STORE_ID", secretValue: "acme", secretType: "text" },
      },
      {
        path: "projects/p1/secrets/A%20B",
        method: "PUT",
        body: { newSecretKey: "A B", newSecretValue: "2", newSecretType: "text" },
      },
      {
        path: "projects/p1/secrets/S",
        method: "PUT",
        body: { newSecretKey: "S", newSecretValue: "3", newSecretType: "secret" },
      },
      { path: "projects/p1/secrets/A", method: "DELETE" },
      { path: "projects/p1/deployments/d1/redeploy", method: "POST" },
    ]);
  });
});

describe("parseAssignments", () => {
  it("reads KEY=value pairs and dotenv lines", () => {
    const parsed = parseAssignments([
      "# comment",
      "",
      "export A=1",
      'B="two words"',
      "C='x=y'",
      "D=",
    ]);
    expect([...parsed]).toEqual([
      ["A", "1"],
      ["B", "two words"],
      ["C", "x=y"],
      ["D", ""],
    ]);
  });

  it("rejects lines that are not assignments", () => {
    expect(() => parseAssignments(["JUSTKEY"])).toThrow(/KEY=value/);
    expect(() => parseAssignments(["1BAD=x"])).toThrow(/Invalid variable name/);
  });
});

describe("planEnvChanges", () => {
  it("splits create, update and unchanged against the current values", () => {
    const plan = planEnvChanges(
      new Map([
        ["NEW", "1"],
        ["SAME", "s"],
        ["CHANGED", "b"],
      ]),
      new Map([
        ["SAME", "s"],
        ["CHANGED", "a"],
      ]),
    );
    expect(plan).toEqual([
      { key: "NEW", action: "create", value: "1" },
      { key: "SAME", action: "unchanged", value: "s" },
      { key: "CHANGED", action: "update", value: "b", previous: "a" },
    ]);
  });
});

describe("planEnvChanges with write-only secrets", () => {
  it("never calls a hidden value unchanged", () => {
    expect(planEnvChanges(new Map([["S", "x"]]), new Map([["S", null]]))).toEqual([
      { key: "S", action: "update", value: "x", previous: null },
    ]);
  });
});

describe("maskValue", () => {
  it("masks credentials and leaves plain config readable", () => {
    expect(maskValue("NEXT_PUBLIC_STORE_ID", "electroluxpe")).toBe("electroluxpe");
    expect(maskValue("VTEX_APP_TOKEN", "abcdefghijklmnop")).toBe("abc••••••••••nop");
    expect(maskValue("VTEX_APP_KEY", "vtexappkey-acme-XYZ")).not.toContain("acme");
    expect(maskValue("SENSEDIA_CLIENT_ID", "abc")).toBe("•••");
  });
});

describe("webops env set", () => {
  it("refuses empty values before calling the API", async () => {
    const { webopsEnvSetCommand } = await import("../src/commands/webops.ts");
    const { call, calls } = recorder();
    const errors: string[] = [];
    const original = console.error;
    console.error = (msg: string) => errors.push(String(msg));
    try {
      await expect(webopsEnvSetCommand(["A=1", "B="], {}, call)).resolves.toBe(1);
    } finally {
      console.error = original;
    }
    expect(calls).toEqual([]);
    expect(errors.join("\n")).toMatch(/empty values: B/);
  });
});

describe("deployment calls", () => {
  it("lists with the filters the Admin uses, newest first", async () => {
    const { call, calls } = recorder(() => ({ deployments: [{ id: "d1" }] }));
    await expect(
      listDeployments(cfg, "p1", { perPage: 3, environment: "production", branch: "main" }, call),
    ).resolves.toEqual([{ id: "d1" }]);
    expect(calls[0]?.path).toBe(
      "projects/p1/deployments?page=1&perPage=3&sortBy=desc&environment=production&branch=main",
    );
  });

  it("reads a deployment and one step's log", async () => {
    const { call, calls } = recorder(() => ({ id: "x", buildInfo: { logs: "line" } }));
    await getDeployment(cfg, "p1", "d1", call);
    await expect(getDeploymentStep(cfg, "p1", "d1", "s1", call)).resolves.toMatchObject({
      buildInfo: { logs: "line" },
    });
    expect(calls.map((c) => c.path)).toEqual([
      "projects/p1/deployments/d1",
      "projects/p1/deployments/d1/steps/s1",
    ]);
  });
});
