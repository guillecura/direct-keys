/**
 * The real server on a port of this machine, for the Swift and Kotlin clients' tests: they start it themselves
 * (`node test/serve.ts`), read its address from its first line, and it goes when they do (its stdin closes).
 *
 * Nobody signs in here: the session is `Authorization: Bearer <user id, percent-encoded>|<signed in at, ms>`. It must
 * never face anything but a test. Its clock starts at the machine's and moves when asked:
 *
 *   POST /test/advance?ms=…    GET /test/events    POST /test/delete?user=…    POST /test/down?on=1
 *   POST /test/lose            the next POST is done, and its answer never comes
 */
import { createServer } from "node:http";
import { createKeyServer, memoryStore, type KeyEvent } from "../src/index.ts";

let ahead = 0;
let down = false;
let lose = false;
const now = () => Date.now() + ahead;
const events: KeyEvent[] = [];
const server = createKeyServer({
  store: memoryStore(),
  now,
  audit: (e) => void events.push(e),
  authorize: (req) => {
    const [user, at] = (req.headers.get("authorization") ?? "").replace(/^Bearer /, "").split("|");
    return user ? { userId: decodeURIComponent(user), signedInAt: at === "now" ? now() : Number(at) } : null;
  },
});

const http = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const say = (status: number, body: unknown) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (url.pathname === "/test/advance") return say(200, { now: (ahead += Number(url.searchParams.get("ms"))) });
  if (url.pathname === "/test/events") return say(200, events);
  if (url.pathname === "/test/delete") return say(200, { had: await server.deleteUser(url.searchParams.get("user")!) });
  if (url.pathname === "/test/down") return say(200, { down: (down = url.searchParams.get("on") === "1") });
  if (url.pathname === "/test/lose") return say(200, { lose: (lose = true) });
  if (down) return say(503, { error: "down" });
  const answer = await server.fetch(new Request(url, {
    method: req.method,
    headers: Object.entries(req.headers).filter((h): h is [string, string] => typeof h[1] === "string"),
    body: req.method === "GET" ? undefined : Buffer.concat(chunks),
  }));
  if (lose && req.method === "POST") {
    lose = false;
    return void req.socket.destroy();
  }
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
http.listen(0, "127.0.0.1", () => console.log(`http://127.0.0.1:${(http.address() as { port: number }).port}/keys`));
process.stdin.resume().on("end", () => process.exit());
