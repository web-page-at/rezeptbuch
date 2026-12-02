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

-- ===== Konten: Anmelden mit Benutzername und Passwort, Rollen im Haushalt =====
-- Ein Konto ist eine Person. Jedes Handy (anonyme Anmeldung) wird mit dem Konto verknüpft –
-- so ist man auf jedem Handy dieselbe Person. Rollen: owner (hat den Haushalt erstellt), admin, member.
create extension if not exists pgcrypto with schema extensions;

create table if not exists public.accounts (
  id uuid primary key default gen_random_uuid(),
  household_id uuid not null references public.households on delete cascade,
  username text not null unique check (username ~ '^[a-z0-9._-]{3,24}$'),
  name text not null default '',
  pass_hash text not null,
  role text not null default 'member' check (role in ('owner', 'admin', 'member')),
  failed int not null default 0,
  locked_until timestamptz,
  created_at timestamptz not null default now()
);
alter table public.accounts enable row level security; -- keine Richtlinien: Zugriff nur über die Funktionen unten
revoke all on public.accounts from anon, authenticated;
alter table public.members add column if not exists account_id uuid references public.accounts on delete cascade;

-- eigenes Konto im Haushalt (nur intern)
create or replace function public.acct_me(h uuid) returns public.accounts
language sql security definer stable set search_path = public as $$
  select a.* from public.accounts a join public.members m on m.account_id = a.id
  where m.household_id = h and m.user_id = auth.uid() limit 1;
$$;
revoke all on function public.acct_me(uuid) from public, anon, authenticated;

