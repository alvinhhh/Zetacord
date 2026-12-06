const escape = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
const number = value => Number(value || 0).toLocaleString('en-US');
const date = value => new Date(value).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
function summary(result) {
  try {
    const values = JSON.parse(result);
    return ['amount', 'coins', 'points', 'xp', 'enabled', 'cooldown'].filter(key => ['number', 'boolean'].includes(typeof values[key]))
      .map(key => `${key}: ${values[key]}`).join(' · ') || 'Completed';
  } catch { return 'Completed'; }
}
function ledger(activity) {
  return `<div class="table"><table><thead><tr><th>Time (UTC)</th><th>Member ID</th><th>Action</th><th>Result</th></tr></thead><tbody>${activity.length ? activity.map(row => `<tr><td>${escape(date(row.created_at))}</td><td><code>${escape(row.user_id)}</code></td><td>${escape(row.action)}</td><td>${escape(summary(row.result))}</td></tr>`).join('') : '<tr><td colspan="4">No recorded activity.</td></tr>'}</tbody></table></div>`;
}
function render(view) {
  const signedIn = !!view.csrf;
  const titles = { '/': 'Overview', '/settings': 'XP settings', '/shop':'Shop', '/giveaways':'Giveaways', '/activity': 'Activity ledger' };
  const title = view.error ? 'Request unavailable' : view.signedOut ? 'Control Panel' : titles[view.route] || 'Control Panel';
  const logout = signedIn ? `<form action="/logout" method="post"><input type="hidden" name="csrf" value="${escape(view.csrf)}"><button class="quiet">Sign out</button></form>` : '';
  let body;
  if (view.error) body = `<section class="panel"><p role="alert">${escape(view.error)}</p><a href="/">Control Panel</a> · <a href="/login">Sign in</a></section>`;
  else if (view.signedOut) body = '<section class="panel login"><h1>Control Panel</h1><p>Manage Server permission is required.</p><a class="button" href="/login">Sign in with Discord</a></section>';
  else if (view.route === '/settings') body = `<h1>XP settings</h1>${view.saved ? '<p class="notice" role="status">XP settings saved.</p>' : ''}<section class="panel settings"><form action="/settings/xp" method="post"><input type="hidden" name="csrf" value="${escape(view.csrf)}"><label class="check"><input type="checkbox" name="enabled" ${view.xp.xp_enabled ? 'checked' : ''}>Enable message XP</label><label>XP per message<input name="amount" type="number" min="1" max="100" required value="${escape(view.xp.xp_amount)}"></label><label>Cooldown (seconds)<input name="cooldown" type="number" min="15" max="3600" step="1" required value="${escape(view.xp.xp_cooldown / 1000)}"></label><p class="muted">Members must opt in before earning XP. Settings apply to future messages.</p><button>Save XP settings</button></form></section>`;
  else if (view.route==='/shop') {
    const csrf='<input type="hidden" name="csrf" value="'+escape(view.csrf)+'">';
    const rows=view.items.map(item=>'<tr><td><code>'+escape(item.item_id)+'</code></td><td>'+escape(item.name)+'</td><td>'+number(item.price)+'</td><td><form action="/shop/remove" method="post">'+csrf+'<input type="hidden" name="id" value="'+escape(item.item_id)+'"><button class="quiet">Remove</button></form></td></tr>').join('');
    body='<h1>Shop</h1>'+(view.saved?'<p class="notice" role="status">Shop updated.</p>':'')+
      '<div class="table"><table><thead><tr><th>Item ID</th><th>Name</th><th>Coins</th><th>Action</th></tr></thead><tbody>'+
      (rows||'<tr><td colspan="4">No items.</td></tr>')+'</tbody></table></div>'+
      '<section class="panel settings"><h2>Add or update item</h2><form action="/shop/save" method="post">'+csrf+
      '<label>Item ID<input name="id" pattern="[a-z0-9_-]{1,24}" maxlength="24" required></label><label>Name<input name="name" maxlength="60" required></label>'+
      '<label>Price in coins<input name="price" type="number" min="1" max="1000000000" required></label><button>Save item</button></form></section>';
  }
  else if (view.route==='/giveaways') {
    const style=view.style;
    const color=style.color==null?'':('#'+style.color.toString(16).padStart(6,'0'));
    body='<h1>Giveaways</h1>'+(view.saved?'<p class="notice" role="status">Settings saved.</p>':'')+
      '<section class="panel settings"><h2>New giveaway appearance</h2><form action="/giveaways/style" method="post"><input type="hidden" name="csrf" value="'+escape(view.csrf)+'">'+
      '<label>Embed color<input name="color" placeholder="#5865F2" value="'+escape(color)+'" maxlength="7"></label>'+
      '<label>Entry button label<input name="label" required maxlength="80" value="'+escape(style.button_label)+'"></label>'+
      '<label>Entry emoji<input name="emoji" value="'+escape(style.button_emoji||'')+'"></label><button>Save settings</button></form></section>';
  }
  else if (view.route === '/activity') body = `<h1>Activity ledger</h1><p class="muted">Recorded commands and dashboard changes. Message XP awards are not individually recorded.</p>${ledger(view.activity)}<nav aria-label="Activity pages">${view.page > 1 ? `<a href="/activity?page=${view.page - 1}">Previous</a>` : ''}<span>Page ${view.page}</span>${view.more ? `<a href="/activity?page=${view.page + 1}">Next</a>` : ''}</nav>`;
  else {
    const cards = [['Tracked members', view.totals.members], ['XP participants', view.totals.opted_in], ['Total XP', view.totals.xp], ['Total points', view.totals.points], ['Total coins', view.totals.coins], ['Daily claims · past 24 hours', view.totals.daily], ['Members who worked · past 24 hours', view.totals.work]];
    body = `<h1>Overview</h1><section class="cards" aria-label="Server statistics">${cards.map(([label, value]) => `<article class="panel"><h2>${label}</h2><strong>${number(value)}</strong></article>`).join('')}</section><section class="section-heading"><h2>Recent activity</h2><a href="/activity">View activity ledger</a></section>${ledger(view.activity.slice(0, 10))}`;
  }
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escape(title)} · Zetacord</title><link rel="stylesheet" href="/assets/dashboard.css"></head><body><header><a class="brand" href="/">Zetacord <span>Control Panel</span></a>${logout}</header>${signedIn ? `<nav class="primary" aria-label="Main navigation">${Object.entries(titles).map(([path, label]) => `<a href="${path}" ${view.route === path ? 'aria-current="page"' : ''}>${label}</a>`).join('')}<span class="member">Member ${escape(view.userId)}</span></nav>` : ''}<main>${body}</main></body></html>`;
}
const stylesheet = `:root{font-family:Inter,system-ui,sans-serif;color:#e8edf5;background:#101722;color-scheme:dark}*{box-sizing:border-box}body{margin:0}header,.primary,main{max-width:1180px;margin:auto;padding:24px}header{display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #2b3748}.brand{font-weight:750;font-size:20px;color:#fff;text-decoration:none}.brand span{font-weight:400;color:#aebcd0;margin-left:12px}a{color:#9ac4ff}button,.button{border:0;border-radius:6px;padding:11px 18px;background:#a6ccff;color:#10213b;font:inherit;font-weight:650;cursor:pointer;display:inline-block;text-decoration:none}.quiet{background:#25354c;color:#e4efff}h1{font-size:30px;margin:0 0 28px}h2{font-size:16px;font-weight:550;margin:0 0 15px}.primary{display:flex;flex-wrap:wrap;gap:24px;align-items:center;padding-top:18px;padding-bottom:18px}.primary a{text-decoration:none;color:#b1bfd4}.primary a[aria-current]{color:#fff;border-bottom:2px solid #a6ccff;padding-bottom:8px}.member{font-size:12px;color:#a9b5c7;margin-left:auto}.cards{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:16px}.panel{background:#182231;border:1px solid #2d3b4d;border-radius:10px;padding:24px}.cards h2{color:#b5c3d6;font-size:14px}.cards strong{font-size:32px;font-weight:650}.section-heading{display:flex;justify-content:space-between;align-items:center;margin-top:36px;margin-bottom:16px}.section-heading h2{margin:0}.table{overflow-x:auto;border:1px solid #2d3b4d;border-radius:8px}table{border-collapse:collapse;width:100%;font-size:14px}th,td{text-align:left;padding:15px 18px;border-bottom:1px solid #2b3748}th{background:#1d2a3b;color:#bac9dd;font-weight:600}td{vertical-align:top}tr:last-child td{border-bottom:0}code{font-size:12px}.muted{color:#aebcd0;line-height:1.6}.settings{max-width:560px}.settings label{display:block;margin-bottom:24px;font-weight:600}.settings input:not([type=checkbox]):not([type=hidden]){display:block;width:100%;padding:11px;margin-top:9px;background:#101722;color:#fff;border:1px solid #647893;border-radius:5px;font:inherit}.check{display:flex!important;gap:12px;align-items:center}.check input{width:18px;height:18px}.notice{color:#a9e3c0}.login{max-width:500px;margin:70px auto}.login p{margin-bottom:25px}nav[aria-label="Activity pages"]{display:flex;gap:24px;padding:24px 0}button:focus-visible,a:focus-visible,input:focus-visible{outline:3px solid #ffd78a;outline-offset:4px}@media(max-width:650px){header,.primary,main{padding:18px}.brand span{display:block;font-size:14px;margin:4px 0 0}.primary{flex-wrap:wrap;gap:18px}.member{width:100%;margin:0}.section-heading{align-items:flex-start;gap:15px}.cards{grid-template-columns:repeat(2,minmax(0,1fr))}.cards .panel{padding:17px}.cards strong{font-size:27px}th,td{padding:12px}}
`;
module.exports = { render, stylesheet };
