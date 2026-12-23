// Draws the receipt on a canvas and offers it as a PNG.
const data = JSON.parse(document.getElementById('receipt-data').textContent);
const WIDTH = 720, MARGIN = 48, VALUE_X = 270, LINE = 30, SCALE = 2;
const FONT = '"Segoe UI", system-ui, sans-serif';
const canvas = document.createElement('canvas');
const ctx = canvas.getContext('2d');

function wrap(text, maxWidth) {
  const lines = [''];
  for (const word of text.split(/\s+/)) {
    const last = lines[lines.length - 1];
    if (last && ctx.measureText(`${last} ${word}`).width > maxWidth) lines.push('');
    for (const char of (lines[lines.length - 1] ? ' ' : '') + word) {
      // Break a single word only when it cannot fit on a line of its own.
      if (ctx.measureText(lines[lines.length - 1] + char).width > maxWidth) lines.push('');
      lines[lines.length - 1] += char;
    }
  }
  return lines;
}

ctx.font = `600 20px ${FONT}`;
const rows = data.rows.map(([label, value]) => [label, wrap(value, WIDTH - MARGIN - VALUE_X)]);
ctx.font = `700 30px ${FONT}`;
const title = wrap(data.clinic, WIDTH - 2 * MARGIN);
const header = 80 + title.length * 38;
const body = rows.reduce((sum, [, lines]) => sum + lines.length * LINE + 18, 0);
const height = header + 130 + body + (data.note ? 70 : 30);

canvas.width = WIDTH * SCALE;
canvas.height = height * SCALE; // resizing resets the drawing state
ctx.scale(SCALE, SCALE);
ctx.textBaseline = 'top';
const write = (text, x, y, font, colour) => {
  ctx.font = `${font} ${FONT}`;
  ctx.fillStyle = colour;
  ctx.fillText(text, x, y);
};

ctx.fillStyle = '#ffffff';
ctx.fillRect(0, 0, WIDTH, height);
ctx.fillStyle = '#14213d';
ctx.fillRect(0, 0, WIDTH, header);
title.forEach((line, i) => write(line, MARGIN, 26 + i * 38, '700 30px', '#ffffff'));
write('Payment receipt', MARGIN, header - 46, '400 20px', '#ffffff');

write(data.amount, MARGIN, header + 28, '700 52px', '#14213d');
ctx.textAlign = 'right';
write('Paid', WIDTH - MARGIN, header + 46, '700 28px', '#17663a');
ctx.textAlign = 'left';

let y = header + 120;
for (const [label, lines] of rows) {
  ctx.fillStyle = '#cfd6e4';
  ctx.fillRect(MARGIN, y, WIDTH - 2 * MARGIN, 1);
  write(label, MARGIN, y + 11, '400 20px', '#56617a');
  lines.forEach((line, i) => write(line, VALUE_X, y + 11 + i * LINE, '600 20px', '#14213d'));
  y += lines.length * LINE + 18;
}
if (data.note) write(data.note, MARGIN, y + 16, '400 18px', '#56617a');

canvas.toBlob((blob) => {
  const url = URL.createObjectURL(blob);
  document.getElementById('receipt').src = url;
  document.getElementById('download').href = url;
}, 'image/png');
