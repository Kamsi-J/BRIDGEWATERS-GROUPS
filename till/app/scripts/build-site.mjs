// Puts the staff portal and the web till together for Vercel (vercel.json runs this).
//
//   till/app/dist-site/   the portal's own files, copied as they are
//   till/app/dist-site/till/ the web till (`vite build --mode web`, in till/app/dist-web)
//   till/app/dist-site/till/precache.json
//                         every web till file, so the portal's service worker (sw.js) can keep
//                         them all and the till opens with no internet
//
// Only the files the portal serves are copied: the SQL, plans and till source stay out of the site.
import { cpSync, existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const app = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const repo = resolve(app, '..', '..');
const out = join(app, 'dist-site');
const web = join(app, 'dist-web');

const PORTAL = ['index.html', 'events.html', 'sw.js', 'manifest.webmanifest', 'assets'];

if (!existsSync(join(web, 'index.html'))) {
  console.error('No web till build in till/app/dist-web. Run `npx vite build --mode web` in till/app first.');
  process.exit(1);
}

// Empty the folder rather than delete it (a local preview server may be serving from it).
mkdirSync(out, { recursive: true });
for (const name of readdirSync(out)) rmSync(join(out, name), { recursive: true, force: true });
for (const f of PORTAL) cpSync(join(repo, f), join(out, f), { recursive: true });
cpSync(web, join(out, 'till'), { recursive: true });

const files = [];
(function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p);
    else files.push(relative(web, p).split('\\').join('/'));
  }
})(web);
// Everything under /till/, plus the page itself. The build id changes with every build, so the
// service worker knows to fetch the new files.
const urls = ['/till/', ...files.map((f) => '/till/' + f)];
const build = Date.now().toString(36);
writeFileSync(join(out, 'till', 'precache.json'), JSON.stringify({ build, urls }, null, 1));
console.log(`Site ready in till/app/dist-site: portal + web till (${files.length} files, build ${build}).`);
