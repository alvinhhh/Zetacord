const { SlashCommandBuilder, PermissionFlagsBits, MessageFlags } = require('discord.js');
const { fail } = require('./administration/common');
const { clean, relative, when, panel } = require('./engagement/display');
const DAY = 86400000;

const data = new SlashCommandBuilder()
  .setName('creative')
  .setDescription('Private text, character chat and image generation');
for (const [name, description] of [
  ['ask', 'Send a question to OpenAI'],
  ['image', 'Generate an image with OpenAI'],
]) {
  data.addSubcommand((s) => {
    s.setName(name)
      .setDescription(description)
      .addStringOption((o) =>
        o.setName('request').setDescription('Text to send to OpenAI').setRequired(true).setMaxLength(1500),
      );
    if (name === 'ask')
      s.addStringOption((o) =>
        o.setName('character').setDescription('Use a server character by name').setMaxLength(40),
      );
    return s;
  });
}
data
  .addSubcommand((s) => s.setName('characters').setDescription('List server characters'))
  .addSubcommand((s) =>
    s
      .setName('character')
      .setDescription('Create or update a character (Manage Server)')
      .addStringOption((o) =>
        o.setName('name').setDescription('Character name').setRequired(true).setMaxLength(40),
      )
      .addStringOption((o) =>
        o
          .setName('description')
          .setDescription('Personality used for this character')
          .setRequired(true)
          .setMaxLength(500),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('remove')
      .setDescription('Remove a server character (Manage Server)')
      .addStringOption((o) =>
        o.setName('name').setDescription('Character name').setRequired(true).setMaxLength(40),
      ),
  );

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS creative_characters (guild TEXT,name TEXT COLLATE NOCASE,description TEXT NOT NULL,PRIMARY KEY(guild,name));
    CREATE TABLE IF NOT EXISTS creative_usage (id TEXT PRIMARY KEY,guild TEXT,user TEXT,day INTEGER,kind TEXT);
    CREATE INDEX IF NOT EXISTS creative_daily ON creative_usage(guild,day,kind,user)`);
}

function allowance(db, guild, user, kind, now, total) {
  const day = Math.floor(now / DAY);
  const used = db.prepare(`SELECT COUNT(*) AS n, COUNT(CASE WHEN user=? THEN 1 END) AS own
    FROM creative_usage WHERE day=? AND guild=? AND kind=?`).get(user, day, guild, kind);
  const personal = Math.min(total, kind === 'image' ? 2 : 10);
  return {
    reset: (day + 1) * DAY, serverFull: used.n >= total,
    remaining: Math.max(0, Math.min(total - used.n, personal - used.own)),
  };
}

function reserve(db, guild, user, id, kind, now, total) {
  const day = Math.floor(now / DAY);
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare('DELETE FROM creative_usage WHERE day < ?').run(day - 1);
    const quota = allowance(db, guild, user, kind, now, total);
    if (quota.remaining === 0)
      fail(`${quota.serverFull ? 'Server' : 'Personal'} daily ${kind} request limit reached. Resets ${when(quota.reset)}.`);
    if (
      !db.prepare('INSERT OR IGNORE INTO creative_usage VALUES(?,?,?,?,?)').run(id, guild, user, day, kind)
        .changes
    )
      fail('This request has already been submitted.');
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

async function generate(kind, model, key, request, character, fetchImpl = fetch) {
  const image = kind === 'image';
  const body = image
    ? { model, prompt: request, n: 1, size: '1024x1024' }
    : {
        model,
        input: request,
        max_output_tokens: 650,
        store: false,
        ...(character ? { instructions: character } : {}),
      };
  const res = await fetchImpl('https://api.openai.com/v1/' + (image ? 'images/generations' : 'responses'), {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(150000),
    headers: { Authorization: 'Bearer ' + key, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) fail('The provider could not complete this request (HTTP ' + res.status + ').');
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > (image ? 12 * 1024 * 1024 : 524288)) fail('The provider response exceeds the size limit.');
    chunks.push(chunk);
  }
  const output = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (image) {
    const encoded = output.data?.[0]?.b64_json;
    if (!encoded) fail('The image model returned no image data. Select a model with base64 output.');
    const buffer = Buffer.from(encoded, 'base64');
    if (!buffer.length || buffer.length > 8 * 1024 * 1024) fail('The image exceeds the attachment limit.');
    return { files: [{ attachment: buffer, name: 'image.png' }], allowedMentions: { parse: [] } };
  }
  const content = (output.output || [])
    .flatMap((v) => v.content || [])
    .map((v) => (v.type === 'output_text' ? v.text : v.type === 'refusal' ? v.refusal : ''))
    .filter(Boolean)
    .join('\n');
  if (!content) fail('The model returned no text.');
  return content.length > 1950
    ? { files: [{ attachment: Buffer.from(content), name: 'response.txt' }], allowedMentions: { parse: [] } }
    : { content, allowedMentions: { parse: [] } };
}

async function execute(i, c) {
  const action = i.options.getSubcommand();
  const quiet = (content) =>
    i.reply({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  if (action === 'characters') {
    const rows = c.db
      .prepare('SELECT name FROM creative_characters WHERE guild=? ORDER BY name')
      .all(i.guildId);
    const list = rows.map((r) => `• ${clean(r.name)}`).join('\n');
    return i.reply({ ...panel(c, `Server characters · ${rows.length}/25`, list ?
      `${list}\n\nChoose a name in the \`character\` option of \`/creative ask\`.` :
      'No characters yet. Staff can add one with `/creative character`.'), flags: MessageFlags.Ephemeral });
  }
  if (action === 'character' || action === 'remove') {
    if (!i.memberPermissions.has(PermissionFlagsBits.ManageGuild)) fail('Manage Server is required.');
    const name = i.options.getString('name', true).trim();
    if (!name) fail('Enter a character name.');
    if (action === 'remove') {
      const result = c.db
        .prepare('DELETE FROM creative_characters WHERE guild=? AND name=?')
        .run(i.guildId, name);
      return quiet(result.changes ? `Removed “${clean(name)}”.` : 'Character not found. Check `/creative characters`.');
    }
    const rows = c.db
      .prepare('SELECT COUNT(*) AS count FROM creative_characters WHERE guild=? AND name<>?')
      .get(i.guildId, name);
    if (rows.count >= 25) fail('A server can have up to 25 characters. Free a slot with `/creative remove`.');
    const description = i.options.getString('description', true);
    if (!description.trim()) fail('Describe the character’s personality in the `description` option.');
    c.db
      .prepare(
        'INSERT INTO creative_characters VALUES(?,?,?) ON CONFLICT(guild,name) DO UPDATE SET description=excluded.description',
      )
      .run(i.guildId, name, description);
    return quiet(`Saved “${clean(name)}”. Select it with \`/creative ask\`.`);
  }
  const kind = action === 'image' ? 'image' : 'text',
    label = kind.toUpperCase();
  const model = process.env['ZETACORD_AI_' + label + '_MODEL'],
    key = process.env.OPENAI_API_KEY;
  const budget = Number(process.env['ZETACORD_AI_' + label + '_DAILY_LIMIT']);
  if (!model || !key || !Number.isSafeInteger(budget) || budget < 1)
    fail(`The server operator has not enabled ${kind === 'image' ? 'image generation' : 'text requests'}.`);
  const name = i.options.getString('character');
  const character =
    name &&
    c.db.prepare('SELECT description FROM creative_characters WHERE guild=? AND name=?').get(i.guildId, name);
  if (name && !character) fail('Unknown character. Check the name with `/creative characters`.');
  const request = i.options.getString('request', true);
  if (!request.trim()) fail('Enter a request before submitting.');
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  reserve(c.db, i.guildId, i.user.id, i.id, kind, Date.now(), budget);
  const remaining = () => {
    const quota = allowance(c.db, i.guildId, i.user.id, kind, Date.now(), budget);
    return `${quota.remaining} ${kind} request${quota.remaining === 1 ? '' : 's'} remaining · Resets ${relative(quota.reset)}`;
  };
  let result;
  try {
    result = await generate(kind, model, key, request, character?.description);
  } catch (error) {
    const detail = error.expose ? error.message : 'The provider could not return a response. Try again later.';
    fail(`${detail}\nThis attempt counted toward the daily limit. ${remaining()}`);
  }
  const title = kind === 'image' ? 'Generated image' : name ? `Reply from ${clean(name)}` : 'Response';
  const body = result.content ? clean(result.content, 4096, true) : kind === 'image' ? null : 'The full response is attached as `response.txt`.';
  const payload = panel(c, title, body, [{ name: 'Daily quota', value: remaining() }]);
  if (result.files) payload.files = result.files;
  if (kind === 'image') payload.embeds[0].image = { url: 'attachment://image.png' };
  await i.editReply(payload);
}
module.exports = { init, reserve, generate, commands: [{ data, execute }] };
