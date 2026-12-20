// ponytail: ?v= makes browsers fetch new code on a plain reload (GitHub caches files 10 minutes).
// Bump it in index.html, here and in store.js with every release.
import { makeStore, AuthError } from './store.js?v=5';

// Everything the user types is put on the page as text (append/textContent), never as HTML.
const $app = document.getElementById('app');
const dlg = document.getElementById('dlg');
const $toast = document.getElementById('toast');

const ICONS = {
  week: 'M3 5h14v12H3zM3 9h14M7 3v4M13 3v4',
  board: 'M3 3h4v14H3zM8 3h4v9H8zM13 3h4v11h-4z',
  roadmap: 'M4 18V3M4 3h11l-2 3.5L15 10H4',
  meetings: 'M3 4h14v9H9l-4 3v-3H3z',
  notes: 'M5 2h7l4 4v12H5zM12 2v4h4M8 10h5M8 13h5',
  security: 'M10 2l7 3v5c0 4-3 7-7 8-4-1-7-4-7-8V5zM7 10l2 2 4-4',
  plus: 'M10 4v12M4 10h12',
  arrow: 'M4 10h12M11 5l5 5-5 5',
  sync: 'M16 10a6 6 0 1 1-2-4.5M16 3v4h-4',
  close: 'M5 5l10 10M15 5L5 15',
};
const TABS = [['week', 'This week'], ['board', 'Board'], ['roadmap', 'Roadmap'], ['meetings', 'Meetings'], ['notes', 'Notes'], ['security', 'Security']];
const STATUS = [['backlog', 'Backlog'], ['week', 'This week'], ['doing', 'In progress'], ['blocked', 'Blocked'], ['done', 'Done']];
const PRIORITY = [['high', 'High'], ['normal', 'Normal'], ['low', 'Low']];
const MS_STATUS = [['planned', 'Planned'], ['active', 'Under way'], ['done', 'Done']];
const S = { store: null, me: null, device: null, members: [], items: [], devices: [], signIns: [], synced: null, tab: 'week', filter: { owner: '', area: '' }, nav: {} };

// ---- small helpers ---------------------------------------------------------
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'class') el.className = v;
    else if (k === 'value' || k === 'checked') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  el.append(...kids.flat(Infinity).filter(k => k != null && k !== false));
  return el;
}
function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('viewBox', '0 0 20 20');
  svg.setAttribute('aria-hidden', 'true');
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  p.setAttribute('d', ICONS[name]);
  svg.append(p);
  return svg;
}
const pad = n => String(n).padStart(2, '0');
const ymd = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const today = () => ymd(new Date());
const addDays = (s, n) => { const d = new Date(`${s}T00:00`); d.setDate(d.getDate() + n); return ymd(d); };
const monday = () => { const d = new Date(); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return ymd(d); };
const nowLocal = () => { const d = new Date(); return `${ymd(d)}T${pad(d.getHours())}:${pad(d.getMinutes())}`; };
const asDate = s => new Date(s.length === 10 ? `${s}T00:00` : s);
const fmt = s => {
  if (!s) return '';
  const d = asDate(s);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
};
const fmtWhen = s => asDate(s).toLocaleString('en-US', { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
const fmtTime = d => d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
const ago = s => {
  const m = Math.round((Date.now() - new Date(s)) / 60000);
  return m < 2 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : m < 2880 ? 'yesterday' : fmt(s);
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const of = kind => S.items.filter(i => i.kind === kind);
const byId = id => S.items.find(i => i.id === id);
const who = id => S.members.find(m => m.user_id === id);
const initials = name => name.split(/\s+/).map(w => w[0]).join('').slice(0, 2).toUpperCase();
const label = (list, v) => list.find(([k]) => k === v)?.[1] ?? v;
const prioRank = { high: 0, normal: 1, low: 2 };
const byPlan = (a, b) => (prioRank[a.data.priority] ?? 1) - (prioRank[b.data.priority] ?? 1) || (a.data.due || '9999').localeCompare(b.data.due || '9999');
const isLate = t => t.data.status !== 'done' && t.data.due && t.data.due < today();
const placeName = tz => (tz ? tz.split('/').pop().replace(/_/g, ' ') : 'Unknown');
const pending = () => S.devices.filter(d => d.status === 'pending');
const isAdmin = () => !!S.me?.is_admin;
const keyed = (el, key) => { el.dataset.key = key; return el; };

function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add('show');
  clearTimeout(toast.t);
  toast.t = setTimeout(() => $toast.classList.remove('show'), 4500);
}
function fail(e) {
  if (e instanceof AuthError) { dlg.close(); return loginView(); }
  console.error(e);
  toast(e.message || 'Something went wrong.');
}
// Rebuild a block without losing the cursor in a quick-add box inside it.
function redraw(box, kids) {
  const key = document.activeElement?.dataset?.key;
  box.replaceChildren(...[kids].flat(Infinity).filter(k => k != null && k !== false));
  if (key) box.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

// ---- data changes ----------------------------------------------------------
async function save(kind, item, data) {
  if (kind === 'task') data.done_at = data.status === 'done' ? (data.done_at || today()) : '';
  try {
    const it = item ? await S.store.update(item.id, data) : await S.store.insert(kind, data);
    S.items = item ? S.items.map(i => (i.id === it.id ? it : i)) : [...S.items, it];
    render();
    return it;
  } catch (e) { fail(e); }
}
const setStatus = (t, status) => save('task', t, { ...t.data, status });
const newTask = fields => save('task', null, { title: '', owner: S.me.user_id, status: 'week', due: '', priority: 'normal', area: '', milestone: '', meeting: '', notes: '', done_at: '', ...fields });

async function remove(item) {
  if (!confirm(`Delete "${item.data.title || 'this'}"? This can't be undone.`)) return;
  try {
    const gone = [item, ...of('comment').filter(c => c.data.parent === item.id)];
    for (const g of gone) await S.store.remove(g.id);
    S.items = S.items.filter(i => !gone.includes(i));
    dlg.close();
    render();
  } catch (e) { fail(e); }
}

async function load() {
  [S.items, S.devices, S.signIns] = await Promise.all([S.store.list(), S.store.devices(), S.store.signIns()]);
  S.synced = new Date();
}
async function refresh(force) {
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName);
  if (!S.me || (!force && (document.hidden || dlg.open || typing))) return;
  try { await load(); render(); } catch (e) { fail(e); }
}

// ---- shared bits -----------------------------------------------------------
const avatar = id => { const m = who(id); return m ? h('span', { class: `who who--${m.color}`, title: m.name }, initials(m.name)) : h('span', { class: 'who who--none', title: 'Unassigned' }, '–'); };
const chip = (text, c = '', plain) => h('span', { class: `chip${plain ? ' plain' : ''}`, 'data-c': c }, text);
const head = (eyebrow, title, serif, lede, action) => h('div', { class: 'head' },
  h('div', null, h('span', { class: 'mono eyebrow' }, eyebrow), h('h1', null, title, ' ', h('span', { class: 'serif' }, serif)), lede && h('p', { class: 'lede' }, lede)),
  action);
const btn = (text, onclick, cls = '', ico = 'plus') => h('button', { type: 'button', class: `btn ${cls}`, onclick }, text, h('span', { class: 'btn-ico' }, icon(ico)));
const due = t => t.data.due ? h('span', { class: `due${isLate(t) ? ' due--late' : ''}` }, isLate(t) ? `Late · ${fmt(t.data.due)}` : fmt(t.data.due)) : null;
const statusChip = s => s === 'doing' ? chip('In progress', 'deep') : s === 'blocked' ? chip('Blocked', 'now') : null;
const empty = text => h('p', { class: 'empty' }, text);
const bar = (pct, cls = '') => { const fill = h('i'); fill.style.width = `${pct}%`; return h('span', { class: `bar ${cls}`, role: 'img', 'aria-label': `${pct}% done` }, fill); };
const openOnKey = fn => e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } };

