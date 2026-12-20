-- Step 9 of the README. Copy this into the Supabase SQL editor, fill in the four
-- placeholders THERE, and run it. Don't save your real emails or names back into
-- this file: the repo is public.
insert into public.members (user_id, name, color, is_admin) values
  ((select id from auth.users where email = 'ADMIN-EMAIL'),   'ADMIN-NAME',   'pine', true),
  ((select id from auth.users where email = 'PARTNER-EMAIL'), 'PARTNER-NAME', 'mint', false);
