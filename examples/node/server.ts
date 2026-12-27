// node server.ts  (Node 22.18+ runs TypeScript as it is; npm install direct-keys direct-auth pg)
//
// The server beside direct-auth on one Postgres: direct-auth says who the request is and when they signed in, and the
// app's own log hears of every key handed over. With another sign-in, `authorize` is the only thing that changes.
import { createServer } from "node:http";
import pg from "pg";
import { authFromEnv, createAuthServer } from "direct-auth";
import { pgSql } from "direct-auth/postgres";
import { createKeyServer } from "direct-keys";
import { pgStore } from "direct-keys/postgres";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const keys = createKeyServer({
  store: pgStore(pool),
  authorize: async (req) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const session = token ? await auth.auth.signedIn(token) : null;
    // When the session began, which is when they signed in: a refreshed token is new, and this isn't.
    return session && { userId: session.userId, signedInAt: session.sessionCreatedAt };
  },
  // Waited for before a key is handed over: write it down here, and send the message from a queue (direct-push's
  // outbox, say). If this throws, nothing is handed over.
  audit: async (event) => {
    await pool.query("insert into key_events (user_id, type, detail, at) values ($1, $2, $3, now())", [event.userId, event.type, JSON.stringify(event)]);
  },
  observe: (event) => console.error("keys", event),
});

const auth = await createAuthServer({
  sql: pgSql(pool),
  ...authFromEnv(process.env),
  // Deleting the account destroys half B: what is left in the person's cloud opens nothing.
  onDelete: async (user) => void (await keys.deleteUser(user.id)),
});

// node:http in, Request → Response out: both servers speak the web's own types, as they do on every platform.
const http = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) if (value !== undefined) headers.set(name, String(value));
  const request = new Request(`http://${req.headers.host ?? "localhost"}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: req.method === "GET" || req.method === "HEAD" ? undefined : Buffer.concat(chunks),
  });
  const answer = /^\/keys(\/|$)/.test(new URL(request.url).pathname) ? await keys.fetch(request) : await auth.fetch(request, { remoteAddr: { hostname: req.socket.remoteAddress } });
  res.writeHead(answer.status, Object.fromEntries(answer.headers));
  res.end(Buffer.from(await answer.arrayBuffer()));
});
http.listen(Number(process.env.PORT ?? 8787));

// Once an hour: what waited out its time is destroyed.
setInterval(() => void keys.prune().catch((e) => console.error("keys prune", e)), 60 * 60 * 1000).unref();
