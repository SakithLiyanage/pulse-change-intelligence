/**
 * A small website you can edit while PULSE is watching it.
 * GET / shows the pages and edit controls. Noise (ad, view counter, class names) changes on every load.
 */
import http from 'node:http';
import { pathToFileURL } from 'node:url';

export function startFixtureSite(port = 4600) {
  const state = { deadline: 'Applications close on January 20.', price: '$249.00', stock: 'In stock' };
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
  const rnd = () => Math.random().toString(36).slice(2, 8);
  const shell = (title, body) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${title}</title><style>body{font:17px/1.6 Georgia,serif;max-width:680px;margin:40px auto;padding:0 20px;color:#1c2430}nav a{margin-right:16px}.ad{background:#fff3cd;padding:10px}</style></head><body>
<nav><a href="/">Controls</a><a href="/admissions">Admissions</a><a href="/product">Product</a></nav>
<div class="ad" id="ad-${rnd()}">Advertisement: offer ${rnd()}</div>${body}<footer>Rendered ${new Date().toISOString()}</footer></body></html>`;
  const pages = {
    '/admissions': () => shell('Graduate Admissions', `<main class="css-${rnd()}"><h1>Graduate Admissions</h1><p>Our programme welcomes applicants from every field.</p><h2>Key dates</h2><p class="deadline">${esc(state.deadline)}</p><p>${Math.floor(Math.random() * 900)} people are viewing this page. Updated ${1 + Math.floor(Math.random() * 50)} minutes ago</p></main>`),
    '/product': () => shell('Headphones X200', `<main class="css-${rnd()}"><h1>Headphones X200</h1><p>Closed-back headphones with a replaceable battery.</p><p><span class="price" itemprop="price">${esc(state.price)}</span></p><p class="stock">${esc(state.stock)}</p></main>`),
    '/': () => shell('Fixture site', `<main><h1>Fixture site</h1><p>Change a value, then use “Check now” in PULSE.</p><form method="post">${Object.entries(state).map(([k, v]) => `<p><label>${k}<br><input name="${k}" value="${esc(v)}" size="50"></label></p>`).join('')}<button>Save</button></form></main>`),
  };
  const server = http.createServer(async (req, res) => {
    const path = new URL(req.url, 'http://x').pathname;
    if (req.method === 'POST' && path === '/') {
      let body = '';
      for await (const c of req) body += c;
      for (const [k, v] of new URLSearchParams(body)) if (k in state) state[k] = v;
      return res.writeHead(303, { location: '/' }).end();
    }
    if (!pages[path]) return res.writeHead(404).end('Not found');
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(pages[path]());
  });
  return new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', () => resolve({ state, url: `http://localhost:${port}`, close: () => (server.closeAllConnections(), new Promise((r) => server.close(r))) })));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const site = await startFixtureSite(Number(process.env.PORT ?? 4600));
  console.log(`fixture site on ${site.url}`);
}
