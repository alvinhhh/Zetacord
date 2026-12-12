'use strict';

// A native RGBA surface can outlive many JavaScript collections. Reuse one
// completed frame, never an in-progress render. No surface escapes the
// synchronous PNG encoders and every checkout starts with a clean context.
let spare;
let canvasModule;
function renderer() {
  if (!canvasModule) {
    const canvas = require('@napi-rs/canvas');
    if (!canvas.GlobalFonts.families.length) {
      // Minimal containers can have no fonts at all. A blank rank or suit
      // changes the meaning of a card, even when the PNG encodes correctly.
      const path = require('node:path').join(__dirname, 'fonts/ZetacordSans.ttf');
      if (!canvas.GlobalFonts.registerFromPath(path, 'sans-serif'))
        throw new Error('Cannot load the bundled game font.');
    }
    canvasModule = canvas;
  }
  return canvasModule;
}

function surface(width, height) {
  if (spare?.width === width && spare.height === height) {
    const canvas = spare;
    spare = undefined;
    return canvas;
  }
  return renderer().createCanvas(width, height);
}

function png(canvas, fast = false) {
  const { PngFilter } = renderer();
  const bytes = fast
    ? canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None })
    : canvas.toBuffer('image/png');
  if (canvas.width * canvas.height <= 1024 * 1024) {
    canvas.getContext('2d').reset();
    spare = canvas;
  }
  return bytes;
}

module.exports = { surface, png };
