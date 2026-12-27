// direct-keys as a Supabase Edge Function: `supabase functions deploy keys --no-verify-jwt` (it checks the session
// itself, and pg_cron calls /functions/v1/keys/prune with the cron secret, which is no JWT).
//
// The apps' address is https://<project-ref>.supabase.co/functions/v1/keys. The tables go in the project's own Postgres
// (keys_records, keys_limits), with row level security on and no policies: the Data API can't reach them. The table that
// `audit` writes in is in ../../migrations.
import postgres from "npm:postgres@3";
import { createKeyServer, type Session } from "npm:direct-keys@0.1.0";
import { postgresJsStore } from "npm:direct-keys@0.1.0/postgres";

// The pooler takes no prepared statements.
const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false });

const server = createKeyServer({
  store: postgresJsStore(sql),
  authorize: session,
  // Waited for before a key is handed over, or another put in its place: a row here, and the message to the person from
  // whatever reads the table.
  audit: async (event) => {
    await sql`insert into public.key_events (user_id, type, detail) values (${event.userId}, ${event.type}, ${sql.json({ ...event })})`;
  },
  observe: (event) => console.error("keys", JSON.stringify(event)),
});

Deno.serve(async (req) => {
  if (new URL(req.url).pathname.endsWith("/prune")) {
    const secret = Deno.env.get("KEYS_CRON_SECRET");
    if (!secret || req.headers.get("authorization") !== `Bearer ${secret}`) return new Response(null, { status: 401 });
    return Response.json({ changed: await server.prune() });
  }
  return server.fetch(req);
});

/** Whose session it is, and when they signed in, from Supabase Auth. */
async function session(req: Request): Promise<Session | null> {
  const authorization = req.headers.get("authorization");
  if (!authorization) return null;
  // Asked rather than read from the token alone: an account that was deleted, or signed out, is nobody at once.
  const res = await fetch(`${Deno.env.get("SUPABASE_URL")}/auth/v1/user`, { headers: { authorization, apikey: Deno.env.get("SUPABASE_ANON_KEY")! } });
  if (!res.ok) {
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) return null;
    // Too many requests, or Auth down: it couldn't be asked, which isn't "nobody". Thrown, so the phones go on with the
    // key they have.
    throw new Error(`Supabase Auth answered ${res.status}`);
  }
  const { id } = (await res.json()) as { id: string };
  // When this session began, which is when the person signed in. Never the token's `iat`: a refreshed token has a new
  // one, and nobody signed in. Nor its `amr`: whoever has an old session can add a second factor of their own to it, and
  // that counts as of now.
  const claims = JSON.parse(atob(authorization.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as { session_id?: string };
  const [row] = await sql`select created_at from auth.sessions where id = ${claims.session_id ?? null} and user_id = ${id}`;
  return row ? { userId: id, signedInAt: row.created_at as Date } : null;
}
