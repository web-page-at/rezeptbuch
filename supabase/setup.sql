-- Rezeptbuch: gemeinsamer Speicher für Haushalte (Supabase)
-- Einmal im SQL-Editor des Supabase-Projekts ausführen.
-- Zugriff: Jedes Gerät meldet sich anonym an. Nur Mitglieder eines Haushalts sehen und ändern dessen Daten.
-- Beitreten geht nur mit dem Einladungscode des Haushalts.

create table if not exists public.households (
  id uuid primary key default gen_random_uuid(),
  invite_code text unique not null default upper(substr(md5(gen_random_uuid()::text), 1, 10)),
  created_at timestamptz not null default now()
);

create table if not exists public.members (
  household_id uuid not null references public.households on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  joined_at timestamptz not null default now(),
  primary key (household_id, user_id)
);

create table if not exists public.items (
  household_id uuid not null references public.households on delete cascade,
  kind text not null,
  id text not null,
  data jsonb,
  deleted boolean not null default false,
  updated_at timestamptz not null default now(),
  updated_by uuid,
  primary key (household_id, kind, id)
);
create index if not exists items_household_updated on public.items (household_id, updated_at);

-- Zugriff über die App nur für angemeldete Geräte; was genau erlaubt ist, regeln die Richtlinien unten
revoke all on public.households, public.members, public.items from anon;
grant select on public.households to authenticated;
grant select, delete on public.members to authenticated;
grant select, insert, update on public.items to authenticated;

alter table public.households enable row level security;
alter table public.members enable row level security;
alter table public.items enable row level security;

create or replace function public.is_member(h uuid) returns boolean
language sql security definer stable set search_path = public as $$
  select exists (select 1 from public.members where household_id = h and user_id = auth.uid());
$$;

drop policy if exists "Mitglieder lesen Haushalt" on public.households;
create policy "Mitglieder lesen Haushalt" on public.households for select using (public.is_member(id));

drop policy if exists "Mitglieder lesen Mitglieder" on public.members;
create policy "Mitglieder lesen Mitglieder" on public.members for select using (public.is_member(household_id));
drop policy if exists "Selbst austreten" on public.members;
create policy "Selbst austreten" on public.members for delete using (user_id = auth.uid());

drop policy if exists "Mitglieder lesen Daten" on public.items;
create policy "Mitglieder lesen Daten" on public.items for select using (public.is_member(household_id));
drop policy if exists "Mitglieder schreiben Daten" on public.items;
create policy "Mitglieder schreiben Daten" on public.items for insert with check (public.is_member(household_id));
drop policy if exists "Mitglieder ändern Daten" on public.items;
create policy "Mitglieder ändern Daten" on public.items for update using (public.is_member(household_id)) with check (public.is_member(household_id));

-- Zeitstempel und Autor setzt immer der Server
create or replace function public.items_touch() returns trigger
language plpgsql set search_path = public as $$
begin
  new.updated_at := clock_timestamp();
  new.updated_by := auth.uid();
  return new;
end $$;
drop trigger if exists items_touch on public.items;
create trigger items_touch before insert or update on public.items for each row execute function public.items_touch();

create or replace function public.create_household() returns json
language plpgsql security definer set search_path = public as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  insert into public.households default values returning * into h;
  insert into public.members (household_id, user_id) values (h.id, auth.uid());
  return json_build_object('id', h.id, 'code', h.invite_code);
end $$;

create or replace function public.join_household(code text) returns json
language plpgsql security definer set search_path = public as $$
declare h public.households;
begin
  if auth.uid() is null then raise exception 'Nicht angemeldet'; end if;
  select * into h from public.households where invite_code = upper(regexp_replace(code, '[^0-9A-Za-z]', '', 'g'));
  if h.id is null then raise exception 'Einladungscode ungültig'; end if;
  insert into public.members (household_id, user_id) values (h.id, auth.uid()) on conflict do nothing;
  return json_build_object('id', h.id, 'code', h.invite_code);
end $$;

