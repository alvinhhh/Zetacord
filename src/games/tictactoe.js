const { ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder } = require('discord.js');
const wins = [[0,1,2], [3,4,5], [6,7,8], [0,3,6], [1,4,7], [2,5,8], [0,4,8], [2,4,6]];

function outcome(board) {
  for (const [a, b, c] of wins) {
    if (board[a] !== '-' && board[a] === board[b] && board[b] === board[c]) return board[a];
  }
  return board.includes('-') ? null : 'draw';
}
function player(board) {
  return board.split('x').length === board.split('o').length ? 'x' : 'o';
}
function controls(x, o, end, board, action) {
  return `ttt:${x}:${o}:${end}:${board}:${action}`;
}
function invite(x, o, end) {
  const choices = [['accept', 'Accept', ButtonStyle.Success], ['decline', 'Decline', ButtonStyle.Secondary],
    ['cancel', 'Cancel', ButtonStyle.Secondary]];
  return {
    content: `<@${o}>, <@${x}> invited you to tic-tac-toe. Invitation expires <t:${end}:R>.`,
    allowedMentions: { parse: [], users: [o] },
    components: [new ActionRowBuilder().addComponents(choices.map(([action, label, style]) =>
      new ButtonBuilder().setCustomId(controls(x, o, end, 'invite', action)).setLabel(label).setStyle(style)))],
  };
}
function display(x, o, end, board) {
  const result = outcome(board);
  const owners = { x, o };
  let status;
  if (result === 'draw') status = 'Draw.';
  else if (result) status = `<@${owners[result]}> wins!`;
  else status = `<@${owners[player(board)]}>, choose an empty square.`;
  const rows = [];
  for (let start = 0; start < 9; start += 3) {
    const row = new ActionRowBuilder();
    for (let cell = start; cell < start + 3; cell++) {
      const mark = board[cell];
      const style = { x: ButtonStyle.Primary, o: ButtonStyle.Success, '-': ButtonStyle.Secondary }[mark];
      row.addComponents(new ButtonBuilder().setCustomId(controls(x, o, end, board, cell))
        .setLabel(mark === '-' ? 'ABC'[cell % 3] + (Math.floor(cell / 3) + 1) : mark.toUpperCase()).setStyle(style).setDisabled(Boolean(result) || mark !== '-'));
    }
    rows.push(row);
  }
  return { content: `**Tic-tac-toe**\nX · <@${x}>    O · <@${o}>\n${status}`,
    components: rows, allowedMentions: { parse: [] } };
}

function move(i, fields, now) {
  const [x, o, endText, board, action] = fields;
  const end = Number(endText);
  if (i.user.id !== x && i.user.id !== o) return { error: 'This game is for the two invited players.' };
  if (now >= end) return { content: 'This game expired. Start another with /tictactoe.', components: [] };
  if (board === 'invite') {
    if (action === 'cancel' && i.user.id === x) return { content: 'Invitation canceled.', components: [] };
    if (i.user.id !== o) return { error: 'Only the invited player can answer.' };
    if (action === 'accept') return display(x, o, now + 900, '---------');
    if (action === 'decline') return { content: 'Invitation declined.', components: [] };
    return { error: 'Only the challenger can cancel the invitation.' };
  }
  if (!/^[xo-]{9}$/.test(board) || outcome(board)) return { error: 'This game has ended.' };
  if (i.user.id !== (player(board) === 'x' ? x : o)) return { error: 'It is the other player’s turn.' };
  if (!/^[0-8]$/.test(action) || board[Number(action)] !== '-') return { error: 'Choose an empty square.' };
  const cell = Number(action);
  return display(x, o, end, board.slice(0, cell) + player(board) + board.slice(cell + 1));
}

const data = new SlashCommandBuilder().setName('tictactoe').setDescription('Invite a member to play tic-tac-toe')
  .addUserOption(o => o.setName('opponent').setDescription('Player to invite').setRequired(true));

module.exports = { data, invite, move, outcome };
