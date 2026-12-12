const titles = { '/': 'Overview', '/settings': 'XP settings', '/shop': 'Shop', '/giveaways': 'Giveaways', '/activity': 'Activity ledger' };
const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
}[char]));
const number = value => Number(value || 0).toLocaleString('en-US');
const csrf = view => `<input type="hidden" name="csrf" value="${escape(view.csrf)}">`;
const value = (view, key, saved) => escape(view.draft ? view.draft.get(key) : saved);

const actions = {
  'dashboard:xp-settings': 'XP settings',
  'dashboard:shop/save': 'Save shop item',
  'dashboard:shop/remove': 'Remove shop item',
  'dashboard:giveaways/style': 'Giveaway appearance',
  'economy:daily': 'Daily claim',
  'economy:work': 'Work reward',
  'economy:pay': 'Coin transfer',
  'economy:buy': 'Shop purchase',
  'xp:enroll': 'Join XP',
  'xp:withdraw': 'Leave XP',
  'xp:configure': 'XP settings',
  'xp:adjust': 'Adjust XP',
  'xp:voice': 'Voice XP settings',
  'xp:exclude': 'XP exclusion',
  'xp:multiplier': 'XP multiplier',
  'xp:reward': 'XP reward',
  'xp:reward-remove': 'Remove XP reward',
  'points:adjust': 'Adjust points',
  'economy:stock': 'Save shop item',
  'economy:remove': 'Remove shop item',
};
function actionLabel(action) {
  if (Object.hasOwn(actions, action)) return actions[action];
  if (/^giveaway:[a-z-]+$/.test(action)) return 'Giveaway · ' + action.slice(9).replaceAll('-', ' ');
  return action;
}

function summary(result) {
  try {
    const values = JSON.parse(result);
    const parts = [];
    if (typeof values.enabled === 'boolean') parts.push(values.enabled ? 'Enabled' : 'Disabled');
    for (const [key, label] of [['amount', 'Amount'], ['coins', 'Coins'], ['points', 'Points'], ['xp', 'XP'], ['price', 'Price']]) {
      if (Number.isFinite(values[key])) parts.push(`${label} ${number(values[key])}`);
    }
    if (Number.isFinite(values.cooldown)) parts.push(`${number(values.cooldown / 1000)}s cooldown`);
    return parts.join(' · ') || 'Completed';
  } catch { return 'Completed'; }
}
function timestamp(value) {
  const date = new Date(value);
  if (!Number.isFinite(date.valueOf())) return 'Unavailable';
  const iso = date.toISOString();
  return `<time datetime="${iso}">${iso.slice(0, 10)} ${iso.slice(11, 19)}</time>`;
}
function ledger(activity, page = 1) {
  if (!activity.length) return page === 1
    ? '<p class="panel muted">No recorded activity yet. Shop changes, XP settings and economy commands appear here.</p>'
    : '<p class="panel muted">No activity on this page. <a href="/activity">Return to recent activity</a></p>';
  const rows = activity.map(row => {
    const action = actionLabel(row.action);
    return `<tr><td>${timestamp(row.created_at)}</td><td><code>${escape(row.user_id)}</code></td>
      <td>${escape(action)}</td><td>${escape(summary(row.result))}</td></tr>`;
  });
  return `<div class="table" tabindex="0" role="region" aria-label="Activity">
    <table><thead><tr><th scope="col">Time (UTC)</th><th scope="col">Member ID</th><th scope="col">Action</th><th scope="col">Result</th></tr></thead>
    <tbody>${rows.join('')}</tbody></table></div>`;
}

function overview(view) {
  const { totals, xp } = view;
  const cards = [
    ['Tracked members', totals.members], ['XP participants', totals.opted_in], ['Total XP', totals.xp],
    ['Total points', totals.points], ['Total coins', totals.coins], ['Daily claims · past 24 hours', totals.daily],
    ['Members who worked · past 24 hours', totals.work],
  ];
  return `<section class="cards" aria-label="Server statistics">
    ${cards.map(([label, n]) => `<article class="panel"><h2>${label}</h2><strong>${number(n)}</strong></article>`).join('')}
    <article class="panel"><h2>Message XP</h2><strong>${xp.xp_enabled ? 'On' : 'Off'}</strong>
      <a href="/settings">Edit XP settings</a></article></section>
    <div class="section-heading"><h2>Recent activity</h2><a href="/activity">View activity ledger</a></div>
    ${ledger(view.activity)}`;
}

