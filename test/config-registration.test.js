'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, writeFileSync, mkdirSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { execFileSync } = require('node:child_process');
const { loadConfig, requireSettings } = require('../src/config');
const { registrationPayload, registrationError } = require('../scripts/register');
const guild = '100000000000000001', application = '100000000000000002';
function file(t, data) {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-config-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'custom.json'); if (data !== undefined) writeFileSync(path, data); return path;
}
const registry = values => new Map(values.map((value, n) => [String(n), { data: { toJSON: () => value } }]));
const command = (name, extra = {}) => ({ name, description: 'Test command', type: 1, ...extra });
const action = name => ({ name, type: 3 });
test('config keeps optional missing files, partial legacy sections and environment overrides', t => {
  const missing = file(t), defaults = loadConfig({}, missing); assert.equal(defaults.client.prefix, '!');
  const path = file(t, JSON.stringify({ client: { prefix: 'z!', token: 'saved-token', database: 'mongodb://saved/database' }, server: { id: guild } }));
  const saved = loadConfig({}, path); assert.equal(saved.client.token, 'saved-token'); assert.equal(saved.server.id, guild); assert.equal(saved.channel.logs, '');
  const env = loadConfig({ DISCORD_TOKEN: 'env-token', DISCORD_GUILD_ID: application, DISCORD_APPLICATION_ID: guild, MONGODB_URI: 'mongodb://env/database' }, path);
  assert.equal(env.client.token, 'env-token'); assert.equal(env.server.id, application); assert.equal(env.client.applicationId, guild); assert.equal(env.client.database, 'mongodb://env/database');
  assert.doesNotThrow(() => requireSettings(env, true));
  assert.equal(loadConfig({ DISCORD_TOKEN: '', DISCORD_GUILD_ID: '', MONGODB_URI: '' }, path).client.token, 'saved-token');
});
test('malformed config roots and sections give explicit object diagnostics', t => {
  for (const root of [null, [], 5, true, 'text']) assert.throws(() => loadConfig({}, file(t, JSON.stringify(root))), /must be a JSON object/);
  for (const section of ['client', 'server', 'channel', 'category', 'role', 'integrations']) {
    for (const value of [null, [], false, 123, 'text']) assert.throws(() => loadConfig({}, file(t, JSON.stringify({ [section]: value }))), new RegExp(`Set ${section} to a JSON object`));
  }
});
test('config read errors name the actual file and distinguish invalid JSON from I/O failure', t => {
  const invalid = file(t, '{oops'); assert.throws(() => loadConfig({}, invalid), error => error.message.includes(invalid) && /Check the JSON/.test(error.message));
  const directory = file(t); mkdirSync(directory);
  assert.throws(() => loadConfig({}, directory), error => error.message.includes(directory) && /Cannot read configuration file.*EISDIR/.test(error.message) && !/Check the JSON/.test(error.message));
});
test('blank tokens are missing and numeric or non-string credentials never reach startup', t => {
  const missing = file(t);
  const blank = loadConfig({ DISCORD_TOKEN: ' \n\t ', DISCORD_GUILD_ID: guild }, missing);
  assert.equal(blank.client.token, ''); assert.throws(() => requireSettings(blank), /Configure DISCORD_TOKEN/);
  for (const value of [0, 123, false, {}, []]) {
    assert.throws(() => loadConfig({ DISCORD_TOKEN: value }, missing), /DISCORD_TOKEN.*string/);
    assert.throws(() => requireSettings({ client: { token: value }, server: { id: guild } }), /DISCORD_TOKEN.*string/);
    assert.throws(() => loadConfig({}, file(t, JSON.stringify({ client: { token: value } }))), /DISCORD_TOKEN.*string/);
  }
  assert.equal(loadConfig({ DISCORD_TOKEN: ' token ', MONGODB_URI: ' mongodb://example/db ' }, missing).client.token, 'token');
  assert.throws(() => loadConfig({ MONGODB_URI: 123 }, missing), /MONGODB_URI.*string/);
});
test('all configured Discord IDs reject numeric zero and registration validates direct callers', t => {
  const missing = file(t);
  for (const [key, label] of [['DISCORD_GUILD_ID', 'server.id'], ['DISCORD_APPLICATION_ID', 'client.applicationId']]) {
    for (const value of [0, 123, false, '  ', '123']) assert.throws(() => loadConfig({ [key]: value }, missing), new RegExp(label));
  }
  assert.throws(() => loadConfig({}, file(t, JSON.stringify({ channel: { logs: 0 } }))), /channel.logs/);
  const valid = { client: { token: 'token', applicationId: application }, server: { id: guild } };
  assert.doesNotThrow(() => requireSettings(valid, true));
  assert.throws(() => requireSettings({ ...valid, server: { id: 0 } }), /DISCORD_GUILD_ID/);
  assert.throws(() => requireSettings({ ...valid, client: { token: 'token', applicationId: '  ' } }, true), /DISCORD_APPLICATION_ID/);
  assert.throws(() => requireSettings({ client: {}, server: {} }, true), /DISCORD_TOKEN, DISCORD_GUILD_ID, DISCORD_APPLICATION_ID/);
});
test('registration validates serialized slash names rather than registry aliases', () => {
  assert.throws(() => registrationPayload(registry([command('same'), command('same')])), /Duplicate slash command name: same/);
  assert.equal(registrationPayload(registry([command('one'), command('two')])).length, 2);
});
test('registration enforces message action limits and names independently of slash names', () => {
  const slash = registry([command('same')]);
  assert.equal(registrationPayload(slash, registry([action('same')])).length, 2);
  assert.throws(() => registrationPayload(slash, registry([action('Repeat'), action('Repeat')])), /Duplicate message action name: Repeat/);
  assert.equal(registrationPayload(slash, registry(Array.from({ length: 5 }, (_, n) => action(`Action ${n}`)))).length, 6);
  assert.throws(() => registrationPayload(slash, registry(Array.from({ length: 6 }, (_, n) => action(`Action ${n}`)))), /at most 5 guild message actions/);
});
test('registration validation identifies the command containing duplicate or misordered options', () => {
  const validate = options => registrationPayload(registry([command('sample', { options })]));
  assert.throws(() => validate([{ type: 3, name: 'repeat' }, { type: 3, name: 'repeat' }]), /\/sample: Duplicate option name: repeat/);
  assert.throws(() => validate([{ type: 3, name: 'optional' }, { type: 3, name: 'required', required: true }]), /\/sample: Required option/);
  assert.doesNotThrow(() => validate([{ type: 1, name: 'one', options: [{ type: 3, name: 'same' }] }, { type: 1, name: 'two', options: [{ type: 3, name: 'same' }] }]));
});
test('Discord invalid-form hints locate slash and message commands without echoing provider text or values', () => {
  const secret = 'private-token-value';
  const error = { code: 50035, message: secret, rawError: { errors: {
    0: { options: { 1: { name: { _errors: [{ code: 'BASE_TYPE_BAD_LENGTH', message: secret, value: secret }] } } } },
    1: { name: { _errors: [{ code: 'APPLICATION_COMMAND_NAME_INVALID', message: secret }] } },
  } } };
  const result = registrationError(error, [command('sample'), action('Review message')]);
  assert.match(result, /Registration failed \(50035\)/); assert.match(result, /\/sample options\[1\]\.name: BASE_TYPE_BAD_LENGTH/);
  assert.match(result, /Message action Review message name: APPLICATION_COMMAND_NAME_INVALID/); assert.ok(!result.includes(secret));
});
test('registration error hints sanitize unknown fields/codes and bound recursive output', () => {
  const errors = { 0: { secretField: { _errors: [{ code: 'secret with spaces', message: 'secret' }] } } };
  errors.loop = errors;
  const result = registrationError({ code: 50035, rawError: { errors } }, [command('safe\nname')]);
  assert.match(result, /safe\?name field: INVALID_FIELD/); assert.ok(!result.includes('secret'));
  const many = { _errors: Array.from({ length: 100 }, () => ({ code: 'INVALID_FIELD' })) };
  assert.equal((registrationError({ code: 50035, rawError: { errors: many } }).match(/INVALID_FIELD/g) || []).length, 8);
  assert.equal(registrationError({ code: 401, message: 'private-token' }), 'Registration failed (401).');
  assert.equal(registrationError({ name: 'Error', message: 'private-token' }), 'Registration failed (unknown).');
  assert.match(registrationError({ code: 50035 }), /Check command names/);
});
test('registration dry-run validates the real catalog without reading credentials or making calls', () => {
  const output = execFileSync(process.execPath, ['scripts/register.js', '--dry-run'], { cwd: join(__dirname, '..'), encoding: 'utf8', env: { ...process.env, ZETACORD_CONFIG_FILE: '/missing/config.json', DISCORD_TOKEN: '', DISCORD_APPLICATION_ID: '', DISCORD_GUILD_ID: '' } });
  assert.match(output, /Validated \d+ server commands \(\d+ callable paths\) and \d+ message action/);
});
test('builder serialization failures identify the command without echoing rejected values', () => {
  const invalid = new Map([['key', { data: { name: 'sample', toJSON() { throw Error('private-rejected-value'); } } }]]);
  assert.throws(() => registrationPayload(invalid), error => /\/sample: command definition failed validation/.test(error.message) && !error.message.includes('private-rejected-value'));
});
test('the registration CLI reports sanitized Discord field hints from a simulated REST rejection', () => {
  const script = `
    const { REST } = require('discord.js');
    const config = require('./src/config');
    config.loadConfig = () => ({ client: { token: 'fake-token', applicationId: '${application}' }, server: { id: '${guild}' } });
    REST.prototype.put = async () => { throw { name: 'DiscordAPIError', code: 50035, message: 'private-provider-value', rawError: { errors: { 0: { name: { _errors: [{ code: 'APPLICATION_COMMAND_NAME_INVALID', message: 'private-provider-value' }] } } } } }; };
    require('node:module')._load(require.resolve('./scripts/register'), null, true);
  `;
  assert.throws(() => execFileSync(process.execPath, ['-e', script], { cwd: join(__dirname, '..'), encoding: 'utf8', stdio: 'pipe' }), error => {
    assert.equal(error.status, 1); assert.match(error.stderr, /Registration failed \(50035\).*\/\w+ name: APPLICATION_COMMAND_NAME_INVALID/);
    assert.ok(!error.stderr.includes('private-provider-value')); assert.ok(!error.stderr.includes('fake-token')); return true;
  });
});
