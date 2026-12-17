'use strict';

const path = require('path');
const fs = require('fs-extra');
const { globSync } = require('glob');

const CWD = process.cwd();
const DEST = path.join(CWD, 'public', 'js');

const TEMPLATE_GLOB_PATTERN = 'template.+(hbs|handlebars)';

const BUCKETS = ['a-d', 'e-h', 'i-l', 'm-p', 'q-t', 'u-z'];

/**
 * Determine the alphabetical bucket for a component name.
 * Mirrors the bucket() function in compilation-helpers.js.
 *
 * @param {string} name
 * @returns {string} e.g. 'a-d', 'e-h', ...
 */
function bucket(name) {
  if (/^[a-d]/i.test(name)) return 'a-d';
  if (/^[e-h]/i.test(name)) return 'e-h';
  if (/^[i-l]/i.test(name)) return 'i-l';
  if (/^[m-p]/i.test(name)) return 'm-p';
  if (/^[q-t]/i.test(name)) return 'q-t';
  return 'u-z';
}

/**
 * Replace `{{{ read 'file' }}}` helpers with inlined file contents.
 * Matches the behaviour of compile/templates.js inlineRead().
 *
 * @param {string} source
 * @param {string} filepath
 * @returns {Promise<string>}
 */
async function inlineRead(source, filepath) {
  const matches = source.match(/\{\{\{\s?read\s?'(.*?)'\s?\}\}\}/ig);

  if (!matches) return source;

  const escape = require('escape-quotes');

  let inlined = source;

  await Promise.all(matches.map(async (match) => {
    const filePath = match.match(/'(.*?)'/)[1];

    try {
      const contents = escape(await fs.readFile(filePath, 'utf8'));

      inlined = inlined.replace(match, contents);
    } catch (e) {
      // Log but do not crash — process.exit(1) would kill the entire watch
      // process for a missing media file. Leave the token unreplaced so the
      // template still compiles; the missing asset will be visible in the browser.
      console.error(`[templates] Error replacing {{{ read '${filePath}' }}} in ${filepath}: ${e.message}`);
    }
  }));

  return inlined;
}

/**
 * Compile one Handlebars template source file and return its { name, code } pair.
 *
 * @param {string}  srcPath  - Absolute path to the .hbs source file
 * @param {object}  hbs      - clayhandlebars instance (hbs = clayHbs())
 * @param {object}  clayHbs  - The clayhandlebars factory (for wrapPartial)
 * @param {boolean} minify   - When true, uglify the precompiled output
 * @returns {Promise<{name:string, code:string}>}
 */
async function compileTemplate(srcPath, hbs, clayHbs, minify) {
  const name = path.basename(path.dirname(srcPath));

  let source = await fs.readFile(srcPath, 'utf8');

  if (!srcPath.includes('clay-kiln')) {
    source = await inlineRead(source, srcPath);
  }

  source = clayHbs.wrapPartial(name, source);

  const precompiled = hbs.precompile(source);

  let output = precompiled;

  if (minify) {
    const uglify = require('uglify-js');
    const line = `window.kiln.componentTemplates['${name}']=${precompiled}\n`;
    const result = uglify.minify(line, { output: { inline_script: true } });

    if (result.error) throw result.error;
    output = result.code.slice(0, -1);
  }

  return { name, code: `window.kiln.componentTemplates['${name}']=${output}\n` };
}

/**
 * Template files of components installed from npm, e.g.
 * node_modules/clay-kiln/template.handlebars.
 *
 * Uses the same amphora-fs lookup as compile/templates.js: every `clay-*`
 * dependency in the site's package.json is a component, and one without a
 * same-named folder in components/ resolves to node_modules/<package>.
 * Local components are left out because buildTemplates() already globs
 * components/**.
 *
 * @returns {string[]}
 */
