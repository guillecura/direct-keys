-- What the functions/keys example needs beside the tables direct-keys makes by itself (`npx direct-keys sql` prints
-- those). It can go in before or after them, and run again.

-- Where `audit` writes, and what the messages to the person are sent from. Without this table no first key is made, and
-- none is handed over: nobody would hear of it. Row level security with no policies: only the server reads it.
create table if not exists public.key_events (
  id bigint generated always as identity primary key,
  user_id text not null,
  type text not null,
  detail jsonb not null,
  at timestamptz not null default now()
);
alter table public.key_events enable row level security;
revoke all on public.key_events from anon, authenticated;

-- Half B goes with the account, however the account goes.
create or replace function public.forget_keys() returns trigger language plpgsql security definer set search_path = '' as $$
begin
  -- The server makes its tables on its first use: until then there is nothing to destroy, and no deletion to stop.
  if to_regclass('public.keys_records') is not null then
    delete from public.keys_records where user_id = old.id::text;
  end if;
  return old;
end $$;

create or replace trigger forget_keys after delete on auth.users for each row execute function public.forget_keys();
