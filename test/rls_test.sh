#!/bin/sh
# Proves the access rules in supabase.sql on a throwaway local Postgres, with a
# stand-in for Supabase's auth schema. Run: sh test/rls_test.sh   (needs initdb, pg_ctl, psql)
set -eu
export LC_ALL=C  # macOS Postgres refuses to start without a locale
here=$(cd "$(dirname "$0")/.." && pwd)
tmp=$(mktemp -d); port=55432
trap 'pg_ctl -D "$tmp/db" -m immediate stop >/dev/null 2>&1 || true; rm -rf "$tmp"' EXIT
initdb -D "$tmp/db" -U postgres -A trust >/dev/null
pg_ctl -D "$tmp/db" -o "-p $port -k $tmp -c listen_addresses=''" -l "$tmp/log" -w start >/dev/null
q() { psql -h "$tmp" -p $port -U postgres -X -q -v ON_ERROR_STOP=1 "$@"; }

q <<'SQL'
create role anon nologin; create role authenticated nologin;
create schema auth; grant usage on schema auth to anon, authenticated;
create table auth.users (id uuid primary key, email text);
create table auth.sessions (id uuid primary key, user_id uuid, ip inet);
create function auth.jwt() returns jsonb language sql stable
  as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
grant usage on schema public to anon, authenticated;
SQL
q -f "$here/supabase.sql"

A=00000000-0000-0000-0000-00000000000a; B=00000000-0000-0000-0000-00000000000b; X=00000000-0000-0000-0000-0000000000ee
s() { echo "00000000-0000-0000-0000-0000000005$1"; }   # session ids
k() { printf "%064d" "$1"; }                           # device keys
q <<SQL
insert into auth.users values ('$A', 'admin@x'), ('$B', 'partner@x'), ('$X', 'stranger@x');
insert into public.members values ('$A', 'A', 'pine', true), ('$B', 'B', 'mint', false);
insert into auth.sessions values ('$(s a1)', '$A', '192.0.2.1'), ('$(s a2)', '$A', '203.0.113.9'), ('$(s a3)', '$A', '203.0.113.9'),
  ('$(s a4)', '$A', '203.0.113.9'), ('$(s b1)', '$B', '198.51.100.7'), ('$(s b2)', '$B', '198.51.100.7'), ('$(s e1)', '$X', '203.0.113.66');
SQL

# as <role> <user> <session> <sql> [aal]: run as a signed-in user on one session (two-step passed
# unless aal1 is given); prints the last line
as() { printf "set role %s; select set_config('request.jwt.claims', '{\"sub\":\"%s\",\"session_id\":\"%s\",\"aal\":\"%s\"}', false);\n%s\n" "$1" "$2" "$3" "${5:-aal2}" "$4" | q -t -A 2>&1 | grep -v "^CONTEXT:" | tail -n 1; }
reg() { as authenticated "$1" "$2" "select register_device('$3', 'Chrome on Mac', 'America/New_York') ->> 'status';" "${4:-aal2}"; }
dev() { q -t -A -c "select id from devices where key_hash = encode(sha256(convert_to('$1', 'UTF8')), 'hex');"; }
fails=0
check() { case "$2" in *"$3"*) echo "ok   $1";; *) echo "FAIL $1: got [$2]"; fails=1;; esac; }

check "no code: device not even recorded" "$(reg $A "$(s a1)" "$(k 1)" aal1)" "needs code"
check "admin's first device is trusted"   "$(reg $A "$(s a1)" "$(k 1)")" approved
check "no code: reads nothing"            "$(as authenticated $A "$(s a1)" "select count(*) from items;" aal1)" 0
check "admin can add"                     "$(as authenticated $A "$(s a1)" "insert into items (kind, data) values ('task', '{\"title\":\"t\"}') returning kind;")" task
check "address is recorded"               "$(as authenticated $A "$(s a1)" "select last_ip from devices where user_id = '$A';")" 192.0.2.1