function quickAdd(key, placeholder, onAdd) {
  const input = keyed(h('input', { placeholder, maxlength: 140, 'aria-label': placeholder }), key);
  return h('form', { class: 'quick', onsubmit: async e => {
    e.preventDefault();
    const title = input.value.trim();
    if (title) { input.value = ''; await onAdd(title); }
  } }, input, h('button', { type: 'submit', 'aria-label': 'Add' }, icon('plus')));
}

function taskRow(t) {
  return h('li', { class: `row${t.data.status === 'done' ? ' done' : ''}` },
    h('input', { type: 'checkbox', checked: t.data.status === 'done', 'aria-label': `Done: ${t.data.title}`, onchange: e => setStatus(t, e.target.checked ? 'done' : 'week') }),
    h('button', { type: 'button', class: 'row-title', onclick: () => taskEditor(t) }, t.data.title),
    h('span', { class: 'row-meta' }, statusChip(t.data.status), due(t), avatar(t.data.owner)));
}
const linkRow = (lead, text, onclick, tail) => h('li', { class: 'row row--link' },
  lead, h('button', { type: 'button', class: 'row-title', onclick }, text), tail && h('span', { class: 'row-meta' }, tail));

// ---- views -----------------------------------------------------------------
function weekView() {
  const mon = monday(), sun = addDays(mon, 6), t = today();
  const tasks = of('task');
  const onPlate = x => x.data.status !== 'done' && (['week', 'doing', 'blocked'].includes(x.data.status) || (x.data.due && x.data.due <= sun));
  const plate = tasks.filter(onPlate);
  const doneWeek = tasks.filter(x => x.data.status === 'done' && x.data.done_at >= mon);
  const owners = [...S.members.map(m => m.user_id), ...(plate.some(x => !who(x.data.owner)) ? [''] : [])];
  const late = plate.filter(isLate).length, blocked = plate.filter(x => x.data.status === 'blocked').length;

  const cols = owners.map(id => {
    const ownerOf = x => (who(x.data.owner) ? x.data.owner : '');
    const mine = plate.filter(x => ownerOf(x) === id).sort(byPlan);
    const done = doneWeek.filter(x => ownerOf(x) === id).length;
    const name = who(id)?.name ?? 'Unassigned';
    const pct = mine.length + done ? Math.round((done / (mine.length + done)) * 100) : 0;
    return h('section', { class: 'card person' },
      h('div', { class: 'person-h' }, avatar(id), h('div', null, h('h2', null, name), h('span', { class: 'mono' }, `${mine.length} open · ${done} done this week`)), bar(pct, 'bar--sm')),
      mine.length ? h('ul', { class: 'rows' }, mine.map(taskRow)) : empty('Nothing planned yet.'),
      id && quickAdd(`week-${id}`, `Add a task for ${name}`, title => newTask({ title, owner: id, status: 'week' })));
  });

  const hiccups = [
    ...tasks.filter(x => x.data.status === 'blocked').map(x => linkRow(h('span', { class: 'sq sq--alert' }), x.data.title, () => taskEditor(x), avatar(x.data.owner))),
    ...of('comment').filter(c => c.data.type === 'hiccup' && byId(c.data.parent) && c.created_at.slice(0, 10) >= addDays(t, -14) && byId(c.data.parent).data.status !== 'blocked')
      .map(c => linkRow(h('span', { class: 'sq sq--amber' }), c.data.body, () => taskEditor(byId(c.data.parent)), avatar(c.created_by))),
  ];
  const soon = [
    ...of('meeting').filter(m => m.data.when >= nowLocal() && m.data.when <= `${addDays(t, 7)}T99`).map(m => ({ when: m.data.when, el: h('li', { class: 'row row--stack' }, h('span', { class: 'mono' }, `Meeting · ${fmtWhen(m.data.when)}`), h('button', { type: 'button', class: 'row-title', onclick: () => meetingEditor(m) }, m.data.title)) })),
    ...of('milestone').filter(m => m.data.status !== 'done' && m.data.due && m.data.due <= addDays(t, 30)).map(m => ({ when: m.data.due, el: h('li', { class: 'row row--stack' }, h('span', { class: 'mono' }, `Milestone · ${fmt(m.data.due)}`), h('button', { type: 'button', class: 'row-title', onclick: () => milestoneEditor(m) }, m.data.title)) })),
  ].sort((a, b) => a.when.localeCompare(b.when)).map(x => x.el);

  return [
    isAdmin() && pending().length > 0 && h('a', { class: 'alert', href: '#security' }, h('span', { class: 'sq sq--alert' }),
      h('span', null, h('b', null, `${plural(pending().length, 'new device')} asking to get in.`), ' Approve it if it\'s yours, block it if not.'), icon('arrow')),
    head('This week', `${fmt(mon)} – ${fmt(sun)}.`, plate.length ? `${plate.length} on the go.` : 'A clear week.', null,
      h('div', { class: 'readout' }, chip(`${doneWeek.length} done`, 'ok'), blocked > 0 && chip(`${blocked} blocked`, 'now'), late > 0 && chip(`${late} late`, 'soon'))),
    h('div', { class: 'grid grid--2' }, cols),
    h('div', { class: 'grid grid--3' },
      h('section', { class: 'card panel' }, h('h2', null, 'Hiccups'), hiccups.length ? h('ul', { class: 'rows' }, hiccups) : empty('Nothing in the way.')),
      h('section', { class: 'card panel' }, h('h2', null, 'Coming up'), soon.length ? h('ul', { class: 'rows' }, soon) : empty('No meetings or milestones soon.')),
      h('section', { class: 'card panel' }, h('h2', null, 'Done this week'), doneWeek.length ? h('ul', { class: 'rows' }, doneWeek.map(taskRow)) : empty('Nothing ticked off yet.'))),
  ];
}

