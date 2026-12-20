-- Founders' tracker: run once in a NEW Supabase project (SQL editor), never in a
-- project that holds customer data. Safe to read top to bottom.
--
-- Who gets in: a person listed in public.members, who has passed the authenticator
-- code (two-step, "aal2") and is on a device the admin has approved. Only the
-- admin's very first device is approved on its own; every other device, the
-- admin's later ones included, waits until the admin approves it on the Security
-- page, signed out until then. Only the admin approves or blocks. A blocked device
-- is signed out at once and can't sign back in. There is exactly one admin, and nobody can change
-- members from the page, so nobody can remove or block the admin.

create table public.members (
  user_id uuid primary key references auth.users on delete cascade,
  name    text not null check (length(name) between 1 and 40),
  color   text not null default 'pine' check (color in ('pine', 'mint')),
  is_admin boolean not null default false
);
create unique index one_admin on public.members (is_admin) where is_admin;

create table public.items (
  id         uuid primary key default gen_random_uuid(),
  kind       text not null check (kind in ('task', 'milestone', 'meeting', 'note', 'comment')),
  data       jsonb not null check (jsonb_typeof(data) = 'object' and pg_column_size(data) < 65536),
  created_by uuid not null default auth.uid() references public.members (user_id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

-- The name and logo shown inside, after sign-in. They live here rather than in the
-- page's code, which is public. One row, filled in from the SQL editor.
create table public.workspace (
  id       boolean primary key default true check (id),
  name     text not null default '' check (length(name) <= 40),
  logo_svg text not null default '' check (length(logo_svg) <= 20000 and (logo_svg = '' or logo_svg ~ '^\s*<svg'))
);

-- A device is one browser: it keeps a random key in its own storage, and only the
-- key's hash is kept here. Label and time zone are what the browser says about
-- itself; the address is what Supabase saw.
create table public.devices (
  id         uuid primary key default gen_random_uuid(),
  user_id    uuid not null references public.members (user_id) on delete cascade,
  key_hash   text not null,
  label      text not null default '' check (length(label) <= 80),
  place      text not null default '' check (length(place) <= 80),
  status     text not null default 'pending' check (status in ('pending', 'approved', 'blocked')),
  last_ip    inet,
  first_seen timestamptz not null default now(),
  last_seen  timestamptz not null default now(),
  decided_by uuid references public.members (user_id),
  unique (user_id, key_hash)
);

-- One row per sign-in (Supabase session), so a session can be tied to its device.
create table public.sign_ins (
  session_id uuid primary key,
  device_id  uuid not null references public.devices on delete cascade,
  ip         inet,
  at         timestamptz not null default now()
);
create index on public.sign_ins (device_id);

-- The one gate every policy uses: this session is live, passed two-step, on an approved device, of a member.
-- Security definer so it can read auth.sessions and the tables above without recursing.
create function public.is_member() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (
    select 1
    from public.sign_ins si
    join public.devices d on d.id = si.device_id
    join auth.sessions s on s.id = si.session_id
    where si.session_id = nullif(auth.jwt() ->> 'session_id', '')::uuid
      and d.user_id = auth.uid()
      and d.status = 'approved'
      and auth.jwt() ->> 'aal' = 'aal2')
$$;

create function public.is_admin() returns boolean
language sql stable security definer set search_path = ''
as $$ select public.is_member() and exists (select 1 from public.members where user_id = auth.uid() and is_admin) $$;

-- Called by the page after the two-step code, and on every load.
create function public.register_device(p_key text, p_label text, p_place text) returns jsonb
language plpgsql security definer set search_path = ''
as $$
declare
  sid uuid := nullif(auth.jwt() ->> 'session_id', '')::uuid;
  uid uuid := auth.uid();
  addr inet;
  dev public.devices;
begin
  if uid is null or sid is null or not exists (select 1 from public.members where user_id = uid) then
    return jsonb_build_object('status', 'no access');
  end if;
  if coalesce(auth.jwt() ->> 'aal', '') <> 'aal2' then return jsonb_build_object('status', 'needs code'); end if;
  if p_key is null or p_key !~ '^[0-9a-f]{64}$' then raise exception 'bad device key'; end if;
  select s.ip into addr from auth.sessions s where s.id = sid and s.user_id = uid;
  if not found then return jsonb_build_object('status', 'no access'); end if;
  if addr is null then
    begin -- Supabase sits behind Cloudflare, which sets this header itself
      addr := (nullif(current_setting('request.headers', true), '')::json ->> 'cf-connecting-ip')::inet;
    exception when others then addr := null;
    end;
  end if;

  insert into public.devices (user_id, key_hash, label, place, last_ip, status)
  values (uid, encode(sha256(convert_to(p_key, 'UTF8')), 'hex'), left(coalesce(p_label, ''), 80), left(coalesce(p_place, ''), 80), addr,
          case when exists (select 1 from public.members where user_id = uid and is_admin)
                and not exists (select 1 from public.devices where user_id = uid) then 'approved' else 'pending' end)
  on conflict (user_id, key_hash) do update
    set label = excluded.label, place = excluded.place, last_ip = excluded.last_ip, last_seen = now()
  returning * into dev;

  insert into public.sign_ins (session_id, device_id, ip) values (sid, dev.id, addr) on conflict (session_id) do nothing;
  -- A device that isn't approved keeps no session at all, so it can't use Supabase's own
  -- account endpoints (change password, sign out everywhere, authenticator) while it waits.
  -- Once approved, that person signs in again.
  if dev.status <> 'approved' then delete from auth.sessions where id = sid; end if;
  return jsonb_build_object('status', dev.status, 'device', dev.id);
end $$;

-- The admin approves or blocks a device. Blocking signs it out now.
create function public.set_device_status(p_device uuid, p_status text) returns void
language plpgsql security definer set search_path = ''
as $$
begin
  if not public.is_admin() then raise exception 'Only the admin can do that.'; end if;
  if p_status not in ('approved', 'blocked') then raise exception 'Unknown status.'; end if;
  if p_status = 'blocked' and p_device = (select device_id from public.sign_ins where session_id = (auth.jwt() ->> 'session_id')::uuid) then
    raise exception 'You can''t block the device you''re using.';
  end if;
  update public.devices set status = p_status, decided_by = auth.uid() where id = p_device;
  if not found then raise exception 'No such device.'; end if;
  if p_status = 'blocked' then
    delete from auth.sessions where id in (select session_id from public.sign_ins where device_id = p_device);
  end if;
end $$;

-- Who made a row and when can't be rewritten by an edit.
create function public.items_touch() returns trigger
language plpgsql set search_path = ''
as $$
begin
  new.updated_at := now();
  new.created_by := old.created_by;
  new.created_at := old.created_at;
  return new;
end $$;
create trigger items_touch before update on public.items
  for each row execute function public.items_touch();

alter table public.members  enable row level security;
alter table public.items    enable row level security;
alter table public.devices  enable row level security;
alter table public.sign_ins enable row level security;
alter table public.workspace enable row level security;

-- Nothing for signed-out visitors. Members, devices and sign-ins are read-only from
-- the page (devices change only through the two functions), and the key hash is never readable.
revoke all on public.members, public.items, public.devices, public.sign_ins, public.workspace from anon, authenticated;
revoke all on function public.is_member(), public.is_admin(), public.register_device(text, text, text), public.set_device_status(uuid, text) from public, anon;
grant execute on function public.is_member(), public.is_admin(), public.register_device(text, text, text), public.set_device_status(uuid, text) to authenticated;
grant select on public.members, public.sign_ins, public.workspace to authenticated;
grant select (id, user_id, label, place, status, last_ip, first_seen, last_seen, decided_by) on public.devices to authenticated;
grant select, insert, update, delete on public.items to authenticated;

create policy members_read  on public.members  for select to authenticated using (public.is_member());
create policy devices_read  on public.devices  for select to authenticated using (public.is_member());
create policy sign_ins_read on public.sign_ins for select to authenticated using (public.is_member());
create policy workspace_read on public.workspace for select to authenticated using (public.is_member());
create policy items_read    on public.items for select to authenticated using (public.is_member());
create policy items_add     on public.items for insert to authenticated with check (public.is_member() and created_by = auth.uid());
create policy items_edit    on public.items for update to authenticated using (public.is_member()) with check (public.is_member());
create policy items_delete  on public.items for delete to authenticated using (public.is_member());

-- After you create the two users (Authentication > Users > Add user), add them with
-- the separate members.sql (README step 6). The admin signs in first.
