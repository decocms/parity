import { describe, expect, it, vi } from "vitest";
import { adminUrl, type Config, type ManageCaller } from "../../src/client.ts";
import { openCommand } from "../../src/commands/open.ts";
import { stdout, useTarget } from "./env.ts";

useTarget();

const B1 = "4e3779e5-4065-423d-939f-aaa8675e83cb";
const entries: ManageCaller = async <T>() =>
  ({ entries: [{ id: "e1", name: "Home", contentTypeId: "home", storeId: "store1" }] }) as T;

describe("adminUrl", () => {
  it("usa a rota do proprio Admin, com main pelo id literal 'main'", () => {
    const cfg: Pick<Config, "account" | "store"> = { account: "acme", store: "store1" };
    expect(adminUrl(cfg, { branchId: "main", contentType: "home", entryId: "e1" })).toBe(
      "https://acme.myvtex.com/admin/content-platform/branches/main/form/store1/home/entries/e1",
    );
    expect(adminUrl(cfg)).toBe("https://acme.myvtex.com/admin/content-platform/branches");
  });
});

describe("open", () => {
  it("descobre o content type e imprime a URL da entry no branch", async () => {
    const browse = vi.fn();
    expect(await openCommand({ entry: "e1", branch: B1, print: true }, entries, browse)).toBe(0);
    expect(stdout()).toBe(
      `https://acme.myvtex.com/admin/content-platform/branches/${B1}/form/store1/home/entries/e1`,
    );
    expect(browse).not.toHaveBeenCalled();
  });

  it("sem TTY so imprime — o shell do agente nao tem tela", async () => {
    const browse = vi.fn();
    const tty = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    try {
      expect(await openCommand({ entry: "e1" }, entries, browse)).toBe(0);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
    }
    expect(browse).not.toHaveBeenCalled();
  });

  it("num TTY abre o browser", async () => {
    const browse = vi.fn();
    const tty = process.stdout.isTTY;
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    try {
      expect(await openCommand({ entry: "e1", contentType: "home" }, entries, browse)).toBe(0);
    } finally {
      Object.defineProperty(process.stdout, "isTTY", { value: tty, configurable: true });
    }
    expect(browse).toHaveBeenCalledWith(
      expect.stringContaining("/branches/main/form/store1/home/entries/e1"),
    );
  });

  it("entry desconhecida falha em vez de abrir uma pagina quebrada", async () => {
    const browse = vi.fn();
    expect(await openCommand({ entry: "nope" }, entries, browse)).toBe(1);
    expect(browse).not.toHaveBeenCalled();
  });
});
