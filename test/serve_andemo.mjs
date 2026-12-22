// ДЕМО онлайн-оплаты: банк — заглушка на этом же сервере (страница /__bank). Не для загрузки на сервер.
import http from 'node:http';
import { readFileSync, existsSync, statSync } from 'node:fs';
import { D1Shim } from './d1shim.mjs';
import { handle, hashPin } from '../src/worker.js';
import { demoSeed } from './demo_seed.mjs';
const DB = new D1Shim();
DB.exec(readFileSync(new URL('../schema.sql', import.meta.url), 'utf8'));
DB.exec(readFileSync(new URL('../seed.sql', import.meta.url), 'utf8'));
for (const [n, r, p] of [['Гиорги', 'owner', '7391'], ['Тамара', 'manager', '2580'], ['Нино', 'cashier', '482613']]) DB.db.prepare('INSERT INTO staff (name, role, pin_hash, pin_salt) VALUES (?,?,?,?)').run(n, r, await hashPin(p, 's' + p), 's' + p);
const env = { DB }; const PORT = Number(process.env.PORT || 8799);
await handle(new Request('http://localhost/api/public/settings'), env); demoSeed(DB);
const TRG = DB.db.prepare("SELECT name, sql FROM sqlite_master WHERE type='trigger'").all(); for (const t of TRG) DB.exec('DROP TRIGGER ' + t.name);
DB.exec(`UPDATE orders SET channel='takeaway' WHERE id % 4 = 1; UPDATE orders SET channel='site' WHERE id % 6 = 2; UPDATE orders SET channel='wolt' WHERE id % 7 = 3; UPDATE orders SET channel='glovo' WHERE id % 13 = 5;
UPDATE payments SET method='online' WHERE order_id IN (SELECT id FROM orders WHERE channel='site') AND order_id % 2 = 0;
UPDATE payments SET method='platform', commission_tetri = total_tetri * 33 / 100 WHERE order_id IN (SELECT id FROM orders WHERE channel IN ('wolt','glovo'));
UPDATE payments SET method='card' WHERE method='cash' AND order_id % 3 = 0;
UPDATE orders SET customer_phone = '+995599' || (100000 + (id * 7) % 61), customer_name = (CASE (id * 7) % 61 % 6 WHEN 0 THEN 'Нино' WHEN 1 THEN 'Георгий' WHEN 2 THEN 'Анна' WHEN 3 THEN 'Давид' WHEN 4 THEN 'Мариам' ELSE 'Лука' END) WHERE channel IN ('site','takeaway') OR id % 5 = 0;
UPDATE orders SET ready_at = datetime(created_at, '+' || (11 + id % 9) || ' minutes');
UPDATE orders SET out_at = datetime(created_at, '+' || (16 + id % 6) || ' minutes'), delivered_at = datetime(created_at, '+' || (31 + id % 14) || ' minutes') WHERE channel IN ('site') AND id % 2 = 0;
UPDATE orders SET discount_bp = 1000 WHERE id % 11 = 0;`);
for (const t of TRG) DB.exec(t.sql);
const PAYS = {}; let N = 0; const realFetch = globalThis.fetch;
globalThis.fetch = async (u, opt = {}) => { u = String(u);
  const J = (d, st = 200) => new Response(JSON.stringify(d), { status: st, headers: { 'content-type': 'application/json' } });
  if (u.includes('services.rs.ge')) { // заглушка RS.ge для демо
    const op = (String(opt.headers && opt.headers.SOAPAction || '').match(/tempuri\.org\/(\w+)/) || [])[1]; const X = (inner) => new Response(`<?xml version="1.0"?><soap:Envelope xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op}Response xmlns="http://tempuri.org/">${inner}</${op}Response></soap:Body></soap:Envelope>`, { status: 200 });
    if (op === 'chek_service_user') return X(`<chek_service_userResult>${/demo:445521016/.test(opt.body) ? 'true' : 'false'}</chek_service_userResult><un_id>1</un_id><s_user_id>2</s_user_id>`);
    if (op === 'get_waybill_units') return X(`<get_waybill_unitsResult><WAYBILL_UNITS><WAYBILL_UNIT><ID>1</ID><NAME>ცალი</NAME></WAYBILL_UNIT><WAYBILL_UNIT><ID>2</ID><NAME>კილოგრამი</NAME></WAYBILL_UNIT><WAYBILL_UNIT><ID>4</ID><NAME>ლიტრი</NAME></WAYBILL_UNIT><WAYBILL_UNIT><ID>99</ID><NAME>ყუთი</NAME></WAYBILL_UNIT></WAYBILL_UNITS></get_waybill_unitsResult>`);
    if (op === 'get_buyer_waybills') return X(`<get_buyer_waybillsResult><WAYBILL_LIST><WAYBILL><ID>900111</ID><WAYBILL_NUMBER>0812345678</WAYBILL_NUMBER><SELLER_NAME>შპს ყველის სახლი</SELLER_NAME><SELLER_TIN>404000111</SELLER_TIN><CREATE_DATE>2026-12-06T10:15:00</CREATE_DATE><ACTIVATE_DATE>2026-12-06T10:20:00</ACTIVATE_DATE><FULL_AMOUNT>812.40</FULL_AMOUNT><STATUS>2</STATUS></WAYBILL><WAYBILL><ID>900112</ID><WAYBILL_NUMBER>0812349999</WAYBILL_NUMBER><SELLER_NAME>შპს კოკა-კოლა ბოთლერს ჯორჯია</SELLER_NAME><SELLER_TIN>204000222</SELLER_TIN><CREATE_DATE>2026-12-05T09:00:00</CREATE_DATE><FULL_AMOUNT>226.80</FULL_AMOUNT><STATUS>1</STATUS></WAYBILL></WAYBILL_LIST></get_buyer_waybillsResult>`);
    if (op === 'get_waybill') { const two = /900112/.test(opt.body); return X(`<get_waybillResult><WAYBILL><ID>${two ? 900112 : 900111}</ID><WAYBILL_NUMBER>${two ? '0812349999' : '0812345678'}</WAYBILL_NUMBER><SELLER_NAME>${two ? 'შპს კოკა-კოლა ბოთლერს ჯორჯია' : 'შპს ყველის სახლი'}</SELLER_NAME><SELLER_TIN>${two ? 204000222 : 404000111}</SELLER_TIN><FULL_AMOUNT>${two ? 226.8 : 812.4}</FULL_AMOUNT><GOODS_LIST>${two
      ? '<GOODS><W_NAME>Coca-Cola 0,33 ქილა 24ც</W_NAME><UNIT_ID>99</UNIT_ID><QUANTITY>6</QUANTITY><PRICE>37.8</PRICE><AMOUNT>226.8</AMOUNT></GOODS>'
      : '<GOODS><W_NAME>ყველი მოცარელა ბლოკი 2.5კგ (Galbani)</W_NAME><UNIT_ID>2</UNIT_ID><QUANTITY>25</QUANTITY><PRICE>26.4</PRICE><AMOUNT>660</AMOUNT></GOODS><GOODS><W_NAME>პარმეზანი Grana 1კგ</W_NAME><UNIT_ID>2</UNIT_ID><QUANTITY>3.5</QUANTITY><PRICE>43.54</PRICE><AMOUNT>152.4</AMOUNT></GOODS>'}</GOODS_LIST></WAYBILL></get_waybillResult>`); }
  }
  if (u.endsWith('/tpay/access-token')) return J({ access_token: 'demo', expires_in: 86400 });
  if (u.endsWith('/tpay/payments') && opt.method === 'POST') { const b = JSON.parse(opt.body); const id = 'tpay-demo' + (++N); PAYS[id] = { status: 'Created', amount: b.amount.total, ret: b.returnurl, cb: b.callbackUrl };
    return J({ payId: id, status: 'Created', links: [{ rel: 'approval_url', uri: `http://localhost:${PORT}/__bank/${id}` }] }); }
  let m = u.match(/\/tpay\/payments\/([^/]+)\/cancel$/); if (m) { PAYS[m[1]].status = 'Returned'; PAYS[m[1]].returned = PAYS[m[1]].amount; return J({}); }
  m = u.match(/\/tpay\/payments\/([^/?]+)$/); if (m && PAYS[m[1]]) { const p = PAYS[m[1]]; return J({ status: p.status, amount: p.amount, returnedAmount: p.returned || 0 }); }
  return realFetch(u, opt); };
