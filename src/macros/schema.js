'use strict';
const { fail } = require('../automation/safety');
const { parseJSON, object, atField } = require('../automation/configuration');
const keyPattern = /^[a-z][a-z0-9_]{0,31}$/;
function key(value) { if (typeof value !== 'string' || !keyPattern.test(value)) fail('Variable keys must use 1–32 lowercase letters, digits and underscores, starting with a letter.'); return value; }
function scope(value) { if (!['rule', 'member'].includes(value)) fail('Variable scope must be rule or member.'); return value; }
function scalar(value) {
  if (value === null || typeof value === 'boolean') return value;
  if (typeof value === 'number' && Number.isFinite(value) && Math.abs(value) <= 1e9) return value;
  if (typeof value === 'string' && value.length <= 1000) return value;
  fail('Values must be text up to 1000 characters, finite numbers from -1000000000 to 1000000000, booleans or null.');
}
function validate(spec) {
  object(spec, ['steps', 'roles', 'cooldownSeconds'], 'macro'); let nodes = 0;
  const count = depth => { if (++nodes > 200 || depth > 8) fail('Macro exceeds 200 nodes or eight nesting levels.'); };
  function expression(value, depth = 0) {
    count(depth);
    if (value === null || typeof value !== 'object') return scalar(value);
    object(value, ['arg', 'args', 'user', 'server', 'get', 'number', 'math', 'values', 'choose', 'compare', 'all', 'any', 'not'], 'expression');
    const forms = ['arg', 'args', 'user', 'server', 'get', 'number', 'math', 'choose', 'compare', 'all', 'any', 'not'].filter(k => Object.hasOwn(value, k));
    if (forms.length !== 1 || (Object.hasOwn(value, 'values') && !['math', 'compare'].includes(forms[0]))) fail('Use exactly one expression form.');
    const form = forms[0];
    if (form === 'arg') { if (!Number.isInteger(value.arg) || value.arg < 1 || value.arg > 20) fail('Argument index must be 1–20.'); return { arg: value.arg }; }
    if (form === 'args') { if (value.args !== true) fail('Use args: true.'); return { args: true }; }
    if (form === 'user') { if (!['id', 'name'].includes(value.user)) fail('User expression must be id or name.'); return { user: value.user }; }
    if (form === 'server') { if (!['name', 'count'].includes(value.server)) fail('Server expression must be name or count.'); return { server: value.server }; }
    if (form === 'get') { object(value.get, ['scope', 'key', 'default'], 'variable lookup'); return { get: { scope: scope(value.get.scope), key: key(value.get.key), default: scalar(Object.hasOwn(value.get, 'default') ? value.get.default : 0) } }; }
    if (form === 'number' || form === 'not') return { [form]: expression(value[form], depth + 1) };
    if (['choose', 'all', 'any'].includes(form)) {
      if (!Array.isArray(value[form]) || !value[form].length || value[form].length > 10) fail('Use 1–10 expression choices.');
      return { [form]: value[form].map(v => expression(v, depth + 1)) };
    }
    const valid = form === 'math' ? ['add', 'sub', 'mul', 'div', 'min', 'max', 'round', 'abs'] : ['eq', 'neq', 'lt', 'lte', 'gt', 'gte', 'contains'];
    if (!valid.includes(value[form])) fail(`Set \`${form}\` to one of ${valid.join(', ')}.`);
    if (!Array.isArray(value.values)) fail(`Provide a \`values\` array for \`${form}\`.`);
    const length = value.values.length;
    const unary = ['round', 'abs'].includes(value.math);
    if (form === 'compare' ? length !== 2 : unary ? length !== 1 : length < 2 || length > 10)
      fail(`For \`${value[form]}\`, include ${form === 'compare' ? 'two items' : unary ? 'one item' : '2–10 items'} in \`values\`.`);
    return { [form]: value[form], values: value.values.map(v => expression(v, depth + 1)) };
  }
  let stepCount = 0;
  function steps(values, depth = 0) {
    if (!Array.isArray(values) || values.length > 30 || depth > 4) fail('Use at most 30 steps and four conditional levels.');
    return values.map((value, index) => atField(`steps[${index}]`, () => {
      count(depth); if (++stepCount > 30) fail('Use at most 30 steps across all branches.');
      object(value, ['say', 'set', 'increment', 'if'], 'step');
      if (Object.keys(value).length !== 1) fail('Use exactly one action per step. Choose `say`, `set`, `increment` or `if`.');
      if (Object.hasOwn(value, 'say')) return { say: expression(value.say) };
      if (value.if) { object(value.if, ['condition', 'then', 'else'], 'conditional'); return { if: { condition: expression(value.if.condition), then: steps(value.if.then, depth + 1), else: steps(value.if.else ?? [], depth + 1) } }; }
      for (const form of ['set', 'increment']) if (value[form]) {
        object(value[form], ['scope', 'key', form === 'set' ? 'value' : 'by'], 'variable update');
        const entry = value[form]; return { [form]: { scope: scope(entry.scope), key: key(entry.key), [form === 'set' ? 'value' : 'by']: expression(form === 'set' ? entry.value : Object.hasOwn(entry, 'by') ? entry.by : 1) } };
      }
      fail('Use a JSON object for `set`, `increment` or `if`.');
    }));
  }
  if (!Array.isArray(spec.steps) || !spec.steps.length) fail('Add at least one macro step.');
  const roles = spec.roles ?? [];
  if (!Array.isArray(roles) || roles.length > 10 || roles.some(id => typeof id !== 'string' || !/^\d{17,20}$/.test(id))) fail('Use at most 10 role IDs as strings.');
  const cooldownSeconds = spec.cooldownSeconds ?? 5;
  if (!Number.isInteger(cooldownSeconds) || cooldownSeconds < 5 || cooldownSeconds > 3600) fail('Set `cooldownSeconds` to a whole number from 5 to 3,600.');
  return { steps: steps(spec.steps), roles: [...new Set(roles)], cooldownSeconds };
}
function parse(text) { return validate(parseJSON(text, 'Macro')); }
module.exports = { validate, parse, scalar };