function boardView() {
  const f = S.filter;
  const areas = [...new Set([...of('task').map(t => t.data.area).filter(Boolean)])].sort();
  const tasks = of('task').filter(t => (!f.owner || (f.owner === '-' ? !who(t.data.owner) : t.data.owner === f.owner)) && (!f.area || t.data.area === f.area));
  const notes = id => of('comment').filter(c => c.data.parent === id).length;

  const seg = (key, opts) => h('div', { class: 'seg', role: 'group' }, opts.map(([v, l]) =>
    h('button', { type: 'button', class: f[key] === v ? 'is-on' : '', 'aria-pressed': String(f[key] === v), onclick: () => { f[key] = v; render(); } }, l)));

  const card = t => h('article', {
    class: `task${t.data.priority === 'high' ? ' task--high' : ''}`, draggable: 'true', tabindex: '0', 'aria-label': t.data.title,
    ondragstart: e => { e.dataTransfer.setData('text/plain', t.id); e.dataTransfer.effectAllowed = 'move'; e.currentTarget.classList.add('dragging'); },
    ondragend: e => e.currentTarget.classList.remove('dragging'),
    onclick: () => taskEditor(t), onkeydown: openOnKey(() => taskEditor(t)),
  },
  (t.data.area || t.data.priority === 'high') && h('div', { class: 'task-top' }, t.data.area && h('span', { class: 'mono' }, t.data.area), t.data.priority === 'high' && chip('High', 'now')),
  h('p', { class: 'task-title' }, t.data.title),
  byId(t.data.milestone) && h('p', { class: 'task-ms' }, byId(t.data.milestone).data.title),
  h('div', { class: 'task-meta' }, avatar(t.data.owner), due(t), notes(t.id) > 0 && h('span', { class: 'mono' }, plural(notes(t.id), 'note'))));

  const cols = STATUS.map(([s, name]) => {
    const all = tasks.filter(t => t.data.status === s);
    const list = s === 'done' ? all.sort((a, b) => b.data.done_at.localeCompare(a.data.done_at)).slice(0, 30) : all.sort(byPlan);
    return h('section', {
      class: `col col--${s}`,
      ondragover: e => { e.preventDefault(); e.currentTarget.classList.add('over'); },
      ondragleave: e => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.classList.remove('over'); },
      ondrop: e => { e.preventDefault(); e.currentTarget.classList.remove('over'); const t = byId(e.dataTransfer.getData('text/plain')); if (t && t.data.status !== s) setStatus(t, s); },
    },
    h('div', { class: 'col-h' }, h('span', { class: 'dot' }), h('span', { class: 'col-name' }, name), h('span', { class: 'count' }, String(all.length))),
    h('div', { class: 'col-body' }, list.length ? list.map(card) : h('p', { class: 'drop' }, 'Drop a card here')),
    s !== 'done' && quickAdd(`col-${s}`, 'Add a task', title => newTask({ title, status: s, owner: f.owner && f.owner !== '-' ? f.owner : S.me.user_id, area: f.area })));
  });

  return [
    head('Board', 'Everything', 'on the go.', 'Drag cards between columns. Open one for details, updates and hiccups.', btn('New task', () => taskEditor())),
    h('div', { class: 'filters' },
      seg('owner', [['', 'Everyone'], ...S.members.map(m => [m.user_id, m.name]), ['-', 'Unassigned']]),
      seg('area', [['', 'All areas'], ...areas.map(a => [a, a])])),
    h('div', { class: 'board' }, cols),
  ];
}

