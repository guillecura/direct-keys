/** The examples, run: the parts of them that somebody else's server could be brought down, or let in, by. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { connect, type AddressInfo } from "node:net";
import { listen } from "../examples/node/listen.ts";
import { createKeyServer, memoryStore, type Session } from "../src/index.ts";
import { ANA, DAY, opened, T0, world } from "./helpers.ts";

/** `session()` as the Supabase example has it, over an Auth server and a database made up here. */
function supabaseSession(o: { status?: number; sessions?: Record<string, { user_id: string; created_at: Date }> }) {
  const source = readFileSync(new URL("../examples/supabase/functions/keys/index.ts", import.meta.url), "utf8");
  const body = stripTypeScriptTypes(source.slice(source.indexOf("async function session")));
  const sql = async (_: TemplateStringsArray, id: string | null, user: string) => {
    const row = o.sessions?.[id ?? ""];
    return row?.user_id === user ? [row] : [];
  };
  const fetch = async (url: string) => {
    assert.equal(url, "https://project.supabase.co/auth/v1/user");
    return new Response(JSON.stringify({ id: ANA }), { status: o.status ?? 200 });
  };
  const Deno = { env: { get: (name: string) => (name === "SUPABASE_URL" ? "https://project.supabase.co" : "anon") } };
  return new Function("fetch", "sql", "Deno", `${body}; return session;`)(fetch, sql, Deno) as (req: Request) => Promise<Session | null>;
}
const bearer = (claims: unknown) => new Request("https://x", { headers: { authorization: `Bearer h.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.s` } });

test("Supabase: a session is as old as when it began, whatever was done with it since", async () => {
  const began = new Date(T0 - 90 * DAY);
  const session = supabaseSession({ sessions: { s1: { user_id: ANA, created_at: began } } });
  // The token of a session of 90 days ago whose holder enrolled a second factor of their own a moment ago.
  const now = T0 / 1000;
  const token = bearer({ sub: ANA, session_id: "s1", iat: now, aal: "aal2", amr: [{ method: "totp", timestamp: now }, { method: "otp", timestamp: now - 90 * 86_400 }] });
  assert.deepEqual(await session(token), { userId: ANA, signedInAt: began });
  const w = world({ authorize: (req) => (req.headers.get("x-stolen") ? session(token) : { userId: ANA, signedInAt: T0 }) });
  const phone = w.device();
  opened(await phone.open());
  const real = w.server.fetch;
  w.server.fetch = (req) => { const headers = new Headers(req.headers); headers.set("x-stolen", "1"); return real(new Request(req, { headers })); };
  assert.equal((await w.device({ personal: phone.personal }).open()).state, "sign-in", "with the person's cloud in hand");
  assert.equal((await w.device().keys.startOver()).state, "sign-in");
  // Signed out, or somebody else's: nobody.
  for (const claims of [{ session_id: "gone" }, {}]) assert.equal(await session(bearer(claims)), null);
  assert.equal(await session(new Request("https://x")), null);
});

test("Supabase: Auth saying no is nobody, and Auth being down isn't", async () => {
  for (const status of [401, 403]) assert.equal(await supabaseSession({ status })(bearer({})), null);
  for (const status of [429, 500, 503]) await assert.rejects(supabaseSession({ status })(bearer({})), new RegExp(String(status)));
});

test("Node: a request that isn't one gets a 400, a body nobody asked for isn't kept, and the process goes on", async () => {
  const keys = createKeyServer({ store: memoryStore(), authorize: () => null, audit: null });
  const http = listen(0, (req) => (new URL(req.url).pathname === "/broken" ? Promise.reject(new Error("a handler's own")) : keys.fetch(req)), "127.0.0.1");
  const quiet = console.error;
  console.error = () => undefined;
  try {
    await new Promise((ok) => http.once("listening", ok));
    const { port } = http.address() as AddressInfo;
    const raw = (text: string) => new Promise<string>((ok) => {
      const s = connect(port, "127.0.0.1", () => s.write(text));
      let got = "";
      s.on("data", (d) => (got += d));
      s.on("close", () => ok(got.split("\r\n")[0]!));
    });
    assert.equal(await raw("GET /keys HTTP/1.1\r\nHost: [\r\nConnection: close\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assert.equal(await raw("TRACE /keys HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), "HTTP/1.1 400 Bad Request");
    assert.equal(await raw("GET /broken HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), "HTTP/1.1 500 Internal Server Error");
    // 64 MB said, and none of it waited for: with no session the answer is there before the body is.
    assert.equal(await raw(`POST /keys/release HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: ${64 << 20}\r\nConnection: close\r\n\r\n{`), "HTTP/1.1 401 Unauthorized");
    const res = await fetch(`http://127.0.0.1:${port}/keys/release`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    assert.deepEqual([res.status, await res.json()], [401, { error: "unauthorized" }]);
  } finally {
    console.error = quiet;
    http.closeAllConnections();
    http.close();
  }
});
