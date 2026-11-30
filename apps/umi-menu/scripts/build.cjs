const { mkdirSync, copyFileSync, cpSync, rmSync, writeFileSync, readFileSync } = require('node:fs');
const { resolve } = require('node:path');
const { buildSync, transformSync } = require('esbuild');
const root = resolve(__dirname, '..');
const out = resolve(root, 'dist');
const apiOrigin = process.env.UMI_MENU_API_ORIGIN || 'https://api-staging.umiconsulting.co';
const url = new URL(apiOrigin);
if (
  url.username ||
  url.password ||
  url.search ||
  url.hash ||
  url.pathname !== '/' ||
  (url.protocol !== 'https:' &&
    !(url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname)))
)
  throw new Error('UMI_MENU_API_ORIGIN must be an HTTPS origin or local HTTP origin.');
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const file of [
  'index.html',
  'base.js',
  'state.js',
  'app.js',
  'visual.js',
  'navigation.js',
  'mvp.css',
])
  copyFileSync(resolve(root, 'src', file), resolve(out, file));
buildSync({
  entryPoints: [resolve(root, 'src/api.js')],
  bundle: true,
  outfile: resolve(out, 'api.js'),
  platform: 'browser',
  format: 'iife',
  globalName: 'UmiMenuAPI',
  target: ['es2020'],
  minify: true,
  define: { __UMI_API_ORIGIN__: JSON.stringify(url.origin) },
});
cpSync(resolve(root, 'public'), out, { recursive: true });
// These scripts share globals. Keep their identifiers stable while reducing transfer size.
for (const file of ['base.js', 'state.js', 'app.js', 'visual.js', 'navigation.js']) {
  const target = resolve(out, file);
  writeFileSync(
    target,
    transformSync(readFileSync(target, 'utf8'), {
      loader: 'js',
      target: 'es2020',
      minifyWhitespace: true,
      minifySyntax: true,
      minifyIdentifiers: false,
    }).code,
  );
}
for (const file of ['mvp.css', 'files/menu-redesign.css']) {
  const target = resolve(out, file);
  writeFileSync(
    target,
    transformSync(readFileSync(target, 'utf8'), {
      loader: 'css',
      minify: true,
    }).code,
  );
}

writeFileSync(resolve(out, '_redirects'), '/* /index.html 200\n');
writeFileSync(
  resolve(out, '_headers'),
  '/*\n  Referrer-Policy: no-referrer\n  X-Content-Type-Options: nosniff\n  Cache-Control: no-cache\n',
);
console.log(`Menú preparado en dist/. API: ${url.origin}`);
