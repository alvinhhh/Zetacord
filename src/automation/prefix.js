const { aliases } = require('../general');
const { shortcuts } = require('../game-shortcuts');
const { standalone } = require('../music');

function reserved(name, commands) {
  return name === 'cl' || commands?.has(name) || Object.hasOwn(aliases, name) || Object.hasOwn(shortcuts,name) || standalone.has(name);
}
module.exports = { reserved };