revoke all on function public.create_household() from public, anon;
revoke all on function public.join_household(text) from public, anon;
revoke all on function public.is_member(uuid) from public, anon;
grant execute on function public.create_household() to authenticated;
grant execute on function public.join_household(text) to authenticated;
grant execute on function public.is_member(uuid) to authenticated;

-- Tageslimit für die KI-Erkennung (schützt das kostenlose Kontingent vor Missbrauch)
create table if not exists public.ai_usage (
  user_id uuid not null,
  day date not null default current_date,
  images int not null default 0,
  primary key (user_id, day)
);
alter table public.ai_usage enable row level security; -- keine Richtlinien: nur der Server darf zugreifen
revoke all on public.ai_usage from anon, authenticated;

create or replace function public.ai_take(uid uuid, n int) returns boolean
language plpgsql security definer set search_path = public as $$
declare used int; total int;
begin
  select coalesce(sum(images), 0) into total from public.ai_usage where day = current_date;
  select coalesce(max(images), 0) into used from public.ai_usage where user_id = uid and day = current_date;
  if used + n > 40 or total + n > 400 then return false; end if;
  insert into public.ai_usage (user_id, day, images) values (uid, current_date, n)
    on conflict (user_id, day) do update set images = public.ai_usage.images + n;
  return true;
end $$;
revoke all on function public.ai_take(uuid, int) from public, anon, authenticated;
grant execute on function public.ai_take(uuid, int) to service_role;

-- Live-Aktualisierung auf allen Geräten
do $$ begin
  alter publication supabase_realtime add table public.items;
exception when duplicate_object then null; end $$;

-- ===== Mitteilungen (Web Push) =====
-- Anmeldungen der Geräte für Mitteilungen; nur der Server (Funktion „notify“) greift zu
create table if not exists public.push_subs (
  endpoint text primary key,
  household_id uuid not null references public.households on delete cascade,
  user_id uuid not null references auth.users on delete cascade,
  member_id text,
  member_name text,
  p256dh text not null,
  auth text not null,
  created_at timestamptz not null default now()
);
create index if not exists push_subs_household on public.push_subs (household_id);
alter table public.push_subs enable row level security;
revoke all on public.push_subs from anon, authenticated;

-- Schlüssel für Mitteilungen; erzeugt die Funktion beim ersten Aufruf selbst
create table if not exists public.push_config (
  id int primary key default 1 check (id = 1),
  public_key text not null,
  private_key text not null,
  cron_secret text not null default replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '')
);
alter table public.push_config enable row level security;
revoke all on public.push_config from anon, authenticated;

-- Der Server (Funktion „notify“) braucht Lese- und Schreibrechte
grant select, insert, update, delete on public.push_subs, public.push_config to service_role;
grant select on public.members, public.items to service_role;

-- Jeden Morgen (7 Uhr Winterzeit / 8 Uhr Sommerzeit) fällige Aufgaben melden
create extension if not exists pg_cron;
create extension if not exists pg_net with schema extensions;
select cron.schedule('rezeptbuch-faellig', '0 6 * * *', $job$
  select net.http_post(
    url := 'https://srjszromdesrauutxszm.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select cron_secret from public.push_config where id = 1)),
    body := '{"action":"due"}'::jsonb
  );
$job$);

-- Aufgaben mit Uhrzeit: 30 Minuten vorher erinnern (alle 5 Minuten prüfen, jede Erinnerung nur einmal)
create table if not exists public.push_sent (
  key text primary key,
  at timestamptz not null default now()
);
alter table public.push_sent enable row level security;
revoke all on public.push_sent from anon, authenticated;
grant select, insert, delete on public.push_sent to service_role;
select cron.schedule('rezeptbuch-bald-faellig', '*/5 * * * *', $job$
  select net.http_post(
    url := 'https://srjszromdesrauutxszm.supabase.co/functions/v1/notify',
    headers := jsonb_build_object('Content-Type', 'application/json', 'x-cron', (select cron_secret from public.push_config where id = 1)),
    body := '{"action":"soon"}'::jsonb
  );
$job$);
-- alte Einträge aufräumen
select cron.schedule('rezeptbuch-aufraeumen', '30 3 * * *', $job$ delete from public.push_sent where at < now() - interval '3 days'; $job$);
