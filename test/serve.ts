/**
 * The real server on a port of this machine, for the Swift and Kotlin clients' tests: they start it themselves
 * (`node test/serve.ts`), read its address from its first line, and it goes when they do (its stdin closes).
 *
 * Nobody signs in here: the session is `Authorization: Bearer <user id, percent-encoded>|<signed in at, ms>`. It must
 * never face anything but a test. Its clock starts at the machine's and moves when asked:
 *
 *   POST /test/advance?ms=…              its clock moved on that much (0 to only ask), and what it says then
 *   GET /test/events    POST /test/delete?user=…    POST /test/down?on=1
 *   POST /test/move?on=1                 the API answers that it is elsewhere, and does answer there
 *   POST /test/lose                      the next POST is done, and its answer never comes
 *   POST /test/late, POST /test/land     the next POST isn't answered, nor done until it is told to land
 *   POST /test/hold?user=…, POST /test/held, POST /test/free
 *                                        that person's next GET is answered, and the answer waits to be freed; `held`
 *                                        says when there is one waiting
 *   POST /test/ways                      every way a phone may find things, each with an account of its own as it is there,
 *                                        and what the TypeScript client says from it
 *   POST /test/keep?user=…&as=…, POST /test/put?user=…&as=…
 *                                        that person's record kept under a name, and put back: the database of another day
 */
import { createServer } from "node:http";
import { createKeyServer, memoryStore, type KeyEvent, type KeyRecord } from "../src/index.ts";

let ahead = 0;
let down = false;
let lose = false;
let late = false;
let moved = false;
let landing: Request | null = null;
const gate = () => {
  let open = () => {};
  return { passed: new Promise<void>((yes) => (open = yes)), open: () => open() };
};
let hold = { user: "", waiting: gate(), free: gate() };
const now = () => Date.now() + ahead;
const events: KeyEvent[] = [];
const kept = new Map<string, KeyRecord | null>();
const store = memoryStore();
const many = { max: 1e9, windowMs: 3_600_000 };
const server = createKeyServer({
  store,
  now,
  // Thousands of calls for the same person, one after another. The limits have their own tests.
  limits: { releases: many, misses: many, changes: many },
  audit: (e) => void events.push(e),
  authorize: (req) => {
    const [user, at] = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "").split("|");
    return user ? { userId: decodeURIComponent(user), signedInAt: at === "now" ? now() : Number(at) } : null;
  },
});

/** The ways as test/ways.ts has them, each for a person of its own; the TypeScript client's answer (`said`), and what there is after it (`left`). */
async function answers() {
  const { left, phoneIn, said, ways } = await import("./ways.ts");
  const out = [];
  for (const [n, way] of ways.entries()) {
    const userId = `way-${n}`;
    const p = await phoneIn(way, userId, now());
    const { record, ...start } = p.start;
    if (record) await store.write(userId, record, null);
    const r = said(await p.run(), p.id);
    out.push({ ...way, userId, ...start, said: r, left: left(p.local.text ? JSON.parse(p.local.text) : null, await p.w.server.status(userId), p.id) });
  }
  return out;
}

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const say = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  const asked = (name: string) => url.searchParams.get(name);
  if (url.pathname === "/test/advance") {
    ahead += Number(asked("ms"));
    return say(200, { now: now() });
  }
  if (url.pathname === "/test/events") return say(200, events);
  if (url.pathname === "/test/ways") return say(200, await answers());
  if (url.pathname === "/test/delete") return say(200, { had: await server.deleteUser(asked("user")!) });
  if (url.pathname === "/test/down") return say(200, { down: (down = asked("on") === "1") });
  if (url.pathname === "/test/lose") return say(200, { lose: (lose = true) });
  if (url.pathname === "/test/late") return say(200, { late: (late = true) });
  if (url.pathname === "/test/land") return say(200, { status: landing && (await server.fetch(landing)).status });
  if (url.pathname === "/test/hold") return say(200, { hold: (hold = { user: asked("user")!, waiting: gate(), free: gate() }).user });
  if (url.pathname === "/test/held") return say(200, { held: await hold.waiting.passed });
  if (url.pathname === "/test/free") return say(200, { free: hold.free.open() });
  if (url.pathname === "/test/move") return say(200, { moved: (moved = asked("on") === "1") });
  if (url.pathname === "/test/keep" || url.pathname === "/test/put") {
    const [user, name] = [asked("user")!, `${asked("user")} ${asked("as")}`];
    const there = await store.read(user);
    if (url.pathname === "/test/keep") kept.set(name, there?.record ?? null);
    else if (kept.get(name)) await store.write(user, kept.get(name)!, there?.rev ?? null);
    else if (there) await store.remove(user, there.rev);
    return say(200, {});
  }
  if (down) return say(503, { error: "down" });
  if (url.pathname.startsWith("/elsewhere/")) url.pathname = url.pathname.slice("/elsewhere".length);
  else if (moved) return void res.writeHead(308, { location: `/elsewhere${url.pathname}` }).end();
  const request = new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string"),
    body: req.method === "GET" ? undefined : Buffer.concat(chunks),
  });
  if (late && req.method === "POST") {
    late = false;
    landing = request;
    return void req.socket.destroy();
  }
  const answer = await server.fetch(request);
  if (lose && req.method === "POST") {
    lose = false;
    return void req.socket.destroy();
  }
  if (hold.user && req.method === "GET" && req.headers.authorization?.startsWith(`Bearer ${hold.user}|`)) {
    hold.user = "";
    hold.waiting.open();
    await hold.free.passed;
  }
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
http.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${(http.address() as { port: number }).port}/keys`));
process.stdin.resume().on("end", () => process.exit());