check "partner's first device waits"      "$(reg $B "$(s b1)" "$(k 2)")" pending
check "waiting device keeps no session"   "$(q -t -A -c "select count(*) from auth.sessions where id = '$(s b1)';")" 0
check "waiting partner reads nothing"     "$(as authenticated $B "$(s b1)" "select count(*) from items;")" 0
check "waiting partner can't add"         "$(as authenticated $B "$(s b1)" "insert into items (kind, data) values ('note', '{}');")" "row-level security"
check "waiting partner sees no list"      "$(as authenticated $B "$(s b1)" "select count(*) from devices;")" 0
check "can't approve itself"              "$(as authenticated $B "$(s b1)" "select set_device_status('$(dev "$(k 2)")', 'approved');")" "Only the admin"
as authenticated $A "$(s a1)" "select set_device_status('$(dev "$(k 2)")', 'approved');" >/dev/null
check "approved: next sign-in gets in"    "$(reg $B "$(s b2)" "$(k 2)")" approved
check "and the partner reads"             "$(as authenticated $B "$(s b2)" "select count(*) from items;")" 1
check "partner can edit"                  "$(as authenticated $B "$(s b2)" "update items set data = '{\"title\":\"u\"}' returning data->>'title';")" u
check "edit keeps the author"             "$(as authenticated $B "$(s b2)" "select created_by from items;")" "$A"
check "can't add as someone else"         "$(as authenticated $B "$(s b2)" "insert into items (kind, data, created_by) values ('note', '{}', '$A');")" "row-level security"
check "partner can't block the admin"     "$(as authenticated $B "$(s b2)" "select set_device_status('$(dev "$(k 1)")', 'blocked');")" "Only the admin"
check "partner can't approve anything"    "$(as authenticated $B "$(s b2)" "select set_device_status('$(dev "$(k 2)")', 'approved');")" "Only the admin"
check "only one admin, ever"              "$(q -c "update members set is_admin = true where user_id = '$B';" 2>&1)" "duplicate key"
check "nobody edits members"              "$(as authenticated $A "$(s a1)" "update members set is_admin = false;")" "permission denied"
check "nobody adds members"               "$(as authenticated $A "$(s a1)" "insert into members values ('$X', 'X', 'pine', false);")" "permission denied"

q -c "insert into workspace (name, logo_svg) values ('Co', '<svg xmlns=\"http://www.w3.org/2000/svg\"/>');" >/dev/null
check "members see the name and logo"     "$(as authenticated $B "$(s b2)" "select name from workspace;")" Co
check "nobody edits them from the page"   "$(as authenticated $A "$(s a1)" "update workspace set name = 'x';")" "permission denied"
check "only an SVG fits as the logo"      "$(q -c "update workspace set logo_svg = 'javascript:alert(1)';" 2>&1)" "violates check"
check "stranger can't see them"           "$(as authenticated $X "$(s e1)" "select count(*) from workspace;")" 0
check "signed out can't see them"         "$(as anon '' '' "select name from workspace;")" "permission denied"
check "stranger: no access"               "$(reg $X "$(s e1)" "$(k 9)")" "no access"
check "stranger reads nothing"            "$(as authenticated $X "$(s e1)" "select count(*) from items;")" 0
check "stranger can't add"                "$(as authenticated $X "$(s e1)" "insert into items (kind, data) values ('note', '{}');")" "violates"
check "stranger sees no members"          "$(as authenticated $X "$(s e1)" "select count(*) from members;")" 0
check "signed out reads nothing"          "$(as anon '' '' "select count(*) from items;")" "permission denied"

check "admin's new device waits too"      "$(reg $A "$(s a2)" "$(k 3)")" pending
check "and keeps no session either"       "$(q -t -A -c "select count(*) from auth.sessions where id = '$(s a2)';")" 0
check "key hash is never readable"        "$(as authenticated $A "$(s a1)" "select key_hash from devices;")" "permission denied"
check "devices can't be edited"           "$(as authenticated $A "$(s a1)" "update devices set status = 'approved';")" "permission denied"
check "bad device key refused"            "$(as authenticated $A "$(s a1)" "select register_device('nope', '', '');")" "bad device key"
as authenticated $A "$(s a1)" "select set_device_status('$(dev "$(k 3)")', 'approved');" >/dev/null
check "approved device signs in"          "$(reg $A "$(s a4)" "$(k 3)")" approved
check "approved device can read"          "$(as authenticated $A "$(s a4)" "select count(*) from items;")" 1
check "can't block own device"            "$(as authenticated $A "$(s a4)" "select set_device_status('$(dev "$(k 3)")', 'blocked');")" "device you're using"
as authenticated $A "$(s a1)" "select set_device_status('$(dev "$(k 3)")', 'blocked');" >/dev/null
check "blocking signs it out"             "$(q -t -A -c "select count(*) from auth.sessions where id = '$(s a4)';")" 0
check "blocked device reads nothing"      "$(as authenticated $A "$(s a4)" "select count(*) from items;")" 0
check "blocked stays blocked"             "$(reg $A "$(s a3)" "$(k 3)")" blocked
check "and its new sign-in is cut"        "$(q -t -A -c "select count(*) from auth.sessions where id = '$(s a3)';")" 0
check "others unaffected"                 "$(as authenticated $B "$(s b2)" "select count(*) from items;")" 1

check "bad kind refused"                  "$(as authenticated $A "$(s a1)" "insert into items (kind, data) values ('script', '{}');")" "violates check"
check "member can delete"                 "$(as authenticated $A "$(s a1)" "delete from items returning kind;")" task
if [ -f "$here/branding.local.sql" ]; then
  check "local branding file fits"        "$(q -f "$here/branding.local.sql" 2>&1; q -t -A -c "select count(*) from workspace where name <> 'Co';")" 1
fi
exit $fails
