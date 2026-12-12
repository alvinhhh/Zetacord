const { ActionRowBuilder, ButtonBuilder, ButtonStyle, SlashCommandBuilder } = require('discord.js');
const wins = [[0,1,2], [3,4,5], [6,7,8], [0,3,6], [1,4,7], [2,5,8], [0,4,8], [2,4,6]];

const square = cell => 'ABC'[cell % 3] + (Math.floor(cell / 3) + 1);
const winningLine = board => wins.find(([a, b, c]) => board[a] !== '-' && board[a] === board[b] && board[b] === board[c]);
function outcome(board) {
  const line = winningLine(board);
  return line ? board[line[0]] : board.includes('-') ? null : 'draw';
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
    content: `**Tic-tac-toe** · Invitation expires <t:${end}:R>\n<@${o}>, <@${x}> invited you to play.\nYou play **O**. The challenger starts as **X**.`,
    allowedMentions: { parse: [], users: [o] },
    components: [new ActionRowBuilder().addComponents(choices.map(([action, label, style]) =>
      new ButtonBuilder().setCustomId(controls(x, o, end, 'invite', action)).setLabel(label).setStyle(style)))],
  };
}
function display(x, o, end, board, last) {
  const result = outcome(board);
  const line = winningLine(board);
  const owners = { x, o };
  const turn = player(board);
  let status;
  if (result === 'draw') status = '**Draw** · All 9 squares filled.';
  else if (result) status = `<@${owners[result]}> wins! **${line.map(square).join(' → ')}**`;
  else status = `**${turn.toUpperCase()} to move** · <@${owners[turn]}>, choose an empty square.`;
  const rows = [];
  for (let start = 0; start < 9; start += 3) {
    const row = new ActionRowBuilder();
    for (let cell = start; cell < start + 3; cell++) {
      const mark = board[cell];
      const style = line ? (line.includes(cell) ? ButtonStyle.Success : ButtonStyle.Secondary) :
        { x: ButtonStyle.Primary, o: ButtonStyle.Success, '-': ButtonStyle.Secondary }[mark];
      row.addComponents(new ButtonBuilder().setCustomId(controls(x, o, end, board, cell))
        .setLabel(mark === '-' ? square(cell) : mark.toUpperCase()).setStyle(style).setDisabled(Boolean(result) || mark !== '-'));
    }
    rows.push(row);
  }
  const clock = result ? 'Game over' : `Ends <t:${end}:R>`;
  const note = result ? 'Play again with \`/tictactoe\`.' : last === undefined ? 'Complete a row, column or diagonal.' :
    `Last move · ${board[last].toUpperCase()} at ${square(last)}`;
  return { content: `**Tic-tac-toe** · ${clock}\n**X** <@${x}>    **O** <@${o}>\n${status}\n${note}`,
    components: rows, allowedMentions: { parse: [] } };
}

function move(i, fields, now) {
  const [x, o, endText, board, action] = fields;
  const end = Number(endText);
  if (i.user.id !== x && i.user.id !== o) return { error: 'This game is for the two invited players.' };
  if (fields.length !== 5 || !/^\d{17,20}$/.test(x) || !/^\d{17,20}$/.test(o) || x === o ||
      !/^\d{1,12}$/.test(endText)) return { error: 'This board is out of date. Start another with /tictactoe.' };
  if (!Number.isSafeInteger(now) || now < 0 || end <= 0) return { error: 'This board is out of date. Start another with /tictactoe.' };
  if (board === 'invite') {
    if (!['accept', 'decline', 'cancel'].includes(action)) return { error: 'This invitation control is out of date. Start another with /tictactoe.' };
    if ((action === 'cancel' && i.user.id !== x) || (action !== 'cancel' && i.user.id !== o))
      return { error: action === 'cancel' ? 'Only the challenger can cancel the invitation.' : 'Only the invited player can answer.' };
    if (now >= end) return { content: 'This game expired. Start another with /tictactoe.', components: [] };
    if (action === 'cancel') return { content: 'Invitation canceled.', components: [] };
    if (action === 'accept') return display(x, o, now + 900, '---------');
    return { content: 'Invitation declined.', components: [] };
  }
  if (!/^[xo-]{9}$/.test(board) || outcome(board)) return { error: 'This game has ended.' };
  const difference = [...board].reduce((count, cell) => count + (cell === 'x' ? 1 : cell === 'o' ? -1 : 0), 0);
  if (difference !== 0 && difference !== 1) return { error: 'This board is out of date. Start another with /tictactoe.' };
  if (i.user.id !== (player(board) === 'x' ? x : o)) return { error: 'It is the other player’s turn.' };
  if (!/^[0-8]$/.test(action) || board[Number(action)] !== '-') return { error: 'Choose an empty square.' };
  if (now >= end) return { content: 'This game expired. Start another with /tictactoe.', components: [] };
  const cell = Number(action);
  return display(x, o, end, board.slice(0, cell) + player(board) + board.slice(cell + 1), cell);
}

const data = new SlashCommandBuilder().setName('tictactoe').setDescription('Invite a member to play tic-tac-toe').setDMPermission(false)
  .addUserOption(o => o.setName('opponent').setDescription('Player to invite').setRequired(true));

module.exports = { data, invite, move, outcome };
