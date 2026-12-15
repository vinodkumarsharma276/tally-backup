'use strict';

/*
 * The app's text size, chosen in Settings → Appearance.
 *
 * Applied as page zoom rather than a font-size variable: the stylesheet sets
 * fonts in fixed pixels throughout (mostly 9–11px), so zoom is the one control
 * that scales text, spacing and icons together without breaking layouts. The
 * stylesheet's breakpoints (1150px, 820px) absorb the narrower effective width
 * at the larger sizes.
 *
 * The main process owns the value, not the renderer. The menu bar is hidden but
 * its default zoom shortcuts are live, and a setting kept only in the page would
 * drift from what those shortcuts do. Here the shortcuts, Ctrl+wheel and the
 * Settings control all move the same value.
 *
 * Kept outside config.json on purpose: the renderer saves the whole config from
 * its own copy, so a value the main process wrote there would be overwritten by
 * the next Save on any other setting.
 *
 * Pure Node, no Electron, so it runs under `npm test`.
 */

const fs = require('fs-extra');

// Shared with the renderer (ui/) so both always offer the same sizes.
const TEXT_SIZES = require('../shared/text-sizes.json');
const DEFAULT_TEXT_SIZE = 'default';

function normalizeTextSize(value) {
  return TEXT_SIZES.some((size) => size.id === value) ? value : DEFAULT_TEXT_SIZE;
}

function zoomFor(value) {
  return TEXT_SIZES.find((size) => size.id === normalizeTextSize(value)).zoom;
}

/** One step larger (+1) or smaller (-1), stopping at either end. */
function stepTextSize(value, direction) {
  const index = TEXT_SIZES.findIndex((size) => size.id === normalizeTextSize(value));
  const next = Math.min(TEXT_SIZES.length - 1, Math.max(0, index + Math.sign(direction)));
  return TEXT_SIZES[next].id;
}

/** A missing, unreadable or unknown preference falls back to the default. */
async function readTextSize(file) {
  try {
    const prefs = await fs.readJson(file);
    return normalizeTextSize(prefs && prefs.textSize);
  } catch {
    return DEFAULT_TEXT_SIZE;
  }
}

/** Merges into the file, so other display preferences added later survive. */
async function writeTextSize(file, value) {
  const textSize = normalizeTextSize(value);
  const prefs = await fs.readJson(file).catch(() => ({}));
  await fs.outputJson(file, { ...(prefs && typeof prefs === 'object' ? prefs : {}), textSize }, { spaces: 2 });
  return textSize;
}

/**
 * Maps a keyboard event to a text-size action, or null if it is not one:
 * Ctrl + = or + to enlarge, Ctrl + - to shrink, Ctrl + 0 to reset.
 *
 * Ctrl+Alt is how Windows reports AltGr, which types characters on many
 * keyboard layouts (AltGr+0 is "}" on German ones), so those are left alone.
 */
function textSizeShortcut(input) {
  if (!input || input.type !== 'keyDown') return null;
  if (!(input.control || input.meta) || input.alt) return null;
  if (input.key === '=' || input.key === '+') return 'larger';
  if (input.key === '-' || input.key === '_') return 'smaller';
  if (input.key === '0') return 'reset';
  return null;
}

module.exports = {
  TEXT_SIZES,
  DEFAULT_TEXT_SIZE,
  normalizeTextSize,
  zoomFor,
  stepTextSize,
  readTextSize,
  writeTextSize,
  textSizeShortcut,
};