function roadmapView() {
  const ms = of('milestone').sort((a, b) => (a.data.due || '9999').localeCompare(b.data.due || '9999'));
  const groups = new Map();
  for (const m of ms) {
    const d = m.data.due ? asDate(m.data.due) : null;
    const k = d ? `Q${Math.floor(d.getMonth() / 3) + 1} ${d.getFullYear()}` : 'No date yet';
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  const card = m => {
    const tasks = of('task').filter(t => t.data.milestone === m.id);
    const done = tasks.filter(t => t.data.status === 'done').length;
    const pct = tasks.length ? Math.round((done / tasks.length) * 100) : (m.data.status === 'done' ? 100 : 0);
    const late = m.data.status !== 'done' && m.data.due && m.data.due < today();
    const days = m.data.due ? Math.round((asDate(m.data.due) - asDate(today())) / 864e5) : null;
    return h('article', { class: `card tile ms--${m.data.status}`, tabindex: '0', onclick: () => milestoneEditor(m), onkeydown: openOnKey(() => milestoneEditor(m)) },
      h('div', { class: 'task-top' }, h('span', { class: 'mono' }, [m.data.area, m.data.due && fmt(m.data.due)].filter(Boolean).join(' · ') || 'Milestone'),
        late ? chip('Late', 'now') : m.data.status === 'done' ? chip('Done', 'ok') : m.data.status === 'active' ? chip('Under way', 'deep') : chip('Planned', 'info')),
      h('h3', null, m.data.title),
      m.data.notes && h('p', { class: 'clamp' }, m.data.notes),
      h('div', { class: 'tile-foot' },
        bar(pct, m.data.status === 'done' ? 'bar--ok' : ''),
        h('div', { class: 'task-meta' }, h('span', { class: 'mono' }, tasks.length ? `${done} of ${plural(tasks.length, 'task')}` : 'No tasks yet'),
          days !== null && m.data.status !== 'done' && h('span', { class: 'mono push' }, days > 0 ? `${days} days left` : days === 0 ? 'Due today' : `${-days} days over`))));
  };
  return [
    head('Roadmap', 'The long game,', 'step by step.', 'Milestones for the months ahead. Link tasks to one and its bar fills as they get done.', btn('New milestone', () => milestoneEditor())),
    ms.length ? [...groups].map(([k, list]) => h('section', { class: 'group' }, h('h2', { class: 'mono' }, k), h('div', { class: 'grid grid--3' }, list.map(card))))
      : empty('No milestones yet. Add the first big thing you want done.'),
  ];
}

function meetingsView() {
  const all = of('meeting'), cut = nowLocal();
  const up = all.filter(m => m.data.when >= cut).sort((a, b) => a.data.when.localeCompare(b.data.when));
  const past = all.filter(m => m.data.when < cut).sort((a, b) => b.data.when.localeCompare(a.data.when));
  const card = m => {
    const acts = of('task').filter(t => t.data.meeting === m.id);
    const open = acts.filter(t => t.data.status !== 'done').length;
    const d = asDate(m.data.when);
    return h('article', { class: 'card tile tile--meet', tabindex: '0', onclick: () => meetingEditor(m), onkeydown: openOnKey(() => meetingEditor(m)) },
      h('div', { class: 'cal' }, h('span', { class: 'mono' }, d.toLocaleDateString('en-US', { month: 'short' })), h('b', null, String(d.getDate()))),
      h('div', { class: 'tile-body' },
        h('span', { class: 'mono' }, fmtWhen(m.data.when)),
        h('h3', null, m.data.title),
        m.data.notes && h('p', { class: 'clamp' }, m.data.notes),
        h('div', { class: 'task-meta' }, h('span', { class: 'stack' }, (m.data.attendees ?? []).map(avatar)), acts.length > 0 && chip(`${open} of ${acts.length} actions open`, open ? 'soon' : 'ok'))));
  };
  return [
    head('Meetings', 'Talk it through,', 'write it down.', 'Agendas, notes and decisions. Action items become tasks on the board.', btn('New meeting', () => meetingEditor())),
    h('section', { class: 'group' }, h('h2', { class: 'mono' }, 'Coming up'), up.length ? h('div', { class: 'grid grid--3' }, up.map(card)) : empty('Nothing booked.')),
    h('section', { class: 'group' }, h('h2', { class: 'mono' }, 'Past'), past.length ? h('div', { class: 'grid grid--3' }, past.map(card)) : empty('No past meetings yet.')),
  ];
}

function notesView() {
  const notes = of('note').sort((a, b) => (b.data.pinned - a.data.pinned) || b.updated_at.localeCompare(a.updated_at));
  return [
    head('Notes', 'Ideas, links', 'and loose ends.', 'Anything worth keeping that isn\'t a task. Pin the ones you open most.', btn('New note', () => noteEditor())),
    notes.length ? h('div', { class: 'grid grid--3' }, notes.map(n => h('article', { class: `card tile${n.data.pinned ? ' tile--pinned' : ''}`, tabindex: '0', onclick: () => noteEditor(n), onkeydown: openOnKey(() => noteEditor(n)) },
      h('div', { class: 'task-top' }, h('span', { class: 'mono' }, `Edited ${ago(n.updated_at)}`), n.data.pinned && chip('Pinned', 'deep')),
      h('h3', null, n.data.title), h('p', { class: 'clamp clamp--long' }, n.data.body))))
      : empty('No notes yet.'),
  ];
}

function securityView() {
  const devName = id => S.devices.find(d => d.id === id);
  const act = async (d, status) => {
    if (status === 'blocked' && !confirm(`Block ${d.label} (${who(d.user_id)?.name ?? 'unknown'})? It's signed out now and can't get back in from that browser.`)) return;
    try {
      await S.store.setDevice(d.id, status);
      await load(); render();
      toast(status === 'blocked'
        ? `Blocked. If nobody recognises it, ${d.user_id === S.me.user_id ? 'change your password below' : `ask ${who(d.user_id)?.name} to change their password`}: whoever it was knows it.`
        : 'Approved. That device can open the tracker now.');
    } catch (e) { fail(e); }
  };
  const actions = d => d.id === S.device ? chip('This device', 'deep')
    : !isAdmin() ? null
    : d.status === 'pending' ? h('span', { class: 'acts' }, h('button', { type: 'button', class: 'btn btn--sm', onclick: () => act(d, 'approved') }, 'Approve'), h('button', { type: 'button', class: 'btn btn--sm btn--light', onclick: () => act(d, 'blocked') }, 'Block'))
    : d.status === 'blocked' ? h('button', { type: 'button', class: 'lnk', onclick: () => act(d, 'approved') }, 'Unblock')
    : h('button', { type: 'button', class: 'lnk lnk--danger', onclick: () => act(d, 'blocked') }, 'Block');
  const state = d => d.status === 'approved' ? chip('Trusted', 'ok') : d.status === 'pending' ? chip('Waiting', 'soon') : chip('Blocked', 'now');
  const where = d => h('span', { class: 'where' }, h('span', null, placeName(d.place)), h('span', { class: 'mono' }, d.last_ip || 'No address'));

  const devRow = d => h('tr', { class: d.status === 'pending' ? 'is-pending' : d.status === 'blocked' ? 'is-blocked' : '' },
    h('td', null, h('span', { class: 'dev' }, avatar(d.user_id), h('span', null, h('b', null, d.label || 'Unknown browser'), h('span', { class: 'mono' }, who(d.user_id)?.is_admin ? `${who(d.user_id).name} · admin` : who(d.user_id)?.name ?? '')))),
    h('td', null, where(d)),
    h('td', { class: 'num' }, fmt(d.first_seen)),
    h('td', { class: 'num' }, ago(d.last_seen)),
    h('td', null, state(d)),
    h('td', { class: 'right' }, actions(d)));

  const trusted = S.devices.filter(d => d.status === 'approved');
  const places = new Set(trusted.map(d => placeName(d.place)));

  const pw = h('input', { type: 'password', autocomplete: 'new-password', minlength: 12, maxlength: 200, required: true });
  const pw2 = h('input', { type: 'password', autocomplete: 'new-password', minlength: 12, maxlength: 200, required: true });
  const pwForm = h('form', { class: 'card panel', onsubmit: async e => {
    e.preventDefault();
    if (pw.value !== pw2.value) return toast('The two passwords don\'t match.');
    try {
      await S.store.changePassword(pw.value);
      await S.store.signOutOthers();
      pw.value = pw2.value = '';
      toast('Password changed. Your other devices are signed out; they stay trusted and can sign in with the new one.');
    } catch (x) { fail(x); }
  } },
  h('h2', null, 'Change my password'),
  h('p', { class: 'muted' }, 'At least 12 characters. Your other devices are signed out when it changes.'),
  h('div', { class: 'fields' }, h('label', { class: 'field' }, h('span', { class: 'mono' }, 'New password'), pw), h('label', { class: 'field' }, h('span', { class: 'mono' }, 'Again'), pw2)),
  h('div', null, h('button', { type: 'submit', class: 'btn btn--sm' }, 'Change password', h('span', { class: 'btn-ico' }, icon('arrow')))));

  return [
    head('Security', 'Who\'s signed in,', 'and from where.', isAdmin()
      ? 'Every browser that signs in shows up here. New ones wait until you approve them, and only you can approve or block.'
      : `Every browser that signs in shows up here. ${S.members.find(m => m.is_admin)?.name ?? 'The admin'} approves new ones and blocks any nobody knows.`, null),
    h('div', { class: 'stats' },
      h('div', { class: 'stat' }, h('span', { class: 'mono' }, 'Trusted devices'), h('b', null, String(trusted.length))),
      h('div', { class: 'stat' }, h('span', { class: 'mono' }, 'Places'), h('b', null, String(places.size)), h('span', { class: 'muted' }, [...places].join(', '))),
      h('div', { class: `stat${pending().length ? ' stat--alert' : ''}` }, h('span', { class: 'mono' }, 'Waiting for approval'), h('b', null, String(pending().length))),
      h('div', { class: 'stat' }, h('span', { class: 'mono' }, 'Blocked'), h('b', null, String(S.devices.filter(d => d.status === 'blocked').length)))),
    h('section', { class: 'card' },
      h('div', { class: 'card-h' }, h('h2', null, 'Devices'), h('span', { class: 'muted' }, 'Browser and time zone are what the device says about itself. The address is what the server saw.')),
      h('div', { class: 'scroll-x' }, h('table', { class: 'tbl' },
        h('thead', null, h('tr', null, ['Device', 'Where', 'First seen', 'Last active', 'Status', ''].map(x => h('th', null, x)))),
        h('tbody', null, [...pending(), ...S.devices.filter(d => d.status !== 'pending')].map(devRow))))),
    h('div', { class: 'grid grid--split' },
      h('section', { class: 'card panel' }, h('h2', null, 'Recent sign-ins'),
        S.signIns.length ? h('ul', { class: 'rows' }, S.signIns.map(s => { const d = devName(s.device_id); return h('li', { class: 'row' },
          avatar(d?.user_id), h('span', { class: 'row-title row-title--plain' }, d?.label ?? 'Removed device', h('span', { class: 'mono' }, `${placeName(d?.place)} · ${s.ip ?? 'no address'}`)),
          h('span', { class: 'row-meta mono' }, ago(s.at))); })) : empty('No sign-ins yet.')),
      h('div', { class: 'stack-y' }, pwForm,
        h('section', { class: 'card panel' }, h('h2', null, 'If something looks wrong'),
          h('ol', { class: 'steps' },
            h('li', null, 'Block any device neither of you recognises.'),
            h('li', null, 'Change the password of the person it signed in as.'),
            h('li', null, 'Check the sign-in list again tomorrow.'))))),
  ];
}

// ---- editors (one dialog, built from a field list) ------------------------
function field(f, value) {
  let input;
  if (f.type === 'textarea') input = h('textarea', { rows: f.rows ?? 4, maxlength: 10000, value: value ?? '', placeholder: f.placeholder });
  else if (f.type === 'select') { input = h('select', null, f.options.map(([v, l]) => h('option', { value: v }, l))); input.value = value ?? f.options[0][0]; }
  else if (f.type === 'checkbox') return { el: h('label', { class: 'check' }, input = h('input', { type: 'checkbox', checked: !!value }), f.label), get: () => input.checked };
  else if (f.type === 'people') {
    const boxes = S.members.map(m => h('input', { type: 'checkbox', value: m.user_id, checked: (value ?? []).includes(m.user_id) }));
    return { el: h('fieldset', { class: `field${f.wide ? ' wide' : ''}` }, h('legend', { class: 'mono' }, f.label), h('div', { class: 'checks' }, boxes.map((b, i) => h('label', { class: 'check' }, b, avatar(S.members[i].user_id), S.members[i].name)))), get: () => boxes.filter(b => b.checked).map(b => b.value) };
  } else input = h('input', { type: f.type ?? 'text', value: value ?? '', maxlength: 140, list: f.list, required: f.required, placeholder: f.placeholder });
  return { el: h('label', { class: `field${f.wide ? ' wide' : ''}` }, h('span', { class: 'mono' }, f.label), input), get: () => (typeof input.value === 'string' ? input.value.trim() : input.value) };
}

function editor(kind, item, title, fields, defaults, extra) {
  const data = { ...defaults, ...(item?.data ?? {}) };
  const got = fields.map(f => [f.key, field(f, data[f.key])]);
  const form = h('form', { class: 'modal', onsubmit: async e => {
    e.preventDefault();
    for (const [k, f] of got) data[k] = f.get();
    if (!data.title) return toast('Give it a title first.');
    if (await save(kind, item, data)) dlg.close();
  } },
  h('div', { class: 'modal-h' }, h('div', null, h('span', { class: 'mono' }, item ? `Edit ${kind}` : `New ${kind}`), h('h2', null, title)),
    h('button', { type: 'button', class: 'x', 'aria-label': 'Close', onclick: () => dlg.close() }, icon('close'))),
  h('div', { class: 'fields' }, got.map(([, f]) => f.el)),
  h('div', { class: 'modal-f' },
    item && h('button', { type: 'button', class: 'lnk lnk--danger', onclick: () => remove(item) }, 'Delete'),
    h('button', { type: 'button', class: 'btn btn--sm btn--light', onclick: () => dlg.close() }, 'Cancel'),
    h('button', { type: 'submit', class: 'btn btn--sm' }, 'Save', h('span', { class: 'btn-ico' }, icon('arrow')))));
  dlg.replaceChildren(form, ...(extra ? [extra] : []));
  if (!dlg.open) dlg.showModal();
  dlg.scrollTop = 0;
  form.querySelector('input,textarea')?.focus();
}

const areaList = () => h('datalist', { id: 'areas' }, [...new Set(of('task').map(t => t.data.area).filter(Boolean))].map(a => h('option', { value: a })));
const people = blank => [[blank ? '' : S.me.user_id, blank ? 'Unassigned' : S.me.name], ...S.members.filter(m => blank || m.user_id !== S.me.user_id).map(m => [m.user_id, m.name])];

// A block under the form that redraws itself, so adding to it never wipes unsaved edits above.
function live(build) {
  const box = h('section', { class: 'log' });
  const draw = () => redraw(box, build(draw));
  draw();
  return box;
}

function taskEditor(t) {
  const ms = [['', 'None'], ...of('milestone').filter(m => m.data.status !== 'done' || m.id === t?.data.milestone).map(m => [m.id, m.data.title])];
  const log = t && live(draw => {
    const list = of('comment').filter(c => c.data.parent === t.id).sort((a, b) => a.created_at.localeCompare(b.created_at));
    const body = keyed(h('textarea', { rows: 2, maxlength: 4000, placeholder: 'Progress, a hiccup, a thought…', 'aria-label': 'New update' }), 'log-body');
    const type = h('select', { 'aria-label': 'Kind of update' }, h('option', { value: 'update' }, 'Update'), h('option', { value: 'hiccup' }, 'Hiccup'));
    return [h('h3', { class: 'mono' }, 'Updates and hiccups'),
      list.length ? h('ul', { class: 'timeline' }, list.map(c => h('li', { class: c.data.type === 'hiccup' ? 'is-hiccup' : '' },
        h('div', { class: 'task-meta' }, avatar(c.created_by), h('b', null, who(c.created_by)?.name ?? ''), c.data.type === 'hiccup' && chip('Hiccup', 'now'), h('span', { class: 'mono push' }, ago(c.created_at))),
        h('p', { class: 'pre' }, c.data.body)))) : empty('Nothing logged yet.'),
      h('div', { class: 'logadd' }, body, h('div', { class: 'task-meta' }, type, h('button', { type: 'button', class: 'btn btn--sm btn--light push', onclick: async () => {
        if (!body.value.trim()) return;
        if (await save('comment', null, { parent: t.id, type: type.value, body: body.value.trim() })) draw();
      } }, 'Add', h('span', { class: 'btn-ico' }, icon('plus')))))];
  });
  editor('task', t, t ? t.data.title : 'New task', [
    { key: 'title', label: 'Title', required: true, wide: true, placeholder: 'What needs doing?' },
    { key: 'owner', label: 'Who', type: 'select', options: people(true) },
    { key: 'status', label: 'Status', type: 'select', options: STATUS },
    { key: 'due', label: 'Deadline', type: 'date' },
    { key: 'priority', label: 'Priority', type: 'select', options: PRIORITY },
    { key: 'area', label: 'Area', list: 'areas' },
    { key: 'milestone', label: 'Milestone', type: 'select', options: ms },
    { key: 'notes', label: 'Details', type: 'textarea', wide: true },
  ], { owner: S.me.user_id, status: 'week', priority: 'normal', area: '', milestone: '', meeting: '', notes: '', due: '', done_at: '' }, h('div', null, areaList(), log));
}

function milestoneEditor(m) {
  editor('milestone', m, m ? m.data.title : 'New milestone', [
    { key: 'title', label: 'Title', required: true, wide: true },
    { key: 'due', label: 'Target date', type: 'date' },
    { key: 'status', label: 'Status', type: 'select', options: MS_STATUS },
    { key: 'area', label: 'Area', list: 'areas' },
    { key: 'notes', label: 'What done looks like', type: 'textarea', wide: true },
  ], { status: 'planned', area: '', notes: '', due: '' }, h('div', null, areaList(), m && live(draw => {
    const tasks = of('task').filter(t => t.data.milestone === m.id).sort(byPlan);
    return [h('h3', { class: 'mono' }, 'Tasks'),
      tasks.length ? h('ul', { class: 'rows' }, tasks.map(taskRow)) : empty('No tasks linked yet.'),
      quickAdd('ms-add', 'Add a task to this milestone', async title => { if (await newTask({ title, status: 'backlog', milestone: m.id, area: m.data.area })) draw(); })];
  })));
}

function meetingEditor(m) {
  editor('meeting', m, m ? m.data.title : 'New meeting', [
    { key: 'title', label: 'Title', required: true },
    { key: 'when', label: 'When', type: 'datetime-local' },
    { key: 'attendees', label: 'Who\'s in it', type: 'people', wide: true },
    { key: 'notes', label: 'Agenda and notes', type: 'textarea', rows: 6, wide: true },
    { key: 'decisions', label: 'Decisions', type: 'textarea', rows: 3, wide: true },
  ], { when: nowLocal(), attendees: S.members.map(x => x.user_id), notes: '', decisions: '' }, m && live(draw => {
    const acts = of('task').filter(t => t.data.meeting === m.id);
    const owner = h('select', { 'aria-label': 'Who' }, people(false).map(([v, l]) => h('option', { value: v }, l)));
    return [h('h3', { class: 'mono' }, 'Action items'),
      acts.length ? h('ul', { class: 'rows' }, acts.map(taskRow)) : empty('No action items yet.'),
      h('div', { class: 'task-meta' }, owner, quickAdd('mt-add', 'Add an action item', async title => { if (await newTask({ title, owner: owner.value, meeting: m.id })) draw(); }))];
  }));
}

function noteEditor(n) {
  editor('note', n, n ? n.data.title : 'New note', [
    { key: 'title', label: 'Title', required: true, wide: true },
    { key: 'body', label: 'Note', type: 'textarea', rows: 12, wide: true },
    { key: 'pinned', label: 'Pin to the top', type: 'checkbox' },
  ], { body: '', pinned: false });
}

// ---- shell, sign-in, boot --------------------------------------------------
const VIEWS = { week: weekView, board: boardView, roadmap: roadmapView, meetings: meetingsView, notes: notesView, security: securityView };

function render() {
  const $view = document.getElementById('view');
  if (!$view) return;
  const counts = {
    week: of('task').filter(t => t.data.owner === S.me.user_id && ['week', 'doing', 'blocked'].includes(t.data.status)).length,
    board: of('task').filter(t => t.data.status !== 'done').length,
    security: isAdmin() ? pending().length : 0,
  };
  for (const [k, { a, badge }] of Object.entries(S.nav)) {
    a.classList.toggle('is-on', k === S.tab);
    k === S.tab ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current');
    badge.textContent = counts[k] ? String(counts[k]) : '';
    badge.hidden = !counts[k];
  }
  S.syncEl.textContent = S.synced ? `Synced ${fmtTime(S.synced)}` : '';
  const on = S.nav[S.tab].a;
  on.parentElement.scrollLeft = on.offsetLeft - 12; // phones: the tab strip scrolls sideways
  const key = document.activeElement?.dataset?.key;
  const fresh = $view.dataset.tab !== S.tab;
  $view.dataset.tab = S.tab;
  $view.replaceChildren(h('div', { class: fresh ? 'view view--in' : 'view' }, [VIEWS[S.tab]()].flat(Infinity).filter(Boolean)));
  if (key) $view.querySelector(`[data-key="${CSS.escape(key)}"]`)?.focus();
}

function shell() {
  // Name and logo come from the database after sign-in; the public code stays generic.
  // The logo is drawn as an image, so even a hostile SVG can't run anything.
  const name = S.ws?.name || 'Tracker';
  const logo = S.ws?.logo_svg ? `data:image/svg+xml,${encodeURIComponent(S.ws.logo_svg)}` : 'mark.svg';
  document.title = S.ws?.name ? `${name} tracker` : name;
  document.getElementById('icon').href = S.ws?.logo_svg ? logo : 'favicon.svg';
  S.nav = Object.fromEntries(TABS.map(([k, l]) => {
    const badge = h('span', { class: `badge${k === 'security' ? ' badge--alert' : ''}`, hidden: true });
    return [k, { a: h('a', { href: `#${k}` }, icon(k), h('span', null, l), badge), badge }];
  }));
  S.syncEl = h('span', null);
  $app.replaceChildren(...[ // filter: replaceChildren would print a skipped `false` as text
    h('header', { class: 'top' },
      h('a', { class: 'logo', href: '#week' }, h('img', { src: logo, alt: '' }), h('span', null, name)), S.ws?.name && chip('Tracker', 'deep', true),
      h('div', { class: 'top-right' },
        h('button', { type: 'button', class: 'sync', title: 'Refresh now', onclick: () => refresh(true) }, h('i'), S.syncEl),
        h('span', { class: 'me' }, avatar(S.me.user_id), h('span', { class: 'me-name' }, S.me.name)),
        h('button', { type: 'button', class: 'lnk', onclick: async () => { await S.store.signOut(); loginView(); } }, 'Sign out'))),
    S.store.mode === 'demo' && h('div', { class: 'demo-bar mono' }, 'Local preview · data stays in this browser'),
    h('div', { class: 'app' },
      h('nav', { class: 'side', 'aria-label': 'Sections' }, TABS.map(([k]) => S.nav[k].a)),
      h('main', { class: 'main', id: 'view' })),
  ].filter(Boolean));
  render();
}

// Deliberately generic: this page is public, so it names nothing and explains nothing.
function gate(...kids) {
  S.me = null;
  dlg.close();
  document.title = 'Sign in';
  document.getElementById('icon').href = 'lock.svg';
  $app.replaceChildren(h('div', { class: 'gate' }, h('div', { class: 'gate-card' }, kids)));
}

function loginView(msg = '') {
  const email = h('input', { type: 'email', autocomplete: 'username', required: true, maxlength: 254 });
  const pw = h('input', { type: 'password', autocomplete: 'current-password', required: true, maxlength: 200 });
  const err = h('p', { class: 'err', role: 'alert' }, msg);
  const go = h('button', { type: 'submit', class: 'gate-btn' }, 'Sign in');
  gate(h('form', { onsubmit: async e => {
    e.preventDefault();
    go.disabled = true; go.textContent = 'Signing in…'; err.textContent = '';
    try { await enter(await S.store.signIn(email.value, pw.value)); } catch (x) { err.textContent = x instanceof AuthError ? 'Sign-in failed.' : x.message; pw.value = ''; go.disabled = false; go.textContent = 'Sign in'; }
  } },
  h('h1', null, 'Sign in'),
  h('label', { class: 'gate-field' }, h('span', null, 'Email'), email),
  h('label', { class: 'gate-field' }, h('span', null, 'Password'), pw),
  err, go,
  S.store.mode === 'demo' && h('p', { class: 'gate-hint' }, 'Local preview: admin@local or partner@local, password "preview".')));
  email.focus();
}

function waitingView() {
  gate(h('h1', null, 'Waiting for approval'),
    h('p', null, 'This browser is new. Ask the admin to approve it, then sign in again.'),
    h('button', { type: 'button', class: 'gate-btn', onclick: () => loginView() }, 'Back to sign in'));
}

// Two-step: the authenticator app's code, asked once per sign-in. Staying signed in keeps it.
function codeForm(factor, button) {
  const code = h('input', { inputmode: 'numeric', autocomplete: 'one-time-code', pattern: '[0-9]{6}', maxlength: 6, required: true, 'aria-label': '6-digit code', class: 'gate-code' });
  const err = h('p', { class: 'err', role: 'alert' });
  const go = h('button', { type: 'submit', class: 'gate-btn' }, button);
  const form = h('form', { onsubmit: async e => {
    e.preventDefault();
    go.disabled = true; err.textContent = '';
    try { await S.store.verify(factor, code.value.trim()); await enter(); }
    catch (x) {
      if (x instanceof AuthError) return loginView('Sign-in failed.');
      err.textContent = 'That code didn\'t work. Codes change every 30 seconds; try the current one.';
      code.value = ''; go.disabled = false; code.focus();
    }
  } },
  h('label', { class: 'gate-field' }, h('span', null, '6-digit code'), code), err, go,
  h('button', { type: 'button', class: 'gate-link', onclick: async () => { await S.store.signOut(); loginView(); } }, 'Sign out'));
  return [form, code];
}

function codeView(factor) {
  const [form, code] = codeForm(factor, 'Continue');
  gate(h('h1', null, 'Enter your code'), h('p', null, 'Open your authenticator app and type the 6-digit code.'), form);
  code.focus();
}

async function enrollView() {
  const f = await S.store.enroll();
  const [form, code] = codeForm(f.id, 'Turn on and continue');
  const secret = f.secret.replace(/(.{4})/g, '$1 ').trim();
  gate(h('h1', null, 'Set up two-step sign-in'),
    h('p', null, 'Scan this with an authenticator app (Google Authenticator, Microsoft Authenticator, 1Password or similar), then enter the code it shows.'),
    f.qr ? h('img', { class: 'gate-qr', src: f.qr, alt: 'QR code for your authenticator app', width: 180, height: 180 }) : h('div', { class: 'gate-qr gate-qr--none' }, 'QR code shows here once connected. In the preview, any 6 digits work.'),
    h('details', { class: 'gate-more' }, h('summary', null, 'Can\'t scan? Type this key instead'), h('code', null, secret)),
    form);
  code.focus();
}

async function enter() {
  const mfa = await S.store.mfa();
  if (mfa.aal !== 'aal2') return mfa.factor ? codeView(mfa.factor) : enrollView();
  const reg = await S.store.registerDevice();
  if (reg?.status === 'pending') { await S.store.signOut(); return waitingView(); } // its session is already ended server-side
  if (reg?.status !== 'approved') { await S.store.signOut(); return loginView('Sign-in failed.'); } // blocked or not a member: say no more
  S.device = reg.device;
  const [members, , user, ws] = await Promise.all([S.store.members(), load(), S.store.restore(), S.store.workspace()]);
  S.ws = ws;
  S.members = members;
  S.me = members.find(m => m.user_id === user?.id);
  if (!S.me) { await S.store.signOut(); return loginView('Sign-in failed.'); }
  shell();
}

addEventListener('hashchange', () => { const k = location.hash.slice(1); if (VIEWS[k] && S.me) { dlg.close(); S.tab = k; render(); scrollTo(0, 0); } });
addEventListener('focus', () => refresh());
setInterval(() => refresh(), 30000); // ponytail: polling, not live sync. Fine for two people; Supabase Realtime if it ever feels slow.

(async function boot() {
  if (window.top !== window.self) return; // refuse to run inside someone else's frame
  S.tab = VIEWS[location.hash.slice(1)] ? location.hash.slice(1) : 'week';
  try {
    S.store = makeStore();
    if (!S.store) return gate(h('h1', null, 'Not available'));
    (await S.store.restore()) ? await enter() : loginView();
  } catch (e) {
    if (e instanceof AuthError) return loginView();
    console.error(e);
    gate(h('h1', null, 'Something went wrong'), h('p', { class: 'err' }, e.message));
  }
})();