function xpSettings(view) {
  const enabled = view.draft ? view.draft.get('enabled') === 'on' : view.xp.xp_enabled;
  return `<section class="panel settings"><form action="/settings/xp" method="post">${csrf(view)}
    <label class="check"><input type="checkbox" name="enabled" ${enabled ? 'checked' : ''}>Enable message XP</label>
    <label>XP per message <small>1–100</small>
      <input name="amount" type="number" min="1" max="100" required value="${value(view, 'amount', view.xp.xp_amount)}"></label>
    <label>Cooldown in seconds <small>15–3,600</small>
      <input name="cooldown" type="number" min="15" max="3600" required value="${value(view, 'cooldown', view.xp.xp_cooldown / 1000)}"></label>
    <p class="muted">Members opt in with <code>/xp enroll</code>. Changes apply to future messages.</p>
    <button>Save XP settings</button></form></section>`;
}

function shop(view) {
  const rows = view.items.map(item => {
    const key = escape(item.item_id);
    return `<tr><td><code>${key}</code></td><td>${escape(item.name)}</td><td>${number(item.price)}</td>
      <td><div class="actions"><a href="/shop?edit=${encodeURIComponent(item.item_id)}#item-editor" aria-label="Edit ${key}">Edit</a>
      <details><summary aria-label="Remove ${key}">Remove</summary>
        <form action="/shop/remove" method="post">${csrf(view)}<input type="hidden" name="id" value="${key}">
        <p>Remove <strong>${key}</strong> from the shop?</p><button class="remove">Remove item</button></form>
      </details></div></td></tr>`;
  }).join('');
  const list = rows ? `<div class="table" tabindex="0" role="region" aria-label="Shop items">
    <table><thead><tr><th scope="col">Item ID</th><th scope="col">Name</th><th scope="col">Coins</th><th scope="col">Actions</th></tr></thead>
    <tbody>${rows}</tbody></table></div>` : '<p class="panel muted">No items yet. Add the first item below to list it in <code>/economy shop</code>.</p>';
  const item = view.edit;
  return `<div class="section-heading"><h2>Items · ${view.items.length}/25</h2><a href="#item-editor">${item ? 'Edit item' : 'Add or update item'}</a></div>
    ${list}
    <section id="item-editor" class="panel settings"><h2>${item ? 'Edit item' : 'Add or update item'}</h2>
      <form action="/shop/save" method="post">${csrf(view)}
        <label>Item ID<input name="id" pattern="[a-z0-9_\\-]{1,24}" maxlength="24" required
          value="${value(view, 'id', item?.item_id)}" ${item ? 'readonly' : ''}>
          ${item ? '' : '<small>Use lowercase letters, numbers, underscores or hyphens. An existing ID updates that item.</small>'}</label>
        <label>Name<input name="name" maxlength="60" required value="${value(view, 'name', item?.name)}"></label>
        <label>Price in coins<input name="price" type="number" min="1" max="1000000000" required value="${value(view, 'price', item?.price)}"></label>
        <div class="actions"><button>Save item</button>${item ? '<a href="/shop">Cancel</a>' : ''}</div></form>
    </section>`;
}

