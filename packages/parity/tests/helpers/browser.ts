/** The least a browser does: keeps cookies (dropping expired ones) and never follows a redirect by itself. Remembers all it received. */
export class Browser {
  jar = new Map<string, string>();
  setCookies: string[] = [];
  received = "";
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
  write(path: string, method = "POST", body: unknown = {}) {
    return this.go(path, {
      method,
      headers: { origin: this.origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  /** /auth/login, then Studio, and the callback URL it sends back; not opened yet. */
  async askStudio(ret = "/"): Promise<string> {
    const a = await this.go(`/auth/login?return=${encodeURIComponent(ret)}`);
    const b = await this.go(a.headers.get("location") as string);
    return b.headers.get("location") as string;
  }
  async signIn(ret?: string) {
    return (await this.go(await this.askStudio(ret))).headers.get("location");
  }
  session = async () => (await this.go("/auth/session")).json();
}
