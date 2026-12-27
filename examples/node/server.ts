// node server.ts  (Node 22.18+ runs TypeScript as it is; npm install direct-keys direct-auth pg)
//
// The server beside direct-auth on one Postgres: direct-auth says who the request is and when they signed in, and the
// app's own log hears of every key handed over. With another sign-in, `authorize` is the only thing that changes.
//
// The table the log goes in, once (`npx direct-keys sql` prints the ones direct-keys makes by itself):
//
//   create table if not exists key_events (
//     id bigint generated always as identity primary key, user_id text not null, type text not null, detail jsonb not null, at timestamptz not null default now()
//   );
import pg from "pg";
import { authFromEnv, createAuthServer } from "direct-auth";
import { pgSql } from "direct-auth/postgres";
import { createKeyServer } from "direct-keys";
import { pgStore } from "direct-keys/postgres";
import { listen } from "./listen.ts";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });

const keys = createKeyServer({
  store: pgStore(pool),
  // One that throws (the database down) is "it couldn't be asked", and null is "nobody": they are told apart.
  authorize: async (req) => {
    const token = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "");
    const session = token ? await auth.auth.signedIn(token) : null;
    // When the session began, which is when they signed in: a refreshed token is new, and this isn't.
    return session && { userId: session.userId, signedInAt: session.sessionCreatedAt };
  },
  // Waited for before a key is handed over, or another put in its place: write it down here, and send the message from a
  // queue (direct-push's outbox, say). If this throws, it doesn't happen.
  audit: async (event) => {
    await pool.query("insert into key_events (user_id, type, detail) values ($1, $2, $3)", [event.userId, event.type, JSON.stringify(event)]);
  },
  observe: (event) => console.error("keys", event),
});

const auth = await createAuthServer({
  sql: pgSql(pool),
  ...authFromEnv(process.env),
  // Deleting the account destroys half B: what is left in the person's cloud opens nothing.
  onDelete: async (user) => void (await keys.deleteUser(user.id)),
});

listen(Number(process.env.PORT ?? 8787), (req, address) =>
  /^\/keys(\/|$)/.test(new URL(req.url).pathname) ? keys.fetch(req) : auth.fetch(req, { remoteAddr: { hostname: address } }));

// Once an hour: what waited out its time is destroyed.
setInterval(() => void keys.prune().catch((e) => console.error("keys prune", e)), 60 * 60 * 1000).unref();
