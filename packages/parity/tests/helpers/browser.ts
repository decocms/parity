/** The least a browser does: keeps cookies (dropping expired ones) and never follows a redirect by itself. Remembers all it received. */
export class Browser {
  jar = new Map<string, string>();
  setCookies: string[] = [];
  received = "";
  /** The organization the open page was loaded in, which it says with every call of its own. */
  page: string | undefined;
  constructor(readonly origin: string) {}
  async go(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    const url = new URL(path, this.origin);
    const r = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        ...(url.origin === this.origin
          ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") }
          : {}),
        ...init.headers,
      },
    });
    if (url.origin === this.origin) {
      for (const c of r.headers.getSetCookie()) {
        this.setCookies.push(c);
        const [k, v] = (c.split(";")[0] as string).split("=") as [string, string];
        if (/Max-Age=0/.test(c)) this.jar.delete(k);
        else this.jar.set(k, v);
      }
      if (!r.headers.get("content-type")?.includes("event-stream"))
        this.received += `${JSON.stringify([...r.headers])}${await r.clone().text()}`;
    }
    return r;
  }
  async write(path: string, method = "POST", body: unknown = {}) {
    const r = await this.go(path, {
      method,
      headers: {
        origin: this.origin,
        "content-type": "application/json",
        ...(this.page ? { "x-parity-page-org": this.page } : {}),
      },
      body: JSON.stringify(body),
    });
    if (path === "/auth/org" && r.ok) await this.open();
    return r;
  }
  /** Loads the app: from here on the page belongs to the session's organization. */
  async open() {
    this.page = (await this.session()).person?.org.id;
  }
  /** /auth/login, then Studio, and the callback URL it sends back; not opened yet. */
  async askStudio(ret = "/"): Promise<string> {
    const a = await this.go(`/auth/login?return=${encodeURIComponent(ret)}`);
    const b = await this.go(a.headers.get("location") as string);
    return b.headers.get("location") as string;
  }
  async signIn(ret?: string) {
    const to = (await this.go(await this.askStudio(ret))).headers.get("location");
    await this.open();
    return to;
  }
  session = async () => (await this.go("/auth/session")).json();
}
