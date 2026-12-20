// One shape, two back ends: Supabase (the real one, shared by both of you) or this
// browser's storage (local preview only). Plain fetch against Supabase's REST API,
// so there is no third-party script on the page.
import cfg from './config.js?v=4';

export class AuthError extends Error {}

const LOCAL = ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);
const read = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };

// This browser's device key: random, kept across sign-outs so the browser stays recognised.
function deviceKey() {
  let k = localStorage.getItem('mt.device');
  if (!/^[0-9a-f]{64}$/.test(k ?? '')) {
    k = [...crypto.getRandomValues(new Uint8Array(32))].map(b => b.toString(16).padStart(2, '0')).join('');
    localStorage.setItem('mt.device', k);
  }
  return k;
}
function deviceLabel() {
  const ua = navigator.userAgent;
  const b = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : 'A browser';
  const os = /iPhone|iPad/.test(ua) ? 'iPhone or iPad' : /Android/.test(ua) ? 'Android' : /Mac OS X/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : 'an unknown system';
  return `${b} on ${os}`;
}
const timeZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || '';

// Supabase sends the QR code as an SVG pasted raw into a data: link ("data:image/svg+xml;utf-8,<svg…>").
// Raw characters such as # cut the link short and the image breaks, so re-encode the SVG properly.
export function qrImage(raw) {
  if (!raw) return null;
  let svg = raw.trimStart().startsWith('<') ? raw : raw.slice(raw.indexOf(',') + 1);
  try { if (!svg.trimStart().startsWith('<')) svg = decodeURIComponent(svg); } catch { /* already plain text */ }
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}

export function makeStore() {
  if (cfg.url || cfg.key) {
    const url = String(cfg.url).replace(/\/+$/, '');
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url) || !cfg.key) throw new Error('config.js: url must be https://<project>.supabase.co and key must be set.');
    return supabase(url, cfg.key);
  }
  return LOCAL ? demo() : null; // never fall back to the preview on a real host
}