const types = { html: 'text/html; charset=utf-8', js: 'text/javascript', css: 'text/css', png: 'image/png', webp: 'image/webp', webmanifest: 'application/manifest+json', json: 'application/json' };
http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  let m = url.pathname.match(/^\/__bank\/([^/]+)(\/pay|\/fail)?$/);
  if (m) { const p = PAYS[m[1]];
    if (m[2]) { p.status = m[2] === '/pay' ? 'Succeeded' : 'Failed'; await handle(new Request(p.cb, { method: 'POST', body: '{}' }), env); res.writeHead(302, { location: p.ret }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html><meta name=viewport content="width=device-width"><body style="font-family:system-ui;background:#eef3f8;margin:0"><div style="background:#00a3e0;color:#fff;padding:16px 20px;font-weight:800">TBC Checkout · ДЕМО-заглушка банка</div><div style="max-width:380px;margin:30px auto;background:#fff;border-radius:16px;padding:22px;box-shadow:0 4px 20px #0001"><div style="color:#666">Pizza Room</div><div style="font-size:34px;font-weight:800;margin:6px 0 18px">${p.amount.toFixed(2)} ₾</div><div style="border:1px solid #ccd;border-radius:10px;padding:12px;color:#889;margin-bottom:10px">4242 •••• •••• 4242</div><div style="display:flex;gap:10px;margin-bottom:18px"><div style="flex:1;border:1px solid #ccd;border-radius:10px;padding:12px;color:#889">12/29</div><div style="flex:1;border:1px solid #ccd;border-radius:10px;padding:12px;color:#889">CVV</div></div><a id="pay" href="/__bank/${m[1]}/pay" style="display:block;text-align:center;background:#00a3e0;color:#fff;border-radius:10px;padding:14px;font-weight:800;text-decoration:none">Оплатить</a><a href="/__bank/${m[1]}/fail" style="display:block;text-align:center;color:#c00;margin-top:12px">Отменить</a></div>`); return; }
  // страницы для поисковиков (как на Cloudflare: главная и /ru/, /en/, /menu, /pizza/... проходят через сервер)
  { const fp = new URL('../public' + url.pathname, import.meta.url).pathname; const isFile = url.pathname !== '/' && existsSync(fp) && !statSync(fp).isDirectory();
    if (req.method === 'GET' && !isFile && !url.pathname.startsWith('/api/') && !/^\/(terms|refund|privacy|kassa|print)(\/|$)/.test(url.pathname)) {
      const env2 = Object.assign(Object.create(env), { ASSETS: { fetch: async () => new Response(readFileSync(new URL('../public/index.html', import.meta.url), 'utf8'), { headers: { 'content-type': 'text/html; charset=utf-8' } }) } });
      const r = await handle(new Request('https://pizzaroom.ge' + req.url, { redirect: 'manual' }), env2);
      const loc = r.headers.get('location'); res.writeHead(r.status, Object.assign({ 'content-type': r.headers.get('content-type') || 'text/plain' }, loc ? { location: loc.replace('https://pizzaroom.ge', '') } : {})); res.end(await r.text()); return; } }
  if (url.pathname.startsWith('/api/') || /^\/(terms|refund|privacy)\/?$/.test(url.pathname)) {
    const body = req.method === 'GET' ? undefined : await new Promise((r) => { let d = ''; req.on('data', (c) => d += c); req.on('end', () => r(d)); });
    const r = await handle(new Request('http://localhost:' + PORT + req.url, { method: req.method, headers: { ...req.headers, 'cf-connecting-ip': req.headers['x-ip'] || '127.0.0.1' }, body }), env);
    res.writeHead(r.status, { 'content-type': r.headers.get('content-type') }); res.end(await r.text()); return;
  }
  let p = new URL('../public' + url.pathname, import.meta.url).pathname;
  if (existsSync(p) && statSync(p).isDirectory()) p += '/index.html';
  if (!existsSync(p)) { res.writeHead(404); res.end('nf'); return; }
  res.writeHead(200, { 'content-type': types[p.split('.').pop()] || 'application/octet-stream' }); res.end(readFileSync(p));
}).listen(PORT, () => console.log('ready'));