create or replace function public.account_register(h uuid, uname text, pw text, dname text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare a public.accounts; u text := lower(trim(coalesce(uname, ''))); r text := 'member'; first uuid;
begin
  if auth.uid() is null then return json_build_object('error', 'Nicht angemeldet'); end if;
  if not public.is_member(h) then return json_build_object('error', 'Kein Mitglied dieses Haushalts'); end if;
  if exists (select 1 from members where household_id = h and user_id = auth.uid() and account_id is not null) then
    return json_build_object('error', 'Auf diesem Handy ist schon ein Konto angemeldet'); end if;
  if u !~ '^[a-z0-9._-]{3,24}$' then return json_build_object('error', 'Benutzername: 3–24 Zeichen, nur Kleinbuchstaben, Ziffern, Punkt, Minus und Unterstrich'); end if;
  if length(coalesce(pw, '')) < 6 then return json_build_object('error', 'Das Passwort braucht mindestens 6 Zeichen'); end if;
  if exists (select 1 from accounts where username = u) then return json_build_object('error', 'Dieser Benutzername ist schon vergeben'); end if;
  -- Wer den Haushalt erstellt hat (am längsten Mitglied), wird Ersteller:in
  if not exists (select 1 from accounts where household_id = h and role = 'owner') then
    select user_id into first from members where household_id = h order by joined_at limit 1;
    if first = auth.uid() then r := 'owner'; end if;
  end if;
  insert into accounts (household_id, username, name, pass_hash, role)
    values (h, u, left(trim(coalesce(dname, '')), 40), crypt(pw, gen_salt('bf', 10)), r) returning * into a;
  update members set account_id = a.id where household_id = h and user_id = auth.uid();
  return json_build_object('id', a.id, 'username', a.username, 'name', a.name, 'role', a.role);
end $$;

create or replace function public.account_login(uname text, pw text, h uuid default null) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare a public.accounts; hh public.households;
begin
  if auth.uid() is null then return json_build_object('error', 'Nicht angemeldet'); end if;
  select * into a from accounts where username = lower(trim(coalesce(uname, '')));
  if a.id is null then return json_build_object('error', 'Benutzername oder Passwort falsch'); end if;
  if a.locked_until is not null and a.locked_until > now() then
    return json_build_object('error', 'Zu viele Fehlversuche – bitte in 15 Minuten noch einmal versuchen'); end if;
  if a.pass_hash <> crypt(coalesce(pw, ''), a.pass_hash) then
    update accounts set failed = case when locked_until is not null then 1 else failed + 1 end,
      locked_until = case when (case when locked_until is not null then 1 else failed + 1 end) >= 5 then now() + interval '15 minutes' end
      where id = a.id;
    return json_build_object('error', 'Benutzername oder Passwort falsch');
  end if;
  if h is not null and h <> a.household_id then return json_build_object('error', 'Dieses Konto gehört zu einem anderen Haushalt'); end if;
  update accounts set failed = 0, locked_until = null where id = a.id;
  insert into members (household_id, user_id, account_id) values (a.household_id, auth.uid(), a.id)
    on conflict (household_id, user_id) do update set account_id = excluded.account_id;
  select * into hh from households where id = a.household_id;
  return json_build_object('id', a.id, 'username', a.username, 'name', a.name, 'role', a.role, 'household_id', hh.id, 'code', hh.invite_code);
end $$;

create or replace function public.household_accounts(h uuid) returns json
language plpgsql security definer stable set search_path = public as $$
begin
  if not public.is_member(h) then raise exception 'Kein Mitglied'; end if;
  return json_build_object(
    'me', (select account_id from members where household_id = h and user_id = auth.uid()),
    'code', (select invite_code from households where id = h),
    'accounts', coalesce((select json_agg(json_build_object('id', a.id, 'username', a.username, 'name', a.name, 'role', a.role,
        'devices', (select count(*) from members m where m.account_id = a.id)) order by a.created_at)
      from accounts a where a.household_id = h), '[]'::json),
    'unlinked', (select count(*) from members where household_id = h and account_id is null and user_id <> auth.uid()));
end $$;

-- Gibt es das Konto noch? (Unterscheidet „entfernt“ von „Anmeldung auf dem Handy verloren“)
create or replace function public.account_exists(acc uuid) returns boolean
language sql security definer stable set search_path = public as $$ select exists (select 1 from public.accounts where id = acc); $$;

create or replace function public.account_set_role(acc uuid, r text) returns json
language plpgsql security definer set search_path = public as $$
declare t public.accounts; me public.accounts;
begin
  select * into t from accounts where id = acc;
  if t.id is null then return json_build_object('error', 'Konto nicht gefunden'); end if;
  me := public.acct_me(t.household_id);
  if me.id is null or me.role <> 'owner' then return json_build_object('error', 'Nur wer den Haushalt erstellt hat, kann Admins festlegen'); end if;
  if t.role = 'owner' then return json_build_object('error', 'Die Rolle des Erstellers lässt sich nicht ändern'); end if;
  if r not in ('admin', 'member') then return json_build_object('error', 'Unbekannte Rolle'); end if;
  update accounts set role = r where id = acc;
  return json_build_object('ok', true);
end $$;

create or replace function public.account_remove(acc uuid) returns json
language plpgsql security definer set search_path = public as $$
declare t public.accounts; me public.accounts;
begin
  select * into t from accounts where id = acc;
  if t.id is null then return json_build_object('error', 'Konto nicht gefunden'); end if;
  me := public.acct_me(t.household_id);
  if me.id is null or me.role not in ('owner', 'admin') then return json_build_object('error', 'Nur Ersteller:in und Admins können Mitglieder entfernen'); end if;
  if t.id = me.id then return json_build_object('error', 'Dich selbst kannst du hier nicht entfernen'); end if;
  if t.role = 'owner' then return json_build_object('error', 'Wer den Haushalt erstellt hat, kann nicht entfernt werden'); end if;
  if t.role = 'admin' and me.role <> 'owner' then return json_build_object('error', 'Admins kann nur der Ersteller entfernen'); end if;
  delete from push_subs where household_id = t.household_id and user_id in (select user_id from members where account_id = t.id);
  update items set deleted = true, data = null where household_id = t.household_id and kind = 'member' and id = t.id::text;
  delete from accounts where id = t.id; -- entfernt auch die Verknüpfung aller Handys dieser Person
  return json_build_object('ok', true);
end $$;

-- Handys ohne Konto (alte Anmeldungen) aus dem Haushalt werfen
create or replace function public.household_remove_unlinked(h uuid) returns json
language plpgsql security definer set search_path = public as $$
declare me public.accounts; n int;
begin
  me := public.acct_me(h);
  if me.id is null or me.role not in ('owner', 'admin') then return json_build_object('error', 'Nur Ersteller:in und Admins dürfen das'); end if;
  delete from push_subs where household_id = h and user_id in (select user_id from members where household_id = h and account_id is null);
  delete from members where household_id = h and account_id is null and user_id <> auth.uid();
  get diagnostics n = row_count;
  return json_build_object('ok', true, 'removed', n);
end $$;

create or replace function public.household_new_code(h uuid) returns json
language plpgsql security definer set search_path = public as $$
declare me public.accounts; c text;
begin
  me := public.acct_me(h);
  if me.id is null or me.role not in ('owner', 'admin') then return json_build_object('error', 'Nur Ersteller:in und Admins dürfen das'); end if;
  update households set invite_code = upper(substr(md5(gen_random_uuid()::text), 1, 10)) where id = h returning invite_code into c;
  return json_build_object('code', c);
end $$;

-- Passwort ändern: das eigene, oder als Ersteller:in/Admin das eines Mitglieds (z. B. vergessen)
create or replace function public.account_set_password(acc uuid, pw text) returns json
language plpgsql security definer set search_path = public, extensions as $$
declare t public.accounts; me public.accounts;
begin
  select * into t from accounts where id = acc;
  if t.id is null then return json_build_object('error', 'Konto nicht gefunden'); end if;
  me := public.acct_me(t.household_id);
  if me.id is null then return json_build_object('error', 'Nicht angemeldet'); end if;
  if me.id <> t.id and not (me.role = 'owner' and t.role <> 'owner') and not (me.role = 'admin' and t.role = 'member') then
    return json_build_object('error', 'Das darfst du nicht'); end if;
  if length(coalesce(pw, '')) < 6 then return json_build_object('error', 'Das Passwort braucht mindestens 6 Zeichen'); end if;
  update accounts set pass_hash = crypt(pw, gen_salt('bf', 10)), failed = 0, locked_until = null where id = acc;
  return json_build_object('ok', true);
end $$;

create or replace function public.account_set_name(h uuid, dname text) returns void
language plpgsql security definer set search_path = public as $$
begin
  update accounts set name = left(trim(coalesce(dname, '')), 40) where id = (public.acct_me(h)).id;
end $$;

do $$ declare f text; begin
  foreach f in array array['account_register(uuid,text,text,text)', 'account_login(text,text,uuid)', 'household_accounts(uuid)', 'account_exists(uuid)',
    'account_set_role(uuid,text)', 'account_remove(uuid)', 'household_remove_unlinked(uuid)', 'household_new_code(uuid)',
    'account_set_password(uuid,text)', 'account_set_name(uuid,text)'] loop
    execute format('revoke all on function public.%s from public, anon', f);
    execute format('grant execute on function public.%s to authenticated', f);
  end loop;
end $$;