function giveaways(view) {
  const style = view.style;
  const color = style.color == null ? '' : '#' + style.color.toString(16).padStart(6, '0');
  return `<section class="panel settings"><h2>New giveaway appearance</h2>
    <p class="muted">Existing giveaways keep their current appearance.</p>
    <form action="/giveaways/style" method="post">${csrf(view)}
      <label>Embed color<input name="color" placeholder="#5865F2" value="${value(view, 'color', color)}" maxlength="7">
        <small>Use six hex digits or leave blank for the default color.</small></label>
      <label>Entry button label<input name="label" required maxlength="80" value="${value(view, 'label', style.button_label)}"></label>
      <label>Entry emoji<input name="emoji" maxlength="32" value="${value(view, 'emoji', style.button_emoji)}">
        <small>Use one Unicode emoji or leave blank to remove it.</small></label>
      <button>Save giveaway settings</button></form></section>`;
}

function activity(view) {
  return `<p class="muted">Recorded commands and dashboard changes. Message XP awards are not individually recorded.</p>
    ${ledger(view.activity, view.page)}
    <nav aria-label="Activity pages">
      ${view.page > 1 ? `<a rel="prev" href="/activity?page=${view.page - 1}">Previous</a>` : ''}
      <span>Page ${view.page}</span>${view.more ? `<a rel="next" href="/activity?page=${view.page + 1}">Next</a>` : ''}
    </nav>`;
}

const pages = { '/': overview, '/settings': xpSettings, '/shop': shop, '/giveaways': giveaways, '/activity': activity };

