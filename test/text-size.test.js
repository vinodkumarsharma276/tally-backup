'use strict';

/*
 * Text size (Settings → Appearance), desktop/textSize.js.
 *
 * Run: node test/text-size.test.js   (from the repo root)
 */

const path = require('path');
const fs = require('fs-extra');

const {
  TEXT_SIZES,
  DEFAULT_TEXT_SIZE,
  normalizeTextSize,
  zoomFor,
  stepTextSize,
  readTextSize,
  writeTextSize,
  textSizeShortcut,
} = require('../desktop/textSize');

const ROOT = path.join(__dirname, '..');
const DIR = path.join(ROOT, 'temp', 'text-size-test');
const FILE = path.join(DIR, 'display.json');

const results = [];
const check = (name, cond, detail) => {
  results.push([name, !!cond]);
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name}${cond || !detail ? '' : ` — ${detail}`}`);
};

async function main() {
  await fs.remove(DIR);

  // --- The size list -------------------------------------------------------
  const ids = TEXT_SIZES.map((size) => size.id);
  check('sizes have unique ids', new Set(ids).size === ids.length, ids.join(', '));
  check('the default size is 100%', zoomFor(DEFAULT_TEXT_SIZE) === 1);
  check('the default size is the smallest', TEXT_SIZES[0].id === DEFAULT_TEXT_SIZE);
  check(
    'each size is larger than the last',
    TEXT_SIZES.every((size, i) => i === 0 || size.zoom > TEXT_SIZES[i - 1].zoom)
  );
  check('no size goes past 200%', TEXT_SIZES.every((size) => size.zoom <= 2));

  // --- Normalising and stepping --------------------------------------------
  check('a known size is kept', normalizeTextSize('larger') === 'larger');
  check('an unknown size falls back to default', normalizeTextSize('huge') === DEFAULT_TEXT_SIZE);
  check('a missing size falls back to default', normalizeTextSize(undefined) === DEFAULT_TEXT_SIZE);
  check('an unknown size zooms at 100%', zoomFor('nonsense') === 1);
  check('stepping up moves one size', stepTextSize('default', 1) === TEXT_SIZES[1].id);
  check('stepping down moves one size', stepTextSize('larger', -1) === 'large');
  check('stepping up stops at the largest', stepTextSize(ids[ids.length - 1], 1) === ids[ids.length - 1]);
  check('stepping down stops at the default', stepTextSize('default', -1) === 'default');
  check('a large step still moves only one size', stepTextSize('default', 7) === TEXT_SIZES[1].id);

  // --- Persistence ---------------------------------------------------------
  check('no preference file reads as default', (await readTextSize(FILE)) === DEFAULT_TEXT_SIZE);
  await fs.outputFile(FILE, '{ not json');
  check('a corrupt preference file reads as default', (await readTextSize(FILE)) === DEFAULT_TEXT_SIZE);
  await fs.outputJson(FILE, { textSize: 'gigantic' });
  check('an unknown stored size reads as default', (await readTextSize(FILE)) === DEFAULT_TEXT_SIZE);

  await fs.outputJson(FILE, { someLaterPreference: true });
  await writeTextSize(FILE, 'larger');
  check('a written size reads back', (await readTextSize(FILE)) === 'larger');
  check('writing keeps other display preferences', (await fs.readJson(FILE)).someLaterPreference === true);
  await writeTextSize(FILE, 'not-a-size');
  check('an invalid size is stored as default', (await readTextSize(FILE)) === DEFAULT_TEXT_SIZE);

  // --- Keyboard shortcuts --------------------------------------------------
  const key = (k, extra = {}) => ({ type: 'keyDown', key: k, control: true, ...extra });
  check('Ctrl + = enlarges', textSizeShortcut(key('=')) === 'larger');
  check('Ctrl + Shift + = (+) enlarges', textSizeShortcut(key('+', { shift: true })) === 'larger');
  check('Ctrl + - shrinks', textSizeShortcut(key('-')) === 'smaller');
  check('Ctrl + 0 resets', textSizeShortcut(key('0')) === 'reset');
  check('Cmd + = enlarges on a Mac', textSizeShortcut({ type: 'keyDown', key: '=', meta: true }) === 'larger');
  check('AltGr (Ctrl+Alt) is left for typing characters', textSizeShortcut(key('0', { alt: true })) === null);
  check('a key release does nothing', textSizeShortcut({ ...key('='), type: 'keyUp' }) === null);
  check('= without Ctrl does nothing', textSizeShortcut({ type: 'keyDown', key: '=' }) === null);
  check('other Ctrl shortcuts are left alone', textSizeShortcut(key('a')) === null && textSizeShortcut(key('s')) === null);
  check('a missing event does nothing', textSizeShortcut(undefined) === null);

  // --- Packaging -----------------------------------------------------------
  // The main process loads shared/*.json at runtime, and electron-builder
  // lists shared files one by one. One left off works in development and
  // crashes the installed app on launch.
  const pkg = await fs.readJson(path.join(ROOT, 'package.json'));
  const packaged = new Set(pkg.build.files);
  const required = new Set();
  for (const name of await fs.readdir(path.join(ROOT, 'desktop'))) {
    if (!name.endsWith('.js')) continue;
    const source = await fs.readFile(path.join(ROOT, 'desktop', name), 'utf8');
    for (const match of source.matchAll(/require\(['"]\.\.\/(shared\/[^'"]+)['"]\)/g)) required.add(match[1]);
  }
  check('the desktop app loads shared/text-sizes.json', required.has('shared/text-sizes.json'));
  const missing = [...required].filter((file) => !packaged.has(file) && !packaged.has('shared/**/*'));
  check('every shared file the desktop app loads is packaged', missing.length === 0, `missing: ${missing.join(', ')}`);

  await fs.remove(DIR);
  const failed = results.filter(([, ok]) => !ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
