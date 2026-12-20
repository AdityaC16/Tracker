# Tracker

A private planning board for two people: this week's work per person, a Kanban board,
a roadmap of milestones, meeting notes with action items, loose notes, and a Security page
showing every device that has signed in.

Plain HTML, CSS and JavaScript. No build step, no Node, no packages, no third-party scripts.
Data and sign-in live in a small Supabase project of its own.

**The code holds no data.** Names, emails, who is admin, the name and logo shown inside, and
everything you type live only in Supabase, behind sign-in. The repo can be public: it shows how the lock works, not the keys.

## How you get in

1. **Password** (preset by the admin).
2. **Authenticator code** from an app on your phone. You set it up the first time you sign in.
   After that it's asked once per sign-in, and you stay signed in on that device until you press
   Sign out.
3. **Device approval.** Only the admin's very first device is let in on its own. Every other
   device, including your partner's first one and the admin's own phone, sees "Waiting for
   approval" until the admin approves it on the Security page.

There is one admin. Only the admin can approve or block devices. Nobody can change who the members
are from the page, so nobody can remove or block the admin.

## Try it locally

```bash
python3 -m http.server 8810 --bind 127.0.0.1
```

Open http://localhost:8810. With `config.js` empty it runs as a **local preview**: sign in as
`admin@local` (admin) or `partner@local`, password `preview`; any 6 digits work as the code.
The sample data is made up. Data stays in that browser and the preview never runs on a real host.

## Set it up (about 20 minutes, in this order)

**A. Supabase project**
1. Create a new Supabase project (free tier is fine) with a strong database password saved in your
   password manager. Keep it separate from any customer projects.
2. **SQL Editor:** paste all of `supabase.sql` and run it. Then, if you have a branding file
   (`*.local.sql`, kept off GitHub by `.gitignore`), run that too: it sets the name and logo
   shown after sign-in. Without it, the inside just says "Tracker".

**B. Lock down sign-in** (Authentication section of the dashboard)

3. **Sign In / Providers:** turn **off** "Allow new users to sign up". Keep only **Email** on, and
   leave anonymous sign-ins off.
4. **Email provider settings:** set the minimum password length to 16 and require lower, upper,
   digits and symbols.
5. **Multi-Factor:** make sure **TOTP (authenticator app)** is enabled.
6. **Rate Limits:** lower the sign-in limit (for example 10 per 5 minutes per IP address). Leave the
   rest as they are.
7. **URL Configuration:** set the Site URL to your GitHub Pages address
   (`https://<you>.github.io/<repo>/`).

**C. Your two accounts**

8. **Users > Add user > Create new user** for each of you, with "Auto confirm user" ticked.
   Generate long passwords in your password manager.
9. **SQL Editor:** paste `members.sql`, fill in your two emails and names **in the editor**, and run
   it. This makes you the admin. Don't save the filled-in copy back into the repo: it's public.

**D. Publish**

10. **Project Settings > API Keys:** copy the project URL and the **publishable** key into `config.js`.
    Never use the secret or `service_role` key. Both values in `config.js` are public by design;
    the database rules protect the data.
11. In `index.html`, replace `https://*.supabase.co` with your exact project URL, so the page can
    talk to your project and nothing else.
12. Push to GitHub, then Settings > Pages > Deploy from branch `main`, folder `/ (root)`.

**E. First sign-ins (admin first)**

13. **You:** sign in on your main computer, scan the QR code with your authenticator app, enter
    the code. You're in, and this computer is your trusted device.
14. **Your partner:** signs in, sets up their authenticator, and sees "Waiting for approval".
15. **You:** Security page > Approve. Check with them first (a call or text) that the waiting device
    is really theirs.
16. Your phone or a second laptop: sign in there, then approve it from your computer.

## Why it's hard to break into

| Worry | What stops it |
|---|---|
| Someone guesses or steals a password | They still need the authenticator code, and then the admin's approval. Supabase rate-limits sign-in and code attempts. |
| Someone gets past both | Their device waits on the Security page; the admin blocks it, which signs it out at once for good. |
| A new account appears | Sign-ups are off. An account that isn't in `members` sees nothing. |
| Someone edits the page in their browser | Every rule lives in the database (row-level security), not in the page. `sh test/rls_test.sh` checks 37 of them on a throwaway Postgres. |
| SQL injection | No SQL is ever built from text. The page talks to Supabase's API, which passes every value as a parameter. The database functions take typed parameters and never run dynamic SQL. |
| Script injection (XSS) | Everything typed is shown as text, never as HTML. A strict Content-Security-Policy blocks inline scripts and any script not from this site. |
| Node or npm vulnerabilities | There aren't any: no Node, no packages, no build. The page is static files. |
| Being shown inside another site | The page refuses to run in a frame. |
| Being found | Search engines are asked not to index it. The sign-in page names nothing and gives the same "Sign-in failed" for every failure. |

Worth knowing:

- **Lost phone with the authenticator:** Supabase dashboard > Authentication > Users > that user >
  remove the MFA factor. They set it up again at their next sign-in, and their device needs
  approving again if it's new.
- **Admin lost every trusted device:** in the Supabase table editor, set one of your devices'
  `status` to `approved`.
- On a free GitHub account the repo has to be **public**, so anyone can read this code (no
  secrets are in it). Cloudflare Pages can host a private repo for free if you'd rather.
- Fonts load from Google Fonts. That's the one outside request; it can be swapped for system
  fonts or self-hosted files if you want none at all.
- Free Supabase projects pause after a week with no use.

## Files

| File | What it is |
|---|---|
| `index.html` | The page shell and security headers |
| `app.js` | The screens |
| `store.js` | Sign-in, two-step, devices and saving (Supabase, or the local preview) |
| `config.js` | Your Supabase URL and publishable key |
| `style.css` | Design tokens and components |
| `supabase.sql` | Tables, two-step and device rules, access rules |
| `members.sql` | Template that adds the two of you (step 9) |
| `*.local.sql` | Your own files (branding); never committed |
| `test/rls_test.sh` | Checks the access rules |