function render(view) {
  const title = view.error ? 'Request unavailable' : view.signedOut ? 'Control Panel' : titles[view.route];
  const logout = view.csrf ? `<form action="/logout" method="post">${csrf(view)}<button class="quiet">Sign out</button></form>` : '';
  const nav = view.csrf ? `<nav class="primary" aria-label="Main navigation">
    ${Object.entries(titles).map(([path, label]) => `<a href="${path}"${view.route === path ? ' aria-current="page"' : ''}>${label}</a>`).join('')}
    <span class="member">Member ${escape(view.userId)}</span></nav>` : '';
  let body;
  if (view.error) {
    const back = Object.hasOwn(titles, view.back) ? view.back : '/';
    body = `<section class="panel login"><h1>${title}</h1><p role="alert">${escape(view.error)}</p>
      <div class="actions"><a href="${back}">${back === '/' ? 'Control Panel' : titles[back]}</a>
      ${view.back ? '' : '<a href="/login">Sign in with Discord</a>'}</div></section>`;
  } else if (view.signedOut) {
    body = `<section class="panel login"><h1>Control Panel</h1><p>Manage Server permission is required.</p>
      <a class="button" href="/login">Sign in with Discord</a></section>`;
  } else {
    const feedback = view.feedback ? `<p class="alert" role="alert">${escape(view.feedback)}</p>` :
      view.notice ? `<p class="notice" role="status">${escape(view.notice)}</p>` : '';
    body = `<h1>${title}</h1>${feedback}${pages[view.route](view)}`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>${escape(title)} · Zetacord</title><link rel="stylesheet" href="/assets/dashboard.css?v=${styleVersion}"></head>
    <body><a class="skip" href="#main">Skip to content</a><header><a class="brand" href="/">Zetacord <span>Control Panel</span></a>${logout}</header>
    ${nav}<main id="main">${body}</main></body></html>`;
}

const stylesheet = `
:root{color-scheme:dark;font:16px/1.5 system-ui,sans-serif;color:#e8edf5;background:#101722;--muted:#b9c6d9;--line:#304054;--link:#a6ccff}
*{box-sizing:border-box}
body{margin:0}
header,.primary,main{max-width:1180px;margin:auto;padding:24px}
header,.actions,.section-heading,.primary,nav[aria-label="Activity pages"]{display:flex;align-items:center;gap:18px;flex-wrap:wrap}
header,.section-heading{justify-content:space-between}
header{border-bottom:1px solid var(--line)}
.brand{font-weight:750;font-size:20px;color:#fff;text-decoration:none}
.brand span{font-weight:400;color:var(--muted);margin-left:12px}
a,summary{color:var(--link);text-underline-offset:3px}
a:hover,summary:hover{text-decoration:underline;color:white}
.skip{position:absolute;left:8px;top:-80px;background:#182231;padding:12px}
.skip:focus{top:8px}
button,.button{border:0;border-radius:7px;padding:11px 18px;background:var(--link);color:#10213b;font:inherit;font-weight:650;cursor:pointer;display:inline-block;text-decoration:none}
button:hover,.button:hover{background:#c6deff;color:#10213b;text-decoration:none}
.quiet{background:#25354c;color:#e4efff}
.remove{background:#ffbbb8;color:#4a161c}
.remove:hover{background:#ffd6d1;color:#4a161c}
h1{font-size:30px;line-height:1.2;margin:0 0 24px}
h2{font-size:17px;font-weight:600;margin:0 0 14px}
.primary{padding-block:12px;column-gap:24px;row-gap:0}
.primary a{text-decoration:none;color:var(--muted);padding-block:10px;border-bottom:2px solid transparent}
.primary a:hover,.primary a[aria-current]{color:#fff;border-color:var(--link)}
.member{font-size:13px;color:var(--muted);margin-left:auto}
.cards{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:16px}
.panel{background:#182231;border:1px solid var(--line);border-radius:10px;padding:22px;overflow-wrap:anywhere}
.cards h2{color:var(--muted);font-size:14px}
.cards strong{font-size:clamp(22px,2.4vw,32px);font-weight:650;display:block;line-height:1.2;font-variant-numeric:tabular-nums}
.cards a{display:block;margin-top:10px;font-size:14px}
.section-heading{margin:24px 0 12px}
.section-heading h2{margin:0}
.table{overflow-x:auto;border:1px solid var(--line);border-radius:8px}
table{border-collapse:collapse;width:100%;font-size:14px;font-variant-numeric:tabular-nums}
th,td{text-align:left;padding:14px 16px;border-bottom:1px solid var(--line)}
th{background:#1d2a3b;color:#c7d5e8;font-weight:600;white-space:nowrap}
td{vertical-align:top;overflow-wrap:anywhere}
td:first-child,td code,time{white-space:nowrap}
td .actions{flex-wrap:nowrap;align-items:baseline}
tr:last-child td{border-bottom:0}
tbody tr:hover{background:#182231}
code{font-size:13px}
summary{cursor:pointer}
details[open]{min-width:150px}
.muted,small{color:var(--muted)}
.settings{max-width:560px;scroll-margin-top:18px}
.settings label{display:block;margin-bottom:22px;font-weight:600}
.settings small{display:block;margin-top:5px;font-weight:400;font-size:14px}
.settings input:not([type=checkbox]):not([type=hidden]){display:block;width:100%;padding:11px;margin-top:8px;background:#101722;color:#fff;border:1px solid #647893;border-radius:5px;font:inherit}
.settings input[readonly]{opacity:.8}
.settings .check{display:flex;gap:12px;align-items:center}
.check input{width:20px;height:20px;accent-color:var(--link)}
#item-editor{margin-top:24px}
.notice,.alert{padding:12px 16px;border-radius:6px;max-width:680px}
.notice{color:#bdedcf;background:#162f2d}
.alert{color:#ffd3cd;background:#3e242c}
.login{max-width:500px;margin:clamp(24px,7vw,80px) auto}
.login p{margin-bottom:25px}
nav[aria-label="Activity pages"]{padding:24px 0}
:focus-visible{outline:3px solid #ffd78a;outline-offset:4px}
@media(max-width:900px){.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.member{width:100%;margin:8px 0 0}}
@media(max-width:650px){
  header,main{padding:18px}.primary{padding-inline:18px;column-gap:16px}
  .brand span{display:block;font-size:14px;margin:4px 0 0}
  .section-heading{align-items:flex-start;gap:12px}
  .cards{gap:12px}.cards .panel{padding:15px}
  th,td{padding:12px}.panel{padding:18px}
  td{overflow-wrap:break-word;min-width:120px}td .actions{gap:12px}
}
@media(max-width:360px){.cards{grid-template-columns:1fr}}
`;
const styleVersion = require('node:crypto').createHash('sha256').update(stylesheet).digest('hex').slice(0, 20);
module.exports = { render, stylesheet, styleVersion };
