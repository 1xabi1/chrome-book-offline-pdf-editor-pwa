// Production build: bundles + tree-shakes + minifies, splits pdf-lib into a lazy chunk,
// and writes a versioned service worker that precaches everything for offline use.
// Usage: node build.mjs   → output in dist/
import * as esbuild from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';

const SRC = 'app', OUT = 'dist';
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

// Map the pre-built vendor files to their ES-module sources so esbuild can tree-shake them.
const vendorAlias = {
  name: 'vendor-alias',
  setup(b) {
    b.onResolve({ filter: /vendor\/pdf\.min\.mjs$/ }, () => ({ path: path.resolve('node_modules/pdfjs-dist/build/pdf.mjs') }));
    b.onResolve({ filter: /vendor\/pdf-lib\.esm\.min\.js$/ }, () => ({ path: path.resolve('node_modules/pdf-lib/es/index.js') }));
  },
};

const result = await esbuild.build({
  entryPoints: [`${SRC}/app.js`],
  bundle: true, splitting: true, format: 'esm',
  minify: true, treeShaking: true,
  target: ['chrome110'],
  outdir: OUT, entryNames: '[name]-[hash]', chunkNames: 'chunk-[hash]',
  legalComments: 'linked',
  plugins: [vendorAlias],
  metafile: true,
  define: { 'process.env.NODE_ENV': '"production"' },
  logLevel: 'warning',
});

// worker: already minified by Mozilla; copy as-is (it must be a separate file)
fs.mkdirSync(`${OUT}/vendor`, { recursive: true });
fs.copyFileSync('node_modules/pdfjs-dist/build/pdf.worker.min.mjs', `${OUT}/vendor/pdf.worker.min.mjs`);
fs.cpSync('node_modules/pdfjs-dist/cmaps', `${OUT}/vendor/cmaps`, { recursive: true });
fs.cpSync('node_modules/pdfjs-dist/standard_fonts', `${OUT}/vendor/standard_fonts`, { recursive: true, filter: (f) => !path.basename(f).startsWith('LICENSE') });
fs.copyFileSync('node_modules/pdfjs-dist/LICENSE', `${OUT}/vendor/LICENSE-pdfjs.txt`);
fs.copyFileSync('node_modules/pdf-lib/LICENSE.md', `${OUT}/vendor/LICENSE-pdf-lib.md`);
fs.cpSync(`${SRC}/icons`, `${OUT}/icons`, { recursive: true });
fs.copyFileSync(`${SRC}/manifest.webmanifest`, `${OUT}/manifest.webmanifest`);

// CSS
const css = await esbuild.transform(fs.readFileSync(`${SRC}/style.css`, 'utf8'), { loader: 'css', minify: true, target: ['chrome110'] });
const cssName = `style-${hash(css.code)}.css`;
fs.writeFileSync(`${OUT}/${cssName}`, css.code);

// HTML: point at hashed files, preload the entry module, collapse whitespace between tags
const outputs = Object.keys(result.metafile.outputs).map((p) => path.relative(OUT, p));
const entry = outputs.find((o) => /^app-.*\.js$/.test(o));
let html = fs.readFileSync(`${SRC}/index.html`, 'utf8')
  .replace('href="style.css"', `href="${cssName}"`)
  .replace('src="app.js"', `src="${entry}"`)
  .replace('</title>', `</title>\n<link rel="modulepreload" href="${entry}">`)
  .replace(/>\s+</g, '><').replace(/\n\s*/g, '\n');
fs.writeFileSync(`${OUT}/index.html`, html);

// Service worker: exact precache list + content-hash version
const jsFiles = outputs.filter((o) => o.endsWith('.js'));
const core = ['./', 'index.html', cssName, ...jsFiles, 'manifest.webmanifest', 'vendor/pdf.worker.min.mjs',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/maskable-512.png'];
const extra = [...listFiles(`${OUT}/vendor/standard_fonts`), ...listFiles(`${OUT}/vendor/cmaps`)].map((f) => path.relative(OUT, f));
const version = hash(core.concat(extra).map((f) => f === './' ? '' : fs.readFileSync(`${OUT}/${f}`)).join('|'));
let sw = fs.readFileSync(`${SRC}/sw.js`, 'utf8')
  .replace(/const VERSION = '[^']*';/, `const VERSION = 'pdfedit-${version}';`)
  .replace(/const CORE = \[[\s\S]*?\];/, `const CORE = ${JSON.stringify(core)};`)
  .replace('self.__EXTRA || []', JSON.stringify(extra));
sw = (await esbuild.transform(sw, { loader: 'js', minify: true, target: ['chrome110'] })).code;
fs.writeFileSync(`${OUT}/sw.js`, sw);

// report
const size = (f) => fs.statSync(`${OUT}/${f}`).size;
const gz = (f) => (zlib.gzipSync(fs.readFileSync(`${OUT}/${f}`), { level: 9 }).length);
console.log('Build OK  version', version);
for (const f of [...jsFiles, cssName, 'index.html', 'vendor/pdf.worker.min.mjs', 'sw.js'])
  console.log(`  ${f.padEnd(34)} ${(size(f) / 1024).toFixed(0).padStart(6)} KB   gzip ${(gz(f) / 1024).toFixed(0).padStart(5)} KB`);
console.log(`  + ${extra.length} font/cmap files precached for offline`);

function hash(s) { return crypto.createHash('sha256').update(s).digest('hex').slice(0, 10); }
function listFiles(d) { return fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => e.isDirectory() ? listFiles(path.join(d, e.name)) : [path.join(d, e.name)]); }