function supabase(url, key) {
  const SK = 'mt.session';
  const save = v => (v ? localStorage.setItem(SK, JSON.stringify(v)) : localStorage.removeItem(SK));

  async function grant(type, body) {
    const r = await fetch(`${url}/auth/v1/token?grant_type=${type}`, {
      method: 'POST', headers: { apikey: key, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!r.ok) {
      if (type === 'refresh_token') { save(null); throw new AuthError('Signed out.'); }
      throw new Error(r.status === 429 ? 'Too many tries. Wait a minute and try again.'
        : r.status === 400 ? 'Wrong email or password.' : `Sign-in failed (${r.status}).`);
    }
    return keep(await r.json());
  }
  function keep(j) {
    const s = { access: j.access_token, refresh: j.refresh_token, exp: j.expires_at ?? Date.now() / 1000 + j.expires_in, user: j.user ? { id: j.user.id, email: j.user.email } : read(SK)?.user };
    save(s);
    return s;
  }
  // Has this session passed the authenticator code? Read from the token Supabase signed.
  const aal = () => { try { return JSON.parse(atob(read(SK).access.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).aal; } catch { return ''; } };

  // Re-read storage every time so two open tabs share one refreshed session.
  async function token() {
    let s = read(SK);
    if (!s) throw new AuthError('Signed out.');
    if (s.exp - 60 < Date.now() / 1000) s = await grant('refresh_token', { refresh_token: s.refresh });
    return s.access;
  }

  async function call(path, method = 'GET', body) {
    const r = await fetch(`${url}${path}`, {
      method,
      headers: { apikey: key, Authorization: `Bearer ${await token()}`, 'Content-Type': 'application/json', Prefer: 'return=representation' },
      body: body && JSON.stringify(body),
    });
    if (r.status === 401) { save(null); throw new AuthError('Signed out.'); }
    const text = await r.text();
    const j = text ? JSON.parse(text) : null;
    if (!r.ok) throw new Error(j?.message || j?.msg || `Couldn't reach the tracker (${r.status}).`);
    return j;
  }
  const rest = (path, method, body) => call(`/rest/v1/${path}`, method, body);
  const one = rows => { if (!rows?.[0]) throw new Error('Not saved: no access.'); return rows[0]; };
  const id = v => `id=eq.${encodeURIComponent(v)}`;

  return {
    mode: 'supabase',
    async restore() { if (!read(SK)) return null; await token(); return read(SK).user; },
    async signIn(email, password) { return (await grant('password', { email, password })).user; },
    async signOut() {
      const s = read(SK);
      save(null);
      if (s) await fetch(`${url}/auth/v1/logout`, { method: 'POST', headers: { apikey: key, Authorization: `Bearer ${s.access}` } }).catch(() => {});
    },
    async mfa() {
      await token();
      const totp = ((await call('/auth/v1/user')).factors ?? []).filter(f => f.factor_type === 'totp');
      return { aal: aal(), factor: totp.find(f => f.status === 'verified')?.id ?? null, stale: totp.filter(f => f.status !== 'verified').map(f => f.id) };
    },
    async enroll() {
      for (const old of (await this.mfa()).stale) await call(`/auth/v1/factors/${encodeURIComponent(old)}`, 'DELETE'); // an abandoned set-up
      const j = await call('/auth/v1/factors', 'POST', { factor_type: 'totp', friendly_name: 'Authenticator' });
      return { id: j.id, qr: qrImage(j.totp.qr_code), secret: j.totp.secret };
    },
    async verify(factor, code) {
      const f = encodeURIComponent(factor);
      const c = await call(`/auth/v1/factors/${f}/challenge`, 'POST', {});
      keep(await call(`/auth/v1/factors/${f}/verify`, 'POST', { challenge_id: c.id, code }));
    },
    registerDevice: () => rest('rpc/register_device', 'POST', { p_key: deviceKey(), p_label: deviceLabel(), p_place: timeZone() }),
    members: () => rest('members?select=user_id,name,color,is_admin&order=name'),
    workspace: async () => (await rest('workspace?select=name,logo_svg'))[0] ?? null,
    list: () => rest('items?select=*&order=created_at'),
    insert: async (kind, data) => one(await rest('items', 'POST', { kind, data })),
    update: async (itemId, data) => one(await rest(`items?${id(itemId)}`, 'PATCH', { data })),
    remove: async itemId => { await rest(`items?${id(itemId)}`, 'DELETE'); },
    devices: () => rest('devices?select=id,user_id,label,place,status,last_ip,first_seen,last_seen&order=last_seen.desc'),
    signIns: () => rest('sign_ins?select=device_id,ip,at&order=at.desc&limit=25'),
    setDevice: (device, status) => rest('rpc/set_device_status', 'POST', { p_device: device, p_status: status }),
    changePassword: password => call('/auth/v1/user', 'PUT', { password }),
    signOutOthers: () => call('/auth/v1/logout?scope=others', 'POST'),
  };
}

// ---- local preview ---------------------------------------------------------
function demo() {
  const K = 'mt.demo.items', U = 'mt.demo.user', D = 'mt.demo.devices', L = 'mt.demo.signins';
  const people = [
    { user_id: 'admin', name: 'Alex', color: 'pine', is_admin: true },
    { user_id: 'partner', name: 'Sam', color: 'mint', is_admin: false },
  ];
  const M = 'mt.demo.mfa';
  const now = () => new Date().toISOString();
  const all = () => read(K) ?? seed();
  const put = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  const approvedHere = () => (read(D) ?? []).some(d => d.user_id === read(U)?.id && d.key === deviceKey() && d.status === 'approved');
  const guard = () => { if (read(U)?.aal !== 'aal2' || !approvedHere()) throw new AuthError('Signed out.'); };
  return {
    mode: 'demo',
    async restore() { return read(U); },
    async signIn(email, password) {
      const p = people.find(p => email.trim().toLowerCase() === `${p.user_id}@local`);
      if (!p || password !== 'preview') throw new Error('Wrong email or password.');
      const u = { id: p.user_id, email, aal: 'aal1' };
      put(U, u);
      localStorage.setItem('mt.demo.fresh', '1');
      return u;
    },
    async signOut() { localStorage.removeItem(U); },
    async mfa() { return { aal: read(U)?.aal, factor: read(M)?.[read(U)?.id] ? 'preview' : null }; },
    async enroll() { return { id: 'preview', qr: null, secret: 'PREVIEW0NLY0NOT0REAL0SECRET0000' }; },
    async verify(factor, code) {
      if (!/^\d{6}$/.test(code)) throw new Error('Enter the 6-digit code.');
      const u = read(U);
      put(M, { ...read(M), [u.id]: true });
      put(U, { ...u, aal: 'aal2' });
    },
    async registerDevice() {
      const u = read(U), devs = read(D) ?? [], log = read(L) ?? [];
      if (u.aal !== 'aal2') return { status: 'needs code' };
      let d = devs.find(x => x.user_id === u.id && x.key === deviceKey());
      if (!d) {
        d = { id: crypto.randomUUID(), user_id: u.id, key: deviceKey(), status: u.id === 'admin' && !devs.some(x => x.user_id === u.id) ? 'approved' : 'pending', first_seen: now() };
        devs.push(d);
        if (!devs.some(x => x.sample)) devs.push(...sampleDevices(log)); // a stranger to practise blocking on
      }
      Object.assign(d, { label: deviceLabel(), place: timeZone(), last_ip: '127.0.0.1', last_seen: now() });
      if (d.status !== 'approved') localStorage.removeItem(U); // like the real one: no session while waiting
      if (localStorage.getItem('mt.demo.fresh')) log.unshift({ device_id: d.id, ip: '127.0.0.1', at: now() }); // once per sign-in, like a session
      localStorage.removeItem('mt.demo.fresh');
      put(D, devs); put(L, log.slice(0, 25));
      return { status: d.status, device: d.id };
    },
    async members() { guard(); return people; },
    async workspace() { guard(); return read('mt.demo.workspace'); }, // the preview stays unbranded unless set by hand
    async list() { guard(); const items = all(); put(K, items); return items; },
    async insert(kind, data) {
      guard();
      const it = { id: crypto.randomUUID(), kind, data, created_by: read(U).id, created_at: now(), updated_at: now() };
      put(K, [...all(), it]);
      return it;
    },
    async update(id, data) {
      guard();
      const items = all(), it = items.find(i => i.id === id);
      if (!it) throw new Error('Not saved: it was deleted.');
      Object.assign(it, { data, updated_at: now() });
      put(K, items);
      return it;
    },
    async remove(id) { guard(); put(K, all().filter(i => i.id !== id)); },
    async devices() { guard(); return (read(D) ?? []).map(({ key, ...d }) => d).sort((a, b) => b.last_seen.localeCompare(a.last_seen)); },
    async signIns() { guard(); return read(L) ?? []; },
    async setDevice(id, status) {
      guard();
      if (read(U).id !== 'admin') throw new Error('Only the admin can do that.');
      const devs = read(D), d = devs.find(x => x.id === id);
      if (status === 'blocked' && d.key === deviceKey() && d.user_id === read(U).id) throw new Error('You can\'t block the device you\'re using.');
      d.status = status;
      put(D, devs);
    },
    async changePassword() { throw new Error('Passwords live in Supabase, so this works once it\'s connected.'); },
    async signOutOthers() {},
  };
}

function sampleDevices(log) {
  const ago = h => new Date(Date.now() - h * 3600e3).toISOString();
  const list = [
    { id: crypto.randomUUID(), sample: true, user_id: 'partner', label: 'Safari on Mac', place: 'America/New_York', last_ip: '198.51.100.7', status: 'approved', first_seen: ago(400), last_seen: ago(3) },
    { id: crypto.randomUUID(), sample: true, user_id: 'partner', label: 'Safari on iPhone or iPad', place: 'America/New_York', last_ip: '198.51.100.23', status: 'approved', first_seen: ago(200), last_seen: ago(20) },
    { id: crypto.randomUUID(), sample: true, user_id: 'admin', label: 'Chrome on Windows', place: 'Asia/Singapore', last_ip: '203.0.113.42', status: 'pending', first_seen: ago(1), last_seen: ago(1) },
  ];
  log.push(...list.map(d => ({ device_id: d.id, ip: d.last_ip, at: d.last_seen })));
  log.sort((a, b) => b.at.localeCompare(a.at));
  return list;
}

function seed() {
  const p = v => String(v).padStart(2, '0');
  const d = n => { const x = new Date(); x.setDate(x.getDate() + n); return `${x.getFullYear()}-${p(x.getMonth() + 1)}-${p(x.getDate())}`; };
  const at = (n, h) => `${d(n)}T${p(h)}:00`;
  const items = [];
  const add = (kind, data, by = 'admin') => { const id = crypto.randomUUID(); items.push({ id, kind, data, created_by: by, created_at: new Date().toISOString(), updated_at: new Date().toISOString() }); return id; };
  // Made-up sample data for the local preview only; the real tracker starts empty.
  const beta = add('milestone', { title: 'Launch the beta', due: d(24), area: 'Product', status: 'active', notes: 'Ten people using it every week.' });
  const sales = add('milestone', { title: 'First ten customers', due: d(60), area: 'Sales', status: 'planned', notes: '' });
  add('milestone', { title: 'Hire the first engineer', due: d(90), area: 'Ops', status: 'planned', notes: '' });
  const T = (title, owner, status, extra = {}) => add('task', { title, owner, status, due: '', priority: 'normal', area: 'Product', milestone: '', meeting: '', notes: '', done_at: status === 'done' ? d(-1) : '', ...extra }, owner);
  T('Finish the onboarding flow', 'admin', 'doing', { due: d(2), priority: 'high', milestone: beta });
  T('Write the launch checklist', 'admin', 'week', { due: d(4), milestone: beta });
  T('Pick an analytics tool', 'admin', 'backlog');
  const blocked = T('Set up billing', 'admin', 'blocked', { area: 'Ops', milestone: sales });
  T('Draft the pricing page', 'partner', 'week', { due: d(3), area: 'Marketing', milestone: beta });
  T('Book five customer calls', 'partner', 'week', { due: d(1), priority: 'high', area: 'Sales', milestone: sales });
  T('Fix the typo in the welcome email', 'partner', 'done');
  T('Plan the launch post', 'partner', 'backlog', { area: 'Marketing' });
  add('comment', { parent: blocked, type: 'hiccup', body: 'Waiting on the bank to confirm the business account.' });
  add('meeting', { title: 'Weekly sync', when: at(1, 10), attendees: ['admin', 'partner'], notes: 'Go through the board. Agree the week.', decisions: '' });
  add('meeting', { title: 'Planning: next quarter', when: at(-3, 15), attendees: ['admin', 'partner'], notes: 'What worked, what didn\'t.', decisions: 'Beta first, nothing new until it ships.' });
  add('note', { title: 'Ideas', body: 'Referral programme\nOffice hours for early users', pinned: true });
  add('note', { title: 'Useful links', body: 'Design files\nShared drive', pinned: false });
  return items;
}