function getNpmTemplateFiles() {
  // amphora-fs requires the site's package.json; without one there are no
  // npm components to find.
  if (!fs.existsSync(path.join(CWD, 'package.json'))) return [];

  const afs = require('amphora-fs');
  const componentsDir = path.join(CWD, 'components');

  return afs.getComponents()
    .map(name => afs.getComponentPath(name))
    .filter(dir => dir && path.dirname(dir) !== componentsDir)
    .flatMap(dir => globSync(path.join(dir, TEMPLATE_GLOB_PATTERN)).sort());
}

// Last good compile of each template file, so a watch rebuild keeps serving
// it while its source has an error (instead of dropping it from its bucket).
const lastGood = new Map();

/**
 * Compile all Handlebars templates for components (local and npm-installed)
 * and layouts, writing window.kiln.componentTemplates assignments to the six
 * public/js/_templates-{a-d,…,u-z}.js files. Kiln edit mode loads all of them;
 * dev builds write the same files as minified builds, just not minified.
 *
 * @param {object}   [options]
 * @param {boolean}  [options.minify=false]
 * @param {boolean}  [options.watch=false]      - suppress fatal throw on error in watch mode
 * @param {function} [options.onProgress]       - Called with (doneCount, totalCount) after
 *                                                each template finishes (success or error).
 * @returns {Promise<string[]>} list of output file paths written
 */
async function buildTemplates(options = {}) {
  let clayHbs;

  try {
    clayHbs = require('clayhandlebars');
  } catch (e) {
    console.error('[templates] clayhandlebars 6 is required. Install it: npm install clayhandlebars@6');
    return [];
  }

  const hbs = clayHbs();
  const minify = options.minify || !!process.env.CLAYCLI_COMPILE_MINIFIED || false;
  const isWatch = options.watch || false;
  const { onProgress } = options;

  // Each group sorted (glob 10 returns directory-read order, which differs
  // between filesystems): the minified bucket files concatenate in this order.
  const templateFiles = [
    ...globSync(path.join(CWD, 'components', '**', TEMPLATE_GLOB_PATTERN)).sort(),
    ...getNpmTemplateFiles(),
    ...globSync(path.join(CWD, 'layouts', '**', TEMPLATE_GLOB_PATTERN)).sort(),
  ];

  if (templateFiles.length === 0) return [];

  await fs.ensureDir(DEST);

  const pLimit = require('p-limit');
  const limit = pLimit(20);

  let doneCount = 0;

  const compiled = (await Promise.all(
    templateFiles.map(srcPath => limit(async () => {
      try {
        const result = await compileTemplate(srcPath, hbs, clayHbs, minify);

        lastGood.set(srcPath, result);
        return result;
      } catch (e) {
        const name = path.basename(path.dirname(srcPath));

        console.error(`[templates] Error compiling template "${name}": ${e.message}`);
        if (!isWatch) throw e;
        return lastGood.get(srcPath) || null;
      } finally {
        doneCount++;
        if (onProgress) onProgress(doneCount, templateFiles.length);
      }
    }))
  )).filter(Boolean);

  if (compiled.length === 0) return [];

  return writeOutput(compiled);
}

/**
 * Write compiled templates to the bucketed _templates-{a-d}.js files.
 *
 * @param {Array} compiled - Array of { name, code } objects
 * @returns {Promise<string[]>} list of output file paths written
 */
async function writeOutput(compiled) {
  const outputPaths = [];
  const bucketMap = Object.fromEntries(BUCKETS.map(b => [b, []]));

  for (const { name, code } of compiled) {
    bucketMap[bucket(name)].push(code);
  }

  for (const b of BUCKETS) {
    if (bucketMap[b].length === 0) continue;
    const destPath = path.join(DEST, `_templates-${b}.js`);

    await fs.writeFile(destPath, bucketMap[b].join(''), 'utf8');
    outputPaths.push(destPath);
  }

  // Older dev builds wrote one {name}.template.js per template; a site that
  // globs both layouts would load every template twice.
  await Promise.all(globSync(path.join(DEST, '*.template.js')).map(f => fs.remove(f)));

  return outputPaths;
}

module.exports = { buildTemplates, getNpmTemplateFiles, TEMPLATE_GLOB_PATTERN, bucket };
