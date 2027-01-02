// Pizza Room — сервер (Cloudflare Worker + D1)
// Главные правила безопасности:
//  • цены всегда берутся из базы, цене с экрана кассы сервер не верит;
//  • отмена, уменьшение после кухни, скидка, списание — только с PIN менеджера;
//  • журнал действий — цепочка хешей, изменить или удалить запись нельзя;
//  • смена закрывается вслепую: кассир не видит, сколько денег должно быть.

const PBKDF2_ITERATIONS = 20000;
const SESSION_HOURS = 14;
const MAX_FAILED_LOGINS = 5;          // за 10 минут с одного устройства
const MAX_FAILED_IP = 8;              // за 10 минут с одного интернет-адреса
const MAX_FAILED_ALL = 30;            // за 10 минут всего — значит, кто-то подбирает PIN
const clientIp = (request) => (request && request.headers && (request.headers.get('cf-connecting-ip') || request.headers.get('x-forwarded-for') || '').split(',')[0].trim()) || 'local';
const MAX_DISCOUNT_BP = 3000;         // 30%

const PERMS = {
  cashier: ['menu.read', 'order.create', 'order.edit', 'order.send', 'order.pay', 'order.fiscal', 'shift.open', 'shift.close', 'product.stop', 'kitchen.view'],
  cook: ['menu.read', 'kitchen.view'],
  manager: ['menu.read', 'order.create', 'order.edit', 'order.send', 'order.pay', 'order.fiscal', 'shift.open', 'shift.close', 'product.stop',
    'order.cancel', 'order.decrease_sent', 'order.discount', 'prices.edit', 'menu.edit', 'stock.view', 'stock.receipt', 'stock.writeoff',
    'stock.inventory', 'reports.view', 'kitchen.view', 'settings.edit', 'shifts.view', 'payroll.manage', 'audit.view'],
  owner: ['*']
};
const can = (staff, perm) => { const p = PERMS[staff.role] || []; return p.includes('*') || p.includes(perm); };

// ───────── утилиты ─────────
class HttpError extends Error { constructor(status, code, message) { super(message); this.status = status; this.code = code; } }
const fail = (status, code, message) => { throw new HttpError(status, code, message); };
const MAX_BODY = 256 * 1024; // 256 КБ — больше заказам и настройкам не нужно
const SEC_HEADERS = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'SAMEORIGIN', 'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=31536000', 'permissions-policy': 'camera=(), microphone=(), payment=(), usb=()', 'cross-origin-opener-policy': 'same-origin' };
const json = (data, status = 200) => new Response(JSON.stringify(data), { status, headers: Object.assign({ 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }, SEC_HEADERS) });
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
const enc = new TextEncoder();
const sha256 = async (s) => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));
const randomHex = (n) => { const a = new Uint8Array(n); crypto.getRandomValues(a); return hex(a); };
const isoNow = () => new Date().toISOString().slice(0, 19).replace('T', ' ');
const int = (v, name) => { const n = Number(v); if (!Number.isInteger(n)) fail(400, 'bad_input', `Поле ${name} должно быть целым числом`); return n; };

export async function hashPin(pin, salt) {
  if (!/^\d{4,8}$/.test(String(pin))) fail(400, 'bad_pin', 'PIN — от 4 до 8 цифр');
  const key = await crypto.subtle.importKey('raw', enc.encode(String(pin)), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: PBKDF2_ITERATIONS }, key, 256);
  return hex(bits);
}

// ───────── база ─────────
// Кэш чтений на время ОДНОГО запроса: одинаковый SELECT второй раз не идёт в базу (каждый поход в D1 — десятки мс).
// Любая запись (run/batch) кэш очищает, чтобы после записи читались свежие данные. Отдаём копию, чтобы правки строк не портили кэш.
const qcGet = (env, kind, sql, a, load) => {
  const qc = env.__qc; if (!qc || !/^\s*(SELECT|WITH)\b/i.test(sql)) return load();
  const k = kind + '\u0001' + sql + '\u0001' + JSON.stringify(a); let p = qc.get(k);
  if (!p) { p = load(); qc.set(k, p); p.catch(() => qc.delete(k)); }
  return p.then((v) => (v == null ? v : structuredClone(v)));
};
const qcClear = (env) => { if (env.__qc) env.__qc.clear(); };
const db = (env) => ({
  one: (sql, ...a) => qcGet(env, 'o', sql, a, () => env.DB.prepare(sql).bind(...a).first()),
  all: (sql, ...a) => qcGet(env, 'a', sql, a, async () => (await env.DB.prepare(sql).bind(...a).all()).results),
  run: async (sql, ...a) => { qcClear(env); const r = (await env.DB.prepare(sql).bind(...a).run()).meta; qcClear(env); return r; },
  stmt: (sql, ...a) => env.DB.prepare(sql).bind(...a),
  batch: async (stmts) => { qcClear(env); const r = await env.DB.batch(stmts); qcClear(env); return r; }
});

async function audit(env, staffId, action, entity, entityId, details) {
  const D = db(env);
  const prev = await D.one('SELECT hash FROM audit_log ORDER BY id DESC LIMIT 1');
  const prevHash = prev ? prev.hash : 'GENESIS';
  const ts = isoNow();
  const det = details === undefined ? null : JSON.stringify(details);
  const hash = await sha256(prevHash + '|' + [ts, staffId ?? '', action, entity ?? '', entityId ?? '', det ?? ''].join('|'));
  await D.run('INSERT INTO audit_log (ts, staff_id, action, entity, entity_id, details, prev_hash, hash) VALUES (?,?,?,?,?,?,?,?)',
    ts, staffId ?? null, action, entity ?? null, entityId == null ? null : String(entityId), det, prevHash, hash);
}

// Секреты (токен Telegram-бота и т.п.) — в отдельной таблице, никогда не отдаются в /api/settings
async function secretGet(env, key) { try { const r = await db(env).one('SELECT value FROM secrets WHERE key = ?', key); return r ? JSON.parse(r.value) : null; } catch (e) { return null; } }
async function secretSet(env, key, v) { await db(env).run('INSERT INTO secrets (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, JSON.stringify(v)); }
async function tgConf(env) { if (env.TG_TOKEN && env.TG_CHAT) return { token: env.TG_TOKEN, chat: env.TG_CHAT }; return (await secretGet(env, 'tg')) || {}; }
async function tgCall(token, method, payload) {
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload || {}) });
  return r.json().catch(() => ({ ok: false }));
}
async function tgSend(env, chat, text, extra) { const c = await tgConf(env); if (!c.token || !chat) return false; try { const r = await tgCall(c.token, 'sendMessage', Object.assign({ chat_id: chat, text, disable_web_page_preview: true }, extra || {})); return !!r.ok; } catch (e) { return false; } }
async function notify(env, text) {
  try { const c = await tgConf(env); if (!c.token || !c.chat) return; await tgSend(env, c.chat, 'Pizza Room · ' + text); } catch (e) { /* уведомление не должно ломать кассу */ }
}

// Владельцу и администраторам (получатели «смотрит», напр. Линда) — без телефона кассы (там только заказы)
async function notifyBoss(env, text) {
  try { const c = await tgConf(env); if (!c.token) return; const s = (await secretGet(env, 'tg')) || {};
    const to = [...new Set([c.chat, ...((s.subs || []).filter((x) => !isConfirmer(x)).map((x) => x.chat))].filter(Boolean).map(String))];
    await Promise.all(to.map((ch) => tgSend(env, ch, 'Pizza Room · ' + text))); } catch (e) { /* уведомление не должно ломать кассу */ }
}
// Новые заказы — владельцу и дополнительным получателям (до 5 человек: подписка по ссылке из админки)
async function notifyOrders(env, text) {
  try { const c = await tgConf(env); if (!c.token) return; const s = (await secretGet(env, 'tg')) || {};
    const to = [...new Set([c.chat, ...((s.subs || []).map((x) => x.chat))].filter(Boolean).map(String))];
    await Promise.all(to.map((ch) => tgSend(env, ch, 'Pizza Room · ' + text))); } catch (e) { /* уведомление не должно ломать заказ */ }
}

// Текст нового заказа для Telegram: состав по порядку с ценами, клиент, телефон, адрес, оплата
// сколько раз этот гость уже покупал у нас (оплаченные заказы, по последним 9 цифрам телефона — сайт, касса, телефон)
async function custCount(env, phone, exceptId) {
  const d = String(phone || '').replace(/\D/g, '').slice(-9); if (d.length < 9) return 0;
  const r = await db(env).one(`SELECT COUNT(*) AS n FROM orders WHERE status = 'paid' AND COALESCE(is_test, 0) = 0 AND meal IS NULL AND id != ? AND customer_phone IS NOT NULL AND substr(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '+', ''), -9) = ?`, exceptId || 0, d);
  return r ? r.n : 0;
}
const GENIUS_AT = 3; // после 3 оплаченных заказов гость — «Genius»
const custTag = (n) => (n == null ? '' : n >= GENIUS_AT ? `⭐ <b>GENIUS-гость</b> · ${n + 1}-й заказ` : n > 0 ? `🔁 Постоянный гость · ${n + 1}-й заказ` : '🆕 Новый гость · первый заказ');
async function orderTgText(env, o, head) {
  const g = (t) => (t / 100).toFixed(2).replace(/\.00$/, '') + ' ₾';
  const lines = []; const combos = {};
  for (const it of o.items) {
    if (it.combo_id) { const k = it.combo_id + ':' + (it.combo_n || 0); (combos[k] = combos[k] || { id: it.combo_id, items: [], sum: 0 }).items.push(`${it.qty > 1 ? it.qty + '× ' : ''}${it.name_ru}`); combos[k].sum += it.qty * it.unit_price_tetri; }
    else { lines.push(`• ${it.name_ru} × ${it.qty} — ${g(it.qty * it.unit_price_tetri)}`); const md = modsParse(it.mods);
      if (md) { md.rm.forEach((r) => lines.push(`   ✖ <b>без ${r.ru}</b>`)); md.add.forEach((a) => lines.push(`   ➕ <b>${a.ru}</b> (+${g(a.p)})`)); } }
  }
  for (const c of Object.values(combos)) { const cb = await db(env).one('SELECT name_ru FROM combos WHERE id = ?', c.id).catch(() => null); lines.push(`• 🍕 Комбо «${cb ? cb.name_ru : c.id}» — ${g(c.sum)}\n   (${c.items.join(', ')})`); }
  const pay = o.pay_on === 'online' ? '💳 оплачен онлайн' : o.pay_on === 'card' ? 'картой курьеру / на кассе' : 'наличными';
  const ct = o.customer_phone ? custTag(o.cust_n != null ? o.cust_n : await custCount(env, o.customer_phone, o.id)) : '';
  const out = [head, ...(ct ? [ct] : []), '', ...lines];
  if (o.discount_tetri) out.push(`Скидка: −${g(o.discount_tetri)}`);
  if (o.delivery_fee_tetri) out.push(`Доставка: ${g(o.delivery_fee_tetri)}`);
  out.push(`<b>Итого: ${g(o.total_tetri)}</b> · ${pay}`, '', `👤 ${o.customer_name || '—'}`, `📞 ${o.customer_phone || '—'}`,
    o.mode === 'delivery' ? `🛵 Доставка: ${o.address || '—'}` : '🏃 Самовывоз из Batumi Mall');
  if (o.want_at) { const w = new Date(Date.parse(o.want_at.replace(' ', 'T') + 'Z') + 4 * 3600e3).toISOString(); const tL = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10); out.push(`⏰ КО ВРЕМЕНИ: ${w.slice(0, 10) === tL ? 'сегодня' : 'завтра'} ${w.slice(11, 16)}`); }
  const cm = (o.note || '').split(' · ').filter((x) => x && !/^(⏰|მიტანა|გატანა|💳|ბარათით|ნაღდით)/.test(x) && x !== o.address);
  if (cm.length) out.push(`💬 ${cm.join(' · ')}`);
  return out.join('\n').replace(/[<>&]/g, (ch) => ch === '&' ? '&amp;' : ch === '<' ? '&lt;' : '&gt;').replace(/&lt;b&gt;/g, '<b>').replace(/&lt;\/b&gt;/g, '</b>');
}
// Кто подтверждает заказы: только подписчики с ролью «confirm» (кассиры / телефон пиццерии). Владелец и администратор — только видят и контролируют.
const isConfirmer = (x) => (x.role || 'confirm') === 'confirm';
async function tgPeople(env) { const c = await tgConf(env); const s = (await secretGet(env, 'tg')) || {}; const subs = s.subs || [];
  const confirm = [...new Set(subs.filter(isConfirmer).map((x) => String(x.chat)))]; const watch = [...new Set([c.chat, ...subs.filter((x) => !isConfirmer(x)).map((x) => x.chat)].filter(Boolean).map(String))].filter((x) => !confirm.includes(x));
  return { c, confirm, watch }; }
const ackKb = (id) => ({ inline_keyboard: [[{ text: '✅ Приняли заказ — больше не напоминать', callback_data: 'ack:' + id }]] });
async function notifyOrderFull(env, o, head, only) {
  try { const P = await tgPeople(env); if (!P.c.token) return; const text = await orderTgText(env, o, head);
    const conf = only === 'watch' ? [] : P.confirm, wat = only === 'confirm' ? [] : P.watch;
    const snd = (ch, ex) => tgSend(env, ch, text, ex).then(async (ok) => ok || (await new Promise((r) => setTimeout(r, 1500)), tgSend(env, ch, text, ex))); // повтор, если Telegram не принял с первого раза
    const res = await Promise.all([...conf.map((ch) => snd(ch, { parse_mode: 'HTML', reply_markup: ackKb(o.id) })), ...wat.map((ch) => snd(ch, { parse_mode: 'HTML' }))]);
    if (!only && res.some(Boolean)) await db(env).run('UPDATE orders SET tg_sent = 1 WHERE id = ?', o.id).catch(() => {});
  } catch (e) { console.error('tg order', e && e.message); }
}

// Напоминания: заказ с сайта не приняли в кассе и не нажали «Приняли» в Telegram — повторяем каждые 2 минуты (до 6 раз), громко
// Громкий звук для заказов: человек сохраняет его в Telegram и ставит на чат с ботом
const SOUND_HELP = '🔔 Громкий звук для новых заказов, чтобы не пропустить:\n1. Нажмите и подержите этот звук → «Сохранить для уведомлений» (Save for Notifications).\n2. Откройте этот чат → нажмите на имя бота вверху → «Уведомления» → «Звук» → выберите «pizzaroom-zakaz».\n3. Проверьте, что чат не в беззвучном режиме и уведомления Telegram разрешены в настройках телефона.\nЕсли заказ не приняли — бот повторит его каждые 2 минуты, пока кто-то не нажмёт «✅ Приняли заказ».';
async function tgSendSound(env, chat) { const c = await tgConf(env); if (!c.token) return;
  await tgCall(c.token, 'sendAudio', { chat_id: chat, audio: SITE + '/sound/pizzaroom-zakaz.mp3', title: 'pizzaroom-zakaz', performer: 'Pizza Room', caption: SOUND_HELP }); }
async function orderReminders(env) {
  const D = db(env); const c = await tgConf(env); if (!c.token) return;
  // заказ с сайта, о котором Telegram так и не сообщил (обрыв связи, сбой Telegram) — отправляем полное сообщение всем, один раз
  const lost = await D.all(`SELECT id, pay_state FROM orders WHERE id > (SELECT COALESCE(MAX(id), 0) - 400 FROM orders) AND channel = 'site' AND COALESCE(tg_sent, 0) = 0 AND COALESCE(is_test, 0) = 0
    AND COALESCE(pay_state, '') NOT IN ('pending', 'failed') AND created_at <= datetime('now', '-1 minutes') AND created_at > datetime('now', '-3 hours')`).catch(() => []);
  for (const r of lost) { await D.run('UPDATE orders SET tg_sent = 1 WHERE id = ?', r.id); const o = await loadOrder(env, r.id);
    if (o.status !== 'cancelled') await notifyOrderFull(env, o, `🍕 <b>Pizza Room · новый заказ с сайта №${r.id}</b>${r.pay_state === 'paid' ? ' — 💳 ОПЛАЧЕН ОНЛАЙН' : ''}`, null); }
  const list = await D.all(`SELECT id, created_at, want_at, tg_rem FROM orders WHERE id > (SELECT COALESCE(MAX(id), 0) - 400 FROM orders) AND channel = 'site' AND status = 'open' AND accepted_at IS NULL AND tg_ack_at IS NULL AND COALESCE(pay_state, '') NOT IN ('pending', 'failed')
    AND created_at <= datetime('now', '-2 minutes') AND created_at > datetime('now', '-3 hours') AND COALESCE(tg_rem, 0) < 6 AND (want_at IS NULL OR want_at <= datetime('now', '+40 minutes'))`).catch(() => []);
  for (const r of list) {
    const o = await loadOrder(env, r.id); const min = Math.max(2, Math.round((Date.now() - Date.parse(r.created_at.replace(' ', 'T') + 'Z')) / 60e3));
    await D.run('UPDATE orders SET tg_rem = COALESCE(tg_rem, 0) + 1 WHERE id = ?', r.id);
    const P = await tgPeople(env); const rem = (r.tg_rem || 0) + 1;
    if (P.confirm.length) await notifyOrderFull(env, o, `🚨🚨 <b>ЗАКАЗ №${r.id} НЕ ПРИНЯТ — ждёт уже ${min} мин!</b>\nПозвоните гостю или нажмите «Приняли» ниже`, 'confirm');
    if (rem === 3 || !P.confirm.length) await Promise.all(P.watch.map((ch) => tgSend(env, ch, `⚠️ Заказ №${r.id} на ${(o.total_tetri / 100).toFixed(2)} ₾ не принят уже ${min} мин — кассиры не ответили. Гость: ${o.customer_name || ''} ${o.customer_phone || ''}`)));
  }
}

async function findStaffByPin(env, pin, roles) {
  const list = await db(env).all('SELECT * FROM staff WHERE active = 1');
  for (const s of list) {
    if (roles && !roles.includes(s.role)) continue;
    if (await hashPin(pin, s.pin_salt) === s.pin_hash) return s;
  }
  return null;
}

const SESS = new Map(); // токен → сотрудник на 15 с; любое изменение сотрудников/PIN/выход очищает
async function authenticate(request, env) {
  const h = request.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!token) fail(401, 'no_session', 'Войдите по PIN');
  const c = request.method === 'GET' ? SESS.get(token) : null; if (c && c.until > Date.now()) return Object.assign({}, c.me); // короткий кэш только для чтения: касса опрашивает сервер каждые 5–6 с
  const s = await db(env).one(`SELECT st.* FROM sessions se JOIN staff st ON st.id = se.staff_id
    WHERE se.token = ? AND se.expires_at > ? AND st.active = 1`, token, isoNow());
  if (!s) { SESS.delete(token); fail(401, 'session_expired', 'Сессия закончилась, войдите снова'); }
  if (SESS.size > 500) SESS.clear(); SESS.set(token, { me: s, until: Date.now() + 15e3 });
  return Object.assign({}, s);
}

// Подтверждение менеджера. Менеджер и владелец действуют сами; кассиру нужен PIN другого сотрудника с ролью manager/owner.
async function requireApproval(env, me, approvalPin, action, orderId, details) {
  if (me.role === 'manager' || me.role === 'owner') {
    await db(env).run('INSERT INTO approvals (action, order_id, requested_by, approved_by, details) VALUES (?,?,?,?,?)', action, orderId ?? null, me.id, me.id, JSON.stringify(details ?? {}));
    return me;
  }
  if (!approvalPin) fail(403, 'approval_required', 'Нужно подтверждение менеджера');
  const approver = await findStaffByPin(env, approvalPin, ['manager', 'owner']);
  if (!approver || approver.id === me.id) {
    await audit(env, me.id, 'approval.failed', 'order', orderId, { action });
    await notify(env, `Неверный PIN менеджера: ${me.name} пытался «${action}» (заказ ${orderId ?? '—'})`);
    fail(403, 'approval_failed', 'Неверный PIN менеджера — попытка записана');
  }
  await db(env).run('INSERT INTO approvals (action, order_id, requested_by, approved_by, details) VALUES (?,?,?,?,?)', action, orderId ?? null, me.id, approver.id, JSON.stringify(details ?? {}));
  return approver;
}

async function loadOrder(env, id) {
  const [o, its] = await Promise.all([db(env).one('SELECT * FROM orders WHERE id = ?', id), // заказ и позиции — одновременно
    db(env).all(`SELECT oi.*, p.name_ru, p.name_ka, p.category_id FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE order_id = ? ORDER BY oi.id`, id)]);
  if (!o) fail(404, 'not_found', 'Заказ не найден');
  o.items = its;
  for (const it of o.items) it.mods = modsParse(it.mods);
  if (!FREE_FROM.at || Date.now() - FREE_FROM.at > 30000) await getSettings(env);
  const T = withTotals(o);
  return T;
}
const bulkBp = (t) => t >= 50000 ? 1000 : t >= 30000 ? 700 : 0;
const FREE_FROM = { v: 0 }; // порог бесплатной доставки в тетри — обновляется при каждом чтении настроек
function withTotals(o) {
  const sub = o.items.reduce((s, i) => s + i.qty * i.unit_price_tetri, 0);
  // постоянная скидка Wolt/Glovo — только на пиццы, напитки по полной цене
  // на добавки скидки площадок нет (владелец, 22.12.2026): скидка только на саму пиццу, без цены добавок
  const pzSub = o.items.reduce((s, i) => s + ((i.category_id ? i.category_id === 'pizza' : PIZZA_IDS.has(i.product_id)) ? i.qty * Math.max(0, i.unit_price_tetri - modsPrice(typeof i.mods === 'string' ? modsParse(i.mods) : i.mods)) : 0), 0);
  const plat = Math.round(pzSub * (o.platform_disc_bp || 0) / 10000);
  // крупный заказ (зал, вынос, своя доставка, сайт): от 300 ₾ — 7%, от 500 ₾ — 10%; кассир скидку не ставит — программа сама
  const own = ['hall', 'takeaway', 'delivery', 'site'].includes(o.channel) && !o.meal;
  const autoBp = own ? bulkBp(sub - plat) : 0; const bp = Math.max(o.discount_bp || 0, autoBp);
  const disc = Math.round((sub - plat) * bp / 10000); o.auto_disc_bp = autoBp > (o.discount_bp || 0) ? autoBp : 0; o.discount_bp = bp;
  o.subtotal_tetri = sub; o.platform_discount_tetri = plat; o.manual_discount_tetri = disc;
  // бесплатная доставка от суммы из настроек (сейчас 50 ₾): своя доставка и доставка с сайта
  if (o.delivery_fee_tetri && FREE_FROM.v > 0 && (o.channel === 'delivery' || (o.channel === 'site' && o.mode === 'delivery')) && sub - plat - disc >= FREE_FROM.v) { o.delivery_fee_tetri = 0; o.free_delivery = true; }
  o.discount_tetri = plat + disc; o.total_tetri = sub - plat - disc + (o.delivery_fee_tetri || 0);
  delete o.track_token; delete o.source_ip;
  return o;
}
const editable = (o) => { if (o.status !== 'open' && o.status !== 'sent') fail(409, 'order_closed', 'Заказ уже оплачен или отменён'); };

// кофе, чай и горячие напитки — только в зале и самовывоз: в доставку (наша, Wolt, Glovo, Bolt) не продаём
const NO_DELIVERY_CATS = ['coffee'];
async function priceFor(env, productId, channel, delivery) {
  const r = await db(env).one(`SELECT pr.price_tetri, p.active, p.in_stock, p.category_id, cat.soon FROM channels c
    JOIN prices pr ON pr.price_list = c.price_list AND pr.product_id = ?
    JOIN products p ON p.id = pr.product_id JOIN categories cat ON cat.id = p.category_id WHERE c.id = ?`, productId, channel);
  if (!r || !r.active) fail(400, 'no_price', 'Нет цены для этой позиции в этом канале');
  if (r.soon) fail(409, 'soon', 'Этот раздел скоро откроется');
  if (!r.in_stock) fail(409, 'stopped', 'Позиция в стоп-листе');
  if (NO_DELIVERY_CATS.includes(r.category_id) && (delivery || ['delivery', 'wolt', 'glovo', 'bolt'].includes(channel))) fail(409, 'hot_no_delivery', 'Кофе, чай и горячие напитки — только в зале или самовывоз, в доставку не продаём');
  const promo = await activePromo(env, channel);
  if (promo && (promo.cats.includes(r.category_id) || promo.cats.includes(productId))) return Math.round(r.price_tetri * (100 - promo.pct) / 100);
  return r.price_tetri;
}
// Акция, которая действует сегодня (по времени Тбилиси) для этого канала
const tbDate = (d = new Date()) => new Date(d.getTime() + 4 * 3600e3).toISOString().slice(0, 10);
/* акция по дням недели: wdays = '[2]' — только по вторникам; пусто — каждый день */
const wdOk = (p, d) => { let w = null; try { w = p.wdays ? JSON.parse(p.wdays) : null; } catch (e) {} return !w || !w.length || w.includes(new Date(d + 'T12:00:00Z').getUTCDay()); };
// Акция дня (напр. −5% по пн/вт на пиццы) — и на комбо тоже, дополнительно к цене комбо (решение владельца 21.12), иначе пиццы по отдельности выходили дешевле комбо
const promoComboPct = (p) => (p && (p.cats || []).some((c) => c === 'pizza' || c === 'combo') ? Number(p.pct) || 0 : 0);
const promoComboPrice = (t, pct) => (pct ? Math.round(t * (100 - pct) / 100 / 10) * 10 : t);
async function activePromo(env, channel) {
  const t = tbDate();
  const rows = await db(env).all('SELECT * FROM promos WHERE active = 1 AND date_from <= ? AND date_to >= ? ORDER BY pct DESC', t, t);
  for (const r of rows) {
    // «на вынос» (в т.ч. заказ по телефону) — тот же прилавок, что и зал: акция зала действует и на него (владелец 30.12: касса показывала со скидкой, а на кухню уходило по полной цене)
    const ch = JSON.parse(r.channels || '[]'); if (!(ch.includes(channel) || (channel === 'takeaway' && ch.includes('hall'))) || !wdOk(r, t)) continue;
    return Object.assign(r, { cats: JSON.parse(r.cats || '[]'), channels: ch });
  }
  return null;
}

async function openShiftOf(env, staffId) {
  return db(env).one('SELECT * FROM shifts WHERE staff_id = ? AND closed_at IS NULL ORDER BY id DESC LIMIT 1', staffId);
}

// Списание продуктов по рецептам (продажа или приготовленное, но отменённое)
// Свои заготовки (тесто, маринованная курица…): у ингредиента есть состав на 1000 единиц (г / мл / шт).
// Со склада списывается сырьё, сама заготовка на складе не числится; её цена считается из сырья.
async function partsMap(env) {
  const m = {}; for (const r of await db(env).all('SELECT parent_id, child_id, qty_per_1000 FROM ingredient_parts')) (m[r.parent_id] ||= []).push(r); return m;
}
function expandIng(parts, id, qty, out, depth = 0) {
  const ps = parts[id];
  if (!ps || !ps.length || depth > 4) { out[id] = (out[id] || 0) + qty; return out; }
  for (const p of ps) expandIng(parts, p.child_id, qty * p.qty_per_1000 / 1000, out, depth + 1);
  return out;
}
const q2 = (x) => Math.round(x * 100) / 100;
async function refreshComposite(env) {
  const D = db(env); const parts = await partsMap(env); const ids = Object.keys(parts); if (!ids.length) return;
  const cost = Object.fromEntries((await D.all('SELECT id, cost_per_1000_tetri FROM ingredients')).map((r) => [r.id, r.cost_per_1000_tetri]));
  const st = ids.map((id) => { const raw = expandIng(parts, id, 1000, {});
    return D.stmt('UPDATE ingredients SET cost_per_1000_tetri = ? WHERE id = ?', Math.round(Object.entries(raw).reduce((s, [k, q]) => s + q * (cost[k] || 0) / 1000, 0)), id); });
  await D.batch(st);
}
// ───── Добавки и «без …» в пицце ─────
// Только наши каналы (зал, вынос, наша доставка, сайт); Wolt/Glovo — нет. Убрать можно только то, что есть в рецепте (не тесто и не упаковку).
const MOD_CHANNELS = ['hall', 'takeaway', 'delivery', 'site'];
const RM_ONLY_CHANNELS = ['wolt', 'glovo', 'bolt']; // платформы: только «без …», платных добавок нет
const NO_REMOVE = /тест|dough|ცომ|коробк|box|ყუთ|пакет|bag|салфет/i;
const ingNm = (n) => { const p = String(n || '').split(' · ').map((x) => x.trim()); const ka = p.find((x) => /[\u10A0-\u10FF]/.test(x)); const ru = p.find((x) => !/[\u10A0-\u10FF]/.test(x)); const cl = (x) => String(x || '').replace(/\s*\(.*?\)\s*/g, ' ').trim(); return { ru: cl(ru || ka), ka: cl(ka || ru) }; };
// названия ингредиентов для гостей на сайте: склад хранит только ru/ka, английский берём отсюда; чоризо — «испанская», не «колбаса»
const ING_EN = { sesame: 'Sesame', champ: 'Champignons', tomato: 'Tomatoes', onion_red: 'Red onion', rucola: 'Arugula', dill: 'Dill', oregano: 'Oregano', pepper_blk: 'Black pepper', ketchup: 'Ketchup',
  pickles: 'Pickles', pineapple: 'Pineapple', jalapeno: 'Jalapeño', parmesan: 'Parmesan', cheddar: 'Cheddar', dorblu: 'Dor Blue', feta: 'Feta', mascarpone: 'Mascarpone', salmon_f: 'Salmon', beef_mince: 'Ground beef',
  ham_turkey: 'Turkey ham', bacon: 'Bacon', salami: 'Salami Milano', chorizo: 'Spanish chorizo', sauce_bbq: 'BBQ sauce', sauce_garlic: 'Garlic sauce', sauce_grill: 'Grill sauce', basil: 'Mint', mozz: 'Mozzarella',
  pepp: 'Pepperoni', olives: 'Green olives', olives_black: 'Black olives', sauce: 'Pizza sauce', sauce_ranch: 'Ranch sauce', cream_raw: 'Cream' };
const ING_FIX = { chorizo: { ru: 'Испанская чоризо', ka: 'ესპანური ჩორიზო' } };
const ingGuest = (id, name) => { const n = Object.assign(ingNm(name), ING_FIX[id] || {}); const en = ING_EN[id] || ING_EN[Object.keys(ING_EN).find((k) => id && id.indexOf(k) === 0)] || n.ru; return Object.assign(n, { en }); };
// своя настройка у каждой пиццы (таблица «Добавки и исключения»): какие добавки можно и что можно убрать
async function pmods(env, productId) { const r = await db(env).all('SELECT kind, ref FROM product_mods WHERE product_id = ? ORDER BY sort', productId).catch(() => []);
  return r.length ? { add: r.filter((x) => x.kind === 'add').map((x) => x.ref), rm: r.filter((x) => x.kind === 'rm').map((x) => x.ref) } : null; }
async function removables(env, productId) {
  const pm = await pmods(env, productId);
  if (pm) { const rec = await db(env).all('SELECT r.ingredient_id AS ing, r.qty AS g, i.name, i.unit FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id WHERE r.product_id = ?', productId);
    return pm.rm.map((id) => rec.find((x) => x.ing === id)).filter(Boolean).map((r) => Object.assign({ ing: r.ing, g: r.g }, ingNm(r.name))); }
  // убрать можно только то, что владелец отметил «можно убрать» (лук, грибы, халапеньо, маслины…): сыр, соус, тесто, пепперони — нельзя
  return (await db(env).all('SELECT r.ingredient_id AS ing, r.qty AS g, i.name, i.unit FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id WHERE r.product_id = ? AND COALESCE(i.removable, 0) = 1 ORDER BY r.qty DESC', productId))
    .filter((r) => !NO_REMOVE.test(r.name) && r.unit !== 'pcs').map((r) => Object.assign({ ing: r.ing, g: r.g }, ingNm(r.name)));
}
// проверяем и «замораживаем» выбор: граммы и цены сохраняются в заказе, чтобы история не менялась при правке добавок
async function buildMods(env, productId, channel, add, rm) {
  add = Array.isArray(add) ? add.slice(0, 10).map(String) : []; rm = Array.isArray(rm) ? rm.slice(0, 10).map(String) : [];
  if (!add.length && !rm.length) return null;
  const PLAT = channel === 'wolt' || channel === 'glovo'; // у Wolt/Glovo свои цены добавок — как в их приложениях
  if (RM_ONLY_CHANNELS.includes(channel) && !PLAT) { if (add.length) fail(400, 'no_mods', 'Для этой платформы — только «без …», платные добавки нельзя'); }
  else if (!PLAT && !MOD_CHANNELS.includes(channel)) fail(400, 'no_mods', 'Добавки и «без …» — только в зале, на вынос, доставке, на сайте и Wolt/Glovo («без …»)');
  const p = await db(env).one('SELECT category_id FROM products WHERE id = ?', productId); if (!p || p.category_id !== 'pizza') fail(400, 'no_mods', 'Добавки — только к пицце');
  const out = { add: [], rm: [] };
  if (add.length) { const all = Object.fromEntries((await db(env).all('SELECT * FROM addons WHERE active = 1')).map((a) => [a.id, a]));
    const pm = await pmods(env, productId);
    for (const id of add) { const a = all[id]; if (!a || (pm && !pm.add.includes(id))) fail(400, 'bad_addon', 'Эту добавку к этой пицце не делаем');
      const price = PLAT ? a['price_' + channel + '_tetri'] : a.price_tetri; if (price == null) fail(400, 'no_plat_price', `Цена добавки «${a.name_ru}» для ${channel === 'wolt' ? 'Wolt' : 'Glovo'} не задана — Админка → Меню → Добавки`);
      out.add.push({ id, ing: a.ingredient_id, g: a.grams, p: price, ru: a.name_ru, ka: a.name_ka, en: a.name_en }); } }
  if (rm.length) { const can = Object.fromEntries((await removables(env, productId)).map((r) => [r.ing, r]));
    for (const ing of new Set(rm)) { const r = can[ing]; if (!r) fail(400, 'bad_remove', 'Этого нет в рецепте пиццы'); out.rm.push({ ing, g: r.g, ru: r.ru, ka: r.ka }); } }
  return out;
}
const modsPrice = (m) => (m ? m.add.reduce((t, a) => t + a.p, 0) : 0);
const modsParse = (s) => { if (!s) return null; try { return typeof s === 'string' ? JSON.parse(s) : s; } catch (e) { return null; } };
const modsKey = (m) => (m ? JSON.stringify({ a: m.add.map((x) => x.id).sort(), r: m.rm.map((x) => x.ing).sort() }) : '');
async function modsCost(env, m) { m = modsParse(m); if (!m) return 0; let c = 0;
  const ids = [...m.add.map((a) => a.ing), ...m.rm.map((r) => r.ing)].filter(Boolean); if (!ids.length) return 0;
  const cost = Object.fromEntries((await db(env).all(`SELECT id, cost_per_1000_tetri FROM ingredients WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)).map((r) => [r.id, r.cost_per_1000_tetri]));
  for (const a of m.add) c += a.g * (cost[a.ing] || 0) / 1000; for (const r of m.rm) c -= r.g * (cost[r.ing] || 0) / 1000; return Math.round(c); }
async function recipeMoves(env, items, kind, orderId, staffId, approvedBy, reason) {
  const D = db(env); const stmts = []; const live = items.filter((it) => it.qty); if (!live.length) return stmts;
  const pids = [...new Set(live.map((it) => it.product_id))]; // рецепты всех позиций, цены продуктов и полуфабрикаты — одним заходом, одновременно
  const [parts, recAll, costRows] = await Promise.all([partsMap(env), D.all(`SELECT r.product_id, r.ingredient_id, r.qty FROM recipes r WHERE r.product_id IN (${pids.map(() => '?').join(',')})`, ...pids), D.all('SELECT id, cost_per_1000_tetri FROM ingredients')]);
  const cost = Object.fromEntries(costRows.map((r) => [r.id, r.cost_per_1000_tetri]));
  for (const it of items) {
    if (!it.qty) continue;
    let rec = recAll.filter((r) => r.product_id === it.product_id).map((r) => ({ ingredient_id: r.ingredient_id, qty: r.qty }));
    const md = modsParse(it.mods); // «без лука» — лук не списываем; добавка — списываем её граммы
    if (md) { const rmS = new Set(md.rm.map((r) => r.ing)); rec = rec.filter((r) => !rmS.has(r.ingredient_id)).concat(md.add.filter((a) => a.ing && a.g > 0).map((a) => ({ ingredient_id: a.ing, qty: a.g }))); }
    const raw = {}; for (const r of rec) expandIng(parts, r.ingredient_id, r.qty * it.qty, raw);
    for (const [ing, q] of Object.entries(raw)) {
      const used = q2(q); if (!used) continue;
      stmts.push(D.stmt('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, order_id, staff_id, approved_by, cost_tetri) VALUES (?,?,?,?,?,?,?,?)',
        ing, -used, kind, reason ?? null, orderId, staffId, approvedBy ?? null, Math.round(used * (cost[ing] || 0) / 1000)));
    }
  }
  return stmts;
}

// Упаковка: коробка для пиццы, стакан для кофе. Списывается при оплате; mode 'away' — только навынос/доставка/площадки, 'always' — и в зале
async function packMoves(env, o, staffId) {
  const D = db(env); const st = []; const extra = {};
  const ids = [...new Set(o.items.filter((i) => i.qty > 0).map((i) => i.product_id))]; if (!ids.length) return { st, extra };
  // у любой пиццы коробка списывается всегда — даже если в карточке новой пиццы её забыли указать
  const rows = await D.all(`SELECT p.id, p.pack_qty, CASE WHEN p.category_id = 'pizza' THEN 'always' ELSE p.pack_mode END AS pack_mode, i.id AS ing, i.cost_per_1000_tetri FROM products p
    JOIN ingredients i ON i.id = COALESCE(p.pack_ing, CASE WHEN p.category_id = 'pizza' THEN 'box' END)
    WHERE p.id IN (${ids.map(() => '?').join(',')})`, ...ids);
  const by = Object.fromEntries(rows.map((r) => [r.id, r]));
  for (const it of o.items) {
    const r = by[it.product_id]; if (!r || !it.qty) continue;
    // коробка для пиццы — всегда (зал, вынос, доставка, Wolt/Glovo); стакан/упаковка других товаров в зале — только если «always»
    if (r.pack_mode !== 'always' && o.channel === 'hall' && it.category_id !== 'pizza') continue;
    const used = (r.pack_qty || 1) * it.qty;
    st.push(D.stmt('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, order_id, staff_id, cost_tetri) VALUES (?,?,?,?,?,?,?)', r.ing, -used, 'sale', 'Упаковка', o.id, staffId, Math.round(used * r.cost_per_1000_tetri / 1000)));
    extra[it.id] = Math.round((r.pack_qty || 1) * r.cost_per_1000_tetri / 1000);
  }
  return { st, extra };
}

// ───────── маршруты ─────────
const routes = [];
const on = (method, pattern, perm, handler) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), perm, handler });

// Вход по PIN
on('POST', '/api/login', null, async ({ env, body, request }) => {
  const D = db(env); const device = String(body.device || 'unknown').slice(0, 64);
  const ip = clientIp(request);
  // защита от подбора PIN: лимит по устройству, по интернет-адресу и общий (название устройства можно подделать, адрес — нет)
  const fails = await D.one(`SELECT COUNT(*) AS n FROM login_attempts WHERE device = ? AND ok = 0 AND created_at > datetime('now','-10 minutes')`, device);
  const failsIp = await D.one(`SELECT COUNT(*) AS n FROM login_attempts WHERE ip = ? AND ok = 0 AND created_at > datetime('now','-10 minutes')`, ip);
  const failsAll = await D.one(`SELECT COUNT(*) AS n FROM login_attempts WHERE ok = 0 AND created_at > datetime('now','-10 minutes')`);
  if (fails.n >= MAX_FAILED_LOGINS || failsIp.n >= MAX_FAILED_IP) fail(429, 'locked', 'Слишком много неверных PIN. Подождите 10 минут или позовите менеджера');
  if (failsAll.n >= MAX_FAILED_ALL) fail(429, 'locked', 'Вход временно закрыт: слишком много неверных PIN. Подождите 10 минут');
  if (typeof body.pin !== 'string' && typeof body.pin !== 'number' || String(body.pin).length > 12) fail(400, 'bad_pin', 'Неверный PIN');
  const s = await findStaffByPin(env, String(body.pin));
  await D.run('INSERT INTO login_attempts (device, ok, ip) VALUES (?,?,?)', device, s ? 1 : 0, ip);
  if (!s && failsAll.n + 1 === MAX_FAILED_ALL) await notify(env, `⚠️ Похоже на подбор PIN: ${MAX_FAILED_ALL} неверных попыток за 10 минут. Вход закрыт на 10 минут. Последний адрес: ${ip}`);
  if (!s) {
    await audit(env, null, 'login.failed', 'device', device);
    if (fails.n + 1 >= MAX_FAILED_LOGINS) await notify(env, `Касса «${device}» заблокирована на 10 минут: ${MAX_FAILED_LOGINS} неверных PIN подряд`);
    fail(401, 'bad_pin', 'Неверный PIN');
  }
  const token = randomHex(32);
  const exp = new Date(Date.now() + SESSION_HOURS * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
  await D.run('INSERT INTO sessions (token, staff_id, device, expires_at) VALUES (?,?,?,?)', token, s.id, device, exp);
  await audit(env, s.id, 'login', 'device', device);
  return { token, staff: { id: s.id, name: s.name, role: s.role } };
});

// Меню для кассы с ценой выбранного канала
on('GET', '/api/menu', 'menu.read', async ({ env, url }) => {
  const channel = url.searchParams.get('channel') || 'hall';
  const rows = await db(env).all(`SELECT p.id, p.category_id, p.name_ru, p.name_ka, p.name_en, p.size, p.photo, p.in_stock, pr.price_tetri
    FROM products p JOIN channels c ON c.id = ? JOIN prices pr ON pr.product_id = p.id AND pr.price_list = c.price_list
    JOIN categories cat ON cat.id = p.category_id WHERE p.active = 1 AND cat.active = 1 AND cat.soon = 0 ORDER BY cat.sort, p.sort`, channel);
  if (['delivery', 'wolt', 'glovo', 'bolt'].includes(channel)) for (let i = rows.length - 1; i >= 0; i--) if (NO_DELIVERY_CATS.includes(rows[i].category_id)) rows.splice(i, 1);
  // акция программы: цена в кассе сразу со скидкой — кассир ничего не вводит
  const promo = await activePromo(env, channel);
  if (promo) for (const r of rows) if (promo.cats.includes(r.category_id) || promo.cats.includes(r.id)) { r.base_tetri = r.price_tetri; r.price_tetri = Math.round(r.price_tetri * (100 - promo.pct) / 100); r.promo_pct = promo.pct; }
  return rows;
});
on('GET', '/api/promo/now', 'menu.read', async ({ env, url }) => {
  const p = await activePromo(env, url.searchParams.get('channel') || 'hall'); if (!p) return { on: false };
  const names = await db(env).all(`SELECT id, name_ka, name_ru FROM products WHERE id IN (${p.cats.map(() => '?').join(',') || "''"})`, ...p.cats);
  const cats = await db(env).all(`SELECT id, name_ka, name_ru FROM categories WHERE id IN (${p.cats.map(() => '?').join(',') || "''"})`, ...p.cats);
  return { on: true, pct: p.pct, title_ka: p.title_ka, title_ru: p.title_ru, to: p.date_to, on_ka: [...cats, ...names].map((x) => x.name_ka || x.name_ru) };
});

// Публичное меню для сайта (цены зала/сайта)
on('GET', '/api/public/menu', null, async ({ env }) => db(env).all(`SELECT p.id, p.category_id, p.name_ka, p.name_en, p.name_ru, p.desc_ka, p.desc_en, p.desc_ru,
  p.size, p.photo, p.in_stock, pr.price_tetri FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.price_list = 'base' WHERE p.active = 1 ORDER BY CASE WHEN p.category_id = 'pizza' THEN pr.price_tetri END, p.sort`));

on('GET', '/api/public/catalog', null, async ({ env }) => ({
  combos: await publicCombos(env, { showPaused: true }), extras: await addonsInfo(env, false),
  categories: await db(env).all('SELECT id, sort, name_ka, name_en, name_ru, soon, age18 FROM categories c WHERE active = 1 AND (soon = 1 OR EXISTS (SELECT 1 FROM products p WHERE p.category_id = c.id AND p.active = 1)) ORDER BY sort'),
  products: await db(env).all(`SELECT p.id, p.category_id, p.name_ka, p.name_en, p.name_ru, p.desc_ka, p.desc_en, p.desc_ru, p.size, p.photo, p.in_stock, pr.price_tetri
    FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.price_list = 'base' JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.active = 1 ORDER BY c.sort, CASE WHEN p.category_id = 'pizza' THEN pr.price_tetri END, p.sort`)
}));

// Смены
on('POST', '/api/shifts/open', 'shift.open', async ({ env, me, body }) => {
  if (await openShiftOf(env, me.id)) fail(409, 'shift_open', 'Смена уже открыта');
  const cash = int(body.opening_cash_tetri ?? 0, 'opening_cash_tetri');
  const m = await db(env).run('INSERT INTO shifts (staff_id, opening_cash_tetri, is_test) VALUES (?,?,?)', me.id, cash, (await testMode(env)) ? 1 : 0);
  await audit(env, me.id, 'shift.open', 'shift', m.last_row_id, { opening_cash_tetri: cash });
  return { shift_id: m.last_row_id };
});

// Отчёт владельцу при закрытии смены — простыми словами: было утром → наличные за смену → расходы → должно быть → насчитал кассир → разница
async function shiftReport(env, sh, me, { counted, expected, diff, unfiscal }) {
  const g = (t) => (Math.round(t) / 100).toFixed(2).replace(/\.00$/, '') + ' ₾';
  const rows = await db(env).all(`SELECT p.method, p.total_tetri, p.card_tetri, o.channel, o.mode FROM payments p JOIN orders o ON o.id = p.order_id WHERE p.shift_id = ?`, sh.id);
  const moves = await db(env).all('SELECT amount_tetri, note, kind FROM cash_moves WHERE shift_id = ? ORDER BY id', sh.id);
  let cashAll = 0, cashN = 0, courier = 0, courierN = 0, card = 0, online = 0, wolt = 0, glovo = 0;
  for (const r of rows) {
    if (r.method === 'cash') { const c = r.total_tetri - (r.card_tetri || 0); cashAll += c; cashN++; card += r.card_tetri || 0; if (r.mode === 'delivery' && r.channel !== 'wolt' && r.channel !== 'glovo') { courier += c; courierN++; } }
    else if (r.method === 'card') card += r.total_tetri;
    else if (r.method === 'online') online += r.total_tetri;
    else if (r.method === 'platform') { if (r.channel === 'wolt') wolt += r.total_tetri; else if (r.channel === 'glovo') glovo += r.total_tetri; }
  }
  const outSum = moves.reduce((a, m) => a + m.amount_tetri, 0);
  const tz = (t) => { const d = new Date(String(t).replace(' ', 'T') + (String(t).endsWith('Z') ? '' : 'Z')); return isNaN(d) ? '' : new Date(d.getTime() + 4 * 3600e3).toISOString().slice(11, 16); };
  const L = [`🧾 СМЕНА ЗАКРЫТА`, `👤 Кассир: ${me.name} · ${tz(sh.opened_at)}–${tz(isoNow())}`, '',
    `💰 ВЫРУЧКА ЗА СМЕНУ: ${g(cashAll + card + online + wolt + glovo)}`, `• наличные: ${g(cashAll)} (${cashN} опл.)${courier ? ` — из них курьер (наша доставка): ${g(courier)}, ${courierN} зак.` : ''}`, `• карта (терминал): ${g(card)}`];
  if (online) L.push(`• онлайн на сайте: ${g(online)}`); if (wolt) L.push(`• Wolt: ${g(wolt)}`); if (glovo) L.push(`• Glovo: ${g(glovo)}`);
  L.push('', '💵 НАЛИЧНЫЕ В КАССЕ', `Было утром: ${g(sh.opening_cash_tetri)}`, `+ наличные за смену: ${g(cashAll)}`);
  if (moves.length) { L.push(`− взято из кассы (расходы, возвраты, забрали): ${g(outSum)}`); for (const m of moves.slice(0, 10)) L.push(`   · ${m.amount_tetri < 0 ? '+' + g(-m.amount_tetri) : g(m.amount_tetri)} — ${(CASH_KINDS[m.kind] || m.kind)}${m.note ? ': ' + String(m.note).replace(/ · расход №\d+$/, '').slice(0, 50) : ''}`); }
  else L.push('− взято из кассы: 0 (расходов в программу не вносили)');
  L.push(`= ДОЛЖНО БЫТЬ: ${g(expected)}`, `Кассир насчитал(а): ${g(counted)}`, '');
  if (Math.abs(diff) < 100) L.push(`✅ Касса сходится${diff ? ` (разница ${g(diff)})` : ''}`);
  else if (diff < 0) { L.push(`❗ НЕ ХВАТАЕТ: ${g(-diff)}`, `Спросите у ${me.name}, где деньги. Проверьте: расходы из кассы, которые не внесли в программу (вносит администратор: админка → Остаток кассы)${courier ? '; сдал ли курьер наличные за доставку' : ''}; не нажали ли «наличные» вместо «карта» (сверьте карту с отчётом терминала: в программе ${g(card)}).`); }
  else L.push(`⚠️ ЛИШНИЕ: ${g(diff)} — возможно, оплату наличными провели как «карта» или не пробили заказ. Сверьте с терминалом (в программе карта ${g(card)}).`);
  if (unfiscal) L.push('', `🧾 Оплат без фискального чека: ${unfiscal}`);
  return L.join('\n');
}
on('POST', '/api/shifts/close', 'shift.close', async ({ env, me, body }) => {
  const sh = await openShiftOf(env, me.id); if (!sh) fail(409, 'no_shift', 'Смена не открыта');
  const counted = int(body.counted_cash_tetri, 'counted_cash_tetri');
  const cash = await db(env).one(`SELECT COALESCE(SUM(total_tetri - card_tetri),0) AS s FROM payments WHERE shift_id = ? AND method = 'cash'`, sh.id);
  const out = await db(env).one('SELECT COALESCE(SUM(amount_tetri),0) AS s FROM cash_moves WHERE shift_id = ?', sh.id);
  const expected = sh.opening_cash_tetri + cash.s - out.s; const diff = counted - expected;
  await db(env).run('UPDATE shifts SET closed_at = ?, counted_cash_tetri = ?, expected_cash_tetri = ?, diff_tetri = ? WHERE id = ?', isoNow(), counted, expected, diff, sh.id);
  await audit(env, me.id, 'shift.close', 'shift', sh.id, { counted, expected, diff });
  const unfiscal = await db(env).one(`SELECT COUNT(*) AS n FROM payments p LEFT JOIN fiscal_receipts f ON f.order_id = p.order_id WHERE p.shift_id = ? AND p.method IN ('cash','card') AND f.order_id IS NULL`, sh.id);
  await notifyBoss(env, await shiftReport(env, sh, me, { counted, expected, diff, unfiscal: unfiscal.n }).catch(() => `Смена ${me.name} закрыта. Наличные по системе ${(expected / 100).toFixed(2)} ₾, насчитано ${(counted / 100).toFixed(2)} ₾, разница ${(diff / 100).toFixed(2)} ₾. Оплат без фискального чека: ${unfiscal.n}`));
  return { closed: true }; // кассиру — только факт закрытия, без цифр
});

// Заказы
on('POST', '/api/orders', 'order.create', async ({ env, me, body }) => {
  const channel = String(body.channel || 'hall');
  // быстрее для кассы: независимые проверки — одновременно, а не по очереди
  const [chRow, sh, S, isTest] = await Promise.all([db(env).one('SELECT id FROM channels WHERE id = ?', channel), openShiftOf(env, me.id), getSettings(env), testMode(env)]);
  if (!chRow) fail(400, 'bad_channel', 'Неизвестный канал');
  if (!sh) fail(409, 'no_shift', 'Сначала откройте смену');
  // номер заказа площадки не проверяем на повтор: у Wolt и Glovo номера повторяются (в другие дни и между площадками)
  const platBp = ['wolt', 'glovo'].includes(channel) ? Math.round((Number(S.delivery.aggDisc) || 0) * 100) : 0;
  const fee = channel === 'delivery' ? Math.max(0, int(body.delivery_fee_tetri ?? 0, 'delivery_fee_tetri')) : 0;
  // заказ по телефону на самовывоз ко времени: кухня начнёт заранее сама (как предзаказ с сайта)
  let wantAt = null; if (body.want_at && ['hall', 'takeaway'].includes(channel)) { const t = Date.parse(String(body.want_at)); if (!Number.isFinite(t) || t < Date.now() - 5 * 60e3 || t > Date.now() + 36 * 3600e3) fail(400, 'bad_time', 'Неверное время — выберите время в ближайшие сутки');
    wantAt = new Date(t).toISOString().slice(0, 19).replace('T', ' '); }
  const m = await db(env).run('INSERT INTO orders (channel, external_id, shift_id, created_by, customer_phone, customer_name, note, platform_disc_bp, delivery_fee_tetri, accepted_at, want_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    channel, body.external_id ?? null, sh.id, me.id, body.customer_phone ?? null, body.customer_name ? String(body.customer_name).slice(0, 60) : null, body.note ?? null, platBp, fee, isoNow(), wantAt);
  const id = m.last_row_id;
  try { // цены и добавки всех позиций считаем одновременно, позиции записываем одним пакетом
    const lines = await Promise.all((body.items || []).map(async (it) => { const qty = int(it.qty, 'qty'); if (qty < 1) fail(400, 'bad_qty', 'Количество от 1');
      const [price, md] = await Promise.all([priceFor(env, it.product_id, channel), buildMods(env, it.product_id, channel, it.add, it.rm)]); // цена — только из базы
      return db(env).stmt('INSERT INTO order_items (order_id, product_id, qty, unit_price_tetri, added_by, mods) VALUES (?,?,?,?,?,?)', id, it.product_id, qty, price + modsPrice(md), me.id, md ? JSON.stringify(md) : null); }));
    const st = [...(isTest ? [db(env).stmt('UPDATE orders SET is_test = 1 WHERE id = ?', id)] : []), ...lines]; if (st.length) await db(env).batch(st);
  } catch (e) { await db(env).run('DELETE FROM orders WHERE id = ? AND NOT EXISTS (SELECT 1 FROM order_items WHERE order_id = ?)', id, id).catch(() => {}); throw e; }
  await audit(env, me.id, 'order.create', 'order', id, { channel, external_id: body.external_id ?? null });
  if (body.platform_total_tetri != null && body.platform_total_tetri !== '') return setPlatTotal(env, me, id, body.platform_total_tetri);
  return loadOrder(env, id);
});
// Wolt/Glovo: кассир вводит сумму, по которой заказ прошёл в приложении (бывает, что у площадки скидки нет — тогда полная цена).
// Скидка площадки подбирается под эту сумму (только на пиццы, как и постоянная скидка); больше полной цены — нельзя.
async function setPlatTotal(env, me, id, raw) {
  const o = await loadOrder(env, id);
  if (!['wolt', 'glovo', 'bolt'].includes(o.channel)) fail(400, 'not_platform', 'Сумму площадки можно указать только для Wolt / Glovo');
  if (o.status === 'paid' || o.status === 'cancelled') fail(409, 'closed', 'Заказ уже закрыт');
  const target = Math.round(Number(raw)); if (!Number.isFinite(target) || target < 0) fail(400, 'bad_total', 'Укажите сумму');
  const sub = o.subtotal_tetri + (o.delivery_fee_tetri || 0);
  if (target > sub) fail(400, 'too_high', `Сумма больше полной цены заказа (${(sub / 100).toFixed(2)} ₾)`);
  const pz = o.items.reduce((s, i) => s + ((i.category_id ? i.category_id === 'pizza' : PIZZA_IDS.has(i.product_id)) ? i.qty * Math.max(0, i.unit_price_tetri - modsPrice(i.mods)) : 0), 0);
  const need = sub - target; let bp = 0;
  if (need > 0) { if (!pz) fail(400, 'no_pizza', 'Скидка площадки бывает только на пиццы — проверьте сумму');
    const b0 = Math.round(need * 10000 / pz); bp = [b0 - 1, b0, b0 + 1].filter((b) => b >= 0 && b <= 9000).sort((x, y) => Math.abs(Math.round(pz * x / 10000) - need) - Math.abs(Math.round(pz * y / 10000) - need))[0];
    if (bp == null) fail(400, 'too_low', 'Слишком маленькая сумма — проверьте'); }
  await db(env).run('UPDATE orders SET platform_disc_bp = ? WHERE id = ?', bp, id);
  await audit(env, me.id, 'order.platform_total', 'order', id, { target, bp, before: o.total_tetri });
  return loadOrder(env, id);
}
on('POST', '/api/orders/:id/platform-total', 'order.edit', async ({ env, me, params, body }) => setPlatTotal(env, me, int(params.id, 'id'), body.total_tetri));

// добавки/«без …» у позиции, которая ещё не ушла на кухню (одна позиция = одна пицца с этим выбором; qty больше 1 — выбор на все)
on('POST', '/api/orders/:id/items/:item/mods', 'order.edit', async ({ env, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const it = o.items.find((i) => i.id === int(params.item, 'item')); if (!it || it.qty < 1) fail(404, 'not_found', 'Нет такой позиции');
  if (it.sent) fail(409, 'sent', 'Позиция уже на кухне — менять нельзя');
  const base = await priceFor(env, it.product_id, o.channel); const md = await buildMods(env, it.product_id, o.channel, body.add, body.rm);
  await db(env).run('UPDATE order_items SET mods = ?, unit_price_tetri = ? WHERE id = ?', md ? JSON.stringify(md) : null, base + modsPrice(md), it.id);
  return loadOrder(env, o.id);
});
on('GET', '/api/orders/:id', 'order.create', async ({ env, params }) => loadOrder(env, int(params.id, 'id')));

on('POST', '/api/orders/:id/items', 'order.edit', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const qty = int(body.qty ?? 1, 'qty'); if (qty < 1) fail(400, 'bad_qty', 'Количество от 1');
  const price = await priceFor(env, body.product_id, o.channel);
  const md = await buildMods(env, body.product_id, o.channel, body.add, body.rm);
  const same = o.items.find((i) => i.product_id === body.product_id && !i.sent && !i.combo_n && modsKey(modsParse(i.mods)) === modsKey(md));
  if (same) await db(env).run('UPDATE order_items SET qty = qty + ? WHERE id = ?', qty, same.id);
  else await db(env).run('INSERT INTO order_items (order_id, product_id, qty, unit_price_tetri, added_by, mods) VALUES (?,?,?,?,?,?)', o.id, body.product_id, qty, price + modsPrice(md), me.id, md ? JSON.stringify(md) : null);
  await audit(env, me.id, 'order.add_item', 'order', o.id, { product_id: body.product_id, qty });
  return loadOrder(env, o.id);
});

// Уменьшить позицию. Если она уже на кухне — только с менеджером, и пицца уходит в списание.
on('POST', '/api/orders/:id/items/:itemId/decrease', 'order.edit', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const it = o.items.find((i) => i.id === int(params.itemId, 'itemId')); if (!it) fail(404, 'not_found', 'Позиция не найдена');
  if (it.combo_n) {
    // комбо убираем целиком: цена разложена по всем его позициям
    const group = o.items.filter((x) => x.combo_n === it.combo_n && x.qty > 0);
    let approver = null;
    if (group.some((x) => x.sent)) {
      approver = await requireApproval(env, me, body.approval_pin, 'Убрать комбо после кухни', o.id, { combo: it.combo_id });
      const moves = await recipeMoves(env, group.filter((x) => x.sent).map((x) => ({ product_id: x.product_id, qty: x.qty, mods: x.mods })), 'writeoff', o.id, me.id, approver.id, 'Комбо убрано из заказа после кухни');
      if (moves.length) await db(env).batch(moves);
    }
    await db(env).batch(group.map((x) => db(env).stmt('UPDATE order_items SET qty = 0 WHERE id = ?', x.id)));
    await audit(env, me.id, 'order.remove_combo', 'order', o.id, { combo: it.combo_id, approved_by: approver?.id ?? null });
    return loadOrder(env, o.id);
  }
  const qty = int(body.qty ?? 1, 'qty'); if (qty < 1 || qty > it.qty) fail(400, 'bad_qty', 'Неверное количество');
  let approver = null;
  if (it.sent) {
    approver = await requireApproval(env, me, body.approval_pin, 'Убрать позицию после кухни', o.id, { item: it.name_ru, qty });
    const moves = await recipeMoves(env, [{ product_id: it.product_id, qty, mods: it.mods }], 'writeoff', o.id, me.id, approver.id, 'Убрано из заказа после кухни');
    if (moves.length) await db(env).batch(moves);
    await notify(env, `${approver.id === me.id ? me.name : 'Менеджер'} разрешил убрать «${it.name_ru}» ×${qty} из заказа №${o.id} после кухни (кассир ${me.name})`);
  }
  await db(env).run('UPDATE order_items SET qty = qty - ? WHERE id = ?', qty, it.id);
  await audit(env, me.id, it.sent ? 'order.decrease_sent' : 'order.decrease', 'order', o.id, { item: it.name_ru, qty, approved_by: approver?.id ?? null });
  return loadOrder(env, o.id);
});

// заказ по телефону, когда заказ уже создан (напр. после «добавить / без»): имя, телефон, время и заметка — потом /send
on('POST', '/api/orders/:id/phone', 'order.send', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (!['hall', 'takeaway'].includes(o.channel)) fail(400, 'not_hall', 'Заказ по телефону — только для зала / навынос');
  let wantAt = null; if (body.want_at) { const t = Date.parse(String(body.want_at)); if (!Number.isFinite(t) || t < Date.now() - 5 * 60e3 || t > Date.now() + 36 * 3600e3) fail(400, 'bad_time', 'Неверное время — выберите время в ближайшие сутки');
    wantAt = new Date(t).toISOString().slice(0, 19).replace('T', ' '); }
  await db(env).run(`UPDATE orders SET channel = 'takeaway', customer_name = ?, customer_phone = ?, note = ?, want_at = ? WHERE id = ?`, body.customer_name ? String(body.customer_name).slice(0, 60) : null, body.customer_phone ? String(body.customer_phone).slice(0, 20) : null, body.note ? String(body.note).slice(0, 300) : null, wantAt, o.id);
  await audit(env, me.id, 'order.phone', 'order', o.id, { want_at: wantAt });
  return loadOrder(env, o.id);
});
on('POST', '/api/orders/:id/send', 'order.send', async ({ env, me, params }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (!o.items.some((i) => i.qty > 0)) fail(400, 'empty', 'Заказ пустой');
  await db(env).batch([
    db(env).stmt('UPDATE order_items SET sent = 1 WHERE order_id = ? AND qty > 0', o.id),
    db(env).stmt(`UPDATE orders SET status = 'sent', sent_at = COALESCE(sent_at, ?) WHERE id = ?`, isoNow(), o.id)
  ]);
  await audit(env, me.id, 'order.send', 'order', o.id);
  return loadOrder(env, o.id);
});

// Наша доставка: клиент платит курьеру (наличными или картой). Заказ сразу идёт на кухню,
// оплату кассир отмечает, когда курьер вернулся и сдал деньги / чек терминала.
on('POST', '/api/orders/:id/courier', 'order.send', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (o.channel !== 'delivery') fail(400, 'not_delivery', 'Оплата курьеру — только для нашей доставки');
  if (!o.items.some((i) => i.qty > 0)) fail(400, 'empty', 'Заказ пустой');
  const m = body.method === 'card' ? 'card' : 'cash';
  await db(env).batch([
    db(env).stmt('UPDATE order_items SET sent = 1 WHERE order_id = ? AND qty > 0', o.id),
    db(env).stmt(`UPDATE orders SET status = 'sent', sent_at = COALESCE(sent_at, ?), pay_on = ?, mode = 'delivery' WHERE id = ?`, isoNow(), m, o.id)]);
  await audit(env, me.id, 'order.courier', 'order', o.id, { pay_on: m });
  return loadOrder(env, o.id);
});
on('POST', '/api/orders/:id/discount', 'order.edit', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (me.role !== 'owner') fail(403, 'no_manual_discount', 'Ручные скидки в кассе отключены — скидки ставит программа (акции и комбо)');
  const bp = Math.round(Number(body.percent) * 100);
  if (!(bp >= 0 && bp <= MAX_DISCOUNT_BP)) fail(400, 'bad_discount', 'Скидка от 0 до 30%');
  const approver = await requireApproval(env, me, body.approval_pin, 'Скидка ' + body.percent + '%', o.id, { percent: body.percent });
  await db(env).run('UPDATE orders SET discount_bp = ?, discount_approved_by = ? WHERE id = ?', bp, approver.id, o.id);
  await audit(env, me.id, 'order.discount', 'order', o.id, { percent: body.percent, approved_by: approver.id });
  await notify(env, `Скидка ${body.percent}% на заказ №${o.id}. Кассир ${me.name}, разрешил ${approver.name}`);
  return loadOrder(env, o.id);
});

on('POST', '/api/orders/:id/cancel', 'order.edit', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const empty = !o.items.some((i) => i.qty > 0) && !(o.paid_tetri > 0) && o.pay_state !== 'paid'; // пустой заказ (0 ₾, ничего не пробито) — кассир убирает сам, без PIN и без уведомления
  // черновик: только набран на кассе — не оплачен, на кухню не ушёл, не с сайта (владелец 27.12): кассир очищает сам, без PIN и причины
  const draft = !empty && o.status === 'open' && o.channel !== 'site' && !o.items.some((i) => i.sent && i.qty > 0) && !(o.paid_tetri > 0) && !o.pay_state;
  const reason = String(body.reason || '').trim() || (empty ? 'Пустой заказ' : draft ? 'Очищен до отправки на кухню (не оплачен)' : ''); if (reason.length < 3) fail(400, 'no_reason', 'Укажите причину отмены');
  const incomingSite = o.channel === 'site' && !o.accepted_at;
  const approver = incomingSite || empty || draft ? me : await requireApproval(env, me, body.approval_pin, 'Отмена заказа', o.id, { reason });
  const cooked = o.items.filter((i) => i.sent && i.qty > 0);
  const moves = await recipeMoves(env, cooked, 'writeoff', o.id, me.id, approver.id, 'Отмена после кухни: ' + reason);
  moves.push(db(env).stmt(`UPDATE orders SET status = 'cancelled', cancelled_at = ?, cancel_reason = ?, cancel_approved_by = ? WHERE id = ?`, isoNow(), reason, approver.id, o.id));
  await db(env).batch(moves);
  await audit(env, me.id, 'order.cancel', 'order', o.id, { reason, approved_by: approver.id, total_tetri: o.total_tetri, cooked: cooked.length });
  if (o.pay_state === 'paid') { // оплачен онлайн — деньги клиенту возвращаем сразу
    const p = await db(env).one(`SELECT * FROM online_pays WHERE order_id = ? AND status = 'paid' ORDER BY id DESC LIMIT 1`, o.id);
    try { await payRefund(env, p, me.id, 'Отмена заказа: ' + reason); } catch (e) { await notify(env, `⚠️ Заказ №${o.id} отменён, но вернуть онлайн-оплату автоматически не получилось (${e.message}). Верните вручную: админка → Онлайн-оплата.`); }
  }
  if (!empty && !draft) await notify(env, `Отмена заказа №${o.id} на ${(o.total_tetri / 100).toFixed(2)} ₾. Причина: ${reason}. Кассир ${me.name}, разрешил ${approver.name}`);
  return { cancelled: true };
});

// Аннулировать ОПЛАЧЕННЫЙ заказ (клиент отказался, Wolt/Glovo отменили): только администратор или владелец, с причиной.
// Оплата не стирается (защита истории), заказ помечается аннулированным и уходит из выручки; наличные — возврат из кассы.
on('POST', '/api/orders/:id/void', 'order.edit', async ({ env, me, params, body }) => {
  if (me.role !== 'owner' && me.role !== 'manager') fail(403, 'boss_only', 'Аннулировать оплаченный заказ может только администратор или владелец');
  const id = int(params.id, 'id'); const D = db(env); const o = await loadOrder(env, id);
  const p = await D.one('SELECT * FROM payments WHERE order_id = ?', id); if (!p) fail(409, 'not_paid', 'Заказ ещё не оплачен — его можно просто отменить в кассе');
  if (await D.one('SELECT order_id FROM voids WHERE order_id = ?', id)) fail(409, 'already_void', 'Этот заказ уже аннулирован');
  const reason = String(body.reason || '').trim().slice(0, 300); if (reason.length < 3) fail(400, 'no_reason', 'Укажите причину');
  let mv = null;
  if (p.method === 'cash') { const now = await cashNow(env);
    mv = (await D.run('INSERT INTO cash_moves (kind, amount_tetri, staff_id, shift_id, note) VALUES (?,?,?,?,?)', 'refund', p.total_tetri - (p.card_tetri || 0), me.id, now.basis === 'open_shift' ? now.shift_id : null, 'Заказ №' + id + ': ' + reason)).last_row_id; }
  await D.run('INSERT INTO voids (order_id, reason, total_tetri, method, staff_id, cash_move_id) VALUES (?,?,?,?,?,?)', id, reason, p.total_tetri, p.method, me.id, mv);
  await D.run(`INSERT INTO order_stages (order_id, stage, staff_id) VALUES (?, 'ready', ?)`, id, me.id).catch(() => {}); // с экрана кухни убираем
  let bank = null;
  if (p.method === 'online') { const op = await D.one(`SELECT * FROM online_pays WHERE order_id = ? AND status = 'paid' ORDER BY id DESC LIMIT 1`, id);
    if (op) { try { await payRefund(env, op, me.id, 'Аннулирован заказ: ' + reason); bank = 'refunded'; } catch (e) { bank = 'failed'; await notify(env, `⚠️ Заказ №${id} аннулирован, но вернуть онлайн-оплату автоматически не получилось (${e.message}). Верните вручную в кабинете банка.`); } } }
  await audit(env, me.id, 'order.void', 'order', id, { reason, total_tetri: p.total_tetri, method: p.method, cash_move: mv });
  await notify(env, `🚫 Аннулирован оплаченный заказ №${id} на ${(p.total_tetri / 100).toFixed(2)} ₾ (${p.method === 'cash' ? 'наличные вернули из кассы' : p.method === 'card' ? 'карта — верните на терминале' : p.method === 'online' ? 'онлайн — возврат через банк' : 'Wolt/Glovo'}). Причина: ${reason}. ${me.name}`);
  return { ok: true, method: p.method, total_tetri: p.total_tetri, bank };
});
// Список заказов за день — для администратора (с аннулированием)
on('GET', '/api/day-orders', 'order.edit', async ({ env, me, url }) => {
  if (me.role !== 'owner' && me.role !== 'manager') fail(403, 'boss_only', 'Только администратор или владелец');
  const d = dateArg(url.searchParams.get('date') || tbDate(), 'дата'); const D = db(env);
  const rows = await D.all(`SELECT o.*, p.method AS pay_method, p.total_tetri AS paid_tetri, p.created_at AS pay_at, v.reason AS void_reason, v.created_at AS void_at, f.fiscal_number AS rno
    FROM orders o LEFT JOIN payments p ON p.order_id = o.id LEFT JOIN voids v ON v.order_id = o.id LEFT JOIN fiscal_receipts f ON f.order_id = o.id
    WHERE date(datetime(COALESCE(p.created_at, o.cancelled_at, o.created_at), ${TZ})) = ? AND (p.order_id IS NOT NULL OR o.status = 'cancelled') ORDER BY o.id DESC LIMIT 300`, d);
  if (!rows.length) return [];
  const items = await D.all(`SELECT oi.order_id, oi.product_id, oi.qty, oi.unit_price_tetri, pr.name_ru, pr.name_ka, pr.category_id FROM order_items oi JOIN products pr ON pr.id = oi.product_id WHERE oi.qty > 0 AND oi.order_id IN (${rows.map(() => '?').join(',')})`, ...rows.map((r) => r.id));
  return rows.map((o) => withTotals(Object.assign(o, { items: items.filter((i) => i.order_id === o.id) })));
});

// Оплата: всё одним пакетом — оплата, статус, списание по рецептам
on('POST', '/api/orders/:id/pay', 'order.pay', async ({ env, me, params, body, offAt }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (!o.items.some((i) => i.qty > 0)) fail(400, 'empty', 'Заказ пустой');
  const pre = o.pay_state === 'paid'; // клиент уже оплатил картой на сайте
  if (o.pay_state === 'pending') fail(409, 'pay_pending', 'Клиент ещё не оплатил онлайн');
  if (o.pay_state === 'refunded') fail(409, 'pay_refunded', 'Онлайн-оплата по этому заказу возвращена');
  if (pre) { const p = await db(env).one(`SELECT amount_tetri, bank FROM online_pays WHERE order_id = ? AND status = 'paid' ORDER BY id DESC LIMIT 1`, o.id);
    if (p && p.amount_tetri !== o.total_tetri) fail(409, 'pay_mismatch', `Сумма изменилась после онлайн-оплаты: оплачено ${(p.amount_tetri / 100).toFixed(2)} ₾, в заказе ${(o.total_tetri / 100).toFixed(2)} ₾. Верните состав заказа; доплату оформите отдельным заказом.`);
    body.method = 'online'; body.payer = 'ონლაინ · ' + (p && BANKS[p.bank] ? BANKS[p.bank].name : 'ბანკი'); }
  const method = String(body.method || '');
  const platform = ['wolt', 'glovo', 'bolt'].includes(o.channel);
  if (!['cash', 'card', 'platform', 'online'].includes(method)) fail(400, 'bad_method', 'Способ оплаты: cash, card, platform, online');
  if (method === 'platform' && !platform) fail(400, 'bad_method', 'Оплата через площадку — только для Wolt, Glovo, Bolt');
  const payer = String(body.payer || '').trim().slice(0, 120);
  if (method === 'online' && payer.length < 2) fail(400, 'no_payer', 'Укажите, кто платит переводом (компания или человек)');
  if (method === 'online' && !pre && ((await getSettings(env)).pay || {}).transfer !== true) fail(403, 'transfer_off', 'Оплата переводом от компаний выключена в настройках');
  if (o.meal) fail(409, 'meal', 'Это заказ для сотрудников/тест — он без оплаты');
  // часть наличными, часть картой: method = 'cash', card_tetri — сколько прошло через терминал
  const cardPart = method === 'cash' ? Math.round(Number(body.card_tetri) || 0) : 0;
  if (cardPart < 0 || cardPart >= o.total_tetri) fail(400, 'bad_split', 'Картой должно быть меньше всей суммы');
  // быстрее для кассы: всё, что только читается, — одновременно
  const [sh, ch, costs, pack, mcs, rmv] = await Promise.all([openShiftOf(env, me.id), db(env).one('SELECT commission_bp FROM channels WHERE id = ?', o.channel), unitCosts(env, o.items.map((i) => i.product_id)), packMoves(env, o, me.id),
    Promise.all(o.items.map((i) => modsCost(env, i.mods))), recipeMoves(env, o.items, 'sale', o.id, me.id, null, null)]);
  if (!sh) fail(409, 'no_shift', 'Сначала откройте смену');
  const commission = Math.round(o.total_tetri * ch.commission_bp / 10000);
  const stmts = [
    ...o.items.map((i, k) => db(env).stmt('UPDATE order_items SET unit_cost_tetri = ? WHERE id = ?', (costs[i.product_id] || 0) + (pack.extra[i.id] || 0) + mcs[k], i.id)),
    ...pack.st,
    db(env).stmt('INSERT INTO payments (order_id, method, subtotal_tetri, discount_tetri, total_tetri, commission_tetri, shift_id, staff_id, card_tetri, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
      o.id, method, o.subtotal_tetri, o.discount_tetri, o.total_tetri, commission, sh.id, me.id, cardPart, offAt || isoNow()),
    ...(o.auto_disc_bp ? [db(env).stmt('UPDATE orders SET discount_bp = ? WHERE id = ?', o.auto_disc_bp, o.id)] : []),
    ...(o.free_delivery ? [db(env).stmt('UPDATE orders SET delivery_fee_tetri = 0 WHERE id = ?', o.id)] : []), // бесплатная доставка от порога — фиксируем при оплате
    ...rmv,
    db(env).stmt('UPDATE order_items SET sent = 1 WHERE order_id = ?', o.id),
    ...(method === 'online' && !pre ? [db(env).stmt('INSERT INTO receivables (order_id, payer, payer_tin, amount_tetri) VALUES (?,?,?,?)', o.id, payer, String(body.payer_tin || '').slice(0, 20) || null, o.total_tetri)] : []),
    db(env).stmt(`UPDATE orders SET status = 'paid', paid_at = ?, sent_at = COALESCE(sent_at, ?), delivered_at = CASE WHEN channel = 'site' AND (COALESCE(mode, '') != 'delivery' OR out_at IS NOT NULL) THEN COALESCE(delivered_at, ?) ELSE delivered_at END WHERE id = ?`, offAt || isoNow(), offAt || isoNow(), offAt || isoNow(), o.id),
    // номер чека — сам, по порядку: каждый день с 101
    db(env).stmt(`INSERT OR IGNORE INTO fiscal_receipts (order_id, fiscal_number, staff_id) SELECT ?, CAST(COALESCE(MAX(CAST(fiscal_number AS INTEGER)), 100) + 1 AS TEXT), ? FROM fiscal_receipts
      WHERE date(datetime(created_at, '+4 hours')) = date(datetime('now', '+4 hours')) AND fiscal_number GLOB '[0-9]*'`, o.id, me.id)
  ];
  await db(env).batch(stmts);
  const rc = await db(env).one('SELECT fiscal_number FROM fiscal_receipts WHERE order_id = ?', o.id);
  await audit(env, me.id, 'order.pay', 'order', o.id, { method, total_tetri: o.total_tetri, card_tetri: cardPart || undefined, auto_disc_bp: o.auto_disc_bp || undefined, receipt: rc && rc.fiscal_number });
  return { paid: true, order_id: o.id, total_tetri: o.total_tetri, receipt_no: rc ? rc.fiscal_number : null, fiscal_required: false };
});

// Пицца для сотрудников / тестовая: без оплаты и без коробки, на кухню печатается, продукты списываются.
// Сотрудникам — не больше N пицц в день на всех (по умолчанию 2, меняется в настройках: meal.staffPerDay)
on('POST', '/api/orders/:id/meal', 'order.pay', async ({ env, me, params, body, offAt }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const kind = body.kind === 'staff' ? 'staff' : body.kind === 'test' ? 'test' : fail(400, 'bad_kind', 'kind: staff или test');
  if (o.channel !== 'hall' && o.channel !== 'takeaway') fail(400, 'bad_channel', 'Только из зала');
  const items = o.items.filter((i) => i.qty > 0); if (!items.length) fail(400, 'empty', 'Заказ пустой');
  if (kind === 'staff') {
    if (items.some((i) => i.category_id !== 'pizza')) fail(400, 'only_pizza', 'Сотрудникам — только пиццы');
    const lim = Number((((await getSettings(env)).meal) || {}).staffPerDay ?? 2);
    const used = (await db(env).one(`SELECT COALESCE(SUM(oi.qty),0) AS n FROM order_items oi JOIN orders x ON x.id = oi.order_id JOIN products p ON p.id = oi.product_id
      WHERE x.meal = 'staff' AND x.status = 'paid' AND p.category_id = 'pizza' AND date(datetime(x.paid_at, '+4 hours')) = date(datetime('now', '+4 hours'))`)).n;
    const want = items.reduce((t, i) => t + i.qty, 0);
    if (used + want > lim) fail(409, 'staff_limit', `Сотрудникам положено ${lim} пиццы в день. Сегодня уже: ${used}. Больше пробить нельзя.`);
  }
  const costs = await unitCosts(env, items.map((i) => i.product_id)); const now = offAt || isoNow();
  await db(env).batch([
    ...items.map((i) => db(env).stmt('UPDATE order_items SET unit_cost_tetri = ?, sent = 1 WHERE id = ?', costs[i.product_id] || 0, i.id)),
    ...(await recipeMoves(env, items, 'writeoff', o.id, me.id, null, kind === 'staff' ? 'Пицца сотрудникам' : 'Тестовая пицца')),
    db(env).stmt(`UPDATE orders SET meal = ?, status = 'paid', paid_at = ?, sent_at = COALESCE(sent_at, ?), delivered_at = ? WHERE id = ?`, kind, now, now, now, o.id)
  ]);
  const cost = items.reduce((t, i) => t + i.qty * (costs[i.product_id] || 0), 0);
  await audit(env, me.id, 'order.meal', 'order', o.id, { kind, cost_tetri: cost, items: items.map((i) => i.qty + '×' + i.product_id).join(', ') });
  return { ok: true, order_id: o.id, kind, cost_tetri: cost };
});
// Аналитика: все пиццы сотрудникам и тестовые — кто пробил, когда, себестоимость
on('GET', '/api/reports/meals', 'reports.view', async ({ env, url }) => {
  const from = url.searchParams.get('from') || '2000-01-01', to = url.searchParams.get('to') || '2100-01-01';
  const rows = await db(env).all(`SELECT o.id, o.meal, datetime(o.paid_at, '+4 hours') AS at, s.name AS staff_name, oi.qty, oi.unit_cost_tetri, oi.unit_price_tetri, p.name_ru, p.name_ka
    FROM orders o JOIN order_items oi ON oi.order_id = o.id AND oi.qty > 0 JOIN products p ON p.id = oi.product_id LEFT JOIN staff s ON s.id = o.created_by
    WHERE o.meal IS NOT NULL AND o.status = 'paid' AND date(datetime(o.paid_at, ${TZ})) BETWEEN ? AND ? ORDER BY o.paid_at DESC LIMIT 1000`, from, to);
  const tot = { staff: { n: 0, cost: 0, price: 0 }, test: { n: 0, cost: 0, price: 0 } };
  for (const r of rows) { const t = tot[r.meal]; if (t) { t.n += r.qty; t.cost += r.qty * r.unit_cost_tetri; t.price += r.qty * r.unit_price_tetri; } }
  return { rows, totals: tot, staffPerDay: Number((((await getSettings(env)).meal) || {}).staffPerDay ?? 2) };
});

// Ошибки в программе у кассира/админа: записываем (не больше 30 в час), владелец получает сообщение раз в 6 часов на одну и ту же ошибку
on('POST', '/api/client-error', null, async ({ env, body }) => {
  const D = db(env); const msg = String(body.msg || '').slice(0, 600); if (!msg) return { ok: true };
  const n = (await D.one(`SELECT COUNT(*) AS n FROM client_errors WHERE at > datetime('now', '-1 hour')`)).n; if (n >= 30) return { ok: true };
  const key = msg.split('\n')[0].slice(0, 160);
  const seen = await D.one(`SELECT 1 FROM client_errors WHERE key = ? AND at > datetime('now', '-6 hours')`, key);
  await D.run('INSERT INTO client_errors (key, msg, app, view, tab) VALUES (?,?,?,?,?)', key, msg, String(body.app || '').slice(0, 20), String(body.view || '').slice(0, 20), String(body.tab || '').slice(0, 30));
  await D.run(`DELETE FROM client_errors WHERE id NOT IN (SELECT id FROM client_errors ORDER BY id DESC LIMIT 300)`);
  if (/^Error: slow /.test(key) || /^slow /.test(key)) { // медленный ответ — не ошибка: пишем в журнал, владельцу — только если тормозит долго и часто
    const sl = await D.one(`SELECT COUNT(*) AS n FROM client_errors WHERE key LIKE '%slow %' AND at > datetime('now', '-15 minutes')`);
    const told = await D.one(`SELECT 1 FROM client_errors WHERE key = 'slow-alert' AND at > datetime('now', '-3 hours')`);
    if (sl.n >= 10 && !told) { await D.run(`INSERT INTO client_errors (key, msg) VALUES ('slow-alert', 'notified')`); await notify(env, `🐢 Программа отвечает медленно: ${sl.n} задержек за 15 минут. Проверьте интернет в пиццерии; если интернет в порядке — напишите разработчику.`).catch(() => {}); }
    return { ok: true }; }
  if (!seen) await notify(env, `⚠️ Ошибка в программе (${String(body.view || '')}${body.tab ? ' · ' + body.tab : ''}): ${key}`).catch(() => {});
  return { ok: true };
});

// ───── Работа без интернета ─────
// Касса без связи сохраняет продажи у себя (с номером cid). Когда интернет вернулся — присылает пачкой сюда.
// Повторная отправка той же продажи ничего не дублирует (таблица offline_sync). Время продажи — то, что было на кассе.
const callRoute = async (method, path, ctx) => { for (const r of routes) { if (r.method !== method) continue; const m = path.match(r.re); if (m) { if (r.perm && !can(ctx.me, r.perm)) fail(403, 'forbidden', 'Нет прав'); return r.handler(Object.assign({}, ctx, { params: m.groups || {} })); } } fail(404, 'not_found', 'Нет такого адреса'); };
on('POST', '/api/offline/sync', 'order.create', async ({ env, me, body, url, request }) => {
  const list = Array.isArray(body.sales) ? body.sales.slice(0, 25) : []; const out = [];
  for (const x of list) {
    const cid = String(x.cid || '').slice(0, 40); if (!/^[A-Za-z0-9-]{8,40}$/.test(cid)) { out.push({ cid, ok: false, error: 'bad_cid' }); continue; }
    try {
      const D = db(env); let row = await D.one('SELECT * FROM offline_sync WHERE cid = ?', cid);
      if (row && row.done) { out.push({ cid, ok: true, order_id: row.order_id, receipt_no: row.receipt_no, dup: true }); continue; }
      let at = String(x.at || '').replace('T', ' ').slice(0, 19); const t = Date.parse(at.replace(' ', 'T') + 'Z');
      if (!t || t > Date.now() + 5 * 60e3 || t < Date.now() - 3 * 864e5) at = isoNow(); // время кассы странное — берём текущее
      const ctx = { env, me, url, request, offAt: at };
      let oid = row && row.order_id;
      if (!oid) {
        const o = await callRoute('POST', '/api/orders', Object.assign({}, ctx, { body: { channel: x.channel, external_id: x.ext || null, delivery_fee_tetri: x.fee || 0, items: (x.items || []).slice(0, 60) } }));
        oid = o.id;
        await D.run('INSERT INTO offline_sync (cid, order_id, staff_id, at) VALUES (?,?,?,?) ON CONFLICT(cid) DO UPDATE SET order_id = excluded.order_id', cid, oid, me.id, at);
        await D.run('UPDATE orders SET created_at = ?, accepted_at = ?, note = ? WHERE id = ?', at, at, 'Без интернета · ' + String(x.local_no || ''), oid);
      }
      let rno = null;
      if (x.kind === 'meal') await callRoute('POST', `/api/orders/${oid}/meal`, Object.assign({}, ctx, { body: { kind: x.meal } }));
      else { const r = await callRoute('POST', `/api/orders/${oid}/pay`, Object.assign({}, ctx, { body: { method: x.method, card_tetri: x.card_tetri || 0 } })); rno = r.receipt_no; }
      // на кухне уже приготовили по бумажке/экрану кассы — повторно не печатаем и с экрана кухни убираем
      await D.batch([D.stmt('INSERT OR IGNORE INTO kitchen_prints (order_id) VALUES (?)', oid),
        D.stmt(`INSERT INTO order_stages (order_id, stage, staff_id) VALUES (?, 'ready', ?), (?, 'delivered', ?)`, oid, me.id, oid, me.id),
        D.stmt('UPDATE offline_sync SET done = 1, receipt_no = ? WHERE cid = ?', rno, cid)]);
      await audit(env, me.id, 'order.offline_sync', 'order', oid, { cid, at, local_no: x.local_no || null });
      out.push({ cid, ok: true, order_id: oid, receipt_no: rno });
    } catch (e) { out.push({ cid, ok: false, error: e.code || 'error', message: String(e.message || e).slice(0, 200) }); }
  }
  const bad = out.filter((r) => !r.ok); if (out.length) await notify(env, `📶 Касса снова на связи: загружено ${out.length - bad.length} продаж, сделанных без интернета${bad.length ? `. ⚠️ Не загрузились: ${bad.length} (${bad.map((b) => b.message || b.error).join('; ').slice(0, 300)})` : ''}`).catch(() => {});
  return { results: out };
});
on('GET', '/api/ping', null, async () => ({ ok: true, t: Date.now() }));

// ───── 🎯 Контроль: план месяца, сколько поваров нужно по часам, расход продуктов «рецепт vs факт» ─────
const planGet = async (env) => { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'plan_v'`).catch(() => null); try { return Object.assign({ months: {}, cook_cap: 15 }, r ? JSON.parse(r.value) : {}); } catch (e) { return { months: {}, cook_cap: 15 }; } };
on('PUT', '/api/plan', 'reports.view', async ({ env, me, body }) => {
  const p = await planGet(env); const mo = String(body.month || '').slice(0, 7);
  if (/^\d{4}-\d{2}$/.test(mo)) { const v = Math.max(0, Math.round(Number(body.goal_tetri) || 0)); if (v > 1e9) fail(400, 'too_big', 'Слишком большая сумма'); if (v) p.months[mo] = v; else delete p.months[mo]; }
  if (body.cook_cap != null) { const c = Math.round(Number(body.cook_cap)); if (!(c >= 3 && c <= 60)) fail(400, 'bad_cap', 'Пицц в час на одного повара: от 3 до 60'); p.cook_cap = c; }
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('plan_v', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(p));
  await audit(env, me.id, 'plan.set', 'settings', null, { month: mo || null, goal_tetri: body.goal_tetri ?? null, cook_cap: body.cook_cap ?? null });
  return p;
});
on('GET', '/api/reports/control', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; const from = dateArg(q.get('from'), 'с'); const to = dateArg(q.get('to'), 'по'); const D = db(env);
  const today = tbDate(); const mo = today.slice(0, 7); const plan = await planGet(env);
  const mStart = mo + '-01'; const md = monthDays(mo); const dayN = Number(today.slice(8, 10));
  const prevMo = addDays(mStart, -1).slice(0, 7); const prevSame = `${prevMo}-${String(Math.min(dayN, monthDays(prevMo))).padStart(2, '0')}`;
  const rev = async (a, b) => (await D.one(`SELECT COALESCE(SUM(p.total_tetri),0) AS s, COUNT(*) AS n FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0 AND ${DT('p.created_at')} BETWEEN ? AND ?`, a, b));
  const wk = addDays(today, -7), wkS = addDays(today, -6), pwS = addDays(today, -13);
  const [mtd, prevMtd, prevFull, td, lastWd, w1, w0, ly] = await Promise.all([rev(mStart, today), rev(prevMo + '-01', prevSame), rev(prevMo + '-01', `${prevMo}-${monthDays(prevMo)}`), rev(today, today), rev(wk, wk),
    rev(wkS, today), rev(pwS, addDays(today, -7)), rev(addDays(today, -364), addDays(today, -364))]);
  // сегодня неполный день: для честного сравнения берём тот же день неделю назад до этого же часа
  const hh = new Date(Date.now() + 4 * 3600e3).toISOString().slice(11, 16);
  const lastWdToNow = await D.one(`SELECT COALESCE(SUM(p.total_tetri),0) AS s, COUNT(*) AS n FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0 AND ${DT('p.created_at')} = ? AND strftime('%H:%M', datetime(p.created_at, '+4 hours')) <= ?`, wk, hh);
  const goal = plan.months[mo] || 0; const hNow = Number(hh.slice(0, 2)) + Number(hh.slice(3, 5)) / 60; const elapsed = dayN - 1 + Math.min(1, Math.max(0, (hNow - 11) / 12)); // работаем 11:00–23:00
  const pace = elapsed > 0.3 ? Math.round(mtd.s / elapsed * md) : 0;
  const left = Math.max(0, md - dayN + 1);
  // повара по часам: среднее число пицц в каждый час каждого дня недели за период
  // короткий период (день/неделя) — для честного среднего берём последние 8 недель
  let hf = from, ht = to > today ? today : to; if (Date.parse(ht) - Date.parse(hf) < 13 * 864e5) { hf = addDays(today, -55); ht = today; }
  const hrs = await D.all(`SELECT CAST(strftime('%w', datetime(p.created_at, '+4 hours')) AS INTEGER) AS wd, CAST(strftime('%H', datetime(p.created_at, '+4 hours')) AS INTEGER) AS h, SUM(oi.qty) AS pz, COUNT(DISTINCT ${DT('p.created_at')}) AS days
    FROM sales p JOIN orders o ON o.id = p.order_id JOIN order_items oi ON oi.order_id = o.id JOIN products pr ON pr.id = oi.product_id
    WHERE o.is_test = 0 AND pr.category_id = 'pizza' AND ${DT('p.created_at')} BETWEEN ? AND ? GROUP BY wd, h`, hf, ht);
  const wdCount = Array(7).fill(0); for (let d = hf; d <= ht; d = addDays(d, 1)) { wdCount[new Date(d + 'T12:00:00Z').getUTCDay()]++; if (wdCount.reduce((a, b) => a + b, 0) > 800) break; }
  const heat = hrs.map((r) => ({ wd: r.wd, h: r.h, avg: wdCount[r.wd] ? Math.round(r.pz / wdCount[r.wd] * 10) / 10 : 0, max: r.pz }));
  // продукты: рецепт vs факт по каждому ингредиенту
  const ing = await D.all(`SELECT i.id, i.name, i.unit, i.cost_per_1000_tetri AS c,
      COALESCE(SUM(CASE WHEN m.kind = 'receipt' THEN m.delta END),0) AS rec,
      COALESCE(-SUM(CASE WHEN m.kind = 'sale' THEN m.delta END),0) AS sold,
      COALESCE(-SUM(CASE WHEN m.kind = 'writeoff' AND o.meal IS NULL THEN m.delta END),0) AS waste,
      COALESCE(-SUM(CASE WHEN m.kind = 'writeoff' AND o.meal IS NOT NULL THEN m.delta END),0) AS meals,
      COALESCE(SUM(CASE WHEN m.kind = 'inventory' THEN m.delta END),0) AS inv,
      COALESCE(SUM(CASE WHEN m.kind = 'inventory' THEN m.cost_tetri END),0) AS inv_cost,
      COUNT(CASE WHEN m.kind = 'inventory' THEN 1 END) AS inv_n
    FROM ingredients i JOIN stock_moves m ON m.ingredient_id = i.id LEFT JOIN orders o ON o.id = m.order_id
    WHERE ${DT('m.created_at')} BETWEEN ? AND ? GROUP BY i.id HAVING sold > 0 OR waste > 0 OR inv != 0 OR rec > 0 ORDER BY inv_cost ASC, sold DESC LIMIT 200`, from, to);
  const lastInv = await D.one(`SELECT MAX(${DT('created_at')}) AS d FROM stock_moves WHERE kind = 'inventory'`);
  const items = ing.map((r) => ({ id: r.id, name: r.name, unit: r.unit, received: r.rec, by_recipe: r.sold, waste: r.waste, meals: r.meals, inventory: r.inv, inventory_cost_tetri: r.inv_cost, counted: r.inv_n > 0,
    variance_pct: r.sold && r.inv_n ? Math.round((-r.inv / r.sold) * 1000) / 10 : null, waste_cost_tetri: Math.round(r.waste * r.c / 1000) }));
  return { plan: { month: mo, goal_tetri: goal, mtd_tetri: mtd.s, mtd_orders: mtd.n, pace_tetri: pace, need_per_day_tetri: goal ? Math.max(0, Math.round((goal - mtd.s) / left)) : null, days_left: left, day: dayN, days_in_month: md,
      prev_same_tetri: prevMtd.s, prev_month_tetri: prevFull.s, cook_cap: plan.cook_cap },
    compare: { today_tetri: td.s, today_orders: td.n, last_week_same_tetri: lastWd.s, last_week_to_now_tetri: lastWdToNow.s, now: hh, week_tetri: w1.s, prev_week_tetri: w0.s, year_ago_tetri: ly.s, year_ago_date: addDays(today, -364) },
    heat, heat_from: hf, heat_to: ht, wd_days: wdCount, items, last_inventory: lastInv && lastInv.d };
});

// ───── Аналитика сайта (своя, без чужих сервисов и без личных данных) ─────
// Сайт присылает пачку событий: просмотр страницы, открыл пиццу, добавил, корзина, оформление, заказ.
const BOT_UA = /bot|crawl|spider|slurp|preview|headless|lighthouse|facebookexternalhit|whatsapp|telegram/i;
on('POST', '/api/public/ev', null, async ({ env, body, request }) => {
  if (BOT_UA.test(request.headers.get('user-agent') || '')) return { ok: true };
  const vid = String(body.vid || ''); if (!/^[a-z0-9]{10,24}$/.test(vid)) return { ok: true };
  const evs = (Array.isArray(body.evs) ? body.evs : []).slice(0, 40).filter((e) => Array.isArray(e) && /^(pv|view|add|cart|checkout|order)$/.test(e[0]));
  if (!evs.length) return { ok: true };
  const day = tbDate(); const h = Number(new Date(Date.now() + 4 * 3600e3).toISOString().slice(11, 13));
  const ref = String(body.ref || '').toLowerCase(), utm = String(body.utm || '').toLowerCase().replace(/[^a-z0-9_.-]/g, '').slice(0, 20);
  const UTM = { ig: 'instagram', insta: 'instagram', instagram: 'instagram', fb: 'facebook', facebook: 'facebook', tg: 'telegram', telegram: 'telegram', tt: 'tiktok', tiktok: 'tiktok', google: 'google', gmb: 'maps', maps: 'maps' };
  const src = (utm && (UTM[utm] || utm)) || (/google\./.test(ref) ? 'google' : /yandex\./.test(ref) ? 'yandex' : /bing\.|duckduckgo|yahoo/.test(ref) ? 'other_search' : /instagram/.test(ref) ? 'instagram' : /facebook|fb\./.test(ref) ? 'facebook' : /t\.me|telegram/.test(ref) ? 'telegram'
    : /tiktok/.test(ref) ? 'tiktok' : /wolt|glovo/.test(ref) ? 'delivery_apps' : /maps|goo\.gl/.test(ref) ? 'maps' : ref && !/pizzaroom\.ge/.test(ref) ? 'other_sites' : 'direct');
  const dev = body.dev === 'm' ? 'mobile' : body.dev === 't' ? 'tablet' : 'desktop'; const lang = ['ka', 'ru', 'en'].includes(body.lang) ? body.lang : 'other';
  const has = (k) => evs.some((e) => e[0] === k) ? 1 : 0; const pv = evs.filter((e) => e[0] === 'pv').length;
  const D = db(env); const cnt = {};
  for (const [k, key] of evs) if ((k === 'view' || k === 'add') && /^[a-z0-9_-]{1,40}$/.test(String(key || ''))) cnt[k + ':' + key] = (cnt[k + ':' + key] || 0) + 1;
  if (pv) cnt.pv = pv;
  await D.batch([
    D.stmt(`INSERT INTO site_vis (day, vid, src, dev, lang, is_new, h, pv, viewed, added, cart, checkout, ordered) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(day, vid) DO UPDATE SET pv = pv + excluded.pv, viewed = MAX(viewed, excluded.viewed), added = MAX(added, excluded.added), cart = MAX(cart, excluded.cart), checkout = MAX(checkout, excluded.checkout), ordered = MAX(ordered, excluded.ordered)`,
      day, vid, src, dev, lang, body.isNew ? 1 : 0, h, pv, has('view'), has('add'), has('cart'), has('checkout'), has('order')),
    ...Object.entries(cnt).slice(0, 30).map(([k, n]) => D.stmt('INSERT INTO site_daily (day, k, n) VALUES (?,?,?) ON CONFLICT(day, k) DO UPDATE SET n = n + excluded.n', day, k, n))]);
  return { ok: true };
});
on('GET', '/api/reports/site', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; const from = dateArg(q.get('from'), 'с'); const to = dateArg(q.get('to'), 'по'); const D = db(env);
  const [days, srcs, devs, langs, hours, funnel, cnt, ordersSite, ordItems, base, newC, top, compl] = await Promise.all([
    D.all(`SELECT day, COUNT(*) AS visitors, SUM(is_new) AS new_v, SUM(pv) AS pv, SUM(ordered) AS ordered FROM site_vis WHERE day BETWEEN ? AND ? GROUP BY day ORDER BY day`, from, to),
    D.all(`SELECT src AS k, COUNT(*) AS n, SUM(ordered) AS o FROM site_vis WHERE day BETWEEN ? AND ? GROUP BY src ORDER BY n DESC`, from, to),
    D.all(`SELECT dev AS k, COUNT(*) AS n, SUM(ordered) AS o FROM site_vis WHERE day BETWEEN ? AND ? GROUP BY dev ORDER BY n DESC`, from, to),
    D.all(`SELECT lang AS k, COUNT(*) AS n, SUM(ordered) AS o FROM site_vis WHERE day BETWEEN ? AND ? GROUP BY lang ORDER BY n DESC`, from, to),
    D.all(`SELECT h AS k, COUNT(*) AS n FROM site_vis WHERE day BETWEEN ? AND ? GROUP BY h ORDER BY h`, from, to),
    D.one(`SELECT COUNT(*) AS visitors, SUM(viewed) AS viewed, SUM(added) AS added, SUM(cart) AS cart, SUM(checkout) AS checkout, SUM(ordered) AS ordered, SUM(is_new) AS new_v, SUM(pv) AS pv FROM site_vis WHERE day BETWEEN ? AND ?`, from, to),
    D.all(`SELECT k, SUM(n) AS n FROM site_daily WHERE day BETWEEN ? AND ? AND (k LIKE 'view:%' OR k LIKE 'add:%') GROUP BY k`, from, to),
    D.one(`SELECT COUNT(*) AS n, COALESCE(SUM(p.total_tetri),0) AS s FROM orders o JOIN sales p ON p.order_id = o.id WHERE o.channel = 'site' AND COALESCE(o.is_test,0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ?`, from, to),
    D.all(`SELECT oi.product_id AS id, SUM(oi.qty) AS n FROM orders o JOIN sales p ON p.order_id = o.id JOIN order_items oi ON oi.order_id = o.id WHERE o.channel = 'site' AND COALESCE(o.is_test,0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ? GROUP BY oi.product_id`, from, to),
    // база гостей: все телефоны из оплаченных заказов (сайт, касса, телефон)
    D.one(`WITH g AS (SELECT substr(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '+', ''), -9) AS ph, COUNT(*) AS n FROM orders WHERE status = 'paid' AND COALESCE(is_test,0) = 0 AND meal IS NULL AND length(customer_phone) >= 9 GROUP BY ph)
      SELECT COUNT(*) AS total, SUM(CASE WHEN n >= ${GENIUS_AT} THEN 1 ELSE 0 END) AS genius, SUM(CASE WHEN n >= 2 THEN 1 ELSE 0 END) AS repeat FROM g`),
    D.one(`WITH f AS (SELECT substr(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '+', ''), -9) AS ph, MIN(paid_at) AS first FROM orders WHERE status = 'paid' AND COALESCE(is_test,0) = 0 AND meal IS NULL AND length(customer_phone) >= 9 GROUP BY ph)
      SELECT COUNT(*) AS n FROM f WHERE date(datetime(first, '+4 hours')) BETWEEN ? AND ?`, from, to),
    D.all(`WITH g AS (SELECT substr(replace(replace(replace(customer_phone, ' ', ''), '-', ''), '+', ''), -9) AS ph, COUNT(*) AS n, SUM(COALESCE((SELECT total_tetri FROM sales s WHERE s.order_id = orders.id), 0)) AS sum, MAX(id) AS last_id, MAX(paid_at) AS last_at
        FROM orders WHERE status = 'paid' AND COALESCE(is_test,0) = 0 AND meal IS NULL AND length(customer_phone) >= 9 GROUP BY ph)
      SELECT g.*, o.customer_name AS name, o.customer_phone AS phone FROM g JOIN orders o ON o.id = g.last_id ORDER BY g.n DESC, g.sum DESC LIMIT 30`),
    D.one(`SELECT COUNT(*) AS n FROM complaints WHERE date(datetime(at, '+4 hours')) BETWEEN ? AND ?`, from, to).catch(() => ({ n: 0 }))]);
  const names = Object.fromEntries((await D.all('SELECT id, name_ru, name_ka, category_id FROM products')).map((p) => [p.id, p]));
  const pm = {}; const P = (id) => (pm[id] = pm[id] || { id, name_ru: names[id] ? names[id].name_ru : id, name_ka: names[id] ? names[id].name_ka : id, cat: names[id] ? names[id].category_id : '', views: 0, adds: 0, ordered: 0 });
  for (const r of cnt) { const [k, id] = r.k.split(':'); P(id)[k === 'view' ? 'views' : 'adds'] += r.n; }
  for (const r of ordItems) if (names[r.id]) P(r.id).ordered += r.n;
  return { from, to, days, sources: srcs, devices: devs, langs, hours, funnel, products: Object.values(pm).sort((a, b) => b.views - a.views || b.ordered - a.ordered),
    site_orders: ordersSite, customers: Object.assign({}, base, { new_in_period: newC.n, genius_at: GENIUS_AT }), top_customers: top, complaints: compl.n };
});

// Касса напечатала фискальный чек через свой модуль и присылает номер
on('POST', '/api/orders/:id/fiscal', 'order.fiscal', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id'));
  if (o.status !== 'paid') fail(409, 'not_paid', 'Фискальный чек — только для оплаченного заказа');
  const num = String(body.fiscal_number || '').trim(); if (!num) fail(400, 'no_number', 'Нет номера фискального чека');
  if (await db(env).one('SELECT order_id FROM fiscal_receipts WHERE order_id = ?', o.id)) fail(409, 'exists', 'Фискальный чек уже записан');
  await db(env).run('INSERT INTO fiscal_receipts (order_id, fiscal_number, staff_id) VALUES (?,?,?)', o.id, num, me.id);
  await audit(env, me.id, 'order.fiscal', 'order', o.id, { fiscal_number: num });
  return { ok: true };
});

// Стоп-лист: кассир может только поставить в стоп, вернуть — менеджер
on('POST', '/api/products/:id/stock', 'product.stop', async ({ env, me, params, body }) => {
  const inStock = body.in_stock ? 1 : 0;
  if (inStock && !can(me, 'menu.edit')) fail(403, 'forbidden', 'Вернуть позицию в продажу может менеджер');
  await db(env).run(`UPDATE products SET in_stock = ?, stop_reason = ?, stop_at = ${inStock ? 'NULL' : "datetime('now')"} WHERE id = ?`, inStock, inStock ? null : 'manual', params.id);
  await audit(env, me.id, inStock ? 'product.resume' : 'product.stop', 'product', params.id);
  const p = await db(env).one('SELECT name_ru FROM products WHERE id = ?', params.id);
  if (p) await notify(env, inStock ? `▶ Снова в продаже: ${p.name_ru} (${me.name})` : `⏸ Временно не продаётся: ${p.name_ru} (${me.name}). На сайте — «Временно нет».`);
  return { ok: true };
});

// Цены
on('PUT', '/api/prices', 'prices.edit', async ({ env, me, body }) => {
  const price = int(body.price_tetri, 'price_tetri'); if (price < 0) fail(400, 'bad_price', 'Цена не может быть отрицательной');
  const old = await db(env).one('SELECT price_tetri FROM prices WHERE product_id = ? AND price_list = ?', body.product_id, body.price_list);
  await db(env).run(`INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?)
    ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`, body.product_id, body.price_list, price);
  await audit(env, me.id, 'price.change', 'product', body.product_id, { price_list: body.price_list, old: old?.price_tetri ?? null, new: price });
  await notify(env, `Цена изменена: ${body.product_id} (${body.price_list}) ${old ? (old.price_tetri / 100).toFixed(2) : '—'} → ${(price / 100).toFixed(2)} ₾, ${me.name}`);
  return { ok: true };
});

// Склад
on('GET', '/api/stock', 'stock.view', async ({ env }) => db(env).all('SELECT * FROM stock_levels ORDER BY name'));

// Приход по накладной: несколько строк, цена пересчитывается по средневзвешенной
// ───────── RS.ge: входящие накладные (ზედნადები) → приход на склад. Пароль сервисного пользователя вводит только владелец, наружу не отдаётся ─────────
const RS_URL = 'https://services.rs.ge/WayBillService/WayBillService.asmx';
const xmlEsc = (v) => String(v ?? '').replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);
const xmlDec = (v) => String(v ?? '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n))).replace(/&amp;/g, '&');
const xTag = (x, t) => { const m = new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>').exec(x || ''); return m ? xmlDec(m[1].trim()) : ''; };
const xAll = (x, t) => { const out = []; const re = new RegExp('<' + t + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + t + '>', 'g'); let m; while ((m = re.exec(x || ''))) out.push(m[1]); return out; };
async function rsCall(env, op, inner, cred) {
  const c = cred || (await secretGet(env, 'rsge')); if (!c || !c.su || !c.sp) fail(400, 'rs_not_set', 'RS.ge не подключён: владелец — Настройки → RS.ge');
  const body = `<?xml version="1.0" encoding="utf-8"?><soap:Envelope xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:soap="http://schemas.xmlsoap.org/soap/envelope/"><soap:Body><${op} xmlns="http://tempuri.org/"><su>${xmlEsc(c.su)}</su><sp>${xmlEsc(c.sp)}</sp>${inner || ''}</${op}></soap:Body></soap:Envelope>`;
  const ac = new AbortController(); const tm = setTimeout(() => ac.abort(), 25000);
  try { const r = await fetch(RS_URL, { method: 'POST', headers: { 'Content-Type': 'text/xml; charset=utf-8', SOAPAction: `"http://tempuri.org/${op}"` }, body, signal: ac.signal });
    const t = await r.text(); if (!r.ok) fail(502, 'rs_error', 'RS.ge ответил ошибкой (' + r.status + '): ' + (xTag(t, 'faultstring') || t.slice(0, 120))); return t; }
  catch (e) { if (e && e.status) throw e; fail(502, 'rs_unreachable', 'RS.ge сейчас не отвечает, попробуйте позже'); }
  finally { clearTimeout(tm); }
}
const rsUnitGuess = (name) => { const n = String(name || '').toLowerCase();
  if (/კილოგრ|კგ|kg|кг/.test(n)) return 'kg'; if (/მილილ|მლ|ml|мл/.test(n)) return 'ml'; if (/ლიტრ|lit|литр|^ლ$|^л$/.test(n)) return 'l'; if (/გრამ|gram|грам|^გ$|^г$/.test(n)) return 'g'; if (/ცალ|pcs|шт|piece/.test(n)) return 'pcs'; return ''; };
async function rsUnits(env) { const c = await db(env).one(`SELECT value FROM settings WHERE key = 'rs_units'`).catch(() => null); if (c) return JSON.parse(c.value);
  const t = await rsCall(env, 'get_waybill_units'); const u = {}; for (const w of xAll(t, 'WAYBILL_UNIT')) u[xTag(w, 'ID')] = xTag(w, 'NAME');
  if (Object.keys(u).length) await db(env).run(`INSERT INTO settings (key, value) VALUES ('rs_units', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(u)); return u; }
async function rsTables(env) { await db(env).batch([db(env).stmt('CREATE TABLE IF NOT EXISTS rs_map (tin TEXT NOT NULL, name TEXT NOT NULL, ingredient_id TEXT NOT NULL, unit TEXT, PRIMARY KEY (tin, name))'),
  db(env).stmt('CREATE TABLE IF NOT EXISTS rs_imports (waybill_id TEXT PRIMARY KEY, number TEXT, seller TEXT, at TEXT DEFAULT (datetime(\'now\')), staff_id INTEGER)')]).catch(() => {}); }
on('GET', '/api/rsge', 'stock.receipt', async ({ env }) => { const c = await secretGet(env, 'rsge'); return { configured: !!(c && c.su && c.sp), user: c && c.su ? String(c.su).slice(0, 2) + '***' + (String(c.su).includes(':') ? ':' + String(c.su).split(':').pop() : '') : '' }; });
on('PUT', '/api/rsge', 'settings.edit', async ({ env, me, body }) => { ownerOnly(me);
  if (body.off) { await secretSet(env, 'rsge', {}); await audit(env, me.id, 'rsge.off', 'settings', 'rsge'); return { configured: false }; }
  const su = String(body.su || '').trim(), sp = String(body.sp || ''); if (!su || !sp) fail(400, 'bad', 'Введите логин и пароль сервисного пользователя RS.ge');
  const t = await rsCall(env, 'chek_service_user', '', { su, sp }); if (!/<chek_service_userResult>\s*true\s*<\/chek_service_userResult>/i.test(t)) fail(400, 'rs_bad_login', 'RS.ge не принял логин/пароль сервисного пользователя');
  await secretSet(env, 'rsge', { su, sp }); await audit(env, me.id, 'rsge.on', 'settings', 'rsge'); await notify(env, `🔗 RS.ge подключён для загрузки накладных (${me.name})`);
  return { configured: true };
});
// список входящих накладных за период (по умолчанию — последние 30 дней)
on('GET', '/api/rsge/waybills', 'stock.receipt', async ({ env, url }) => { await rsTables(env);
  const d = (s, def) => /^\d{4}-\d{2}-\d{2}$/.test(s || '') ? s : def; const today = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
  const to = d(url.searchParams.get('to'), today); const from = d(url.searchParams.get('from'), new Date(Date.parse(to) - 30 * 864e5).toISOString().slice(0, 10));
  const nx = new Date(Date.parse(to) + 864e5).toISOString().slice(0, 10);
  const t = await rsCall(env, 'get_buyer_waybills', `<itypes></itypes><seller_tin></seller_tin><statuses>,1,2,</statuses><car_number></car_number><create_date_s>${from}T00:00:00</create_date_s><create_date_e>${nx}T00:00:00</create_date_e><driver_tin></driver_tin><waybill_number></waybill_number><s_user_ids></s_user_ids><comment></comment>`);
  const done = new Set((await db(env).all('SELECT waybill_id FROM rs_imports')).map((r) => String(r.waybill_id)));
  return xAll(t, 'WAYBILL').map((w) => ({ id: xTag(w, 'ID'), number: xTag(w, 'WAYBILL_NUMBER'), seller: xTag(w, 'SELLER_NAME'), tin: xTag(w, 'SELLER_TIN'), date: (xTag(w, 'ACTIVATE_DATE') || xTag(w, 'CREATE_DATE')).slice(0, 16).replace('T', ' '),
    amount: Number(xTag(w, 'FULL_AMOUNT')) || 0, status: Number(xTag(w, 'STATUS')), done: done.has(xTag(w, 'ID')) })).filter((w) => w.id && w.status !== -1 && w.status !== -2).sort((a, b) => (a.date < b.date ? 1 : -1));
});
// одна накладная: товары + подсказка, какой это наш продукт (запомнено с прошлого раза)
on('GET', '/api/rsge/waybills/:id', 'stock.receipt', async ({ env, params }) => { await rsTables(env);
  const id = String(params.id).replace(/\D/g, ''); if (!id) fail(400, 'bad', 'Нет номера');
  const t = await rsCall(env, 'get_waybill', `<waybill_id>${id}</waybill_id>`); const w = xTag(t, 'WAYBILL') || t;
  const units = await rsUnits(env).catch(() => ({})); const tin = xTag(w, 'SELLER_TIN') || xTag(w, 'SELLER_UN_ID');
  const maps = Object.fromEntries((await db(env).all('SELECT name, ingredient_id, unit FROM rs_map WHERE tin = ?', tin)).map((m) => [m.name, m]));
  const goods = xAll(xTag(w, 'GOODS_LIST') ? w : t, 'GOODS').map((g) => { const name = xTag(g, 'W_NAME'); const un = xTag(g, 'UNIT_TXT') || units[xTag(g, 'UNIT_ID')] || ''; const mp = maps[name.trim().toLowerCase()];
    return { name, qty: Number(xTag(g, 'QUANTITY')) || 0, unit_name: un, unit_guess: rsUnitGuess(un), price: Number(xTag(g, 'PRICE')) || 0, amount: Number(xTag(g, 'AMOUNT')) || 0, barcode: xTag(g, 'BAR_CODE'), ing: mp ? mp.ingredient_id : '', unit: mp ? mp.unit : '' }; });
  const done = await db(env).one('SELECT at FROM rs_imports WHERE waybill_id = ?', id);
  return { id, number: xTag(w, 'WAYBILL_NUMBER'), seller: xTag(w, 'SELLER_NAME'), tin, amount: Number(xTag(w, 'FULL_AMOUNT')) || 0, goods, done: !!done };
});
// после приёма на склад: отмечаем накладную принятой и запоминаем «их название → наш продукт»
on('POST', '/api/rsge/waybills/:id/done', 'stock.receipt', async ({ env, me, params, body }) => { await rsTables(env);
  const id = String(params.id).replace(/\D/g, ''); const tin = String(body.tin || '').slice(0, 20);
  const st = [db(env).stmt('INSERT OR IGNORE INTO rs_imports (waybill_id, number, seller, staff_id) VALUES (?,?,?,?)', id, String(body.number || '').slice(0, 40), String(body.seller || '').slice(0, 120), me.id)];
  for (const m of (body.maps || []).slice(0, 200)) if (m && m.name && m.ing) st.push(db(env).stmt('INSERT INTO rs_map (tin, name, ingredient_id, unit) VALUES (?,?,?,?) ON CONFLICT(tin, name) DO UPDATE SET ingredient_id = excluded.ingredient_id, unit = excluded.unit', tin, String(m.name).trim().toLowerCase().slice(0, 200), String(m.ing), String(m.unit || '')));
  await db(env).batch(st); return { ok: true };
});
on('GET', '/api/suppliers', 'stock.receipt', async ({ env }) => (await db(env).all('SELECT id, name, phone, items, products, vat, n, last_at FROM suppliers ORDER BY n DESC, name')).map((x) => Object.assign(x, { items: JSON.parse(x.items || '[]'), products: JSON.parse(x.products || '[]') })));
on('POST', '/api/stock/receipt', 'stock.receipt', async ({ env, me, body }) => {
  const lines = body.lines || [{ ingredient_id: body.ingredient_id, qty: body.qty, cost_per_1000_tetri: body.cost_per_1000_tetri }];
  if (!lines.length) fail(400, 'empty', 'Добавьте хотя бы одну строку');
  const supplier = String(body.supplier || '').trim().slice(0, 120) || null; const invoice = String(body.invoice || '').slice(0, 60) || null;
  const supPhone = String(body.supplier_phone || '').replace(/[^\d+ ]/g, '').trim().slice(0, 30) || null;
  const stmts = []; let total = 0; const out = [];
  for (const l of lines) {
    const qty = int(l.qty, 'qty'); if (qty <= 0) fail(400, 'bad_qty', 'Количество больше нуля');
    const ing = await db(env).one('SELECT s.qty, i.* FROM ingredients i JOIN stock_levels s ON s.id = i.id WHERE i.id = ?', l.ingredient_id);
    if (!ing) fail(404, 'not_found', 'Нет продукта ' + l.ingredient_id);
    const lineCost = l.total_tetri != null ? int(l.total_tetri, 'total_tetri') : Math.round(qty * int(l.cost_per_1000_tetri, 'cost_per_1000_tetri') / 1000);
    if (lineCost < 0) fail(400, 'bad_cost', 'Сумма не может быть отрицательной');
    const have = Math.max(0, ing.qty);
    const newCost = have + qty > 0 ? Math.round((have * ing.cost_per_1000_tetri / 1000 + lineCost) * 1000 / (have + qty)) : ing.cost_per_1000_tetri;
    stmts.push(db(env).stmt('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, staff_id, cost_tetri, vat, supplier, invoice) VALUES (?,?,?,?,?,?,?,?,?)', ing.id, qty, 'receipt', [supplier, invoice].filter(Boolean).join(' · ') || null, me.id, lineCost, l.vat === false || l.vat === 0 ? 0 : 1, supplier, invoice));
    stmts.push(db(env).stmt('UPDATE ingredients SET cost_per_1000_tetri = ? WHERE id = ?', newCost, ing.id));
    total += lineCost; out.push({ ingredient_id: ing.id, name: ing.name, qty, cost_tetri: lineCost, old_cost_per_1000: ing.cost_per_1000_tetri, new_cost_per_1000: newCost });
  }
  if (supplier) { // поставщики запоминаются сами: имя, телефон и что обычно привозит
    const old = (await db(env).all('SELECT * FROM suppliers').catch(() => [])).find((x) => x.name.toLowerCase().replace(/\s+/g, ' ') === supplier.toLowerCase().replace(/\s+/g, ' ')); // кириллица: сравниваем в JS
    const items = [...new Set([...out.map((x) => x.ingredient_id), ...(old ? JSON.parse(old.items || '[]') : [])])].slice(0, 30);
    stmts.push(old ? db(env).stmt(`UPDATE suppliers SET phone = COALESCE(?, phone), items = ?, last_at = datetime('now'), n = n + 1 WHERE id = ?`, supPhone, JSON.stringify(items), old.id)
      : db(env).stmt(`INSERT INTO suppliers (name, phone, items, last_at, n) VALUES (?,?,?,datetime('now'),1)`, supplier, supPhone, JSON.stringify(items))); }
  const payHow = ['debt', 'cash', 'bank', 'none'].includes(body.pay) ? body.pay : 'debt'; // приход в долг (консигнация) / оплачено сразу из кассы / по банку / не учитывать
  if (supplier && payHow === 'cash') { const now = await cashNow(env); if (total > now.tetri + 100) fail(400, 'too_much', `В кассе по программе только ${(now.tetri / 100).toFixed(2)} ₾ — оплатите по банку или в долг`); }
  await db(env).batch(stmts); await refreshComposite(env);
  await audit(env, me.id, 'stock.receipt', 'stock', invoice, { supplier, invoice, total_tetri: total, lines: out, pay: payHow });
  if (supplier && total > 0 && payHow !== 'none') { // долг поставщику: поставка + (если оплатили сразу) оплата
    const sid = await supId(env, supplier, { tin: String(body.supplier_tin || '').replace(/\D/g, '').slice(0, 11) || null, phone: supPhone });
    if (sid) { await db(env).run('INSERT INTO sup_docs (supplier_id, date, kind, amount_tetri, invoice, note, source, staff_id) VALUES (?,?,?,?,?,?,?,?)', sid, tbDate(), 'bill', total, invoice, out.length + ' поз.', 'receipt', me.id);
      if (payHow === 'cash' || payHow === 'bank') await supPay(env, me, sid, total, tbDate(), payHow, invoice ? 'накладная ' + invoice : 'при приходе', { invoice, source: 'receipt' }); } }
  // поставка пришла — блюда, остановленные из-за этого ингредиента, сами возвращаются в продажу
  let resumed = [];
  for (const l of lines) { const g = await db(env).one('SELECT out_of_stock FROM ingredients WHERE id = ?', l.ingredient_id); if (g && g.out_of_stock) resumed = resumed.concat((await setIngOut(env, me, l.ingredient_id, false)).resumed); }
  const jumps = out.filter((x) => x.old_cost_per_1000 > 0 && x.new_cost_per_1000 > x.old_cost_per_1000 * 1.15);
  if (jumps.length) await notify(env, 'Приход: цена выросла больше чем на 15%: ' + jumps.map((x) => x.name).join(', ') + ' (' + me.name + ')');
  return { ok: true, total_tetri: total, lines: out, resumed };
});

on('POST', '/api/stock/writeoff', 'order.edit', async ({ env, me, body }) => {
  const qty = int(body.qty, 'qty'); if (qty <= 0) fail(400, 'bad_qty', 'Количество больше нуля');
  const reason = String(body.reason || '').trim(); if (!reason) fail(400, 'no_reason', 'Укажите причину списания');
  const ing = await db(env).one('SELECT * FROM ingredients WHERE id = ?', body.ingredient_id); if (!ing) fail(404, 'not_found', 'Нет такого продукта');
  const approver = await requireApproval(env, me, body.approval_pin, 'Списание ' + ing.name, null, { qty, reason });
  const cost = Math.round(qty * ing.cost_per_1000_tetri / 1000);
  const parts = await partsMap(env);
  if (parts[ing.id]) {
    const raw = expandIng(parts, ing.id, qty, {}); const cs = Object.fromEntries((await db(env).all('SELECT id, cost_per_1000_tetri FROM ingredients')).map((r) => [r.id, r.cost_per_1000_tetri]));
    await db(env).batch(Object.entries(raw).filter(([, q]) => q2(q)).map(([k, q]) => db(env).stmt('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, staff_id, approved_by, cost_tetri) VALUES (?,?,?,?,?,?,?)', k, -q2(q), 'writeoff', reason + ' · ' + ing.name, me.id, approver.id, Math.round(q2(q) * (cs[k] || 0) / 1000))));
  } else await db(env).run('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, staff_id, approved_by, cost_tetri) VALUES (?,?,?,?,?,?,?)', ing.id, -qty, 'writeoff', reason, me.id, approver.id, cost);
  await audit(env, me.id, 'stock.writeoff', 'ingredient', ing.id, { qty, reason, cost_tetri: cost, approved_by: approver.id });
  return { ok: true, cost_tetri: cost };
});

// Инвентаризация: вводится факт, разница записывается движением и показывается в лари
on('POST', '/api/stock/inventory', 'stock.inventory', async ({ env, me, body }) => {
  const result = []; const stmts = [];
  for (const c of body.counts || []) {
    const lvl = await db(env).one('SELECT s.qty, i.cost_per_1000_tetri, i.name FROM stock_levels s JOIN ingredients i ON i.id = s.id WHERE s.id = ?', c.ingredient_id);
    if (!lvl) fail(404, 'not_found', 'Нет продукта ' + c.ingredient_id);
    const actual = int(c.actual, 'actual'); const delta = actual - lvl.qty;
    const cost = Math.round(delta * lvl.cost_per_1000_tetri / 1000);
    if (delta) stmts.push(db(env).stmt('INSERT INTO stock_moves (ingredient_id, delta, kind, reason, staff_id, cost_tetri) VALUES (?,?,?,?,?,?)', c.ingredient_id, delta, 'inventory', 'Инвентаризация', me.id, cost));
    result.push({ ingredient_id: c.ingredient_id, name: lvl.name, expected: lvl.qty, actual, delta, cost_tetri: cost });
  }
  if (stmts.length) await db(env).batch(stmts);
  await audit(env, me.id, 'stock.inventory', 'stock', null, { result });
  const loss = result.filter((r) => r.delta < 0).reduce((s, r) => s - r.cost_tetri, 0);
  if (loss > 0) await notify(env, `Инвентаризация: недостача на ${(loss / 100).toFixed(2)} ₾`);
  return { result, shortage_tetri: loss };
});

// Отчёты (время — Тбилиси, UTC+4)
on('GET', '/api/reports/sales', 'reports.view', async ({ env, url }) => {
  const group = url.searchParams.get('group') || 'day';
  const fmt = { day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' }[group]; if (!fmt) fail(400, 'bad_group', 'group: day, month, year');
  const from = url.searchParams.get('from') || '2000-01-01'; const to = url.searchParams.get('to') || '2100-01-01';
  return db(env).all(`SELECT strftime('${fmt}', datetime(p.created_at, '+4 hours')) AS period, o.channel,
      COUNT(*) AS orders, SUM(p.total_tetri) AS gross_tetri, SUM(p.commission_tetri) AS commission_tetri,
      SUM(p.total_tetri - p.commission_tetri) AS net_tetri, SUM(p.discount_tetri) AS discount_tetri
    FROM sales p JOIN orders o ON o.id = p.order_id
    WHERE date(datetime(p.created_at, '+4 hours')) BETWEEN ? AND ?
    GROUP BY period, o.channel ORDER BY period`, from, to);
});

// Сводка по кассирам: отмены, скидки, расхождения смен
on('GET', '/api/reports/staff', 'reports.view', async ({ env }) => db(env).all(`SELECT s.id, s.name,
    (SELECT COUNT(*) FROM approvals a WHERE a.requested_by = s.id AND a.action LIKE 'Отмена%') AS cancels,
    (SELECT COUNT(*) FROM approvals a WHERE a.requested_by = s.id AND a.action LIKE 'Скидка%') AS discounts,
    (SELECT COUNT(*) FROM audit_log l WHERE l.staff_id = s.id AND l.action = 'approval.failed') AS failed_approvals,
    (SELECT COALESCE(SUM(diff_tetri),0) FROM shifts sh WHERE sh.staff_id = s.id AND sh.closed_at IS NOT NULL) AS cash_diff_tetri
  FROM staff s WHERE s.role = 'cashier' ORDER BY s.name`));

// ───────── Настройки (доставка, комиссии, контакты, акция) ─────────
const DEFAULT_SETTINGS = {
  delivery: { zones: [{ id: 'city', fee: 7, ru: 'Батуми', en: 'Batumi', ka: 'ბათუმი' }, { id: 'airport', fee: 10, ru: 'Район аэропорта', en: 'Airport area', ka: 'აეროპორტის რაიონი' }], tmin: 35, tmax: 40, aggDisc: 20 },
  combo: { minMargin: 50, on: true },
  pay: { poolPct: 1 },
  fees: { flitt: 1.8, flittFx: 2.5, terminal: 1.5 }, // комиссии банка: Flitt (грузинские / иностранные карты), терминал TBC; по выписке банка считаем точный %
  tax: { income: 20, pensionEmp: 2, pensionEr: 0, pensionDeductible: true, vatPayer: true, vat: 18, profitTax: 15 },
  info: { phone: '+995514888800', wa: '995514888800', open: '11:00', close: '23:00', lat: 41.64318, lng: 41.61974 },
  special: { days: { '2026-12-31': { open: '11:00', close: '19:00' } } }, // праздничные часы: { 'ГГГГ-ММ-ДД': { open, close } }
  promo: { on: false, pct: 10, title_ru: '', title_en: '', title_ka: '', from: '', to: '' },
  company: { name_ka: 'შპს პიცარუმი', name_ru: 'ООО «Пиццарум»', name_en: 'LTD Pizzaroom', tin: '445521016', addr_ka: 'ქ. ბათუმი, ზურაბ გორგილაძის ქ. 88', addr_ru: 'г. Батуми, ул. Зураба Горгиладзе, 88', addr_en: '88 Zurab Gorgiladze St, Batumi', phone: '', email: '', updated: '' }
};
// Особые дни (праздники): свои часы работы. Сайт, заказ ко времени и доставка берут часы отсюда, в настройки не пишем.
function hoursOn(S, day = tbDate()) {
  const x = ((S.special || {}).days || {})[day]; if (x && x.open && x.close) return { open: x.open, close: x.close, special: true };
  return { open: (S.info && S.info.open) || '11:00', close: (S.info && S.info.close) || '23:00' };
}
// Подпись для сайта за 3 дня до особого дня и в сам день: «31.12 — до 19:00»
function hoursNote(S) {
  const days = (S.special || {}).days || {}; const t = tbDate(); const d = Object.keys(days).sort().find((k) => k >= t && (Date.parse(k) - Date.parse(t)) <= 3 * 864e5); if (!d) return null;
  const x = days[d], dd = d.slice(8, 10) + '.' + d.slice(5, 7);
  return { day: d, ru: `${dd} работаем ${x.open}–${x.close}`, en: `${dd}: open ${x.open}–${x.close}`, ka: `${dd} ვმუშაობთ ${x.open}–${x.close}` };
}
// Сайт закрыт (владелец): { on, since, reason?: 'holiday', until?: ISO } — после until заказы снова принимаются сами
async function siteClosed(env) {
  const tc = await db(env).one(`SELECT value FROM settings WHERE key = 'site_closed'`).catch(() => null); let c = null; try { c = tc ? JSON.parse(tc.value) : null; } catch (e) {}
  if (!c || !c.on) return null; if (c.until && Date.now() >= Date.parse(c.until)) return null; return c;
}
async function getSettings(env) {
  const rows = await db(env).all('SELECT key, value FROM settings');
  const S = JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
  for (const r of rows) { try { S[r.key] = Object.assign({}, S[r.key] || {}, JSON.parse(r.value)); } catch (e) {} }
  FREE_FROM.v = Math.round((Number((S.delivery || {}).freeFrom) || 0) * 100); FREE_FROM.at = Date.now();
  return S;
}
on('GET', '/api/settings', 'menu.read', async ({ env }) => {
  const S = await getSettings(env);
  S.channels = await db(env).all('SELECT * FROM channels');
  return S;
});
on('PUT', '/api/settings', 'settings.edit', async ({ env, me, body }) => {
  const allowed = ['delivery', 'info', 'promo', 'combo', 'tax', 'pay', 'company', 'site', 'fees', 'special'];
  // раздел «Настройки» (доставка, часы, реквизиты, комиссии, способы оплаты) — только владелец; администратору — налоги в «Прибыли», фонд бонусов в «Зарплатах», акции и комбо
  if (me.role !== 'owner') { const own = Object.keys(body).filter((k) => !['tax', 'promo', 'combo', 'pay'].includes(k) || (k === 'pay' && Object.keys(body.pay || {}).some((x) => x !== 'poolPct')));
    if (own.length) fail(403, 'owner_only', 'Настройки меняет только владелец'); }
  for (const k of Object.keys(body)) {
    if (k === 'commissions') {
      for (const [ch, bp] of Object.entries(body.commissions || {})) {
        if (!['wolt', 'glovo', 'bolt'].includes(ch)) continue;
        const v = int(bp, 'commission'); if (v < 0 || v > 6000) fail(400, 'bad_commission', 'Комиссия от 0 до 60%');
        await db(env).run('UPDATE channels SET commission_bp = ? WHERE id = ?', v, ch);
      }
      continue;
    }
    if (!allowed.includes(k)) continue;
    if (k === 'site') body.site = { ny: body.site && body.site.ny !== false };
    if (k === 'special') { const d0 = (body.special && body.special.days) || {}; const days = {}; const hm = /^([01]\d|2[0-3]):[0-5]\d$/;
      for (const [d, x] of Object.entries(d0)) { if (!/^\d{4}-\d{2}-\d{2}$/.test(d) || !x || !hm.test(x.open) || !hm.test(x.close)) fail(400, 'bad_special', 'Праздничные часы: дата ГГГГ-ММ-ДД и время ЧЧ:ММ'); days[d] = { open: x.open, close: x.close }; }
      body.special = { days }; }
    if (k === 'delivery' && body.delivery && body.delivery.freeFrom != null) { const v = Number(body.delivery.freeFrom); if (!(v >= 0 && v <= 1000)) fail(400, 'bad_free', 'Бесплатная доставка: сумма от 0 до 1000 ₾'); body.delivery.freeFrom = Math.round(v); }
    if (k === 'fees') { const f0 = body.fees || {}; const f = {}; for (const x of ['flitt', 'flittFx', 'terminal']) { const v = Number(f0[x]); if (!(v >= 0 && v <= 10)) fail(400, 'bad_fee', 'Комиссия банка от 0 до 10%'); f[x] = Math.round(v * 100) / 100; } body.fees = f; }
    if (k === 'company') { // реквизиты компании — для страниц условий и для банка
      const c0 = body.company || {}; const c = {};
      for (const f of ['name_ka', 'name_ru', 'name_en', 'addr_ka', 'addr_ru', 'addr_en', 'phone', 'email']) c[f] = String(c0[f] || '').trim().slice(0, 160);
      c.tin = String(c0.tin || '').replace(/\D/g, ''); if (c.tin && !/^\d{9,11}$/.test(c.tin)) fail(400, 'bad_tin', 'ID компании — 9 цифр (у физлица 11)');
      if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) fail(400, 'bad_email', 'Проверьте эл. почту');
      c.updated = isoNow().slice(0, 10); body.company = c;
    }
    await db(env).run('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', k, JSON.stringify(body[k]));
  }
  await audit(env, me.id, 'settings.change', 'settings', Object.keys(body).join(','), body);
  return getSettings(env);
});
// «Временно закрыто» (поломка печи и т.п.): сайт показывает извинение, заказы не принимаются, пока владелец не откроет
on('GET', '/api/site/closed', 'settings.edit', async ({ env }) => { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'site_closed'`); try { return r ? JSON.parse(r.value) : { on: false }; } catch (e) { return { on: false }; } });
on('POST', '/api/site/closed', 'settings.edit', async ({ env, me, body }) => {
  if (!['owner', 'admin', 'manager'].includes(me.role)) fail(403, 'forbidden', 'Только владелец или администратор');
  const v = { on: !!body.on, since: body.on ? new Date().toISOString() : null };
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('site_closed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(v));
  await audit(env, me.id, body.on ? 'site.closed' : 'site.reopened', 'settings', 'site_closed', v);
  await notify(env, body.on ? `⛔ Сайт: пиццерия временно закрыта (${me.name}). Заказы с сайта не принимаются.` : `✅ Сайт снова принимает заказы (${me.name}).`);
  return v;
});
on('GET', '/api/public/settings', null, async ({ env }) => {
  const S = await getSettings(env); const p = await activePromo(env, 'site');
  const ap = await db(env).one(`SELECT value FROM settings WHERE key = 'site_apps'`);
  const gw = await payGw(env); const co = S.company || {};
  const closed = await siteClosed(env);
  return { closed, season: { ny: !(S.site && S.site.ny === false) }, online: { on: !!gw.on && gwReady(gw), bank: gw.on ? gw.bank : null, embed: !!(gw.on && gw.bank === 'flitt' && gw.embed) }, company: { name_ka: co.name_ka, name_ru: co.name_ru, name_en: co.name_en, tin: co.tin, addr_ka: co.addr_ka, addr_ru: co.addr_ru, addr_en: co.addr_en, phone: co.phone || (S.info && S.info.phone) || '', email: co.email || '' }, apps: ap ? ap.value === '1' : false, dpause: dpauseNow(S), delivery: S.delivery, info: Object.assign({}, S.info, hoursOn(S), { note: hoursNote(S), reg_open: (S.info && S.info.open) || '11:00', reg_close: (S.info && S.info.close) || '23:00' }), branch: S.branch, promo: p ? { on: true, id: p.id, pct: p.pct, cats: p.cats, from: p.date_from, to: p.date_to, title_ru: p.title_ru, title_ka: p.title_ka, title_en: p.title_en, banner: !!p.banner } : { on: false } };
});

// ссылки на приложение на сайте (приложение принимает только доставку — когда её нет, ссылки прячем)
on('POST', '/api/site/apps', 'settings.edit', async ({ env, me, body }) => {
  ownerOnly(me);
  const on = body.on ? '1' : '0';
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('site_apps', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, on);
  await audit(env, me.id, on === '1' ? 'site.apps.on' : 'site.apps.off', 'settings', 'site_apps'); return { apps: on === '1' };
});

// ───────── Акции по расписанию ─────────
on('GET', '/api/promos', 'settings.edit', async ({ env }) => (await db(env).all('SELECT * FROM promos ORDER BY date_from DESC LIMIT 200')).map((r) => Object.assign(r, { cats: JSON.parse(r.cats || '[]'), channels: JSON.parse(r.channels || '[]'), wdays: r.wdays ? JSON.parse(r.wdays) : [] })));
on('POST', '/api/promos', 'settings.edit', async ({ env, me, body }) => {
  const pct = int(body.pct, 'pct'); if (pct < 1 || pct > 50) fail(400, 'bad_pct', 'Скидка от 1 до 50%');
  const from = String(body.date_from || ''), to = String(body.date_to || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(from) || !/^\d{4}-\d{2}-\d{2}$/.test(to) || to < from) fail(400, 'bad_dates', 'Проверьте даты акции');
  const cats = (body.cats || []).map(String); if (!cats.length) fail(400, 'no_cats', 'Выберите разделы, на которые действует скидка');
  const chans = (body.channels || ['site']).filter((c) => ['site', 'hall', 'takeaway', 'delivery'].includes(c)); if (!chans.length) fail(400, 'no_channels', 'Выберите, где действует акция');
  const title_ru = String(body.title_ru || '').trim(); if (!title_ru) fail(400, 'no_title', 'Введите название акции');
  const vals = [title_ru, String(body.title_ka || title_ru), String(body.title_en || title_ru), pct, from, to, JSON.stringify(cats), JSON.stringify(chans), body.banner === false ? 0 : 1, body.active === false ? 0 : 1, String(body.holiday || '') || null];
  const wd = [...new Set((body.wdays || []).map(Number).filter((x) => Number.isInteger(x) && x >= 0 && x <= 6))].sort(); vals.push(wd.length && wd.length < 7 ? JSON.stringify(wd) : null);
  let id = body.id ? int(body.id, 'id') : null;
  if (id) await db(env).run('UPDATE promos SET title_ru=?, title_ka=?, title_en=?, pct=?, date_from=?, date_to=?, cats=?, channels=?, banner=?, active=?, holiday=?, wdays=? WHERE id = ?', ...vals, id);
  else id = (await db(env).run('INSERT INTO promos (title_ru, title_ka, title_en, pct, date_from, date_to, cats, channels, banner, active, holiday, wdays, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', ...vals, me.id)).last_row_id;
  await audit(env, me.id, 'promo.save', 'promo', id, body);
  if (pct > 25) await notify(env, `Акция −${pct}% «${title_ru}» ${from}…${to} (${me.name})`);
  return { id };
});

// включить / выключить акцию одной кнопкой в любой момент (сайт и касса сразу без скидки)
on('POST', '/api/promos/:id/active', 'settings.edit', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); const p = await db(env).one('SELECT * FROM promos WHERE id = ?', id); if (!p) fail(404, 'not_found', 'Акция не найдена');
  const on = body.on ? 1 : 0; await db(env).run('UPDATE promos SET active = ? WHERE id = ?', on, id);
  await audit(env, me.id, on ? 'promo.on' : 'promo.off', 'promo', id);
  await notify(env, `${on ? '▶ Акция включена' : '⏸ Акция выключена'}: «${p.title_ru}» −${p.pct}% (${me.name})`);
  return { id, active: on };
});

// ───────── Праздники Грузии и мировые поводы для акций ─────────
const EASTER = { 2026: '04-12', 2027: '05-02', 2028: '04-16', 2029: '04-08', 2030: '04-28', 2031: '04-13', 2032: '05-02' };
function holidaysOf(y) {
  const pad = (n) => String(n).padStart(2, '0'), at = (md, off = 0) => { const d = new Date(Date.UTC(y, +md.slice(0, 2) - 1, +md.slice(3) + off)); return d.toISOString().slice(0, 10); };
  const nov1 = new Date(Date.UTC(y, 10, 1)).getUTCDay(); const thanks = 1 + ((4 - nov1 + 7) % 7) + 21; const bf = `${y}-11-${pad(thanks + 1)}`;
  const list = [
    ['ny', '01-01', -1, 1, 'Новый год', 'ახალი წელი', 'New Year', 15], ['xmas', '01-07', 0, 0, 'Рождество (Шоба)', 'შობა', 'Orthodox Christmas', 10], ['oldny', '01-14', 0, 0, 'Старый Новый год', 'ძველით ახალი წელი', 'Old New Year', 10],
    ['pizzaday', '02-09', 0, 0, 'Всемирный день пиццы', 'პიცის მსოფლიო დღე', 'World Pizza Day', 20], ['valentine', '02-14', 0, 0, 'День влюблённых', 'ვალენტინობა', "Valentine's Day", 15],
    ['mothers', '03-03', 0, 0, 'День матери', 'დედის დღე', "Mothers' Day", 10], ['women', '03-08', 0, 0, '8 Марта', '8 მარტი', "Women's Day", 15],
    ['victory', '05-09', 0, 0, 'День Победы', 'გამარჯვების დღე', 'Victory Day', 10], ['family', '05-17', 0, 0, 'День семьи', 'ოჯახის დღე', 'Family Day', 10],
    ['independence', '05-26', 0, 0, 'День независимости', 'დამოუკიდებლობის დღე', 'Independence Day', 15], ['children', '06-01', 0, 0, 'День защиты детей', 'ბავშვთა დღე', "Children's Day", 15],
    ['summer', '06-15', 0, 6, 'Старт летнего сезона в Батуми', 'ზაფხულის სეზონის დაწყება', 'Batumi summer season', 10], ['mariamoba', '08-28', 0, 0, 'Мариамоба', 'მარიამობა', 'St Mary’s Day', 10],
    ['school', '09-15', 0, 0, 'Снова в школу', 'სკოლაში დაბრუნება', 'Back to school', 10], ['svetitskhoveli', '10-14', 0, 0, 'Светицховлоба', 'სვეტიცხოვლობა', 'Svetitskhovloba', 10],
    ['halloween', '10-31', 0, 0, 'Хэллоуин', 'ჰელოუინი', 'Halloween', 15], ['giorgoba', '11-23', 0, 0, 'Гиоргоба', 'გიორგობა', "St George's Day", 15],
    ['catholicxmas', '12-25', 0, 0, 'Католическое Рождество (туристы)', 'კათოლიკური შობა', 'Christmas', 10], ['nye', '12-31', 0, 0, 'Новогодняя ночь — предзаказы', 'საახალწლო ღამე', "New Year's Eve", 10]];
  const out = list.map(([id, md, a, b, ru, ka, en, pct]) => ({ id: id + '-' + y, key: id, date: at(md), from: at(md, a), to: at(md, b), ru, ka, en, pct }));
  if (EASTER[y]) out.push({ id: 'easter-' + y, key: 'easter', date: `${y}-${EASTER[y]}`, from: at(EASTER[y], -2), to: at(EASTER[y], 1), ru: 'Пасха (Агдгома)', ka: 'აღდგომა', en: 'Orthodox Easter', pct: 15 });
  out.push({ id: 'bf-' + y, key: 'blackfriday', date: bf, from: bf, to: `${y}-11-${pad(thanks + 4)}`, ru: 'Чёрная пятница', ka: 'შავი პარასკევი', en: 'Black Friday', pct: 25 });
  return out.sort((x, z) => x.date.localeCompare(z.date));
}
function upcomingHolidays(days = 365) {
  const t = tbDate(); const y = +t.slice(0, 4); const end = tbDate(new Date(Date.now() + days * 864e5));
  return [...holidaysOf(y), ...holidaysOf(y + 1)].filter((h) => h.to >= t && h.date <= end);
}
on('GET', '/api/holidays', 'settings.edit', async ({ env }) => {
  const promos = await db(env).all('SELECT id, holiday, date_from, date_to, pct, active FROM promos');
  return upcomingHolidays(400).map((h) => Object.assign(h, { promo: promos.find((p) => p.holiday === h.id || (p.date_from <= h.date && p.date_to >= h.date && p.active)) || null, days_left: Math.round((Date.parse(h.date) - Date.parse(tbDate())) / 864e5) }));
});
// Ежедневно утром: напоминание о праздниках без акции + отчёт за вчера (в Telegram владельцу)
// 10-го и 14-го числа: напоминание владельцу, сколько налогов заплатить до 15-го
async function taxReminder(env) {
  const td = tbDate(); const day = +td.slice(8); if (day !== 10 && day !== 14) return;
  const k = 'taxrem_' + td; if (await db(env).one('SELECT value FROM settings WHERE key = ?', k)) return;
  const [y, mo] = td.slice(0, 7).split('-').map(Number); const prev = mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
  const t = await taxMonth(env, prev); const m = (v) => (v / 100).toFixed(2) + ' ₾';
  let x = `🏛 Налоги за ${prev.slice(5)}.${prev.slice(0, 4)} — оплатить до ${t.due_date.slice(8)}.${t.due_date.slice(5, 7)}\nВсего: ${m(t.total_tetri)}`;
  if (t.vat_payer) x += `\n• НДС: ${m(Math.max(0, t.vat_due_tetri))} (НДС в выручке 18/118: ${m(t.vat_out_tetri)} − зачёт закупок ${m(t.vat_in_tetri)}${t.vat_in_power_tetri ? ' − свет и аренда ' + m(t.vat_in_power_tetri) : ''})` + (t.vat_due_tetri < 0 ? `\n  переплата ${m(-t.vat_due_tetri)} переходит на следующий месяц` : '');
  x += `\n• Подоходный 20%: ${m(t.income_tax_tetri)}\n• Пенсия: ${m(t.pension_tetri)}\nПодробно: админка → Финансы → Налоги. Сверьте с бухгалтером перед подачей.`;
  await notify(env, x); await db(env).run(`INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING`, k);
}
async function dailyJob(env, quiet) {
  await ensureSchema(env);
  // уборка: старые попытки входа и закончившиеся сессии (база не растёт зря)
  await db(env).run(`DELETE FROM login_attempts WHERE created_at < datetime('now', '-30 days')`).catch(() => {});
  await db(env).run(`DELETE FROM sessions WHERE expires_at < datetime('now', '-7 days')`).catch(() => {});
  await paySweep(env).catch(() => {});
  if (!quiet) await taxReminder(env).catch((e) => console.error('taxrem', e && e.message));
  if (!quiet) await supReminder(env).catch((e) => console.error('suprem', e && e.message));
  const promos = await db(env).all('SELECT holiday, date_from, date_to, active FROM promos');
  const soon = upcomingHolidays(10).filter((h) => !promos.some((p) => p.holiday === h.id || (p.active && p.date_from <= h.date && p.date_to >= h.date)));
  // отчёт уходит в 23:30 после закрытия — за сегодня; если запущен утром/вручную до 20:00 — за вчера
  const hTb = new Date(Date.now() + 4 * 3600e3).getUTCHours(); const y = hTb >= 20 ? tbDate() : tbDate(new Date(Date.now() - 864e5));
  const r = await db(env).one(`SELECT COUNT(*) AS n, COALESCE(SUM(p.total_tetri),0) AS gross, COALESCE(SUM(p.commission_tetri),0) AS com FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at, '+4 hours')) = ?`, y);
  const c = await db(env).one(`SELECT COALESCE(SUM(oi.qty * oi.unit_cost_tetri),0) AS cost FROM order_items oi JOIN sales p ON p.order_id = oi.order_id JOIN orders o ON o.id = oi.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at, '+4 hours')) = ?`, y);
  const top = await db(env).all(`SELECT pr.name_ru, SUM(oi.qty) AS q FROM order_items oi JOIN sales p ON p.order_id = oi.order_id JOIN products pr ON pr.id = oi.product_id JOIN orders o ON o.id = oi.order_id WHERE COALESCE(o.is_test, 0) = 0 AND oi.qty > 0 AND date(datetime(p.created_at, '+4 hours')) = ? GROUP BY oi.product_id ORDER BY q DESC LIMIT 3`, y);
  const diff = await db(env).one(`SELECT COALESCE(SUM(diff_tetri),0) AS d FROM shifts WHERE date(datetime(closed_at, '+4 hours')) = ?`, y);
  const low = await db(env).all('SELECT i.name FROM ingredients i JOIN stock_levels s ON s.id = i.id WHERE s.qty < i.min_stock AND i.id NOT IN (SELECT parent_id FROM ingredient_parts)');
  const m = (t) => (t / 100).toFixed(2) + ' ₾';
  // коротко, как просил владелец (19.12): общая выручка → Glovo → Wolt → пиццерия → чистая прибыль; остальное — в программе
  const bc = await db(env).all(`SELECT o.channel, COUNT(*) AS n, COALESCE(SUM(p.total_tetri),0) AS s FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at, '+4 hours')) = ? GROUP BY o.channel`, y).catch(() => []);
  const chS = (ids) => bc.filter((z) => ids.includes(z.channel)).reduce((a, z) => ({ n: a.n + z.n, s: a.s + z.s }), { n: 0, s: 0 });
  const G = chS(['glovo']), W = chS(['wolt']), PZ = { n: r.n - G.n - W.n, s: r.gross - G.s - W.s };
  let profit = null; try { profit = (await pnlRange(env, y, y)).totals.profit_tetri; } catch (e) {}
  let text = `📊 Итог дня ${y.slice(8, 10)}.${y.slice(5, 7)}\n\n💰 Общая выручка: ${m(r.gross)} (${r.n} зак.)\n• Glovo: ${m(G.s)} (${G.n} зак.)\n• Wolt: ${m(W.s)} (${W.n} зак.)\n• Пиццерия — зал, вынос, наша доставка, сайт: ${m(PZ.s)} (${PZ.n} зак.)`
    + (profit != null ? `\n\n${profit >= 0 ? '✅' : '🔻'} Чистая прибыль за день: ≈ ${m(profit)}` : `\n\nПрибыль без зарплат и аренды ≈ ${m(r.gross - r.com - c.cost)}`)
    + '\nПодробно (расходы, налоги, склад) — в админке.';
  if (!quiet) { try { await cashReminder(env); } catch (e) {} }
  if (!quiet) await notify(env, text);
  return text;
}
on('POST', '/api/daily-report', 'staff.manage', async ({ env }) => ({ text: await dailyJob(env) }));

// ───────── Советник: скидки по слабым дням, слабые пиццы, срок годности, комбо недели ─────────
// Считает каждый раз заново по продажам, себестоимости и складу. Предложение висит, пока его не сделают или не нажмут «Пропустить».
const WD_RU = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
const WD_IN = ['В воскресенье', 'В понедельник', 'Во вторник', 'В среду', 'В четверг', 'В пятницу', 'В субботу'];
const WD_KA_ON = ['კვირაობით', 'ორშაბათობით', 'სამშაბათობით', 'ოთხშაბათობით', 'ხუთშაბათობით', 'პარასკევობით', 'შაბათობით'];
const WD_KA = ['კვირა', 'ორშაბათი', 'სამშაბათი', 'ოთხშაბათი', 'ხუთშაბათი', 'პარასკევი', 'შაბათი'];
const addDays = (d, n) => new Date(Date.parse(d + 'T12:00:00Z') + n * 864e5).toISOString().slice(0, 10);
const dow = (d) => new Date(d + 'T12:00:00Z').getUTCDay();
const ddmm = (d) => d.slice(8, 10) + '.' + d.slice(5, 7);
const gel = (t) => (Math.round(t) / 100).toFixed(2).replace(/\.00$/, '') + ' ₾';
function isoWeek(d) { const x = new Date(d + 'T12:00:00Z'); const wd = (x.getUTCDay() + 6) % 7; x.setUTCDate(x.getUTCDate() - wd + 3);
  const y = x.getUTCFullYear(); const j4 = new Date(Date.UTC(y, 0, 4)); return { key: `${y}-W${String(1 + Math.round((x - j4) / 6048e5 - ((j4.getUTCDay() + 6) % 7 - 3) / 7)).padStart(2, '0')}`, n: Math.round((x - j4) / 6048e5) }; }
const qtyTxt = (q, u, ka) => u === 'pcs' ? Math.round(q) + (ka ? ' ც' : ' шт') : q >= 1000 ? (Math.round(q / 100) / 10) + (u === 'g' ? (ka ? ' კგ' : ' кг') : (ka ? ' ლ' : ' л')) : Math.round(q) + (u === 'g' ? (ka ? ' გ' : ' г') : (ka ? ' მლ' : ' мл'));
const ingName = (n, ka) => { const p = String(n).split(' · '); return (ka ? p[0] : p[1] || p[0]).trim(); };
const SALE_CH = ['site', 'hall', 'takeaway', 'delivery'];

async function advise(env) {
  const D = db(env); const t = tbDate(); const W = isoWeek(t);
  const [daily, sold, products, costs, ingAll, stock, receipts, usedRows, promos, log, combos, pairs, recipes, parts, S] = await Promise.all([
    D.all(`SELECT date(datetime(p.created_at, ${TZ})) AS d, SUM(p.total_tetri) AS rev, COUNT(*) AS n FROM sales p WHERE p.created_at > datetime('now', '-60 days') GROUP BY d`),
    D.all(`SELECT oi.product_id AS id, SUM(oi.qty) AS q FROM order_items oi JOIN sales p ON p.order_id = oi.order_id WHERE oi.qty > 0 AND p.created_at > datetime('now', '-14 days') GROUP BY oi.product_id`),
    D.all(`SELECT p.id, p.category_id, p.name_ru, p.name_ka, p.name_en, p.photo, p.in_stock, p.pack_ing, p.pack_qty, p.pack_mode, (SELECT price_tetri FROM prices WHERE product_id = p.id AND price_list = 'base') AS price
      FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND p.archived = 0 AND c.active = 1 AND c.soon = 0`),
    productCosts(env),
    D.all('SELECT id, cost_per_1000_tetri AS c FROM ingredients'),
    D.all(`SELECT i.id, i.name, i.unit, i.shelf_days, i.cost_per_1000_tetri AS cost, s.qty AS stock FROM ingredients i JOIN stock_levels s ON s.id = i.id
      WHERE i.archived = 0 AND i.shelf_days > 0 AND i.id NOT IN (SELECT parent_id FROM ingredient_parts)`),
    D.all(`SELECT ingredient_id AS id, MAX(date(datetime(created_at, ${TZ}))) AS d FROM stock_moves WHERE kind = 'receipt' AND delta > 0 GROUP BY ingredient_id`),
    D.all(`SELECT ingredient_id AS id, -SUM(delta) AS used FROM stock_moves WHERE kind IN ('sale','writeoff') AND created_at > datetime('now', '-14 days') GROUP BY ingredient_id`),
    D.all('SELECT date_from, date_to, cats, holiday, wdays FROM promos WHERE active = 1 AND date_to >= ?', t),
    D.all('SELECT key FROM advice_log'),
    D.all('SELECT slots FROM combos WHERE active = 1'),
    D.all(`SELECT a.product_id AS x, b.product_id AS y, COUNT(DISTINCT a.order_id) AS n FROM order_items a JOIN order_items b ON b.order_id = a.order_id AND b.product_id <> a.product_id
      JOIN sales p ON p.order_id = a.order_id WHERE a.qty > 0 AND b.qty > 0 AND p.created_at > datetime('now', '-60 days') GROUP BY a.product_id, b.product_id`),
    D.all('SELECT product_id, ingredient_id FROM recipes'),
    D.all('SELECT parent_id, child_id FROM ingredient_parts'),
    getSettings(env)]);
  const done = new Set(log.map((r) => r.key)); const items = [];
  const add = (it) => { if (!done.has(it.key)) items.push(it); };
  const minM = Number((S.combo || {}).minMargin ?? 50);
  const ic = Object.fromEntries(ingAll.map((r) => [r.id, r.c]));
  const unitCost = (p) => costOf(costs[p.id]) + (p.pack_ing && p.pack_mode === 'always' ? Math.round((ic[p.pack_ing] || 0) * (p.pack_qty || 1) / 1000) : 0);
  const marg = (p) => (p.price ? (p.price - unitCost(p)) / p.price : 0);
  const maxPct = (p, cap) => { if (!p.price) return 0; const x = 1 - unitCost(p) / (p.price * (1 - minM / 100)); return Math.max(0, Math.min(cap, Math.floor(x * 20) * 5)); };
  const promoOn = (d) => promos.some((p) => p.date_from <= d && p.date_to >= d && wdOk(p, d));
  const hol = upcomingHolidays(14); const holOn = (d) => hol.some((h) => h.from <= d && h.to >= d);
  const pname = (p, ka) => (ka ? p.name_ka || p.name_ru : p.name_ru);
  const qty = Object.fromEntries(sold.map((r) => [r.id, r.q]));
  const pizzas = products.filter((p) => p.category_id === 'pizza' && p.price);

  // 1) выручка по дням недели за последние 8 недель
  const byDay = Object.fromEntries(daily.map((r) => [r.d, r.rev])); const first = daily.map((r) => r.d).filter((d) => d < t).sort()[0];
  const span = []; if (first) for (let d = first; d < t; d = addDays(d, 1)) span.push(d);
  const last = span.slice(-56); const enough = last.length >= 14;
  const wdAvg = Array(7).fill(0); let overall = 0;
  if (enough) { const acc = Array.from({ length: 7 }, () => []); for (const d of last) acc[dow(d)].push(byDay[d] || 0);
    acc.forEach((a, k) => { wdAvg[k] = a.length ? a.reduce((s, x) => s + x, 0) / a.length : 0; }); overall = wdAvg.reduce((s, x) => s + x, 0) / 7; }
  const stats = { days: last.length, avg_day_tetri: Math.round(overall), weekdays: wdAvg.map((v, k) => ({ ru: WD_RU[k], ka: WD_KA[k], tetri: Math.round(v), pct: overall ? Math.round(v * 100 / overall) : 0 })) };
  if (!enough) items.push({ key: 'info:data', kind: 'info', prio: 9,
    title: { ru: 'Советнику нужно больше продаж', ka: 'მრჩეველს მეტი გაყიდვები სჭირდება' },
    text: { ru: `Скидки по дням и слабые пиццы считаются по продажам минимум за 2 недели. Сейчас есть ${last.length} дн. — ещё ${14 - last.length} дн., и советы появятся сами. Срок годности и комбо работают уже сейчас.`,
      ka: `დღეების ფასდაკლებები და სუსტი პიცები ითვლება მინიმუმ 2 კვირის გაყიდვებით. ახლა არის ${last.length} დღე — კიდევ ${14 - last.length} დღე და რჩევები თავად გამოჩნდება. ვადები და კომბოები უკვე მუშაობს.` }, action: null });
  if (enough && overall > 0) {
    for (let k = 0; k < 7; k++) {
      const d = addDays(t, k); const w = dow(d); const r = wdAvg[w] / overall; if (r >= 0.9 || promoOn(d) || holOn(d)) continue;
      const pct = r < 0.8 ? 10 : 5; const when = k === 0 ? ['Сегодня', 'დღეს'] : k === 1 ? ['Завтра', 'ხვალ'] : k === 2 ? ['Послезавтра', 'ზეგ'] : null;
      add({ key: 'day:' + d, kind: 'day', prio: k, date: d,
        title: { ru: `${when ? when[0] + ' (' + WD_RU[w] + ', ' + ddmm(d) + ')' : WD_RU[w][0].toUpperCase() + WD_RU[w].slice(1) + ', ' + ddmm(d)}: скидка ${pct}% на пиццы`, ka: `${when ? when[1] + ' (' + WD_KA[w] + ', ' + ddmm(d) + ')' : WD_KA[w] + ', ' + ddmm(d)}: ${pct}% ფასდაკლება პიცებზე` },
        text: { ru: `${WD_IN[w]} обычно выручка ${gel(wdAvg[w])} — на ${Math.round((1 - r) * 100)}% ниже среднего дня (${gel(overall)}). Скидка ${pct}% на пиццы в этот день привлечёт людей. Себестоимость пицц позволяет: прибыль остаётся выше ${minM}%.`,
          ka: `${WD_KA_ON[w]} ჩვეულებრივ შემოსავალია ${gel(wdAvg[w])} — ${Math.round((1 - r) * 100)}%-ით ნაკლები საშუალო დღეზე (${gel(overall)}). ამ დღეს პიცებზე ${pct}% ფასდაკლება ხალხს მოიზიდავს. მოგება ${minM}%-ზე მაღალი რჩება.` },
        action: { type: 'promo', payload: { title_ru: `Скидка дня −${pct}% на пиццы`, title_ka: `დღის ფასდაკლება −${pct}% პიცებზე`, title_en: `Deal of the day −${pct}% on pizza`, pct, date_from: d, date_to: d, cats: ['pizza'], channels: SALE_CH, banner: true } } });
    }
  }

  // 1б) постоянно слабый день недели (данные за 4+ недели): предложить скидку КАЖДУЮ неделю в этот день, на 3 месяца
  if (last.length >= 28 && overall > 0) {
    const WD_KA = ['კვირა', 'ორშაბათი', 'სამშაბათი', 'ოთხშაბათი', 'ხუთშაბათი', 'პარასკევი', 'შაბათი'];
    const weekly = promos.filter((p) => p.wdays);
    for (let w = 0; w < 7; w++) { const r = wdAvg[w] / overall; if (r >= 0.8 || weekly.some((p) => wdOk(p, addDays(t, (w - dow(t) + 7) % 7)))) continue;
      const pct = r < 0.65 ? 15 : 10;
      add({ key: 'wday:' + w + ':' + t.slice(0, 7), kind: 'weekly', prio: 3,
        title: { ru: `${WD_RU[w][0].toUpperCase() + WD_RU[w].slice(1)} — самый слабый день: скидка ${pct}% каждую неделю`, ka: `${WD_KA[w]} — სუსტი დღეა: ${pct}% ფასდაკლება ყოველ კვირას` },
        text: { ru: `${WD_IN[w]} в среднем ${gel(wdAvg[w])} выручки — на ${Math.round((1 - r) * 100)}% меньше обычного дня (${gel(overall)}), по продажам за ${last.length} дн. Постоянная скидка ${pct}% на пиццы ${WD_IN[w].toLowerCase()} на 3 месяца — гости привыкнут, что в этот день выгодно. Через месяц посмотрите в «Аналитика → Дни недели», выросла ли выручка.`,
          ka: `${WD_KA_ON[w]} საშუალოდ ${gel(wdAvg[w])} შემოსავალი — ${Math.round((1 - r) * 100)}%-ით ნაკლები ჩვეულებრივ დღეზე (${gel(overall)}). მუდმივი ${pct}% ფასდაკლება პიცებზე 3 თვით.` },
        action: { type: 'promo', payload: { title_ru: `−${pct}% на пиццы ${WD_IN[w].toLowerCase()}`, title_ka: `−${pct}% პიცებზე ${WD_KA_ON[w]}`, title_en: `−${pct}% pizza every ${['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'][w]}`, pct, date_from: t, date_to: addDays(t, 91), wdays: [w], cats: ['pizza'], channels: SALE_CH, banner: true } } });
    }
  }

  // 2) пиццы, которые продаются хуже остальных (14 дней)
  const totalPz = pizzas.reduce((s, p) => s + (qty[p.id] || 0), 0);
  const slowIds = new Set();
  if (enough && pizzas.length >= 3 && totalPz >= 20) {
    const qs = pizzas.map((p) => qty[p.id] || 0).sort((a, b) => a - b); const med = qs[Math.floor(qs.length / 2)];
    const slow = pizzas.filter((p) => p.in_stock && (qty[p.id] || 0) < med * 0.5).sort((a, b) => (qty[a.id] || 0) - (qty[b.id] || 0)).slice(0, 2);
    // самые слабые 3 дня подряд на неделе вперёд, где нет акции
    let bestS = -1, bestV = Infinity;
    for (let s0 = 1; s0 <= 5; s0++) { const ds = [0, 1, 2].map((j) => addDays(t, s0 + j)); if (ds.some((d) => promoOn(d) || holOn(d))) continue; const v = ds.reduce((s, d) => s + wdAvg[dow(d)], 0); if (v < bestV) { bestV = v; bestS = s0; } }
    for (const p of slow) {
      slowIds.add(p.id); const pct = maxPct(p, 15); if (pct < 5 || bestS < 0) continue;
      const from = addDays(t, bestS), to = addDays(t, bestS + 2);
      add({ key: `slow:${p.id}:${W.key}`, kind: 'slow', prio: 3, product: p.id,
        title: { ru: `«${pname(p)}» продаётся слабо — скидка ${pct}% на 3 дня`, ka: `„${pname(p, 1)}“ სუსტად იყიდება — ${pct}% ფასდაკლება 3 დღით` },
        text: { ru: `За 2 недели продано ${qty[p.id] || 0} шт, у остальных пицц в среднем ${med}. Предлагаю скидку ${pct}% только на неё с ${ddmm(from)} по ${ddmm(to)} (самые тихие дни недели). Наценка позволяет: себестоимость ${gel(unitCost(p))} при цене ${gel(p.price)}. Ещё лучше — добавить её в комбо недели (ниже).`,
          ka: `2 კვირაში გაიყიდა ${qty[p.id] || 0} ც, სხვა პიცები საშუალოდ ${med}. გთავაზობთ ${pct}% ფასდაკლებას მხოლოდ მასზე ${ddmm(from)}-დან ${ddmm(to)}-მდე (კვირის ყველაზე მშვიდი დღეები). თვითღირებულება ${gel(unitCost(p))}, ფასი ${gel(p.price)}. კიდევ უკეთესი — კვირის კომბოში ჩასმა (ქვემოთ).` },
        action: { type: 'promo', payload: { title_ru: `${pname(p)} −${pct}%`, title_ka: `${pname(p, 1)} −${pct}%`, title_en: `${p.name_en || p.name_ru} −${pct}%`, pct, date_from: from, date_to: to, cats: [p.id], channels: SALE_CH, banner: true } } });
    }
  }

  // 3) срок годности: что не успеем продать до конца срока по текущему расходу
  const rec = Object.fromEntries(receipts.map((r) => [r.id, r.d])); const used = Object.fromEntries(usedRows.map((r) => [r.id, r.used]));
  const prodsOf = (ing) => { const via = new Set([ing, ...parts.filter((x) => x.child_id === ing).map((x) => x.parent_id)]);
    return [...new Set(recipes.filter((r) => via.has(r.ingredient_id)).map((r) => r.product_id))].map((id) => products.find((p) => p.id === id)).filter((p) => p && p.price && p.in_stock); };
  for (const i of stock) {
    if (!(i.stock > 0) || !rec[i.id]) continue;
    const exp = addDays(rec[i.id], i.shelf_days); const left = Math.round((Date.parse(exp) - Date.parse(t)) / 864e5); const perDay = (used[i.id] || 0) / 14;
    const nm = [ingName(i.name), ingName(i.name, 1)];
    if (left < 0) {
      add({ key: `exp:${i.id}:${exp}`, kind: 'expired', prio: 0,
        title: { ru: `${nm[0]}: срок вышел ${ddmm(exp)}`, ka: `${nm[1]}: ვადა გავიდა ${ddmm(exp)}` },
        text: { ru: `Последняя поставка ${ddmm(rec[i.id])}, хранится ${i.shelf_days} дн. На складе по программе ${qtyTxt(i.stock, i.unit)} (≈ ${gel(i.stock * i.cost / 1000)}). Проверьте качество; если испорчено — спишите в «Складе», чтобы остатки были верными.`,
          ka: `ბოლო მიწოდება ${ddmm(rec[i.id])}, ინახება ${i.shelf_days} დღე. საწყობში პროგრამით ${qtyTxt(i.stock, i.unit, 1)} (≈ ${gel(i.stock * i.cost / 1000)}). შეამოწმეთ ხარისხი; თუ გაფუჭდა — ჩამოწერეთ „საწყობში“.` },
        action: { type: 'open', tab: 'stock' } });
      continue;
    }
    if (left > 4) continue;
    const rest = i.stock - perDay * left; if (rest <= Math.max(i.stock * 0.15, i.unit === 'pcs' ? 1 : 100)) continue;
    const ps = prodsOf(i.id).sort((a, b) => marg(b) - marg(a)).slice(0, 4); const pct = ps.length ? Math.min(...ps.map((p) => maxPct(p, 10))) : 0;
    const names = [ps.map((p) => pname(p)).join(', '), ps.map((p) => pname(p, 1)).join(', ')];
    add({ key: `exp:${i.id}:${exp}`, kind: 'expiry', prio: 1,
      title: { ru: `${nm[0]}: к ${ddmm(exp)} останется ≈ ${qtyTxt(rest, i.unit)}`, ka: `${nm[1]}: ${ddmm(exp)}-მდე დარჩება ≈ ${qtyTxt(rest, i.unit, 1)}` },
      text: { ru: `Срок по поставке от ${ddmm(rec[i.id])} — до ${ddmm(exp)} (${left ? 'через ' + left + ' дн.' : 'сегодня'}). Расход ≈ ${qtyTxt(perDay, i.unit)} в день, на складе ${qtyTxt(i.stock, i.unit)} — не успеем продать ≈ ${qtyTxt(rest, i.unit)} (≈ ${gel(rest * i.cost / 1000)}).${ps.length && pct >= 5 ? ` Предлагаю скидку ${pct}% до ${ddmm(exp)} на: ${names[0]}.` : ps.length ? ` Предложите эти позиции гостям: ${names[0]}.` : ''}`,
        ka: `მიწოდება ${ddmm(rec[i.id])}, ვადა ${ddmm(exp)}-მდე (${left ? left + ' დღეში' : 'დღეს'}). ხარჯი ≈ ${qtyTxt(perDay, i.unit, 1)} დღეში, საწყობში ${qtyTxt(i.stock, i.unit, 1)} — ვერ გავყიდით ≈ ${qtyTxt(rest, i.unit, 1)} (≈ ${gel(rest * i.cost / 1000)}).${ps.length && pct >= 5 ? ` გთავაზობთ ${pct}% ფასდაკლებას ${ddmm(exp)}-მდე: ${names[1]}.` : ps.length ? ` შესთავაზეთ სტუმრებს: ${names[1]}.` : ''}` },
      action: ps.length && pct >= 5 && ![0, 1, 2, 3, 4].some((j) => j <= left && promoOn(addDays(t, j))) ? { type: 'promo', payload: { title_ru: `−${pct}%: ${names[0]}`, title_ka: `−${pct}%: ${names[1]}`, title_en: `−${pct}%`, pct, date_from: t, date_to: exp, cats: ps.map((p) => p.id), channels: SALE_CH, banner: true } } : { type: 'open', tab: 'stock' } });
  }

  // 4) комбо недели: самые выгодные позиции + слабая пицца, цена так, чтобы прибыль ≥ порога
  const existing = new Set(combos.map((c) => JSON.parse(c.slots || '[]').map((s) => (s.ids || [s.cat]).slice().sort().join(',')).sort().join('|')));
  const rot = (arr, n) => (arr.length ? [...arr.slice(n % arr.length), ...arr.slice(0, n % arr.length)] : arr);
  const pz = pizzas.filter((p) => p.in_stock).sort((a, b) => marg(b) - marg(a));
  const known = (p) => costs[p.id] && !costs[p.id].est;
  const cold = products.filter((p) => p.category_id === 'drinks' && p.price && p.in_stock && known(p)).sort((a, b) => marg(b) - marg(a));
  const hot = products.filter((p) => p.category_id === 'coffee' && p.price && p.in_stock && known(p)).sort((a, b) => marg(b) - marg(a));
  const pairN = (a, b) => pairs.filter((x) => a.includes(x.x) && b.includes(x.y)).reduce((s, x) => s + x.n, 0);
  // комбо — только конкретные позиции (одна пицца + один напиток), без «на выбор», чтобы кассиру не путаться
  // каждый день — новые варианты: сначала пиццы, которые нужно продать (с продуктом, у которого кончается срок, и те, что продаются хуже всех)
  const DN = Math.floor(Date.parse(t + 'T12:00:00Z') / 864e5);
  const expPz = new Set(items.filter((x) => x.kind === 'expiry' && x.action && x.action.payload).flatMap((x) => x.action.payload.cats || []));
  const need = pz.slice().sort((a, b) => (Number(expPz.has(b.id)) - Number(expPz.has(a.id))) || ((qty[a.id] || 0) - (qty[b.id] || 0)) || (marg(b) - marg(a)));
  const nt = need.slice(0, Math.min(4, need.length)); const best = pz.slice(0, Math.min(4, pz.length));
  const p1 = nt[DN % (nt.length || 1)]; const p2 = nt[(DN + 1) % (nt.length || 1)];
  const p3 = rot(best, DN).find((p) => p !== p2 && p !== p1) || best[0];
  const d1 = rot(cold.slice(0, 5), DN)[0]; const c1 = rot(hot.slice(0, 3), DN)[0];
  const needWhy = (p) => expPz.has(p.id) ? { ru: `в «${pname(p)}» продукт, у которого скоро кончается срок`, ka: `„${pname(p, 1)}“-ში პროდუქტია, რომელსაც ვადა ეწურება` }
    : enough ? { ru: `«${pname(p)}» продаётся меньше других (${qty[p.id] || 0} шт за 2 недели)`, ka: `„${pname(p, 1)}“ სხვებზე ნაკლებად იყიდება (${qty[p.id] || 0} ც 2 კვირაში)` } : null;
  const nm = (ps, k) => ps.map((p) => (k === 'ka' ? p.name_ka || p.name_ru : k === 'en' ? p.name_en || p.name_ru : p.name_ru)).join(' + ');
  const lbl = (p) => ({ ru: p.name_ru, ka: p.name_ka || p.name_ru, en: p.name_en || p.name_ru });
  const ideas = [];
  if (p1 && d1) ideas.push({ n: 1, items: [p1, d1], need: p1 });
  if (p2 && p3 && p2 !== p3) ideas.push({ n: 2, items: [p2, p3], need: p2 });
  if (p2 && c1 && p2 !== p1) ideas.push({ n: 3, items: [p2, c1], lunch: true, need: p2 }); else if (p3 && c1) ideas.push({ n: 3, items: [p3, c1], lunch: true });
  for (const idea of ideas) { idea.name = { ru: (idea.lunch ? 'Обед: ' : '') + nm(idea.items, 'ru'), ka: (idea.lunch ? 'სადილი: ' : '') + nm(idea.items, 'ka'), en: (idea.lunch ? 'Lunch: ' : '') + nm(idea.items, 'en') }; idea.slots = idea.items.map((p) => [p.category_id === 'pizza' ? 'pz' : 'dr', [p]]); }
  for (const idea of ideas) {
    const key = `combo:${t}:${idea.n}`; if (done.has(key)) continue;
    // дороже базовой позиции — с доплатой на разницу в цене, чтобы комбо не уходило в минус на дорогих пиццах
    const slots = idea.items.map((p) => ({ ...lbl(p), ids: [p.id], extra: {} }));
    const sig = slots.map((s) => s.ids.slice().sort().join(',')).sort().join('|'); if (existing.has(sig)) continue;
        const listMin = idea.slots.reduce((s, [, ps]) => s + Math.min(...ps.map((p) => p.price)), 0);
    let price = Math.floor(listMin * 0.87 / 50) * 50; let m = null;
    while (price < listMin * 0.97) { m = await comboMargin(env, { price_tetri: price, slots }); if (m.ok && m.min_margin_pct >= minM) break; price += 50; m = null; }
    if (!m) continue;
    const allPs = idea.slots.flatMap(([, ps]) => ps); const sl = allPs.find((p) => slowIds.has(p.id));
    const mr = allPs.filter((p) => p.category_id === 'pizza' && !slowIds.has(p.id)).map((p) => Math.round(marg(p) * 100)); const mrT = !mr.length ? '' : Math.min(...mr) === Math.max(...mr) ? Math.min(...mr) + '%' : Math.min(...mr) + '–' + Math.max(...mr) + '%';
    const pairs1 = idea.slots.length === 2 && idea.slots[0][0] !== idea.slots[1][0] ? pairN(idea.slots[0][1].map((p) => p.id), idea.slots[1][1].map((p) => p.id)) : 0;
    const why = { ru: mrT ? [`у этих пицц самая высокая наценка (${mrT})`] : [], ka: mrT ? [`ამ პიცებს ყველაზე მაღალი მარჟა აქვს (${mrT})`] : [] };
    const nw = idea.need ? needWhy(idea.need) : null; if (nw) { why.ru.unshift(nw.ru + ' — комбо её подтянет'); why.ka.unshift(nw.ka + ' — კომბო გაზრდის გაყიდვებს'); }
    if (pairs1) { why.ru.push(`за 2 месяца эти позиции брали вместе ${pairs1} раз`); why.ka.push(`2 თვეში ეს პოზიციები ერთად აიღეს ${pairs1}-ჯერ`); }
    const same = idea.slots.length === 2 && idea.slots[0][1].map((p) => p.id).join() === idea.slots[1][1].map((p) => p.id).join();
    const list = same ? [`2 пиццы на выбор: ${idea.slots[0][1].map((p) => pname(p)).join(' / ')}`, `2 პიცა არჩევით: ${idea.slots[0][1].map((p) => pname(p, 1)).join(' / ')}`]
      : [idea.slots.map(([, ps]) => ps.map((p) => pname(p)).join(' / ')).join(' + '), idea.slots.map(([, ps]) => ps.map((p) => pname(p, 1)).join(' / ')).join(' + ')];
    const save = Math.round((1 - price / listMin) * 100);
    add({ key, kind: 'combo', prio: 5,
      title: { ru: `Комбо дня: «${idea.name.ru}» за ${gel(price)}`, ka: `დღის კომბო: „${idea.name.ka}“ ${gel(price)}` },
      text: { ru: `${list[0]}. По меню ${gel(listMin)}, в комбо ${gel(price)} — гость экономит ${save}%${slots.some((x) => Object.keys(x.extra).length) ? ' (за дорогие пиццы/напитки — доплата на разницу в цене)' : ''}. Прибыль с комбо не ниже ${m.min_margin_pct}%. ${why.ru.length ? 'Почему: ' + why.ru.join('; ') + '.' : ''}`,
        ka: `${list[1]}. მენიუთი ${gel(listMin)}, კომბოში ${gel(price)} — სტუმარი ზოგავს ${save}%-ს${slots.some((x) => Object.keys(x.extra).length) ? ' (ძვირიან პოზიციებზე — სხვაობის დამატება)' : ''}. კომბოს მოგება არანაკლებ ${m.min_margin_pct}%. ${why.ka.length ? 'რატომ: ' + why.ka.join('; ') + '.' : ''}` },
      action: { type: 'combo', payload: { name_ru: idea.name.ru, name_ka: idea.name.ka, name_en: idea.name.en, desc_ru: list[0], desc_ka: list[1], desc_en: list[0], price_tetri: price, slots, photo: idea.items[0].photo || null, sort: 5, active: true } } });
  }
  // 0) наличные в кассе выше порога
  try { const cn = await cashNow(env); const cc = await cashConf(env); if (cn.tetri >= cc.alert_tetri) items.push({ key: 'cash:' + t, kind: 'cash', prio: -1,
    title: { ru: `В кассе ${gel(cn.tetri)} наличными — заберите или сдайте в банк`, ka: `სალაროში ${gel(cn.tetri)} ნაღდია — აიღეთ ან ჩააბარეთ ბანკში` },
    text: { ru: `Порог напоминания — ${gel(cc.alert_tetri)}. Когда заберёте деньги, отметьте это в «Деньги → Наличные в кассе», и программа будет знать, сколько осталось.`, ka: `შეხსენების ზღვარი — ${gel(cc.alert_tetri)}. როცა აიღებთ, მონიშნეთ „ფინანსები → ნაღდი სალაროში“.` },
    action: { type: 'open', tab: 'cash' } }); } catch (e) {}
  // 5) праздники в ближайшие 14 дней, на которые ещё нет акции
  for (const h of hol) {
    if (promos.some((p) => p.holiday === h.id || (p.date_from <= h.date && p.date_to >= h.date))) continue;
    const dl = Math.round((Date.parse(h.date) - Date.parse(t)) / 864e5); if (dl < 0) continue;
    add({ key: 'hol:' + h.id, kind: 'holiday', prio: 2, date: h.date,
      title: { ru: `${h.ru} ${ddmm(h.date)} — через ${dl} дн., акции нет`, ka: `${h.ka} ${ddmm(h.date)} — ${dl} დღეში, აქცია არ არის` },
      text: { ru: `Предлагаю скидку ${h.pct}% на пиццы ${h.from === h.to ? 'на ' + ddmm(h.from) : 'с ' + ddmm(h.from) + ' по ' + ddmm(h.to)}. В праздники люди заказывают больше — скидка и баннер на сайте привлекут их к вам, а не к конкурентам.`,
        ka: `გთავაზობთ ${h.pct}% ფასდაკლებას პიცებზე ${h.from === h.to ? ddmm(h.from) + '-ს' : ddmm(h.from) + '-დან ' + ddmm(h.to) + '-მდე'}. დღესასწაულებზე მეტს უკვეთავენ — ფასდაკლება და ბანერი საიტზე მათ თქვენთან მოიყვანს.` },
      action: { type: 'promo', payload: { title_ru: h.ru + ` −${h.pct}%`, title_ka: h.ka + ` −${h.pct}%`, title_en: (h.en || h.ru) + ` −${h.pct}%`, pct: h.pct, date_from: h.from < t ? t : h.from, date_to: h.to, cats: ['pizza'], channels: SALE_CH, banner: true, holiday: h.id } } });
  }
  // 6) что видно по прибыли за текущий месяц (food cost, зарплаты, аренда, минус…)
  try { const P = await pnl(env, monthOf(t)); const mo = monthOf(t);
    for (const f of P.findings || []) add({ key: `pnl:${mo}:${f[3]}`, kind: 'pnl', prio: f[0] === 'bad' ? 4 : 6, level: f[0],
      title: { ru: f[1].split('. ')[0].replace(/\.$/, ''), ka: f[2].split('. ')[0].replace(/\.$/, '') }, text: { ru: f[1], ka: f[2] }, action: { type: 'open', tab: 'pnl' } }); } catch (e) {}
  items.sort((a, b) => a.prio - b.prio || String(a.date || '').localeCompare(String(b.date || '')));
  return { date: t, week: W.key, stats, items };
}
on('GET', '/api/advice', 'reports.view', async ({ env }) => advise(env));
on('POST', '/api/advice/mark', 'reports.view', async ({ env, me, body }) => {
  const key = String(body.key || '').slice(0, 120); const st = body.status === 'done' ? 'done' : 'skip'; if (!key) fail(400, 'no_key', 'Нет предложения');
  await db(env).run('INSERT INTO advice_log (key, status, staff_id) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET status = excluded.status, staff_id = excluded.staff_id, at = datetime(\'now\')', key, st, me.id);
  await audit(env, me.id, 'advice.' + st, 'advice', key, {});
  return { ok: true };
});





// ───────── Наличные в кассе: сколько лежит, кто забрал, напоминание ─────────
const CASH_KINDS = { owner: 'Забрал владелец', bank: 'Сдано в банк', expense: 'Оплачено наличными (расход)', courier: 'Выдано курьеру на сдачу', in: 'Внесено в кассу (размен)', supplier: 'Оплачено поставщику', refund: 'Возврат клиенту (аннулирован заказ)' };
async function cashNow(env) {
  const D = db(env);
  const open = await D.one('SELECT * FROM shifts WHERE closed_at IS NULL ORDER BY id DESC LIMIT 1');
  if (open) {
    const cash = await D.one(`SELECT COALESCE(SUM(total_tetri - card_tetri),0) AS s FROM payments WHERE shift_id = ? AND method = 'cash'`, open.id);
    const out = await D.one('SELECT COALESCE(SUM(amount_tetri),0) AS s FROM cash_moves WHERE shift_id = ?', open.id);
    return { tetri: open.opening_cash_tetri + cash.s - out.s, basis: 'open_shift', shift_id: open.id, since: open.opened_at };
  }
  const last = await D.one('SELECT * FROM shifts WHERE closed_at IS NOT NULL ORDER BY closed_at DESC LIMIT 1');
  if (!last) { const m = await D.one('SELECT COALESCE(SUM(amount_tetri),0) AS s FROM cash_moves'); return { tetri: -m.s, basis: 'none', shift_id: null }; }
  const out = await D.one('SELECT COALESCE(SUM(amount_tetri),0) AS s FROM cash_moves WHERE shift_id IS NULL AND at >= ?', last.closed_at);
  return { tetri: (last.counted_cash_tetri ?? last.expected_cash_tetri ?? 0) - out.s, basis: 'last_close', shift_id: null, since: last.closed_at };
}
async function cashConf(env) { const S = await getSettings(env); return Object.assign({ alert_tetri: 1000000, every_days: 7 }, S.cash || {}); }
on('GET', '/api/cash', 'payroll.manage', async ({ env }) => {
  const [now, conf, moves] = await Promise.all([cashNow(env), cashConf(env), db(env).all(`SELECT m.*, s.name AS staff_name FROM cash_moves m LEFT JOIN staff s ON s.id = m.staff_id ORDER BY m.id DESC LIMIT 60`)]);
  const lastOut = moves.find((m) => m.kind === 'owner' || m.kind === 'bank');
  return { now, conf, moves, last_out: lastOut || null, kinds: CASH_KINDS, alert: now.tetri >= conf.alert_tetri };
});
// Расход наличными из кассы (такси, мелкие покупки…): уменьшает кассу И сразу попадает в «Расходы за месяц» с категорией.
// Записывает только администратор/владелец (кассир пишет на бумаге и передаёт администратору). Владельцу — Telegram.
const CASH_EXP_CATS = ['transport', 'cleaning', 'packaging', 'repairs', 'marketing', 'phone', 'windows', 'other'];
on('POST', '/api/cash/spend', 'payroll.manage', async ({ env, me, body }) => {
  const cat = CASH_EXP_CATS.includes(body.category) ? body.category : fail(400, 'bad_category', 'Выберите, на что потратили');
  const amt = int(body.amount_tetri, 'amount_tetri'); if (amt <= 0) fail(400, 'bad_amount', 'Сумма должна быть больше нуля');
  const note = String(body.note || '').trim().slice(0, 160); if (!note) fail(400, 'no_note', 'Напишите, за что заплатили');
  const now = await cashNow(env); if (amt > now.tetri + 100) fail(400, 'too_much', `В кассе по программе только ${(now.tetri / 100).toFixed(2)} ₾`);
  const D = db(env);
  const ex = await D.run('INSERT INTO expenses (date, category, amount_tetri, vat_included, supplier, note, created_by) VALUES (?,?,?,?,?,?,?)', tbDate(), cat, amt, 0, note, 'наличными из кассы', me.id);
  const r = await D.run('INSERT INTO cash_moves (kind, amount_tetri, staff_id, shift_id, note) VALUES (?,?,?,?,?)', 'expense', amt, me.id, now.basis === 'open_shift' ? now.shift_id : null, note + ' · расход №' + ex.last_row_id);
  await audit(env, me.id, 'cash.spend', 'cash', r.last_row_id, { amount_tetri: amt, category: cat, note, expense_id: ex.last_row_id });
  const after = await cashNow(env);
  await notify(env, `💸 Расход из кассы: ${(amt / 100).toFixed(2)} ₾ — ${note} (${me.name}). В кассе теперь ${(after.tetri / 100).toFixed(2)} ₾.`);
  return { ok: true, now: after, expense_id: ex.last_row_id };
});
on('POST', '/api/cash/move', 'payroll.manage', async ({ env, me, body }) => {
  const kind = String(body.kind || ''); if (!CASH_KINDS[kind] || kind === 'supplier') fail(400, 'bad_kind', 'Выберите, что сделали с деньгами');
  let amt = int(body.amount_tetri, 'amount_tetri'); if (amt <= 0) fail(400, 'bad_amount', 'Сумма должна быть больше нуля');
  if (kind === 'in') amt = -amt;
  const now = await cashNow(env); if (amt > 0 && amt > now.tetri + 100) fail(400, 'too_much', `В кассе по программе только ${(now.tetri / 100).toFixed(2)} ₾`);
  const note = String(body.note || '').slice(0, 200);
  const r = await db(env).run('INSERT INTO cash_moves (kind, amount_tetri, staff_id, shift_id, note) VALUES (?,?,?,?,?)', kind, amt, me.id, now.basis === 'open_shift' ? now.shift_id : null, note || null);
  await audit(env, me.id, 'cash.' + kind, 'cash', r.last_row_id, { amount_tetri: amt, note });
  const after = await cashNow(env);
  await notify(env, `💵 ${CASH_KINDS[kind]}: ${(Math.abs(amt) / 100).toFixed(2)} ₾ (${me.name})${note ? ' — ' + note : ''}. В кассе теперь ${(after.tetri / 100).toFixed(2)} ₾.`);
  return { ok: true, now: after };
});
on('POST', '/api/cash/conf', 'settings.edit', async ({ env, me, body }) => {
  const v = { alert_tetri: Math.max(10000, int(body.alert_tetri, 'alert_tetri')), every_days: Math.max(1, Math.min(31, Number(body.every_days) || 7)) };
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('cash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(v));
  await audit(env, me.id, 'cash.conf', 'settings', 'cash', v); return v;
});
async function cashReminder(env) {
  const [now, conf] = await Promise.all([cashNow(env), cashConf(env)]); if (now.tetri < conf.alert_tetri) return null;
  const last = await db(env).one(`SELECT value FROM settings WHERE key = 'cash_reminded'`);
  if (last && Date.now() - Date.parse(JSON.parse(last.value)) < conf.every_days * 864e5 - 3600e3) return null;
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('cash_reminded', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(new Date().toISOString()));
  const t = `💵 В кассе ${(now.tetri / 100).toFixed(0)} ₾ наличными — пора забрать или сдать в банк. После этого отметьте в админке: «Деньги → Наличные в кассе».`;
  await notify(env, t); return t;
}

// ───────── «Не дали чек?» — жалоба с сайта, сразу владельцу ─────────
on('POST', '/api/public/nocheck', null, async ({ env, body, request }) => {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const n = await db(env).one(`SELECT COUNT(*) AS n FROM complaints WHERE ip = ? AND at > datetime('now', '-1 hour')`, ip); if (n.n >= 3) fail(429, 'too_many', 'Слишком много обращений — попробуйте позже');
  const phone = String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 20); if (phone.replace(/\D/g, '').length < 9) fail(400, 'bad_phone', 'Укажите телефон, чтобы мы вернули вам пиццу');
  const kind = ['nocheck', 'other'].includes(body.kind) ? body.kind : 'nocheck';
  const v = [kind, phone, String(body.name || '').slice(0, 60), String(body.happened || '').slice(0, 60), String(body.details || '').slice(0, 500), ip];
  const r = await db(env).run('INSERT INTO complaints (kind, phone, name, happened, details, ip) VALUES (?,?,?,?,?,?)', ...v);
  await notify(env, `🧾❗ Клиент сообщает: НЕ ДАЛИ ЧЕК.\nТелефон: ${v[1]}${v[2] ? ' (' + v[2] + ')' : ''}\nКогда: ${v[3] || '—'}\n${v[4] || ''}\nПроверьте кассу и выдайте клиенту бесплатную пиццу. Админка → Контроль кассы → Обращения.`);
  return { ok: true, id: r.last_row_id };
});
on('GET', '/api/complaints', 'payroll.manage', async ({ env }) => db(env).all('SELECT * FROM complaints ORDER BY id DESC LIMIT 100'));
on('POST', '/api/complaints/:id', 'payroll.manage', async ({ env, me, params, body }) => {
  await db(env).run('UPDATE complaints SET status = ?, handled_by = ?, handled_note = ? WHERE id = ?', body.status === 'rejected' ? 'rejected' : 'done', me.id, String(body.note || '').slice(0, 300), int(params.id, 'id'));
  await audit(env, me.id, 'complaint.' + (body.status === 'rejected' ? 'rejected' : 'done'), 'complaint', params.id, { note: body.note }); return { ok: true };
});

// ───────── Доставка на паузе: нет курьеров, непогода, много заказов ─────────
const DP_REASONS = ['couriers', 'weather', 'busy', 'other', 'late'];
// Последний заказ на доставку (по умолчанию 22:30); после него и до открытия — только самовывоз
function deliveryLate(S) {
  const H0 = hoursOn(S), open0 = H0.open, close0 = H0.close;
  let last = String((S.delivery && S.delivery.last) || ''); if (!last) { if (open0 === close0) return null; const [h, m] = close0.split(':').map(Number); const t = (h * 60 + m + 1440 - 30) % 1440; last = String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0'); } // по умолчанию — за 30 минут до закрытия
  if (!/^\d{1,2}:\d{2}$/.test(last)) return null;
  const hm = new Date(Date.now() + 4 * 3600e3).toISOString().slice(11, 16); const open = open0; const pad = (x) => x.padStart(5, '0');
  const mm = (x) => { const [h, m] = x.split(':').map(Number); return h * 60 + m; }; const n = mm(hm), a = mm(last), b = mm(open);
  const shut = a < b ? (n >= a && n < b) : a > b ? (n >= a || n < b) : false; // окно «доставки нет» с last до открытия, и через полночь тоже
  if (shut) return { reason: 'late', note: '', until: null, until_local: open, since: null, last };
  return null;
}
function dpauseNow(S) {
  const late = deliveryLate(S); if (late) return late; // вечером доставку не принимаем (курьер не успеет), самовывоз — до закрытия
  const p = S.dpause || {}; if (!p.on) return null;
  if (p.until && Date.parse(p.until) <= Date.now()) return null;
  const ul = p.until ? new Date(Date.parse(p.until) + 4 * 3600e3).toISOString().slice(11, 16) : null;
  return { reason: DP_REASONS.includes(p.reason) ? p.reason : 'other', note: p.note || '', until: p.until || null, until_local: ul, since: p.since || null };
}
async function setDpause(env, me, body) {
  const on = !!body.on; let until = null;
  if (on && body.until) { const t = Date.parse(body.until); if (!isFinite(t) || t <= Date.now()) fail(400, 'bad_until', 'Время окончания уже прошло'); until = new Date(t).toISOString(); }
  const v = on ? { on: true, reason: DP_REASONS.includes(body.reason) ? body.reason : 'other', note: String(body.note || '').slice(0, 140), until, since: new Date().toISOString(), by: me ? me.name : 'Telegram' } : { on: false };
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('dpause', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(v));
  await audit(env, me ? me.id : null, on ? 'delivery.pause' : 'delivery.resume', 'settings', 'dpause', v);
  const R = { couriers: 'нет курьеров', weather: 'плохая погода', busy: 'очень много заказов', other: v.note || 'другое' };
  const ul = until ? new Date(Date.parse(until) + 4 * 3600e3).toISOString().slice(11, 16) : null;
  await notify(env, (me ? `[${me.name}] ` : '') + (on ? `🛵⏸ Доставка на паузе (${R[v.reason]})${ul ? ' до ' + ul : ' — пока не включите'}. Сайт принимает только самовывоз. Включить: админка → Настройки или /delivery_on` : '🛵▶ Доставка снова работает.'));
  return dpauseNow(await getSettings(env));
}
on('POST', '/api/delivery/pause', 'settings.edit', async ({ env, me, body }) => ({ dpause: await setDpause(env, me, body) }));
// ───────── «Нет у поставщика»: ингредиент закончился → все блюда с ним временно не продаются ─────────
async function productsUsing(env, ingId) {
  const parts = await db(env).all('SELECT parent_id, child_id FROM ingredient_parts');
  const via = new Set([ingId]); let grew = true; while (grew) { grew = false; for (const x of parts) if (via.has(x.child_id) && !via.has(x.parent_id)) { via.add(x.parent_id); grew = true; } }
  const rec = await db(env).all('SELECT product_id, ingredient_id FROM recipes'); const pk = await db(env).all("SELECT id, pack_ing FROM products WHERE pack_ing IS NOT NULL");
  return [...new Set([...rec.filter((r) => via.has(r.ingredient_id)).map((r) => r.product_id), ...pk.filter((p) => via.has(p.pack_ing)).map((p) => p.id)])];
}
async function setIngOut(env, me, id, out, stop = true) {
  const D = db(env); const ing = await D.one('SELECT id, name FROM ingredients WHERE id = ?', id); if (!ing) fail(404, 'not_found', 'Нет такого ингредиента');
  const ids = await productsUsing(env, id); const nm = ingName(ing.name);
  if (out) {
    await D.run('UPDATE ingredients SET out_of_stock = 1 WHERE id = ?', id);
    // блюда останавливаем только если человек сам это выбрал («Остановить продажу»); иначе — просто отметка «нет у поставщика»
    const ps = (stop && ids.length) ? await D.all(`SELECT id, name_ru FROM products WHERE active = 1 AND archived = 0 AND in_stock = 1 AND id IN (${ids.map(() => '?').join(',')})`, ...ids) : [];
    if (ps.length) await D.batch(ps.map((p) => D.stmt("UPDATE products SET in_stock = 0, stop_reason = ?, stop_at = datetime('now') WHERE id = ?", 'ing:' + id, p.id)));
    await audit(env, me ? me.id : null, 'ingredient.out', 'ingredient', id, { stopped: ps.map((p) => p.id) });
    await notify(env, `⏸ Нет у поставщика: ${nm}` + (me ? ` (отметил: ${me.name})` : '') + (ps.length ? `. Временно не продаются: ${ps.map((p) => p.name_ru).join(', ')}.` : '. Блюда продаются как обычно (продажу не останавливали).'));
    return { stopped: ps };
  }
  await D.run('UPDATE ingredients SET out_of_stock = 0 WHERE id = ?', id);
  const ps = await D.all('SELECT id, name_ru FROM products WHERE in_stock = 0 AND stop_reason = ?', 'ing:' + id);
  const stillOut = await D.all('SELECT id FROM ingredients WHERE out_of_stock = 1'); const back = [];
  for (const p of ps) {
    let other = null; for (const o of stillOut) if ((await productsUsing(env, o.id)).includes(p.id)) { other = o.id; break; }
    if (other) await D.run('UPDATE products SET stop_reason = ? WHERE id = ?', 'ing:' + other, p.id);
    else { await D.run('UPDATE products SET in_stock = 1, stop_reason = NULL, stop_at = NULL WHERE id = ?', p.id); back.push(p); }
  }
  await audit(env, me ? me.id : null, 'ingredient.back', 'ingredient', id, { resumed: back.map((p) => p.id) });
  await notify(env, `▶ ${nm} снова есть` + (me ? ` (${me.name})` : ' (пришла поставка)') + `. Вернулись в продажу: ${back.map((p) => p.name_ru).join(', ') || '—'}.`);
  return { resumed: back };
}
on('POST', '/api/ingredients/:id/out', 'menu.edit', async ({ env, me, params, body }) => setIngOut(env, me, params.id, !!body.out, body.stop === true));
on('GET', '/api/ingredients/:id/uses', 'menu.edit', async ({ env, params }) => {
  const ids = await productsUsing(env, params.id); if (!ids.length) return [];
  return db(env).all(`SELECT id, name_ru, name_ka, in_stock FROM products WHERE active = 1 AND archived = 0 AND id IN (${ids.map(() => '?').join(',')}) ORDER BY sort, name_ru`, ...ids);
});
// ───────── Свой PIN, восстановление доступа владельца, Telegram-бот ─────────
const PIN_OK = (p) => /^\d{4,8}$/.test(String(p || ''));
const WEAK = ['0000', '1111', '1234', '2222', '9999', '1961', '4321', '12345', '123456'];
// кассиры — ровно 6 цифр; остальные — от 4 до 8
function pinPolicy(role, pin) {
  const p = String(pin || '');
  if (role === 'cashier' && !/^\d{6}$/.test(p)) fail(400, 'pin_6', 'PIN кассира — ровно 6 цифр');
  if (!/^\d{4,8}$/.test(p)) fail(400, 'bad_pin_format', 'PIN — от 4 до 8 цифр');
}
async function setPin(env, id, pin, keepToken) {
  if (!PIN_OK(pin)) fail(400, 'bad_pin_format', 'PIN — от 4 до 8 цифр');
  const who = await db(env).one('SELECT role FROM staff WHERE id = ?', id); if (who) pinPolicy(who.role, pin);
  if (WEAK.includes(String(pin)) || /^(\d)\1+$/.test(String(pin))) fail(400, 'weak_pin', 'Слишком простой PIN');
  const other = await findStaffByPin(env, pin); if (other && other.id !== id) fail(409, 'pin_taken', 'Такой PIN уже у другого сотрудника — придумайте другой');
  const salt = randomHex(16); const D = db(env);
  await D.batch([D.stmt('UPDATE staff SET pin_hash = ?, pin_salt = ? WHERE id = ?', await hashPin(pin, salt), salt, id),
    keepToken ? D.stmt('DELETE FROM sessions WHERE staff_id = ? AND token <> ?', id, keepToken) : D.stmt('DELETE FROM sessions WHERE staff_id = ?', id)]);
}
on('POST', '/api/me/pin', 'menu.read', async ({ env, me, body, request }) => {
  const s = await findStaffByPin(env, body.old_pin); if (!s || s.id !== me.id) { await audit(env, me.id, 'pin.change_failed'); fail(403, 'bad_old_pin', 'Старый PIN неверный'); }
  await setPin(env, me.id, body.new_pin, (request.headers.get('authorization') || '').slice(7));
  await audit(env, me.id, 'pin.change_own', 'staff', me.id);
  return { ok: true };
});
async function recovery(env) { return Object.assign({ email: 'vbatumi1@gmail.com', phone: '+995557420004' }, (await secretGet(env, 'recovery')) || {}); }
on('GET', '/api/owner/security', 'staff.manage', async ({ env, me }) => { ownerOnly(me); // доступы и PIN-коды — только владелец
  const c = await tgConf(env); const r = await recovery(env);
  const s = (await secretGet(env, 'tg')) || {};
  return { tg: { has_token: !!c.token, username: c.username || null, linked: !!c.chat, env: !!env.TG_TOKEN, subs: (s.subs || []).map((x) => ({ chat: x.chat, name: x.name, at: x.at, role: x.role || 'confirm' })) }, recovery: r, mail_ready: !!env.MAIL };
});
on('POST', '/api/owner/recovery', 'staff.manage', async ({ env, me, body }) => {
  const email = String(body.email || '').trim().slice(0, 120); const phone = String(body.phone || '').replace(/[^\d+]/g, '').slice(0, 20);
  if (email && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) fail(400, 'bad_email', 'Проверьте почту');
  await secretSet(env, 'recovery', { email, phone }); await audit(env, me.id, 'owner.recovery', 'settings', 'recovery', { email, phone });
  return { ok: true };
});
async function makeResetLink(env, staffId, origin) {
  const tok = randomHex(24); const exp = new Date(Date.now() + 30 * 60e3).toISOString().slice(0, 19).replace('T', ' ');
  await db(env).run('INSERT INTO pin_resets (hash, staff_id, expires_at) VALUES (?,?,?)', await sha256(tok), staffId, exp);
  return `${origin}/kassa/#reset=${tok}`;
}
// «Забыли PIN?» на экране входа: ссылка уходит владельцу в Telegram (и на почту, когда почта подключена)
on('POST', '/api/recover', null, async ({ env, request }) => {
  const D = db(env); const ip = request.headers.get('cf-connecting-ip') || 'local';
  const n = await D.one(`SELECT COUNT(*) AS n FROM pin_resets WHERE created_at > datetime('now', '-1 hour')`); if (n.n >= 3) fail(429, 'too_many', 'Ссылка уже отправлена. Новую можно запросить через час.');
  const owner = await D.one(`SELECT * FROM staff WHERE role = 'owner' AND active = 1 ORDER BY id LIMIT 1`); if (!owner) fail(404, 'no_owner', 'Владелец не найден');
  const link = await makeResetLink(env, owner.id, payOrigin(request)); const sent = [];
  const c = await tgConf(env);
  if (c.chat && await tgSend(env, c.chat, `🔑 Pizza Room: запрос на новый PIN владельца (IP ${ip}).\nСсылка действует 30 минут:\n${link}\n\nЕсли это были не вы — ничего не делайте.`)) sent.push('telegram');
  if (env.MAIL) { try { await sendMail(env, (await recovery(env)).email, 'Pizza Room — новый PIN владельца', `Ссылка для нового PIN (действует 30 минут):\n${link}\n\nЕсли это были не вы — ничего не делайте.`); sent.push('email'); } catch (e) {} }
  await audit(env, null, 'pin.recover_request', 'staff', owner.id, { ip, sent });
  if (!sent.length) fail(503, 'no_channel', 'Telegram-бот ещё не подключён — восстановить PIN можно только через Cloudflare (как в инструкции). Подключите бота в «Настройках».');
  return { ok: true, sent };
});
on('POST', '/api/recover/reset', null, async ({ env, body }) => {
  const r = await db(env).one('SELECT * FROM pin_resets WHERE hash = ?', await sha256(String(body.token || '')));
  if (!r || r.used || r.expires_at < isoNow()) fail(400, 'bad_link', 'Ссылка устарела или уже использована — запросите новую');
  await setPin(env, r.staff_id, body.pin);
  await db(env).run('UPDATE pin_resets SET used = 1 WHERE hash = ?', r.hash);
  await audit(env, r.staff_id, 'pin.recovered', 'staff', r.staff_id); await notify(env, '🔑 PIN владельца изменён по ссылке восстановления.');
  return { ok: true };
});
// Почта: заработает, когда домен будет в Cloudflare и в wrangler.toml появится привязка send_email «MAIL»
async function sendMail(env, to, subject, text) {
  const { EmailMessage } = await import('cloudflare:email');
  const from = env.MAIL_FROM || 'noreply@pizzaroom.ge';
  const raw = [`From: Pizza Room <${from}>`, `To: ${to}`, `Subject: =?UTF-8?B?${btoa(unescape(encodeURIComponent(subject)))}?=`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', 'Content-Transfer-Encoding: 8bit', '', text].join('\r\n');
  await env.MAIL.send(new EmailMessage(from, to, raw));
}
// Telegram: владелец вставляет токен бота из @BotFather, программа сама настраивает бота
on('POST', '/api/tg/connect', 'staff.manage', async ({ env, me, body, request }) => {
  const token = String(body.token || '').trim(); if (!/^\d{6,12}:[\w-]{30,}$/.test(token)) fail(400, 'bad_token', 'Это не похоже на токен бота. Скопируйте его из @BotFather целиком.');
  const who = await tgCall(token, 'getMe'); if (!who.ok) fail(400, 'bad_token', 'Telegram не принял токен — проверьте, что скопировали полностью.');
  const secret = randomHex(16); const code = randomHex(6); const origin = new URL(request.url).origin;
  const wh = await tgCall(token, 'setWebhook', { url: `${origin}/api/tg/hook/${secret}`, secret_token: secret, allowed_updates: ['message', 'callback_query'] });
  if (!wh.ok) fail(502, 'webhook', 'Не удалось подключить бота: ' + (wh.description || 'нет ответа от Telegram'));
  await tgCall(token, 'setMyCommands', { commands: [{ command: 'report', description: 'Отчёт за вчера' }, { command: 'today', description: 'Продажи сегодня' }, { command: 'cash', description: 'Сколько наличных в кассе' }, { command: 'advice', description: 'Советник: что сделать' }, { command: 'pin', description: 'Забыл PIN — ссылка на новый' }, { command: 'delivery_off', description: 'Доставку на паузу (нет курьеров)' }, { command: 'delivery_on', description: 'Включить доставку' }, { command: 'help', description: 'Что умеет бот' }] });
  const old = (await secretGet(env, 'tg')) || {};
  // новый бот: chat id в Telegram = id человека, он одинаковый для любого бота — сохраняем владельца и всех получателей;
  // каждому нужно только открыть нового бота и нажать «Start». Старого бота отключаем от программы.
  if (old.token && old.token !== token) { try { await tgCall(old.token, 'deleteWebhook', {}); } catch (e) {} }
  await secretSet(env, 'tg', { token, username: who.result.username, secret, code, chat: old.chat || null, subs: old.subs || [], subcodes: [] });
  await audit(env, me.id, 'tg.connect', 'settings', 'tg', { bot: who.result.username });
  return { username: who.result.username, link: `https://t.me/${who.result.username}?start=${code}` };
});
on('POST', '/api/tg/disconnect', 'staff.manage', async ({ env, me }) => {
  const c = (await secretGet(env, 'tg')) || {}; if (c.token) { try { await tgCall(c.token, 'deleteWebhook', {}); } catch (e) {} }
  await db(env).run(`DELETE FROM secrets WHERE key = 'tg'`); await audit(env, me.id, 'tg.disconnect'); return { ok: true };
});
on('POST', '/api/tg/sub-link', 'staff.manage', async ({ env, me, body }) => {
  const s = (await secretGet(env, 'tg')) || {}; if (!s.token || !s.username) fail(400, 'no_bot', 'Сначала подключите Telegram-бота');
  if ((s.subs || []).length >= 5) fail(400, 'too_many', 'Уже 5 получателей — сначала удалите кого-нибудь');
  const role = body && body.role === 'watch' ? 'watch' : 'confirm'; const code = randomHex(6); const keep = (s.subcodes || []).filter((x) => Date.now() - x.at < 48 * 3600e3).slice(-4); // несколько ссылок сразу — каждая на одного человека
  if (s.subcode && Date.now() - (s.subcode_at || 0) < 48 * 3600e3) keep.push({ code: s.subcode, at: s.subcode_at });
  await secretSet(env, 'tg', Object.assign({}, s, { subcodes: [...keep, { code, at: Date.now(), role }], subcode: null })); await audit(env, me.id, 'tg.sub_link', 'settings', 'tg');
  return { link: `https://t.me/${s.username}?start=o_${code}` };
});
on('POST', '/api/tg/sub-role', 'staff.manage', async ({ env, me, body }) => {
  const s = (await secretGet(env, 'tg')) || {}; const ch = String(body.chat || ''); const role = body.role === 'watch' ? 'watch' : 'confirm';
  await secretSet(env, 'tg', Object.assign({}, s, { subs: (s.subs || []).map((x) => String(x.chat) === ch ? Object.assign({}, x, { role }) : x) })); await audit(env, me.id, 'tg.sub_role', 'settings', 'tg', { chat: ch, role }); return { ok: true };
});
on('POST', '/api/tg/sub-remove', 'staff.manage', async ({ env, me, body }) => {
  const s = (await secretGet(env, 'tg')) || {}; const ch = String(body.chat || ''); const was = (s.subs || []).find((x) => String(x.chat) === ch);
  await secretSet(env, 'tg', Object.assign({}, s, { subs: (s.subs || []).filter((x) => String(x.chat) !== ch) }));
  if (was) { await tgSend(env, ch, 'Pizza Room: вы больше не получаете уведомления о заказах.'); await audit(env, me.id, 'tg.sub_remove', 'settings', 'tg', { name: was.name }); }
  return { ok: true };
});
on('POST', '/api/tg/test', 'staff.manage', async ({ env }) => { const c = await tgConf(env); if (!c.chat) fail(400, 'not_linked', 'Сначала откройте бота по ссылке и нажмите «Start»'); return { ok: await tgSend(env, c.chat, '✅ Pizza Room: бот работает. Сюда будут приходить отчёты, советы и ссылка для восстановления PIN.') }; });
async function todayText(env) {
  const t = tbDate(); const r = await db(env).one(`SELECT COUNT(*) AS n, COALESCE(SUM(total_tetri),0) AS s FROM sales WHERE date(datetime(created_at, ${TZ})) = ?`, t);
  const top = await db(env).all(`SELECT pr.name_ru, SUM(oi.qty) AS q FROM order_items oi JOIN sales p ON p.order_id = oi.order_id JOIN products pr ON pr.id = oi.product_id WHERE oi.qty > 0 AND date(datetime(p.created_at, ${TZ})) = ? GROUP BY oi.product_id ORDER BY q DESC LIMIT 5`, t);
  return `Сегодня ${t}: заказов ${r.n}, выручка ${(r.s / 100).toFixed(2)} ₾` + (top.length ? '\nТоп: ' + top.map((x) => `${x.name_ru} ×${x.q}`).join(', ') : '');
}
on('POST', '/api/tg/hook/:secret', null, async ({ env, params, body, request }) => {
  const c = (await secretGet(env, 'tg')) || {};
  if (!c.secret || params.secret !== c.secret || request.headers.get('x-telegram-bot-api-secret-token') !== c.secret) fail(403, 'forbidden', 'нет');
  if (body && body.callback_query) { // кнопка «Приняли заказ» в Telegram
    const q = body.callback_query; const ch = String(q.message && q.message.chat && q.message.chat.id || ''); const ok = ch && (ch === String(c.chat) || (c.subs || []).some((x) => String(x.chat) === ch));
    const id = Number(String(q.data || '').replace(/^ack:/, ''));
    if (!ok || !id) { await tgCall(c.token, 'answerCallbackQuery', { callback_query_id: q.id, text: 'Нет доступа' }); return { ok: true }; }
    const who = [q.from && q.from.first_name, q.from && q.from.last_name].filter(Boolean).join(' ') || 'кто-то';
    const was = await db(env).one('SELECT tg_ack_at, tg_ack_by FROM orders WHERE id = ?', id);
    if (was && !was.tg_ack_at) { await db(env).run(`UPDATE orders SET tg_ack_at = datetime('now'), tg_ack_by = ? WHERE id = ?`, who, id); await audit(env, null, 'tg.order_ack', 'order', id, { who });
      const to = [...new Set([c.chat, ...((c.subs || []).map((x) => x.chat))].filter(Boolean).map(String))]; await Promise.all(to.map((x) => tgSend(env, x, `✅ Заказ №${id} принял(а): ${who}`))); }
    await tgCall(c.token, 'answerCallbackQuery', { callback_query_id: q.id, text: was && was.tg_ack_at ? 'Уже принят: ' + (was.tg_ack_by || '') : 'Принято! Напоминаний больше не будет' });
    return { ok: true };
  }
  const m = body && body.message; if (!m || !m.chat) return { ok: true };
  const chat = String(m.chat.id); const text = String(m.text || '').trim(); const origin = new URL(request.url).origin;
  if (text.startsWith('/start')) {
    const code = text.split(/\s+/)[1] || '';
    if (c.code && code === c.code) { await secretSet(env, 'tg', Object.assign({}, c, { chat, code: null })); await audit(env, null, 'tg.linked', 'settings', 'tg', { chat });
      await tgSend(env, chat, '✅ Готово! Это бот Pizza Room только для владельца.\n\nКаждое утро в 9:00 — отчёт за вчера и советы. Команды:\n/today — продажи сегодня\n/report — отчёт за вчера\n/advice — что предлагает советник\n/pin — ссылка на новый PIN, если забыли'); await tgSendSound(env, chat).catch(() => {}); return { ok: true }; }
  }
  { // дополнительные получатели уведомлений о заказах
    const code = text.startsWith('/start') ? (text.split(/\s+/)[1] || '') : ''; const subs = c.subs || []; const isSub = subs.some((x) => String(x.chat) === chat);
    if (code.startsWith('o_') && chat !== String(c.chat)) {
      const okc = [...(c.subcodes || []), ...(c.subcode ? [{ code: c.subcode, at: c.subcode_at }] : [])].find((x) => code === 'o_' + x.code && Date.now() - (x.at || 0) < 48 * 3600e3);
      if (okc && subs.length < 5) {
        const name = [m.from && m.from.first_name, m.from && m.from.last_name].filter(Boolean).join(' ') || (m.from && m.from.username) || 'Telegram';
        await secretSet(env, 'tg', Object.assign({}, c, { subs: [...subs.filter((x) => String(x.chat) !== chat), { chat, name, at: isoNow(), role: okc.role || 'confirm' }], subcode: c.subcode === okc.code ? null : c.subcode, subcodes: (c.subcodes || []).filter((x) => x.code !== okc.code) })); await audit(env, null, 'tg.sub_added', 'settings', 'tg', { name });
        if ((okc.role || 'confirm') === 'watch') await tgSend(env, chat, '✅ Готово! Сюда будут приходить новые заказы Pizza Room — для контроля. Подтверждают заказы кассиры; если не подтвердят за 6 минут — придёт предупреждение.\nОтписаться: /stop');
        else { await tgSend(env, chat, '✅ Готово! Сюда будут приходить новые заказы Pizza Room. Под каждым — кнопка «✅ Приняли заказ».\nОтписаться: /stop'); await tgSendSound(env, chat); }
        if (c.chat) await tgSend(env, c.chat, `🔔 ${name} теперь получает уведомления о заказах.`);
      } else await tgSend(env, chat, 'Ссылка устарела или уже использована. Попросите владельца прислать новую.');
      return { ok: true };
    }
    if (isSub && chat !== String(c.chat)) {
      if (/^\/sound/.test(text)) { await tgSendSound(env, chat); return { ok: true }; }
      if (/^\/start/.test(text)) { const me2 = subs.find((x) => String(x.chat) === chat) || {}; // получатель открыл нового бота после замены — всё как раньше
        if ((me2.role || 'confirm') === 'watch') await tgSend(env, chat, '✅ Готово! Сюда будут приходить новые заказы Pizza Room — для контроля.\nОтписаться: /stop');
        else { await tgSend(env, chat, '✅ Готово! Сюда будут приходить новые заказы Pizza Room. Под каждым — кнопка «✅ Приняли заказ».\nОтписаться: /stop'); await tgSendSound(env, chat); }
        if (c.chat) await tgSend(env, c.chat, `🔔 ${me2.name || 'Получатель'} подключился к новому боту.`); return { ok: true }; }
      if (/^\/stop/.test(text)) { await secretSet(env, 'tg', Object.assign({}, c, { subs: subs.filter((x) => String(x.chat) !== chat) })); await tgSend(env, chat, 'Вы отписались от уведомлений о заказах.'); }
      else await tgSend(env, chat, 'Сюда приходят новые заказы Pizza Room. Отписаться: /stop');
      return { ok: true };
    }
  }
  if (!c.chat || chat !== String(c.chat)) { await tgSend(env, chat, 'Этот бот работает только для владельца Pizza Room.'); return { ok: true }; }
  const cmd = text.split(/[\s@]/)[0].toLowerCase();
  if (cmd === '/delivery_off' || cmd === '/delivery_on') { const on = cmd === '/delivery_off'; await setDpause(env, null, { on, reason: (text.split(/\s+/)[1] || 'couriers').toLowerCase() });
    await tgSend(env, chat, on ? '⏸ Доставка на паузе. На сайте — только самовывоз. Включить: /delivery_on' : '▶ Доставка снова работает.'); }
  else if (cmd === '/cash') { const cn = await cashNow(env); const cc = await cashConf(env); await tgSend(env, chat, `💵 В кассе сейчас ${(cn.tetri / 100).toFixed(2)} ₾ наличными.${cn.tetri >= cc.alert_tetri ? ' Пора забрать или сдать в банк.' : ''}`); }
  else if (cmd === '/sound') await tgSendSound(env, chat);
  else if (cmd === '/sound') await tgSendSound(env, chat);
  else if (cmd === '/today') await tgSend(env, chat, await todayText(env));
  else if (cmd === '/report') await tgSend(env, chat, await dailyJob(env, true));
  else if (cmd === '/advice') { const A = await advise(env); const act = A.items.filter((x) => x.kind !== 'info');
    await tgSend(env, chat, act.length ? `🤖 Советник (${act.length}):\n\n` + act.slice(0, 8).map((x) => '• ' + x.title.ru + '\n  ' + x.text.ru).join('\n\n') + `\n\nВключить одной кнопкой: ${origin}/kassa/` : '🤖 Сейчас предложений нет — всё в порядке.'); }
  else if (cmd === '/pin') { const owner = await db(env).one(`SELECT id FROM staff WHERE role = 'owner' AND active = 1 ORDER BY id LIMIT 1`);
    await tgSend(env, chat, `🔑 Ссылка для нового PIN владельца (30 минут):\n${await makeResetLink(env, owner.id, origin)}`); await audit(env, owner.id, 'pin.recover_request', 'staff', owner.id, { via: 'telegram' }); }
  else await tgSend(env, chat, 'Команды:\n/today — продажи сегодня\n/report — отчёт за вчера\n/advice — советник\n/delivery_off — доставку на паузу (нет курьеров)\n/delivery_off weather — пауза из-за погоды\n/delivery_on — включить доставку\n/pin — новый PIN владельца');
  return { ok: true };
});

// ───────── Лист ожидания «Скоро» ─────────
on('POST', '/api/public/waitlist', null, async ({ env, body, request }) => {
  const digits = String(body.phone || '').replace(/\D/g, '').replace(/^995/, '');
  if (!/^5\d{8}$/.test(digits)) fail(400, 'bad_phone', 'Проверьте номер: 9 цифр, начинается с 5');
  const cat = await db(env).one('SELECT id FROM categories WHERE id = ? AND soon = 1', String(body.category_id || '')); if (!cat) fail(400, 'bad_category', 'Раздел не найден');
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const n = await db(env).one(`SELECT COUNT(*) AS n FROM waitlist WHERE source_ip = ? AND created_at > datetime('now','-1 hour')`, ip); if (n.n >= 5) fail(429, 'too_many', 'Слишком много попыток');
  await db(env).run('INSERT INTO waitlist (phone, category_id, lang, source_ip) VALUES (?,?,?,?) ON CONFLICT(phone, category_id) DO NOTHING', '+995' + digits, cat.id, ['ka', 'en', 'ru'].includes(body.lang) ? body.lang : 'ka', ip);
  return { ok: true };
});
on('GET', '/api/waitlist', 'reports.view', async ({ env }) => db(env).all('SELECT w.*, c.name_ru FROM waitlist w JOIN categories c ON c.id = w.category_id ORDER BY w.id DESC LIMIT 500'));

// ───────── Кухня ─────────
// напитки на кухню не идут: повара готовят только пиццу (и суши, когда появятся) — напитки выдаёт кассир
// + пакет и салфетка (extras): их тоже выдаёт кассир
const DRINK_CATS = ['drinks', 'beer', 'wine', 'coffee', 'tea', 'extras']; const DRINK_SQL = DRINK_CATS.map((c) => `'${c}'`).join(',');
on('GET', '/api/kitchen', 'kitchen.view', async ({ env }) => {
  const rows = await db(env).all(`SELECT o.*, (SELECT fiscal_number FROM fiscal_receipts f WHERE f.order_id = o.id) AS rno FROM orders o WHERE o.id > (SELECT COALESCE(MAX(id), 0) - 400 FROM orders) AND o.status != 'cancelled' AND o.ready_at IS NULL
    AND (o.sent_at IS NOT NULL OR o.paid_at IS NOT NULL OR (o.channel = 'site' AND o.accepted_at IS NOT NULL))
    AND (COALESCE(o.sent_at, o.paid_at, o.created_at) > datetime('now','-4 hours') OR (o.want_at IS NOT NULL AND o.want_at > datetime('now','-4 hours')))
    AND EXISTS (SELECT 1 FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.order_id = o.id AND oi.qty > 0 AND p.category_id NOT IN (${DRINK_SQL}))
    AND NOT EXISTS (SELECT 1 FROM order_stages s WHERE s.order_id = o.id AND s.stage = 'ready') ORDER BY COALESCE(${START_SQL}, o.sent_at, o.paid_at, o.created_at)`);
  if (!rows.length) return [];
  const [items] = await Promise.all([db(env).all(`SELECT oi.order_id, oi.qty, oi.mods, p.name_ka, p.name_ru, p.category_id FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE oi.qty > 0 AND p.category_id NOT IN (${DRINK_SQL}) AND oi.order_id IN (${rows.map(() => '?').join(',')})`, ...rows.map((r) => r.id)), withStages(env, rows)]);
  const nowS = isoNow().slice(0, 19).replace('T', ' ');
  return rows.map((o) => ({ id: o.id, no: o.rno || null, want_at: o.want_at, start_at: startAtOf(o), later: !!(o.want_at && !o.cooking_at && startAtOf(o) > nowS), cooking: !!o.cooking_at, paid: !!o.paid_at || o.pay_state === 'paid', test: !!o.is_test, channel: o.channel, external_id: o.external_id, mode: o.mode, note: o.channel === 'site' ? o.note : o.note, since: o.sent_at || o.paid_at || o.created_at, items: items.filter((i) => i.order_id === o.id).map((i) => Object.assign(i, { mods: modsParse(i.mods) })) }));
});

// ───────── Печать на кухню: программа на компьютере кассы забирает заказы и печатает бланк ─────────
// Ключ программы: создаёт владелец/менеджер в «Настройках» (показывается один раз), хранится только хэш.
async function printAuth(env, request) {
  const k = String(request.headers.get('x-print-key') || ''); const c = await secretGet(env, 'print_key');
  if (!k || !c || c.hash !== await sha256(k)) fail(401, 'bad_key', 'Неверный ключ принтера — создайте новый в «Настройках»');
  const now = isoNow(); // «последний раз на связи» — пишем не чаще раза в минуту
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('print_seen', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value WHERE settings.value < ?`, now,
    new Date(Date.now() - 60e3).toISOString().slice(0, 19).replace('T', ' '));
  return c;
}
// Заказ «ко времени»: кухня начинает за 20 минут (самовывоз) или за 40 минут (доставка) до нужного времени
const LEAD_SQL = `CASE WHEN o.mode = 'delivery' THEN 40 ELSE 20 END`;
const START_SQL = `datetime(o.want_at, '-' || ${LEAD_SQL} || ' minutes')`;
const startAtOf = (o) => o.want_at ? new Date(Date.parse(o.want_at.replace(' ', 'T') + 'Z') - (o.mode === 'delivery' ? 40 : 20) * 60e3).toISOString().slice(0, 19).replace('T', ' ') : null;
const PCH = { hall: 'დარბაზი', takeaway: 'წასაღები', site: 'საიტი', delivery: 'მიტანა', wolt: 'WOLT', glovo: 'GLOVO', bolt: 'BOLT' };
function tbsTime(iso) { const d = new Date(String(iso).replace(' ', 'T') + 'Z'); d.setUTCHours(d.getUTCHours() + 4); return d.toISOString().slice(11, 16); }
async function kitchenTickets(env, onlyNew, limit = 10, only = null) {
  const c = await secretGet(env, 'print_key'); const from = (c && c.from) || isoNow();
  // only = список заказов для повторной печати чека кассира (кнопка «печать чека» с телефона)
  const rows = only ? (only.length ? await db(env).all(`SELECT o.*, f.fiscal_number AS rno FROM orders o LEFT JOIN fiscal_receipts f ON f.order_id = o.id WHERE o.status != 'cancelled' AND o.id IN (${only.map(() => '?').join(',')})`, ...only) : []) : await db(env).all(`SELECT o.*, f.fiscal_number AS rno FROM orders o LEFT JOIN fiscal_receipts f ON f.order_id = o.id WHERE o.id > (SELECT COALESCE(MAX(id), 0) - 400 FROM orders) AND o.status != 'cancelled'
    AND (o.sent_at IS NOT NULL OR o.paid_at IS NOT NULL OR (o.channel = 'site' AND o.accepted_at IS NOT NULL))
    AND (COALESCE(o.sent_at, o.paid_at, o.accepted_at) > datetime('now','-4 hours') OR (o.want_at IS NOT NULL AND o.want_at > datetime('now','-4 hours'))) AND COALESCE(o.sent_at, o.paid_at, o.accepted_at) > ?
    AND (o.want_at IS NULL OR ${START_SQL} <= datetime('now')) -- заказ ко времени печатается только когда пора готовить
    AND o.id NOT IN (SELECT order_id FROM voids)
    AND EXISTS (SELECT 1 FROM order_items oi WHERE oi.order_id = o.id AND oi.qty > 0)
    ${onlyNew ? 'AND NOT EXISTS (SELECT 1 FROM kitchen_prints k WHERE k.order_id = o.id)' : ''} ORDER BY COALESCE(o.sent_at, o.paid_at, o.accepted_at) LIMIT ${limit}`, from);
  if (!rows.length) return [];
  const items = await db(env).all(`SELECT oi.order_id, oi.product_id, oi.qty, oi.unit_price_tetri, oi.mods, p.name_ka, p.name_ru, p.size, p.category_id FROM order_items oi JOIN products p ON p.id = oi.product_id
    WHERE oi.qty > 0 AND oi.order_id IN (${rows.map(() => '?').join(',')}) ORDER BY oi.id`, ...rows.map((r) => r.id));
  const pays = await db(env).all(`SELECT order_id, method, card_tetri FROM payments WHERE order_id IN (${rows.map(() => '?').join(',')})`, ...rows.map((r) => r.id)).catch(() => []);
  const jobs = [];
  for (const o of rows) {
    const mine = items.filter((i) => i.order_id === o.id);
    const g = {}; mine.forEach((i) => { const k = (i.name_ka || i.name_ru) + (i.size ? ' ' + String(i.size).replace(/см/g, 'სმ').replace(/(\d)\s*л\b|(\d)\s*л$/g, '$1$2 ლ') : '');
      const md = modsParse(i.mods); const kk = k + modsKey(md);
      g[kk] = g[kk] || { n: k, q: 0, sum: 0, d: DRINK_CATS.includes(i.category_id), md }; g[kk].q += i.qty; g[kk].sum += i.qty * i.unit_price_tetri; });
    const all = Object.values(g); const food = all.filter((x) => !x.d);
    const mode = o.channel === 'site' ? (o.mode === 'pickup' ? 'წასაღები' : 'მიტანა') : '';
    const plat = ['wolt', 'glovo', 'bolt'].includes(o.channel);
    const chan = (PCH[o.channel] || o.channel) + (o.external_id ? ' #' + o.external_id : '') + (mode ? ' · ' + mode : '');
    const paid = !!o.paid_at || o.pay_state === 'paid'; const pm = pays.find((p) => p.order_id === o.id);
    const how = !pm ? '' : pm.method === 'cash' ? (pm.card_tetri ? 'ნაღდი + ბარათი' : 'ნაღდით') : pm.method === 'card' ? 'ბარათით' : pm.method === 'platform' ? (PCH[o.channel] || 'პლატფორმა') : 'ონლაინ';
    const at = o.sent_at || o.paid_at || o.accepted_at; const no = String(o.rno || o.id);
    const wantT = o.want_at ? tbsTime(o.want_at) : '';
    // ── 1) КУХНЯ: крупно номер, пиццы и изменения; сверху метка «სამზარეულო», чтобы не путать с чеками кассы
    const L = [{ t: 'სამზარეულო', s: 14, b: 1, a: 'c', inv: 1 }];
    if (o.is_test) L.push({ t: 'ტესტი', s: 14, b: 1, a: 'c', inv: 1 });
    if (o.meal) L.push({ t: o.meal === 'staff' ? 'თანამშრომელი · ყუთის გარეშე' : 'სატესტო პიცა', s: 14, b: 1, a: 'c', inv: 1 });
    L.push({ t: '# ' + no, s: 40, b: 1, a: 'c' });
    L.push({ t: chan, s: 16, b: 1, a: 'c', inv: plat ? 1 : 0 });
    if (wantT) L.push({ t: '⏰ ' + wantT + '-ისთვის', s: 30, b: 1, a: 'c', inv: 1 }, { t: o.mode === 'delivery' ? 'მიტანა' : 'კლიენტი მოვა', s: 11, a: 'c' });
    L.push({ t: paid ? '✓ გადახდილია' : 'გადაუხდელი', s: 13, b: 1, a: 'c' });
    L.push({ t: tbsTime(at), s: 11, a: 'c' }, { line: 1 });
    food.forEach((x, i) => { if (i) L.push({ line: 1 });
      L.push({ t: x.q + ' × ' + x.n, s: 19, b: 1 });
      // изменения — под своей пиццей, белым по чёрному: повар не перепутает
      if (x.md) { if (x.md.rm.length) L.push({ t: '(-) გარეშე: ' + x.md.rm.map((r) => r.ka).join(', '), s: 17, b: 1, inv: 1 });
        if (x.md.add.length) L.push({ t: '(+) დამატებით: ' + x.md.add.map((a) => a.ka).join(', '), s: 17, b: 1, inv: 1 }); } });
    const pzN = food.reduce((t, x) => t + x.q, 0);
    L.push({ line: 1 }, { t: 'სულ პიცა: ' + pzN, s: 13, b: 1, a: 'r' });
    if (o.note) L.push({ line: 1 }, { t: '>> ' + String(o.note).slice(0, 300), s: 14, b: 1 });
    L.push({ t: 'შიდა #' + o.id, s: 8, a: 'c' });
    // 1) бланк на кухню — только пиццы (если в заказе одни напитки — на кухню ничего не печатаем)
    if (food.length && !only) jobs.push({ id: o.id, no, kind: 'kitchen', lines: L });
    if (o.meal) continue; // сотрудникам/тест — только бланк на кухню
    // ── 2) КАССА и 3) КЛИЕНТ: позиция жирно, цена — справа отдельной строкой (ровный столбик), изменения — с отступом
    const T = withTotals(Object.assign({}, o, { items: mine }));
    const gel = (t) => (t / 100).toFixed(2) + ' ₾';
    const body = [];
    all.forEach((x, i) => { if (i) body.push({ t: ' ', s: 4 });
      body.push({ t: x.q + ' × ' + x.n, s: 13, b: 1 }, { t: gel(x.sum), s: 13, b: 1, a: 'r' });
      if (x.md) { x.md.rm.forEach((r) => body.push({ t: '(-) გარეშე: ' + r.ka, s: 11, b: 1 })); x.md.add.forEach((a) => body.push({ t: '(+) ' + a.ka + ' · ' + gel(a.p * x.q), s: 11, b: 1 })); } });
    body.push({ line: 1 });
    if (T.discount_tetri) body.push({ t: 'ფასდაკლება  −' + gel(T.discount_tetri), s: 12, a: 'r' });
    if (o.delivery_fee_tetri) body.push({ t: 'მიტანა  ' + gel(o.delivery_fee_tetri), s: 12, a: 'r' });
    body.push({ t: 'სულ: ' + gel(T.total_tetri), s: 24, b: 1, a: 'r' });
    body.push({ t: paid ? '✓ გადახდილია' + (how ? ' · ' + how : '') : 'გადასახდელია', s: 14, b: 1, a: 'c' });
    const who = [];
    if (o.customer_name || o.customer_phone) who.push({ t: [o.customer_name, o.customer_phone].filter(Boolean).join(' · '), s: 12, b: 1 });
    if (o.address) who.push({ t: String(o.address).slice(0, 200), s: 12 });
    if (o.note) who.push({ t: '>> ' + String(o.note).slice(0, 300), s: 12 });
    const K = [{ t: 'სალარო', s: 14, b: 1, a: 'c', inv: 1 }];
    if (o.is_test) K.push({ t: 'ტესტი', s: 14, b: 1, a: 'c', inv: 1 });
    K.push({ t: '# ' + no, s: 34, b: 1, a: 'c' }, { t: chan, s: 14, b: 1, a: 'c' });
    if (wantT) K.push({ t: wantT + '-ისთვის', s: 16, b: 1, a: 'c' });
    K.push({ t: tbsTime(at), s: 10, a: 'c' }, { line: 1 }, ...body);
    if (who.length) K.push({ line: 1 }, ...who);
    jobs.push({ id: o.id, no, kind: 'cashier', lines: K });
    if (!only && !plat) { // Wolt/Glovo: курьеру чек не нужен — только чек кассира
      const d = new Date(String(at).replace(' ', 'T') + 'Z'); d.setUTCHours(d.getUTCHours() + 4); const dt = d.toISOString(); const day = dt.slice(8, 10) + '.' + dt.slice(5, 7) + '.' + dt.slice(0, 4) + '  ' + dt.slice(11, 16);
      const C = [{ img: 'logo', t: 'PIZZA ROOM', s: 28, b: 1, a: 'c' }, { t: 'შპს პიცარუმი · ს/კ 445521016', s: 9, a: 'c' }, { t: 'ბათუმი, ზ. გორგილაძის 88 · Batumi Mall', s: 9, a: 'c' }, { t: '+995 514 88 88 00 · pizzaroom.ge', s: 9, a: 'c' }, { line: 1 }];
      if (o.is_test) C.push({ t: 'ტესტი', s: 14, b: 1, a: 'c', inv: 1 });
      C.push({ t: 'შეკვეთა · Order', s: 10, a: 'c' }, { t: '# ' + no, s: 30, b: 1, a: 'c' }, { t: chan, s: 12, a: 'c' }, { t: day, s: 10, a: 'c' }, { line: 1 }, ...body);
      if (o.address || o.customer_phone) C.push({ line: 1 }, ...who.filter((w) => !String(w.t).startsWith('>>')));
      C.push({ line: 1 }, { t: 'გმადლობთ! · Thank you!', s: 11, b: 1, a: 'c' }, { t: 'მოგეწონათ? შეგვაფასეთ Google-ზე ან Yandex-ზე', s: 12, b: 1, a: 'c' }, { img: 'review-qr', t: 'pizzaroom.ge/review', s: 11, b: 1, a: 'c' }, { t: 'დაასკანერეთ კოდი ★★★★★', s: 10, a: 'c' }, { t: 'შეუკვეთეთ ონლაინ: pizzaroom.ge', s: 10, a: 'c' });
      jobs.push({ id: o.id, no, kind: 'client', lines: C }); }
  }
  return jobs;
}
// старая программа печати не знает картинок — ей вместо логотипа крупная надпись PIZZA ROOM
function logoFix(j, v) { if (v >= 2) return j; j.lines = j.lines.map((x) => (x.img ? { t: x.t, s: x.s, b: x.b, a: x.a } : x)); return j; }
on('GET', '/api/print/kitchen', null, async ({ env, request }) => {
  await printAuth(env, request);
  const agentV = Number(request.headers.get('x-agent-v') || 1); // v2+ умеет печатать логотип-картинку
  const out = (await kitchenTickets(env, true)).map((j) => logoFix(j, agentV));
  const rc = await rcQueue(env); if (rc.length) out.push(...(await kitchenTickets(env, false, 20, rc)).filter((j) => j.kind === 'cashier'));
  const t = await db(env).one(`SELECT value FROM settings WHERE key = 'print_test'`);
  if (t) out.unshift({ id: 0, no: 'TEST', lines: [{ t: 'PIZZA ROOM', s: 22, b: 1, a: 'c' }, { t: 'სატესტო ბეჭდვა', s: 13, a: 'c' }, { line: 1 },
    { t: '2 × პეპერონი', s: 17, b: 1 }, { t: '1 × მარგარიტა', s: 17, b: 1 }, { line: 1 }, { t: 'ქართული · English — OK', s: 11, a: 'c' }, { t: tbsTime(isoNow()), s: 10, a: 'c' }] });
  return out;
});
on('POST', '/api/print/kitchen/:id/done', null, async ({ env, request, params }) => {
  await printAuth(env, request); const id = Number(params.id);
  if (id === 0) await db(env).run(`DELETE FROM settings WHERE key = 'print_test'`);
  else { await db(env).run('INSERT OR IGNORE INTO kitchen_prints (order_id) VALUES (?)', int(params.id, 'id')); const rc = await rcQueue(env); if (rc.includes(id)) await rcSave(env, rc.filter((x) => x !== id)); }
  return { ok: true };
});
// повторный чек кассира на принтер кассы (с телефона window.print() не работает)
async function rcQueue(env) { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'print_rc'`); try { return r ? JSON.parse(r.value).filter(Number.isInteger) : []; } catch (e) { return []; } }
async function rcSave(env, a) { await db(env).run(`INSERT INTO settings (key, value) VALUES ('print_rc', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(a.slice(-20))); }
on('POST', '/api/print/receipt/:id', 'kitchen.view', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); const c = await secretGet(env, 'print_key'); if (!c) fail(409, 'no_printer', 'Принтер кассы не подключён');
  const o = await db(env).one('SELECT id FROM orders WHERE id = ?', id); if (!o) fail(404, 'not_found', 'Заказ не найден');
  const printed = await db(env).one('SELECT 1 AS x FROM kitchen_prints WHERE order_id = ?', id);
  if (!printed && (await kitchenTickets(env, true, 50)).some((j) => j.id === id)) return { ok: true, auto: true }; // и так сейчас напечатается
  const rc = await rcQueue(env); if (!rc.includes(id)) await rcSave(env, [...rc, id]);
  await audit(env, me.id, 'print.receipt', 'order', id); return { ok: true };
});
on('POST', '/api/print/error', null, async ({ env, request, body }) => {
  await printAuth(env, request); const msg = String(body.msg || '').slice(0, 200);
  const prev = await db(env).one(`SELECT value FROM settings WHERE key = 'print_err'`);
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('print_err', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ at: isoNow(), msg }));
  if (!prev || JSON.parse(prev.value).at < new Date(Date.now() - 30 * 60e3).toISOString().slice(0, 19).replace('T', ' ')) await notify(env, '🖨 Принтер кухни: ' + msg);
  return { ok: true };
});
on('GET', '/api/print/status', 'kitchen.view', async ({ env }) => {
  const test = !!(await testMode(env));
  const c = await secretGet(env, 'print_key'); if (!c) return { configured: false, test };
  const s = await db(env).one(`SELECT value FROM settings WHERE key = 'print_seen'`); const e = await db(env).one(`SELECT value FROM settings WHERE key = 'print_err'`);
  const pending = new Set((await kitchenTickets(env, true, 50)).map((j) => j.id)).size; const seen = s ? s.value : null;
  const err = e ? JSON.parse(e.value) : null;
  return { configured: true, test, seen_at: seen, online: !!seen && seen > new Date(Date.now() - 3 * 60e3).toISOString().slice(0, 19).replace('T', ' '), pending,
    error: err && seen && err.at >= seen ? err.msg : null, created_at: c.at };
});
on('POST', '/api/print/key', 'settings.edit', async ({ env, me }) => {
  if (!['owner', 'manager'].includes(me.role)) fail(403, 'owner_only', 'Только владелец или администратор');
  const key = 'PR-' + randomHex(12).toUpperCase(); await secretSet(env, 'print_key', { hash: await sha256(key), at: isoNow(), from: isoNow(), by: me.id });
  await db(env).run(`DELETE FROM settings WHERE key IN ('print_seen','print_err')`);
  await audit(env, me.id, 'print.key', 'settings', 'print'); if (me.role !== 'owner') await notify(env, `🖨 Подключена программа печати (новый ключ) — ${me.name}.`); return { key };
});
on('POST', '/api/print/test', 'kitchen.view', async ({ env }) => {
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('print_test', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, isoNow()); return { ok: true };
});
on('POST', '/api/print/kitchen/:id/again', 'kitchen.view', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); await db(env).run('DELETE FROM kitchen_prints WHERE order_id = ?', id);
  await audit(env, me.id, 'print.again', 'order', id); return { ok: true };
});

// ───────── Тестовый режим (владелец): заказы помечаются тестовыми и потом удаляются одной кнопкой ─────────
async function testMode(env) { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'test_mode'`).catch(() => null); return r ? JSON.parse(r.value) : null; }
const ownerOnly = (me) => { if (me.role !== 'owner') fail(403, 'owner_only', 'Только владелец'); };
async function testSummary(env) {
  const r = await db(env).one(`SELECT (SELECT COUNT(*) FROM orders WHERE is_test = 1) AS orders, (SELECT COALESCE(SUM(p.total_tetri),0) FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 1) AS total_tetri,
    (SELECT COUNT(*) FROM shifts WHERE is_test = 1) AS shifts, (SELECT COUNT(*) FROM stock_moves m JOIN orders o ON o.id = m.order_id WHERE o.is_test = 1) AS moves`);
  return Object.assign({ mode: await testMode(env) }, r);
}
on('GET', '/api/test', 'settings.edit', async ({ env, me }) => { ownerOnly(me); return testSummary(env); });
on('POST', '/api/test/mode', 'settings.edit', async ({ env, me, body }) => {
  ownerOnly(me);
  ownerOnly(me);
  if (body.on) await db(env).run(`INSERT INTO settings (key, value) VALUES ('test_mode', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ since: isoNow(), by: me.id }));
  else { await db(env).run(`DELETE FROM settings WHERE key = 'test_mode'`); await db(env).run('UPDATE shifts SET is_test = 0 WHERE is_test = 1 AND closed_at IS NULL'); }
  await audit(env, me.id, body.on ? 'test.on' : 'test.off', 'settings', 'test_mode');
  await notify(env, body.on ? '🧪 Включён тестовый режим: новые заказы будут тестовыми.' : '✅ Тестовый режим выключен: заказы снова настоящие.');
  return testSummary(env);
});
// Защита от удаления снимается только на время этой операции и сразу возвращается (всё в одной транзакции)
const GUARDS = [['voids_no_delete', 'voids', 'voids are immutable'], ['pay_no_delete', 'payments', 'payments are immutable'], ['moves_no_delete', 'stock_moves', 'stock moves are immutable'], ['fiscal_no_delete', 'fiscal_receipts', 'fiscal receipts are immutable'],
  ['approvals_no_delete', 'approvals', 'approvals are immutable'], ['orders_no_delete', 'orders', 'orders cannot be deleted, cancel instead'], ['items_no_delete', 'order_items', 'order items cannot be deleted']];
on('POST', '/api/test/purge', 'settings.edit', async ({ env, me, body }) => {
  ownerOnly(me); if (body.confirm !== 'DELETE') fail(400, 'confirm', 'Нужно подтверждение');
  const D = db(env); const before = await testSummary(env);
  if (!before.orders && !before.shifts) return before;
  const T = 'SELECT id FROM orders WHERE is_test = 1';
  const freeShifts = `SELECT id FROM shifts WHERE is_test = 1 AND id NOT IN (SELECT shift_id FROM orders WHERE shift_id IS NOT NULL AND is_test = 0) AND id NOT IN (SELECT p.shift_id FROM payments p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0 AND p.shift_id IS NOT NULL)`;
  await D.batch([
    ...GUARDS.map(([n]) => D.stmt(`DROP TRIGGER IF EXISTS ${n}`)),
    D.stmt(`DELETE FROM stock_moves WHERE order_id IN (${T})`), D.stmt(`DELETE FROM kitchen_prints WHERE order_id IN (${T})`), D.stmt(`DELETE FROM online_pays WHERE order_id IN (${T})`), D.stmt(`DELETE FROM order_stages WHERE order_id IN (${T})`),
    D.stmt(`DELETE FROM receivables WHERE order_id IN (${T})`), D.stmt(`DELETE FROM approvals WHERE order_id IN (${T})`), D.stmt(`DELETE FROM fiscal_receipts WHERE order_id IN (${T})`),
    D.stmt(`DELETE FROM voids WHERE order_id IN (${T})`), D.stmt(`DELETE FROM payments WHERE order_id IN (${T})`), D.stmt(`DELETE FROM order_items WHERE order_id IN (${T})`), D.stmt(`DELETE FROM orders WHERE is_test = 1`),
    D.stmt(`DELETE FROM cash_moves WHERE shift_id IN (SELECT id FROM shifts WHERE is_test = 1)`), D.stmt(`DELETE FROM shifts WHERE id IN (${freeShifts}) AND closed_at IS NOT NULL`), // открытую смену не трогаем — кассир продолжает работать
    D.stmt(`DELETE FROM settings WHERE key IN ('print_test','cash_reminded')`),
    ...GUARDS.map(([n, t, msg]) => D.stmt(`CREATE TRIGGER IF NOT EXISTS ${n} BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${msg}'); END`))
  ]);
  await audit(env, me.id, 'test.purge', 'orders', null, { orders: before.orders, total_tetri: before.total_tetri, shifts: before.shifts });
  await notify(env, `🧪 Удалены тестовые заказы: ${before.orders} шт. на ${(before.total_tetri / 100).toFixed(2)} ₾. Склад и касса пересчитаны.`);
  return testSummary(env);
});

// ───────── Старт «с чистого листа»: один раз удалить ВСЕ пробные продажи до запуска (только владелец, с подтверждением) ─────────
async function salesResetInfo(env) {
  const D = db(env); const done = await D.one(`SELECT value FROM settings WHERE key = 'sales_reset'`);
  const r = await D.one(`SELECT COUNT(*) AS orders, MIN(created_at) AS first_at, MAX(created_at) AS last_at, (SELECT COALESCE(SUM(total_tetri),0) FROM payments) AS total_tetri,
    (SELECT COUNT(*) FROM shifts WHERE closed_at IS NOT NULL) AS shifts, (SELECT COUNT(*) FROM orders WHERE channel = 'site') AS site_orders FROM orders`);
  return Object.assign({ done: done ? JSON.parse(done.value) : null }, r);
}
on('GET', '/api/sales-reset', 'settings.edit', async ({ env, me }) => { ownerOnly(me); return salesResetInfo(env); });
on('POST', '/api/sales-reset', 'settings.edit', async ({ env, me, body }) => {
  ownerOnly(me); const info = await salesResetInfo(env);
  if (info.done) fail(409, 'already_done', 'Пробные продажи уже удалены ' + String(info.done.at || '').slice(0, 10) + '. Повторно удалять продажи нельзя — это защита настоящей выручки.');
  if (String(body.confirm || '').trim().toUpperCase() !== 'УДАЛИТЬ') fail(400, 'confirm', 'Впишите слово УДАЛИТЬ');
  if (Number(body.orders) !== info.orders) fail(409, 'changed', 'Пока вы подтверждали, появились новые заказы — откройте окно ещё раз');
  const D = db(env); const cut = await D.one(`SELECT datetime('now') AS t`); const C = cut.t;
  const T = `SELECT id FROM orders WHERE created_at <= '${C}'`;
  const shiftsGone = `SELECT id FROM shifts WHERE closed_at IS NOT NULL AND closed_at <= '${C}'`;
  await D.batch([
    ...GUARDS.map(([n]) => D.stmt(`DROP TRIGGER IF EXISTS ${n}`)),
    D.stmt(`DELETE FROM stock_moves WHERE order_id IN (${T})`), D.stmt(`DELETE FROM kitchen_prints WHERE order_id IN (${T})`), D.stmt(`DELETE FROM online_pays WHERE order_id IN (${T})`), D.stmt(`DELETE FROM order_stages WHERE order_id IN (${T})`),
    D.stmt(`DELETE FROM receivables WHERE order_id IN (${T})`), D.stmt(`DELETE FROM approvals WHERE order_id IN (${T})`), D.stmt(`DELETE FROM fiscal_receipts WHERE order_id IN (${T})`),
    D.stmt(`DELETE FROM voids WHERE order_id IN (${T})`), D.stmt(`DELETE FROM payments WHERE order_id IN (${T})`), D.stmt(`DELETE FROM order_items WHERE order_id IN (${T})`), D.stmt(`DELETE FROM orders WHERE id IN (${T})`),
    D.stmt(`DELETE FROM cash_moves WHERE shift_id IN (${shiftsGone})`), D.stmt(`DELETE FROM shifts WHERE id IN (${shiftsGone}) AND id NOT IN (SELECT shift_id FROM orders WHERE shift_id IS NOT NULL) AND id NOT IN (SELECT shift_id FROM payments WHERE shift_id IS NOT NULL)`),
    D.stmt(`DELETE FROM settings WHERE key IN ('print_test','cash_reminded')`),
    D.stmt(`INSERT INTO settings (key, value) VALUES ('sales_reset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ at: C, by: me.id, orders: info.orders, total_tetri: info.total_tetri })),
    ...GUARDS.map(([n, t, msg]) => D.stmt(`CREATE TRIGGER IF NOT EXISTS ${n} BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${msg}'); END`))
  ]);
  await audit(env, me.id, 'sales.reset', 'orders', null, { orders: info.orders, total_tetri: info.total_tetri, shifts: info.shifts, before: C });
  await notify(env, `🧹 Удалены все пробные продажи до запуска: ${info.orders} заказов на ${(info.total_tetri / 100).toFixed(2)} ₾ (${me.name}). С этого момента считаются только настоящие продажи.`);
  return salesResetInfo(env);
});

// ───────── Клиенты (по телефону) ─────────
// скрытые из базы клиенты (тестовые номера и т.п.) — заказы и деньги не меняются, вернуть можно
const hiddenClients = async (env) => { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'hidden_clients'`).catch(() => null); try { return r ? JSON.parse(r.value) : []; } catch (e) { return []; } };
on('GET', '/api/customers/hidden', 'reports.view', async ({ env }) => ({ phones: await hiddenClients(env) }));
on('POST', '/api/customers/hide', 'payroll.manage', async ({ env, me, body }) => {
  if (me.role !== 'owner') fail(403, 'forbidden', 'Удалять клиентов из базы может только владелец');
  const ph = String(body.phone || '').trim(); if (!ph || ph.length > 40) fail(400, 'bad_phone', 'Нет телефона');
  const L = new Set(await hiddenClients(env)); if (body.hide === false) L.delete(ph); else L.add(ph);
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('hidden_clients', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify([...L]));
  await audit(env, me.id, body.hide === false ? 'customer.unhide' : 'customer.hide', 'customer', null, { phone: ph }); return { ok: true, phones: [...L] };
});
on('GET', '/api/customers', 'reports.view', async ({ env }) => { // все, кто хоть раз заказывал (сайт, касса, телефон) — даже если заказ ещё не оплачен
  const rows = await db(env).all(`WITH g AS (SELECT o.customer_phone AS ph, COUNT(DISTINCT o.id) AS orders, SUM(CASE WHEN o.status = 'paid' THEN 1 ELSE 0 END) AS paid_orders,
      COALESCE(SUM(p.total_tetri), 0) AS total_tetri, MAX(o.id) AS last_id, MIN(o.created_at) AS first_at, MAX(o.created_at) AS last_at, SUM(CASE WHEN o.channel = 'site' THEN 1 ELSE 0 END) AS site_orders
    FROM orders o LEFT JOIN sales p ON p.order_id = o.id WHERE o.customer_phone IS NOT NULL AND o.customer_phone != '' AND COALESCE(o.is_test, 0) = 0 GROUP BY o.customer_phone)
    SELECT g.ph AS phone, o.customer_name AS name, o.address AS address, g.orders, g.paid_orders, g.total_tetri, g.first_at, g.last_at, g.site_orders
    FROM g JOIN orders o ON o.id = g.last_id ORDER BY g.last_at DESC LIMIT 2000`);
  const H = new Set(await hiddenClients(env)); return rows.filter((r) => !H.has(r.phone));
});

// ───────── Прогноз склада: на сколько дней хватит и что заказать ─────────
on('GET', '/api/stock/forecast', 'stock.view', async ({ env, url }) => {
  const days = Math.min(60, Math.max(3, Number(url.searchParams.get('days')) || 14));
  const rows = await db(env).all(`SELECT i.id, i.name, i.unit, i.min_stock, i.cost_per_1000_tetri, s.qty AS stock,
      COALESCE((SELECT -SUM(delta) FROM stock_moves m WHERE m.ingredient_id = i.id AND m.kind IN ('sale','writeoff') AND m.created_at > datetime('now', ?)), 0) AS used
    FROM ingredients i JOIN stock_levels s ON s.id = i.id WHERE i.archived = 0 ORDER BY i.name`, `-${days} days`);
  return rows.map((r) => { const perDay = r.used / days; const daysLeft = perDay > 0 ? Math.max(0, r.stock) / perDay : null;
    const need7 = Math.max(0, Math.ceil(perDay * 7 * 1.15 - Math.max(0, r.stock)), r.stock < r.min_stock ? r.min_stock - r.stock : 0);
    return Object.assign(r, { per_day: Math.round(perDay), days_left: daysLeft == null ? null : Math.round(daysLeft * 10) / 10, buy_qty: need7, buy_tetri: Math.round(need7 * r.cost_per_1000_tetri / 1000) }); });
});

// ───────── Филиалы (основа для сети) ─────────
on('GET', '/api/branches', 'menu.read', async ({ env }) => db(env).all('SELECT * FROM branches ORDER BY sort, id'));
on('POST', '/api/branches', 'staff.manage', async ({ env, me, body }) => {
  const name = String(body.name_ru || '').trim(); if (!name) fail(400, 'no_name', 'Введите название филиала');
  const id = body.id || newId('br', body.name_en || name);
  await db(env).run(`INSERT INTO branches (id, name_ru, name_ka, name_en, address, phone, lat, lng, sort) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, address = excluded.address, phone = excluded.phone, lat = excluded.lat, lng = excluded.lng, sort = excluded.sort`,
    id, name, body.name_ka || name, body.name_en || name, body.address || null, body.phone || null, body.lat ?? null, body.lng ?? null, int(body.sort ?? 50, 'sort'));
  await audit(env, me.id, 'branch.save', 'branch', id, body);
  return { id };
});

// ───────── Каталог: разделы, товары, ингредиенты, рецепты ─────────
const slug = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24);
const newId = (prefix, name) => (slug(name) || prefix) + '-' + randomHex(2);
async function unitCosts(env, ids) {
  const out = {}; if (!ids.length) return out;
  const rows = await db(env).all(`SELECT r.product_id, SUM(r.qty * i.cost_per_1000_tetri) / 1000.0 AS c FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id
    WHERE r.product_id IN (${ids.map(() => '?').join(',')}) GROUP BY r.product_id`, ...ids);
  for (const r of rows) out[r.product_id] = Math.round(r.c);
  return out;
}
// добавки и «что можно убрать» для каждой пиццы — для кассы, сайта и админки
async function addonsInfo(env, all) {
  const addons = await db(env).all(`SELECT a.*, i.name AS ing_name, i.cost_per_1000_tetri FROM addons a LEFT JOIN ingredients i ON i.id = a.ingredient_id ${all ? '' : 'WHERE a.active = 1'} ORDER BY a.sort, a.name_ru`);
  for (const a of addons) a.cost_tetri = Math.round(a.grams * (a.cost_per_1000_tetri || 0) / 1000);
  const rows = await db(env).all(`SELECT r.product_id, r.ingredient_id AS ing, r.qty AS g, i.name, i.unit, COALESCE(i.removable, 0) AS rmv FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id JOIN products p ON p.id = r.product_id WHERE p.category_id = 'pizza' AND p.archived = 0`);
  const cfg = await db(env).all('SELECT product_id, kind, ref FROM product_mods ORDER BY sort').catch(() => []);
  const has = new Set(cfg.map((x) => x.product_id)); const addFor = {}; const rm = {};
  for (const c of cfg) if (c.kind === 'add') (addFor[c.product_id] = addFor[c.product_id] || []).push(c.ref);
  for (const c of cfg) if (c.kind === 'rm') { const r = rows.find((x) => x.product_id === c.product_id && x.ing === c.ref); if (r) (rm[c.product_id] = rm[c.product_id] || []).push(Object.assign({ ing: r.ing }, ingGuest(r.ing, r.name))); }
  for (const r of rows) if (!has.has(r.product_id) && r.rmv && !NO_REMOVE.test(r.name) && r.unit !== 'pcs') (rm[r.product_id] = rm[r.product_id] || []).push(Object.assign({ ing: r.ing }, ingGuest(r.ing, r.name)));
  const recipe = all ? rows.reduce((o, r) => { if (!NO_REMOVE.test(r.name) && r.unit !== 'pcs') (o[r.product_id] = o[r.product_id] || []).push(Object.assign({ ing: r.ing }, ingNm(r.name))); return o; }, {}) : undefined;
  return { addons: all ? addons : addons.map((a) => ({ id: a.id, name_ru: a.name_ru, name_ka: a.name_ka, name_en: a.name_en, price_tetri: a.price_tetri, price_wolt_tetri: a.price_wolt_tetri, price_glovo_tetri: a.price_glovo_tetri })), rm, addFor, configured: [...has], recipe, channels: MOD_CHANNELS };
}
on('PUT', '/api/product-mods/:id', 'menu.edit', async ({ env, me, params, body }) => {
  const D = db(env); const id = String(params.id); const p = await D.one('SELECT name_ru, category_id FROM products WHERE id = ?', id); if (!p || p.category_id !== 'pizza') fail(400, 'no_mods', 'Только для пиццы');
  const add = [...new Set((body.add || []).map(String))].slice(0, 20), rm = [...new Set((body.rm || []).map(String))].slice(0, 20);
  await D.batch([D.stmt('DELETE FROM product_mods WHERE product_id = ?', id), ...add.map((r, k) => D.stmt('INSERT INTO product_mods (product_id, kind, ref, sort) VALUES (?,?,?,?)', id, 'add', r, k)), ...rm.map((r, k) => D.stmt('INSERT INTO product_mods (product_id, kind, ref, sort) VALUES (?,?,?,?)', id, 'rm', r, k))]);
  await audit(env, me.id, 'product.mods', 'product', id, { add, rm }); await notify(env, `🧾 Добавки/«без …» для «${p.name_ru}» изменены (${me.name})`);
  return { ok: true };
});
on('GET', '/api/addons', 'menu.read', async ({ env, me }) => addonsInfo(env, can(me, 'menu.edit')));
on('PUT', '/api/addons/:id', 'menu.edit', async ({ env, me, params, body }) => {
  const id = String(params.id).replace(/[^a-z0-9_-]/gi, '').slice(0, 30) || newId('add', body.name_ru || 'x');
  const name_ru = String(body.name_ru || '').trim().slice(0, 60); if (!name_ru) fail(400, 'no_name', 'Введите название добавки');
  const price = Math.round(Number(body.price_tetri)); if (!(price >= 0 && price <= 5000)) fail(400, 'bad_price', 'Цена добавки — от 0 до 50 ₾');
  const grams = Math.round(Number(body.grams) || 0); if (grams < 0 || grams > 1000) fail(400, 'bad_grams', 'Граммы — от 0 до 1000');
  const pp = (v) => (v === '' || v == null ? null : Math.round(Number(v))); const pw = pp(body.price_wolt_tetri), pg = pp(body.price_glovo_tetri);
  for (const v of [pw, pg]) if (v != null && !(v >= 0 && v <= 5000)) fail(400, 'bad_price', 'Цена добавки — от 0 до 50 ₾');
  const ing = body.ingredient_id ? (await db(env).one('SELECT id FROM ingredients WHERE id = ?', String(body.ingredient_id))) : null; if (body.ingredient_id && !ing) fail(400, 'bad_ing', 'Нет такого продукта на складе');
  await db(env).run(`INSERT INTO addons (id, name_ru, name_ka, name_en, ingredient_id, grams, price_tetri, sort, active) VALUES (?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, ingredient_id = excluded.ingredient_id, grams = excluded.grams, price_tetri = excluded.price_tetri, sort = excluded.sort, active = excluded.active`,
    id, name_ru, String(body.name_ka || name_ru).slice(0, 60), String(body.name_en || name_ru).slice(0, 60), ing ? ing.id : null, grams, price, Math.round(Number(body.sort) || 50), body.active === false ? 0 : 1);
  await db(env).run('UPDATE addons SET price_wolt_tetri = ?, price_glovo_tetri = ? WHERE id = ?', pw, pg, id);
  await audit(env, me.id, 'addon.save', 'addon', id, body);
  return addonsInfo(env, true);
});
on('GET', '/api/categories', 'menu.read', async ({ env }) => db(env).all('SELECT * FROM categories WHERE active = 1 ORDER BY sort, name_ru'));
on('GET', '/api/catalog', 'menu.edit', async ({ env }) => {
  const D = db(env);
  const [cats, prods, prices, recipes, ings, channels] = await Promise.all([
    D.all('SELECT * FROM categories c WHERE c.active = 1 OR EXISTS (SELECT 1 FROM products p WHERE p.category_id = c.id AND p.archived = 0) ORDER BY sort, name_ru'), D.all('SELECT * FROM products WHERE archived = 0 ORDER BY sort, name_ru'),
    D.all('SELECT * FROM prices'), D.all('SELECT * FROM recipes'), D.all('SELECT i.*, s.qty AS stock FROM ingredients i JOIN stock_levels s ON s.id = i.id WHERE i.archived = 0 ORDER BY i.name'),
    D.all('SELECT * FROM channels')]);
  const ingById = Object.fromEntries(ings.map((i) => [i.id, i]));
  for (const r of await D.all('SELECT parent_id, child_id, qty_per_1000 FROM ingredient_parts')) if (ingById[r.parent_id]) (ingById[r.parent_id].parts ||= []).push({ child_id: r.child_id, qty_per_1000: r.qty_per_1000 });
  for (const p of prods) {
    p.prices = {}; for (const pr of prices) if (pr.product_id === p.id) p.prices[pr.price_list] = pr.price_tetri;
    p.recipe = recipes.filter((r) => r.product_id === p.id).map((r) => ({ ingredient_id: r.ingredient_id, qty: r.qty, line_cost_tetri: Math.round(r.qty * (ingById[r.ingredient_id]?.cost_per_1000_tetri || 0) / 1000) }));
    p.cost_tetri = p.recipe.reduce((s, r) => s + r.line_cost_tetri, 0);
  }
  return { categories: cats, products: prods, ingredients: ings, channels };
});
on('POST', '/api/categories', 'menu.edit', async ({ env, me, body }) => {
  const name_ru = String(body.name_ru || '').trim(); if (!name_ru) fail(400, 'no_name', 'Введите название раздела');
  if (!body.id || !(await db(env).one('SELECT id FROM categories WHERE id = ?', body.id))) ownerOnly(me); // новый раздел меню — только владелец
  const id = body.id || newId('cat', body.name_en || name_ru);
  await db(env).run(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru, active, soon, age18) VALUES (?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET sort = excluded.sort, name_ka = excluded.name_ka, name_en = excluded.name_en, name_ru = excluded.name_ru, active = excluded.active, soon = excluded.soon, age18 = excluded.age18`,
    id, int(body.sort ?? 50, 'sort'), String(body.name_ka || name_ru), String(body.name_en || name_ru), name_ru, body.active === false ? 0 : 1, body.soon ? 1 : 0, body.age18 ? 1 : 0);
  await audit(env, me.id, 'category.save', 'category', id, body);
  return { id };
});
// Удаление раздела меню: раздел и все его позиции убираются отовсюду (сайт, касса, меню). История продаж и отчёты остаются.
// «Пицца» удалить нельзя — это основа меню.
on('POST', '/api/categories/:id/delete', 'menu.edit', async ({ env, me, params }) => {
  const D = db(env); const id = String(params.id);
  const c = await D.one('SELECT * FROM categories WHERE id = ?', id); if (!c) fail(404, 'not_found', 'Нет такого раздела');
  if (id === 'pizza') fail(400, 'protected', 'Раздел «Пицца» удалить нельзя');
  const prods = await D.all('SELECT id, name_ru FROM products WHERE category_id = ? AND archived = 0', id);
  await D.batch([D.stmt('UPDATE products SET archived = 1, active = 0 WHERE category_id = ?', id), D.stmt('UPDATE categories SET active = 0 WHERE id = ?', id)]);
  await audit(env, me.id, 'category.delete', 'category', id, { name: c.name_ru, products: prods.map((p) => p.name_ru) });
  await notify(env, `🗑 Удалён раздел меню «${c.name_ru}» (${me.name})${prods.length ? ': ' + prods.map((p) => p.name_ru).join(', ') : ''}`);
  return { ok: true, removed: prods.length };
});
// Удаление ингредиента: если он нигде не используется. С историей движений — скрывается (отчёты не ломаются), без истории — удаляется совсем.
on('POST', '/api/ingredients/:id/delete', 'menu.edit', async ({ env, me, params, body }) => {
  const D = db(env); const id = String(params.id);
  const ing = await D.one('SELECT * FROM ingredients WHERE id = ?', id); if (!ing) fail(404, 'not_found', 'Нет такого ингредиента');
  const [rec, par, pack, moves] = await Promise.all([
    D.all('SELECT p.name_ru FROM recipes r JOIN products p ON p.id = r.product_id WHERE r.ingredient_id = ? AND p.archived = 0', id),
    D.all('SELECT i.name FROM ingredient_parts x JOIN ingredients i ON i.id = x.parent_id WHERE x.child_id = ?', id),
    D.all('SELECT name_ru FROM products WHERE pack_ing = ? AND archived = 0', id),
    D.one('SELECT COUNT(*) AS n FROM stock_moves WHERE ingredient_id = ?', id)]);
  const where = [];
  if (rec.length) where.push('в рецептах: ' + rec.map((r) => r.name_ru).join(', '));
  if (par.length) where.push('в заготовках: ' + par.map((r) => r.name.split(' · ').pop()).join(', '));
  if (pack.length) where.push('как упаковка: ' + pack.map((r) => r.name_ru).join(', '));
  if (where.length && !(body && body.force)) fail(409, 'in_use', 'Сначала уберите ингредиент ' + where.join('; '));
  if (where.length) { // человек подтвердил: «убрать отовсюду и удалить»
    await D.batch([D.stmt('UPDATE products SET pack_ing = NULL WHERE pack_ing = ?', id), D.stmt('DELETE FROM recipes WHERE ingredient_id = ?', id), D.stmt('DELETE FROM ingredient_parts WHERE child_id = ?', id)]);
    await notify(env, `🧾 Ингредиент «${ingName(ing.name)}» убран отовсюду перед удалением (${me.name}): ${where.join('; ')}`); }
  await D.run('UPDATE addons SET ingredient_id = NULL WHERE ingredient_id = ?', id).catch(() => {}); // добавка больше не списывает удалённый продукт
  let hide = !!moves.n;
  if (!hide) { // остались ссылки (техкарты старых скрытых блюд и т.п.) — тогда просто скрываем, удаление не должно «молча» не срабатывать
    try { await D.batch([D.stmt('DELETE FROM recipes WHERE ingredient_id = ? AND product_id IN (SELECT id FROM products WHERE archived = 1)', id), D.stmt('DELETE FROM ingredient_parts WHERE parent_id = ? OR child_id = ?', id, id), D.stmt('DELETE FROM ingredients WHERE id = ?', id)]); }
    catch (e) { hide = true; } }
  if (hide) await D.run('UPDATE ingredients SET archived = 1 WHERE id = ?', id);
  const moves2 = { n: hide ? 1 : 0 };
  await refreshComposite(env);
  await audit(env, me.id, 'ingredient.delete', 'ingredient', id, { name: ing.name, archived: !!moves2.n });
  await notify(env, `🗑 Удалён ингредиент «${ingName(ing.name)}» (${me.name})`);
  return { ok: true, archived: !!moves2.n };
});
on('POST', '/api/ingredients', 'menu.edit', async ({ env, me, body }) => {
  const name = String(body.name || '').trim(); if (!name) fail(400, 'no_name', 'Введите название ингредиента');
  const unit = body.unit; if (!['g', 'ml', 'pcs'].includes(unit)) fail(400, 'bad_unit', 'Единица: g, ml или pcs');
  const D = db(env); const old = body.id ? await D.one('SELECT * FROM ingredients WHERE id = ?', body.id) : null;
  const dup = (await D.all('SELECT id, name, archived FROM ingredients')).find((x) => x.id !== body.id && x.name.trim().toLowerCase() === name.toLowerCase());
  if (dup && dup.archived) { await D.run('UPDATE ingredients SET archived = 0 WHERE id = ?', dup.id); return { id: dup.id }; }
  if (dup) fail(409, 'duplicate', 'Ингредиент с таким названием уже есть');
  const id = old ? old.id : newId('ing', body.name_en || name);
  const cost = body.cost_per_1000_tetri != null ? int(body.cost_per_1000_tetri, 'cost') : (old ? old.cost_per_1000_tetri : 0);
  if (old && cost !== old.cost_per_1000_tetri && me.role !== 'owner') fail(403, 'forbidden', 'Цену ингредиента меняет приход по накладной или владелец');
  let bu = old ? (old.buy_units || '[]') : '[]';
  if (Array.isArray(body.buy_units)) {
    const L = body.buy_units.slice(0, 5).map((x) => ({ n: String(x && x.n || '').trim().slice(0, 20), q: Math.round(Number(x && x.q) * 1000) / 1000 })).filter((x) => x.n);
    for (const x of L) if (!(x.q > 0 && x.q <= 1e7)) fail(400, 'bad_unit', 'Укажите, сколько г / мл / шт в единице «' + x.n + '»');
    bu = JSON.stringify(L);
  }
  const remv = body.removable != null ? (body.removable ? 1 : 0) : (old ? old.removable || 0 : 0);
  const shelf = body.shelf_days != null && body.shelf_days !== '' ? Math.max(0, Math.min(3650, Math.round(Number(body.shelf_days) || 0))) : (old ? old.shelf_days || 0 : 0);
  await D.run(`INSERT INTO ingredients (id, name, unit, cost_per_1000_tetri, min_stock, buy_units, shelf_days) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name = excluded.name, unit = excluded.unit, cost_per_1000_tetri = excluded.cost_per_1000_tetri, min_stock = excluded.min_stock, buy_units = excluded.buy_units, shelf_days = excluded.shelf_days`,
    id, name, unit, cost, int(body.min_stock ?? 0, 'min_stock'), bu, shelf);
  if (!old || remv !== (old.removable || 0)) await D.run('UPDATE ingredients SET removable = ? WHERE id = ?', remv, id);
  if (Array.isArray(body.parts)) {
    const all = new Set((await D.all('SELECT id FROM ingredients')).map((r) => r.id)); const seen = new Set();
    const P = body.parts.map((x) => ({ c: String(x && x.child_id || ''), q: Math.round(Number(x && x.qty_per_1000) * 100) / 100 })).filter((x) => x.c && x.q > 0 && !seen.has(x.c) && seen.add(x.c));
    for (const x of P) { if (!all.has(x.c)) fail(400, 'bad_ingredient', 'Нет такого ингредиента в составе'); if (x.c === id) fail(400, 'self_part', 'Заготовка не может состоять сама из себя'); }
    const pm = await partsMap(env); pm[id] = P.map((x) => ({ child_id: x.c, qty_per_1000: x.q }));
    const loop = (k, d) => d > 5 || (pm[k] || []).some((x) => x.child_id === id || loop(x.child_id, d + 1));
    if (P.some((x) => loop(x.c, 0))) fail(400, 'loop', 'Состав заготовки ссылается сам на себя');
    await D.batch([D.stmt('DELETE FROM ingredient_parts WHERE parent_id = ?', id), ...P.map((x) => D.stmt('INSERT INTO ingredient_parts (parent_id, child_id, qty_per_1000) VALUES (?,?,?)', id, x.c, x.q))]);
  }
  await refreshComposite(env);
  await audit(env, me.id, old ? 'ingredient.edit' : 'ingredient.create', 'ingredient', id, { name, unit, cost_per_1000_tetri: cost, old: old ? old.cost_per_1000_tetri : null });
  return { id };
});
// Удаление товара из меню. Продавался — скрывается (история продаж и отчёты не ломаются), не продавался — удаляется совсем.
// Его собственная позиция склада (бутылка st_…), если больше нигде не нужна, убирается вместе с ним.
on('POST', '/api/products/:id/delete', 'menu.edit', async ({ env, me, params }) => {
  const D = db(env); const id = String(params.id);
  const p = await D.one('SELECT * FROM products WHERE id = ?', id); if (!p) fail(404, 'not_found', 'Нет такого товара');
  await notify(env, `🗑 Удалён из меню: «${p.name_ru}» (${me.name})`);
  const [sold, rec] = await Promise.all([D.one('SELECT COUNT(*) AS n FROM order_items WHERE product_id = ?', id), D.all('SELECT ingredient_id FROM recipes WHERE product_id = ?', id)]);
  if (sold.n) await D.batch([D.stmt('UPDATE products SET active = 0, archived = 1 WHERE id = ?', id), D.stmt('DELETE FROM recipes WHERE product_id = ?', id)]);
  else await D.batch([D.stmt('DELETE FROM recipes WHERE product_id = ?', id), D.stmt('DELETE FROM prices WHERE product_id = ?', id), D.stmt('DELETE FROM products WHERE id = ?', id)]);
  const removedIngs = [];
  for (const r of rec) {
    if (!String(r.ingredient_id).startsWith('st_')) continue;
    const used = await D.one(`SELECT (SELECT COUNT(*) FROM recipes rr JOIN products pp ON pp.id = rr.product_id WHERE rr.ingredient_id = ? AND pp.archived = 0) +
      (SELECT COUNT(*) FROM ingredient_parts WHERE child_id = ?) + (SELECT COUNT(*) FROM products WHERE pack_ing = ? AND archived = 0) AS n`, r.ingredient_id, r.ingredient_id, r.ingredient_id);
    if (used.n) continue;
    const mv = await D.one('SELECT COUNT(*) AS n FROM stock_moves WHERE ingredient_id = ?', r.ingredient_id);
    if (mv.n) await D.run('UPDATE ingredients SET archived = 1 WHERE id = ?', r.ingredient_id); else await D.run('DELETE FROM ingredients WHERE id = ?', r.ingredient_id);
    removedIngs.push(r.ingredient_id);
  }
  await audit(env, me.id, 'product.delete', 'product', id, { name: p.name_ru, archived: !!sold.n, ingredients: removedIngs });
  return { ok: true, archived: !!sold.n, ingredients: removedIngs.length };
});
on('POST', '/api/products', 'menu.edit', async ({ env, me, body }) => {
  const D = db(env);
  const name_ru = String(body.name_ru || '').trim(); if (!name_ru) fail(400, 'no_name', 'Введите название товара');
  if (!(await D.one('SELECT id FROM categories WHERE id = ?', body.category_id))) fail(400, 'bad_category', 'Выберите раздел');
  const old = body.id ? await D.one('SELECT * FROM products WHERE id = ?', body.id) : null;
  if (!old) ownerOnly(me); // новая продукция (пицца, напиток, товар на сайт) — только владелец; менять существующее может менеджер
  const id = old ? old.id : newId('p', body.name_en || name_ru);
  const stmts = [D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, desc_ka, desc_en, desc_ru, size, photo, sort, active) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, name_ka = excluded.name_ka, name_en = excluded.name_en, name_ru = excluded.name_ru,
      desc_ka = excluded.desc_ka, desc_en = excluded.desc_en, desc_ru = excluded.desc_ru, size = excluded.size, photo = excluded.photo, sort = excluded.sort, active = excluded.active`,
    id, body.category_id, String(body.name_ka || name_ru), String(body.name_en || name_ru), name_ru, body.desc_ka ?? null, body.desc_en ?? null, body.desc_ru ?? null,
    body.size ?? null, body.photo ?? null, int((old && (body.sort == null || (body.sort_was != null && Number(body.sort) === Number(body.sort_was)))) ? old.sort : (body.sort ?? 50), 'sort'), body.active === false ? 0 : 1)];
  const priceChanges = [];
  if (body.active !== false && (body.prices?.base == null || body.prices.base === '') && !(old && (await D.one("SELECT 1 AS x FROM prices WHERE product_id = ? AND price_list = 'base'", id)))) fail(400, 'no_price', 'Укажите цену «зал / сайт», чтобы включить товар в продажу');
  for (const pl of ['base', 'wolt', 'glovo', 'bolt']) {
    const v = body.prices?.[pl]; if (v == null || v === '') continue;
    const t = int(v, 'price'); if (t < 0) fail(400, 'bad_price', 'Цена не может быть отрицательной');
    const was = await D.one('SELECT price_tetri FROM prices WHERE product_id = ? AND price_list = ?', id, pl);
    if (!was || was.price_tetri !== t) priceChanges.push({ list: pl, old: was?.price_tetri ?? null, new: t });
    stmts.push(D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri', id, pl, t));
  }
  if ('pack_ing' in body) {
    const pi = body.pack_ing ? String(body.pack_ing) : null;
    if (pi && !(await D.one('SELECT id FROM ingredients WHERE id = ?', pi))) fail(400, 'bad_ingredient', 'Нет такой упаковки на складе');
    stmts.push(D.stmt('UPDATE products SET pack_ing = ?, pack_qty = ?, pack_mode = ? WHERE id = ?', pi, Math.max(1, Math.min(20, Number(body.pack_qty) || 1)), body.pack_mode === 'always' ? 'always' : 'away', id));
  }
  let recDiff = '';
  if (Array.isArray(body.recipe) && old) { // что поменялось в техкарте — владельцу в Telegram
    const was = await D.all('SELECT r.ingredient_id AS i, r.qty AS q, g.name FROM recipes r LEFT JOIN ingredients g ON g.id = r.ingredient_id WHERE r.product_id = ?', id);
    const W = Object.fromEntries(was.map((x) => [x.i, x])); const N = Object.fromEntries(body.recipe.map((x) => [x.ingredient_id, Number(x.qty)])); const ch = [];
    const nm = async (i) => ingName(((W[i] || (await D.one('SELECT name FROM ingredients WHERE id = ?', i)) || {}).name) || i);
    for (const i of Object.keys(N)) { if (!W[i]) ch.push('+ ' + (await nm(i)) + ' ' + N[i]); else if (W[i].q !== N[i]) ch.push((await nm(i)) + ' ' + W[i].q + ' → ' + N[i]); }
    for (const i of Object.keys(W)) if (!(i in N)) ch.push('− ' + (await nm(i)));
    recDiff = ch.join('; ');
  }
  if (Array.isArray(body.recipe)) {
    stmts.push(D.stmt('DELETE FROM recipes WHERE product_id = ?', id));
    const seen = new Set();
    for (const r of body.recipe) {
      const q = int(r.qty, 'qty'); if (q <= 0) fail(400, 'bad_qty', 'Количество ингредиента больше нуля');
      if (seen.has(r.ingredient_id)) fail(400, 'dup_ingredient', 'Ингредиент указан дважды'); seen.add(r.ingredient_id);
      if (!(await D.one('SELECT id FROM ingredients WHERE id = ?', r.ingredient_id))) fail(400, 'bad_ingredient', 'Нет такого ингредиента');
      stmts.push(D.stmt('INSERT INTO recipes (product_id, ingredient_id, qty) VALUES (?,?,?)', id, r.ingredient_id, q));
    }
  }
  await D.batch(stmts);
  await audit(env, me.id, old ? 'product.edit' : 'product.create', 'product', id, { name_ru, category_id: body.category_id, prices: priceChanges, recipe: body.recipe ?? null });
  if (recDiff) await notify(env, `🧾 Техкарта «${name_ru}» изменена (${me.name}): ${recDiff}`);
  if (priceChanges.length && old) await notify(env, `Цены «${name_ru}» изменены (${me.name}): ` + priceChanges.map((c) => `${c.list} ${c.old == null ? '—' : (c.old / 100).toFixed(2)} → ${(c.new / 100).toFixed(2)} ₾`).join(', '));
  return { id };
});




// ───────── Финансы: зарплаты с налогами, расходы, P&L, что заполнить ─────────
// Налоги Грузии по умолчанию: подоходный 20%, пенсия 2% работник + 2% работодатель; пенсия работника вычитается из базы подоходного.
const EXP_CATS = ['rent', 'utilities', 'marketing', 'repairs', 'packaging', 'cleaning', 'bank', 'accounting', 'software', 'transport', 'taxes', 'phone', 'windows', 'other'];
const monthOf = (s) => { const m = String(s || '').slice(0, 7); if (!/^\d{4}-\d{2}$/.test(m)) fail(400, 'bad_month', 'Месяц в формате ГГГГ-ММ'); return m; };
const monthDays = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7), 0)).getUTCDate();
function payCalc(T, gross, pension) {
  const pe = pension ? Math.round(gross * T.pensionEmp / 100) : 0;
  const base = T.pensionDeductible ? gross - pe : gross;
  const inc = Math.round(base * T.income / 100);
  const per = pension ? Math.round(gross * T.pensionEr / 100) : 0;
  return { gross, pension_emp: pe, income_tax: inc, net: gross - pe - inc, pension_er: per, employer_cost: gross + per };
}
// «Чистыми до пенсии»: сумма — уже после подоходного; начислено = сумма / 0,8, пенсия 2% от начисленного удерживается.
// 1400 ₾ → начислено 1750, пенсия 35, подоходный 20% × (1750 − 35) = 343, на руки 1372 (компания сверху не платит).
function payCalcPP(T, amt, pension) {
  // «чистыми, −2% пенсии»: начислено = сумма / 0,8; пенсия 2% работника и 2% компании — от НАЧИСЛЕННОГО (по закону), подоходный 20% — от начисленного минус пенсия
  return payCalc(T, Math.round(amt / (1 - T.income / 100)), pension);
}
function grossFromNet(T, net, pension) { // обратный расчёт «на руки» → начислено
  const k = pension ? (T.pensionDeductible ? (1 - T.pensionEmp / 100) * (1 - T.income / 100) : 1 - T.pensionEmp / 100 - T.income / 100) : 1 - T.income / 100;
  let g = Math.round(net / k); for (let i = 0; i < 5; i++) { const d = net - payCalc(T, g, pension).net; if (!d) break; g += d; } return g;
}
async function payroll(env, month) {
  const S = await getSettings(env); const T = S.tax; const D = db(env);
  // человек считается с месяца начала работы (или с месяца, когда его внесли в систему)
  // всё нужное за месяц — несколькими параллельными запросами, а не по запросу на каждого сотрудника
  // зарплата считается только по факту: с месяца, когда пиццерия реально начала работать (первая продажа или смена в кассе),
  // и не раньше даты начала работы человека. Раньше этого — только то, что внесли вручную (премия, аванс).
  const st = await D.one(`SELECT MIN(d) AS d FROM (SELECT MIN(substr(datetime(p.created_at,'+4 hours'),1,10)) AS d FROM payments p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test,0) = 0
    UNION ALL SELECT MIN(substr(datetime(opened_at,'+4 hours'),1,10)) FROM shifts WHERE COALESCE(is_test,0) = 0)`);
  const bizStart = (st && st.d) || tbDate(); const early = month < bizStart.slice(0, 7);
  const [people, revRow, tsAll, shAll, salesAll, adjAll, schAll] = await Promise.all([
    D.all(`SELECT * FROM people WHERE COALESCE(deleted, 0) = 0 AND ((active = 1 AND ? = 0 AND substr(COALESCE(start_date, datetime(created_at,'+4 hours')),1,7) <= ?) OR id IN (SELECT person_id FROM payroll_adj WHERE month = ?)) ORDER BY ${PRANK}, name`, early ? 1 : 0, month, month),
    // общий бонус: % от выручки месяца делится поровну между участниками (повара и кассиры)
    D.one(`SELECT COALESCE(SUM(p.total_tetri),0) AS s FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND strftime('%Y-%m', datetime(p.created_at,'+4 hours')) = ?`, month),
    D.all('SELECT * FROM timesheet WHERE month = ?', month),
    D.all(`SELECT staff_id, COUNT(DISTINCT date(datetime(opened_at,'+4 hours'))) AS d, COALESCE(SUM((julianday(COALESCE(closed_at, opened_at)) - julianday(opened_at)) * 24), 0) AS h
      FROM shifts WHERE COALESCE(is_test, 0) = 0 AND strftime('%Y-%m', datetime(opened_at,'+4 hours')) = ? GROUP BY staff_id`, month),
    D.all(`SELECT p.staff_id, COALESCE(SUM(p.total_tetri),0) AS s FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND strftime('%Y-%m', datetime(p.created_at,'+4 hours')) = ? GROUP BY p.staff_id`, month),
    D.all('SELECT * FROM payroll_adj WHERE month = ? ORDER BY id', month),
    D.all(`SELECT person_id, COUNT(*) AS n FROM schedule WHERE code = 'W' AND substr(date,1,7) = ? GROUP BY person_id`, month)]);
  const revMonth = revRow.s;
  const tsBy = Object.fromEntries(tsAll.map((r) => [r.person_id, r])), shBy = Object.fromEntries(shAll.map((r) => [r.staff_id, r])), salesBy = Object.fromEntries(salesAll.map((r) => [r.staff_id, r.s]));
  const poolPct = Number((S.pay || {}).poolPct ?? 1); const poolN = people.filter((p) => p.active && p.share_pool).length;
  const pool = Math.round(revMonth * poolPct / 100); const share = poolN ? Math.floor(pool / poolN) : 0;
  const rows = [];
  for (const p of people) {
    const ts = tsBy[p.id];
    let days = null, hours = null, sales = 0;
    if (p.staff_id) {
      const sh = shBy[p.staff_id] || { d: 0, h: 0 };
      days = sh.d; hours = Math.round(sh.h * 10) / 10;
      sales = salesBy[p.staff_id] || 0;
    }
    const sch = schAll.find((x) => x.person_id === p.id); if (sch && !days) days = sch.n; // дни из графика работы, если смен в кассе нет
    if (ts) { if (ts.days != null) days = ts.days; if (ts.hours != null) hours = ts.hours; }
    const adj = adjAll.filter((a) => a.person_id === p.id);
    const sum = (k) => adj.filter((a) => a.kind === k).reduce((x, a) => x + a.amount_tetri, 0);
    const units = p.pay_type === 'day' ? (days || 0) : p.pay_type === 'hour' ? (hours || 0) : 1;
    const baseAmt = early ? 0 : Math.round(p.pay_amount_tetri * (p.pay_type === 'month' ? 1 : units)); // до начала работы пиццерии ставка не начисляется
    const poolShare = p.active && p.share_pool ? share : 0;
    const bonus = sum('bonus') + poolShare, fine = sum('fine'), advance = sum('advance');
    let calc;
    if (p.pay_is_net === 2) calc = payCalcPP(T, Math.max(0, baseAmt + bonus - fine), !!p.pension);
    else if (p.pay_is_net) calc = payCalc(T, grossFromNet(T, Math.max(0, baseAmt + bonus - fine), !!p.pension), !!p.pension);
    else calc = payCalc(T, Math.max(0, baseAmt + bonus - fine), !!p.pension);
    rows.push({ id: p.id, name: p.name, position: p.position, staff_id: p.staff_id, pay_type: p.pay_type, pay_amount_tetri: p.pay_amount_tetri, pay_is_net: p.pay_is_net === 2 ? 2 : (p.pay_is_net ? 1 : 0), pension: !!p.pension, active: !!p.active,
      share_pool: !!p.share_pool, owner: !!p.owner, start_date: p.start_date, pool_share_tetri: poolShare, days, hours, sales_tetri: sales, timesheet_manual: !!ts, base_tetri: baseAmt, bonus_tetri: bonus, fine_tetri: fine, advance_tetri: advance, adj,
      ...calc, to_pay_tetri: calc.net - advance });
  }
  const tot = (k) => rows.reduce((a, r) => a + r[k], 0);
  return { month, tax: T, pool: { pct: poolPct, revenue_tetri: revMonth, pool_tetri: pool, people: poolN, share_tetri: share }, people: rows, totals: { gross: tot('gross'), net: tot('net'), income_tax: tot('income_tax'), pension_emp: tot('pension_emp'), pension_er: tot('pension_er'), employer_cost: tot('employer_cost'), to_pay: tot('to_pay_tetri'), advances: tot('advance_tetri') } };
}
async function materializeRecurring(env, month) {
  const rec = await db(env).all(`SELECT * FROM recurring_expenses WHERE active = 1 AND substr(datetime(created_at,'+4 hours'),1,7) <= ?`, month);
  if (!rec.length) return;
  const have = new Set((await db(env).all('SELECT recurring_id FROM expenses WHERE recurring_id IS NOT NULL AND substr(date,1,7) = ?', month)).map((x) => x.recurring_id));
  for (const r of rec) {
    if (have.has(r.id)) continue;
    const day = String(Math.min(r.day, monthDays(month))).padStart(2, '0');
    if (`${month}-${day}` > tbDate()) continue; // будущие месяцы не заполняем заранее
    await db(env).run('INSERT INTO expenses (date, category, amount_tetri, vat_included, supplier, note, recurring_id) VALUES (?,?,?,?,?,?,?)', `${month}-${day}`, r.category, r.amount_tetri, r.vat_included, r.name, 'ежемесячный', r.id);
  }
}
// ───────── график работы ─────────
// Коды: W — работает, O — выходной, V — отпуск, S — больничный. Правит менеджер или владелец.
const SCH = ['W', 'O', 'V', 'S'];
on('GET', '/api/schedule', 'payroll.manage', async ({ env, url }) => {
  const month = String(url.searchParams.get('month') || tbDate().slice(0, 7)); if (!/^\d{4}-\d{2}$/.test(month)) fail(400, 'bad_month', 'Неверный месяц');
  const D = db(env);
  const [people, rows] = await Promise.all([
    D.all(`SELECT id, name, position, owner, pay_type FROM people WHERE active = 1 ORDER BY ${PRANK}, name`),
    D.all('SELECT person_id, date, code FROM schedule WHERE substr(date,1,7) = ?', month)]);
  const days = {}; for (const r of rows) (days[r.person_id] ||= {})[r.date] = r.code;
  return { month, days_in_month: monthDays(month), people, days };
});
on('POST', '/api/schedule', 'payroll.manage', async ({ env, me, body }) => {
  const pid = int(body.person_id, 'person_id'); const date = String(body.date || ''); const code = String(body.code || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(400, 'bad_date', 'Неверная дата');
  if (code && !SCH.includes(code)) fail(400, 'bad_code', 'Неверная отметка');
  if (!(await db(env).one('SELECT id FROM people WHERE id = ?', pid))) fail(404, 'not_found', 'Нет такого сотрудника');
  if (code) await db(env).run('INSERT INTO schedule (person_id, date, code) VALUES (?,?,?) ON CONFLICT(person_id, date) DO UPDATE SET code = excluded.code', pid, date, code);
  else await db(env).run('DELETE FROM schedule WHERE person_id = ? AND date = ?', pid, date);
  return { ok: true };
});
// заполнить месяц по шаблону: 5/2 (пн–пт), 2/2 (с выбранного дня), каждый день, отпуск с–по, очистить
on('POST', '/api/schedule/fill', 'payroll.manage', async ({ env, me, body }) => {
  const pid = int(body.person_id, 'person_id'); const month = String(body.month || ''); const pat = String(body.pattern || '');
  if (!/^\d{4}-\d{2}$/.test(month)) fail(400, 'bad_month', 'Неверный месяц');
  if (!['5/2', '2/2', '1/1', 'all', 'vac', 'clear'].includes(pat)) fail(400, 'bad_pattern', 'Неверный шаблон');
  const n = monthDays(month); const from = Math.max(1, Math.min(n, Number(body.from) || 1)); const to = Math.max(from, Math.min(n, Number(body.to) || n));
  const D = db(env); const st = [];
  for (let d = from; d <= to; d++) {
    const date = `${month}-${String(d).padStart(2, '0')}`; const wd = new Date(date + 'T12:00:00Z').getUTCDay(); const k = d - from;
    let code = '';
    if (pat === '5/2') code = wd === 0 || wd === 6 ? 'O' : 'W';
    if (pat === '2/2') code = k % 4 < 2 ? 'W' : 'O';
    if (pat === '1/1') code = k % 2 === 0 ? 'W' : 'O';
    if (pat === 'all') code = 'W';
    if (pat === 'vac') code = 'V';
    st.push(code ? D.stmt('INSERT INTO schedule (person_id, date, code) VALUES (?,?,?) ON CONFLICT(person_id, date) DO UPDATE SET code = excluded.code', pid, date, code)
      : D.stmt('DELETE FROM schedule WHERE person_id = ? AND date = ?', pid, date));
  }
  await D.batch(st);
  await audit(env, me.id, 'schedule.fill', 'person', String(pid), { month, pattern: pat, from, to });
  return { ok: true };
});
on('GET', '/api/people', 'payroll.manage', async ({ env }) => db(env).all(`SELECT * FROM people WHERE COALESCE(deleted, 0) = 0 ORDER BY active DESC, ${PRANK}, name`));
// удалить сотрудника из списка и зарплат. История (выплаты, премии, авансы прошлых месяцев) остаётся в отчётах
on('POST', '/api/people/:id/delete', 'payroll.manage', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); const p = await db(env).one('SELECT id, name FROM people WHERE id = ?', id); if (!p) fail(404, 'not_found', 'Сотрудник не найден');
  await db(env).run('UPDATE people SET deleted = 1, active = 0 WHERE id = ?', id);
  await audit(env, me.id, 'people.delete', 'people', id, { name: p.name });
  await notify(env, `🗑 Сотрудник удалён из списка: ${p.name} (${me.name})`);
  return { ok: true };
});
on('POST', '/api/people', 'payroll.manage', async ({ env, me, body }) => {
  const name = String(body.name || '').trim().slice(0, 80); if (!name) fail(400, 'no_name', 'Введите имя');
  const type = ['month', 'day', 'hour'].includes(body.pay_type) ? body.pay_type : 'month';
  const amt = Math.round(Number(body.pay_amount_tetri) || 0); if (amt < 0) fail(400, 'bad_amount', 'Неверная сумма');
  // связь с PIN кассы: если не задана — ищем сотрудника кассы с тем же именем (для дней и часов из смен)
  let sid = body.staff_id ? int(body.staff_id, 'staff_id') : null;
  if (!sid) { const st = (await db(env).all('SELECT id, name FROM staff WHERE active = 1')).find((x) => x.name.trim().toLowerCase() === name.toLowerCase()); if (st) sid = st.id; }
  const args = [name, String(body.position || '').slice(0, 60) || null, sid, type, amt, Number(body.pay_is_net) === 2 ? 2 : (body.pay_is_net === false || body.pay_is_net === 0 || body.pay_is_net === '0') ? 0 : 1, body.pension === false ? 0 : 1, body.active === false ? 0 : 1, body.start_date || null, body.share_pool ? 1 : 0, body.owner ? 1 : 0];
  let id = body.id ? int(body.id, 'id') : null;
  if (id) await db(env).run('UPDATE people SET name=?, position=?, staff_id=?, pay_type=?, pay_amount_tetri=?, pay_is_net=?, pension=?, active=?, start_date=?, share_pool=?, owner=? WHERE id = ?', ...args, id);
  else id = (await db(env).run('INSERT INTO people (name, position, staff_id, pay_type, pay_amount_tetri, pay_is_net, pension, active, start_date, share_pool, owner) VALUES (?,?,?,?,?,?,?,?,?,?,?)', ...args)).last_row_id;
  await audit(env, me.id, 'people.save', 'people', id, { name, type, amt });
  return { id };
});
on('POST', '/api/timesheet', 'payroll.manage', async ({ env, me, body }) => {
  const month = monthOf(body.month); const pid = int(body.person_id, 'person_id');
  const num = (v) => (v === '' || v == null ? null : Math.max(0, Number(v)));
  await db(env).run('INSERT INTO timesheet (person_id, month, days, hours) VALUES (?,?,?,?) ON CONFLICT(person_id, month) DO UPDATE SET days = excluded.days, hours = excluded.hours', pid, month, num(body.days), num(body.hours));
  await audit(env, me.id, 'timesheet.save', 'people', pid, { month, days: body.days, hours: body.hours });
  return { ok: true };
});
on('POST', '/api/payroll/adj', 'payroll.manage', async ({ env, me, body }) => {
  const month = monthOf(body.month); const pid = int(body.person_id, 'person_id');
  const kind = String(body.kind); if (!['bonus', 'fine', 'advance'].includes(kind)) fail(400, 'bad_kind', 'Тип: премия, штраф или аванс');
  const amt = Math.round(Number(body.amount_tetri)); if (!(amt > 0)) fail(400, 'bad_amount', 'Сумма больше нуля');
  const id = (await db(env).run('INSERT INTO payroll_adj (person_id, month, kind, amount_tetri, note, created_by) VALUES (?,?,?,?,?,?)', pid, month, kind, amt, String(body.note || '').slice(0, 200) || null, me.id)).last_row_id;
  await audit(env, me.id, 'payroll.adj', 'people', pid, { month, kind, amt });
  return { id };
});
on('POST', '/api/payroll/adj/:id/delete', 'payroll.manage', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); const a = await db(env).one('SELECT * FROM payroll_adj WHERE id = ?', id); if (!a) fail(404, 'not_found', 'Не найдено');
  await db(env).run('DELETE FROM payroll_adj WHERE id = ?', id); await audit(env, me.id, 'payroll.adj_delete', 'people', a.person_id, a); return { ok: true };
});
on('GET', '/api/payroll/range', 'payroll.manage', async ({ env, url }) => {
  const f = monthOf(url.searchParams.get('from')), t = monthOf(url.searchParams.get('to')); if (t < f) fail(400, 'bad_month', 'Конец раньше начала');
  const months = monthsBetween(`${f}-01`, `${t}-01`).slice(0, 36); const by = {}; const perMonth = [];
  const prs = await Promise.all(months.map((mo) => payroll(env, mo)));
  for (const [i, mo] of months.entries()) {
    const pr = prs[i]; perMonth.push({ month: mo, ...pr.totals, pool_tetri: pr.pool.pool_tetri, revenue_tetri: pr.pool.revenue_tetri });
    for (const p of pr.people) { const x = by[p.id] = by[p.id] || { id: p.id, name: p.name, position: p.position, gross: 0, net: 0, income_tax: 0, pension: 0, employer_cost: 0, pool: 0, bonus: 0, fine: 0, advance: 0 };
      x.gross += p.gross; x.net += p.net; x.income_tax += p.income_tax; x.pension += p.pension_emp + p.pension_er; x.employer_cost += p.employer_cost; x.pool += p.pool_share_tetri; x.bonus += p.bonus_tetri - p.pool_share_tetri; x.fine += p.fine_tetri; x.advance += p.advance_tetri; }
  }
  return { from: f, to: t, months: perMonth, people: Object.values(by) };
});
on('GET', '/api/payroll', 'payroll.manage', async ({ env, url }) => { const mo = monthOf(url.searchParams.get('month') || tbDate()); const r = await payroll(env, mo);
  // выплачено по выписке банка (переводы сотрудникам за этот месяц)
  const bp = await db(env).all(`SELECT ref, SUM(-amount_tetri) AS s, MAX(date) AS last FROM bank_tx WHERE kind = 'salary' AND month = ? GROUP BY ref`, mo).catch(() => []);
  for (const p of r.people) { const x = bp.find((b) => String(b.ref) === String(p.id)); p.bank_paid_tetri = x ? x.s : 0; p.bank_paid_last = x ? x.last : null; }
  r.bank_paid_tetri = bp.reduce((a, b) => a + b.s, 0); return r; });
on('GET', '/api/expenses', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; let from, to, month = null;
  if (q.get('from')) { from = dateArg(q.get('from'), 'с'); to = dateArg(q.get('to'), 'по'); }
  else { month = monthOf(q.get('month') || tbDate()); from = `${month}-01`; to = `${month}-${String(monthDays(month)).padStart(2, '0')}`; }
  await Promise.all(monthsBetween(from, to).slice(0, 36).map((mo) => materializeRecurring(env, mo)));
  const items = await db(env).all('SELECT * FROM expenses WHERE deleted = 0 AND date BETWEEN ? AND ? ORDER BY date DESC, id DESC', from, to);
  const byCat = {}; for (const e of items) byCat[e.category] = (byCat[e.category] || 0) + e.amount_tetri;
  // зарплаты за эти месяцы (с налогами работодателя) — чтобы видеть полную картину расходов
  const pays = await Promise.all(monthsBetween(from, to).slice(0, 36).map((mo) => payMonth(env, mo)));
  const payroll_tetri = pays.reduce((a, b) => a + b.full, 0), payroll_sofar_tetri = pays.reduce((a, b) => a + b.sofar, 0);
  const pf = await platFeesByMonth(env, from, to); const platform_tetri = Object.values(pf).reduce((a, b) => a + b, 0); const pby = (ch) => Object.values(pf.by || {}).reduce((x, b) => x + (b[ch] || 0), 0);
  const bf = await bankFeesRange(env, from, to);
  return { month, from, to, categories: EXP_CATS, items, by_category: byCat, payroll_tetri, payroll_sofar_tetri, platform_tetri, bank_fees_tetri: bf.total_tetri, bank_fees: bf, platform_wolt_tetri: pby('wolt'), platform_glovo_tetri: pby('glovo'),
    recurring: await db(env).all('SELECT * FROM recurring_expenses ORDER BY active DESC, category, name') };
});
on('POST', '/api/expenses', 'settings.edit', async ({ env, me, body }) => {
  const date = String(body.date || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(400, 'bad_date', 'Дата расхода');
  const cat = EXP_CATS.includes(body.category) ? body.category : fail(400, 'bad_category', 'Выберите категорию');
  const amt = Math.round(Number(body.amount_tetri)); if (!(amt > 0)) fail(400, 'bad_amount', 'Сумма больше нуля');
  const args = [date, cat, amt, body.vat_included === false ? 0 : 1, String(body.supplier || '').slice(0, 80) || null, String(body.note || '').slice(0, 200) || null];
  let id = body.id ? int(body.id, 'id') : null;
  if (id) await db(env).run('UPDATE expenses SET date=?, category=?, amount_tetri=?, vat_included=?, supplier=?, note=? WHERE id = ?', ...args, id);
  else id = (await db(env).run('INSERT INTO expenses (date, category, amount_tetri, vat_included, supplier, note, created_by) VALUES (?,?,?,?,?,?,?)', ...args, me.id)).last_row_id;
  await audit(env, me.id, 'expense.save', 'expense', id, { date, cat, amt });
  return { id };
});
on('POST', '/api/expenses/:id/delete', 'settings.edit', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); await db(env).run('UPDATE expenses SET deleted = 1 WHERE id = ?', id); await audit(env, me.id, 'expense.delete', 'expense', id); return { ok: true };
});
on('POST', '/api/recurring', 'settings.edit', async ({ env, me, body }) => {
  const name = String(body.name || '').trim().slice(0, 80); if (!name) fail(400, 'no_name', 'Название расхода');
  const cat = EXP_CATS.includes(body.category) ? body.category : fail(400, 'bad_category', 'Выберите категорию');
  const amt = Math.round(Number(body.amount_tetri)); if (!(amt > 0)) fail(400, 'bad_amount', 'Сумма больше нуля');
  const day = Math.min(28, Math.max(1, int(body.day ?? 1, 'day')));
  const args = [name, cat, amt, body.vat_included === false ? 0 : 1, day, body.active === false ? 0 : 1];
  let id = body.id ? int(body.id, 'id') : null;
  if (id) { await db(env).run('UPDATE recurring_expenses SET name=?, category=?, amount_tetri=?, vat_included=?, day=?, active=? WHERE id = ?', ...args, id);
    // новая сумма — с этого месяца: строка текущего месяца меняется, прошлые месяцы остаются как были
    await db(env).run('UPDATE expenses SET amount_tetri = ?, category = ?, supplier = ?, vat_included = ? WHERE recurring_id = ? AND deleted = 0 AND substr(date,1,7) = ?', amt, cat, name, args[3], id, tbDate().slice(0, 7)); }
  else id = (await db(env).run('INSERT INTO recurring_expenses (name, category, amount_tetri, vat_included, day, active) VALUES (?,?,?,?,?,?)', ...args)).last_row_id;
  await audit(env, me.id, 'recurring.save', 'recurring', id, { name, amt });
  return { id };
});
// список поставщиков владельца и что они привозят (импорт 08.12.2026)
const SUP_IMPORT = [
  ['შპს ლაქტალის ჯორჯია', '591223052', ['პეპერონი', 'ფეტა', 'დორბლუ', 'მასკარპონე', 'ნაღები', 'პარმეზანი']],
  ['შპს ევროპროდუქტი', '595628293', ['ლორი', 'სალიამი', 'ჩორიზო']],
  ['შპს ქართული სადისტრიბუციო-მარკეტინგული კომპანია', '593080840, 558601581', ['ნივრის სოუსი', 'კეტჩუპი', 'სტაროპრამენი', 'ლოვენბრაუ']],
  ['შპს ევროტრეიდი 800', '591861919', ['მოცარელა']],
  ['შპს სურსათი.ჯი', '577909116', ['პომიდორი', 'ხახვი წითელი', 'შამპინიონი', 'პიტნა', 'რუკოლა', 'უკროპი']],
  ['შპს ნთკ 2016', '595902321', ['სეზამი', 'ორეგანო', 'შავი წიწაკა']],
  ['შპს ენგადი', '595101997', ['კიტრის მწნილი', 'ბუღა', 'წყალი ბახმარო']],
  ['შპს ჯეო-კოოპ', '595077829', ['ზეთისხილი მწვანე', 'რძე', 'ზეითუნის ზეთი']],
  ['შპს კინგ ჯგუფი', '574050919', ['ანანასი (კონსერვი)']],
  ['შპს თურსა', '', ['ჯალაპენო', 'ბარბექიუს სოუსი']],
  ['შპს მეგაკო თრეიდი', '598594464', ['თინუსი', 'მწვანე ჩაი', 'შავი ჩაი', 'ჩაი კენკრით']],
  ['შპს გლობალ ფუდს', '514652323', ['პომიდორის კონსერვი']],
  ['შპს ევრო ინვესტი', '557747340', ['ჩედარი']],
  ['შპს კასკო 2015', '595141779', ['ქათმის ფილე']],
  ['შპს იგრიკა', '577073397', ['ორაგული']],
  ['შპს ნიკორა-2014', '557240405', ['საქონლის ფარში']],
  ['შპს ევერესტი 2010', '591005837', ['ბეკონი']],
  ['შპს აჭარა', '557444422', ['ფქვილი', 'დროჟი', 'შაქარი', 'მარილი']],
  ['შპს კომპანია ორბიტა', '577327357', ['ბურგერის სოუსი']],
  ['სს კოკა-კოლა ბოთლერს ჯორჯია', '514946600', ['ცივი ჩაი ატამი', 'ცივი ჩაი ლიმონი', 'ცივი ჩაი მანგო-ანანასი', 'ცივი ჩაი ტყის კენკრა', 'კაპი ვაშლი', 'კაპი ანანასი', 'კაპი ალუბალი', 'კაპი ფორთოხალი', 'კაპი ტყის კენკრა', 'კაპი ატამი', 'კოკა-კოლა კლასიკი', 'კოკა-კოლა ზერო', 'წყალი მთის', 'ფანტა', 'სპრაიტი']],
  ['შპს კანტი', '591716235', ['ლუდი ესტრეა გალისია', 'ლაიმონ ფრეში']],
  ['სს იბერია რეფრეშმენტსი', '599693369', ['პეპსი კლასიკი', 'პეპსი უშაქრო']],
  ['ანდრეი საველიეუ', '591075566', ['კვასი ლიდსკი']],
  ['შპს ბლექ სი თრეიდ გრუფ', '557222210', ['ლუდი ჰაინეკენი']],
  ['სს გუდვილი', '', ['ყავა ლავაზა']],
  ['შპს იდეალ', '', ['კაპუჩინოს ჭიქა', 'კაპუჩინოს თავსახური']],
  ['შპს ნიუპაკი', '', ['პიცის ყუთი']],
  ['შპს ზუგო', '599282873', ['ბრენდირებული პარკი']],
  ['შპს საილ გლობალ თრეიდ', '', ['სველი ხელსახოცი ბრენდირებული']]];
// какой наш продукт (склад) соответствует строке из списка поставщика
const SUP_ALIAS = { 'ცივი ჩაი': 'fuse', 'წყალი მთის': 'მთის წყალი', 'ესტრეა': 'estrella', 'გალისია': 'galicia', 'კლასიკი': '', 'უშაქრო': 'ზერო', 'ფრეში': 'ფრეშ', 'დორბლუ': 'დორბლუ', 'ფილე': 'ფილე', 'ჩაი კენკრით': 'ჩაი კენკრ', 'ლავაზა': 'ყავა', 'კაპუჩინოს ჭიქა': 'ჭიქა', 'კაპუჩინოს თავსახური': 'თავსახ', 'პიცის ყუთი': 'ყუთი', 'ბრენდირებული პარკი': 'ბრენდირებული პარკი', 'სველი ხელსახოცი ბრენდირებული': 'სველი ხელსახოცი', 'წყალი ბახმარო': 'ბახმარო' };
const SUP_HINT = { 'ყავა ლავაზა': /^coffee|ყავა მარცვ/i, 'კაპუჩინოს ჭიქა': /^cup_capp|ყავის ჭიქა ·/i, 'კაპუჩინოს თავსახური': /^cup_lid|თავსახ/i, 'პიცის ყუთი': /^box\b|^box$|ყუთი პიც/i, 'პომიდორის კონსერვი': /^tomato_can|პომიდვრის სოუსი \(ნაყიდი|томатн/i, 'პიტნა': /^basil|პიტნა/i };
const SUP_GENERIC = ['სოუსი', 'ჩაი', 'წყალი', 'ლუდი', 'ყავა', 'ჭიქა'];
function supMatch(prod, ings) {
  ings = ings.filter((i) => !/საკუთარი|\(свой|\(своя|своя\)|свой\)/i.test(i.name));
  const h = SUP_HINT[prod.trim()]; if (h) return ings.filter((i) => h.test(i.id) || h.test(i.name)).map((i) => i.id);
  let p = ' ' + prod.toLowerCase() + ' '; for (const [a, b] of Object.entries(SUP_ALIAS)) p = p.replace(a, b);
  const tok = (s) => s.toLowerCase().replace(/[()\[\],.·]/g, ' ').split(/\s+/).filter((w) => w.length >= 3 && !/^\d/.test(w) && !['ლ', 'ქილა', 'შპს'].includes(w));
  const stem = (w) => w.slice(0, Math.max(3, Math.min(w.length - 1, 5)));
  const P = tok(p); if (!P.length) return [];
  const ingT = ings.map((i) => ({ i, t: tok(i.name) }));
  const has = (T, w) => T.some((x) => x.startsWith(stem(w)) || w.startsWith(stem(x)));
  const eff = P.filter((w) => ingT.some((x) => has(x.t, w))); if (!eff.length) return [];
  if (eff.length < P.length && eff.every((w) => SUP_GENERIC.includes(w))) return [];
  const zero = /ზერო|zero|უშაქრო/; const wantZero = zero.test(p);
  const cand = ingT.filter((x) => eff.every((w) => has(x.t, w)) && (wantZero || !zero.test(x.i.name.toLowerCase())));
  if (!cand.length) return [];
  const best = Math.min(...cand.map((x) => x.t.length)); // самое точное название
  return cand.filter((x) => eff.length >= 2 || x.t.length <= best + 3).map((x) => x.i.id);
}

// ───────── Поставщики: кому мы должны (консигнация), оплаты, график ─────────
// Приход товара → долг поставщику. Оплата (банк / касса) → долг уменьшается. График: раз в неделю / 2 недели / месяц / по договорённости.
const SUP_TERMS = { week: 7, '2weeks': 14, month: 30, flex: null };
const ORG_STOP = new Set(['შპს', 'ი/მ', 'იმ', 'სს', 'ооо', 'ип', 'llc', 'ltd', 'jsc', 'ooo', 'მეწარმე', 'ინდმეწარმე']);
const normName = (x) => String(x || '').toLowerCase().replace(/["'«»„“”.,()]/g, ' ').split(/\s+/).filter((t) => t && !ORG_STOP.has(t)).join(' ');
async function supId(env, name, extra = {}) { // найти поставщика по названию (или ИНН), иначе создать
  const D = db(env); const n = normName(name); if (!n && !extra.tin) return null;
  const all = await D.all('SELECT * FROM suppliers');
  let s = (extra.tin && all.find((x) => x.tin && x.tin === extra.tin)) || all.find((x) => normName(x.name) === n);
  if (!s) { const r = await D.run('INSERT INTO suppliers (name, phone, tin, items, n, last_at, terms) VALUES (?,?,?,?,0,datetime(\'now\'),?)', String(name).trim().slice(0, 120), extra.phone || null, extra.tin || null, '[]', 'flex'); return r.last_row_id; }
  if (extra.tin && !s.tin) await D.run('UPDATE suppliers SET tin = ? WHERE id = ?', extra.tin, s.id);
  return s.id;
}
async function supSummary(env, pf, pt) {
  const D = db(env); const today = tbDate();
  const [sups, docs] = await Promise.all([D.all('SELECT * FROM suppliers ORDER BY name'), D.all(`SELECT id, supplier_id, kind, date, amount_tetri FROM sup_docs WHERE deleted = 0 ORDER BY date, id`)]);
  const list = sups.map((x) => {
    const my = docs.filter((d) => d.supplier_id === x.id); const bills = my.filter((d) => d.kind === 'bill'), pays = my.filter((d) => d.kind === 'pay');
    const billed = bills.reduce((a, d) => a + d.amount_tetri, 0), paid = pays.reduce((a, d) => a + d.amount_tetri, 0), debt = billed - paid;
    let rest = paid, oldest = null; for (const b of bills) { if (rest >= b.amount_tetri) { rest -= b.amount_tetri; continue; } oldest = b.date; break; } // FIFO: самая старая неоплаченная поставка
    const lastPay = pays.length ? pays[pays.length - 1].date : null, lastBill = bills.length ? bills[bills.length - 1].date : null;
    const per = SUP_TERMS[x.terms || 'flex'] ?? null; let next = null;
    if (debt > 0 && per && oldest) { const base = lastPay && lastPay > oldest ? lastPay : oldest; next = addDays(base, per); }
    const inP = (dd) => pf && pt && dd.date >= pf && dd.date <= pt; const pBill = bills.filter(inP).reduce((a, d) => a + d.amount_tetri, 0), pPay = pays.filter(inP).reduce((a, d) => a + d.amount_tetri, 0);
    return { period_billed_tetri: pBill, period_paid_tetri: pPay, id: x.id, name: x.name, phone: x.phone, tin: x.tin, iban: x.iban, terms: x.terms || 'flex', note: x.note, active: x.active !== 0, vat: x.vat !== 0, products: (() => { try { return JSON.parse(x.products || '[]'); } catch (e) { return []; } })(), items: (() => { try { return JSON.parse(x.items || '[]'); } catch (e) { return []; } })(), billed_tetri: billed, paid_tetri: paid, debt_tetri: debt,
      last_bill: lastBill, last_pay: lastPay, oldest_unpaid: debt > 0 ? oldest : null, next_due: next, overdue: !!(next && next < today), days_left: next ? dayDiff(today, next) - 1 : null, docs: my.length };
  }).sort((a, b) => b.debt_tetri - a.debt_tetri || (b.last_bill || '').localeCompare(a.last_bill || ''));
  const debt = list.reduce((a, x) => a + Math.max(0, x.debt_tetri), 0);
  return { list, total_debt_tetri: debt, overdue_tetri: list.filter((x) => x.overdue).reduce((a, x) => a + x.debt_tetri, 0), week_tetri: list.filter((x) => x.next_due && x.days_left != null && x.days_left <= 7).reduce((a, x) => a + x.debt_tetri, 0) };
}
on('GET', '/api/sup', 'payroll.manage', async ({ env, url }) => { const d = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x || '') ? x : null; const r = await supSummary(env, d(url.searchParams.get('from')), d(url.searchParams.get('to'))); r.period_billed_tetri = r.list.reduce((a, x) => a + x.period_billed_tetri, 0); r.period_paid_tetri = r.list.reduce((a, x) => a + x.period_paid_tetri, 0); return r; });
on('GET', '/api/sup/:id', 'payroll.manage', async ({ env, params }) => {
  const id = int(params.id, 'id'); const s = (await supSummary(env)).list.find((x) => x.id === id); if (!s) fail(404, 'not_found', 'Поставщик не найден');
  const docs = await db(env).all(`SELECT d.*, st.name AS staff_name FROM sup_docs d LEFT JOIN staff st ON st.id = d.staff_id WHERE d.supplier_id = ? AND d.deleted = 0 ORDER BY d.date DESC, d.id DESC LIMIT 300`, id);
  return { sup: s, docs };
});
on('POST', '/api/sup/save', 'payroll.manage', async ({ env, me, body }) => {
  const name = String(body.name || '').trim().slice(0, 120); if (!name) fail(400, 'no_name', 'Название поставщика');
  const terms = Object.prototype.hasOwnProperty.call(SUP_TERMS, body.terms) ? body.terms : 'flex';
  const tin = String(body.tin || '').replace(/\D/g, '').slice(0, 11) || null; const iban = String(body.iban || '').replace(/\s/g, '').toUpperCase().slice(0, 34) || null;
  const phone = String(body.phone || '').replace(/[^\d+ ]/g, '').trim().slice(0, 30) || null; const note = String(body.note || '').slice(0, 200) || null;
  let id = body.id ? int(body.id, 'id') : null; const D = db(env);
  const dup = (await D.all('SELECT id, name FROM suppliers')).find((x) => x.id !== id && normName(x.name) === normName(name)); if (dup) fail(400, 'dup', 'Такой поставщик уже есть: ' + dup.name);
  if (id) await D.run('UPDATE suppliers SET name = ?, phone = ?, tin = ?, iban = ?, terms = ?, note = ?, active = ? WHERE id = ?', name, phone, tin, iban, terms, note, body.active === false ? 0 : 1, id);
  else id = (await D.run('INSERT INTO suppliers (name, phone, tin, iban, terms, note, items, n) VALUES (?,?,?,?,?,?,?,0)', name, phone, tin, iban, terms, note, '[]')).last_row_id;
  if (body.vat != null) await D.run('UPDATE suppliers SET vat = ? WHERE id = ?', body.vat ? 1 : 0, id);
  if (Array.isArray(body.items)) { const all = new Set((await D.all('SELECT id FROM ingredients')).map((x) => x.id)); await D.run('UPDATE suppliers SET items = ? WHERE id = ?', JSON.stringify([...new Set(body.items.filter((x) => all.has(x)))].slice(0, 80)), id); }
  await audit(env, me.id, 'supplier.save', 'supplier', id, { name, terms, tin }); return { id };
});
async function supPay(env, me, sid, amt, date, method, note, extra = {}) { // оплата поставщику; наличными — сразу из кассы
  const D = db(env); let mv = null;
  if (method === 'cash') { const now = await cashNow(env); if (amt > now.tetri + 100) fail(400, 'too_much', `В кассе по программе только ${(now.tetri / 100).toFixed(2)} ₾`);
    const s = await D.one('SELECT name FROM suppliers WHERE id = ?', sid);
    mv = (await D.run('INSERT INTO cash_moves (kind, amount_tetri, staff_id, shift_id, note) VALUES (?,?,?,?,?)', 'supplier', amt, me ? me.id : null, now.basis === 'open_shift' ? now.shift_id : null, ('Поставщику: ' + (s ? s.name : '') + (note ? ' · ' + note : '')).slice(0, 200))).last_row_id; }
  const r = await D.run('INSERT INTO sup_docs (supplier_id, date, kind, amount_tetri, method, invoice, note, source, bank_tx_id, cash_move_id, staff_id) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
    sid, date, 'pay', amt, method, extra.invoice || null, note || null, extra.source || 'manual', extra.bank_tx_id || null, mv, me ? me.id : null);
  return r.last_row_id;
}
on('POST', '/api/sup/:id/doc', 'payroll.manage', async ({ env, me, params, body }) => {
  const sid = int(params.id, 'id'); const s = await db(env).one('SELECT * FROM suppliers WHERE id = ?', sid); if (!s) fail(404, 'not_found', 'Поставщик не найден');
  const kind = body.kind === 'pay' ? 'pay' : body.kind === 'bill' ? 'bill' : fail(400, 'bad_kind', 'Поставка или оплата?');
  const amt = int(body.amount_tetri, 'amount_tetri'); if (amt <= 0) fail(400, 'bad_amount', 'Сумма больше нуля');
  const date = String(body.date || tbDate()); if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || date > addDays(tbDate(), 1)) fail(400, 'bad_date', 'Проверьте дату');
  const note = String(body.note || '').slice(0, 200), invoice = String(body.invoice || '').slice(0, 60);
  let id;
  if (kind === 'pay') { const method = ['bank', 'cash', 'other'].includes(body.method) ? body.method : 'bank'; id = await supPay(env, me, sid, amt, date, method, note, { invoice });
    if (method === 'cash') { const after = await cashNow(env); await notify(env, `💵 Оплачено поставщику «${s.name}» наличными из кассы: ${(amt / 100).toFixed(2)} ₾ (${me.name}). В кассе теперь ${(after.tetri / 100).toFixed(2)} ₾.`); } }
  else id = (await db(env).run('INSERT INTO sup_docs (supplier_id, date, kind, amount_tetri, invoice, note, source, staff_id) VALUES (?,?,?,?,?,?,?,?)', sid, date, 'bill', amt, invoice || null, note || null, body.opening ? 'opening' : 'manual', me.id)).last_row_id;
  await audit(env, me.id, 'supplier.' + kind, 'supplier', sid, { amount_tetri: amt, date, method: body.method, doc: id });
  return { id, sup: (await supSummary(env)).list.find((x) => x.id === sid) };
});
on('POST', '/api/sup/doc/:id/delete', 'payroll.manage', async ({ env, me, params }) => {
  const id = int(params.id, 'id'); const D = db(env); const d = await D.one('SELECT * FROM sup_docs WHERE id = ? AND deleted = 0', id); if (!d) fail(404, 'not_found', 'Запись не найдена');
  if (d.bank_tx_id) fail(400, 'from_bank', 'Эта оплата из выписки банка — измените её во вкладке «Банк»');
  await D.run('UPDATE sup_docs SET deleted = 1 WHERE id = ?', id);
  if (d.cash_move_id) { const now = await cashNow(env); await D.run('INSERT INTO cash_moves (kind, amount_tetri, staff_id, shift_id, note) VALUES (?,?,?,?,?)', 'in', -d.amount_tetri, me.id, now.basis === 'open_shift' ? now.shift_id : null, 'Отмена оплаты поставщику №' + id); }
  await audit(env, me.id, 'supplier.doc_delete', 'supplier', d.supplier_id, { doc: id, kind: d.kind, amount_tetri: d.amount_tetri }); return { ok: true };
});
async function supReminder(env) { // утром: у кого завтра/сегодня срок оплаты и кто просрочен — владельцу в Telegram (раз в день)
  const td = tbDate(); const k = 'suprem_' + td; if (await db(env).one('SELECT value FROM settings WHERE key = ?', k)) return;
  const S = await supSummary(env); const due = S.list.filter((x) => x.debt_tetri > 0 && x.next_due && x.days_left != null && x.days_left <= 1);
  await db(env).run(`INSERT INTO settings (key, value) VALUES (?, '1') ON CONFLICT(key) DO NOTHING`, k); if (!due.length) return;
  const m = (v) => (v / 100).toFixed(2) + ' ₾';
  await notify(env, '🚚 Оплаты поставщикам:\n' + due.map((x) => `• ${x.name}: ${m(x.debt_tetri)} — ${x.overdue ? 'просрочено с ' + x.next_due.slice(8) + '.' + x.next_due.slice(5, 7) : x.days_left <= 0 ? 'сегодня' : 'завтра'}`).join('\n') + `\nВсего должны поставщикам: ${m(S.total_debt_tetri)}. Подробно: Финансы → Поставщики.`);
}

// ───────── Банк: выписка TBC → движения, раскладка, сверка ─────────
// Выписку (Excel/CSV из интернет-банка TBC) разбирает касса в браузере и присылает строки; сервер не трогает деньги — только читает.
const BANK_IN = ['terminal', 'flitt', 'wolt', 'glovo', 'cash_dep', 'owner_in', 'other_in'];
const BANK_OUT = ['supplier', 'salary', 'tax', 'rent', 'utilities', 'expense', 'bankfee', 'owner_out', 'transfer', 'other_out'];
const bankKeyOf = (t) => [t.partner_tin ? 'tin:' + t.partner_tin : null, t.partner_iban ? 'iban:' + t.partner_iban : null, t.partner ? 'name:' + normName(t.partner) : null].filter(Boolean);
const prevMonthOf = (d) => { const [y, m] = d.slice(0, 7).split('-').map(Number); return m === 1 ? `${y - 1}-12` : `${y}-${String(m - 1).padStart(2, '0')}`; };
async function bankCtx(env) { const D = db(env);
  const [rules, sups, people, co] = await Promise.all([D.all('SELECT * FROM bank_rules'), D.all('SELECT id, name, tin, iban FROM suppliers'), D.all('SELECT id, name FROM people WHERE COALESCE(deleted, 0) = 0'), getSettings(env).then((S) => S.company || {})]);
  return { rules: Object.fromEntries(rules.map((r) => [r.key, r])), sups, people, ownTin: co.tin || '' }; }
function bankGuess(t, C) {
  const inc = t.amount_tetri > 0; const ok = (k) => (inc ? BANK_IN : BANK_OUT).includes(k);
  for (const key of bankKeyOf(t)) { const r = C.rules[key]; if (r && ok(r.kind)) return { kind: r.kind, ref: r.ref, add_exp: !!r.add_exp, how: 'rule' }; }
  const txt = ((t.partner || '') + ' ' + (t.descr || '')).toLowerCase(); const pn = normName(t.partner);
  if (C.ownTin && t.partner_tin === C.ownTin) return { kind: inc ? 'other_in' : 'transfer', how: 'own' }; // между своими счетами
  if (inc) {
    if (/wolt/.test(txt)) return { kind: 'wolt', how: 'text' };
    if (/glovo|foodfast|delivery hero/.test(txt)) return { kind: 'glovo', how: 'text' };
    if (/flitt|fondy/.test(txt)) return { kind: 'flitt', how: 'text' };
    if (/pos\b|pos[- ]|ტერმინ|terminal|მერჩანტ|merchant|acquir|ეკვაირ|ბარათებით ანგარიშსწორ|ბარათით გადახდ/.test(txt)) return { kind: 'terminal', how: 'text' };
    if (/ნაღდი ფულის შეტან|cash deposit|თანხის შეტან|შეტანა/.test(txt)) return { kind: 'cash_dep', how: 'text' };
    return { kind: 'unknown' };
  }
  if (/სახაზინო|treasury|ხაზინ|შემოსავლების სამსახურ|ბიუჯეტ/.test(txt) || /^GE\d\dNB/.test(t.partner_iban || '')) return { kind: 'tax', how: 'text' };
  if (/საკომისიო|commission|მომსახურების საფასური|service fee|ანგარიშის მომსახურ/.test(txt) && (!t.partner || /tbc|თიბისი/.test(txt))) return { kind: 'bankfee', how: 'text' };
  const s = C.sups.find((x) => (t.partner_tin && x.tin && x.tin === t.partner_tin) || (t.partner_iban && x.iban && x.iban === t.partner_iban) || (pn && pn.length > 3 && normName(x.name) === pn));
  if (s) return { kind: 'supplier', ref: String(s.id), how: 'supplier' };
  const p = C.people.find((x) => { const a = normName(x.name).split(' ').filter((w) => w.length > 2); return a.length && a.every((w) => pn.includes(w)); });
  if (p) return { kind: 'salary', ref: String(p.id), how: 'person' };
  if (/ენერგო|energo|ელექტრო|დენის/.test(txt)) return { kind: 'utilities', how: 'text' };
  if (/იჯარ|rent\b|аренд/.test(txt)) return { kind: 'rent', how: 'text' };
  return { kind: 'unknown' };
}
// что делает раскладка: оплата поставщику → долг меньше; Wolt/Glovo → инвойс оплачен; комиссия банка → в расходы
async function bankApply(env, me, t) {
  const D = db(env);
  if (t.kind === 'supplier' && t.ref) { const sid = Number(t.ref); const amt = -t.amount_tetri;
    const man = await D.one(`SELECT id FROM sup_docs WHERE supplier_id = ? AND kind = 'pay' AND method = 'bank' AND bank_tx_id IS NULL AND deleted = 0 AND amount_tetri = ? AND date BETWEEN ? AND ? ORDER BY ABS(julianday(date) - julianday(?)) LIMIT 1`, sid, amt, addDays(t.date, -10), addDays(t.date, 10), t.date);
    if (man) await D.run('UPDATE sup_docs SET bank_tx_id = ? WHERE id = ?', t.id, man.id); // уже внесли вручную «оплачено по банку» — просто связываем, без двойного учёта
    else await supPay(env, me, sid, amt, t.date, 'bank', (t.partner || '') + (t.descr ? ' · ' + t.descr : ''), { source: 'bank', bank_tx_id: t.id }); }
  if ((t.kind === 'wolt' || t.kind === 'glovo') && t.amount_tetri > 0) {
    const inv = await D.one(`SELECT id, payout_tetri FROM platform_invoices WHERE platform = ? AND paid_at IS NULL AND ABS(payout_tetri - ?) <= 100 ORDER BY period_to LIMIT 1`, t.kind, t.amount_tetri).catch(() => null);
    if (inv) { await D.run('UPDATE platform_invoices SET paid_tetri = ?, paid_at = ?, paid_tx = ? WHERE id = ?', t.amount_tetri, t.date, t.id, inv.id); await D.run('UPDATE bank_tx SET ref = ? WHERE id = ?', String(inv.id), t.id); } }
  if (t.kind === 'expense' && t.add_exp && t.amount_tetri < 0 && EXP_CATS.includes(t.ref)) await D.run('INSERT INTO expenses (date, category, amount_tetri, vat_included, supplier, note, created_by, bank_tx_id) VALUES (?,?,?,?,?,?,?,?)', t.date, t.ref, -t.amount_tetri, t.vat ? 1 : 0, (t.partner || '').slice(0, 80) || null, 'из выписки банка', me ? me.id : null, t.id);
  if (t.kind === 'bankfee' && t.amount_tetri < 0) await D.run('INSERT INTO expenses (date, category, amount_tetri, vat_included, supplier, note, created_by, bank_tx_id) VALUES (?,?,?,?,?,?,?,?)', t.date, 'bank', -t.amount_tetri, 0, 'TBC', ('из выписки: ' + (t.descr || '')).slice(0, 200), me ? me.id : null, t.id);
}
async function bankUnapply(env, t) {
  const D = db(env);
  await D.run(`UPDATE sup_docs SET deleted = 1 WHERE bank_tx_id = ? AND source = 'bank'`, t.id); await D.run(`UPDATE sup_docs SET bank_tx_id = NULL WHERE bank_tx_id = ? AND source != 'bank'`, t.id);
  await D.run('UPDATE platform_invoices SET paid_tetri = NULL, paid_at = NULL, paid_tx = NULL WHERE paid_tx = ?', t.id).catch(() => {});
  await D.run('UPDATE expenses SET deleted = 1 WHERE bank_tx_id = ?', t.id);
}
on('POST', '/api/bank/import', 'payroll.manage', async ({ env, me, body }) => {
  const rows = Array.isArray(body.rows) ? body.rows.slice(0, 5000) : fail(400, 'no_rows', 'В файле нет строк');
  const D = db(env); const C = await bankCtx(env); let added = 0, dup = 0, bad = 0; const dates = [];
  const imp = (await D.run('INSERT INTO bank_imports (staff_id, file, rows, account) VALUES (?,?,?,?)', me.id, String(body.file || '').slice(0, 120), rows.length, String(body.account || '').slice(0, 40) || null)).last_row_id;
  for (const r0 of rows) {
    const date = String(r0.date || ''); const amt = Math.round(Number(r0.amount_tetri));
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(amt) || !amt) { bad++; continue; }
    const t = { date, amount_tetri: amt, currency: String(r0.currency || 'GEL').toUpperCase().slice(0, 3), partner: String(r0.partner || '').trim().slice(0, 160) || null, partner_iban: String(r0.partner_iban || '').replace(/\s/g, '').toUpperCase().slice(0, 34) || null,
      partner_tin: String(r0.partner_tin || '').replace(/\D/g, '').slice(0, 11) || null, descr: String(r0.descr || '').trim().slice(0, 300) || null, doc_no: String(r0.doc_no || '').trim().slice(0, 60) || null, txid: String(r0.txid || '').trim().slice(0, 80) };
    const ukey = t.txid ? 'id:' + t.txid : await sha256([t.date, t.amount_tetri, t.currency, t.partner_iban || '', t.partner || '', t.descr || '', t.doc_no || '', r0.balance ?? ''].join('|'));
    const g = t.currency === 'GEL' ? bankGuess(t, C) : { kind: 'unknown' };
    const month = ['salary', 'tax'].includes(g.kind) ? prevMonthOf(t.date) : null;
    const res = await D.run('INSERT OR IGNORE INTO bank_tx (ukey, date, amount_tetri, currency, partner, partner_iban, partner_tin, descr, doc_no, kind, ref, month, import_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ukey, t.date, t.amount_tetri, t.currency, t.partner, t.partner_iban, t.partner_tin, t.descr, t.doc_no, g.kind, g.ref || null, month, imp);
    if (!res.changes) { dup++; continue; } added++; dates.push(t.date);
    if (g.kind !== 'unknown') await bankApply(env, me, Object.assign(t, { id: res.last_row_id, kind: g.kind, ref: g.ref || null, add_exp: g.add_exp }));
  }
  dates.sort(); await D.run('UPDATE bank_imports SET added = ?, period_from = ?, period_to = ? WHERE id = ?', added, dates[0] || null, dates[dates.length - 1] || null, imp);
  await audit(env, me.id, 'bank.import', 'bank', imp, { rows: rows.length, added, dup, bad });
  const unk = (await D.one(`SELECT COUNT(*) AS n FROM bank_tx WHERE kind = 'unknown'`)).n;
  return { added, dup, bad, unknown: unk };
});
on('GET', '/api/bank', 'payroll.manage', async ({ env, url }) => {
  const D = db(env); const q = url.searchParams; const f = q.get('from') || addDays(tbDate(), -45), t = q.get('to') || tbDate(); const k = q.get('kind');
  const [tx, unk, imps, sups, people] = await Promise.all([
    D.all(`SELECT * FROM bank_tx WHERE date BETWEEN ? AND ? ${k ? 'AND kind = ?' : ''} ORDER BY date DESC, id DESC LIMIT 1500`, ...(k ? [f, t, k] : [f, t])),
    D.one(`SELECT COUNT(*) AS n FROM bank_tx WHERE kind = 'unknown'`), D.all('SELECT * FROM bank_imports ORDER BY id DESC LIMIT 10'),
    D.all('SELECT id, name FROM suppliers ORDER BY name'), D.all('SELECT id, name FROM people WHERE COALESCE(deleted, 0) = 0 ORDER BY name')]);
  const last = await D.one('SELECT MIN(date) AS a, MAX(date) AS b FROM bank_tx');
  return { from: f, to: t, tx, unknown: unk.n, imports: imps, sups, people, covered: last, recon: await bankRecon(env), rates: await bankRates(env) };
});
on('POST', '/api/bank/:id/set', 'payroll.manage', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); const D = db(env); const t = await D.one('SELECT * FROM bank_tx WHERE id = ?', id); if (!t) fail(404, 'not_found', 'Движение не найдено');
  const kind = String(body.kind || ''); const inc = t.amount_tetri > 0;
  if (kind !== 'unknown' && !(inc ? BANK_IN : BANK_OUT).includes(kind)) fail(400, 'bad_kind', 'Этот вид не подходит для ' + (inc ? 'поступления' : 'списания'));
  let ref = body.ref != null && body.ref !== '' ? String(body.ref).slice(0, 40) : null;
  if (kind === 'supplier') { if (!ref && body.new_supplier) ref = String(await supId(env, body.new_supplier, { tin: t.partner_tin })); if (!ref) fail(400, 'no_supplier', 'Выберите поставщика'); if (t.partner_iban) await D.run('UPDATE suppliers SET iban = COALESCE(iban, ?) WHERE id = ?', t.partner_iban, Number(ref)); }
  if (kind === 'salary' && !ref) fail(400, 'no_person', 'Выберите сотрудника');
  if (kind === 'expense' && !EXP_CATS.includes(ref)) fail(400, 'bad_category', 'Выберите категорию расхода');
  await bankUnapply(env, t);
  const month = ['salary', 'tax'].includes(kind) ? (/^\d{4}-\d{2}$/.test(body.month || '') ? body.month : prevMonthOf(t.date)) : null;
  await D.run('UPDATE bank_tx SET kind = ?, ref = ?, month = ?, auto = 0, note = ? WHERE id = ?', kind, ref, month, String(body.note || '').slice(0, 200) || null, id);
  const addExp = kind === 'expense' && !!body.add_expense; const t2 = Object.assign({}, t, { kind, ref, month, add_exp: addExp, vat: !!body.vat });
  if (kind !== 'unknown') await bankApply(env, me, t2);
  let same = 0;
  if (body.remember && kind !== 'unknown') { const key = bankKeyOf(t)[0]; if (key) { await D.run('INSERT INTO bank_rules (key, kind, ref, add_exp) VALUES (?,?,?,?) ON CONFLICT(key) DO UPDATE SET kind = excluded.kind, ref = excluded.ref, add_exp = excluded.add_exp', key, kind, ref, addExp ? 1 : 0);
    // такие же неузнанные движения от этого контрагента — сразу раскладываем
    const others = await D.all(`SELECT * FROM bank_tx WHERE kind = 'unknown' AND id != ?`, id);
    for (const o of others) if (bankKeyOf(o)[0] === key && (o.amount_tetri > 0) === inc) { const mo = ['salary', 'tax'].includes(kind) ? prevMonthOf(o.date) : null;
      await D.run('UPDATE bank_tx SET kind = ?, ref = ?, month = ? WHERE id = ?', kind, ref, mo, o.id); await bankApply(env, me, Object.assign({}, o, { kind, ref, month: mo, add_exp: addExp })); same++; } } }
  await audit(env, me.id, 'bank.set', 'bank', id, { kind, ref, remember: !!body.remember, same });
  return { ok: true, same };
});
// Реальная комиссия банка: сколько продали картой / онлайн и сколько банк зачислил (за дни, полностью покрытые выпиской)
async function bankRates(env) {
  const D = db(env); const cov = await D.one(`SELECT MIN(date) AS a, MAX(date) AS b FROM bank_tx`).catch(() => null); if (!cov || !cov.a) return {};
  const a = cov.a, b = addDays(cov.b, -3); if (b < a) return {}; // последние дни — деньги ещё в пути
  const sales = await D.one(`SELECT COALESCE(SUM(CASE WHEN p.method = 'card' THEN p.total_tetri ELSE COALESCE(p.card_tetri, 0) END),0) AS card, COALESCE(SUM(CASE WHEN p.method = 'online' THEN p.total_tetri END),0) AS online
    FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at,'+4 hours')) BETWEEN ? AND ?`, addDays(a, -1), addDays(b, -1));
  const cr = await D.all(`SELECT kind, COALESCE(SUM(amount_tetri),0) AS s FROM bank_tx WHERE kind IN ('terminal','flitt') AND date BETWEEN ? AND ? GROUP BY kind`, a, b);
  const got = (k) => (cr.find((x) => x.kind === k) || {}).s || 0; const out = {};
  const rate = (sold, rec) => { if (sold < 20000 || !rec) return null; const p = Math.round((1 - rec / sold) * 10000) / 100; return p >= 0 && p <= 6 ? p : null; }; // только правдоподобные 0–6% и от 200 ₾ оборота
  const tr = rate(sales.card, got('terminal')), fr = rate(sales.online, got('flitt')); if (tr != null) out.terminal = tr; if (fr != null) out.flitt = fr; out.period = [a, b];
  return out;
}
// «Нам должны»: продали, а денег на счёте ещё нет — терминал, Flitt (по выписке), Wolt и Glovo (по их инвойсам)
async function bankRecon(env) {
  const D = db(env); const cov = await D.one(`SELECT MIN(date) AS a, MAX(date) AS b FROM bank_tx`); const S = await getSettings(env); const F = Object.assign({ flitt: 1.8, terminal: 1.5 }, S.fees || {});
  const out = { covered_to: cov && cov.b, items: [] }; if (!cov || !cov.a) return out;
  const R = await bankRates(env); const tR = R.terminal ?? F.terminal, fR = R.flitt ?? F.flitt;
  const sales = await D.one(`SELECT COALESCE(SUM(CASE WHEN p.method = 'card' THEN p.total_tetri ELSE COALESCE(p.card_tetri, 0) END),0) AS card, COALESCE(SUM(CASE WHEN p.method = 'online' THEN p.total_tetri END),0) AS online
    FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at,'+4 hours')) BETWEEN ? AND ?`, addDays(cov.a, -1), tbDate());
  const cr = await D.all(`SELECT kind, COALESCE(SUM(amount_tetri),0) AS s, MAX(date) AS last FROM bank_tx WHERE kind IN ('terminal','flitt') AND date >= ? GROUP BY kind`, cov.a);
  for (const [k, sold, r] of [['terminal', sales.card, tR], ['flitt', sales.online, fR]]) { const c = cr.find((x) => x.kind === k) || {}; const exp = Math.round(sold * (1 - r / 100));
    out.items.push({ kind: k, sold_tetri: sold, rate_pct: r, expected_tetri: exp, received_tetri: c.s || 0, last: c.last || null, pending_tetri: exp - (c.s || 0) }); }
  const sett = await settlementsSummary(env).catch(() => null);
  if (sett) for (const p of sett.platforms || []) { const ni = (p.not_invoiced || {}); // выплаты площадки в выписке, ещё не привязанные к инвойсу, — это деньги за период без инвойса
    const un = await D.one(`SELECT COALESCE(SUM(amount_tetri),0) AS s FROM bank_tx WHERE kind = ? AND amount_tetri > 0 AND ref IS NULL AND date >= ?`, p.platform, ni.since || cov.a).catch(() => ({ s: 0 }));
    const rest = Math.max(0, (ni.expected_payout_tetri || 0) - un.s);
    out.items.push({ kind: p.platform, pending_tetri: (p.invoiced_owed_tetri || 0) + rest, invoiced_owed_tetri: p.invoiced_owed_tetri || 0, not_invoiced_tetri: rest, received_unlinked_tetri: un.s }); }
  out.total_pending_tetri = out.items.reduce((a, x) => a + Math.max(0, x.pending_tetri || 0), 0);
  return out;
}
// P&L за любой период: продажи → без НДС → минус продукты, списания, площадки, зарплаты (пропорционально дням), расходы → прибыль
const DT = (col) => `date(datetime(${col},'+4 hours'))`;
function monthsBetween(from, to) { const out = []; let y = +from.slice(0, 4), m = +from.slice(5, 7); const ey = +to.slice(0, 4), em = +to.slice(5, 7);
  while (y < ey || (y === ey && m <= em)) { out.push(`${y}-${String(m).padStart(2, '0')}`); m++; if (m > 12) { m = 1; y++; } } return out; }
const dayDiff = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5) + 1;
/* Комиссии банка: терминал (оплата картой на кассе / курьеру) и Flitt (онлайн на сайте). Ставка — из настроек,
   а когда загружена выписка банка — реальная, по тому, сколько банк фактически зачислил (bankRates). */
async function bankFeesRange(env, from, to, S) {
  S = S || await getSettings(env); const F = Object.assign({ flitt: 1.8, flittFx: 2.5, terminal: 1.5 }, S.fees || {});
  const r = await db(env).one(`SELECT COALESCE(SUM(CASE WHEN p.method = 'card' THEN p.total_tetri ELSE COALESCE(p.card_tetri, 0) END),0) AS card, COALESCE(SUM(CASE WHEN p.method = 'online' THEN p.total_tetri END),0) AS online FROM sales p JOIN orders o ON o.id = p.order_id
    WHERE COALESCE(o.is_test, 0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ?`, from, to).catch(() => ({ card: 0, online: 0 }));
  const real = await bankRates(env).catch(() => ({}));
  const tR = real.terminal != null ? real.terminal : F.terminal, fR = real.flitt != null ? real.flitt : F.flitt;
  const terminal = Math.round(r.card * tR / 100), flitt = Math.round(r.online * fR / 100);
  return { card_tetri: r.card, online_tetri: r.online, terminal_tetri: terminal, flitt_tetri: flitt, total_tetri: terminal + flitt, terminal_rate_pct: tR, flitt_rate_pct: fR, terminal_real: real.terminal != null, flitt_real: real.flitt != null };
}
async function pnlRange(env, from, to, opts = {}) {
  const D = db(env); const S = await getSettings(env); const T = S.tax; const today = tbDate();
  // запуск программы (26.11.2026): до этого дня зарплаты и расходы в прибыль не идут — учёт начат с нуля на следующий день после обнуления
  const lr = await D.one(`SELECT value FROM settings WHERE key = 'launch_reset'`).catch(() => null); let startDay = '2000-01-01';
  try { if (lr) startDay = addDays(tbDate(new Date(String(JSON.parse(lr.value).at).replace(' ', 'T') + 'Z')), 1); } catch (e) {}
  const vatK = T.vatPayer ? T.vat / (100 + T.vat) : 0;
  const months = monthsBetween(from, to); await Promise.all(months.map((mo) => materializeRecurring(env, mo)));
  const payP = Promise.all(months.map((mo) => payroll(env, mo)));
  const wasteP = D.one(`SELECT COALESCE(SUM(sm.cost_tetri),0) AS c FROM stock_moves sm LEFT JOIN orders o ON o.id = sm.order_id WHERE sm.kind = 'writeoff' AND COALESCE(o.is_test, 0) = 0 AND ${DT('sm.created_at')} BETWEEN ? AND ?`, from, to);
  // пиццы сотрудникам и тестовые — это не «порча», считаем отдельной строкой (продукты всё равно ушли)
  // инвентаризация: недостача (минус излишки) — продукты, которые ушли «мимо рецептов» (перерасход, порча, кражи)
  const invP = D.one(`SELECT COALESCE(-SUM(cost_tetri),0) AS c FROM stock_moves WHERE kind = 'inventory' AND ${DT('created_at')} BETWEEN ? AND ?`, from, to);
  const mealsP = D.one(`SELECT COALESCE(SUM(sm.cost_tetri),0) AS c FROM stock_moves sm JOIN orders o ON o.id = sm.order_id WHERE sm.kind = 'writeoff' AND o.meal IS NOT NULL AND COALESCE(o.is_test, 0) = 0 AND ${DT('sm.created_at')} BETWEEN ? AND ?`, from, to);
  // аннулированные после оплаты заказы: из выручки ушли, но продукты на них уже потрачены — это потери, как списание
  const voidP = D.one(`SELECT COALESCE(SUM(sm.cost_tetri),0) AS c FROM stock_moves sm JOIN voids v ON v.order_id = sm.order_id JOIN orders o ON o.id = sm.order_id WHERE sm.kind = 'sale' AND COALESCE(o.is_test, 0) = 0 AND ${DT('v.created_at')} BETWEEN ? AND ?`, from, to).catch(() => ({ c: 0 }));
  const buyP = D.one(`SELECT COALESCE(SUM(cost_tetri),0) AS c, COALESCE(SUM(CASE WHEN COALESCE(vat, 1) = 1 THEN cost_tetri ELSE 0 END),0) AS cv FROM stock_moves WHERE kind = 'receipt' AND delta > 0 AND ${DT('created_at')} BETWEEN ? AND ?`, from, to); // закупки: всего и с НДС (местные овощи и т.п. бывают без НДС) // закупки продуктов (приход на склад)
  const exP = D.all(`SELECT category, SUM(amount_tetri) AS gross, SUM(CASE WHEN vat_included = 1 THEN amount_tetri ELSE 0 END) AS with_vat FROM expenses WHERE deleted = 0 AND recurring_id IS NULL AND date BETWEEN ? AND ? AND date >= ? GROUP BY category`, from, to, startDay);
  // ежемесячные (аренда и т.п.) делим по дням месяца — иначе 1-го числа вся аренда падает на один день
  const recP = D.all(`SELECT category, amount_tetri, vat_included, substr(date,1,7) AS mo FROM expenses WHERE deleted = 0 AND recurring_id IS NOT NULL AND substr(date,1,7) BETWEEN substr(?,1,7) AND substr(?,1,7)`, from, to);
  const settP = opts.sett ? Promise.resolve(opts.sett) : settlementsSummary(env);
  const bfP = bankFeesRange(env, from, to, S);
  const chansP = D.all('SELECT id, commission_bp FROM channels');
  const [ch, cogsRows, pizRow] = await Promise.all([D.all(`SELECT o.channel, COUNT(*) AS orders, SUM(p.total_tetri) AS total_tetri FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ? GROUP BY o.channel`, from, to),
    D.all(`SELECT o.channel, SUM(oi.qty * oi.unit_cost_tetri) AS c FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id
    WHERE COALESCE(o.is_test, 0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ? GROUP BY o.channel`, from, to),
    D.one(`SELECT COALESCE(SUM(oi.qty),0) AS n FROM order_items oi JOIN products pr ON pr.id = oi.product_id JOIN sales p ON p.order_id = oi.order_id JOIN orders o ON o.id = oi.order_id
    WHERE COALESCE(o.is_test, 0) = 0 AND pr.category_id = 'pizza' AND ${DT('p.created_at')} BETWEEN ? AND ?`, from, to)]);
  // продукты по рецептам считаем без НДС (как закупки): цены поставщиков внесены с НДС, а НДС плательщик возвращает
  const noVat = (v) => (T.vatPayer && T.costsInclVat !== false ? Math.round(v * (1 - vatK)) : v);
  const cogsBy = Object.fromEntries(cogsRows.map((r) => [r.channel, noVat(r.c || 0)])); const pizzas = pizRow.n; const cogsGross = cogsRows.reduce((a, r) => a + Math.round(r.c || 0), 0);
  const [sett, chRows, pays, wasteRow, ex0, recRows] = await Promise.all([settP, chansP, payP, wasteP, exP, recP]);
  const ex = ex0.map((r) => Object.assign({}, r)); const todayD = tbDate();
  for (const r of recRows) { const md = monthDays(r.mo), ms = `${r.mo}-01`, me = `${r.mo}-${String(md).padStart(2, '0')}`;
    let a0 = from > ms ? from : ms; if (a0 < startDay) a0 = startDay; let b0 = to < me ? to : me; if (b0 > todayD) b0 = todayD;
    const k = b0 < a0 ? 0 : Math.min(1, dayDiff(a0, b0) / md); if (!k) continue; const v = Math.round(r.amount_tetri * k);
    let e = ex.find((x) => x.category === r.category); if (!e) ex.push(e = { category: r.category, gross: 0, with_vat: 0 }); e.gross += v; if (r.vat_included) e.with_vat += v; }
  const realRate = Object.fromEntries(sett.platforms.map((x) => [x.platform, x.real_rate_pct]));
  const chans = Object.fromEntries(chRows.map((c) => [c.id, c.commission_bp / 100]));
  const channels = ch.map((c) => {
    const rate = PLATS.includes(c.channel) ? (realRate[c.channel] ?? chans[c.channel] ?? 0) : 0;
    const fees = Math.round(c.total_tetri * rate / 100), vat = Math.round(c.total_tetri * vatK), cogs = cogsBy[c.channel] || 0;
    return { channel: c.channel, orders: c.orders, revenue_tetri: c.total_tetri, vat_tetri: vat, net_revenue_tetri: c.total_tetri - vat, cogs_tetri: cogs, platform_fees_tetri: fees, platform_rate_pct: rate,
      contribution_tetri: c.total_tetri - vat - cogs - fees, avg_check_tetri: c.orders ? Math.round(c.total_tetri / c.orders) : 0 };
  });
  const sum = (k) => channels.reduce((a, c) => a + c[k], 0);
  const meals = noVat((await mealsP).c); const inv = noVat((await invP).c); const voidCost = noVat((await voidP).c); const waste = Math.max(0, noVat(wasteRow.c) - meals) + voidCost; const buyR = await buyP; const buy = buyR.c; const buyWithVat = buyR.cv; // если закупки за период внесены — продукты считаем по закупкам (списания уже внутри), иначе по рецептам
  const buyVat = buyWithVat && T.vatPayer ? Math.round(buyWithVat * vatK) : 0; const prodNet = null; // прибыль считаем по проданному: себестоимость проданных пицц и напитков по рецептам (+ списания), а не по закупкам — закупка идёт на склад
  // зарплаты: месячные начисления пропорционально дням периода в каждом месяце
  const prT = { gross: 0, net: 0, income_tax: 0, pension_emp: 0, pension_er: 0, employer_cost: 0, to_pay: 0, advances: 0, pool: 0 };
  for (const [i, mo] of months.entries()) {
    const md = monthDays(mo), ms = `${mo}-01`, me = `${mo}-${String(md).padStart(2, '0')}`;
    let a0 = from > ms ? from : ms; if (a0 < startDay) a0 = startDay; let b0 = to < me ? to : me; if (b0 > today) b0 = today; // зарплата набегает по дням — вперёд не считаем
    const ov = b0 < a0 ? 0 : dayDiff(a0, b0); const k = Math.min(1, Math.max(0, ov / md));
    const pr = pays[i];
    for (const key of ['gross', 'net', 'income_tax', 'pension_emp', 'pension_er', 'employer_cost', 'to_pay', 'advances']) prT[key] += Math.round(pr.totals[key] * k);
    prT.pool += Math.round(pr.pool.pool_tetri * k);
  }
  const expenses = ex.map((e) => { const vatIn = T.vatPayer && (e.category === 'utilities' || e.category === 'rent') ? Math.round(e.gross * T.vat / (100 + T.vat)) : 0; /* зачёт НДС — по продуктам, за свет и аренду (аренда и свет всегда с НДС 18% — владелец, 23.12.2026); прочие расходы полной суммой */ return { category: e.category, gross_tetri: e.gross, vat_in_tetri: vatIn, net_tetri: e.gross - vatIn }; });
  const expNet = expenses.reduce((a, e) => a + e.net_tetri, 0);
  const rev = sum('revenue_tetri'), netRev = sum('net_revenue_tetri'), cogs = sum('cogs_tetri'), fees = sum('platform_fees_tetri');
  const labor = prT.employer_cost; const BF = await bfP; const bankFees = BF.total_tetri;
  const gross = netRev - (prodNet != null ? prodNet : cogs + waste + meals + inv) - fees - bankFees;
  const ebit = gross - labor - expNet;
  const lastDay = to > today ? today : to; const days = Math.max(1, dayDiff(from, lastDay < from ? from : lastDay)); const fullDays = dayDiff(from, to);
  const fixed = labor + expNet, varRate = netRev ? (cogs + waste + meals + Math.max(0, inv) + fees + bankFees) / netRev : 0.35;
  const breakevenNet = varRate < 1 ? Math.round(fixed / (1 - varRate)) : null;
  const pct = (a) => (netRev ? Math.round(a * 1000 / netRev) / 10 : 0);
  const k = { food_cost_pct: pct(cogs), waste_pct: pct(waste), labor_pct: pct(labor), platform_pct: pct(fees), rent_pct: pct((expenses.find((e) => e.category === 'rent') || {}).net_tetri || 0), profit_pct: pct(ebit) };
  const F = [];
  if (k.food_cost_pct > 35) F.push(['bad', `Себестоимость продуктов ${k.food_cost_pct}% — выше нормы для пиццерии (28–32%). Проверьте граммовки, цены поставщиков и списания.`, `პროდუქტების თვითღირებულება ${k.food_cost_pct}% — პიცერიის ნორმაზე მაღალია (28–32%). შეამოწმეთ გრამაჟი, მომწოდებლების ფასები და ჩამოწერები.`, 'food']);
  else if (cogs && k.food_cost_pct < 20) F.push(['warn', `Себестоимость ${k.food_cost_pct}% — подозрительно низкая: возможно, не у всех позиций внесены рецепты.`, `თვითღირებულება ${k.food_cost_pct}% — საეჭვოდ დაბალია: შესაძლოა ყველა პოზიციას რეცეპტი არ აქვს.`, 'foodlow']);
  if (k.labor_pct > 32) F.push(['bad', `Зарплаты с налогами — ${k.labor_pct}% выручки (норма 25–30%). Сравните выручку на час работы сотрудников в разделе «Зарплаты».`, `ხელფასები გადასახადებით — ამონაგების ${k.labor_pct}% (ნორმა 25–30%). შეადარეთ თანამშრომლების სამუშაო საათები განყოფილებაში „ხელფასები“.`, 'labor']);
  if (k.rent_pct > 12) F.push(['warn', `Аренда — ${k.rent_pct}% выручки (норма до 10%).`, `იჯარა — ამონაგების ${k.rent_pct}% (ნორმა 10%-მდე).`, 'rent']);
  for (const c of channels) if (PLATS.includes(c.channel) && c.platform_rate_pct > 30) F.push(['bad', `${c.channel === 'glovo' ? 'Glovo' : 'Wolt'} забирает ${c.platform_rate_pct}% — каждый заказ через сайт вместо площадки экономит столько же.`, `${c.channel === 'glovo' ? 'Glovo' : 'Wolt'} იღებს ${c.platform_rate_pct}%-ს — ყოველი შეკვეთა საიტით პლატფორმის ნაცვლად ამდენს ზოგავს.`, 'plat_' + c.channel]);
  if (waste && k.waste_pct > 3) F.push(['warn', `Списания ${k.waste_pct}% выручки — выше 3%. Посмотрите причины в «Склад → история».`, `ჩამოწერები ამონაგების ${k.waste_pct}% — 3%-ზე მეტი. მიზეზები ნახეთ „საწყობში“.`, 'waste']);
  if (!labor) F.push(['warn', 'Зарплаты за период не внесены — прибыль завышена. Заполните раздел «Зарплаты».', 'ხელფასები პერიოდისთვის შეტანილი არ არის — მოგება გაზრდილია. შეავსეთ „ხელფასები“.', 'nolabor']);
  if (!expNet) F.push(['warn', 'Расходы за период не внесены (аренда, свет, газ…) — прибыль завышена.', 'ხარჯები პერიოდისთვის შეტანილი არ არის (იჯარა, დენი, გაზი…) — მოგება გაზრდილია.', 'noexp']);
  if (ebit < 0) { const be = breakevenNet ? (breakevenNet / (1 - vatK) / 100 / fullDays).toFixed(0) : '—'; F.push(['bad', `Период в минусе на ${(ebit / -100).toFixed(2)} ₾. Для безубыточности нужно ≈${be} ₾ продаж в день.`, `პერიოდი მინუსშია ${(ebit / -100).toFixed(2)} ₾-ით. უზარალობისთვის საჭიროა ≈${be} ₾ გაყიდვა დღეში.`, 'loss']); }
  const partial = to > today && from <= today;
  return { from, to, days_in_period: days, vat_payer: !!T.vatPayer, channels, totals: { orders: sum('orders'), revenue_tetri: rev, vat_tetri: sum('vat_tetri'), net_revenue_tetri: netRev, cogs_tetri: cogs, waste_tetri: waste, meals_tetri: meals, inventory_tetri: inv,
      purchases_tetri: buy, purchases_with_vat_tetri: buyWithVat, purchases_vat_in_tetri: buyVat, products_mode: 'recipes', void_cost_tetri: voidCost,
      cogs_gross_tetri: Math.max(cogs, cogsGross), vat_in_cogs_tetri: Math.max(0, cogsGross - cogs), vat_in_exp_tetri: expenses.reduce((a, e) => a + (e.vat_in_tetri || 0), 0),
      vat_payable_tetri: sum('vat_tetri') - Math.max(0, cogsGross - cogs) - expenses.reduce((a, e) => a + (e.vat_in_tetri || 0), 0), vat_budget_tetri: sum('vat_tetri') - (buy && T.vatPayer ? Math.round(buy * vatK) : 0) - expenses.reduce((a, e) => a + (e.vat_in_tetri || 0), 0),
      platform_fees_tetri: fees, bank_fees_tetri: bankFees, bank_fees: BF, fees_wolt_tetri: (channels.find((c) => c.channel === 'wolt') || {}).platform_fees_tetri || 0, fees_glovo_tetri: (channels.find((c) => c.channel === 'glovo') || {}).platform_fees_tetri || 0, gross_profit_tetri: gross, labor_tetri: labor, expenses_tetri: expNet, profit_tetri: ebit, pizzas, avg_check_tetri: sum('orders') ? Math.round(rev / sum('orders')) : 0,
      profit_per_pizza_tetri: pizzas ? Math.round(ebit / pizzas) : 0, breakeven_net_tetri: breakevenNet, breakeven_per_day_tetri: breakevenNet ? Math.round(breakevenNet / (1 - vatK) / fullDays) : null,
      revenue_per_day_tetri: Math.round(rev / days),
      forecast_profit_tetri: partial ? Math.round(gross * fullDays / days - labor - expNet) : ebit, partial }, payroll: prT, expenses, kpi: k, findings: F };
}
async function pnl(env, month) { const md = String(monthDays(month)).padStart(2, '0'); const r = await pnlRange(env, `${month}-01`, `${month}-${md}`); r.month = month; return r; }
const dateArg = (v, k) => { const s = String(v || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail(400, 'bad_date', 'Дата ' + k); return s; };
/* Налоги к уплате до 15-го числа следующего месяца: НДС (18% с продаж − НДС в закупках по накладным), подоходный 20% и пенсия с зарплат */
function taxDue(month) { const [y, m] = month.split('-').map(Number); const d = new Date(Date.UTC(m === 12 ? y + 1 : y, m === 12 ? 0 : m, 15)); const wd = d.getUTCDay(); if (wd === 6) d.setUTCDate(17); else if (wd === 0) d.setUTCDate(16); return d.toISOString().slice(0, 10); }
async function taxMonth(env, month) {
  const S = await getSettings(env); const T = S.tax; const vatK = T.vatPayer ? T.vat / (100 + T.vat) : 0;
  const md = String(monthDays(month)).padStart(2, '0'); const today = tbDate();
  const [P, PR] = await Promise.all([pnlRange(env, `${month}-01`, `${month}-${md}`), payroll(env, month).catch(() => null)]); const t = P.totals, pr = PR ? PR.totals : (P.payroll || {});
  const vatOut = t.vat_tetri || 0, buy = t.purchases_tetri || 0, buyV = t.purchases_with_vat_tetri != null ? t.purchases_with_vat_tetri : buy, vatIn = T.vatPayer ? Math.round(buyV * vatK) : 0, vatPow = t.vat_in_exp_tetri || 0;
  const vatDue = vatOut - vatIn - vatPow;
  const income = Math.round(pr.income_tax || 0), pension = Math.round((pr.pension_emp || 0) + (pr.pension_er || 0));
  const due = taxDue(month); const total = Math.max(0, vatDue) + income + pension;
  return { month, due_date: due, days_left: dayDiff(today, due) - 1, closed: `${month}-${md}` < today, vat_payer: !!T.vatPayer, vat_rate: T.vat,
    revenue_tetri: t.revenue_tetri || 0, vat_out_tetri: vatOut, purchases_tetri: buy, purchases_with_vat_tetri: buyV, purchases_no_vat_tetri: buy - buyV, vat_in_tetri: vatIn, vat_in_power_tetri: vatPow, vat_due_tetri: vatDue, vat_by_sold_tetri: t.vat_payable_tetri,
    salary_gross_tetri: Math.round(pr.gross || 0), income_tax_tetri: income, pension_emp_tetri: Math.round(pr.pension_emp || 0), pension_er_tetri: Math.round(pr.pension_er || 0), pension_tetri: pension,
    pension_deductible: T.pensionDeductible !== false, income_rate: T.income, pension_rate: T.pensionEmp, net_tetri: Math.round(pr.net || 0),
    people: PR ? PR.people.filter((x) => x.gross > 0).map((x) => ({ name: x.name, position: x.position, gross: x.gross, pension: x.pension_emp + (x.pension_er || 0), income_tax: x.income_tax, net: x.net })) : [],
    total_tetri: total, profit_tax_note: true, paid: await db(env).all(`SELECT date, -amount_tetri AS amount_tetri, partner, descr FROM bank_tx WHERE kind = 'tax' AND month = ? ORDER BY date`, month).catch(() => []) };
}
// закупки за месяц для бухгалтера: каждая накладная — поставщик, №, дата, сумма с НДС / без НДС, НДС к зачёту
on('GET', '/api/purchases', 'payroll.manage', async ({ env, url }) => {
  const mo = monthOf(url.searchParams.get('month') || tbDate()); const S = await getSettings(env); const vatK = S.tax && S.tax.vatPayer ? S.tax.vat / (100 + S.tax.vat) : 0;
  const rows = await db(env).all(`SELECT m.id, date(datetime(m.created_at, '+4 hours')) AS d, m.supplier, m.invoice, m.reason, COALESCE(m.vat, 1) AS vat, m.cost_tetri, m.delta, i.name, i.unit FROM stock_moves m JOIN ingredients i ON i.id = m.ingredient_id
    WHERE m.kind = 'receipt' AND m.delta > 0 AND strftime('%Y-%m', datetime(m.created_at, '+4 hours')) = ? ORDER BY m.created_at, m.id`, mo);
  const docs = {}; for (const r of rows) { const sup = r.supplier || (r.reason || '').split(' · ')[0] || '—'; const inv = r.invoice || ((r.reason || '').split(' · ')[1] || '');
    const k = r.d + '|' + sup + '|' + inv; const d = docs[k] || (docs[k] = { date: r.d, supplier: sup, invoice: inv, with_vat_tetri: 0, no_vat_tetri: 0, lines: [] });
    if (r.vat) d.with_vat_tetri += r.cost_tetri; else d.no_vat_tetri += r.cost_tetri; d.lines.push({ name: r.name, qty: r.delta, unit: r.unit, cost_tetri: r.cost_tetri, vat: !!r.vat }); }
  const list = Object.values(docs).map((d) => Object.assign(d, { total_tetri: d.with_vat_tetri + d.no_vat_tetri, vat_tetri: Math.round(d.with_vat_tetri * vatK) }));
  const T = (k) => list.reduce((a, d) => a + d[k], 0);
  return { month: mo, docs: list, total_tetri: T('total_tetri'), with_vat_tetri: T('with_vat_tetri'), no_vat_tetri: T('no_vat_tetri'), vat_tetri: Math.round(T('with_vat_tetri') * vatK) };
});
on('GET', '/api/taxes', 'payroll.manage', async ({ env, url }) => {
  const today = tbDate(); const cur = today.slice(0, 7); const [cy, cm] = cur.split('-').map(Number); const prev = cm === 1 ? `${cy - 1}-12` : `${cy}-${String(cm - 1).padStart(2, '0')}`;
  const m = url.searchParams.get('month'); const month = m && /^\d{4}-\d{2}$/.test(m) ? m : prev;
  const [a, b] = await Promise.all([taxMonth(env, month), month === cur ? null : taxMonth(env, cur)]);
  return { file: a, current: b };
});
on('GET', '/api/pnl', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams;
  if (q.get('from')) { const f = dateArg(q.get('from'), 'с'), t = dateArg(q.get('to'), 'по'); if (t < f) fail(400, 'bad_date', 'Конец раньше начала'); if (dayDiff(f, t) > 800) fail(400, 'bad_date', 'Слишком длинный период'); return pnlRange(env, f, t); }
  return pnl(env, monthOf(q.get('month') || tbDate()));
});
// Помесячная таблица за год
// Расходы по месяцам за год: категории + зарплаты + итог
/* зарплата месяца с налогами — для текущего месяца только за прошедшие дни, будущие месяцы = 0 */
/* зарплата месяца с налогами — ровно та же сумма, что «Обходится компании» в «Зарплатах»; будущие месяцы = 0; sofar — сколько набежало по сегодня */
async function payMonth(env, mo) { const t = tbDate(); if (`${mo}-01` > t) return { full: 0, sofar: 0 }; const full = await payroll(env, mo).then((x) => x.totals.employer_cost || 0).catch(() => 0);
  return { full, sofar: mo === t.slice(0, 7) ? Math.round((full * Number(t.slice(8, 10))) / monthDays(mo)) : full }; }
/* сколько забрали Wolt / Glovo по месяцам (по реальной комиссии из их инвойсов, иначе — из настроек) */
async function platFeesByMonth(env, from, to) {
  const [sett, rows, chs] = await Promise.all([settlementsSummary(env), db(env).all(`SELECT substr(${DT('p.created_at')},1,7) AS mo, o.channel, SUM(p.total_tetri) AS s FROM sales p JOIN orders o ON o.id = p.order_id
    WHERE o.channel IN ('wolt','glovo','bolt') AND COALESCE(o.is_test, 0) = 0 AND ${DT('p.created_at')} BETWEEN ? AND ? GROUP BY mo, o.channel`, from, to), db(env).all('SELECT id, commission_bp FROM channels')]);
  const real = Object.fromEntries(sett.platforms.map((x) => [x.platform, x.real_rate_pct])); const cfg = Object.fromEntries(chs.map((c) => [c.id, c.commission_bp / 100]));
  const out = {}; out.by = {}; for (const r of rows) { const rate = real[r.channel] ?? cfg[r.channel] ?? 0; const v = Math.round((r.s * rate) / 100); out[r.mo] = (out[r.mo] || 0) + v; const b = out.by[r.mo] || (out.by[r.mo] = {}); b[r.channel] = (b[r.channel] || 0) + v; }
  Object.defineProperty(out, 'by', { enumerable: false }); return out;
}
on('GET', '/api/expenses/months', 'reports.view', async ({ env, url }) => {
  const y = Number(url.searchParams.get('year')) || Number(tbDate().slice(0, 4)); const cur = tbDate().slice(0, 7);
  const mos = []; for (let m = 1; m <= 12; m++) { const mo = `${y}-${String(m).padStart(2, '0')}`; if (mo > cur) break; mos.push(mo); }
  await Promise.all(mos.map((mo) => materializeRecurring(env, mo)));
  const ex = await db(env).all(`SELECT substr(date,1,7) AS mo, category, SUM(amount_tetri) AS s FROM expenses WHERE deleted = 0 AND substr(date,1,4) = ? GROUP BY mo, category`, String(y));
  const [pays, pf, bfs] = await Promise.all([Promise.all(mos.map((mo) => payMonth(env, mo).then((x) => x.full))), platFeesByMonth(env, `${y}-01-01`, `${y}-12-31`), Promise.all(mos.map((mo) => bankFeesRange(env, `${mo}-01`, `${mo}-${String(monthDays(mo)).padStart(2, '0')}`).then((x) => x.total_tetri).catch(() => 0)))]);
  const months = mos.map((mo, i) => { const cats = {}; ex.filter((r) => r.mo === mo).forEach((r) => { cats[r.category] = r.s; });
    const other = Object.values(cats).reduce((a, b) => a + b, 0); const plat = pf[mo] || 0; const by = (pf.by || {})[mo] || {}; return { month: mo, cats, payroll_tetri: pays[i], platform_tetri: plat, platform_wolt_tetri: by.wolt || 0, platform_glovo_tetri: by.glovo || 0, bank_fees_tetri: bfs[i], total_tetri: other + pays[i] + plat + bfs[i] }; });
  return { year: y, months };
});
on('GET', '/api/pnl/months', 'reports.view', async ({ env, url }) => {
  const y = Number(url.searchParams.get('year')) || Number(tbDate().slice(0, 4)); const cur = tbDate().slice(0, 7);
  const sett = await settlementsSummary(env); const rows = [];
  const mos = []; for (let m = 1; m <= 12; m++) { const mo = `${y}-${String(m).padStart(2, '0')}`; if (mo > cur) break; mos.push(mo); }
  const res = await Promise.all(mos.map((mo) => pnlRange(env, `${mo}-01`, `${mo}-${String(monthDays(mo)).padStart(2, '0')}`, { sett })));
  mos.forEach((mo, i) => rows.push({ month: mo, ...res[i].totals, kpi: res[i].kpi }));
  const tot = (k) => rows.reduce((a, r) => a + (r[k] || 0), 0);
  return { year: y, months: rows, totals: { revenue_tetri: tot('revenue_tetri'), net_revenue_tetri: tot('net_revenue_tetri'), cogs_tetri: tot('cogs_tetri'), waste_tetri: tot('waste_tetri'), meals_tetri: tot('meals_tetri'), inventory_tetri: tot('inventory_tetri'), platform_fees_tetri: tot('platform_fees_tetri'), fees_wolt_tetri: tot('fees_wolt_tetri'), fees_glovo_tetri: tot('fees_glovo_tetri'), bank_fees_tetri: tot('bank_fees_tetri'), labor_tetri: tot('labor_tetri'), expenses_tetri: tot('expenses_tetri'), profit_tetri: tot('profit_tetri'), orders: tot('orders') } };
});
// Что ещё не заполнено, чтобы цифры были точными
on('GET', '/api/setup-check', 'reports.view', async ({ env }) => {
  const D = db(env); const out = [];
  await Promise.all([ // все проверки разом; дальше они берутся из кэша запроса
    D.all('SELECT name FROM ingredients WHERE cost_per_1000_tetri <= 0'), D.one('SELECT COUNT(*) AS n FROM people WHERE active = 1'), D.one('SELECT COUNT(*) AS n FROM recurring_expenses WHERE active = 1'),
    D.one(`SELECT COUNT(*) AS n FROM stock_moves WHERE kind = 'inventory'`), D.one(`SELECT MAX(period_to) AS d FROM platform_invoices`)]);
  const noRec = await D.all(`SELECT p.name_ru FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.soon = 0 AND NOT EXISTS (SELECT 1 FROM recipes r WHERE r.product_id = p.id)`);
  if (noRec.length) out.push({ key: 'recipes', tab: 'menu', n: noRec.length, ru: `У ${noRec.length} позиций нет рецепта/себестоимости: ${noRec.slice(0, 6).map((x) => x.name_ru).join(', ')}${noRec.length > 6 ? '…' : ''}`, ka: `${noRec.length} პოზიციას არ აქვს რეცეპტი` });
  const noPrice = await D.all('SELECT name FROM ingredients WHERE cost_per_1000_tetri <= 0');
  if (noPrice.length) out.push({ key: 'ing', tab: 'ingredients', n: noPrice.length, ru: `У ${noPrice.length} ингредиентов нет цены: ${noPrice.slice(0, 6).map((x) => x.name).join(', ')}`, ka: `${noPrice.length} ინგრედიენტს არ აქვს ფასი` });
  if (!(await D.one('SELECT COUNT(*) AS n FROM people WHERE active = 1')).n) out.push({ key: 'people', tab: 'payroll', ru: 'Не внесены сотрудники и зарплаты', ka: 'თანამშრომლები და ხელფასები არ არის შეყვანილი' });
  if (!(await D.one('SELECT COUNT(*) AS n FROM recurring_expenses WHERE active = 1')).n) out.push({ key: 'recurring', tab: 'expenses', ru: 'Не внесены ежемесячные расходы: аренда, свет, газ, вода, интернет, бухгалтер', ka: 'ყოველთვიური ხარჯები არ არის შეყვანილი' });
  if (!(await D.one(`SELECT COUNT(*) AS n FROM stock_moves WHERE kind = 'inventory'`)).n) out.push({ key: 'inventory', tab: 'stock', ru: 'Не было ни одной инвентаризации — внесите фактические остатки склада', ka: 'ინვენტარიზაცია არ ჩატარებულა' });
  const lastInv = await D.one(`SELECT MAX(period_to) AS d FROM platform_invoices`);
  const platOrders = (await D.one(`SELECT COUNT(*) AS n FROM orders WHERE channel IN ('wolt','glovo','bolt') AND created_at > datetime('now','-30 days')`)).n;
  if (platOrders && (!lastInv.d || lastInv.d < new Date(Date.now() - 21 * 864e5).toISOString().slice(0, 10))) out.push({ key: 'settle', tab: 'settle', ru: 'Нет свежих инвойсов Wolt/Glovo — внесите, чтобы видеть долг и реальную комиссию', ka: 'Wolt/Glovo-ს ინვოისები არ არის' });
  return out;
});

// ───────── Расчёты с площадками и долги по переводам ─────────
// Площадка присылает инвойс за период: продажи, скидка партнёра, услуги площадки с НДС, штрафы/компенсации → к выплате.
// Система сверяет их продажи с нашими заказами за те же дни и считает долг, включая ещё не выставленные периоды.
// порядок сотрудников: совладельцы, бухгалтер, менеджер, администратор, повара, кассиры, уборщицы
const PRANK = "CASE WHEN owner = 1 OR position LIKE '%владел%' OR position LIKE '%иректор%' THEN 0 WHEN position LIKE '%ухгалт%' THEN 1 WHEN position LIKE '%енеджер%' THEN 2 WHEN position LIKE '%дминистратор%' THEN 3 WHEN position LIKE '%овар%' THEN 4 WHEN position LIKE '%ассир%' THEN 5 WHEN position LIKE '%борщ%' THEN 6 ELSE 7 END";
const PLATS = ['wolt', 'glovo', 'bolt'];
const TB = (d) => `date(datetime(o.created_at, '+4 hours'))`;
async function ourPlatformSales(env, platform, from, to) {
  return db(env).one(`SELECT COUNT(*) AS orders, COALESCE(SUM(p.subtotal_tetri),0) AS menu_tetri, COALESCE(SUM(p.total_tetri),0) AS net_tetri
    FROM orders o JOIN sales p ON p.order_id = o.id WHERE o.channel = ? AND ${TB()} BETWEEN ? AND ?`, platform, from, to);
}
async function settlementsSummary(env) {
  const recP = db(env).all(`SELECT r.*, o.id AS order_no FROM receivables r JOIN orders o ON o.id = r.order_id ORDER BY (r.received_at IS NOT NULL), r.created_at DESC LIMIT 300`);
  const per = await Promise.all(PLATS.map(async (pl) => { // площадки параллельно
    const inv = await db(env).all('SELECT i.*, f.name AS file_name, f.size AS file_size FROM platform_invoices i LEFT JOIN invoice_files f ON f.invoice_id = i.id WHERE i.platform = ? ORDER BY i.period_from DESC', pl);
    const ours = await Promise.all(inv.map((i) => ourPlatformSales(env, pl, i.period_from, i.period_to)));
    for (const [k, i] of inv.entries()) {
      i.ours = ours[k];
      const theirNet = i.gross_tetri - i.partner_disc_tetri;
      i.diff_tetri = theirNet - i.ours.net_tetri; // > 0 — у площадки продаж больше, чем пробито у нас (кассир забыл?)
      i.cost_pct = theirNet ? Math.round((i.fees_tetri - i.adj_tetri) * 1000 / theirNet) / 10 : 0;
      i.owed_tetri = i.paid_at ? 0 : i.payout_tetri;
      i.paid_diff_tetri = i.paid_at ? (i.paid_tetri || 0) - i.payout_tetri : null;
    }
    const net = inv.reduce((a, i) => a + i.gross_tetri - i.partner_disc_tetri, 0), fees = inv.reduce((a, i) => a + i.fees_tetri - i.adj_tetri, 0);
    const ch = await db(env).one('SELECT commission_bp FROM channels WHERE id = ?', pl);
    const rate = net > 0 ? fees / net : (ch ? ch.commission_bp / 10000 : 0);
    const last = inv.length ? inv.map((i) => i.period_to).sort().pop() : '2000-01-01';
    const pend = await db(env).one(`SELECT COUNT(*) AS orders, COALESCE(SUM(p.total_tetri),0) AS net_tetri FROM orders o JOIN sales p ON p.order_id = o.id WHERE o.channel = ? AND ${TB()} > ?`, pl, last);
    const pendingPayout = Math.round(pend.net_tetri * (1 - rate));
    const invoiced = inv.reduce((a, i) => a + i.owed_tetri, 0);
    if (!inv.length && !pend.orders) return null;
    return ({ platform: pl, invoices: inv, real_rate_pct: Math.round(rate * 1000) / 10, setting_rate_pct: ch ? ch.commission_bp / 100 : 0,
      invoiced_owed_tetri: invoiced, not_invoiced: { since: last === '2000-01-01' ? null : last, orders: pend.orders, net_tetri: pend.net_tetri, expected_payout_tetri: pendingPayout },
      total_owed_tetri: invoiced + pendingPayout });
  }));
  const out = per.filter(Boolean); const rec = await recP;
  return { platforms: out, receivables: rec, receivables_owed_tetri: rec.filter((r) => !r.received_at).reduce((a, r) => a + r.amount_tetri, 0) };
}
on('GET', '/api/settlements', 'reports.view', async ({ env }) => settlementsSummary(env));
on('POST', '/api/settlements', 'settings.edit', async ({ env, me, body }) => {
  const pl = String(body.platform || ''); if (!PLATS.includes(pl)) fail(400, 'bad_platform', 'Площадка: wolt, glovo, bolt');
  const d = (x, k) => { const v = String(x || ''); if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) fail(400, 'bad_date', 'Неверная дата: ' + k); return v; };
  const from = d(body.period_from, 'с'), to = d(body.period_to, 'по'); if (to < from) fail(400, 'bad_date', 'Конец периода раньше начала');
  const m = (k) => Math.round(Number(body[k] || 0));
  const gross = m('gross_tetri'), disc = m('partner_disc_tetri'), fees = m('fees_tetri'), adj = m('adj_tetri');
  if (gross <= 0) fail(400, 'bad_amount', 'Введите сумму продаж из инвойса');
  if (fees < 0 || disc < 0) fail(400, 'bad_amount', 'Суммы не могут быть отрицательными');
  const payout = body.payout_tetri != null && body.payout_tetri !== '' ? m('payout_tetri') : gross - disc - fees + adj;
  const args = [pl, from, to, String(body.invoice_no || '').slice(0, 60) || null, gross, disc, fees, adj, payout, body.due_date || null, String(body.note || '').slice(0, 300) || null];
  let id = body.id ? int(body.id, 'id') : null;
  if (id) await db(env).run('UPDATE platform_invoices SET platform=?, period_from=?, period_to=?, invoice_no=?, gross_tetri=?, partner_disc_tetri=?, fees_tetri=?, adj_tetri=?, payout_tetri=?, due_date=?, note=? WHERE id = ?', ...args, id);
  else id = (await db(env).run('INSERT INTO platform_invoices (platform, period_from, period_to, invoice_no, gross_tetri, partner_disc_tetri, fees_tetri, adj_tetri, payout_tetri, due_date, note, created_by) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)', ...args, me.id)).last_row_id;
  await audit(env, me.id, 'settlement.save', 'platform_invoice', id, { pl, from, to, gross, fees, payout });
  const ours = await ourPlatformSales(env, pl, from, to); const diff = gross - disc - ours.net_tetri;
  if (Math.abs(diff) >= 500) await notify(env, `Сверка ${pl}: по инвойсу продажи ${((gross - disc) / 100).toFixed(2)} ₾, у нас пробито ${(ours.net_tetri / 100).toFixed(2)} ₾ за ${from}–${to}. Разница ${(diff / 100).toFixed(2)} ₾`);
  return { id, payout_tetri: payout, ours, diff_tetri: diff };
});
// документ к инвойсу Wolt / Glovo (PDF или фото, до 1,5 МБ) — хранится в базе, скачивается из админки
on('POST', '/api/settlements/:id/file', 'settings.edit', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); if (!(await db(env).one('SELECT id FROM platform_invoices WHERE id = ?', id))) fail(404, 'not_found', 'Инвойс не найден');
  const b64 = String(body.b64 || '').replace(/^data:[^,]*,/, ''); const size = Math.floor(b64.length * 3 / 4);
  if (!size) fail(400, 'no_file', 'Выберите файл'); if (size > 1572864) fail(400, 'too_big', 'Файл больше 1,5 МБ — сохраните PDF поменьше или сфотографируйте');
  const mime = String(body.mime || 'application/octet-stream').slice(0, 80); if (!/^(application\/pdf|image\/(png|jpeg|webp)|application\/vnd\.openxmlformats-officedocument\.spreadsheetml\.sheet|text\/csv)$/.test(mime)) fail(400, 'bad_type', 'Подходят PDF, фото, Excel или CSV');
  const name = String(body.name || 'invoice').replace(/[\\/:*?"<>|]/g, '_').slice(0, 120);
  await db(env).run(`INSERT INTO invoice_files (invoice_id, name, mime, b64, size, created_by) VALUES (?,?,?,?,?,?) ON CONFLICT(invoice_id) DO UPDATE SET name = excluded.name, mime = excluded.mime, b64 = excluded.b64, size = excluded.size, created_by = excluded.created_by, created_at = datetime('now')`, id, name, mime, b64, size, me.id);
  await audit(env, me.id, 'settlement.file', 'platform_invoice', id, { name, size });
  return { ok: true, name, size };
});
on('GET', '/api/settlements/:id/file', 'reports.view', async ({ env, params }) => {
  const f = await db(env).one('SELECT name, mime, b64, size FROM invoice_files WHERE invoice_id = ?', int(params.id, 'id')); if (!f) fail(404, 'not_found', 'Документа нет'); return f;
});
on('POST', '/api/settlements/:id/paid', 'settings.edit', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); const i = await db(env).one('SELECT * FROM platform_invoices WHERE id = ?', id); if (!i) fail(404, 'not_found', 'Инвойс не найден');
  const amt = Math.round(Number(body.paid_tetri)); if (!(amt >= 0)) fail(400, 'bad_amount', 'Введите полученную сумму');
  const date = String(body.paid_at || tbDate()); if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail(400, 'bad_date', 'Неверная дата');
  await db(env).run('UPDATE platform_invoices SET paid_tetri = ?, paid_at = ? WHERE id = ?', amt, date, id);
  await audit(env, me.id, 'settlement.paid', 'platform_invoice', id, { amt, expected: i.payout_tetri });
  if (amt !== i.payout_tetri) await notify(env, `${i.platform}: пришло ${(amt / 100).toFixed(2)} ₾, а по инвойсу ${(i.payout_tetri / 100).toFixed(2)} ₾ (разница ${((amt - i.payout_tetri) / 100).toFixed(2)} ₾)`);
  return { ok: true, diff_tetri: amt - i.payout_tetri };
});
on('POST', '/api/settlements/apply-rate', 'settings.edit', async ({ env, me, body }) => {
  const pl = String(body.platform || ''); if (!PLATS.includes(pl)) fail(400, 'bad_platform', 'Площадка не найдена');
  const S = (await settlementsSummary(env)).platforms.find((x) => x.platform === pl); if (!S || !S.invoices.length) fail(409, 'no_invoices', 'Сначала внесите хотя бы один инвойс');
  const bp = Math.round(S.real_rate_pct * 100); if (bp < 0 || bp > 6000) fail(400, 'bad_commission', 'Странная комиссия — проверьте инвойсы');
  await db(env).run('UPDATE channels SET commission_bp = ? WHERE id = ?', bp, pl);
  await audit(env, me.id, 'settlement.apply_rate', 'channel', pl, { bp });
  return { ok: true, commission_pct: bp / 100 };
});
on('POST', '/api/receivables/:id/received', 'settings.edit', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); const r = await db(env).one('SELECT * FROM receivables WHERE order_id = ?', id); if (!r) fail(404, 'not_found', 'Долг не найден');
  if (r.received_at) fail(409, 'already', 'Уже отмечено');
  const amt = Math.round(Number(body.received_tetri ?? r.amount_tetri));
  await db(env).run('UPDATE receivables SET received_tetri = ?, received_at = ?, received_by = ? WHERE order_id = ?', amt, String(body.received_at || tbDate()), me.id, id);
  await audit(env, me.id, 'receivable.received', 'order', id, { amt, expected: r.amount_tetri });
  return { ok: true };
});

// ───────── Комбо ─────────
// Слот комбо: { ka, en, ru, cat: 'pizza' } или { ..., ids: ['cola', ...] }; extra: доплата за дорогие позиции (тетри).
// Комбо только в своих каналах: на Wolt/Glovo уже скидка 20% и комиссия — второй скидки не даём.
const COMBO_CHANNELS = ['hall', 'takeaway', 'delivery', 'site', 'pickup'];
const COMBO_EST = 3500; // если у позиции нет рецепта, считаем себестоимость осторожно: 35% цены
async function productCosts(env) {
  const rows = await db(env).all(`SELECT p.id, COALESCE((SELECT SUM(r.qty * i.cost_per_1000_tetri) / 1000 FROM recipes r JOIN ingredients i ON i.id = r.ingredient_id WHERE r.product_id = p.id), 0) AS cost,
    (SELECT price_tetri FROM prices WHERE product_id = p.id AND price_list = 'base') AS base FROM products p`);
  return Object.fromEntries(rows.map((r) => [r.id, { cost: Math.round(r.cost), base: r.base || 0, est: !r.cost }]));
}
const costOf = (c) => (c ? (c.est ? Math.round(c.base * COMBO_EST / 10000) : c.cost) : 0);
async function comboOptions(env, slot) {
  const rows = slot.ids && slot.ids.length
    ? await db(env).all(`SELECT p.id, p.category_id, p.name_ru, p.name_ka, p.name_en, p.in_stock, c.age18 FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.active = 1 AND c.soon = 0 AND p.id IN (${slot.ids.map(() => '?').join(',')}) ORDER BY p.sort`, ...slot.ids)
    : await db(env).all(`SELECT p.id, p.category_id, p.name_ru, p.name_ka, p.name_en, p.in_stock, c.age18 FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.active = 1 AND c.soon = 0 AND p.category_id = ? ORDER BY p.sort`, String(slot.cat || ''));
  return rows.map((r) => Object.assign(r, { extra: Math.max(0, Math.round(Number((slot.extra || {})[r.id]) || 0)) }));
}
async function loadCombo(env, id, onlyActive = true) {
  const c = await db(env).one(`SELECT * FROM combos WHERE id = ?${onlyActive ? ' AND active = 1' : ''}`, String(id || ''));
  if (c && onlyActive && c.grp !== 'party' && ((await getSettings(env)).combo || {}).on === false) fail(409, 'combo_off', 'Комбо сейчас не продаются');
  if (!c) fail(404, 'no_combo', 'Комбо не найдено');
  c.slots = JSON.parse(c.slots || '[]'); return c;
}
// Разбить цену комбо по позициям пропорционально обычным ценам: склад, кухня и отчёты видят настоящие пиццы
// Итоговые цены комбо в Wolt/Glovo (владелец 21.12): уже после постоянной скидки −20% — сколько платит клиент
const PLAT_COMBO_FINAL = { fire: 6140, kids: 9340, sunday: 9660, meat2: 9860, evening: 9200, 'party-classic': 14610, 'party-office': 22000 };
async function comboLines(env, combo, picks, channel, platBp = 0) {
  // Wolt/Glovo (решение владельца 21.12): комбо можно, цена — по ценам этой платформы с той же скидкой за количество пицц
  const PLATC = channel === 'wolt' || channel === 'glovo';
  if (!COMBO_CHANNELS.includes(channel) && !PLATC) fail(409, 'combo_channel', 'Комбо — только в зале, на сайте, при своей доставке и в Wolt/Glovo');
  if (!Array.isArray(picks) || picks.length !== combo.slots.length) fail(400, 'combo_picks', 'Выберите позицию в каждом пункте комбо');
  const costs = await productCosts(env); const lines = []; let total = combo.price_tetri, extra = 0;
  for (let k = 0; k < combo.slots.length; k++) {
    const opt = (await comboOptions(env, combo.slots[k])).find((o) => o.id === picks[k]);
    if (!opt) fail(400, 'combo_pick', 'Эта позиция не входит в комбо');
    if (!opt.in_stock) fail(409, 'stopped', 'Позиция в стоп-листе');
    extra += opt.extra; const base = (costs[opt.id] && costs[opt.id].base) || 1; const w = PLATC ? await priceFor(env, opt.id, channel).catch((e) => { if (e && e.code === 'stopped') throw e; return base; }) : base;
    lines.push({ product_id: opt.id, w: w || 1 });
  }
  if (PLATC) {
    const F = PLAT_COMBO_FINAL[combo.id] ?? Math.round(lines.reduce((a, l) => a + ((costs[l.product_id] && costs[l.product_id].base) || 0), 0) / 10) * 10; // нет в списке — полная цена без скидки комбо (как у остальных)
    if (F != null) { // напитки — по цене платформы (на них скидки нет), пиццы — так, чтобы после −20% вышла ровно цена владельца
      const bp = Number(platBp) || 0; const D = lines.filter((l) => !PIZZA_IDS.has(l.product_id)).reduce((a, l) => a + l.w, 0);
      const pz = lines.filter((l) => PIZZA_IDS.has(l.product_id)); const need = F + extra - D;
      let P = Math.round(need / (1 - bp / 10000)); for (const d of [0, 1, -1, 2, -2]) if (P + d - Math.round((P + d) * bp / 10000) === need) { P += d; break; }
      if (pz.length && need > 0) { const W = pz.reduce((a, l) => a + l.w, 0); let left = P; pz.forEach((l, i) => { l.price = i === pz.length - 1 ? left : Math.round(P * l.w / W); left -= l.price; });
        lines.filter((l) => !PIZZA_IDS.has(l.product_id)).forEach((l) => { l.price = l.w; }); return { total: P + D, lines }; }
    }
    const L = lines.reduce((a, l) => a + l.w, 0); total = Math.round(L * (1 - comboPct(lines.map((l) => l.product_id)) / 100) / 100) * 100;
  }
  total += extra;
  if (!PLATC) total = promoComboPrice(total, promoComboPct(await activePromo(env, channel)));
  const W = lines.reduce((s, l) => s + l.w, 0); let left = total;
  lines.forEach((l, i) => { l.price = i === lines.length - 1 ? left : Math.round(total * l.w / W); left -= l.price; });
  return { total, lines };
}
// Худший случай: самые дорогие по себестоимости позиции в каждом слоте
// ───────── «Для компании»: наборы от 5 пицц + 5 Coca-Cola, общая скидка включается/выключается в админке ─────────
// Обычные комбо — только конкретный состав (без выбора), минимум 2 пиццы, без кофе; пиво только Heineken и Corona.
// num — номер для кассы и сотрудников («комбо №3»); наборы «Для компании» продолжают нумерацию.
const COMBO_SETS = [ // v14 (15.12.2026): без пива — напитки только Coca-Cola (хит) и Fuse Tea; фото пересобраны (k4)
  { id: 'prem2', num: 1, ru: 'Премиум', ka: 'პრემიუმი', en: 'Premium', items: ['five', 'salmon', 'cola', 'icetea_peach'], photo: '/img/cmb/prem2-k5-1200.webp' }, // 21.12: пиццы «Премиум» нет → «5 сыров»
  { id: 'fire', num: 2, ru: 'Чили', ka: 'ჩილი', en: 'Chili', items: ['diablo', 'chorizo', 'cola', 'cola'], photo: '/img/cmb/fire-k4-1200.webp' },
  { id: 'kids', num: 3, ru: 'Детский — не острый', ka: 'საბავშვო — არაცხარე', en: 'Kids — not spicy', items: ['marg', 'hawaii', 'chorizo', 'cappy_orange', 'cappy_apple', 'icetea_peach'], photo: '/img/cmb/kids-k5-1200.webp' },
  { id: 'sunday', num: 4, ru: 'Семейный', ka: 'საოჯახო', en: 'Family', items: ['marg', 'carb', 'five', 'cola', 'cola', 'icetea_peach'], photo: '/img/cmb/sunday-k4-1200.webp' },
  { id: 'meat2', num: 5, ru: 'Мясной', ka: 'ხორციანი', en: 'Meat lovers', items: ['bbq', 'burger', 'chbbq', 'cola', 'cola', 'icetea_lemon'], photo: '/img/cmb/meat2-k4-1200.webp' },
  { id: 'evening', num: 6, ru: 'Футбол', ka: 'ფეხბურთი', en: 'Football', items: ['pep', 'pepgrill', 'ranch', 'cola', 'cola', 'cola'], photo: '/img/cmb/evening-k4-1200.webp' },
  { id: 'party-classic', num: 7, big: 5, ru: 'Пати — 5 пицц', ka: 'პარტი — 5 პიცა', en: 'Party — 5 pizzas', items: ['marg', 'pep', 'hawaii', 'chbbq', 'bbq', 'cola', 'cola', 'cola', 'cola', 'icetea_peach'], photo: '/img/cmb/party-classic-k4-1200.webp' },
  { id: 'party-office', num: 8, big: 7, ru: 'Большая компания — 7 пицц', ka: 'დიდი კომპანია — 7 პიცა', en: 'Big group — 7 pizzas', items: ['marg', 'pep', 'pepgrill', 'hawaii', 'five', 'carb', 'chbbq', 'cola', 'cola', 'cola', 'cola', 'cola', 'icetea_peach', 'icetea_lemon'], photo: '/img/cmb/party-office-k4-1200.webp' },
];
// Цены наборов: одинаковая прибыль, поэтому скидки разные (дорогие в себестоимости — меньше, выгодные — больше), в среднем = pct
async function balancedPrices(env, lists, pct) {
  const costs = await productCosts(env);
  const rows = lists.map((ids) => ({ L: ids.reduce((a, id) => a + ((costs[id] && costs[id].base) || 0), 0), C: ids.reduce((a, id) => a + costOf(costs[id]), 0) }));
  const ok = rows.filter((r) => r.L > 0 && r.C > 0); const mean = ok.length ? ok.reduce((a, r) => a + r.C / r.L, 0) / ok.length : 0;
  const k = mean ? (1 - pct / 100) / mean : 0;
  return rows.map((r) => { let d = r.L && r.C && k ? 1 - (r.C * k) / r.L : pct / 100;
    d = Math.min(Math.max(d, Math.max(0.03, pct / 100 - 0.03)), Math.min(0.3, pct / 100 + 0.03));
    return { list: r.L, cost: r.C, price: Math.round(r.L * (1 - d) / 100) * 100 }; });
}

const PIZZA_IDS = new Set(['carb', 'pep', 'pepgrill', 'chorizo', 'diablo', 'marg', 'hawaii', 'bbq', 'chbbq', 'ranch', 'five', 'premium', 'salmon', 'burger', 'tuna']);
// Скидка комбо по числу пицц (18.12.2026): 2 → 2%, 3 → 4%, 4 → 5%, 5–6 → 7%, 7 и больше → 8%; цена округляется до целого лари
function comboPct(ids) { const n = ids.filter((id) => PIZZA_IDS.has(id)).length; return n <= 2 ? 2 : n === 3 ? 4 : n === 4 ? 5 : n <= 6 ? 7 : 8; }
async function comboPrices(env, lists) { const costs = await productCosts(env);
  return lists.map((ids) => { const L = ids.reduce((a, id) => a + ((costs[id] && costs[id].base) || 0), 0); return { list: L, pct: comboPct(ids), price: Math.round(L * (1 - comboPct(ids) / 100) / 100) * 100 }; }); }
function setDesc(nm, ids, l) { const k = 'name_' + l; const N = (id) => (nm[id] && (nm[id][k] || nm[id].name_ru)) || id;
  const pz = ids.filter((id) => PIZZA_IDS.has(id)).map(N); const cnt = {}; ids.filter((id) => !PIZZA_IDS.has(id)).forEach((id) => { cnt[id] = (cnt[id] || 0) + 1; });
  return pz.join(', ') + ' + ' + Object.entries(cnt).map(([id, n]) => (n > 1 ? n + ' × ' : '') + N(id)).join(', '); }
async function seedComboSets(env) { // один раз: заменить старые комбо «на выбор» конкретными
  const D = db(env); const v = await D.one(`SELECT value FROM settings WHERE key = 'combos_v'`).catch(() => null); if (v && Number(v.value) >= 15) return;
  const ids = [...new Set(COMBO_SETS.flatMap((c) => c.items))];
  const nm = Object.fromEntries((await D.all(`SELECT id, name_ru, name_ka, name_en FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)).map((x) => [x.id, x]));
  if (Object.keys(nm).length < ids.length) return; // меню ещё не загружено
  const st = []; const BP = await comboPrices(env, COMBO_SETS.map((c) => c.items));
  for (const [ci, c] of COMBO_SETS.entries()) {
    const slots = c.items.map((id) => ({ ka: nm[id].name_ka || nm[id].name_ru, en: nm[id].name_en || nm[id].name_ru, ru: nm[id].name_ru, ids: [id], extra: {} }));
    const pr = BP[ci];
    st.push(D.stmt(`INSERT INTO combos (id, name_ru, name_ka, name_en, desc_ru, desc_ka, desc_en, price_tetri, photo, slots, active, sort, grp) VALUES (?,?,?,?,?,?,?,?,?,?,1,?,'combo')
      ON CONFLICT(id) DO UPDATE SET name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, desc_ru = excluded.desc_ru, desc_ka = excluded.desc_ka, desc_en = excluded.desc_en,
        price_tetri = CASE WHEN combos.slots = excluded.slots THEN combos.price_tetri ELSE excluded.price_tetri END, photo = excluded.photo, slots = excluded.slots, active = 1, sort = excluded.sort, grp = 'combo'`,
      c.id, '№' + c.num + ' ' + c.ru, '№' + c.num + ' ' + c.ka, '№' + c.num + ' ' + c.en, setDesc(nm, c.items, 'ru'), setDesc(nm, c.items, 'ka'), setDesc(nm, c.items, 'en'), pr.price, c.photo, JSON.stringify(slots), c.num));
  }
  st.push(D.stmt(`UPDATE combos SET active = 0 WHERE id NOT IN (${COMBO_SETS.map(() => '?').join(',')})`, ...COMBO_SETS.map((c) => c.id))); // старые комбо и отдельные «Для компании» — выключены
  st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('combos_v', '15') ON CONFLICT(key) DO UPDATE SET value = '15'`));
  await D.batch(st);
}
const PHOTO_B = ['beer-argo', 'beer-corona', 'beer-estrella', 'beer-heineken', 'beer-lowenbrau', 'beer-staropramen', 'coffee-americano', 'coffee-cappuccino', 'coffee-espresso', 'coffee-latte', 'drink-bakhmaro', 'drink-borjomi', 'drink-burakhi', 'drink-cappy_apple', 'drink-cappy_berry', 'drink-cappy_cherry', 'drink-cappy_grapefruit', 'drink-cappy_orange', 'drink-cappy_peach', 'drink-cola', 'drink-fanta', 'drink-icetea_berry', 'drink-icetea_lemon', 'drink-icetea_mango', 'drink-icetea_peach', 'drink-juice-apple', 'drink-juice-cherry', 'drink-juice-orange', 'drink-limon_fresh', 'drink-pepsi', 'drink-sprite', 'drink-water', 'drink-zero', 'pizza-bbq', 'pizza-burger', 'pizza-carb', 'pizza-chbbq', 'pizza-diablo', 'pizza-five', 'pizza-hawaii', 'pizza-marg', 'pizza-pep', 'pizza-pepgrill', 'pizza-premium', 'pizza-ranch', 'pizza-salmon', 'tea-berry', 'tea-black', 'tea-green', 'wine-khikhvi', 'wine-krakhuna', 'wine-rkatsiteli', 'wine-tsolikauri']; // фото на общем коричневом фоне
const partyIds = (p) => [...p.pizzas, ...(p.drinks || Array(p.n).fill(p.drink))];
const PARTY_SETS = []; // отдельного раздела «Для компании» больше нет: большие наборы — это комбо №8–10
async function partyConf(env) { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'party'`).catch(() => null); return Object.assign({ on: false, pct: 10 }, r ? JSON.parse(r.value) : {}); }
async function partyPrice(env, ids, pct) {
  const u = [...new Set(ids)]; const rows = await db(env).all(`SELECT product_id, price_tetri FROM prices WHERE price_list = 'base' AND product_id IN (${u.map(() => '?').join(',')})`, ...u);
  const by = Object.fromEntries(rows.map((r) => [r.product_id, r.price_tetri])); const list = ids.reduce((a, id) => a + (by[id] || 0), 0);
  return { list, price: Math.round(list * (100 - pct) / 100 / 100) * 100, missing: ids.filter((id) => !by[id]) };
}
async function seedPartySets(env) {
  const D = db(env);
  const have = new Set((await D.all(`SELECT id FROM combos WHERE grp = 'party'`)).map((x) => x.id));
  if (!PARTY_SETS.length || PARTY_SETS.every((p) => have.has(p.id))) return; // всё уже создано — ничего не делаем
  const c = await partyConf(env);
  for (const p of PARTY_SETS) {
    if (have.has(p.id)) continue;
    const ids = partyIds(p);
    const names = await D.all(`SELECT id, name_ru, name_ka, name_en FROM products WHERE id IN (${[...new Set(ids)].map(() => '?').join(',')})`, ...new Set(ids));
    if (names.length < new Set(ids).size) continue; // нет какой-то позиции в меню — набор не создаём
    const nm = Object.fromEntries(names.map((x) => [x.id, x]));
    const slots = ids.map((id) => ({ ka: nm[id].name_ka || nm[id].name_ru, en: nm[id].name_en || nm[id].name_ru, ru: nm[id].name_ru, ids: [id], extra: {} }));
    const pr = (await balancedPrices(env, PARTY_SETS.map(partyIds), c.pct))[PARTY_SETS.indexOf(p)];
    const d = (l) => partyDesc(nm, p, l);
    await D.run(`INSERT OR IGNORE INTO combos (id, name_ru, name_ka, name_en, desc_ru, desc_ka, desc_en, price_tetri, photo, slots, active, sort, grp) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'party')`,
      p.id, '№' + p.num + ' ' + p.ru, '№' + p.num + ' ' + p.ka, '№' + p.num + ' ' + p.en, d('ru'), d('ka'), d('en'), pr.price, p.photo, JSON.stringify(slots), c.on ? 1 : 0, p.sort);
  }
}
function partyDesc(nm, p, l) { return setDesc(nm, partyIds(p), l); }
async function partyDescUpdate(env) { // состав в описании: конкретные пиццы (обновляется при каждом сохранении)
  const D = db(env); const ids = [...new Set(PARTY_SETS.flatMap(partyIds))]; if (!ids.length) return;
  const nm = Object.fromEntries((await D.all(`SELECT id, name_ru, name_ka, name_en FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)).map((x) => [x.id, x]));
  const slotsOf = (p) => JSON.stringify(partyIds(p).map((id) => ({ ka: (nm[id] || {}).name_ka || (nm[id] || {}).name_ru || id, en: (nm[id] || {}).name_en || (nm[id] || {}).name_ru || id, ru: (nm[id] || {}).name_ru || id, ids: [id], extra: {} })));
  const st = []; // все обновления одним пакетом — один поход в базу вместо двадцати
  if (Object.keys(nm).length === ids.length) for (const p of PARTY_SETS) st.push(D.stmt('UPDATE combos SET slots = ? WHERE id = ?', slotsOf(p), p.id));
  for (const p of PARTY_SETS) st.push(D.stmt('UPDATE combos SET name_ru = ?, name_ka = ?, name_en = ?, desc_ru = ?, desc_ka = ?, desc_en = ?, sort = ?, photo = CASE WHEN photo LIKE \'/img/party-%\' THEN ? ELSE photo END WHERE id = ?', '№' + p.num + ' ' + p.ru, '№' + p.num + ' ' + p.ka, '№' + p.num + ' ' + p.en, partyDesc(nm, p, 'ru'), partyDesc(nm, p, 'ka'), partyDesc(nm, p, 'en'), p.num, p.photo, p.id));
  if (st.length) await D.batch(st);
}
async function partyState(env) {
  const c = await partyConf(env); const sets = await db(env).all(`SELECT * FROM combos WHERE grp = 'party' ORDER BY sort, id`);
  const out = await Promise.all(sets.map(async (s0) => { const ids = JSON.parse(s0.slots || '[]').map((x) => (x.ids || [])[0]).filter(Boolean);
    const [pr, m] = await Promise.all([partyPrice(env, ids, 0), comboMargin(env, { id: s0.id, price_tetri: s0.price_tetri, slots: JSON.parse(s0.slots || '[]') })]);
    return { id: s0.id, name_ru: s0.name_ru, name_ka: s0.name_ka, desc_ru: s0.desc_ru, desc_ka: s0.desc_ka, active: !!s0.active, price_tetri: s0.price_tetri, list_tetri: pr.list, margin_pct: m && m.ok ? m.min_margin_pct : null }; }));
  return Object.assign({}, c, { sets: out });
}
on('POST', '/api/combos/switch', 'settings.edit', async ({ env, me, body }) => { // общий выключатель «Комбо» (сайт + касса)
  const S = await getSettings(env); const c = Object.assign({}, S.combo || {}, { on: !!body.on });
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('combo', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(c));
  await audit(env, me.id, c.on ? 'combo.on' : 'combo.off', 'settings', 'combo', {});
  await notify(env, c.on ? `🍕 Комбо включены на сайте и в кассе (${me.name})` : `⏸ Комбо выключены на сайте и в кассе (${me.name})`);
  return { ok: true, on: c.on };
});
on('GET', '/api/party', 'menu.edit', async ({ env }) => { await seedPartySets(env); await partyDescUpdate(env); return partyState(env); });
on('POST', '/api/party', 'settings.edit', async ({ env, me, body }) => {
  const pct = Math.round(Number(body.pct)); if (!(pct >= 0 && pct <= 30)) fail(400, 'bad_pct', 'Скидка от 0 до 30%');
  const on = !!body.on; const D = db(env);
  await D.run(`INSERT INTO settings (key, value) VALUES ('party', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ on, pct }));
  await seedPartySets(env);
  await partyDescUpdate(env);
  const rows = await D.all(`SELECT id, slots FROM combos WHERE grp = 'party' ORDER BY sort, id`);
  const BP = await balancedPrices(env, rows.map((s0) => JSON.parse(s0.slots || '[]').map((x) => (x.ids || [])[0]).filter(Boolean)), pct);
  for (const [i, s0] of rows.entries()) await D.run('UPDATE combos SET price_tetri = ?, active = ? WHERE id = ?', BP[i].price, on ? 1 : 0, s0.id);
  await partyDescUpdate(env);
  await audit(env, me.id, on ? 'party.on' : 'party.off', 'settings', 'party', { pct });
  await notify(env, on ? `🎉 «Для компании» включено: скидка ${pct}% (${me.name})` : `⏸ «Для компании» выключено (${me.name})`);
  return partyState(env);
});

async function comboMargin(env, combo) {
  const costs = await productCosts(env); let price = combo.price_tetri, cost = 0, est = false, minPct = Infinity, worst = null;
  const per = [];
  per.push(...(await Promise.all(combo.slots.map((sl) => comboOptions(env, sl)))).map((opts) => opts.map((o) => ({ id: o.id, extra: o.extra, cost: costOf(costs[o.id]), est: !!(costs[o.id] && costs[o.id].est) }))));
  if (per.some((o) => !o.length)) return { ok: false, empty: true, min_margin_pct: 0 };
  // перебор по слотам независимо: минимальная маржа = max(cost - extra) в каждом слоте
  const pick = per.map((opts) => opts.reduce((a, b) => (b.cost - b.extra > a.cost - a.extra ? b : a)));
  price += pick.reduce((s, o) => s + o.extra, 0); cost = pick.reduce((s, o) => s + o.cost, 0); est = per.some((opts) => opts.some((o) => o.est));
  minPct = price ? Math.round((price - cost) * 1000 / price) / 10 : 0;
  const listPrice = pick.reduce((s, o) => s + ((costs[o.id] && costs[o.id].base) || 0), 0);
  return { ok: true, price_tetri: price, cost_tetri: cost, profit_tetri: price - cost, min_margin_pct: minPct, cost_estimated: est, list_price_tetri: listPrice, saving_tetri: listPrice - price };
}
async function comboMinMargin(env) { const S = await getSettings(env); return Number((S.combo || {}).minMargin ?? 50); }
async function publicCombos(env, opts = {}) {
  const out = [];
  const [combos0, costs, S, PR] = await Promise.all([db(env).all('SELECT * FROM combos WHERE active = 1 ORDER BY sort, id'), productCosts(env), getSettings(env), activePromo(env, 'site')]); const PPCT = promoComboPct(PR);
  const off = (S.combo || {}).on === false; // «Комбо» выключены: на сайте они видны с надписью «Временно недоступно», заказать нельзя
  const combos = off && !opts.showPaused ? combos0.filter((c) => c.grp === 'party') : combos0;
  const SHOWP = !!opts.showPaused; const optCache = {}; const optsFor = (s) => (optCache[JSON.stringify([s.ids, s.cat])] ||= comboOptions(env, s));
  const allSlots = combos.flatMap((c) => JSON.parse(c.slots || '[]')); await Promise.all(allSlots.map(optsFor));
  for (const c of combos) {
    const slots = JSON.parse(c.slots || '[]'); const sl = []; let age18 = false, ok = true, list = 0, stopped = false;
    for (const s of slots) {
      let opts = (await optsFor(s)).filter((o) => o.in_stock);
      // на сайте комбо видно всегда: если что-то из состава в стоп-листе — показываем с надписью «Временно недоступно»
      if (!opts.length && (await optsFor(s)).length && SHOWP) { opts = await optsFor(s); stopped = true; }
      if (!opts.length) { ok = false; break; }
      if (opts.some((o) => o.age18)) age18 = true;
      list += Math.min(...opts.map((o) => (costs[o.id] && costs[o.id].base) || 0));
      sl.push({ ka: s.ka, en: s.en, ru: s.ru, options: opts.map((o) => ({ id: o.id, ka: o.name_ka, en: o.name_en, ru: o.name_ru, extra: o.extra })) });
    }
    if (ok) out.push({ id: c.id, name_ka: c.name_ka, name_en: c.name_en, name_ru: c.name_ru, desc_ka: c.desc_ka, desc_en: c.desc_en, desc_ru: c.desc_ru,
      price_tetri: promoComboPrice(c.price_tetri, PPCT), old_price_tetri: Math.max(list, c.price_tetri), promo_pct: PPCT || undefined, photo: c.photo, age18, slots: sl, grp: c.grp || 'combo', paused: (off && c.grp !== 'party') || stopped });
  }
  return out;
}
on('GET', '/api/public/combos', null, async ({ env }) => publicCombos(env));
on('GET', '/api/combos', 'menu.read', async ({ env, me }) => {
  const rows = await db(env).all('SELECT * FROM combos ORDER BY sort, id'); const min = await comboMinMargin(env); const base0 = await productCosts(env);
  await Promise.all(rows.map(async (r) => { // все комбо параллельно, а не по очереди
    r.slots = JSON.parse(r.slots || '[]'); r.plat_final_tetri = PLAT_COMBO_FINAL[r.id] ?? (r.slots.length && r.grp !== 'party' ? Math.round(r.slots.reduce((a, sl) => a + (((base0[(sl.ids || [])[0]]) || {}).base || 0), 0) / 10) * 10 : null);
    await Promise.all(r.slots.map(async (s) => { s.options = (await comboOptions(env, s)).map((o) => ({ id: o.id, name_ru: o.name_ru, name_ka: o.name_ka, extra: o.extra, in_stock: o.in_stock })); }));
    if (can(me, 'menu.edit')) r.margin = await comboMargin(env, r);
  }));
  const S = await getSettings(env); const pc = await partyConf(env); const PH = await activePromo(env, 'hall');
  return { promo_combo_pct: promoComboPct(PH), combos: rows, min_margin_pct: min, combos_on: (S.combo || {}).on !== false, party_on: !!pc.on };
});
on('POST', '/api/combos', 'menu.edit', async ({ env, me, body }) => {
  const name = String(body.name_ru || '').trim(); if (!name) fail(400, 'no_name', 'Введите название комбо');
  const price = int(body.price_tetri, 'price_tetri'); if (price < 100) fail(400, 'bad_price', 'Цена комбо слишком маленькая');
  const slots = (Array.isArray(body.slots) ? body.slots : []).slice(0, 8).map((s) => ({ ka: String(s.ka || s.ru || '').slice(0, 60), en: String(s.en || s.ru || '').slice(0, 60), ru: String(s.ru || '').slice(0, 60),
    ...(Array.isArray(s.ids) && s.ids.length ? { ids: s.ids.map(String).slice(0, 60) } : { cat: String(s.cat || '') }),
    extra: Object.fromEntries(Object.entries(s.extra || {}).map(([k, v]) => [String(k), Math.max(0, Math.round(Number(v) || 0))])) }));
  if (slots.length < 2) fail(400, 'few_slots', 'В комбо должно быть минимум 2 позиции');
  if (body.active !== false && slots.some((s0) => !s0.ids || s0.ids.length !== 1)) fail(400, 'combo_fixed', 'В комбо — только конкретные позиции: в каждом пункте выберите одну пиццу или один напиток');
  const id = String(body.id || '').trim() || 'combo-' + randomHex(3);
  const draft = { id, price_tetri: price, slots };
  const m = await comboMargin(env, draft); const min = await comboMinMargin(env);
  if (!m.ok) fail(400, 'combo_empty', 'В одном из пунктов нет доступных позиций');
  if (m.min_margin_pct < min && body.active !== false) fail(409, 'low_margin', `Прибыль комбо ${m.min_margin_pct}% — ниже порога ${min}%. Поднимите цену или добавьте доплату за дорогие позиции.`);
  await db(env).run(`INSERT INTO combos (id, name_ru, name_ka, name_en, desc_ru, desc_ka, desc_en, price_tetri, photo, slots, active, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, desc_ru = excluded.desc_ru, desc_ka = excluded.desc_ka, desc_en = excluded.desc_en,
      price_tetri = excluded.price_tetri, photo = excluded.photo, slots = excluded.slots, active = excluded.active, sort = excluded.sort`,
    id, name, body.name_ka || name, body.name_en || name, body.desc_ru || null, body.desc_ka || null, body.desc_en || null, price, body.photo || null, JSON.stringify(slots), body.active === false ? 0 : 1, int(body.sort ?? 50, 'sort'));
  await audit(env, me.id, 'combo.save', 'combo', id, { price, margin: m.min_margin_pct });
  return { id, margin: m };
});
// Касса: добавить комбо в заказ
on('POST', '/api/orders/:id/combo', 'order.edit', async ({ env, me, params, body }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  const combo = await loadCombo(env, body.combo_id); const q = await comboLines(env, combo, body.picks, o.channel, o.platform_disc_bp);
  const n = (await db(env).one('SELECT COALESCE(MAX(combo_n),0) + 1 AS n FROM order_items WHERE order_id = ?', o.id)).n;
  await db(env).batch(q.lines.map((l) => db(env).stmt('INSERT INTO order_items (order_id, product_id, qty, unit_price_tetri, added_by, combo_id, combo_n) VALUES (?,?,1,?,?,?,?)', o.id, l.product_id, l.price, me.id, combo.id, n)));
  await audit(env, me.id, 'order.add_combo', 'order', o.id, { combo: combo.id, picks: body.picks, total: q.total });
  return loadOrder(env, o.id);
});

// ───────── Заказы с сайта ─────────
// Часы работы по Тбилиси (UTC+4); если закрытие после полуночи — тоже работает
function isOpenNow(open, close) {
  const n = new Date(Date.now() + 4 * 3600e3), m = n.getUTCHours() * 60 + n.getUTCMinutes();
  const p = (x) => { const a = String(x || '0:0').split(':'); return (+a[0]) * 60 + (+a[1] || 0); };
  const o = p(open), c = p(close); if (o === c) return true;
  return c > o ? (m >= o && m < c) : (m >= o || m < c);
}
const SITE_MAX_PER_10MIN = 12; // с одного IP (в пиццерии, офисе, одной Wi-Fi сети заказывают многие; гость может дозаказать)
// Заказ ко времени: клиент выбирает «сегодня 17:00» / «завтра 12:30» (время Батуми). Проверяем: не раньше чем через 30/45 мин, не позже 2 суток, в часы работы.
function wantAt(S, raw, delivery) {
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})$/.exec(String(raw || '').trim()); if (!m) fail(400, 'bad_time', 'Выберите время заказа');
  const utc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) - 4 * 3600e3;
  if (utc < Date.now() + (delivery ? 45 : 30) * 60e3 - 60e3) fail(400, 'too_soon', `Ко времени — не раньше чем через ${delivery ? 45 : 30} минут`);
  if (utc > Date.now() + 2 * 864e5) fail(400, 'too_far', 'Заказ ко времени — максимум на завтра');
  const p = (x) => { const a = String(x || '0:0').split(':'); return (+a[0]) * 60 + (+a[1] || 0); };
  const HW = hoursOn(S, m[1] + '-' + m[2] + '-' + m[3]); const o = p(HW.open), c = p(HW.close), t = (+m[4]) * 60 + (+m[5]);
  const ok = o === c || (c > o ? (t >= o + 15 && t <= c - 15) : (t >= o + 15 || t <= c - 15));
  if (!ok) fail(400, 'bad_time', `Выберите время в часы работы: ${HW.open}–${HW.close}`);
  return { utc: new Date(utc).toISOString().slice(0, 19).replace('T', ' '), hm: m[4] + ':' + m[5], day: m[1] + '-' + m[2] + '-' + m[3] };
}
on('POST', '/api/public/order', null, async ({ env, body, request }) => {
  const D = db(env); const S = await getSettings(env);
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const recent = await D.one(`SELECT COUNT(*) AS n FROM orders WHERE channel = 'site' AND source_ip = ? AND created_at > datetime('now','-10 minutes')`, ip);
  if (recent.n >= SITE_MAX_PER_10MIN) fail(429, 'too_many', 'Слишком много заказов подряд. Позвоните нам: ' + S.info.phone);
  // защита от ботов: скрытое поле-ловушка (человек его не видит и не заполняет) и время на сайте до заказа
  if (body.website || body.hp) { await audit(env, null, 'site.bot', 'ip', ip, { why: 'honeypot' }); fail(400, 'bad_input', 'Проверьте данные заказа'); }
  const el = Number(body.el); if (Number.isFinite(el) && el >= 0 && el < 2500) { await audit(env, null, 'site.bot', 'ip', ip, { why: 'too_fast', el }); fail(400, 'too_fast', 'Слишком быстро — проверьте заказ и нажмите ещё раз'); }
  if (!Number.isFinite(el) && recent.n >= 1) fail(429, 'too_many', 'Обновите страницу pizzaroom.ge и оформите заказ ещё раз');
  if (!Array.isArray(body.items) && body.items != null) fail(400, 'bad_input', 'Корзина пустая');
  const online = body.pay === 'online';
  if (online) { const gw = await payGw(env); if (!gw.on || !gwReady(gw)) fail(409, 'no_online', 'Онлайн-оплата сейчас недоступна — выберите оплату при получении'); }
  const delivery0 = body.mode === 'delivery';
  const want = body.at ? wantAt(S, body.at, delivery0) : null;
  { const c = await siteClosed(env); if (c) fail(409, 'temp_closed', c.reason === 'holiday' ? 'Pizza Room отдыхает — заказы принимаем с 3 января с 11:00. С Новым годом!' : 'Пиццерия временно закрыта по техническим причинам. Приносим извинения — скоро снова откроемся!'); }
  { const HN = hoursOn(S); if (!want && !isOpenNow(HN.open, HN.close)) fail(409, 'closed', `Сейчас закрыто. Работаем ${HN.open}–${HN.close}`); }
  const name = String(body.name || '').trim().slice(0, 60); if (!name) fail(400, 'no_name', 'Введите имя');
  const phone = String(body.phone || '').replace(/[^\d+]/g, ''); const digits = phone.replace(/\D/g, '').replace(/^995/, '');
  if (!/^5\d{8}$/.test(digits)) fail(400, 'bad_phone', 'Проверьте номер: 9 цифр, начинается с 5');
  // один номер — не больше 8 непринятых заказов за 30 минут (гость может дозаказать); всего не больше 25 непринятых за 10 минут (волна фальшивых заказов)
  const byPhone = await D.one(`SELECT COUNT(*) AS n FROM orders WHERE channel = 'site' AND customer_phone = ? AND accepted_at IS NULL AND status != 'cancelled' AND created_at > datetime('now','-30 minutes')`, '+995' + digits);
  if (byPhone.n >= 8) fail(429, 'too_many', 'С этого номера уже есть заказы, которые ждут кассира. Позвоните нам: ' + S.info.phone);
  const wave = await D.one(`SELECT COUNT(*) AS n FROM orders WHERE channel = 'site' AND accepted_at IS NULL AND status != 'cancelled' AND created_at > datetime('now','-10 minutes')`);
  if (wave.n >= 25) { const k = await D.one(`SELECT value FROM settings WHERE key = 'bot_wave'`); if (!k || Date.parse(JSON.parse(k.value).at) < Date.now() - 3600e3) { await D.run(`INSERT INTO settings (key, value) VALUES ('bot_wave', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ at: new Date().toISOString() })); await notify(env, '⚠️ Подозрительно много новых заказов с сайта за 10 минут (25+), касса их не принимает. Возможно, это боты — проверьте кассу. Приём с сайта временно ограничен.'); }
    fail(429, 'too_many', 'Сейчас очень много заказов. Позвоните нам: ' + S.info.phone); }
  const delivery = body.mode === 'delivery';
  if (delivery && dpauseNow(S)) fail(409, 'delivery_paused', 'Доставка временно недоступна — оформите самовывоз из Batumi Mall');
  let fee = 0, zoneName = null, zoneKa = null;
  if (delivery) {
    const z = S.delivery.zones.find((x) => x.id === body.zone); if (!z) fail(400, 'bad_zone', 'Выберите зону доставки');
    fee = Math.round(Number(z.fee) * 100); zoneName = z.ru; zoneKa = z.ka || z.ru;
    if (String(body.address || '').trim().length < 4) fail(400, 'no_address', 'Введите адрес');
  }
  const items = (body.items || []).filter((it) => it && it.qty > 0);
  const combosIn = (Array.isArray(body.combos) ? body.combos : []).slice(0, 10);
  if ((!items.length && !combosIn.length) || items.length > 40) fail(400, 'empty', 'Корзина пустая');
  const comboRows = [];
  for (const [k, cb] of combosIn.entries()) { const combo = await loadCombo(env, cb.combo_id); const q = await comboLines(env, combo, cb.picks, 'site'); q.lines.forEach((l) => comboRows.push({ ...l, combo_id: combo.id, n: k + 1 })); }
  const priced = [];
  for (const it of items) { const q = int(it.qty, 'qty'); if (q > 20) fail(400, 'bad_qty', 'Слишком большое количество'); const md = await buildMods(env, it.product_id, 'site', it.add, it.rm); priced.push({ id: it.product_id, qty: q, price: (await priceFor(env, it.product_id, 'site', delivery)) + modsPrice(md), mods: md ? JSON.stringify(md) : null }); }
  // защита от двойного заказа: повторное нажатие / повтор после обрыва связи возвращает уже созданный заказ
  if (!online) {
    const sig = (rows) => rows.map((r) => [r.product_id, r.qty, r.mods || '', r.combo_id || ''].join(':')).sort().join('|');
    const mine = sig([...priced.map((p) => ({ product_id: p.id, qty: p.qty, mods: p.mods })), ...comboRows.map((l) => ({ product_id: l.product_id, qty: 1, combo_id: l.combo_id }))]);
    const prev = await D.all(`SELECT id, track_token, mode FROM orders WHERE channel = 'site' AND customer_phone = ? AND status != 'cancelled' AND created_at > datetime('now','-3 minutes') ORDER BY id DESC LIMIT 5`, '+995' + digits);
    for (const pv of prev) {
      if (pv.mode !== (delivery ? 'delivery' : 'pickup')) continue;
      const its = await D.all('SELECT product_id, qty, mods, combo_id FROM order_items WHERE order_id = ?', pv.id);
      if (sig(its) === mine) { const po = await loadOrder(env, pv.id); return { id: pv.id, token: pv.track_token, total_tetri: po.total_tetri, repeat: true }; }
    }
  }
  const token = randomHex(12);
  const lat = Number(body.lat), lng = Number(body.lng);
  // касса и кухня — на грузинском
  const todayL = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
  const wantKa = want ? '⏰ ' + (want.day === todayL ? '' : 'ხვალ ') + want.hm : null;
  const note = [wantKa, delivery ? 'მიტანა' : 'გატანა', zoneKa, String(body.address || '').slice(0, 160), String(body.comment || '').slice(0, 200), online ? '💳 ონლაინ გადახდა' : body.pay === 'card' ? 'ბარათით' : 'ნაღდი ფულით'].filter(Boolean).join(' · ');
  const m = await D.run(`INSERT INTO orders (channel, external_id, customer_phone, customer_name, address, note, delivery_fee_tetri, track_token, source_ip, mode, pay_on, lat, lng, lang)
    VALUES ('site', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, 'S-' + token.slice(0, 6).toUpperCase(), '+995' + digits, name, String(body.address || '').slice(0, 160) || null, note, fee, token, ip,
    delivery ? 'delivery' : 'pickup', online ? 'online' : body.pay === 'card' ? 'card' : 'cash', Number.isFinite(lat) ? lat : null, Number.isFinite(lng) ? lng : null, ['ka', 'en', 'ru'].includes(body.lang) ? body.lang : 'ka');
  const id = m.last_row_id;
  if (want) await D.run('UPDATE orders SET want_at = ? WHERE id = ?', want.utc, id);
  if (online) await D.run(`UPDATE orders SET pay_state = 'pending' WHERE id = ?`, id);
  if (await testMode(env)) await D.run('UPDATE orders SET is_test = 1 WHERE id = ?', id);
  const promo = await activePromo(env, 'site');
  await D.batch([...priced.map((p) => D.stmt('INSERT INTO order_items (order_id, product_id, qty, unit_price_tetri, mods) VALUES (?,?,?,?,?)', id, p.id, p.qty, p.price, p.mods)), ...comboRows.map((l) => D.stmt('INSERT INTO order_items (order_id, product_id, qty, unit_price_tetri, combo_id, combo_n) VALUES (?,?,1,?,?,?)', id, l.product_id, l.price, l.combo_id, l.n)), ...(promo ? [D.stmt('UPDATE orders SET promo_id = ? WHERE id = ?', promo.id, id)] : [])]);
  await audit(env, null, 'site.order', 'order', id, { items: priced, combos: combosIn, fee, ip });
  await D.run('UPDATE orders SET cust_n = ? WHERE id = ?', await custCount(env, '+995' + digits, id), id).catch(() => {});
  let o = await loadOrder(env, id);
  // бесплатная доставка от суммы (настройка «Бесплатно от, ₾» в админке): считаем по блюдам после скидок
  const freeFrom = Math.round((Number(S.delivery.freeFrom) || 0) * 100);
  if (delivery && fee > 0 && freeFrom > 0 && (o.free_delivery || o.total_tetri - fee >= freeFrom)) { await D.run('UPDATE orders SET delivery_fee_tetri = 0 WHERE id = ?', id); fee = 0; o = await loadOrder(env, id); }
  if (online) { // сначала оплата в банке; касса и Telegram узнают о заказе только после подтверждения оплаты
    try { const r = await payStart(env, request, { orderId: id, amount: o.total_tetri, lang: o.lang, desc: 'Pizza Room order ' + id, back: '/?paid=' + token.slice(0, 8) });
      return { id, token, total_tetri: o.total_tetri, pay_url: r.url, ...(r.token ? { pay_token: r.token } : {}) };
    } catch (e) {
      await D.run(`UPDATE orders SET pay_state = 'failed', status = 'cancelled', cancelled_at = ?, cancel_reason = 'Онлайн-оплата: банк не открыл оплату' WHERE id = ?`, isoNow(), id);
      console.error('pay_start', e && e.message); fail(502, 'pay_failed', 'Не удалось открыть оплату картой. Попробуйте ещё раз или выберите оплату при получении');
    }
  }
  await notifyOrderFull(env, o, `🍕 <b>Pizza Room · новый заказ с сайта №${id}</b>`);
  return { id, token, total_tetri: o.total_tetri };
});
// клиент сам отменяет неоплаченный онлайн-заказ (передумал платить). Сначала спрашиваем банк — вдруг уже оплатил
on('POST', '/api/public/order/:token/cancel', null, async ({ env, params }) => {
  const tok = String(params.token || ''); if (tok.length < 16 || tok.length > 80) fail(404, 'not_found', 'Заказ не найден');
  const o = await db(env).one('SELECT * FROM orders WHERE track_token = ?', tok); if (!o) fail(404, 'not_found', 'Заказ не найден');
  if (o.pay_on !== 'online' || o.pay_state !== 'pending' || o.status !== 'open') fail(409, 'not_cancellable', 'Этот заказ уже нельзя отменить здесь — позвоните нам');
  let p = await db(env).one(`SELECT * FROM online_pays WHERE order_id = ? ORDER BY id DESC LIMIT 1`, o.id);
  if (p && p.status === 'created') { try { p = (await payCheck(env, p)) || p; } catch (e) {} }
  if (p && p.status === 'paid') fail(409, 'already_paid', 'Оплата уже прошла — заказ готовится. Если хотите отменить, позвоните нам');
  if (p && p.status === 'created') await db(env).run(`UPDATE online_pays SET status = 'failed', note = 'Клиент отменил до оплаты' WHERE id = ? AND status = 'created'`, p.id);
  await db(env).run(`UPDATE orders SET pay_state = 'failed', status = 'cancelled', cancelled_at = ?, cancel_reason = 'Клиент отменил до оплаты' WHERE id = ? AND status = 'open' AND pay_state = 'pending'`, isoNow(), o.id);
  await audit(env, null, 'site.pay_cancel', 'order', o.id, {});
  return { ok: true };
});
// «Мой заказ» с другого телефона или после очистки браузера: телефон + номер заказа (за последние 2 суток)
on('POST', '/api/public/order/find', null, async ({ env, body, request }) => {
  const ip = request.headers.get('cf-connecting-ip') || 'local';
  const tries = await db(env).one(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'site.find' AND entity_id = ? AND ts > datetime('now','-10 minutes')`, ip);
  if (tries.n >= 8) fail(429, 'too_many', 'Слишком много попыток. Попробуйте через 10 минут или позвоните нам');
  await audit(env, null, 'site.find', 'ip', ip);
  const digits = String(body.phone || '').replace(/\D/g, '').replace(/^995/, ''); const id = Number(String(body.id || '').replace(/\D/g, ''));
  if (!/^5\d{8}$/.test(digits)) fail(400, 'bad_input', 'Проверьте телефон: 9 цифр, начинается с 5');
  // номер заказа помнят не все — тогда телефон + имя, на которое заказывали (первые 3 буквы, без учёта регистра)
  const nm = String(body.name || '').trim().toLowerCase().slice(0, 3);
  if (!id && nm.length < 2) fail(400, 'bad_input', 'Введите номер заказа или имя, на которое заказывали');
  const o = id
    ? await db(env).one(`SELECT id, track_token, mode FROM orders WHERE id = ? AND channel = 'site' AND customer_phone = ? AND created_at > datetime('now','-2 days')`, id, '+995' + digits)
    : (await db(env).all(`SELECT id, track_token, mode, customer_name FROM orders WHERE channel = 'site' AND customer_phone = ? AND created_at > datetime('now','-2 days') ORDER BY id DESC LIMIT 20`, '+995' + digits))
        .find((r) => String(r.customer_name || '').trim().toLowerCase().slice(0, nm.length) === nm); // сравнение в JS — работает и для кириллицы
  if (!o) fail(404, 'not_found', id ? 'Заказ не найден — проверьте телефон и номер заказа' : 'Заказ не найден — проверьте телефон и имя');
  return { id: o.id, token: o.track_token, mode: o.mode };
});
on('GET', '/api/public/order/:token', null, async ({ env, params }) => {
  const tok = String(params.token || ''); if (tok.length < 16 || tok.length > 80) fail(404, 'not_found', 'Заказ не найден');
  const o = await db(env).one('SELECT * FROM orders WHERE track_token = ?', tok);
  if (!o) fail(404, 'not_found', 'Заказ не найден');
  // ссылка на заказ действует 3 дня после заказа (для заказа ко времени — сутки после выбранного времени), потом закрывается
  const base = Math.max(Date.parse(o.created_at.replace(' ', 'T') + 'Z') + 2 * 864e5, o.want_at ? Date.parse(o.want_at.replace(' ', 'T') + 'Z') : 0) + 864e5;
  if (Date.now() > base) fail(404, 'expired', 'Срок просмотра заказа закончился');
  let opay = o.pay_on === 'online' ? await db(env).one(`SELECT * FROM online_pays WHERE order_id = ? ORDER BY id DESC LIMIT 1`, o.id) : null;
  if (o.pay_state === 'pending') { // клиент вернулся со страницы банка — спросим банк сами (не чаще раза в 5 секунд)
    const p = opay;
    if (p && p.status === 'created' && (!p.checked_at || Date.parse(p.checked_at.replace(' ', 'T') + 'Z') < Date.now() - 5000)) { try { opay = await payCheck(env, p) || p; } catch (e) {} Object.assign(o, await db(env).one('SELECT * FROM orders WHERE id = ?', o.id)); }
  }
  const S = await getSettings(env);
  await withStages(env, [o]);
  const st = clientStatus(o);
  const items = await db(env).all('SELECT oi.qty, oi.product_id, oi.unit_price_tetri, p.name_ru, p.name_en, p.name_ka, p.category_id FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE order_id = ? AND qty > 0', o.id);
  const full = withTotals(Object.assign({}, o, { items }));
  return { id: o.id, status: st, pay: o.pay_on === 'online' ? ({ created: 'pending', paid: 'paid', failed: 'failed', refunded: 'refunded' }[opay && opay.status] || o.pay_state || 'pending') : null, mode: o.mode, want_at: o.want_at, created_at: o.created_at, accepted_at: o.accepted_at || o.tg_ack_at || null, cooking_at: o.cooking_at, ready_at: o.ready_at, travel: Number(S.delivery.travel) || 20, out_at: o.out_at, delivered_at: o.delivered_at,
    tmin: S.delivery.tmin, tmax: S.delivery.tmax, total_tetri: full.total_tetri, ...(opay && opay.status === 'created' && o.status === 'open' ? { pay_url: opay.pay_url || null, pay_token: (/[?&]token=([a-f0-9]{40})(?:&|$)/i.exec(opay.pay_url || '') || [])[1] || null, pay_until: new Date(Date.parse(opay.created_at.replace(' ', 'T') + 'Z') + PAY_TTL_MIN * 60e3).toISOString() } : {}), items, lat: o.lat, lng: o.lng, courier_lat: o.courier_lat, courier_lng: o.courier_lng };
});

// Этапы заказа: у неоплаченных — в колонках заказа, у оплаченных (заказ «заморожен») — в order_stages. Собираем вместе.
async function withStages(env, rows) {
  if (!rows.length) return rows;
  const st = await db(env).all(`SELECT order_id, stage, MIN(created_at) AS at FROM order_stages WHERE order_id IN (${rows.map(() => '?').join(',')}) GROUP BY order_id, stage`, ...rows.map((r) => r.id));
  for (const r of rows) for (const x of st.filter((y) => y.order_id === r.id)) { const c = { cooking: 'cooking_at', ready: 'ready_at', out: 'out_at', delivered: 'delivered_at' }[x.stage]; if (c && !r[c]) r[c] = x.at; }
  return rows;
}
// Статус для клиента: только то, что реально нажали в пиццерии (никаких «по времени»)
function clientStatus(o) {
  if (o.status === 'cancelled') return 'cancelled';
  const del = o.mode === 'delivery';
  const ago = (t) => t ? (Date.now() - Date.parse(String(t).replace(' ', 'T') + (String(t).endsWith('Z') ? '' : 'Z'))) / 60000 : 0;
  if (del ? (o.delivered_at || (o.out_at && ago(o.out_at) > 120)) : o.delivered_at) return 'delivered';
  if (del && o.out_at) return 'onway';
  if (o.ready_at) return 'ready';
  // кассир принял → бланк сразу ушёл на кухню: через минуту клиент видит «Пицца готовится»
  if (o.cooking_at || (o.accepted_at && ago(o.accepted_at) >= 1) || (!o.accepted_at && o.paid_at && ago(o.paid_at) >= 1 && o.channel !== 'site')) return 'cooking';
  if (o.accepted_at || o.paid_at || o.tg_ack_at) return 'accepted'; // пока касса не установлена — «Приняли» в Telegram тоже считается
  return 'received';
}

// Касса: входящие и открытые заказы, этапы
let sweepAt = 0; // проверка «зависших» онлайн-оплат у банка — в фоне и не чаще раза в 30 с, чтобы касса не ждала банк
on('GET', '/api/orders', 'order.create', async ({ env }) => {
  if (env.__ctx && env.__ctx.waitUntil) { if (Date.now() - sweepAt > 30e3) { sweepAt = Date.now(); env.__ctx.waitUntil(paySweep(env).catch(() => {})); } } else await paySweep(env).catch(() => {});
  const rows = await db(env).all(`SELECT *, (SELECT fiscal_number FROM fiscal_receipts f WHERE f.order_id = orders.id) AS rno FROM orders WHERE id > (SELECT COALESCE(MAX(id), 0) - 400 FROM orders) AND ((status IN ('open','sent') AND COALESCE(pay_state, '') NOT IN ('pending','failed')) OR (status = 'paid' AND delivered_at IS NULL AND paid_at > datetime('now','-14 hours') AND NOT EXISTS (SELECT 1 FROM order_stages s WHERE s.order_id = orders.id AND s.stage = 'delivered')
      AND NOT ((mode = 'delivery' OR channel IN ('delivery','wolt','glovo','bolt')) AND (out_at IS NOT NULL OR EXISTS (SELECT 1 FROM order_stages s WHERE s.order_id = orders.id AND s.stage = 'out'))))) ORDER BY id DESC LIMIT 80`);
  const ids = rows.map((r) => r.id); if (!ids.length) return [];
  const [, items] = await Promise.all([withStages(env, rows), // два запроса — одновременно, а не по очереди
    db(env).all(`SELECT oi.*, p.name_ru, p.name_ka, p.category_id FROM order_items oi JOIN products p ON p.id = oi.product_id WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY oi.id`, ...ids)]);
  for (const it of items) it.mods = modsParse(it.mods);
  return rows.map((o) => withTotals(Object.assign(o, { items: items.filter((i) => i.order_id === o.id) })));
});
// История за сегодня для кассира: только просмотр, только текущий день (по Тбилиси)
on('GET', '/api/pos/today', 'order.create', async ({ env }) => {
  const rows = await db(env).all(`SELECT p.order_id AS id, p.method, p.total_tetri, p.card_tetri, p.created_at, o.channel, o.mode, o.external_id, f.fiscal_number AS rno
    FROM payments p JOIN orders o ON o.id = p.order_id LEFT JOIN fiscal_receipts f ON f.order_id = p.order_id
    WHERE p.created_at >= date('now', '-1 day') AND date(datetime(p.created_at, '+4 hours')) = date(datetime('now', '+4 hours')) AND o.status != 'cancelled' AND COALESCE(o.is_test, 0) = 0 ORDER BY p.id DESC`);
  // позиции — одним запросом по тем же условиям, без списка id: у D1 предел 100 параметров, а за день бывает больше 100 заказов
  const items = rows.length ? await db(env).all(`SELECT oi.order_id, oi.qty, p.name_ka, p.name_ru, p.name_en FROM order_items oi JOIN products p ON p.id = oi.product_id
    WHERE oi.qty > 0 AND oi.order_id IN (SELECT y.order_id FROM payments y WHERE y.created_at >= date('now', '-1 day') AND date(datetime(y.created_at, '+4 hours')) = date(datetime('now', '+4 hours')))`) : [];
  const by = {}; let total = 0; for (const r of rows) { if (r.card_tetri) { by.cash = (by.cash || 0) + r.total_tetri - r.card_tetri; by.card = (by.card || 0) + r.card_tetri; r.method = 'mixed'; } else { if (r.method === 'platform' && ['wolt', 'glovo', 'bolt'].includes(r.channel)) r.method = r.channel; by[r.method] = (by[r.method] || 0) + r.total_tetri; } total += r.total_tetri; const its = items.filter((i) => i.order_id === r.id); r.items = its.map((i) => i.qty + '× ' + i.name_ka).join(', '); r.items_ru = its.map((i) => i.qty + '× ' + (i.name_ru || i.name_ka)).join(', '); r.items_en = its.map((i) => i.qty + '× ' + (i.name_en || i.name_ru || i.name_ka)).join(', '); }
  return { day: (await db(env).one(`SELECT date(datetime('now','+4 hours')) AS d`)).d, count: rows.length, total_tetri: total, by_method: by, orders: rows };
});
on('POST', '/api/orders/:id/accept', 'order.send', async ({ env, me, params }) => {
  const o = await loadOrder(env, int(params.id, 'id')); editable(o);
  if (o.accepted_at) fail(409, 'accepted', 'Заказ уже принят');
  const sh = await openShiftOf(env, me.id); if (!sh) fail(409, 'no_shift', 'Сначала откройте смену');
  await db(env).batch([
    db(env).stmt(`UPDATE orders SET accepted_at = ?, shift_id = ?, created_by = ?, status = 'sent', sent_at = ? WHERE id = ?`, isoNow(), sh.id, me.id, isoNow(), o.id),
    db(env).stmt('UPDATE order_items SET sent = 1 WHERE order_id = ? AND qty > 0', o.id)]);
  await audit(env, me.id, 'order.accept', 'order', o.id);
  return loadOrder(env, o.id);
});
on('POST', '/api/orders/:id/stage', 'kitchen.view', async ({ env, me, params, body }) => {
  const id = int(params.id, 'id'); const col = { cooking: 'cooking_at', ready: 'ready_at', out: 'out_at', delivered: 'delivered_at' }[body.stage];
  if (!col) fail(400, 'bad_stage', 'Этап: cooking, ready, out, delivered');
  const o = await db(env).one('SELECT * FROM orders WHERE id = ?', id); if (!o) fail(404, 'not_found', 'Заказ не найден');
  if (o.status === 'cancelled') fail(409, 'order_closed', 'Заказ отменён');
  if (o.status === 'paid') { // оплаченный заказ заморожен — этапы доставки пишем в отдельную таблицу
    await db(env).run('INSERT INTO order_stages (order_id, stage, staff_id) VALUES (?,?,?)', id, body.stage, me.id);
  } else await db(env).run(`UPDATE orders SET ${col} = COALESCE(${col}, ?) WHERE id = ?`, isoNow(), id);
  await audit(env, me.id, 'order.stage', 'order', id, { stage: body.stage });
  return { ok: true };
});

// Смены
on('GET', '/api/shifts/current', 'shift.open', async ({ env, me }) => { const sh = await openShiftOf(env, me.id); return sh ? { open: true, id: sh.id, opened_at: sh.opened_at } : { open: false }; });
on('GET', '/api/shifts', 'shifts.view', async ({ env }) => db(env).all(`SELECT sh.*, s.name AS staff_name,
    (SELECT COUNT(*) FROM payments p WHERE p.shift_id = sh.id) AS payments,
    (SELECT COALESCE(SUM(total_tetri),0) FROM payments p WHERE p.shift_id = sh.id) AS revenue_tetri,
    (SELECT COUNT(*) FROM payments p LEFT JOIN fiscal_receipts f ON f.order_id = p.order_id WHERE p.shift_id = sh.id AND p.method IN ('cash','card') AND f.order_id IS NULL) AS unfiscal
  FROM shifts sh JOIN staff s ON s.id = sh.staff_id ORDER BY sh.id DESC LIMIT 60`));

// Склад: остатки со стоимостью и история
on('GET', '/api/stock/moves', 'stock.view', async ({ env, url }) => { const q = url.searchParams; const k = q.get('kind'); const lim = Math.min(3000, Number(q.get('limit')) || 100);
  const d = (x) => /^\d{4}-\d{2}-\d{2}$/.test(x || '') ? x : null; const f = d(q.get('from')), t = d(q.get('to'));
  const W = [], A = []; if (k) { W.push('m.kind = ?'); A.push(k); } if (f && t) { W.push(`date(datetime(m.created_at, '+4 hours')) BETWEEN ? AND ?`); A.push(f, t); }
  return db(env).all(`SELECT m.*, i.name, i.unit, s.name AS staff_name FROM stock_moves m JOIN ingredients i ON i.id = m.ingredient_id
  LEFT JOIN staff s ON s.id = m.staff_id ${W.length ? 'WHERE ' + W.join(' AND ') : ''} ORDER BY m.id DESC LIMIT ?`, ...A, lim); });

// ───────── Аналитика с себестоимостью и прибылью ─────────
const TZ = "'+4 hours'";
const periodFmt = (g) => ({ day: '%Y-%m-%d', month: '%Y-%m', year: '%Y' })[g] || fail(400, 'bad_group', 'group: day, month, year');
on('GET', '/api/reports/summary', 'reports.view', async ({ env, url }) => {
  const fmt = periodFmt(url.searchParams.get('group') || 'day');
  const from = url.searchParams.get('from') || '2000-01-01'; const to = url.searchParams.get('to') || '2100-01-01';
  const pays = await db(env).all(`SELECT strftime('${fmt}', datetime(p.created_at, ${TZ})) AS period, o.channel, COUNT(*) AS orders,
      SUM(p.total_tetri) AS gross_tetri, SUM(p.commission_tetri) AS commission_tetri, SUM(p.discount_tetri) AS discount_tetri,
      SUM(o.delivery_fee_tetri) AS delivery_tetri
    FROM sales p JOIN orders o ON o.id = p.order_id WHERE date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY period, o.channel ORDER BY period`, from, to);
  const costs = await db(env).all(`SELECT strftime('${fmt}', datetime(p.created_at, ${TZ})) AS period, o.channel, SUM(oi.qty * oi.unit_cost_tetri) AS cost_tetri
    FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id
    WHERE date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY period, o.channel`, from, to);
  const losses = await db(env).all(`SELECT strftime('${fmt}', datetime(created_at, ${TZ})) AS period, kind, SUM(CASE WHEN kind = 'writeoff' THEN cost_tetri ELSE -cost_tetri END) AS cost_tetri FROM stock_moves
    WHERE kind IN ('writeoff','inventory') AND date(datetime(created_at, ${TZ})) BETWEEN ? AND ? GROUP BY period, kind`, from, to);
  for (const r of pays) { const c = costs.find((x) => x.period === r.period && x.channel === r.channel); r.cost_tetri = c ? Math.round(c.cost_tetri) : 0; r.net_tetri = r.gross_tetri - r.commission_tetri; r.profit_tetri = r.net_tetri - r.cost_tetri; }
  return { rows: pays, losses };
});
// Продажи по дням (как в FINA): чеков, сумма, средний чек, наличные / терминал / онлайн / площадки
on('GET', '/api/reports/daily', 'reports.view', async ({ env, url }) => {
  const g = url.searchParams.get('group') === 'month' ? '%Y-%m' : '%Y-%m-%d';
  const from = dateArg(url.searchParams.get('from') || '2000-01-01', 'с'), to = dateArg(url.searchParams.get('to') || '2100-01-01', 'по');
  const D = db(env);
  const [rows, cats] = await Promise.all([
    D.all(`SELECT strftime('${g}', datetime(p.created_at, ${TZ})) AS d, COUNT(*) AS n, SUM(p.total_tetri) AS rev,
      SUM(CASE WHEN p.method = 'cash' THEN p.total_tetri - p.card_tetri ELSE 0 END) AS cash, SUM(CASE WHEN p.method = 'card' THEN p.total_tetri ELSE p.card_tetri END) AS card,
      SUM(CASE WHEN p.method = 'online' THEN p.total_tetri ELSE 0 END) AS online, SUM(CASE WHEN p.method = 'platform' THEN p.total_tetri ELSE 0 END) AS platform,
      SUM(CASE WHEN p.method = 'platform' AND o.channel = 'wolt' THEN p.total_tetri ELSE 0 END) AS wolt, SUM(CASE WHEN p.method = 'platform' AND o.channel = 'glovo' THEN p.total_tetri ELSE 0 END) AS glovo
      FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY d ORDER BY d`, from, to),
    D.all(`SELECT c.id, c.name_ru, c.name_ka, c.name_en, SUM(oi.qty) AS qty, ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0)) AS rev
      FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id JOIN categories c ON c.id = pr.category_id
      WHERE oi.qty > 0 AND o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY c.id ORDER BY rev DESC`, from, to)]);
  return { rows, cats };
});
// добавки: сколько продали, выручка, себестоимость, на какие пиццы; и что чаще убирают
on('GET', '/api/reports/addons', 'reports.view', async ({ env, url }) => {
  const from = url.searchParams.get('from') || '2000-01-01'; const to = url.searchParams.get('to') || '2100-01-01';
  const rows = await db(env).all(`SELECT oi.qty, oi.mods, oi.product_id, pr.name_ru, pr.name_ka, o.channel, o.discount_bp FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id
    WHERE oi.qty > 0 AND oi.mods IS NOT NULL AND oi.mods != '' AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ?`, from, to);
  const addons = await db(env).all('SELECT a.id, a.name_ru, a.name_ka, a.grams, a.ingredient_id, i.cost_per_1000_tetri FROM addons a LEFT JOIN ingredients i ON i.id = a.ingredient_id').catch(() => []);
  const AI = Object.fromEntries(addons.map((a) => [a.id, a])); const A = {}, R = {}; let pizzas = 0, withAdd = 0, addRev = 0, addCost = 0;
  for (const r of rows) { const m = modsParse(r.mods); if (!m) continue; pizzas += r.qty; if (m.add.length) withAdd += r.qty;
    for (const a of m.add) { const x = A[a.id] = A[a.id] || { id: a.id, name_ru: a.ru, name_ka: a.ka, qty: 0, revenue_tetri: 0, cost_tetri: 0, grams: 0, pizzas: {} };
      const rev = Math.round(r.qty * a.p * (10000 - (r.discount_bp || 0)) / 10000); const cpk = (AI[a.id] && AI[a.id].cost_per_1000_tetri) || 0; const cost = Math.round(r.qty * a.g * cpk / 1000);
      x.qty += r.qty; x.revenue_tetri += rev; x.cost_tetri += cost; x.grams += r.qty * a.g; x.pizzas[r.name_ru] = (x.pizzas[r.name_ru] || 0) + r.qty; addRev += rev; addCost += cost; }
    for (const g of m.rm) { const k = g.ing; const x = R[k] = R[k] || { ing: k, name_ru: g.ru, name_ka: g.ka, qty: 0, pizzas: {} }; x.qty += r.qty; x.pizzas[r.name_ru] = (x.pizzas[r.name_ru] || 0) + r.qty; } }
  const top = (o) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, 4).map(([n, q]) => ({ n, q }));
  return { from, to, revenue_tetri: addRev, cost_tetri: addCost, items: Object.values(A).map((x) => Object.assign(x, { pizzas: top(x.pizzas) })).sort((a, b) => b.qty - a.qty),
    removed: Object.values(R).map((x) => Object.assign(x, { pizzas: top(x.pizzas) })).sort((a, b) => b.qty - a.qty), pizzas_with_add: withAdd };
});
on('GET', '/api/reports/products', 'reports.view', async ({ env, url }) => {
  const g = url.searchParams.get('group'); const per = g ? `strftime('${periodFmt(g)}', datetime(p.created_at, ${TZ}))` : `'all'`;
  const from = url.searchParams.get('from') || '2000-01-01'; const to = url.searchParams.get('to') || '2100-01-01';
  return db(env).all(`SELECT ${per} AS period, oi.product_id, pr.name_ru, pr.name_ka, pr.category_id, o.channel, SUM(oi.qty) AS qty,
      ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0)) AS revenue_tetri,
      ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0 * p.commission_tetri / MAX(p.total_tetri, 1))) AS commission_tetri,
      SUM(oi.qty * oi.unit_cost_tetri) AS cost_tetri
    FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id
    WHERE oi.qty > 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ?
    GROUP BY period, oi.product_id, o.channel ORDER BY period, qty DESC`, from, to);
});

// Аналитика маржи, продукции и финансового положения: текущий период + такой же предыдущий для сравнения
on('GET', '/api/reports/insights', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; let f = dateArg(q.get('from'), 'с'); const t = dateArg(q.get('to'), 'по'); if (t < f) fail(400, 'bad_date', 'Конец раньше начала');
  const fd0 = await db(env).one(`SELECT MIN(date(datetime(p.created_at, ${TZ}))) AS d FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0`);
  if (fd0 && fd0.d && f < fd0.d && fd0.d <= t) f = fd0.d; // «всё время» — с первого дня продаж, а не с 2000 года
  const len = Math.min(dayDiff(f, t), 800); const shift = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);
  const pf = shift(f, -len), pt = shift(f, -1); const D = db(env);
  const prodQ = (a, b) => D.all(`SELECT oi.product_id AS id, pr.name_ru, pr.name_ka, pr.category_id AS cat, SUM(oi.qty) AS qty,
      ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0)) AS rev,
      ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0 * p.commission_tetri / MAX(p.total_tetri, 1))) AS com,
      SUM(oi.qty * oi.unit_cost_tetri) AS cost, SUM(CASE WHEN oi.combo_id IS NOT NULL THEN oi.qty ELSE 0 END) AS in_combo
    FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id
    WHERE oi.qty > 0 AND o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY oi.product_id`, a, b);
  const [cur, prev, pnlC, pnlP, combos, wd, hr, costs, prods, cats] = await Promise.all([
    prodQ(f, t), prodQ(pf, pt), pnlRange(env, f, t), pnlRange(env, pf, pt),
    D.all(`SELECT oi.combo_id AS id, c.name_ru, c.name_ka, c.grp, COUNT(DISTINCT oi.order_id || '-' || oi.combo_n) AS sold, SUM(oi.qty * oi.unit_price_tetri) AS rev, SUM(oi.qty * oi.unit_cost_tetri) AS cost
      FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id LEFT JOIN combos c ON c.id = oi.combo_id
      WHERE oi.combo_id IS NOT NULL AND oi.qty > 0 AND o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY oi.combo_id ORDER BY sold DESC`, f, t),
    D.all(`SELECT CAST(strftime('%w', datetime(p.created_at, ${TZ})) AS INTEGER) AS d, COUNT(*) AS n, SUM(p.total_tetri) AS rev FROM sales p JOIN orders o ON o.id = p.order_id
      WHERE o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY d`, f, t),
    D.all(`SELECT CAST(strftime('%H', datetime(p.created_at, ${TZ})) AS INTEGER) AS h, COUNT(*) AS n, SUM(p.total_tetri) AS rev FROM sales p JOIN orders o ON o.id = p.order_id
      WHERE o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY h`, f, t),
    productCosts(env),
    D.all(`SELECT p.id, p.name_ru, p.name_ka, p.category_id AS cat FROM products p JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND p.archived = 0 AND c.active = 1 AND c.soon = 0`),
    D.all('SELECT id, name_ru, name_ka, name_en FROM categories ORDER BY sort, id')]);
  const [onl, firstRow, sett, byCh, tp, chs] = await Promise.all([
    D.all(`SELECT o.channel, p.method, COUNT(*) AS n, SUM(p.total_tetri) AS rev FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY o.channel, p.method`, f, t),
    D.one(`SELECT MIN(date(datetime(p.created_at, ${TZ}))) AS d FROM sales p JOIN orders o ON o.id = p.order_id WHERE o.is_test = 0`),
    settlementsSummary(env),
    D.all(`SELECT oi.product_id AS id, o.channel, SUM(oi.qty) AS qty, ROUND(SUM(oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0)) AS rev, SUM(oi.qty * oi.unit_cost_tetri) AS cost
      FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id WHERE oi.qty > 0 AND o.is_test = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY oi.product_id, o.channel`, f, t),
    D.all(`SELECT product_id, price_list, price_tetri FROM prices WHERE price_list IN ('wolt','glovo','bolt')`),
    D.all('SELECT id, commission_bp, price_list FROM channels')]);
  // комиссия площадок: реальная по их инвойсам, а если инвойсов нет — из настроек
  const rates = {}; for (const c of chs) if (['wolt', 'glovo', 'bolt'].includes(c.id)) { const r = sett.platforms.find((x) => x.platform === c.id); rates[c.id] = r && r.invoices.length ? r.real_rate_pct : c.commission_bp / 100; }
  const tariff = {}; for (const r of tp) { (tariff[r.product_id] = tariff[r.product_id] || {})[r.price_list] = r.price_tetri; }
  // «по меню»: сколько зарабатываем с одной штуки по текущей цене и рецепту — даже если продаж ещё мало
  const aggD = Number((await getSettings(env)).delivery.aggDisc) || 0; // постоянная скидка Wolt/Glovo на пиццы (−20%)
  const menu = prods.map((p) => { const c = costs[p.id] || {}; const cost = costOf(c); return { id: p.id, name_ru: p.name_ru, name_ka: p.name_ka, cat: p.cat, price: c.base || 0, price_wolt: (tariff[p.id] || {}).wolt || null, price_glovo: (tariff[p.id] || {}).glovo || null, cost, est: !!c.est, profit: (c.base || 0) - cost, margin: c.base ? Math.round(((c.base - cost) / c.base) * 1000) / 10 : 0 }; });
  const sold = new Set(cur.map((x) => x.id));
  return { from: f, to: t, prev_from: pf, prev_to: pt, agg_disc_pct: aggD, cur, prev, pnl: { cur: pnlC.totals, prev: pnlP.totals, kpi: pnlC.kpi, kpi_prev: pnlP.kpi, findings: pnlC.findings, expenses: pnlC.expenses },
    rates, by_ch: byCh, cats, channels: pnlC.channels, channels_prev: pnlP.channels, pay_split: onl, first_day: firstRow && firstRow.d, plat: sett.platforms.map((x) => ({ platform: x.platform, real_rate_pct: x.real_rate_pct, setting_rate_pct: x.setting_rate_pct, invoices: x.invoices.length })),
    combos, weekdays: wd, hours: hr, menu, not_sold: menu.filter((m) => !sold.has(m.id)).map((m) => m.id), cats };
});

// Цель по чистой прибыли в месяц (для «Прибыль к распределению» и точки безубыточности); по умолчанию 20 000 ₾
on('GET', '/api/profit-goal', 'reports.view', async ({ env }) => { const r = await db(env).one(`SELECT value FROM settings WHERE key = 'profit_goal'`).catch(() => null); return { goal_tetri: r ? Number(r.value) || 0 : 2000000 }; });
on('POST', '/api/profit-goal', 'payroll.manage', async ({ env, me, body }) => {
  if (me.role !== 'owner') fail(403, 'forbidden', 'Цель меняет только владелец');
  const g = Math.round(Number(body.goal_tetri)); if (!Number.isFinite(g) || g < 0 || g > 1e9) fail(400, 'bad_goal', 'Неверная сумма');
  await db(env).run(`INSERT INTO settings (key, value) VALUES ('profit_goal', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, String(g));
  await audit(env, me.id, 'profit_goal.set', 'settings', null, { goal_tetri: g }); return { goal_tetri: g };
});
// Себестоимость добавок: цена (у нас / Wolt / Glovo), граммы, себестоимость порции по закупкам
on('GET', '/api/reports/addon-costs', 'reports.view', async ({ env }) => ({ items: await db(env).all(`SELECT a.id, a.name_ru, a.name_ka, a.name_en, a.grams, a.price_tetri, a.price_wolt_tetri, a.price_glovo_tetri, a.active,
  ROUND(a.grams * COALESCE(i.cost_per_1000_tetri, 0) / 1000.0) AS cost_tetri, i.name AS ing FROM addons a LEFT JOIN ingredients i ON i.id = a.ingredient_id ORDER BY a.active DESC, a.sort, a.name_ru`).catch(() => []) }));
// Главная: все чеки по порядку номеров (чтобы видеть пропуски), пиццы, суммы по оплате и каналам
on('GET', '/api/reports/day', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; const f = dateArg(q.get('from'), 'с'), t = dateArg(q.get('to'), 'по'); if (t < f) fail(400, 'bad_date', 'Конец раньше начала');
  const D = db(env); const W = `date(datetime(o.created_at, ${TZ})) BETWEEN ? AND ?`;
  const [checks, piz, edge] = await Promise.all([
    D.all(`SELECT o.id, o.channel, o.mode, o.status, COALESCE(o.is_test, 0) AS is_test, o.created_at, o.paid_at, o.cancel_reason, o.external_id,
        p.method, p.total_tetri, p.card_tetri, (SELECT 1 FROM voids v WHERE v.order_id = o.id) AS voided, fr.fiscal_number, st.name AS staff
      FROM orders o LEFT JOIN payments p ON p.order_id = o.id LEFT JOIN fiscal_receipts fr ON fr.order_id = o.id LEFT JOIN staff st ON st.id = COALESCE(p.staff_id, o.created_by)
      WHERE ${W} ORDER BY o.id LIMIT 3000`, f, t),
    D.all(`SELECT pr.id, pr.name_ru, pr.name_ka, pr.name_en, SUM(oi.qty) AS qty FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id
      WHERE oi.qty > 0 AND pr.category_id = 'pizza' AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY pr.id ORDER BY qty DESC`, f, t),
    D.one(`SELECT (SELECT MAX(o.id) FROM orders o WHERE date(datetime(o.created_at, ${TZ})) < ?) AS before_id`, f)]);
  return { from: f, to: t, checks, pizzas: piz, before_id: edge ? edge.before_id : null };
});
// Финансы и аналитика: тепловая карта, время готовности/доставки, скидки по каналам, клиенты, «к этому часу вчера», расхождения по сменам
on('GET', '/api/reports/fa', 'reports.view', async ({ env, url }) => {
  const q = url.searchParams; const f = dateArg(q.get('from'), 'с'), t = dateArg(q.get('to'), 'по'); if (t < f) fail(400, 'bad_date', 'Конец раньше начала');
  const D = db(env); const W = `COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at, ${TZ})) BETWEEN ? AND ?`;
  const DISC = `oi.qty * oi.unit_price_tetri * (10000 - CASE WHEN (SELECT px.category_id FROM products px WHERE px.id = oi.product_id) = 'pizza' THEN o.platform_disc_bp ELSE 0 END) / 10000.0 * (10000 - o.discount_bp) / 10000.0`;
  const upD = q.get('upto_date'), upT = q.get('upto_time');
  const [heat, times, disc, cl, shifts, upto, piz] = await Promise.all([
    D.all(`SELECT CAST(strftime('%w', datetime(p.created_at, ${TZ})) AS INTEGER) AS d, CAST(strftime('%H', datetime(p.created_at, ${TZ})) AS INTEGER) AS h, COUNT(*) AS n, SUM(p.total_tetri) AS rev
      FROM sales p JOIN orders o ON o.id = p.order_id WHERE ${W} GROUP BY d, h`, f, t),
    D.all(`SELECT o.channel, COUNT(*) AS n,
      AVG(CASE WHEN o.ready_at IS NOT NULL AND o.ready_at > o.created_at THEN (julianday(o.ready_at) - julianday(o.created_at)) * 1440 END) AS cook_min,
      AVG(CASE WHEN o.delivered_at IS NOT NULL AND o.out_at IS NOT NULL AND o.delivered_at > o.created_at THEN (julianday(o.delivered_at) - julianday(o.created_at)) * 1440 END) AS deliv_min,
      SUM(CASE WHEN o.delivered_at IS NOT NULL AND o.out_at IS NOT NULL THEN 1 ELSE 0 END) AS deliv_n
      FROM sales p JOIN orders o ON o.id = p.order_id WHERE ${W} GROUP BY o.channel`, f, t).catch(() => []),
    D.all(`SELECT o.channel, ROUND(SUM(oi.qty * oi.unit_price_tetri) - SUM(${DISC})) AS disc FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id
      WHERE oi.qty > 0 AND ${W} GROUP BY o.channel`, f, t),
    // все, кто оставил телефон: сайт, касса, телефонный заказ, доставка — оплаченные и неоплаченные (кроме отменённых)
    D.all(`WITH c AS (SELECT o.customer_phone AS ph, COUNT(DISTINCT o.id) AS n, COALESCE(SUM(p.total_tetri), 0) AS rev, MAX(o.created_at) AS last_at,
          GROUP_CONCAT(DISTINCT o.channel) AS chs FROM orders o LEFT JOIN sales p ON p.order_id = o.id
        WHERE o.customer_phone IS NOT NULL AND o.customer_phone != '' AND COALESCE(o.is_test, 0) = 0 AND o.status != 'cancelled' AND date(datetime(o.created_at, ${TZ})) BETWEEN ? AND ? GROUP BY o.customer_phone),
      fst AS (SELECT o.customer_phone AS ph, MIN(date(datetime(o.created_at, ${TZ}))) AS d FROM orders o WHERE COALESCE(o.is_test, 0) = 0 AND o.customer_phone IN (SELECT ph FROM c) GROUP BY o.customer_phone)
      SELECT c.ph, c.n, c.rev, c.last_at, c.chs, fst.d AS first_d, (SELECT o2.customer_name FROM orders o2 WHERE o2.customer_phone = c.ph AND o2.customer_name IS NOT NULL AND o2.customer_name != '' ORDER BY o2.id DESC LIMIT 1) AS name
      FROM c JOIN fst ON fst.ph = c.ph`, f, t),
    D.all(`SELECT s.id, date(datetime(s.closed_at, ${TZ})) AS d, s.expected_cash_tetri AS expected, s.counted_cash_tetri AS counted, s.diff_tetri AS diff, st.name AS staff
      FROM shifts s LEFT JOIN staff st ON st.id = s.staff_id WHERE s.closed_at IS NOT NULL AND date(datetime(s.closed_at, ${TZ})) BETWEEN ? AND ? ORDER BY s.closed_at DESC`, f, t).catch(() => []),
    upD && /^\d{4}-\d{2}-\d{2}$/.test(upD) && /^\d{2}:\d{2}$/.test(upT || '') ? D.one(`SELECT COUNT(*) AS orders, COALESCE(SUM(p.total_tetri),0) AS rev,
      (SELECT COALESCE(SUM(oi.qty),0) FROM order_items oi JOIN orders o2 ON o2.id = oi.order_id JOIN sales p2 ON p2.order_id = o2.id JOIN products pr ON pr.id = oi.product_id
        WHERE pr.category_id = 'pizza' AND COALESCE(o2.is_test, 0) = 0 AND date(datetime(p2.created_at, ${TZ})) = ? AND strftime('%H:%M', datetime(p2.created_at, ${TZ})) <= ?) AS pizzas
      FROM sales p JOIN orders o ON o.id = p.order_id WHERE COALESCE(o.is_test, 0) = 0 AND date(datetime(p.created_at, ${TZ})) = ? AND strftime('%H:%M', datetime(p.created_at, ${TZ})) <= ?`, upD, upT, upD, upT) : null,
    D.one(`SELECT COALESCE(SUM(oi.qty),0) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN sales p ON p.order_id = o.id JOIN products pr ON pr.id = oi.product_id WHERE pr.category_id = 'pizza' AND oi.qty > 0 AND ${W}`, f, t)]);
  { const H = new Set(await hiddenClients(env)); for (let i = cl.length - 1; i >= 0; i--) if (H.has(cl[i].ph)) cl.splice(i, 1); }
  const nw = cl.filter((c) => c.first_d >= f), rep = cl.filter((c) => c.first_d < f);
  const sm = (a, k) => a.reduce((x, c) => x + (c[k] || 0), 0);
  return { from: f, to: t, heat, times, disc, pizzas: piz.n, upto,
    clients: { total: cl.length, new_n: nw.length, rep_n: rep.length, new_orders: sm(nw, 'n'), rep_orders: sm(rep, 'n'), new_rev: sm(nw, 'rev'), rep_rev: sm(rep, 'rev'),
      freq: [1, 2, 3, 5].map((k, i, A) => ({ from: k, to: A[i + 1] ? A[i + 1] - 1 : null, n: cl.filter((c) => c.n >= k && (!A[i + 1] || c.n < A[i + 1])).length })),
      list: cl.slice().sort((a, b) => String(b.last_at).localeCompare(String(a.last_at))).slice(0, 1000).map((c) => ({ name: c.name || '', phone: c.ph, n: c.n, rev: c.rev, last_at: c.last_at, chs: c.chs || '', is_new: c.first_d >= f })),
      top: cl.slice().sort((a, b) => b.n - a.n || b.rev - a.rev).slice(0, 8).map((c) => ({ name: c.name || '', tail: String(c.ph).slice(-4), n: c.n, rev: c.rev, is_new: c.first_d >= f })) },
    shifts };
});

// Сотрудники: список и смена PIN
// Владелец управляет всеми входами; администратор (менеджер) — только кассирами и поварами
function canManage(me, role) { if (me.role === 'owner') return true; if (me.role === 'manager' && ['cashier', 'cook'].includes(role)) return true; fail(403, 'forbidden', 'Администратор может менять только кассиров и поваров'); }
on('GET', '/api/staff', 'payroll.manage', async ({ env, me }) => db(env).all(`SELECT id, name, role, active, created_at FROM staff WHERE COALESCE(deleted, 0) = 0 ${me.role === 'owner' ? '' : "AND role IN ('cashier','cook')"} ORDER BY active DESC, role, name`));
on('POST', '/api/staff/:id/pin', 'payroll.manage', async ({ env, me, params, body }) => { ownerOnly(me); // доступы и PIN-коды — только владелец
  const id = int(params.id, 'id'); const who = await db(env).one('SELECT role FROM staff WHERE id = ?', id); if (!who) fail(404, 'not_found', 'Нет такого сотрудника'); canManage(me, who.role); pinPolicy(who.role, body.pin);
  const other = await findStaffByPin(env, body.pin);
  if (other && other.id !== id) fail(409, 'pin_taken', 'Такой PIN уже у другого сотрудника');
  if (['0000', '1111', '1234', '2222', '9999', '1961'].includes(String(body.pin))) fail(400, 'weak_pin', 'Слишком простой PIN');
  const salt = randomHex(16);
  await db(env).batch([db(env).stmt('UPDATE staff SET pin_hash = ?, pin_salt = ? WHERE id = ?', await hashPin(body.pin, salt), salt, id), db(env).stmt('DELETE FROM sessions WHERE staff_id = ?', id)]);
  await audit(env, me.id, 'staff.pin_change', 'staff', id);
  return { ok: true };
});
on('GET', '/api/me', 'menu.read', async ({ me }) => ({ id: me.id, name: me.name, role: me.role }));
on('POST', '/api/logout', 'menu.read', async ({ env, me, request }) => {
  const t = (request.headers.get('authorization') || '').slice(7); await db(env).run('DELETE FROM sessions WHERE token = ?', t); await audit(env, me.id, 'logout'); return { ok: true };
});

// Сотрудники — только владелец
on('POST', '/api/staff', 'payroll.manage', async ({ env, me, body }) => { ownerOnly(me); // доступы и PIN-коды — только владелец
  if (!['owner', 'manager', 'cashier', 'cook'].includes(body.role)) fail(400, 'bad_role', 'Роль: owner, manager, cashier, cook'); canManage(me, body.role);
  pinPolicy(body.role, body.pin);
  if (await findStaffByPin(env, body.pin)) fail(409, 'pin_taken', 'Такой PIN уже у другого сотрудника');
  const salt = randomHex(16); const hash = await hashPin(body.pin, salt);
  const m = await db(env).run('INSERT INTO staff (name, role, pin_hash, pin_salt) VALUES (?,?,?,?)', String(body.name), body.role, hash, salt);
  await audit(env, me.id, 'staff.create', 'staff', m.last_row_id, { name: body.name, role: body.role });
  return { id: m.last_row_id };
});

on('POST', '/api/staff/:id/disable', 'payroll.manage', async ({ env, me, params }) => { ownerOnly(me); // доступы и PIN-коды — только владелец
  const who = await db(env).one('SELECT role FROM staff WHERE id = ?', int(params.id, 'id')); if (!who) fail(404, 'not_found', 'Нет такого сотрудника'); canManage(me, who.role); if (who.role === 'owner') fail(400, 'owner', 'Владельца отключить нельзя');
  await db(env).batch([
    db(env).stmt('UPDATE staff SET active = 0 WHERE id = ?', int(params.id, 'id')),
    db(env).stmt('DELETE FROM sessions WHERE staff_id = ?', int(params.id, 'id'))
  ]);
  await audit(env, me.id, 'staff.disable', 'staff', params.id);
  return { ok: true };
});
on('POST', '/api/staff/:id/enable', 'payroll.manage', async ({ env, me, params }) => { ownerOnly(me); // доступы и PIN-коды — только владелец // снова дать доступ
  const id = int(params.id, 'id'); const who = await db(env).one('SELECT role, deleted FROM staff WHERE id = ?', id); if (!who || who.deleted) fail(404, 'not_found', 'Нет такого сотрудника'); canManage(me, who.role);
  await db(env).run('UPDATE staff SET active = 1 WHERE id = ?', id); await audit(env, me.id, 'staff.enable', 'staff', id); return { ok: true };
});
on('PUT', '/api/staff/:id', 'payroll.manage', async ({ env, me, params, body }) => { ownerOnly(me); // доступы и PIN-коды — только владелец // имя и роль
  const id = int(params.id, 'id'); const who = await db(env).one('SELECT role, deleted FROM staff WHERE id = ?', id); if (!who || who.deleted) fail(404, 'not_found', 'Нет такого сотрудника'); canManage(me, who.role);
  const name = String(body.name || '').trim().slice(0, 60); if (name.length < 2) fail(400, 'bad_name', 'Введите имя');
  const role = body.role || who.role; if (!['owner', 'manager', 'cashier', 'cook'].includes(role)) fail(400, 'bad_role', 'Неверная роль'); canManage(me, role);
  if (who.role === 'owner' && role !== 'owner') { const n = await db(env).one(`SELECT COUNT(*) AS n FROM staff WHERE role = 'owner' AND active = 1 AND COALESCE(deleted, 0) = 0`); if (n.n <= 1) fail(400, 'last_owner', 'Нельзя убрать последнего владельца'); }
  if (role === 'cashier' && who.role !== 'cashier') fail(400, 'pin_6', 'Чтобы сделать кассиром, создайте новый вход с PIN из 6 цифр');
  await db(env).batch([db(env).stmt('UPDATE staff SET name = ?, role = ? WHERE id = ?', name, role, id), ...(role !== who.role ? [db(env).stmt('DELETE FROM sessions WHERE staff_id = ?', id)] : [])]);
  await audit(env, me.id, 'staff.edit', 'staff', id, { name, role, was: who.role }); return { ok: true };
});
on('DELETE', '/api/staff/:id', 'payroll.manage', async ({ env, me, params }) => { ownerOnly(me); // доступы и PIN-коды — только владелец // удалить: доступ закрыт навсегда, из списка убран; в истории заказов имя остаётся
  const id = int(params.id, 'id'); const who = await db(env).one('SELECT role FROM staff WHERE id = ?', id); if (!who) fail(404, 'not_found', 'Нет такого сотрудника'); canManage(me, who.role);
  if (who.role === 'owner') fail(400, 'owner', 'Владельца удалить нельзя'); if (id === me.id) fail(400, 'self', 'Себя удалить нельзя');
  await db(env).batch([db(env).stmt('UPDATE staff SET active = 0, deleted = 1, pin_hash = ?, pin_salt = ? WHERE id = ?', 'deleted-' + randomHex(16), randomHex(8), id), db(env).stmt('DELETE FROM sessions WHERE staff_id = ?', id)]);
  await audit(env, me.id, 'staff.delete', 'staff', id); return { ok: true };
});

// Журнал — только владелец, и проверка, что его никто не подделал
on('GET', '/api/audit', 'audit.view', async ({ env, url }) => db(env).all('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?', Math.min(500, Number(url.searchParams.get('limit')) || 100)));

on('GET', '/api/audit/verify', 'audit.view', async ({ env }) => {
  const rows = await db(env).all('SELECT * FROM audit_log ORDER BY id');
  let prev = 'GENESIS';
  for (const r of rows) {
    const h = await sha256(prev + '|' + [r.ts, r.staff_id ?? '', r.action, r.entity ?? '', r.entity_id ?? '', r.details ?? ''].join('|'));
    if (r.prev_hash !== prev || r.hash !== h) return { ok: false, broken_at: r.id };
    prev = r.hash;
  }
  return { ok: true, entries: rows.length };
});

const CATALOG_V2 = [{"cat": "pizza", "id": "carb", "ka": "კარბონარა", "en": "Carbonara", "ru": "Карбонара", "desc": "Сливочный соус, бекон, моцарелла", "base": 29, "agg": 38, "size": "33 см", "photo": "/img/menu-carbonara-600.webp"}, {"cat": "pizza", "id": "pep", "ka": "პეპერონი", "en": "Pepperoni", "ru": "Пепперони", "desc": "Томатный соус, моцарелла, пепперони", "base": 25, "agg": 33, "size": "33 см", "photo": "/img/menu-pepperoni-600.webp"}, {"cat": "pizza", "id": "pepgrill", "ka": "პეპერონი გრილი", "en": "Grilled pepperoni", "ru": "Пепперони гриль", "desc": "Пепперони, овощи гриль, моцарелла", "base": 27, "agg": 35, "size": "33 см", "photo": "/img/menu-pepperoni-600.webp"}, {"cat": "pizza", "id": "chorizo", "ka": "ჩორიზო", "en": "Chorizo", "ru": "Чоризо", "desc": "Испанская чоризо, моцарелла", "base": 26, "agg": 35, "size": "33 см", "photo": "/img/menu-pepperoni-600.webp"}, {"cat": "pizza", "id": "diablo", "ka": "პეპერონი ჯალაპენო/დიაბლო", "en": "Pepperoni diablo", "ru": "Пепперони диабло", "desc": "Пепперони, халапеньо, моцарелла", "base": 26, "agg": 34, "size": "33 см", "photo": "/img/menu-diablo-600.webp"}, {"cat": "pizza", "id": "marg", "ka": "მარგარიტა", "en": "Margherita", "ru": "Маргарита", "desc": "Томатный соус, моцарелла, мята", "base": 25, "agg": 33, "size": "33 см", "photo": "/img/menu-margherita-600.webp"}, {"cat": "pizza", "id": "hawaii", "ka": "ჰავაი", "en": "Hawaiian", "ru": "Гавайская", "desc": "Ветчина, ананас, моцарелла", "base": 26, "agg": 34, "size": "33 см", "photo": "/img/menu-hawaii-600.webp"}, {"cat": "pizza", "id": "bbq", "ka": "ბარბექიუ", "en": "BBQ", "ru": "Барбекю", "desc": "Соус барбекю, колбаски, лук, моцарелла", "base": 27, "agg": 35, "size": "33 см", "photo": "/img/menu-diablo-600.webp"}, {"cat": "pizza", "id": "chbbq", "ka": "ბარბექიუ ქათმით", "en": "Chicken BBQ", "ru": "Курица барбекю", "desc": "Соус барбекю, курица, лук, моцарелла", "base": 27, "agg": 35, "size": "33 см", "photo": "/img/menu-ranch-600.webp"}, {"cat": "pizza", "id": "ranch", "ka": "ქათმის რანჩი", "en": "Chicken ranch", "ru": "Цыплёнок ранч", "desc": "Соус ранч, курица, моцарелла", "base": 26, "agg": 34, "size": "33 см", "photo": "/img/menu-ranch-600.webp"}, {"cat": "pizza", "id": "five", "ka": "5 ყველით", "en": "5 cheese", "ru": "5 сыров", "desc": "Пять сыров на сливочной основе", "base": 27, "agg": 35, "size": "33 см", "photo": "/img/menu-five-600.webp"}, {"cat": "pizza", "id": "premium", "ka": "პიცა პრემიუმი", "en": "Premium", "ru": "Премиум", "desc": "Фирменная пицца", "base": 32, "agg": 42, "size": "33 см", "photo": "/img/menu-carbonara-600.webp"}, {"cat": "pizza", "id": "salmon", "ka": "ორაგულით", "en": "Salmon", "ru": "С лососем", "desc": "Лосось, сливочный сыр, моцарелла", "base": 32, "agg": 42, "size": "33 см", "photo": "/img/menu-salmon-600.webp"}, {"cat": "pizza", "id": "burger", "ka": "პიცა ბურგერი", "en": "Burger pizza", "ru": "Пицца-бургер", "desc": "Говяжий фарш, соус бургер, огурцы, моцарелла", "base": 29, "agg": 38, "size": "33 см", "photo": "/img/menu-pepperoni-600.webp"}, {"cat": "drinks", "id": "cola", "ka": "კოკა-კოლა", "en": "Coca-Cola", "ru": "Coca-Cola", "desc": "", "base": 4, "agg": 5, "size": "0,5 л", "photo": "/img/drink-cola-600.webp"}, {"cat": "drinks", "id": "zero", "ka": "კოკა-კოლა ზერო", "en": "Coca-Cola Zero", "ru": "Coca-Cola Zero", "desc": "", "base": 4, "agg": 5, "size": "0,5 л", "photo": "/img/drink-zero-600.webp"}, {"cat": "drinks", "id": "fanta", "ka": "ფანტა", "en": "Fanta", "ru": "Fanta", "desc": "", "base": 4, "agg": 5, "size": "0,5 л", "photo": "/img/drink-fanta-600.webp"}, {"cat": "drinks", "id": "sprite", "ka": "სპრაიტი", "en": "Sprite", "ru": "Sprite", "desc": "", "base": 4, "agg": 5, "size": "0,5 л", "photo": "/img/drink-sprite-600.webp"}, {"cat": "drinks", "id": "water", "ka": "უგაზო წყალი", "en": "Still water", "ru": "Вода негазированная", "desc": "", "base": 2.5, "agg": 3, "size": "0,5 л", "photo": "/img/drink-water-600.webp"}, {"cat": "drinks", "id": "borjomi", "ka": "ბორჯომი", "en": "Borjomi", "ru": "Боржоми", "desc": "", "base": 3.5, "agg": 4.5, "size": "0,5 л", "photo": "/img/drink-borjomi-600.webp"}, {"cat": "drinks", "id": "juice", "ka": "წვენი", "en": "Juice", "ru": "Сок", "desc": "", "base": 6, "agg": 7.5, "size": "1 л", "photo": "/img/drink-juice-600.webp"}];

// Обновление базы до новой версии — само, при первом запросе после OBNOVIT
const schemaReady = new WeakSet();
const schemaRun = new WeakMap();
// Каждый запрос сам доводит обновление базы до конца (миграции повторяемые, шаги помечаются в data_v).
// Нельзя ждать промис другого запроса: в Cloudflare Workers он может так и не завершиться — тогда сайт «висит».
const SCHEMA_MARK = 'm146';   // меняйте при добавлении новой миграции
// состав пицц — точно как в печатном меню (PizzaRoom-menu-A4, дек. 2026), на трёх языках
async function ensureDescV2(D) {
    const f = await D.one(`SELECT value FROM settings WHERE key = 'desc_v2'`).catch(() => null);
    if (!f) { const M = {"pep": ["პიცის სოუსი, მოცარელა, პეპერონი", "пицца-соус, моцарелла, пепперони", "pizza sauce, mozzarella, pepperoni"], "chorizo": ["პიცის სოუსი, მოცარელა, ესპანური ჩორიზო", "пицца-соус, моцарелла, испанская чоризо", "pizza sauce, mozzarella, Spanish chorizo"], "marg": ["პიცის სოუსი, 2x მოცარელა, პომიდორი, პიტნა", "пицца-соус, 2x моцарелла, помидоры, мята", "pizza sauce, 2x mozzarella, tomatoes, mint"], "pepgrill": ["პიცის სოუსი, მოცარელა, ბარბექიუს სოუსი, პეპერონი", "пицца-соус, моцарелла, соус барбекю, пепперони", "pizza sauce, mozzarella, BBQ sauce, pepperoni"], "diablo": ["პიცის სოუსი, მოცარელა, პეპერონი, ჰალაპენიო", "пицца-соус, моцарелла, пепперони, халапеньо", "pizza sauce, mozzarella, pepperoni, jalapeño"], "hawaii": ["პიცის სოუსი, მოცარელა, ლორი (ინდაური), ანანასი", "пицца-соус, моцарелла, ветчина (индейка), ананас", "pizza sauce, mozzarella, turkey ham, pineapple"], "bbq": ["პიცის სოუსი, მოცარელა, ბეკონი, პომიდორი, ხახვი, ბარბექიუს სოუსი", "пицца-соус, моцарелла, бекон, помидоры, лук, соус барбекю", "pizza sauce, mozzarella, bacon, tomatoes, onion, BBQ sauce"], "chbbq": ["პიცის სოუსი, მოცარელა, ქათმის ფილე, პომიდორი, ხახვი, ბარბექიუს სოუსი", "пицца-соус, моцарелла, куриное филе, помидоры, лук, соус барбекю", "pizza sauce, mozzarella, chicken fillet, tomatoes, onion, BBQ sauce"], "ranch": ["თეთრი სოუსი, მოცარელა, ქათმის ფილე, პომიდორი, წითელი ხახვი, რანჩის სოუსი", "белый соус, моцарелла, куриное филе, помидоры, красный лук, соус ранч", "white sauce, mozzarella, chicken fillet, tomatoes, red onion, ranch sauce"], "five": ["თეთრი სოუსი, მოცარელა, პარმეზანი, დორ ბლუ, ფეტა, ჩედარი, პიტნა", "белый соус, моцарелла, пармезан, дор блю, фета, чеддер, мята", "white sauce, mozzarella, parmesan, dor blue, feta, cheddar, mint"], "carb": ["ნაღები, მოცარელა, შამპინიონი, ბეკონი, პარმეზანი", "сливки, моцарелла, шампиньоны, бекон, пармезан", "cream, mozzarella, champignons, bacon, parmesan"], "burger": ["პიცის სოუსი, მოცარელა, ხახვი, კიტრი, პომიდორი, საქონლის ხორცი, ჩედარი, გრილის სოუსი, სეზამი", "пицца-соус, моцарелла, красный лук, огурец, помидор, говядина, чеддер, гриль-соус, кунжут", "pizza sauce, mozzarella, red onion, cucumber, tomato, beef, cheddar, grill sauce, sesame"], "premium": ["პიცის სოუსი, მოცარელა, სალამი, ლორი (ინდაური), ბეკონი, პეპერონი, არუგულა", "пицца-соус, моцарелла, салями, ветчина (индейка), бекон, пепперони, руккола", "pizza sauce, mozzarella, salami, turkey ham, bacon, pepperoni, arugula"], "salmon": ["პიცის სოუსი, მოცარელა, ორაგული, კრემ-ყველი, კამა", "пицца-соус, моцарелла, лосось, крем-сыр, укроп", "pizza sauce, mozzarella, salmon, cream cheese, dill"]};
      await D.batch([...Object.entries(M).map(([id, d]) => D.stmt('UPDATE products SET desc_ka = ?, desc_ru = ?, desc_en = ? WHERE id = ?', d[0], d[1], d[2], id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('desc_v2', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {}); }
}
async function ensureSchema(env) {
  if (schemaReady.has(env.DB)) return;
  try { const r = await env.DB.prepare(`SELECT value FROM settings WHERE key = 'schema_mark'`).first(); if (r && r.value === SCHEMA_MARK) { schemaReady.add(env.DB); return; } } catch (e) {}
  await migrate(env);
}
async function migrate(env) {
  const D = db(env);
  await D.run('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  await D.run('CREATE TABLE IF NOT EXISTS advice_log (key TEXT PRIMARY KEY, status TEXT NOT NULL, staff_id INTEGER, at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  await D.run('CREATE TABLE IF NOT EXISTS cash_moves (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime(\'now\')), kind TEXT NOT NULL, amount_tetri INTEGER NOT NULL, staff_id INTEGER, shift_id INTEGER, note TEXT)');
  await D.run('CREATE TABLE IF NOT EXISTS complaints (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime(\'now\')), kind TEXT NOT NULL, phone TEXT, name TEXT, happened TEXT, details TEXT, ip TEXT, status TEXT NOT NULL DEFAULT \'new\', handled_by INTEGER, handled_note TEXT)');
  await D.run('CREATE TABLE IF NOT EXISTS secrets (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  // номер заказа Wolt/Glovo может повториться в другой день — уникальность снята, остаётся обычный индекс для поиска
  await D.run('DROP INDEX IF EXISTS orders_external').catch(() => {}); await D.run('CREATE INDEX IF NOT EXISTS orders_ext ON orders(channel, external_id)').catch(() => {});
  // аннулированные оплаченные заказы: оплата остаётся в истории, но из выручки, аналитики и отчётов заказ уходит (через «sales»)
  await D.run(`CREATE TABLE IF NOT EXISTS voids (order_id INTEGER PRIMARY KEY REFERENCES orders(id), reason TEXT NOT NULL, total_tetri INTEGER NOT NULL, method TEXT NOT NULL, staff_id INTEGER, cash_move_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TRIGGER IF NOT EXISTS voids_no_delete BEFORE DELETE ON voids BEGIN SELECT RAISE(ABORT, 'voids are immutable'); END`).catch(() => {});
  await D.run(`DROP VIEW IF EXISTS sales`);
  await D.run(`CREATE VIEW sales AS SELECT * FROM payments WHERE order_id NOT IN (SELECT order_id FROM voids)`);
  await D.run(`CREATE TABLE IF NOT EXISTS kitchen_prints (order_id INTEGER PRIMARY KEY, at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run('CREATE TABLE IF NOT EXISTS pin_resets (hash TEXT PRIMARY KEY, staff_id INTEGER NOT NULL, expires_at TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  await D.run('CREATE TABLE IF NOT EXISTS schedule (person_id INTEGER NOT NULL, date TEXT NOT NULL, code TEXT NOT NULL, PRIMARY KEY (person_id, date))');
  await D.run('CREATE TABLE IF NOT EXISTS ingredient_parts (parent_id TEXT NOT NULL, child_id TEXT NOT NULL, qty_per_1000 REAL NOT NULL, PRIMARY KEY (parent_id, child_id))');
  await D.run(`CREATE TABLE IF NOT EXISTS order_stages (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER NOT NULL REFERENCES orders(id), stage TEXT NOT NULL, staff_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  const cols = async (t) => (await D.all(`PRAGMA table_info(${t})`)).map((c) => c.name);
  const want = {
    staff: ['deleted INTEGER NOT NULL DEFAULT 0'],
    products: ['pack_ing TEXT', 'pack_qty INTEGER NOT NULL DEFAULT 1', "pack_mode TEXT NOT NULL DEFAULT 'away'", 'archived INTEGER NOT NULL DEFAULT 0', 'stop_reason TEXT', 'stop_at TEXT'],
    orders: ['cust_n INTEGER', 'meal TEXT', 'platform_disc_bp INTEGER NOT NULL DEFAULT 0', 'delivery_fee_tetri INTEGER NOT NULL DEFAULT 0', 'customer_name TEXT', 'address TEXT', 'mode TEXT', 'pay_on TEXT',
      'accepted_at TEXT', 'want_at TEXT', 'cooking_at TEXT', 'ready_at TEXT', 'out_at TEXT', 'delivered_at TEXT', 'track_token TEXT', 'source_ip TEXT', 'lat REAL', 'lng REAL', 'lang TEXT', 'courier_lat REAL', 'courier_lng REAL', 'promo_id INTEGER', "branch_id TEXT NOT NULL DEFAULT 'main'", 'is_test INTEGER NOT NULL DEFAULT 0', 'pay_state TEXT'],
    order_items: ['unit_cost_tetri INTEGER NOT NULL DEFAULT 0', 'combo_id TEXT', 'combo_n INTEGER', 'mods TEXT'],
    payments: ['card_tetri INTEGER NOT NULL DEFAULT 0'],
    login_attempts: ['ip TEXT'],
    ingredients: ["buy_units TEXT NOT NULL DEFAULT '[]'", 'archived INTEGER NOT NULL DEFAULT 0', 'shelf_days INTEGER NOT NULL DEFAULT 0', 'out_of_stock INTEGER NOT NULL DEFAULT 0'],
    categories: ['active INTEGER NOT NULL DEFAULT 1', 'soon INTEGER NOT NULL DEFAULT 0', 'age18 INTEGER NOT NULL DEFAULT 0'],
    shifts: ["branch_id TEXT NOT NULL DEFAULT 'main'", 'is_test INTEGER NOT NULL DEFAULT 0'],
    online_pays: ['pay_url TEXT']
  };
  for (const [t, list] of Object.entries(want)) {
    const have = await cols(t); if (!have.length) continue; // таблицы ещё нет — создастся ниже уже с колонкой
    for (const def of list) { const c = def.split(' ')[0]; if (!have.includes(c)) await D.run(`ALTER TABLE ${t} ADD COLUMN ${def}`).catch((e) => { if (!/duplicate column/i.test(String(e && e.message))) throw e; }); }
  }
  await D.run('CREATE UNIQUE INDEX IF NOT EXISTS orders_track ON orders(track_token) WHERE track_token IS NOT NULL');
  // продажи = оплаты без аннулированных и без тестовых заказов (тестовый режим) — во всех отчётах, прибыли, налогах и зарплатах
  if ((await cols('orders')).includes('is_test')) { await D.run('DROP VIEW IF EXISTS sales'); await D.run(`CREATE VIEW sales AS SELECT * FROM payments WHERE order_id NOT IN (SELECT order_id FROM voids) AND order_id NOT IN (SELECT id FROM orders WHERE is_test = 1)`); }
  await D.run(`CREATE TABLE IF NOT EXISTS invoice_files (invoice_id INTEGER PRIMARY KEY REFERENCES platform_invoices(id), name TEXT NOT NULL, mime TEXT NOT NULL, b64 TEXT NOT NULL, size INTEGER NOT NULL, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS online_pays (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id INTEGER REFERENCES orders(id), bank TEXT NOT NULL, ref TEXT NOT NULL UNIQUE, ext_id TEXT,
    amount_tetri INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'created', method TEXT, note TEXT, pay_url TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')), checked_at TEXT, paid_at TEXT, refunded_at TEXT, refunded_tetri INTEGER NOT NULL DEFAULT 0)`);
  await D.run('CREATE INDEX IF NOT EXISTS ix_opay_order ON online_pays(order_id)');
  await D.run(`CREATE TABLE IF NOT EXISTS promos (id INTEGER PRIMARY KEY AUTOINCREMENT, title_ru TEXT NOT NULL, title_ka TEXT, title_en TEXT, pct INTEGER NOT NULL,
    date_from TEXT NOT NULL, date_to TEXT NOT NULL, cats TEXT NOT NULL DEFAULT '[]', channels TEXT NOT NULL DEFAULT '["site"]', banner INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1,
    holiday TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  try { await D.run('ALTER TABLE promos ADD COLUMN wdays TEXT'); } catch (e) {}
  await D.run(`CREATE TABLE IF NOT EXISTS waitlist (id INTEGER PRIMARY KEY AUTOINCREMENT, phone TEXT NOT NULL, category_id TEXT NOT NULL, lang TEXT, source_ip TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), UNIQUE (phone, category_id))`);
  await D.run(`CREATE TABLE IF NOT EXISTS people (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, position TEXT, staff_id INTEGER REFERENCES staff(id),
    pay_type TEXT NOT NULL DEFAULT 'month', pay_amount_tetri INTEGER NOT NULL DEFAULT 0, pay_is_net INTEGER NOT NULL DEFAULT 1, pension INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, share_pool INTEGER NOT NULL DEFAULT 0, owner INTEGER NOT NULL DEFAULT 0,
    start_date TEXT, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS timesheet (person_id INTEGER NOT NULL REFERENCES people(id), month TEXT NOT NULL, days REAL, hours REAL, PRIMARY KEY (person_id, month))`);
  await D.run(`CREATE TABLE IF NOT EXISTS payroll_adj (id INTEGER PRIMARY KEY AUTOINCREMENT, person_id INTEGER NOT NULL REFERENCES people(id), month TEXT NOT NULL, kind TEXT NOT NULL,
    amount_tetri INTEGER NOT NULL, note TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS expenses (id INTEGER PRIMARY KEY AUTOINCREMENT, date TEXT NOT NULL, category TEXT NOT NULL, amount_tetri INTEGER NOT NULL, vat_included INTEGER NOT NULL DEFAULT 1,
    supplier TEXT, note TEXT, recurring_id INTEGER, deleted INTEGER NOT NULL DEFAULT 0, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS recurring_expenses (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, category TEXT NOT NULL, amount_tetri INTEGER NOT NULL, vat_included INTEGER NOT NULL DEFAULT 1,
    day INTEGER NOT NULL DEFAULT 1, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS platform_invoices (id INTEGER PRIMARY KEY AUTOINCREMENT, platform TEXT NOT NULL, period_from TEXT NOT NULL, period_to TEXT NOT NULL, invoice_no TEXT,
    gross_tetri INTEGER NOT NULL DEFAULT 0, partner_disc_tetri INTEGER NOT NULL DEFAULT 0, fees_tetri INTEGER NOT NULL DEFAULT 0, adj_tetri INTEGER NOT NULL DEFAULT 0, payout_tetri INTEGER NOT NULL DEFAULT 0,
    due_date TEXT, paid_tetri INTEGER, paid_at TEXT, note TEXT, created_by INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run(`CREATE TABLE IF NOT EXISTS receivables (order_id INTEGER PRIMARY KEY REFERENCES orders(id), payer TEXT NOT NULL, payer_tin TEXT, amount_tetri INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')), received_tetri INTEGER, received_at TEXT, received_by INTEGER, note TEXT)`);
  await D.run(`CREATE TABLE IF NOT EXISTS combos (id TEXT PRIMARY KEY, name_ru TEXT NOT NULL, name_ka TEXT, name_en TEXT, desc_ru TEXT, desc_ka TEXT, desc_en TEXT,
    price_tetri INTEGER NOT NULL, photo TEXT, slots TEXT NOT NULL DEFAULT '[]', active INTEGER NOT NULL DEFAULT 1, sort INTEGER NOT NULL DEFAULT 50, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
  try { await D.run(`ALTER TABLE combos ADD COLUMN grp TEXT NOT NULL DEFAULT 'combo'`); } catch (e) {}
  await seedPartySets(env);
  await D.run(`CREATE TABLE IF NOT EXISTS branches (id TEXT PRIMARY KEY, name_ru TEXT NOT NULL, name_ka TEXT, name_en TEXT, address TEXT, phone TEXT, lat REAL, lng REAL, sort INTEGER NOT NULL DEFAULT 50)`);
  const v = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (!v || Number(v.value) < 2) {
    const st = [
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('pizza', 1, 'პიცა', 'Pizza', 'Пицца') ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('drinks', 9, 'სასმელები', 'Drinks', 'Напитки') ON CONFLICT(id) DO NOTHING`),
      D.stmt(`UPDATE channels SET commission_bp = 2124 WHERE id = 'wolt' AND commission_bp = 3000`),
      D.stmt(`UPDATE channels SET commission_bp = 2950 WHERE id = 'glovo' AND commission_bp = 3000`)];
    CATALOG_V2.forEach((p, i) => {
      st.push(D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, desc_ru, size, photo, sort) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, name_ka = excluded.name_ka, name_en = excluded.name_en, name_ru = excluded.name_ru,
          desc_ru = COALESCE(products.desc_ru, excluded.desc_ru), size = excluded.size, photo = COALESCE(products.photo, excluded.photo), sort = excluded.sort`,
        p.id, p.cat, p.ka, p.en, p.ru, p.desc || null, p.size, p.photo, i + 1));
      for (const [pl, v] of [['base', p.base], ['wolt', p.agg], ['glovo', p.agg], ['bolt', p.agg]])
        st.push(D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri', p.id, pl, Math.round(v * 100)));
    });
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '2') ON CONFLICT(key) DO UPDATE SET value = '2'`));
    await D.batch(st);
  }
  const v3 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v3.value) < 3) {
    await D.batch([
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru, soon) VALUES ('sushi', 5, 'სუში და როლები', 'Sushi & rolls', 'Суши и роллы', 1) ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru, age18) VALUES ('beer', 10, 'ლუდი', 'Beer', 'Пиво', 1) ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT INTO branches (id, name_ru, name_ka, name_en, address, phone, lat, lng, sort) VALUES ('main', 'Batumi Mall', 'Batumi Mall', 'Batumi Mall', 'ул. Зураба Горгиладзе, 88', '+995514888800', 41.64318, 41.61974, 1) ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '3') ON CONFLICT(key) DO UPDATE SET value = '3'`)]);
  }
  const v4 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v4.value) < 4) {
    // Реальные напитки, пиво и вино из приложения Pizza Room (ноябрь 2026). Цены Wolt/Glovo ≈ +30%, их можно поправить в админке.
    const N = [
      ['drinks', 'cola', 'კოკა-კოლა', 'Coca-Cola', 'Coca-Cola', '0,33 л', 3, 4, '/img/drink-cola-600.webp', 1],
      ['drinks', 'zero', 'კოკა-კოლა ზერო', 'Coca-Cola Zero', 'Coca-Cola Zero', '0,33 л', 3, 4, '/img/drink-zero-600.webp', 2],
      ['drinks', 'sprite', 'სპრაიტი', 'Sprite', 'Sprite', '0,33 л', 3, 4, '/img/drink-sprite-600.webp', 3],
      ['drinks', 'fanta', 'ფანტა', 'Fanta', 'Fanta', '0,33 л', 3, 4, '/img/drink-fanta-600.webp', 4],
      ['drinks', 'juice', 'ალუბლის წვენი', 'Cherry juice', 'Сок вишнёвый', '0,95 л', 8, 10.5, '/img/drink-juice-cherry-600.webp', 5],
      ['drinks', 'juice_orange', 'ფორთოხლის წვენი', 'Orange juice', 'Сок апельсиновый', '0,95 л', 8, 10.5, '/img/drink-juice-orange-600.webp', 6],
      ['drinks', 'juice_apple', 'ვაშლის წვენი', 'Apple juice', 'Сок яблочный', '0,95 л', 7.5, 10, '/img/drink-juice-apple-600.webp', 7],
      ['drinks', 'bakhmaro', 'ბახმარო, მთის წყალი', 'Bakhmaro mountain water', 'Вода Бахмаро', '0,5 л', 2, 2.5, '/img/drink-bakhmaro-600.webp', 8],
      ['beer', 'argo', 'არგო', 'Argo', 'Арго', '0,5 л', 4.5, 6, '/img/beer-argo-600.webp', 1],
      ['beer', 'heineken', 'ჰაინეკენი', 'Heineken', 'Heineken', '0,33 л', 4.5, 6, '/img/beer-heineken-600.webp', 2],
      ['wine', 'krakhuna', 'კრახუნა', 'Krakhuna', 'Крахуна', '0,75 л', 31, 40.5, '/img/wine-krakhuna-600.webp', 1],
      ['wine', 'khikhvi', 'ხიხვი', 'Khikhvi', 'Хихви', '0,75 л', 31, 40.5, '/img/wine-khikhvi-600.webp', 2]];
    const st = [
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('drinks', 9, 'სასმელები', 'Drinks', 'Напитки') ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru, age18) VALUES ('wine', 11, 'ღვინო', 'Wine', 'Вино', 1) ON CONFLICT(id) DO NOTHING`),
      D.stmt(`UPDATE products SET active = 0 WHERE id IN ('water', 'borjomi')`)];
    for (const [cat, id, ka, en, ru, size, base, agg, photo, sort] of N) {
      st.push(D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, size, photo, sort, active) VALUES (?,?,?,?,?,?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET category_id = excluded.category_id, name_ka = excluded.name_ka, name_en = excluded.name_en, name_ru = excluded.name_ru,
          size = excluded.size, photo = excluded.photo, sort = excluded.sort, active = 1`, id, cat, ka, en, ru, size, photo, 100 + sort));
      for (const [pl, val] of [['base', base], ['wolt', agg], ['glovo', agg], ['bolt', agg]])
        st.push(D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri', id, pl, Math.round(val * 100)));
    }
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '4') ON CONFLICT(key) DO UPDATE SET value = '4'`));
    await D.batch(st);
  }
  const v5 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v5.value) < 5) {
    // Настоящие фото пицц Pizza Room (у чоризо пока фото пепперони)
    const st = [];
    for (const id of ['five', 'chbbq', 'bbq', 'burger', 'carb', 'marg', 'salmon', 'pepgrill', 'diablo', 'pep', 'premium', 'ranch', 'hawaii'])
      st.push(D.stmt('UPDATE products SET photo = ? WHERE id = ?', `/img/pizza-${id}-600.webp`, id));
    st.push(D.stmt(`UPDATE products SET photo = '/img/pizza-pep-600.webp' WHERE id = 'chorizo'`));
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '5') ON CONFLICT(key) DO UPDATE SET value = '5'`));
    await D.batch(st);
  }
  const v6 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v6.value) < 6) {
    // Описания пицц на грузинском и английском (раньше на KA/EN показывался русский текст), названия как в приложении
    const T = {
      carb: ['ნაღების სოუსი, ბეკონი, მოცარელა', 'Cream sauce, bacon, mozzarella'],
      pep: ['ტომატის სოუსი, მოცარელა, პეპერონი', 'Tomato sauce, mozzarella, pepperoni'],
      pepgrill: ['პეპერონი, გრილზე შემწვარი ბოსტნეული, მოცარელა', 'Pepperoni, grilled vegetables, mozzarella'],
      chorizo: ['ესპანური ჩორიზო, მოცარელა', 'Spanish chorizo, mozzarella'],
      diablo: ['პეპერონი, ჰალაპენიო, მოცარელა', 'Pepperoni, jalapeño, mozzarella'],
      marg: ['ტომატის სოუსი, მოცარელა, პიტნა', 'Tomato sauce, mozzarella, basil'],
      hawaii: ['ლორი, ანანასი, მოცარელა', 'Ham, pineapple, mozzarella'],
      bbq: ['ბარბექიუს სოუსი, სოსისები, ხახვი, მოცარელა', 'BBQ sauce, sausages, onion, mozzarella'],
      chbbq: ['ბარბექიუს სოუსი, ქათამი, ხახვი, მოცარელა', 'BBQ sauce, chicken, onion, mozzarella'],
      ranch: ['რანჩის სოუსი, ქათამი, მოცარელა', 'Ranch sauce, chicken, mozzarella'],
      five: ['ხუთი სახის ყველი ნაღების საფუძველზე', 'Five cheeses on a cream base'],
      premium: ['ფირმის საუკეთესო პიცა', 'Our signature pizza'],
      salmon: ['ორაგული, ნაღების ყველი, მოცარელა', 'Salmon, cream cheese, mozzarella'],
      burger: ['საქონლის ფარში, ბურგერის სოუსი, მწნილი, მოცარელა', 'Ground beef, burger sauce, pickles, mozzarella']};
    const st = Object.entries(T).map(([id, [ka, en]]) => D.stmt('UPDATE products SET desc_ka = COALESCE(desc_ka, ?), desc_en = COALESCE(desc_en, ?) WHERE id = ?', ka, en, id));
    st.push(D.stmt(`UPDATE products SET name_ka = 'პეპერონი ჰალაპენიო', name_ru = 'Пепперони халапеньо', name_en = 'Pepperoni jalapeño' WHERE id = 'diablo' AND name_ka = 'პეპერონი ჯალაპენო/დიაბლო'`));
    for (const [id, ka] of [['juice', 'ალუბლის წვენი'], ['juice_orange', 'ფორთოხლის წვენი'], ['juice_apple', 'ვაშლის წვენი'], ['bakhmaro', 'ბახმარო, მთის წყალი']])
      st.push(D.stmt('UPDATE products SET name_ka = ? WHERE id = ?', ka, id));
    st.push(D.stmt(`UPDATE products SET name_ka = 'პრემიუმი' WHERE id = 'premium' AND name_ka = 'პიცა პრემიუმი'`));
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '6') ON CONFLICT(key) DO UPDATE SET value = '6'`));
    await D.batch(st);
  }
  const v7 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v7.value) < 7) {
    const PZ = { ka: 'პიცა', en: 'Pizza', ru: 'Пицца', cat: 'pizza', extra: { carb: 300, burger: 300, premium: 500, salmon: 500 } };
    const CAN = { ka: 'სასმელი 0,33', en: 'Drink 0.33', ru: 'Напиток 0,33', ids: ['cola', 'zero', 'sprite', 'fanta'], extra: {} };
    const JU = { ka: 'წვენი 0,95', en: 'Juice 0.95', ru: 'Сок 0,95', ids: ['juice', 'juice_orange', 'juice_apple'], extra: {} };
    const BR = { ka: 'ლუდი', en: 'Beer', ru: 'Пиво', ids: ['argo', 'heineken'], extra: {} };
    const C = [
      ['lunch', 'Ланч', 'ლანჩი', 'Lunch', 'Любая пицца + напиток 0,33', 'ნებისმიერი პიცა + სასმელი 0,33', 'Any pizza + a 0.33 drink', 2600, [PZ, CAN], 1],
      ['duo', 'На двоих', 'ორისთვის', 'For two', '2 пиццы + 2 напитка 0,33', '2 პიცა + 2 სასმელი 0,33', '2 pizzas + 2 drinks 0.33', 5200, [PZ, PZ, CAN, CAN], 2],
      ['party', 'Компания', 'მეგობრებისთვის', 'Party', '3 пиццы + сок 0,95 л', '3 პიცა + წვენი 0,95 ლ', '3 pizzas + 0.95 L juice', 7600, [PZ, PZ, PZ, JU], 3],
      ['evening', 'Вечер 18+', 'საღამო 18+', 'Evening 18+', 'Пицца + 2 пива', 'პიცა + 2 ლუდი', 'Pizza + 2 beers', 3200, [PZ, BR, BR], 4]];
    const st = C.map(([id, ru, ka, en, dru, dka, den, price, slots, sort]) => D.stmt(`INSERT INTO combos (id, name_ru, name_ka, name_en, desc_ru, desc_ka, desc_en, price_tetri, photo, slots, sort) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
      id, ru, ka, en, dru, dka, den, price, `/img/combo-${id}-600.webp`, JSON.stringify(slots), sort));
    st.push(D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('pizza', 1, 'პიცა', 'Pizza', 'Пицца') ON CONFLICT(id) DO NOTHING`));
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '7') ON CONFLICT(key) DO UPDATE SET value = '7'`));
    await D.batch(st);
  }
  const v8 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v8.value) < 8) {
    if (!(await D.one('SELECT COUNT(*) AS n FROM people')).n) {
      // [имя, должность, оклад ₾ на руки (0 — уточнить), доля в 1% от выручки, владелец]
      const P = [['Гиорги Катамадзе', 'Директор, совладелец', 0, 0, 1], ['Анна Селиванова', 'Совладелец', 0, 0, 1],
        ['Ия', 'Повар', 1400, 1, 0], ['Нино', 'Повар', 1400, 1, 0], ['Теона', 'Повар', 1400, 1, 0], ['Тамила', 'Повар', 1400, 1, 0], ['Инга', 'Повар', 1400, 1, 0],
        ['Лали', 'Кассир', 1400, 1, 0], ['Миранда', 'Кассир', 1400, 1, 0], ['Теона (уборщица)', 'Уборщица', 900, 0, 0], ['Нани', 'Уборщица', 900, 0, 0],
        ['Линда', 'Администратор', 0, 0, 0], ['Ираклий', 'Менеджер (инкассация)', 0, 0, 0], ['Бухгалтер', 'Бухгалтер', 0, 0, 0]];
      await D.batch(P.map(([n, pos, amt, pool, own]) => D.stmt('INSERT INTO people (name, position, pay_type, pay_amount_tetri, pay_is_net, pension, share_pool, owner) VALUES (?,?,?,?,1,1,?,?)', n, pos, 'month', amt * 100, pool, own)));
    }
    await D.batch([D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '8') ON CONFLICT(key) DO UPDATE SET value = '8'`)]);
  }
  const v9 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v9.value) < 9) {
    // ингредиенты из списка заведения (ноябрь 2026): название «по-грузински · по-русски»
    const ING = [["sesame", "სეზამი", "Кунжут", "g"], ["champ", "შამპინიონი", "Шампиньоны", "g"], ["tomato", "პომიდორი", "Помидоры", "g"], ["onion_red", "ხახვი წითელი", "Лук красный", "g"], ["rucola", "რუკოლა [არუგულა]", "Руккола", "g"], ["dill", "უკროპი [კამა]", "Укроп", "g"], ["oregano", "ორეგანო", "Орегано", "g"], ["pepper_blk", "შავი წიწაკა", "Перец чёрный", "g"], ["ketchup", "კეტჩუპი", "Кетчуп", "g"], ["pickles", "კიტრის მწნილი", "Огурцы маринованные", "g"], ["pineapple", "ანანასი [კონსერვი]", "Ананас консервированный", "g"], ["olive_oil", "ზეითუნის ზეთი", "Масло оливковое", "ml"], ["jalapeno", "ჯალაპენო", "Халапеньо", "g"], ["tomato_can", "პომიდორის კონსერვი", "Томаты консервированные", "g"], ["flour", "ფქვილი", "Мука", "g"], ["yeast", "დროჟი", "Дрожжи", "g"], ["salt", "მარილი", "Соль", "g"], ["sugar", "შაქარი", "Сахар", "g"], ["milk", "რძე", "Молоко", "ml"], ["cream_raw", "ნაღები", "Сливки", "ml"], ["parmesan", "ყველი პარმეზანი", "Сыр пармезан", "g"], ["cheddar", "ყველი ჩედარი", "Сыр чеддер", "g"], ["dorblu", "ყველი დორბლუ", "Сыр дорблю", "g"], ["feta", "ყველი ფეტა", "Сыр фета", "g"], ["mascarpone", "ყველი მასკარპონე", "Сыр маскарпоне", "g"], ["salmon_f", "ორაგული", "Лосось", "g"], ["beef_mince", "საქონლის ფარში", "Фарш говяжий", "g"], ["ham_turkey", "ლორი [ინდაურის]", "Ветчина [индейка]", "g"], ["bacon", "ბეკონი", "Бекон", "g"], ["salami", "ძეხვი სალიამი მილანო", "Салями Милано", "g"], ["chorizo", "ძეხვი ჩორიზო", "Колбаса чоризо", "g"], ["sauce_bbq", "ბარბექიუს სოუსი", "Соус барбекю", "g"], ["sauce_garlic", "ნივრის სოუსი", "Соус чесночный", "g"], ["sauce_grill", "გრილის სოუსი", "Соус гриль", "g"], ["box", "ყუთი პიცის", "Коробка для пиццы", "pcs"]];
    const REN = [["mozz", "Моцарелла", "ყველი მოცარელა · Сыр моцарелла"], ["basil", "Мята", "პიტნა · Мята"], ["pepp", "Пепперони", "ძეხვი პეპერონი · Пепперони"], ["chick", "Курица", "ქათმის ფილე · Куриное филе"], ["dough", "Тесто", "ცომი [საკუთარი] · Тесто"], ["sauce", "Томатный соус", "ტომატის სოუსი [საკუთარი] · Томатный соус"], ["cream", "Сливочная основа", "ნაღების საფუძველი [საკუთარი] · Сливочная основа"]];
    const st = ING.map(([id, ka, ru, u]) => D.stmt('INSERT OR IGNORE INTO ingredients (id, name, unit, cost_per_1000_tetri, min_stock) VALUES (?,?,?,0,0)', id, ka + ' · ' + ru, u));
    for (const [id, old, nm] of REN) st.push(D.stmt('UPDATE ingredients SET name = ? WHERE id = ? AND name = ?', nm, id, old));
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '9') ON CONFLICT(key) DO UPDATE SET value = '9'`));
    await D.batch(st);
  }
  const v10 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v10.value) < 10) {
    // томатный соус для пиццы закупается литрами, в рецептах — граммы. 1 л ≈ 1000 г (уточняется в админке взвешиванием)
    await D.batch([D.stmt(`UPDATE ingredients SET buy_units = '[{"n":"л","q":1000}]' WHERE id = 'sauce' AND (buy_units IS NULL OR buy_units = '[]')`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '10') ON CONFLICT(key) DO UPDATE SET value = '10'`)]);
  }
  const v11 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v11.value) < 11) {
    // Напитки и упаковка из списка заведения (12.11.2026). Новые позиции добавлены скрытыми и без цены: цену ставит владелец, потом включает «Показывать».
    const B = [["cola", "კოკა-კოლა 0,33 ლ", "Coca-Cola 0,33 л", null], ["fanta", "ფანტა 0,33 ლ", "Fanta 0,33 л", null], ["sprite", "სპრაიტი 0,33 ლ", "Sprite 0,33 л", null], ["bakhmaro", "მთის წყალი 0,5 ლ", "Вода горная 0,5 л", null], ["heineken", "ლუდი ჰაინეკენი, მინის ბოთლი 0,33 ლ", "Пиво Heineken, стекло 0,33 л", null], ["icetea_peach", "ცივი ჩაი ატამი 0,5 ლ", "Холодный чай персик 0,5 л", ["drinks", "ცივი ჩაი ატამი", "Iced tea peach", "Холодный чай персик", "0,5 л", 20]], ["icetea_lemon", "ცივი ჩაი ლიმონი 0,5 ლ", "Холодный чай лимон 0,5 л", ["drinks", "ცივი ჩაი ლიმონი", "Iced tea lemon", "Холодный чай лимон", "0,5 л", 21]], ["icetea_mango", "ცივი ჩაი მანგო-ანანასი 0,5 ლ", "Холодный чай манго-ананас 0,5 л", ["drinks", "ცივი ჩაი მანგო-ანანასი", "Iced tea mango-pineapple", "Холодный чай манго-ананас", "0,5 л", 22]], ["icetea_berry", "ცივი ჩაი ტყის კენკრა 0,5 ლ", "Холодный чай лесные ягоды 0,5 л", ["drinks", "ცივი ჩაი ტყის კენკრა", "Iced tea forest berries", "Холодный чай лесные ягоды", "0,5 л", 23]], ["cappy_apple", "კაპი ვაშლი 0,5 ლ", "Cappy яблоко 0,5 л", ["drinks", "კაპი ვაშლი", "Cappy apple", "Cappy яблоко", "0,5 л", 30]], ["cappy_cherry", "კაპი ალუბალი 0,5 ლ", "Cappy вишня 0,5 л", ["drinks", "კაპი ალუბალი", "Cappy cherry", "Cappy вишня", "0,5 л", 31]], ["cappy_orange", "კაპი ფორთოხალი 0,5 ლ", "Cappy апельсин 0,5 л", ["drinks", "კაპი ფორთოხალი", "Cappy orange", "Cappy апельсин", "0,5 л", 32]], ["cappy_berry", "კაპი ტყის კენკრა 0,5 ლ", "Cappy лесные ягоды 0,5 л", ["drinks", "კაპი ტყის კენკრა", "Cappy forest berries", "Cappy лесные ягоды", "0,5 л", 33]], ["cappy_peach", "კაპი ატამი 0,5 ლ", "Cappy персик 0,5 л", ["drinks", "კაპი ატამი", "Cappy peach", "Cappy персик", "0,5 л", 34]], ["cappy_grapefruit", "კაპი გრეიფრუტი პალპი 0,5 ლ", "Cappy грейпфрут с мякотью 0,5 л", ["drinks", "კაპი გრეიფრუტი პალპი", "Cappy grapefruit pulpy", "Cappy грейпфрут с мякотью", "0,5 л", 35]], ["limon_fresh", "ლაიმონ ფრეშ 0,33 ლ", "Laimon Fresh 0,33 л", ["drinks", "ლაიმონ ფრეშ", "Laimon Fresh", "Laimon Fresh", "0,33 л", 40]], ["burakhi", "ბურახი 0,5 ლ", "Бурахи 0,5 л", ["drinks", "ბურახი", "Burakhi", "Бурахи", "0,5 л", 41]], ["pepsi", "პეპსი 0,33 ლ", "Pepsi 0,33 л", ["drinks", "პეპსი", "Pepsi", "Pepsi", "0,33 л", 5]], ["corona", "ლუდი კორონა 0,33 ლ", "Пиво Corona 0,33 л", ["beer", "კორონა", "Corona", "Corona", "0,33 л", 3]], ["staropramen", "ლუდი სტაროპრამენი 0,5 ლ ქილა", "Пиво Staropramen 0,5 л банка", ["beer", "სტაროპრამენი", "Staropramen", "Staropramen", "0,5 л", 4]], ["estrella", "ლუდი ESTRELLA DAMM", "Пиво Estrella Damm", ["beer", "ესტრელა დამი", "Estrella Damm", "Estrella Damm", "", 5]], ["lowenbrau", "ლუდი ლოვენბრაუ 0,5 ლ ქილა", "Пиво Löwenbräu 0,5 л банка", ["beer", "ლოვენბრაუ", "Löwenbräu", "Löwenbräu", "0,5 л", 6]]];
    const C = [["espresso", "ესპრესო", "Espresso", "Эспрессо", "cup_esp", 1], ["americano", "ამერიკანო", "Americano", "Американо", "cup_capp", 2], ["cappuccino", "კაპუჩინო", "Cappuccino", "Капучино", "cup_capp", 3], ["latte", "ლატე", "Latte", "Латте", "cup_capp", 4], ["tea_black", "ჩაი შავი", "Black tea", "Чай чёрный", "cup_capp", 5], ["tea_green", "ჩაი მწვანე", "Green tea", "Чай зелёный", "cup_capp", 6], ["tea_berry", "ჩაი კენკრით", "Tea with berries", "Чай с ягодами", "cup_capp", 7]];
    const st = [D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('coffee', 12, 'ყავა და ჩაი', 'Coffee & tea', 'Кофе и чай') ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('cup_capp', 'კაპუჩინოს ჭიქა · Стакан для капучино', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('cup_esp', 'ესპრესოს ჭიქა · Стакан для эспрессо', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('box', 'ყუთი პიცის · Коробка для пиццы', 'pcs')`),
      D.stmt(`UPDATE products SET pack_ing = 'box', pack_mode = 'away' WHERE category_id = 'pizza' AND pack_ing IS NULL`)];
    for (const [pid, ka, ru, np] of B) {
      if (np) { const [cat, nka, nen, nru, size, sort] = np;
        st.push(D.stmt('INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, size, sort, active) VALUES (?,?,?,?,?,?,?,0)', pid, cat, nka, nen, nru, size || null, 100 + sort)); }
      st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?,?,'pcs')`, 'st_' + pid, ka + ' · ' + ru));
      st.push(D.stmt('INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, 1 WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)', pid, 'st_' + pid, pid));
    }
    for (const [pid, ka, en, ru, cup, sort] of C) st.push(D.stmt(`INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, sort, active, pack_ing, pack_mode) VALUES (?, 'coffee', ?,?,?,?,0,?, 'always')`, pid, ka, en, ru, sort, cup));
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '11') ON CONFLICT(key) DO UPDATE SET value = '11'`));
    await D.batch(st);
  }
  const v12 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v12.value) < 12) {
    // 12.11.2026: всё в бумажных стаканах (и в зале); эспрессо — малый стакан, остальное — большой. Позиции старого приложения, которых нет в списке заведения, скрыты.
    const st = [D.stmt(`UPDATE ingredients SET name = 'ესპრესოს ქაღალდის ჭიქა (პატარა) · Бумажный стакан малый (эспрессо)' WHERE id = 'cup_esp'`),
      D.stmt(`UPDATE ingredients SET name = 'ქაღალდის ჭიქა (დიდი) · Бумажный стакан большой (капучино, американо, латте, чай)' WHERE id = 'cup_capp'`),
      D.stmt(`UPDATE products SET pack_mode = 'always' WHERE pack_ing IN ('cup_esp', 'cup_capp')`),
      D.stmt(`UPDATE products SET pack_ing = 'cup_capp' WHERE id IN ('americano', 'cappuccino', 'latte', 'tea_black', 'tea_green', 'tea_berry')`),
      D.stmt(`UPDATE products SET pack_ing = 'cup_esp' WHERE id = 'espresso'`),
      D.stmt(`UPDATE products SET active = 0 WHERE id IN ('zero', 'juice', 'juice_orange', 'juice_apple', 'argo', 'krakhuna', 'khikhvi')`)];
    const CAN = ['cola', 'sprite', 'fanta', 'pepsi']; const BEER = ['heineken', 'corona', 'staropramen', 'estrella', 'lowenbrau'];
    const can = { ka: 'სასმელი 0,33', en: 'Drink 0.33', ru: 'Напиток 0,33', ids: CAN, extra: {} };
    for (const c of await D.all('SELECT id, slots FROM combos')) {
      let sl = JSON.parse(c.slots || '[]'); const was = JSON.stringify(sl); const party = sl.some((x) => (x.ids || []).includes('juice'));
      sl = sl.flatMap((x) => {
        const ids = x.ids || [];
        if (ids.includes('juice')) return [can, can];
        if (ids.includes('cola') || ids.includes('zero')) return [Object.assign({}, x, { ids: CAN })];
        if (ids.includes('argo')) return [Object.assign({}, x, { ids: BEER })];
        return [x];
      });
      if (JSON.stringify(sl) === was) continue;
      st.push(D.stmt('UPDATE combos SET slots = ? WHERE id = ?', JSON.stringify(sl), c.id));
      if (party) st.push(D.stmt(`UPDATE combos SET desc_ru = '3 пиццы + 2 напитка 0,33', desc_ka = '3 პიცა + 2 სასმელი 0,33', desc_en = '3 pizzas + 2 drinks 0.33' WHERE id = ?`, c.id));
    }
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '12') ON CONFLICT(key) DO UPDATE SET value = '12'`));
    await D.batch(st);
  }
  const v13 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v13.value) < 13) {
    // Калькуляция пицц заведения (12.11.2026). Тесто — 1 шт на пиццу (заготовка из муки, молока…), курица для «Ранча» — маринованная (заготовка). Коробка — на каждую пиццу.
    const R = {"pep": [["sauce", 70], ["mozz", 170], ["pepp", 60], ["dough", 1]], "pepgrill": [["sauce", 70], ["mozz", 140], ["pepp", 60], ["sauce_bbq", 30], ["dough", 1]], "chorizo": [["sauce", 70], ["mozz", 140], ["chorizo", 80], ["dough", 1]], "diablo": [["sauce", 70], ["mozz", 140], ["pepp", 60], ["jalapeno", 30], ["dough", 1]], "marg": [["sauce", 70], ["mozz", 270], ["tomato", 70], ["basil", 5], ["dough", 1]], "hawaii": [["sauce", 70], ["mozz", 140], ["ham_turkey", 70], ["pineapple", 80], ["dough", 1]], "carb": [["cream_raw", 60], ["mozz", 140], ["parmesan", 15], ["bacon", 60], ["champ", 60], ["dough", 1]], "bbq": [["sauce", 70], ["mozz", 140], ["bacon", 70], ["onion_red", 12], ["tomato", 70], ["sauce_bbq", 60], ["dough", 1]], "chbbq": [["sauce", 70], ["mozz", 140], ["onion_red", 12], ["tomato", 70], ["chick", 190], ["sauce_bbq", 60], ["dough", 1]], "ranch": [["sauce_garlic", 100], ["mozz", 140], ["tomato", 70], ["onion_red", 12], ["chick_mar", 190], ["dough", 1]], "burger": [["sauce", 70], ["mozz", 105], ["beef_mince", 100], ["sauce_grill", 50], ["onion_red", 40], ["pickles", 50], ["cheddar", 80], ["sesame", 3], ["dough", 1]], "premium": [["sauce", 70], ["mozz", 140], ["salami", 80], ["pepp", 30], ["ham_turkey", 30], ["bacon", 30], ["rucola", 5], ["dough", 1]], "salmon": [["sauce", 70], ["mozz", 165], ["mascarpone", 60], ["salmon_f", 100], ["dill", 5], ["dough", 1]], "five": [["sauce_garlic", 70], ["mozz", 165], ["parmesan", 15], ["dorblu", 15], ["feta", 40], ["cheddar", 10], ["dough", 1]]};
    const PARTS = {"dough": [["flour", 160000], ["milk", 17000], ["sugar", 1000], ["salt", 2000], ["olive_oil", 4000], ["yeast", 100]], "chick_mar": [["chick", 1000], ["ketchup_hot", 75], ["sauce", 37], ["salt", 1], ["pepper_blk", 1]]};
    const st = [D.stmt(`UPDATE ingredients SET unit = 'pcs', name = 'ცომი (საკუთარი) · Тесто (своё), 1 шт на пиццу' WHERE id = 'dough'`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('ketchup_hot', 'კეტჩუპი ცხარე · Кетчуп острый', 'g')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('chick_mar', 'ქათმის ფილე დამარინადებული (საკუთარი) · Курица маринованная (своя)', 'g')`),
      D.stmt(`UPDATE ingredients SET name = 'პიცის სოუსი · Соус для пиццы' WHERE id = 'sauce' AND name LIKE 'ტომატის სოუსი%'`),
      D.stmt(`UPDATE products SET pack_ing = 'box', pack_mode = 'always' WHERE category_id = 'pizza'`)];
    for (const [pid, lines] of Object.entries(R)) {
      st.push(D.stmt('DELETE FROM recipes WHERE product_id = ?', pid));
      for (const [ing, q] of lines) st.push(D.stmt('INSERT OR REPLACE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?) AND EXISTS (SELECT 1 FROM ingredients WHERE id = ?)', pid, ing, q, pid, ing));
    }
    for (const [par, lines] of Object.entries(PARTS)) {
      st.push(D.stmt('DELETE FROM ingredient_parts WHERE parent_id = ?', par));
      for (const [c, q] of lines) st.push(D.stmt('INSERT OR REPLACE INTO ingredient_parts (parent_id, child_id, qty_per_1000) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM ingredients WHERE id = ?)', par, c, q, c));
    }
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '13') ON CONFLICT(key) DO UPDATE SET value = '13'`));
    await D.batch(st); await refreshComposite(env);
  }
  const v14 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v14.value) < 14) {
    // 12.11.2026: «Курица барбекю» — тоже маринованная курица. Соус для пиццы — заготовка: на 1 кг покупного томатного соуса + сахар 50, соль 4, орегано 2, масло 4.
    await D.batch([
      D.stmt(`UPDATE recipes SET ingredient_id = 'chick_mar' WHERE product_id = 'chbbq' AND ingredient_id = 'chick'`),
      D.stmt(`UPDATE ingredients SET name = 'პომიდვრის სოუსი (ნაყიდი) · Томатный соус покупной', buy_units = CASE WHEN buy_units IS NULL OR buy_units = '[]' THEN (SELECT buy_units FROM ingredients WHERE id = 'sauce') ELSE buy_units END WHERE id = 'tomato_can'`),
      D.stmt(`UPDATE ingredients SET name = 'პიცის სოუსი (საკუთარი) · Соус для пиццы (свой)', buy_units = '[]' WHERE id = 'sauce'`),
      D.stmt(`DELETE FROM ingredient_parts WHERE parent_id = 'sauce'`),
      ...[['tomato_can', 1000], ['sugar', 50], ['salt', 4], ['oregano', 2], ['olive_oil', 4]].map(([c, q]) => D.stmt('INSERT OR REPLACE INTO ingredient_parts (parent_id, child_id, qty_per_1000) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM ingredients WHERE id = ?) AND EXISTS (SELECT 1 FROM ingredients WHERE id = ?)', 'sauce', c, q, c, 'sauce')),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '14') ON CONFLICT(key) DO UPDATE SET value = '14'`)]);
    await refreshComposite(env);
  }
  const v15 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v15.value) < 15) {
    // фото кофе и чая: бумажные стаканы с логотипом Pizza Room
    const PH = { espresso: 'coffee-espresso', americano: 'coffee-americano', cappuccino: 'coffee-cappuccino', latte: 'coffee-latte', tea_black: 'tea-black', tea_green: 'tea-green', tea_berry: 'tea-berry' };
    await D.batch([...Object.entries(PH).map(([id, f]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ? AND (photo IS NULL OR photo = '')`, '/img/' + f + '-600.webp', id)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '15') ON CONFLICT(key) DO UPDATE SET value = '15'`)]);
  }
  const v16 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v16.value) < 16) {
    // должности на двух языках, чтобы в грузинской админке было понятно
    const T = [['Директор, совладелец', 'დირექტორი, თანამფლობელი'], ['Совладелец', 'თანამფლობელი'], ['Администратор', 'ადმინისტრატორი'], ['Менеджер (инкассация)', 'მენეჯერი (ინკასაცია)'],
      ['Бухгалтер', 'ბუღალტერი'], ['Повар', 'მზარეული'], ['Кассир', 'მოლარე'], ['Уборщица', 'დამლაგებელი']];
    await D.batch([...T.map(([ru, ka]) => D.stmt('UPDATE people SET position = ? WHERE position = ?', ka + ' · ' + ru, ru)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '16') ON CONFLICT(key) DO UPDATE SET value = '16'`)]);
  }
  const v17 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v17.value) < 17) {
    // Цены заведения (12.11.2026): закупочные цены сырья и напитков → склад; цены продажи напитков, вина, кофе → меню (Wolt/Glovo — одна цена).
    const ING = {"sesame": 30, "champ": 9.5, "tomato": 5.5, "basil": 22, "onion_red": 3.5, "rucola": 22, "dill": 8, "oregano": 15, "pepper_blk": 30, "coffee": 91.8, "ketchup_hot": 6.67, "pickles": 9.39, "pineapple": 15.47, "olive_oil": 20, "jalapeno": 13.46, "tomato_can": 7.2, "flour": 2, "yeast": 16.67, "salt": 1.13, "sugar": 2.08, "milk": 3.85, "cream_raw": 18.03, "mozz": 17, "parmesan": 56.7, "cheddar": 24.2, "dorblu": 61, "feta": 20.48, "mascarpone": 36.58, "chick": 7.4, "salmon_f": 75, "ham_turkey": 31, "bacon": 45.33, "pepp": 51.17, "salami": 48.6, "chorizo": 49.8, "beef_mince": 30, "sauce_garlic": 11.54, "sauce_grill": 13.5, "sauce_bbq": 9.13};
    const PCS = {"box": 0.63, "tea_bag_black": 0.2, "tea_bag_green": 0.2, "tea_bag_berry": 0.25};
    const DR = [["icetea_peach", 1.83, 3.5, 4.7], ["icetea_lemon", 1.83, 3.5, 4.7], ["icetea_mango", 1.83, 3.5, 4.7], ["icetea_berry", 1.83, 3.5, 4.7], ["cola", 1.49, 3, 4], ["fanta", 1.49, 3, 4], ["sprite", 1.49, 3, 4], ["cappy_apple", 2.25, 4, 4.7], ["cappy_cherry", 2.25, 4, 4.7], ["cappy_orange", 2.25, 4, 4.7], ["cappy_berry", 1.83, 4, 4.7], ["bakhmaro", 0.44, 2, 2.7], ["limon_fresh", 1.9, 3.5, 4.5], ["cappy_peach", 2.25, 4, 4.7], ["cappy_grapefruit", 2.25, 4, 4.7], ["burakhi", 2.3, 4.5, 5.5], ["pepsi", 1.29, 3, 4], ["heineken", 3.8, 7, 8], ["corona", 3.8, 6, 8], ["staropramen", 4.01, 6, 8], ["estrella", 4, 7, 9], ["lowenbrau", 4.47, 6.5, 8], ["rkatsiteli", 24.15, 31, null], ["krakhuna", 24.15, 31, null], ["tsolikauri", 24.15, 31, null], ["khikhvi", 24.15, 31, null]];
    const CO = [["espresso", 3.5], ["americano", 5], ["cappuccino", 5], ["latte", 5], ["tea_black", 1.5], ["tea_green", 1.5], ["tea_berry", 1.5]];
    const st = [
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('coffee', 'ყავა მარცვლებში · Кофе в зёрнах', 'g')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('tea_bag_black', 'ჩაი შავი (პაკეტი) · Чай чёрный (пакетик)', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('tea_bag_green', 'ჩაი მწვანე (პაკეტი) · Чай зелёный (пакетик)', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('tea_bag_berry', 'ჩაი კენკრით (პაკეტი) · Чай с ягодами (пакетик)', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('cup_lid', 'კაპუჩინოს ჭიქის თავსახური · Крышка для стакана', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('bag_brand', 'ბრენდირებული პარკი · Фирменный пакет', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, size, sort, active) VALUES ('rkatsiteli', 'wine', 'რქაწითელი', 'Rkatsiteli', 'Ркацители', '0,75 л', 3, 0)`),
      D.stmt(`INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, size, sort, active) VALUES ('tsolikauri', 'wine', 'ცოლიკაური', 'Tsolikauri', 'Цоликаури', '0,75 л', 4, 0)`),
      D.stmt(`UPDATE categories SET active = 1 WHERE id = 'wine'`)];
    for (const [id, gel] of Object.entries(ING)) st.push(D.stmt('UPDATE ingredients SET cost_per_1000_tetri = ? WHERE id = ?', Math.round(gel * 100), id));
    for (const [id, gel] of Object.entries(PCS)) st.push(D.stmt('UPDATE ingredients SET cost_per_1000_tetri = ? WHERE id = ?', Math.round(gel * 100 * 1000), id));
    const WINE = { rkatsiteli: 'რქაწითელი 0,75 ლ · Ркацители 0,75 л', krakhuna: 'კრახუნა 0,75 ლ · Крахуна 0,75 л', tsolikauri: 'ცოლიკაური 0,75 ლ · Цоликаури 0,75 л', khikhvi: 'ხიხვი 0,75 ლ · Хихви 0,75 л' };
    for (const [pid, cost, base, plat] of DR) {
      if (WINE[pid]) st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?, ?, 'pcs')`, 'st_' + pid, WINE[pid]),
        D.stmt('INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, 1 WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)', pid, 'st_' + pid, pid));
      st.push(D.stmt('UPDATE ingredients SET cost_per_1000_tetri = ? WHERE id = ?', Math.round(cost * 100 * 1000), 'st_' + pid));
      st.push(D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) SELECT ?, 'base', ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`, pid, Math.round(base * 100), pid));
      for (const pl of ['wolt', 'glovo']) {
        if (plat) st.push(D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`, pid, pl, Math.round(plat * 100), pid));
        else st.push(D.stmt('DELETE FROM prices WHERE product_id = ? AND price_list = ?', pid, pl));
      }
      st.push(D.stmt('UPDATE products SET active = 1 WHERE id = ?', pid));
    }
    for (const [pid, base] of CO) {
      st.push(D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) SELECT ?, 'base', ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`, pid, Math.round(base * 100), pid));
      st.push(D.stmt('UPDATE products SET active = 1 WHERE id = ?', pid));
    }
    // рецепты кофе и чая (граммовку кофе уточнить у бариста): 8 г кофе; капучино +150 мл молока, латте +200 мл; чай — 1 пакетик; крышка на большой стакан
    const RC = { espresso: [['coffee', 8]], americano: [['coffee', 8], ['cup_lid', 1]], cappuccino: [['coffee', 8], ['milk', 150], ['cup_lid', 1]], latte: [['coffee', 8], ['milk', 200], ['cup_lid', 1]],
      tea_black: [['tea_bag_black', 1], ['cup_lid', 1]], tea_green: [['tea_bag_green', 1], ['cup_lid', 1]], tea_berry: [['tea_bag_berry', 1], ['cup_lid', 1]] };
    for (const [pid, lines] of Object.entries(RC)) {
      st.push(D.stmt('DELETE FROM recipes WHERE product_id = ? AND NOT EXISTS (SELECT 1 FROM recipes r2 WHERE r2.product_id = ? AND r2.ingredient_id NOT IN (\'coffee\', \'milk\', \'cup_lid\', \'tea_bag_black\', \'tea_bag_green\', \'tea_bag_berry\'))', pid, pid));
      for (const [ing, q] of lines) st.push(D.stmt('INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)', pid, ing, q, pid));
    }
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '17') ON CONFLICT(key) DO UPDATE SET value = '17'`));
    await D.batch(st); await refreshComposite(env);
  }
  const v18 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v18.value) < 18) {
    // бумажные стаканчики для кофе и чая — 0,15 ₾ за штуку (малый и большой)
    await D.batch([D.stmt(`UPDATE ingredients SET cost_per_1000_tetri = 15000 WHERE id IN ('cup_capp', 'cup_esp')`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '18') ON CONFLICT(key) DO UPDATE SET value = '18'`)]);
  }
  const v19 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v19.value) < 19) {
    // Ежемесячные расходы заведения (12.11.2026), кроме зарплат и закупки продуктов/напитков. НДС не отмечен — отметьте у тех, где есть счёт-фактура.
    const R = [["იჯარა · Аренда", "rent", 5500], ["კომუნალური · Коммунальные", "utilities", 3000], ["დასუფთავების ხარჯი: ხელსახოცები, ხსნარები, ტილო, საწმენდი საშუალებები · Уборка", "cleaning", 1000], ["სხვა: საჩუქრები თანამშრომლებს, რემონტი, ტაქსი · Прочее", "other", 500], ["თეფშები · Тарелки", "other", 200], ["ფინა პროგრამა · Программа FINA", "software", 150], ["მინის მწმენდავი · Мойщик стёкол", "cleaning", 70], ["ტელეფონი (საუბარი) · Телефон", "utilities", 60]];
    await D.batch([...R.map(([name, cat, gel]) => D.stmt('INSERT INTO recurring_expenses (name, category, amount_tetri, vat_included, day, active) SELECT ?, ?, ?, 0, 1, 1 WHERE NOT EXISTS (SELECT 1 FROM recurring_expenses WHERE name = ?)', name, cat, gel * 100, name)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '19') ON CONFLICT(key) DO UPDATE SET value = '19'`)]);
  }
  const v20 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v20.value) < 20) {
    // Калькуляция кофе заведения (12.11.2026): кофе 13 г на чашку; капучино +100 мл молока, латте +120 мл. Крышки в калькуляции нет — убрана.
    const RC = { espresso: [['coffee', 13]], americano: [['coffee', 13]], cappuccino: [['coffee', 13], ['milk', 100]], latte: [['coffee', 13], ['milk', 120]] };
    const st = [D.stmt(`DELETE FROM recipes WHERE ingredient_id = 'cup_lid' AND product_id IN ('espresso', 'americano', 'cappuccino', 'latte', 'tea_black', 'tea_green', 'tea_berry')`)];
    for (const [pid, lines] of Object.entries(RC)) {
      st.push(D.stmt(`DELETE FROM recipes WHERE product_id = ? AND ingredient_id IN ('coffee', 'milk')`, pid));
      for (const [ing, q] of lines) st.push(D.stmt('INSERT OR REPLACE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, ? WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)', pid, ing, q, pid));
    }
    st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '20') ON CONFLICT(key) DO UPDATE SET value = '20'`));
    await D.batch(st);
  }
  const v21 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v21.value) < 21) {
    // фото новых напитков, пива и вина (иллюстрации в стиле меню) — только где фото ещё нет
    const PH = {"cappy_berry": "/img/drink-cappy_berry-600.webp", "staropramen": "/img/beer-staropramen-600.webp", "cappy_apple": "/img/drink-cappy_apple-600.webp", "burakhi": "/img/drink-burakhi-600.webp", "icetea_mango": "/img/drink-icetea_mango-600.webp", "cappy_orange": "/img/drink-cappy_orange-600.webp", "lowenbrau": "/img/beer-lowenbrau-600.webp", "cappy_peach": "/img/drink-cappy_peach-600.webp", "cappy_grapefruit": "/img/drink-cappy_grapefruit-600.webp", "icetea_berry": "/img/drink-icetea_berry-600.webp", "limon_fresh": "/img/drink-limon_fresh-600.webp", "pepsi": "/img/drink-pepsi-600.webp", "rkatsiteli": "/img/wine-rkatsiteli-600.webp", "icetea_lemon": "/img/drink-icetea_lemon-600.webp", "corona": "/img/beer-corona-600.webp", "estrella": "/img/beer-estrella-600.webp", "tsolikauri": "/img/wine-tsolikauri-600.webp", "cappy_cherry": "/img/drink-cappy_cherry-600.webp", "icetea_peach": "/img/drink-icetea_peach-600.webp"};
    await D.batch([...Object.entries(PH).map(([id, ph]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ? AND (photo IS NULL OR photo = '')`, ph, id)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '21') ON CONFLICT(key) DO UPDATE SET value = '21'`)]);
  }
  const v22 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v22.value) < 22) {
    // холодный чай — Fuse Tea
    const N = [['icetea_peach', 'Fuse Tea ატამი', 'Fuse Tea peach', 'Fuse Tea персик'], ['icetea_lemon', 'Fuse Tea ლიმონი', 'Fuse Tea lemon', 'Fuse Tea лимон'],
      ['icetea_mango', 'Fuse Tea მანგო-ანანასი', 'Fuse Tea mango-pineapple', 'Fuse Tea манго-ананас'], ['icetea_berry', 'Fuse Tea ტყის კენკრა', 'Fuse Tea forest berries', 'Fuse Tea лесные ягоды']];
    await D.batch([...N.map(([id, ka, en, ru]) => D.stmt('UPDATE products SET name_ka = ?, name_en = ?, name_ru = ? WHERE id = ?', ka, en, ru, id)),
      ...N.map(([id, ka, , ru]) => D.stmt(`UPDATE ingredients SET name = ? WHERE id = ?`, ka + ' 0,5 ლ · ' + ru + ' 0,5 л', 'st_' + id)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '22') ON CONFLICT(key) DO UPDATE SET value = '22'`)]);
  }
  const v23 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v23.value) < 23) {
    // Cappy персик убран из продажи (12.11.2026)
    await D.batch([D.stmt(`UPDATE products SET active = 0 WHERE id = 'cappy_peach'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '23') ON CONFLICT(key) DO UPDATE SET value = '23'`)]);
  }
  const v24 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v24.value) < 24) {
    // вода, Боржоми и соки Sandora 0,95 снова в продаже (фото прислали 12.11.2026); склад — по бутылке/пачке
    const P = [['water', 'წყალი 0,5 ლ · Вода негазированная 0,5 л'], ['borjomi', 'ბორჯომი 0,5 ლ · Боржоми 0,5 л'], ['juice', 'Sandora ალუბალი 0,95 ლ · Сок Sandora вишнёвый 0,95 л'],
      ['juice_orange', 'Sandora ფორთოხალი 0,95 ლ · Сок Sandora апельсиновый 0,95 л'], ['juice_apple', 'Sandora ვაშლი 0,95 ლ · Сок Sandora яблочный 0,95 л']];
    const st = [];
    for (const [pid, nm] of P) st.push(D.stmt('UPDATE products SET active = 1 WHERE id = ? AND archived = 0 AND EXISTS (SELECT 1 FROM prices WHERE product_id = ? AND price_list = \'base\')', pid, pid),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?, ?, 'pcs')`, 'st_' + pid, nm),
      D.stmt('INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT ?, ?, 1 WHERE EXISTS (SELECT 1 FROM products WHERE id = ?)', pid, 'st_' + pid, pid));
    st.push(D.stmt(`UPDATE products SET name_ru = 'Сок Sandora вишнёвый', name_ka = 'Sandora ალუბლის წვენი', name_en = 'Sandora cherry juice' WHERE id = 'juice'`),
      D.stmt(`UPDATE products SET name_ru = 'Сок Sandora апельсиновый', name_ka = 'Sandora ფორთოხლის წვენი', name_en = 'Sandora orange juice' WHERE id = 'juice_orange'`),
      D.stmt(`UPDATE products SET name_ru = 'Сок Sandora яблочный', name_ka = 'Sandora ვაშლის წვენი', name_en = 'Sandora apple juice' WHERE id = 'juice_apple'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '24') ON CONFLICT(key) DO UPDATE SET value = '24'`));
    await D.batch(st);
  }
  const v25 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v25.value) < 25) {
    // зарплаты «чистыми»: 2% пенсии вычитается из оговорённой суммы (1400 → 1372 на руки), компания доплачивает 2%
    await D.batch([D.stmt(`UPDATE people SET pay_is_net = 2 WHERE pay_is_net = 1 AND owner = 0`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '25') ON CONFLICT(key) DO UPDATE SET value = '25'`)]);
  }
  const v26 = await D.one(`SELECT value FROM settings WHERE key = 'data_v'`);
  if (Number(v26.value) < 26) {
    // типичный срок хранения в холодильнике после поставки (дней) — владелец поправит в «Ингредиентах»
    const SH = { mozz: 10, cream_raw: 5, milk: 5, chick: 3, beef_mince: 2, salmon_f: 3, basil: 4, rucola: 4, dill: 5, tomato: 6, champ: 5, bacon: 10, ham_turkey: 7,
      pepp: 21, chorizo: 21, salami: 21, feta: 10, mascarpone: 7, dorblu: 14, cheddar: 21, parmesan: 30, onion_red: 14, jalapeno: 30, pickles: 30, pineapple: 30 };
    await D.batch([...Object.entries(SH).map(([k, v]) => D.stmt('UPDATE ingredients SET shelf_days = ? WHERE id = ? AND shelf_days = 0', v, k)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('data_v', '26') ON CONFLICT(key) DO UPDATE SET value = '26'`)]);
  }
  // фото новых комбо в общем стиле (пиццы + напитки на тёмном фоне), если владелец не поставил своё
  for (const [id, old] of [['spicy', '/img/pizza-diablo-600.webp'], ['coffee', '/img/pizza-marg-600.webp'], ['family', '/img/pizza-hawaii-600.webp']])
    await D.run('UPDATE combos SET photo = ? WHERE id = ? AND photo = ?', `/img/combo-${id}-600.webp`, id, old).catch(() => {});
  // Индексы — чтобы отчёты, касса и кухня работали быстро и через год, когда заказов будут десятки тысяч
  for (const [n, t, c] of [['ix_orders_created', 'orders', 'created_at'], ['ix_orders_status', 'orders', 'status'], ['ix_orders_shift', 'orders', 'shift_id'], ['ix_orders_channel', 'orders', 'channel, created_at'],
    ['ix_oi_order', 'order_items', 'order_id'], ['ix_oi_product', 'order_items', 'product_id'], ['ix_pay_order', 'payments', 'order_id'], ['ix_pay_shift', 'payments', 'shift_id'], ['ix_pay_created', 'payments', 'created_at'],
    ['ix_sm_ing', 'stock_moves', 'ingredient_id'], ['ix_sm_order', 'stock_moves', 'order_id'], ['ix_sm_created', 'stock_moves', 'created_at'], ['ix_audit_created', 'audit_log', 'created_at'], ['ix_audit_action', 'audit_log', 'action'],
    ['ix_login_created', 'login_attempts', 'created_at'], ['ix_login_ip', 'login_attempts', 'ip'], ['ix_sess_staff', 'sessions', 'staff_id'], ['ix_kp_order', 'kitchen_prints', 'order_id'], ['ix_stages_order', 'order_stages', 'order_id'],
    ['ix_cash_shift', 'cash_moves', 'shift_id'], ['ix_orders_phone', 'orders', 'customer_phone'], ['ix_ts_staff', 'timesheet', 'staff_id']])
    await D.run(`CREATE INDEX IF NOT EXISTS ${n} ON ${t}(${c})`).catch(() => {});
  { // 18.12.2026: Чоризо — 27 ₾ (зал / сайт / касса / меню); до пересчёта комбо, чтобы цены наборов считались от новой цены
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_27'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE prices SET price_tetri = 2700 WHERE product_id = 'chorizo' AND price_list = 'base'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_27', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('chorizo_27', e && e.message));
  }
  { // 23.12.2026: Чоризо — 26 ₾ (касса и сайт; Wolt/Glovo не меняем) — решение владельца
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_26'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE prices SET price_tetri = 2600 WHERE product_id = 'chorizo' AND price_list = 'base'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_26', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('chorizo_26', e && e.message));
  }
  { // 18.12.2026: базилик → мята (პიტნა / Мята / Mint) во всех названиях и составах
    const f = await D.one(`SELECT value FROM settings WHERE key = 'mint1'`).catch(() => null);
    if (!f) { const R = (c, a, b) => `${c} = REPLACE(${c}, '${a}', '${b}')`;
      const ka = [R('desc_ka', 'ბაზილიკი', 'პიტნა'), R('desc_ka', 'ბაზილიკა', 'პიტნა'), R('name_ka', 'ბაზილიკი', 'პიტნა'), R('name_ka', 'ბაზილიკა', 'პიტნა')];
      const ru = [R('desc_ru', 'базилик', 'мята'), R('desc_ru', 'Базилик', 'Мята'), R('name_ru', 'Базилик', 'Мята'), R('name_ru', 'базилик', 'мята')];
      const en = [R('desc_en', 'basil', 'mint'), R('desc_en', 'Basil', 'Mint'), R('name_en', 'Basil', 'Mint'), R('name_en', 'basil', 'mint')];
      const st = [...ka, ...ru, ...en].map((x) => D.stmt(`UPDATE products SET ${x}`));
      st.push(D.stmt(`UPDATE ingredients SET name = 'პიტნა · Мята' WHERE id = 'basil'`));
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('mint1', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st).catch((e) => console.log('mint1', e && e.message)); }
  }
  { // 18.12.2026: доставка по Батуми 5 ₾, от 50 ₾ — бесплатно (сайт и админка)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'deliv5'`).catch(() => null);
    if (!f) { const r = await D.one(`SELECT value FROM settings WHERE key = 'delivery'`).catch(() => null);
      let d = {}; try { d = r ? JSON.parse(r.value) : {}; } catch (e) {}
      const base = JSON.parse(JSON.stringify(DEFAULT_SETTINGS.delivery));
      d = Object.assign({}, base, d); d.zones = (d.zones && d.zones.length ? d.zones : base.zones).map((z) => z.id === 'city' ? Object.assign({}, z, { fee: 5 }) : z); d.freeFrom = 50;
      await D.batch([D.stmt(`INSERT INTO settings (key, value) VALUES ('delivery', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(d)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('deliv5', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('deliv5', e && e.message)); }
  }
  await D.batch([D.stmt(`CREATE TABLE IF NOT EXISTS review_hits (day TEXT NOT NULL, target TEXT NOT NULL, src TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, target, src))`),
    D.stmt(`CREATE TABLE IF NOT EXISTS review_asks (phone TEXT PRIMARY KEY, at TEXT NOT NULL, by_name TEXT)`)]).catch((e) => console.log('rv tables', e && e.message));
  await seedComboSets(env);
  { // 18.12.2026: скидки комбо по числу пицц (2% / 4% / 7% / 8%) — пересчитать цены всех наборов один раз
    const f = await D.one(`SELECT value FROM settings WHERE key = 'cmb_pct1'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM combos WHERE id = 'kids'`).catch(() => null)) { const BP = await comboPrices(env, COMBO_SETS.map((c) => c.items));
      await D.batch(COMBO_SETS.map((c, i) => D.stmt(`UPDATE combos SET price_tetri = ? WHERE id = ?`, BP[i].price, c.id))
        .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('cmb_pct1', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('cmb_pct1', e && e.message)); }
  }
  { // 18.12.2026 (2): пересчёт по фактическому составу из базы (если состав набора меняли в админке)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'cmb_pct2'`).catch(() => null);
    if (!f) { const rows = await D.all(`SELECT id, slots FROM combos WHERE grp = 'combo' AND active = 1 AND id IN (${COMBO_SETS.map(() => '?').join(',')})`, ...COMBO_SETS.map((c) => c.id)).catch(() => []);
      const lists = rows.map((r) => JSON.parse(r.slots || '[]').map((x) => (x.ids || [])[0]).filter(Boolean)); const BP = await comboPrices(env, lists);
      await D.batch(rows.filter((r, i) => BP[i].list > 0).map((r) => D.stmt(`UPDATE combos SET price_tetri = ? WHERE id = ?`, BP[rows.indexOf(r)].price, r.id))
        .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('cmb_pct2', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('cmb_pct2', e && e.message)); }
  } await seedPartySets(env).catch(() => {}); await partyDescUpdate(env).catch(() => {});
  { // v5: фото пицц на том же коричневом фоне, что и комбо; «Для компании» включено по умолчанию (−10%)
    const v5 = await D.one(`SELECT value FROM settings WHERE key = 'look_v'`).catch(() => null);
    if (!v5 || Number(v5.value) < 7) {
      const PH = PHOTO_B;
      await D.batch([...PH.map((n) => D.stmt('UPDATE products SET photo = ? WHERE photo IN (?, ?)', `/img/${n}-c-600.webp`, `/img/${n}-600.webp`, `/img/${n}-b-600.webp`)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('party', '{"on":true,"pct":10}') ON CONFLICT(key) DO NOTHING`),
        D.stmt(`UPDATE ingredients SET archived = 1 WHERE id IN (SELECT r.ingredient_id FROM recipes r JOIN products p ON p.id = r.product_id WHERE p.category_id = 'wine')
          AND id NOT IN (SELECT r.ingredient_id FROM recipes r JOIN products p ON p.id = r.product_id WHERE p.category_id != 'wine')`), // вино убрали совсем
        D.stmt(`UPDATE products SET active = 0, archived = 1 WHERE category_id = 'wine'`), D.stmt(`UPDATE categories SET active = 0 WHERE id = 'wine'`),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('look_v', '7') ON CONFLICT(key) DO UPDATE SET value = '7'`)]);
      const pc = await partyConf(env); await partyDescUpdate(env).catch(() => {});
      const rows = await D.all(`SELECT id, slots FROM combos WHERE grp = 'party' ORDER BY sort, id`);
      const BP = await balancedPrices(env, rows.map((s0) => JSON.parse(s0.slots || '[]').map((x) => (x.ids || [])[0]).filter(Boolean)), pc.pct);
      for (const [i, s0] of rows.entries()) await D.run('UPDATE combos SET price_tetri = ?, active = ? WHERE id = ?', BP[i].price, pc.on ? 1 : 0, s0.id);
    }
  }
  { // новые фото: Cappy грейпфрут 0,5 л; Estrella Galicia 0,5 л вместо Estrella Damm 0,33
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (!dv || Number(dv.value) < 1) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/drink-cappy_grapefruit05-c-600.webp' WHERE id = 'cappy_grapefruit'`),
      D.stmt(`UPDATE products SET photo = '/img/beer-estrella05-c-600.webp', name_ru = 'Estrella Galicia', name_en = 'Estrella Galicia', name_ka = 'ესტრელა გალისია', size = '0,5 л' WHERE id = 'estrella'`),
      D.stmt(`UPDATE ingredients SET name = REPLACE(REPLACE(name, 'Estrella Damm', 'Estrella Galicia 0,5 л'), 'ESTRELLA DAMM', 'ESTRELLA GALICIA 0,5 ლ') WHERE name LIKE '%Estrella Damm%' OR name LIKE '%ESTRELLA DAMM%'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '1') ON CONFLICT(key) DO UPDATE SET value = '1'`)]);
  }
  { // 26.11.2026: новые напитки — Pepsi Zero 0,33 и квас «Лидский» 0,5 (зал / Wolt и Glovo)
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (!dv || Number(dv.value) < 2) {
      const N = [['pepsi_zero', 'პეპსი ზერო', 'Pepsi Zero', 'Pepsi Zero', '0,33 л', 106, 3.3, 4, 'პეპსი ზერო 0,33 ლ · Pepsi Zero 0,33 л'],
        ['kvass', 'კვასი ლიდსკი', 'Lidskiy kvass', 'Квас «Лидский»', '0,5 л', 142, 4.5, 5.5, 'კვასი ლიდსკი 0,5 ლ ქილა · Квас Лидский 0,5 л банка']];
      const st = [];
      for (const [id, ka, en, ru, size, sort, base, plat, stock] of N) {
        st.push(D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, size, photo, sort, active) VALUES (?, 'drinks', ?,?,?,?,?,?,1) ON CONFLICT(id) DO NOTHING`,
          id, ka, en, ru, size, `/img/drink-${id}-c-600.webp`, sort));
        st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?, ?, 'pcs')`, 'st_' + id, stock),
          D.stmt('INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES (?, ?, 1)', id, 'st_' + id));
        for (const [pl, v] of [['base', base], ['wolt', plat], ['glovo', plat]])
          st.push(D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO NOTHING', id, pl, Math.round(v * 100)));
      }
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '2') ON CONFLICT(key) DO UPDATE SET value = '2'`));
      await D.batch(st);
    }
  }
  { // 26.11.2026: в админке вручную завели второй «Pepsi zero» (pepsi-zero-c0c2) со ссылкой на страницу магазина вместо фото — скрываем дубль, остаётся pepsi_zero с фото
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 3) await D.batch([
      D.stmt(`UPDATE products SET active = 0, archived = 1 WHERE id = 'pepsi-zero-c0c2' AND EXISTS (SELECT 1 FROM products WHERE id = 'pepsi_zero' AND active = 1)`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '3') ON CONFLICT(key) DO UPDATE SET value = '3'`)]);
  }
  { // 26.11.2026: квас и лимонад — наверх, рядом с Pepsi; соки и холодный чай — дальше
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 4) {
      const ORD = ['water', 'borjomi', 'bakhmaro', 'cola', 'zero', 'sprite', 'fanta', 'pepsi', 'pepsi_zero', 'kvass', 'burakhi', 'limon_fresh',
        'icetea_peach', 'icetea_lemon', 'icetea_mango', 'icetea_berry', 'cappy_apple', 'cappy_cherry', 'cappy_orange', 'cappy_berry', 'cappy_peach', 'cappy_grapefruit', 'juice', 'juice_orange', 'juice_apple'];
      await D.batch([...ORD.map((id, i) => D.stmt(`UPDATE products SET sort = ? WHERE id = ? AND category_id = 'drinks'`, 101 + i, id)),
        D.stmt(`UPDATE products SET sort = 150 WHERE category_id = 'drinks' AND id NOT IN (${ORD.map(() => '?').join(',')}) AND sort < 150`, ...ORD),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '4') ON CONFLICT(key) DO UPDATE SET value = '4'`)]);
    }
  }
  { // 26.11.2026: вода — первой, потом Coca-Cola (старая вкладка админки вернула коле прежний порядок)
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 5) {
      const ORD = ['water', 'borjomi', 'bakhmaro', 'cola', 'zero', 'sprite', 'fanta', 'pepsi', 'pepsi_zero', 'kvass', 'burakhi', 'limon_fresh',
        'icetea_peach', 'icetea_lemon', 'icetea_mango', 'icetea_berry', 'cappy_apple', 'cappy_cherry', 'cappy_orange', 'cappy_berry', 'cappy_peach', 'cappy_grapefruit', 'juice', 'juice_orange', 'juice_apple'];
      await D.batch([...ORD.map((id, i) => D.stmt(`UPDATE products SET sort = ? WHERE id = ? AND category_id = 'drinks'`, 101 + i, id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '5') ON CONFLICT(key) DO UPDATE SET value = '5'`)]);
    }
  }
  { // 26.11.2026: у Cappy персик на фото была срезана крышка — новое фото целиком
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 6) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/drink-cappy_peach2-c-600.webp' WHERE id = 'cappy_peach' AND photo LIKE '/img/drink-cappy_peach-%'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '6') ON CONFLICT(key) DO UPDATE SET value = '6'`)]);
  }
  { // 26.11.2026: Cappy персик — чёткое фото производителя (прошлое было размытым)
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 7) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/drink-cappy_peach3-c-600.webp' WHERE id = 'cappy_peach' AND photo LIKE '/img/drink-cappy_peach%'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '7') ON CONFLICT(key) DO UPDATE SET value = '7'`)]);
  }
  { // 26.11.2026, запуск: владелец попросил обнулить все пробные заказы, оплаты, смены и кассу. Меню, товары, ингредиенты, рецепты, сотрудники и настройки остаются.
    // Только на боевом сервере (есть ASSETS), один раз; после этого кнопка «удалить пробные продажи» считается использованной — настоящая выручка защищена.
    const f = await D.one(`SELECT value FROM settings WHERE key = 'launch_reset'`).catch(() => null);
    if (!f && env.ASSETS && typeof env.ASSETS.fetch === 'function') { // в т.ч. если кнопку уже нажимали 18.11 — после неё были ещё пробные заказы
      const info = await salesResetInfo(env); const C = (await D.one(`SELECT datetime('now') AS t`)).t;
      const own = await D.one(`SELECT id FROM staff WHERE role = 'owner' ORDER BY id LIMIT 1`).catch(() => null);
      await D.batch([
        ...GUARDS.map(([n]) => D.stmt(`DROP TRIGGER IF EXISTS ${n}`)),
        ...['stock_moves WHERE order_id IS NOT NULL', 'kitchen_prints', 'online_pays', 'order_stages', 'receivables', 'approvals', 'fiscal_receipts', 'voids', 'payments', 'order_items', 'orders', 'cash_moves', 'shifts']
          .map((t) => D.stmt(`DELETE FROM ${t}`)),
        D.stmt(`DELETE FROM settings WHERE key IN ('print_test','cash_reminded','test_mode','print_rc')`),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('sales_reset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ at: C, by: own ? own.id : null, orders: info.orders, total_tetri: info.total_tetri })),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('launch_reset', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ at: C })),
        ...GUARDS.map(([n, t, msg]) => D.stmt(`CREATE TRIGGER IF NOT EXISTS ${n} BEFORE DELETE ON ${t} BEGIN SELECT RAISE(ABORT, '${msg}'); END`))]);
      await audit(env, own ? own.id : null, 'sales.reset', 'orders', null, { orders: info.orders, total_tetri: info.total_tetri, shifts: info.shifts, before: C, launch: true }).catch(() => {});
      await notify(env, `🧹 Запуск: удалены все пробные продажи — ${info.orders} заказов на ${(info.total_tetri / 100).toFixed(2)} ₾, смены и касса обнулены. Меню, товары и ингредиенты на месте.`).catch(() => {});
    }
  }
  { // оплата переводом от компаний убрана везде (владелец, 26.11.2026)
    const pay = await D.one(`SELECT value FROM settings WHERE key = 'pay'`).catch(() => null);
    if (pay) { try { const v = JSON.parse(pay.value); if (v.transfer) { v.transfer = false; await D.run(`UPDATE settings SET value = ? WHERE key = 'pay'`, JSON.stringify(v)); } } catch (e) {} }
  }
  { // 26.11.2026: энергетик BUGA 0,5 (зал 4 ₾, Wolt/Glovo 5,50) и вода Бахмаро 0,5 (цена как у другой воды); вода рядом с водой, BUGA перед соками
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 8) {
      const ORD = ['water', 'bakhmaro', 'borjomi', 'cola', 'zero', 'sprite', 'fanta', 'pepsi', 'pepsi_zero', 'kvass', 'burakhi', 'limon_fresh', 'buga',
        'icetea_peach', 'icetea_lemon', 'icetea_mango', 'icetea_berry', 'cappy_apple', 'cappy_cherry', 'cappy_orange', 'cappy_berry', 'cappy_peach', 'cappy_grapefruit', 'juice', 'juice_orange', 'juice_apple'];
      const st = [D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, size, photo, sort, active) VALUES ('buga', 'drinks', 'BUGA ენერგეტიკი', 'BUGA Energy drink', 'BUGA энергетик', '0,5 л', '/img/drink-buga-c-600.webp', 113, 1) ON CONFLICT(id) DO NOTHING`),
        D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('st_buga', 'BUGA ენერგეტიკი 0,5 ლ ქილა · Энергетик BUGA 0,5 л банка', 'pcs')`),
        D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES ('buga', 'st_buga', 1)`),
        ...[['base', 400], ['wolt', 550], ['glovo', 550]].map(([pl, v]) => D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO NOTHING', 'buga', pl, v)),
        D.stmt(`UPDATE products SET photo = '/img/drink-bakhmaro2-c-600.webp', active = 1, archived = 0, name_ru = 'Вода Бахмаро', name_ka = 'ბახმარო, მთის წყალი', name_en = 'Bakhmaro water', size = '0,5 л' WHERE id = 'bakhmaro'`),
        D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('st_bakhmaro', 'ბახმარო 0,5 ლ · Вода Бахмаро 0,5 л', 'pcs')`),
        D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT 'bakhmaro', 'st_bakhmaro', 1 WHERE EXISTS (SELECT 1 FROM products WHERE id = 'bakhmaro')`),
        D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) SELECT 'bakhmaro', price_list, price_tetri FROM prices WHERE product_id = 'water' AND price_list IN ('base','wolt','glovo') AND EXISTS (SELECT 1 FROM products WHERE id = 'bakhmaro')
          ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`),
        D.stmt(`UPDATE ingredients SET archived = 0 WHERE id IN ('st_buga', 'st_bakhmaro')`),
        ...ORD.map((id, i) => D.stmt(`UPDATE products SET sort = ? WHERE id = ? AND category_id = 'drinks'`, 101 + i, id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '8') ON CONFLICT(key) DO UPDATE SET value = '8'`)];
      await D.batch(st);
    }
  }
  { // вода Бахмаро: товара в базе уже не было — создаём заново (цена как у воды «негазированная»)
    const dv = await D.one(`SELECT value FROM settings WHERE key = 'drinks_v'`).catch(() => null);
    if (dv && Number(dv.value) < 9) await D.batch([
      D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, size, photo, sort, active) VALUES ('bakhmaro', 'drinks', 'ბახმარო, მთის წყალი', 'Bakhmaro water', 'Вода Бахмаро', '0,5 л', '/img/drink-bakhmaro2-c-600.webp', 102, 1)
        ON CONFLICT(id) DO UPDATE SET category_id = 'drinks', photo = excluded.photo, sort = 102, active = 1, archived = 0, name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, size = excluded.size`),
      D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) SELECT 'bakhmaro', price_list, price_tetri FROM prices WHERE product_id = 'water' AND price_list IN ('base','wolt','glovo') ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('st_bakhmaro', 'ბახმარო 0,5 ლ · Вода Бахмаро 0,5 л', 'pcs')`), D.stmt(`UPDATE ingredients SET archived = 0 WHERE id = 'st_bakhmaro'`),
      D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES ('bakhmaro', 'st_bakhmaro', 1)`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('drinks_v', '9') ON CONFLICT(key) DO UPDATE SET value = '9'`)]);
  }
  { // 01.12.2026: описания напитков (требование Flitt: у каждого товара описание) — только где описания ещё нет
    const f = await D.one(`SELECT value FROM settings WHERE key = 'desc_v'`).catch(() => null);
    if (!f) { const DESC = [
      ['water', 'Чистая питьевая вода без газа', 'სუფთა სასმელი წყალი, უგაზო', 'Still drinking water'],
      ['bakhmaro', 'Горная вода Бахмаро без газа', 'ბახმაროს მთის წყალი, უგაზო', 'Bakhmaro still mountain water'],
      ['borjomi', 'Натуральная минеральная вода, газированная', 'ნატურალური მინერალური წყალი, გაზიანი', 'Natural sparkling mineral water'],
      ['cola', 'Классическая газированная Coca-Cola', 'კლასიკური გაზიანი Coca-Cola', 'Classic sparkling Coca-Cola'],
      ['sprite', 'Газированный напиток со вкусом лимона и лайма', 'გაზიანი სასმელი ლიმონისა და ლაიმის გემოთი', 'Sparkling lemon-lime soft drink'],
      ['fanta', 'Газированный апельсиновый напиток', 'გაზიანი ფორთოხლის სასმელი', 'Sparkling orange soft drink'],
      ['pepsi', 'Классическая газированная Pepsi', 'კლასიკური გაზიანი Pepsi', 'Classic sparkling Pepsi'],
      ['pepsi_zero', 'Pepsi без сахара', 'Pepsi შაქრის გარეშე', 'Sugar-free Pepsi'],
      ['kvass', 'Хлебный квас «Лидский»', 'პურის კვასი „ლიდსკი“', 'Lidskiy bread kvass'],
      ['burakhi', 'Грузинский хлебный напиток бурахи', 'ქართული პურის სასმელი ბურახი', 'Georgian bread drink burakhi'],
      ['limon_fresh', 'Газированный лимонад со вкусом лайма и мяты', 'გაზიანი ლიმონათი ლაიმისა და პიტნის გემოთი', 'Sparkling lime and mint lemonade'],
      ['buga', 'Энергетический напиток BUGA, 18+', 'ენერგეტიკული სასმელი BUGA, 18+', 'BUGA energy drink, 18+'],
      ['icetea_peach', 'Холодный чай со вкусом персика', 'ცივი ჩაი ატმის გემოთი', 'Iced tea, peach'],
      ['icetea_lemon', 'Холодный чай со вкусом лимона', 'ცივი ჩაი ლიმონის გემოთი', 'Iced tea, lemon'],
      ['icetea_mango', 'Холодный чай со вкусом манго и ананаса', 'ცივი ჩაი მანგოსა და ანანასის გემოთი', 'Iced tea, mango and pineapple'],
      ['icetea_berry', 'Холодный чай со вкусом лесных ягод', 'ცივი ჩაი ტყის კენკრის გემოთი', 'Iced tea, forest berries'],
      ['cappy_apple', 'Яблочный сок Cappy', 'ვაშლის წვენი Cappy', 'Cappy apple juice'],
      ['cappy_cherry', 'Вишнёвый нектар Cappy', 'ალუბლის ნექტარი Cappy', 'Cappy cherry nectar'],
      ['cappy_orange', 'Апельсиновый сок Cappy', 'ფორთოხლის წვენი Cappy', 'Cappy orange juice'],
      ['cappy_berry', 'Нектар Cappy из лесных ягод', 'ტყის კენკრის ნექტარი Cappy', 'Cappy forest berry nectar'],
      ['cappy_grapefruit', 'Грейпфрутовый сок Cappy с мякотью', 'გრეიფრუტის წვენი Cappy რბილობით', 'Cappy grapefruit juice with pulp'],
      ['juice', 'Вишнёвый нектар Sandora, большая упаковка', 'ალუბლის ნექტარი Sandora, დიდი შეფუთვა', 'Sandora cherry nectar, large pack'],
      ['juice_orange', 'Апельсиновый сок Sandora, большая упаковка', 'ფორთოხლის წვენი Sandora, დიდი შეფუთვა', 'Sandora orange juice, large pack'],
      ['juice_apple', 'Яблочный сок Sandora, большая упаковка', 'ვაშლის წვენი Sandora, დიდი შეფუთვა', 'Sandora apple juice, large pack'],
      ['heineken', 'Светлое пиво Heineken (Нидерланды), 18+', 'ღია ლუდი Heineken (ნიდერლანდები), 18+', 'Heineken lager (Netherlands), 18+'],
      ['corona', 'Светлое пиво Corona Extra (Мексика), 18+', 'ღია ლუდი Corona Extra (მექსიკა), 18+', 'Corona Extra lager (Mexico), 18+'],
      ['staropramen', 'Светлое пиво Staropramen (Чехия), 18+', 'ღია ლუდი Staropramen (ჩეხეთი), 18+', 'Staropramen lager (Czech Republic), 18+'],
      ['estrella', 'Светлое пиво Estrella Galicia (Испания), 18+', 'ღია ლუდი Estrella Galicia (ესპანეთი), 18+', 'Estrella Galicia lager (Spain), 18+'],
      ['lowenbrau', 'Светлое пиво Löwenbräu (Германия), 18+', 'ღია ლუდი Löwenbräu (გერმანია), 18+', 'Löwenbräu lager (Germany), 18+'],
      ['espresso', 'Крепкий кофе из свежемолотых зёрен', 'მაგარი ყავა ახლად დაფქული მარცვლებისგან', 'Strong coffee from freshly ground beans'],
      ['americano', 'Эспрессо с горячей водой', 'ესპრესო ცხელი წყლით', 'Espresso with hot water'],
      ['cappuccino', 'Эспрессо с молоком и молочной пенкой', 'ესპრესო რძითა და რძის ქაფით', 'Espresso with milk and milk foam'],
      ['latte', 'Эспрессо с большим количеством молока', 'ესპრესო დიდი რაოდენობით რძით', 'Espresso with plenty of steamed milk'],
      ['tea_black', 'Горячий чёрный чай', 'ცხელი შავი ჩაი', 'Hot black tea'],
      ['tea_green', 'Горячий зелёный чай', 'ცხელი მწვანე ჩაი', 'Hot green tea'],
      ['tea_berry', 'Горячий чай с ягодами', 'ცხელი ჩაი კენკრით', 'Hot tea with berries']];
      await D.batch([...DESC.map(([id, ru, ka, en]) => D.stmt(`UPDATE products SET desc_ru = CASE WHEN COALESCE(desc_ru, '') = '' THEN ? ELSE desc_ru END, desc_ka = CASE WHEN COALESCE(desc_ka, '') = '' THEN ? ELSE desc_ka END, desc_en = CASE WHEN COALESCE(desc_en, '') = '' THEN ? ELSE desc_en END WHERE id = ?`, ru, ka, en, id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('desc_v', '1') ON CONFLICT(key) DO NOTHING`)]); }
  }
  { // 02.12.2026: «Барбекю» → «Барбекю с беконом» (владелец); описание — как в печатном меню
    const f = await D.one(`SELECT value FROM settings WHERE key = 'bbq_bacon_v'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET name_ru = 'Барбекю с беконом', name_ka = 'ბარბექიუ ბეკონით', name_en = 'BBQ with bacon',
        desc_ru = 'Пицца-соус, моцарелла, бекон, помидоры, лук, соус барбекю', desc_ka = 'პიცის სოუსი, მოცარელა, ბეკონი, პომიდორი, ხახვი, ბარბექიუს სოუსი', desc_en = 'Pizza sauce, mozzarella, bacon, tomatoes, onion, BBQ sauce' WHERE id = 'bbq'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('bbq_bacon_v', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // 03.12.2026: новая пицца «Пицца с тунцом» — 31 ₾ в зале; Wolt/Glovo как у пицц за 31 ₾; рецепт: соус, моцарелла, красный лук, тунец
    const f = await D.one(`SELECT value FROM settings WHERE key = 'tuna_v'`).catch(() => null);
    if (!f) {
      const ing = await D.all(`SELECT id, name FROM ingredients WHERE archived = 0 AND unit = 'g'`).catch(() => []);
      const find = (re) => (ing.find((i) => re.test(i.name)) || {}).id;
      const onion = find(/красн[а-я]* лук|лук красн|წითელი ხახვი|red onion/i) || find(/^лук|ხახვი|onion/i);
      const like = await D.one(`SELECT price_tetri FROM prices WHERE product_id = 'carb' AND price_list = 'wolt'`).catch(() => null);
      const lg = await D.one(`SELECT price_tetri FROM prices WHERE product_id = 'carb' AND price_list = 'glovo'`).catch(() => null);
      const pack = await D.one(`SELECT pack_ing, pack_qty, pack_mode FROM products WHERE id = 'carb'`).catch(() => null);
      const st = [D.stmt(`INSERT INTO products (id, category_id, name_ka, name_en, name_ru, desc_ka, desc_en, desc_ru, size, photo, sort, active) VALUES ('tuna', 'pizza', 'თინუსის პიცა', 'Tuna pizza', 'Пицца с тунцом',
          'პიცის სოუსი, მოცარელა, წითელი ხახვი, თინუსი', 'Pizza sauce, mozzarella, red onion, tuna', 'Пицца-соус, моцарелла, красный лук, тунец', '33 см', '/img/pizza-tuna-c-600.webp', 12, 1) ON CONFLICT(id) DO NOTHING`),
        D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('tuna', 'Тунец · თინუსი', 'g')`),
        ...[['base', 3100], ['wolt', (like && like.price_tetri) || 3900], ['glovo', (lg && lg.price_tetri) || 3900], ['bolt', (like && like.price_tetri) || 3900]].map(([pl, v]) => D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO NOTHING', 'tuna', pl, v)),
        // тесто, соус и сыр — столько же, сколько в «Пепперони» (тесто может считаться в штуках)
        D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT 'tuna', ingredient_id, qty FROM recipes WHERE product_id = 'pep' AND ingredient_id IN ('dough', 'sauce', 'mozz')`),
        ...[['tuna', 100]].concat(onion ? [[onion, 40]] : []).map(([i, q]) => D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT 'tuna', ?, ? WHERE EXISTS (SELECT 1 FROM ingredients WHERE id = ?)`, i, q, i)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('tuna_v', '1') ON CONFLICT(key) DO NOTHING`)];
      if (pack && pack.pack_ing) st.push(D.stmt('UPDATE products SET pack_ing = ?, pack_qty = ?, pack_mode = ? WHERE id = ?', pack.pack_ing, pack.pack_qty, pack.pack_mode, 'tuna'));
      await D.batch(st);
    }
  }
  { // влажные салфетки и фирменный пакет Pizza Room — по 0,50 ₾, только сайт и касса (в Wolt/Glovo нет цены — там не показываются)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'acc_v'`).catch(() => null);
    if (!f) await D.batch([
      D.stmt(`INSERT INTO categories (id, sort, name_ka, name_en, name_ru) VALUES ('extras', 13, 'დამატებით', 'Extras', 'Дополнительно') ON CONFLICT(id) DO NOTHING`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('wipes', 'Влажная салфетка Pizza Room · სველი ხელსახოცი', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('bag', 'Пакет Pizza Room · პარკი', 'pcs')`),
      D.stmt(`INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, desc_ka, desc_en, desc_ru, size, photo, sort, active) VALUES ('wipes', 'extras', 'სველი ხელსახოცი', 'Wet wipe', 'Влажная салфетка',
        'Pizza Room-ის ფირმული სველი ხელსახოცი — ხელების გასაწმენდად პიცის შემდეგ', 'Pizza Room branded wet wipe — fresh hands after pizza', 'Фирменная влажная салфетка Pizza Room — чистые руки после пиццы', '1 шт', '/img/acc-wipes-c-600.webp', 1, 1)`),
      D.stmt(`INSERT OR IGNORE INTO products (id, category_id, name_ka, name_en, name_ru, desc_ka, desc_en, desc_ru, size, photo, sort, active) VALUES ('bag', 'extras', 'პარკი', 'Bag', 'Пакет',
        'Pizza Room-ის ფირმული პარკი — მოსახერხებლად წასაღებად', 'Pizza Room branded carrier bag — easy to take away', 'Фирменный пакет Pizza Room — удобно унести заказ', '1 шт', '/img/acc-bag-c-600.webp', 2, 1)`),
      D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES ('wipes', 'wipes', 1)`),
      D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES ('bag', 'bag', 1)`),
      ...['wipes', 'bag'].map((id) => D.stmt(`INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?, 'base', 50) ON CONFLICT(product_id, price_list) DO NOTHING`, id)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('acc_v', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // стартовый набор добавок: продукт ищем по названию на складе, граммы — по рецепту «Пепперони»/«Маргариты»
    await D.run(`CREATE TABLE IF NOT EXISTS addons (id TEXT PRIMARY KEY, name_ru TEXT NOT NULL, name_ka TEXT NOT NULL, name_en TEXT NOT NULL, ingredient_id TEXT, grams INTEGER NOT NULL DEFAULT 0, price_tetri INTEGER NOT NULL DEFAULT 0, sort INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1)`);
    for (const c of ['price_wolt_tetri INTEGER', 'price_glovo_tetri INTEGER']) await D.run(`ALTER TABLE addons ADD COLUMN ${c}`).catch(() => {}); // свои цены добавок в Wolt/Glovo
    const f = await D.one(`SELECT value FROM settings WHERE key = 'addons_v'`).catch(() => null);
    if (!f) {
      const ing = await D.all(`SELECT id, name, unit FROM ingredients WHERE archived = 0`).catch(() => []);
      const find = (re) => (ing.find((i) => re.test(i.name) && !['olive_oil', 'chorizo', 'salami'].includes(i.id) && i.unit !== 'ml') || {}).id || null;
      const inRec = async (pid, id) => { if (!id) return 0; const r = await D.one('SELECT qty FROM recipes WHERE product_id = ? AND ingredient_id = ?', pid, id).catch(() => null); return r ? r.qty : 0; };
      const mozz = find(/моцарел|mozzarel|მოცარელ/i), pep = find(/пеппер|pepperon|პეპერონ/i), jal = find(/халапен|jalape|ხალაპენ/i), ham = find(/ветчин|\bham\b|ლორ/i), oli = find(/маслин|олив|olive|ზეთისხილ/i), mush = find(/шампин|гриб|mushroom|სოკო|შამპინ/i);
      // цены — чтобы «не кусались» рядом с пиццей 25–35 ₾: сыр и пепперони 4 ₾, грибы и ветчина 3 ₾, халапеньо и маслины 2 ₾ (меняются в админке)
      const A = [['mozz', 'Двойная моцарелла', 'ორმაგი მოცარელა', 'Double mozzarella', mozz, (await inRec('marg', mozz)) || 120, 400, 1], ['pepperoni', 'Пепперони', 'პეპერონი', 'Pepperoni', pep, Math.round(((await inRec('pep', pep)) || 70) * 0.7), 400, 2],
        ['mushrooms', 'Грибы', 'სოკო', 'Mushrooms', mush, 60, 300, 3], ['ham', 'Ветчина', 'ლორი', 'Ham', ham, 60, 300, 4], ['jalapeno', 'Халапеньо', 'ხალაპენიო', 'Jalapeño', jal, 30, 200, 5], ['olives', 'Маслины', 'ზეთისხილი', 'Olives', oli, 30, 200, 6]];
      await D.batch([...A.map((a) => D.stmt('INSERT OR IGNORE INTO addons (id, name_ru, name_ka, name_en, ingredient_id, grams, price_tetri, sort, active) VALUES (?,?,?,?,?,?,?,?,1)', ...a)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('addons_v', '1') ON CONFLICT(key) DO NOTHING`)]);
    }
  }
  { // у пакета и влажной салфетки (раздел «Дополнительно») описание на сайте не нужно
    const f = await D.one(`SELECT value FROM settings WHERE key = 'extras_nodesc'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET desc_ka = '', desc_ru = '', desc_en = '' WHERE category_id = 'extras'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('extras_nodesc', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // у кофе и чая на сайте состав не показываем (на всех трёх языках)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'coffee_nodesc'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET desc_ka = '', desc_ru = '', desc_en = '' WHERE category_id = 'coffee'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('coffee_nodesc', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // один стакан на все кофе и чай, включая эспрессо: «ყავის ჭიქა · Стакан для кофе»
    const f = await D.one(`SELECT value FROM settings WHERE key = 'cups1'`).catch(() => null);
    if (!f) await D.batch([
      D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES ('cup_capp', 'ყავის ჭიქა · Стакан для кофе', 'pcs')`),
      D.stmt(`UPDATE ingredients SET name = 'ყავის ჭიქა · Стакан для кофе', archived = 0 WHERE id = 'cup_capp'`),
      D.stmt(`UPDATE ingredients SET name = 'ყავის ჭიქის თავსახური · Крышка для стакана' WHERE id = 'cup_lid'`),
      D.stmt(`UPDATE products SET pack_ing = 'cup_capp', pack_mode = 'always' WHERE pack_ing IN ('cup_esp', 'cup_capp') OR category_id = 'coffee'`),
      D.stmt(`UPDATE ingredients SET archived = 1 WHERE id = 'cup_esp'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('cups1', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // «тесто» первым в составе каждой пиццы (просьба владельца)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'desc_dough'`).catch(() => null);
    if (!f) { await ensureDescV2(D);
      const ps = await D.all(`SELECT id, desc_ka, desc_ru, desc_en FROM products WHERE category_id = 'pizza'`).catch(() => []);
      const pre = (t, p) => { t = String(t || '').trim(); if (!t || t.toLowerCase().startsWith(p)) return t; return p + ', ' + t.charAt(0).toLowerCase() + t.slice(1); };
      await D.batch([...ps.map((p) => D.stmt('UPDATE products SET desc_ka = ?, desc_ru = ?, desc_en = ? WHERE id = ?', pre(p.desc_ka, 'ცომი'), pre(p.desc_ru, 'тесто'), pre(p.desc_en, 'dough'), p.id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('desc_dough', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {}); }
  }
  await ensureDescV2(D);
  { // добавки: точная привязка к складу по id (раньше поиск по названию мог взять «оливковое масло» для маслин и «чоризо» для пепперони)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'addons_fix1'`).catch(() => null);
    if (!f) {
      const has = async (id) => !!(id && await D.one('SELECT id FROM ingredients WHERE id = ? AND archived = 0', id).catch(() => null));
      const olive = (await D.one(`SELECT i.id FROM ingredients i WHERE i.archived = 0 AND i.unit != 'ml' AND i.id != 'olive_oil' AND (i.name LIKE '%ზეთისხილ%' OR i.name LIKE '%аслин%' OR i.name LIKE '%Маслин%' OR i.name LIKE '%Оливки%' OR i.name LIKE '%оливки%')
        ORDER BY (SELECT COUNT(*) FROM recipes r WHERE r.ingredient_id = i.id) DESC LIMIT 1`).catch(() => null) || {}).id || null;
      const want = { mozz: 'mozz', pepperoni: 'pepp', mushrooms: 'champ', ham: 'ham_turkey', jalapeno: 'jalapeno', olives: olive };
      const bad = ['olive_oil', 'chorizo', 'salami'];
      const st = [];
      for (const [aid, ing] of Object.entries(want)) { if (!(await has(ing))) continue;
        st.push(D.stmt(`UPDATE addons SET ingredient_id = ? WHERE id = ? AND (ingredient_id IS NULL OR ingredient_id IN (${bad.map(() => '?').join(',')}) OR NOT EXISTS (SELECT 1 FROM audit_log l WHERE l.action = 'addon.save' AND l.entity_id = addons.id))`, ing, aid, ...bad)); }
      st.push(D.stmt(`UPDATE addons SET ingredient_id = NULL WHERE ingredient_id = 'olive_oil'`)); // оливковое масло — точно не маслины
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('addons_fix1', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st).catch(() => {});
    }
  }
  { // тунец: новое фото на нашем фоне; Wolt/Glovo/Bolt — 39 ₾, сайт и зал — 31 ₾
    const f = await D.one(`SELECT value FROM settings WHERE key = 'tuna_v2'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM products WHERE id = 'tuna'`)) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/pizza-tuna2-c-600.webp' WHERE id = 'tuna'`),
      ...[['base', 3100], ['wolt', 3900], ['glovo', 3900], ['bolt', 3900]].map(([pl, v]) => D.stmt('INSERT INTO prices (product_id, price_list, price_tetri) VALUES (?,?,?) ON CONFLICT(product_id, price_list) DO UPDATE SET price_tetri = excluded.price_tetri', 'tuna', pl, v)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('tuna_v2', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // чоризо: в описании «испанская чоризо» вместо «колбаса чоризо» (звучит грубо) — на всех трёх языках
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_desc1'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM products WHERE id = 'chorizo'`)) await D.batch([
      D.stmt(`UPDATE products SET desc_ru = REPLACE(REPLACE(desc_ru, 'колбаса чоризо', 'испанская чоризо'), 'Колбаса чоризо', 'Испанская чоризо'),
        desc_en = REPLACE(REPLACE(desc_en, 'chorizo sausage', 'Spanish chorizo'), 'Chorizo sausage', 'Spanish chorizo'),
        desc_ka = REPLACE(desc_ka, 'ძეხვი ჩორიზო', 'ესპანური ჩორიზო') WHERE id = 'chorizo'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_desc1', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // чоризо: своё фото (раньше стояло фото пепперони)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_ph1'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM products WHERE id = 'chorizo'`)) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/pizza-chorizo-c-600.webp' WHERE id = 'chorizo'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_ph1', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // чоризо: корка светлее и ровнее, как у остальных пицц (новое имя файла — чтобы телефоны не показывали старое из кэша)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_ph2'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM products WHERE id = 'chorizo'`)) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/pizza-chorizo2-c-600.webp' WHERE id = 'chorizo'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_ph2', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // все пиццы: подрумяненная золотистая корка (новые файлы …t-c-600, чтобы телефоны не показывали старое из кэша)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'crust_v1'`).catch(() => null);
    if (!f) await D.batch([...['bbq', 'burger', 'carb', 'chbbq', 'diablo', 'five', 'hawaii', 'marg', 'pep', 'pepgrill', 'premium', 'ranch', 'salmon', 'tuna2'].map((n) => D.stmt('UPDATE products SET photo = ? WHERE photo = ?', `/img/pizza-${n}t-c-600.webp`, `/img/pizza-${n}-c-600.webp`)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('crust_v1', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // чоризо: корка без подпалин, светлая и подрумяненная — как у остальных пицц
    const f = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_ph3'`).catch(() => null);
    if (!f && await D.one(`SELECT id FROM products WHERE id = 'chorizo'`)) await D.batch([
      D.stmt(`UPDATE products SET photo = '/img/pizza-chorizo3-c-600.webp' WHERE id = 'chorizo'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_ph3', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // 11.12.2026: Cappy ананас 0,5 л вместо Cappy грейпфрут — та же цена, себестоимость и место в меню; грейпфрут в архив (история продаж сохраняется)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pineapple_v1'`).catch(() => null);
    const g = !f && await D.one(`SELECT * FROM products WHERE id = 'cappy_grapefruit'`).catch(() => null);
    if (g && !(await D.one(`SELECT id FROM products WHERE id = 'cappy_pineapple'`))) {
      const row = Object.assign({}, g, { id: 'cappy_pineapple', name_ka: 'კაპი ანანასი', name_ru: 'Cappy ананас', name_en: 'Cappy pineapple',
        desc_ka: 'ანანასის წვენი Cappy', desc_ru: 'Ананасовый сок Cappy', desc_en: 'Cappy pineapple juice', photo: '/img/drink-cappy_pineapple-c-600.webp',
        active: 1, in_stock: 1, archived: 0, stop_reason: null, stop_at: null });
      const cols = Object.keys(row);
      const gi = await D.one(`SELECT * FROM ingredients WHERE id = 'st_cappy_grapefruit'`).catch(() => null);
      const st = [D.stmt(`INSERT INTO products (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, ...cols.map((k) => row[k])),
        D.stmt(`INSERT OR IGNORE INTO prices (product_id, price_list, price_tetri) SELECT 'cappy_pineapple', price_list, price_tetri FROM prices WHERE product_id = 'cappy_grapefruit'`)];
      if (gi) { const ir = Object.assign({}, gi, { id: 'st_cappy_pineapple', name: 'კაპი ანანასი 0,5 ლ · Cappy ананас 0,5 л', archived: 0 }); const ic = Object.keys(ir);
        st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (${ic.join(', ')}) VALUES (${ic.map(() => '?').join(', ')})`, ...ic.map((k) => ir[k])),
          D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) VALUES ('cappy_pineapple', 'st_cappy_pineapple', 1)`),
          D.stmt(`UPDATE ingredients SET archived = 1 WHERE id = 'st_cappy_grapefruit'`)); }
      else st.push(D.stmt(`INSERT OR IGNORE INTO recipes (product_id, ingredient_id, qty) SELECT 'cappy_pineapple', ingredient_id, qty FROM recipes WHERE product_id = 'cappy_grapefruit'`));
      st.push(D.stmt(`UPDATE products SET archived = 1, active = 0 WHERE id = 'cappy_grapefruit'`),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('pineapple_v1', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st).catch((e) => console.log('pineapple_v1', e && e.message));
    } else if (!f && !g) await D.run(`INSERT INTO settings (key, value) VALUES ('pineapple_v1', '1') ON CONFLICT(key) DO NOTHING`).catch(() => {});
  }
  { // 11.12.2026: новая серия фото пицц (дерево + сланец, 1:1, пицца 87 %). Старые файлы не удалены — откат: вернуть прежний photo
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_w1'`).catch(() => null);
    if (!f) await D.batch([...['pep','chorizo','marg','diablo','hawaii','ranch','pepgrill','bbq','five','carb','burger','tuna','premium','salmon'].map((id) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, '/img/pz/' + id + '-w1-800.webp', id)),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_w1', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('pzphoto_w1', e && e.message));
  }
  { // 11.12.2026: новое фото Гавайской (серия w2, IMG_1784)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_hawaii_w2'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = '/img/pz/hawaii-w2-800.webp' WHERE id = 'hawaii'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_hawaii_w2', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('pzphoto_hawaii_w2', e && e.message));
  }
  { // 11.12.2026: новые фото — Курица барбекю (w1), Гавайская (w3), Премиум (w2)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_set3'`).catch(() => null);
    if (!f) await D.batch([[ 'chbbq', 'w1' ], [ 'hawaii', 'w3' ], [ 'premium', 'w2' ]].map(([id, v]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, '/img/pz/' + id + '-' + v + '-800.webp', id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_set3', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('pzphoto_set3', e && e.message));
  }
  { // 11.12.2026: новые фото — Карбонара (w2), Пепперони халапеньо (w2)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_set4'`).catch(() => null);
    if (!f) await D.batch([[ 'carb', 'w2' ], [ 'diablo', 'w2' ]].map(([id, v]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, '/img/pz/' + id + '-' + v + '-800.webp', id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_set4', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('pzphoto_set4', e && e.message));
  }
  { // 11.12.2026: новое фото — Пепперони гриль (w2, IMG_1768)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_pepgrill_w2'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = '/img/pz/pepgrill-w2-800.webp' WHERE id = 'pepgrill'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_pepgrill_w2', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('pzphoto_pepgrill_w2', e && e.message));
  }
  { // 11.12.2026: Карбонара без зелени (в рецепте её нет) — w3
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_carb_w3'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = '/img/pz/carb-w3-800.webp' WHERE id = 'carb'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_carb_w3', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('pzphoto_carb_w3', e && e.message));
  }
  { // 11.12.2026: новые фото — Маргарита (w2), Карбонара (w4), С лососем (w2), Пицца-бургер (w3, настоящая наша пицца)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_set5'`).catch(() => null);
    if (!f) await D.batch([[ 'marg', 'w2' ], [ 'carb', 'w4' ], [ 'salmon', 'w2' ], [ 'burger', 'w3' ]].map(([id, v]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, '/img/pz/' + id + '-' + v + '-800.webp', id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_set5', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('pzphoto_set5', e && e.message));
  }
  { // 11.12.2026: новое фото — 5 сыров (w2, IMG_1801)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_five_w2'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = '/img/pz/five-w2-800.webp' WHERE id = 'five'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_five_w2', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('pzphoto_five_w2', e && e.message));
  }
  { // 11.12.2026: единый стандарт фото пицц — пицца 75 % ширины кадра, строго по центру (серия w7). Предыдущие файлы сохранены для отката
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_std75'`).catch(() => null);
    if (!f) await D.batch(['pep','chorizo','marg','diablo','hawaii','ranch','pepgrill','bbq','chbbq','five','carb','burger','tuna','premium','salmon'].map((id) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, '/img/pz/' + id + '-w7-800.webp', id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_std75', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('pzphoto_std75', e && e.message));
  }
  { // 11.12.2026: фото комбо пересобраны из новых фото пицц на том же деревянном столе со сланцем (серия k1)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'cmbphoto_k1'`).catch(() => null);
    if (!f) await D.batch(['prem2','fire','kids','sunday','meat2','evening','party-classic','party-office'].map((id) => D.stmt(`UPDATE combos SET photo = ? WHERE id = ?`, '/img/cmb/' + id + '-k2-1200.webp', id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('cmbphoto_k1', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('cmbphoto_k1', e && e.message));
  }
  { // 11.12.2026: новый фон из дерева (IMG_1802) для напитков, пива, кофе и допов (серия d1) + комбо на этом же фоне (k2)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'photo_wood_d1'`).catch(() => null);
    if (!f) await D.batch(Object.entries({"espresso": "/img/pd/coffee-espresso-d1-600.webp", "wipes": "/img/pd/acc-wipes-d1-600.webp", "americano": "/img/pd/coffee-americano-d1-600.webp", "bag": "/img/pd/acc-bag-d1-600.webp", "cappuccino": "/img/pd/coffee-cappuccino-d1-600.webp", "latte": "/img/pd/coffee-latte-d1-600.webp", "tea_black": "/img/pd/tea-black-d1-600.webp", "tea_green": "/img/pd/tea-green-d1-600.webp", "tea_berry": "/img/pd/tea-berry-d1-600.webp", "water": "/img/pd/drink-water-d1-600.webp", "bakhmaro": "/img/pd/drink-bakhmaro2-d1-600.webp", "heineken": "/img/pd/beer-heineken-d1-600.webp", "borjomi": "/img/pd/drink-borjomi-d1-600.webp", "corona": "/img/pd/beer-corona-d1-600.webp", "cola": "/img/pd/drink-cola-d1-600.webp", "staropramen": "/img/pd/beer-staropramen-d1-600.webp", "estrella": "/img/pd/beer-estrella05-d1-600.webp", "sprite": "/img/pd/drink-sprite-d1-600.webp", "lowenbrau": "/img/pd/beer-lowenbrau-d1-600.webp", "fanta": "/img/pd/drink-fanta-d1-600.webp", "pepsi": "/img/pd/drink-pepsi-d1-600.webp", "pepsi_zero": "/img/pd/drink-pepsi_zero-d1-600.webp", "kvass": "/img/pd/drink-kvass-d1-600.webp", "burakhi": "/img/pd/drink-burakhi-d1-600.webp", "limon_fresh": "/img/pd/drink-limon_fresh-d1-600.webp", "buga": "/img/pd/drink-buga-d1-600.webp", "icetea_peach": "/img/pd/drink-icetea_peach-d1-600.webp", "icetea_lemon": "/img/pd/drink-icetea_lemon-d1-600.webp", "icetea_mango": "/img/pd/drink-icetea_mango-d1-600.webp", "icetea_berry": "/img/pd/drink-icetea_berry-d1-600.webp", "cappy_apple": "/img/pd/drink-cappy_apple-d1-600.webp", "cappy_cherry": "/img/pd/drink-cappy_cherry-d1-600.webp", "cappy_orange": "/img/pd/drink-cappy_orange-d1-600.webp", "cappy_berry": "/img/pd/drink-cappy_berry-d1-600.webp", "cappy_pineapple": "/img/pd/drink-cappy_pineapple-d1-600.webp", "juice": "/img/pd/drink-juice-cherry-d1-600.webp", "juice_orange": "/img/pd/drink-juice-orange-d1-600.webp", "juice_apple": "/img/pd/drink-juice-apple-d1-600.webp"}).map(([id, ph]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, ph, id))
      .concat(['prem2','fire','kids','sunday','meat2','evening','party-classic','party-office'].map((id) => D.stmt(`UPDATE combos SET photo = ? WHERE id = ?`, '/img/cmb/' + id + '-k2-1200.webp', id)))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('photo_wood_d1', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('photo_wood_d1', e && e.message));
  }
  { // 11.12.2026: деревянный фон и для Coca-Cola Zero, Cappy персик, Argo (были выключены на демо, но есть на сайте)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'photo_wood_d1b'`).catch(() => null);
    if (!f) await D.batch([[ 'zero', '/img/pd/drink-zero-d1-600.webp' ], [ 'cappy_peach', '/img/pd/drink-cappy_peach3-d1-600.webp' ], [ 'argo', '/img/pd/beer-argo-d1-600.webp' ]].map(([id, ph]) => D.stmt(`UPDATE products SET photo = ? WHERE id = ?`, ph, id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('photo_wood_d1b', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('photo_wood_d1b', e && e.message));
  }
  { // 11.12.2026: напитки заново — целые крышки и горлышки, без срезов (серия d2, новые имена файлов — без старого кеша)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'photo_wood_d2'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = REPLACE(photo, '-d1-600.webp', '-d2-600.webp') WHERE photo LIKE '/img/pd/%-d1-600.webp'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('photo_wood_d2', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('photo_wood_d2', e && e.message));
  }
  { // 12.12.2026: новое фото Пепперони (w8, IMG_1820) и комбо с ним (k3)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'pzphoto_pep_w8'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET photo = '/img/pz/pep-w8-800.webp' WHERE id = 'pep'`)]
      .concat(['evening', 'party-classic', 'party-office'].map((id) => D.stmt(`UPDATE combos SET photo = ? WHERE id = ?`, '/img/cmb/' + id + '-k3-1200.webp', id)))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('pzphoto_pep_w8', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('pzphoto_pep_w8', e && e.message));
  }
  { // 15.12.2026: комбо без пива — Coca-Cola и Fuse Tea, новые фото (k4)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'cmb_k4'`).catch(() => null);
    if (!f) await D.batch(COMBO_SETS.map((c) => D.stmt(`UPDATE combos SET photo = ? WHERE id = ?`, c.photo, c.id))
      .concat([D.stmt(`INSERT INTO settings (key, value) VALUES ('cmb_k4', '1') ON CONFLICT(key) DO NOTHING`)])).catch((e) => console.log('cmb_k4', e && e.message));
  }
  // аналитика сайта: один ряд на посетителя в день (без имён и телефонов) + счётчики по дням
  // добавки к пицце: двойная моцарелла, пепперони, халапеньо, бекон, шампиньоны (цена, граммы и продукт — в админке)
  await D.run(`CREATE TABLE IF NOT EXISTS site_vis (day TEXT NOT NULL, vid TEXT NOT NULL, src TEXT, dev TEXT, lang TEXT, is_new INTEGER DEFAULT 0, h INTEGER, pv INTEGER DEFAULT 0, viewed INTEGER DEFAULT 0, added INTEGER DEFAULT 0, cart INTEGER DEFAULT 0, checkout INTEGER DEFAULT 0, ordered INTEGER DEFAULT 0, PRIMARY KEY (day, vid))`);
  await D.run(`CREATE TABLE IF NOT EXISTS site_daily (day TEXT NOT NULL, k TEXT NOT NULL, n INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (day, k))`);
  await D.run(`CREATE TABLE IF NOT EXISTS client_errors (id INTEGER PRIMARY KEY AUTOINCREMENT, key TEXT, msg TEXT, app TEXT, view TEXT, tab TEXT, at TEXT NOT NULL DEFAULT (datetime('now')))`);
  await D.run('CREATE TABLE IF NOT EXISTS offline_sync (cid TEXT PRIMARY KEY, order_id INTEGER, staff_id INTEGER, at TEXT, done INTEGER NOT NULL DEFAULT 0, receipt_no TEXT, created_at TEXT NOT NULL DEFAULT (datetime(\'now\')))');
  await D.run(`CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, phone TEXT, items TEXT, n INTEGER NOT NULL DEFAULT 0, last_at TEXT)`);
  { // 01.12.2026: одноразовая ссылка на уведомления о заказах для телефона пиццерии (+995 514 888 800), 48 часов
    const f = await D.one(`SELECT value FROM settings WHERE key = 'tg_sub_514'`).catch(() => null);
    if (!f) { const t = (await secretGet(env, 'tg')) || {}; if (t.token) { await secretSet(env, 'tg', Object.assign({}, t, { subcodes: [...(t.subcodes || []), { code: 'ba31bebb2659', at: Date.now() }] }));
      await D.run(`INSERT INTO settings (key, value) VALUES ('tg_sub_514', '1') ON CONFLICT(key) DO NOTHING`); } }
  }
  for (const sql of ['ALTER TABLE orders ADD COLUMN tg_rem INTEGER', 'ALTER TABLE orders ADD COLUMN tg_ack_at TEXT', 'ALTER TABLE orders ADD COLUMN tg_ack_by TEXT']) { try { await D.run(sql); } catch (e) {} }
  try { await D.run('ALTER TABLE orders ADD COLUMN tg_sent INTEGER'); await D.run('UPDATE orders SET tg_sent = 1'); } catch (e) {} // старые заказы считаем отправленными
  { // кнопка «Приняли» в Telegram: веб-хук должен получать нажатия кнопок (один раз)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'tg_cb_v'`).catch(() => null);
    if (!f) { const t = (await secretGet(env, 'tg')) || {}; if (t.token && t.secret) { try { const info = await tgCall(t.token, 'getWebhookInfo', {}); const url = info && info.result && info.result.url;
      if (url) await tgCall(t.token, 'setWebhook', { url, secret_token: t.secret, allowed_updates: ['message', 'callback_query'] }); } catch (e) {} }
      await D.run(`INSERT INTO settings (key, value) VALUES ('tg_cb_v', '1') ON CONFLICT(key) DO NOTHING`); }
  }
  { const f = await D.one(`SELECT value FROM settings WHERE key = 'tg_sound_v'`).catch(() => null);
    if (!f && env.ASSETS) { await D.run(`INSERT INTO settings (key, value) VALUES ('tg_sound_v', '1') ON CONFLICT(key) DO NOTHING`); const t = (await secretGet(env, 'tg')) || {};
      for (const ch of [...new Set([t.chat, ...((t.subs || []).map((x) => x.chat))].filter(Boolean).map(String))]) { try { await tgSendSound(env, ch); } catch (e) {} } } }
  { const f = await D.one(`SELECT value FROM settings WHERE key = 'tg_roles_v'`).catch(() => null);
    if (!f) { const t = (await secretGet(env, 'tg')) || {}; if (t.token) { // администратор (Линда) — только видит; телефон пиццерии — подтверждает
      const role = (code) => code === 'afb89a31816d' ? 'watch' : 'confirm';
      await secretSet(env, 'tg', Object.assign({}, t, { subcodes: (t.subcodes || []).map((x) => Object.assign({}, x, { role: x.role || role(x.code) })), subcode: null,
        subs: (t.subs || []).map((x) => Object.assign({}, x, { role: x.role || (/линд|linda|ლინდ/i.test(x.name || '') ? 'watch' : 'confirm') })) }));
      if (t.subcode === 'afb89a31816d') { const t2 = (await secretGet(env, 'tg')) || {}; await secretSet(env, 'tg', Object.assign({}, t2, { subcodes: [...(t2.subcodes || []), { code: 'afb89a31816d', at: t.subcode_at, role: 'watch' }] })); } }
      await D.run(`INSERT INTO settings (key, value) VALUES ('tg_roles_v', '1') ON CONFLICT(key) DO NOTHING`); } }
  { // «без …»: только отмеченные ингредиенты (лук, грибы, халапеньо, маслины); платные добавки без пепперони и ветчины
    await D.run('ALTER TABLE ingredients ADD COLUMN removable INTEGER NOT NULL DEFAULT 0').catch(() => {});
    const f = await D.one(`SELECT value FROM settings WHERE key = 'rm_v1'`).catch(() => null);
    if (!f) { const ing = await D.all(`SELECT id, name, unit FROM ingredients`).catch(() => []);
      const ok = ing.filter((i) => i.unit !== 'ml' && i.id !== 'olive_oil' && /ხახვ|лук|onion|შამპინიონ|шампиньон|гриб|mushroom|სოკო|ჯალაპენო|ხალაპენიო|халапеньо|jalape|ზეთისხილ|маслин|оливки|olive/i.test(i.name));
      await D.batch([...ok.map((i) => D.stmt('UPDATE ingredients SET removable = 1 WHERE id = ?', i.id)),
        D.stmt(`UPDATE addons SET active = 0 WHERE id IN ('pepperoni', 'ham')`),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('rm_v1', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {}); }
  }
  { // таблица владельца «Добавки и исключения» (дек. 2026): у каждой пиццы свои добавки и что можно убрать
    await D.run('CREATE TABLE IF NOT EXISTS product_mods (product_id TEXT NOT NULL, kind TEXT NOT NULL, ref TEXT NOT NULL, sort INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (product_id, kind, ref))').catch(() => {});
    const f = await D.one(`SELECT value FROM settings WHERE key = 'mods_v2'`).catch(() => null);
    if (!f) {
      const ING = await D.all('SELECT id, name, unit FROM ingredients WHERE archived = 0').catch(() => []);
      const has = (id) => ING.some((i) => i.id === id) ? id : null;
      const greenOl = (ING.find((i) => i.unit !== 'ml' && i.id !== 'olive_oil' && /მწვანე ზეთისხილ|зелён\w* олив|оливки зел/i.test(i.name)) || {}).id || null;
      const blackOl = (ING.find((i) => i.unit !== 'ml' && i.id !== 'olive_oil' && i.id !== greenOl && /შავი ზეთისხილ|маслин/i.test(i.name)) || {}).id || null;
      const rec = await D.all("SELECT r.ingredient_id AS i, AVG(r.qty) AS q FROM recipes r JOIN products p ON p.id = r.product_id WHERE p.category_id = 'pizza' GROUP BY r.ingredient_id").catch(() => []);
      const avg = (id, def) => { const r = rec.find((x) => x.i === id); return Math.max(5, Math.round(r ? r.q : def)); };
      // id, ru, ka, en, ингредиент, граммы, цена (тетри)
      const A = [
        ['mozz_half', '½ порции моцареллы', 'მოცარელა ½ პორცია', '½ portion mozzarella', has('mozz'), Math.round(avg('mozz', 160) / 2), 300],
        ['parmesan', 'Пармезан', 'პარმეზანი', 'Parmesan', has('parmesan'), avg('parmesan', 20), 300],
        ['onion', 'Красный лук', 'წითელი ხახვი', 'Red onion', has('onion_red'), avg('onion_red', 30), 150],
        ['mushrooms', 'Шампиньоны', 'შამპინიონი', 'Champignons', has('champ'), avg('champ', 60), 300],
        ['jalapeno', 'Халапеньо', 'ჰალაპენიო', 'Jalapeño', has('jalapeno'), avg('jalapeno', 25), 200],
        ['olives', 'Зелёные оливки', 'მწვანე ზეთისხილი', 'Green olives', greenOl, greenOl ? avg(greenOl, 30) : 30, 200],
        ['olives_black', 'Маслины', 'შავი ზეთისხილი', 'Black olives', blackOl, blackOl ? avg(blackOl, 30) : 30, 200],
        ['ham', 'Ветчина из индейки', 'ინდაურის ლორი', 'Turkey ham', has('ham_turkey'), avg('ham_turkey', 60), 350],
        ['dorblu', 'Дорблю', 'დორ ბლუ', 'Dor blue', has('dorblu'), avg('dorblu', 30), 400],
        ['cheddar', 'Чеддер', 'ჩედარი', 'Cheddar', has('cheddar'), avg('cheddar', 30), 300]];
      const st = A.map((a, n) => D.stmt(`INSERT INTO addons (id, name_ru, name_ka, name_en, ingredient_id, grams, price_tetri, sort, active) VALUES (?,?,?,?,?,?,?,?,1)
        ON CONFLICT(id) DO UPDATE SET name_ru = excluded.name_ru, name_ka = excluded.name_ka, name_en = excluded.name_en, ingredient_id = COALESCE(excluded.ingredient_id, addons.ingredient_id), sort = excluded.sort, active = 1`, a[0], a[1], a[2], a[3], a[4], a[5], a[6], n));
      st.push(D.stmt(`UPDATE addons SET active = 0 WHERE id NOT IN (${A.map(() => '?').join(',')})`, ...A.map((a) => a[0])));
      const M = 'mozz_half', PA = 'parmesan', ON = 'onion', MU = 'mushrooms', JA = 'jalapeno', GO = 'olives', BO = 'olives_black';
      const T = { // пицца: [добавки], [что можно убрать — id ингредиентов]
        pep: [[M, PA, ON, MU, JA], []],
        chorizo: [[M, PA, GO, ON, MU, JA], []],
        marg: [[PA, GO, BO, MU, JA], ['basil', 'tomato']],
        pepgrill: [[M, PA, GO, ON, MU, JA], []],
        diablo: [[M, PA, GO, ON, JA], ['jalapeno']],
        hawaii: [[M, PA, 'ham', JA], ['pineapple']],
        bbq: [[M, PA, ON, JA], ['onion_red', 'tomato']],
        chbbq: [[M, PA, JA], ['onion_red', 'tomato']],
        ranch: [[M, PA, MU, JA], ['onion_red', 'tomato']],
        five: [[M, 'dorblu', PA, 'cheddar'], ['dorblu']],
        carb: [[M, PA, MU, JA], ['champ']],
        tuna: [[M, PA, GO, ON, JA], [greenOl, 'onion_red'].filter(Boolean)],
        burger: [[PA, ON, JA], ['onion_red', 'sesame', 'pickles']],
        premium: [[M, PA, ON, JA], ['bacon', 'rucola']],
        salmon: [[], ['dill']] };
      for (const [pid, [ad, rm]] of Object.entries(T)) { st.push(D.stmt('DELETE FROM product_mods WHERE product_id = ?', pid));
        ad.forEach((r, n) => st.push(D.stmt('INSERT OR IGNORE INTO product_mods (product_id, kind, ref, sort) VALUES (?,?,?,?)', pid, 'add', r, n)));
        rm.forEach((r, n) => st.push(D.stmt('INSERT OR IGNORE INTO product_mods (product_id, kind, ref, sort) VALUES (?,?,?,?)', pid, 'rm', r, n))); }
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('mods_v2', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st).catch((e) => console.error('mods_v2', e && e.message));
    }
  }
  { // лишний дубль «სველი სალფეთქი» (создан вручную, нигде не используется) — по просьбе владельца убираем из списков; история прихода сохраняется
    const f = await D.one(`SELECT value FROM settings WHERE key = 'dup_wipes1'`).catch(() => null);
    if (!f) { const dups = await D.all(`SELECT i.id FROM ingredients i WHERE i.archived = 0 AND trim(i.name) = 'სველი სალფეთქი'
        AND NOT EXISTS (SELECT 1 FROM recipes r WHERE r.ingredient_id = i.id) AND NOT EXISTS (SELECT 1 FROM products p WHERE p.pack_ing = i.id) AND NOT EXISTS (SELECT 1 FROM ingredient_parts x WHERE x.child_id = i.id)`).catch(() => []);
      await D.batch([...dups.map((d) => D.stmt('UPDATE ingredients SET archived = 1 WHERE id = ?', d.id)), ...dups.map((d) => D.stmt('UPDATE addons SET ingredient_id = NULL WHERE ingredient_id = ?', d.id)),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('dup_wipes1', ?) ON CONFLICT(key) DO NOTHING`, JSON.stringify(dups.map((d) => d.id)))]).catch(() => {}); }
  }
  { // ветчина-добавка 4 ₾ / 40 г; оливки зелёные и маслины — свои позиции склада (ka · ru), лишние дубли оливок убираем из списков
    const f = await D.one(`SELECT value FROM settings WHERE key = 'olives_v1'`).catch(() => null);
    if (!f) { const ING = await D.all('SELECT i.id, i.name, i.unit, i.archived, (SELECT COUNT(*) FROM recipes r WHERE r.ingredient_id = i.id) AS used FROM ingredients i').catch(() => []);
      const oliv = ING.filter((i) => i.id !== 'olive_oil' && i.unit !== 'ml' && /ზეთისხილ|олив|маслин|olive/i.test(i.name));
      const isGreen = (i) => /მწვანე|зел[её]н|green/i.test(i.name);
      const pick = (L) => L.sort((a, b) => (b.used - a.used) || (a.archived - b.archived))[0];
      const green = pick(oliv.filter(isGreen)); const black = pick(oliv.filter((i) => !isGreen(i)));
      const st = [D.stmt(`UPDATE addons SET price_tetri = 400, grams = 40 WHERE id = 'ham'`)];
      const gid = green ? green.id : 'olive_green', bid = black ? black.id : 'olive_black';
      st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?, 'მწვანე ზეთისხილი · Оливки зелёные', 'g')`, gid), D.stmt(`UPDATE ingredients SET name = 'მწვანე ზეთისხილი · Оливки зелёные', archived = 0 WHERE id = ?`, gid));
      st.push(D.stmt(`INSERT OR IGNORE INTO ingredients (id, name, unit) VALUES (?, 'შავი ზეთისხილი · Маслины', 'g')`, bid), D.stmt(`UPDATE ingredients SET name = 'შავი ზეთისხილი · Маслины', archived = 0 WHERE id = ?`, bid));
      st.push(D.stmt(`UPDATE addons SET ingredient_id = ? WHERE id = 'olives'`, gid), D.stmt(`UPDATE addons SET ingredient_id = ? WHERE id = 'olives_black'`, bid));
      for (const i of oliv) if (i.id !== gid && i.id !== bid && !i.used) st.push(D.stmt('UPDATE ingredients SET archived = 1 WHERE id = ? AND NOT EXISTS (SELECT 1 FROM products p WHERE p.pack_ing = ingredients.id)', i.id));
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('olives_v1', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st).catch((e) => console.error('olives_v1', e && e.message)); }
  }
  { // круглые граммы добавок (владелец, дек. 2026); «Двойная моцарелла» и «Пепперони» как добавки — удалены (не добавляем)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'addons_g2'`).catch(() => null);
    if (!f) await D.batch([...Object.entries({ mozz_half: 70, parmesan: 15, onion: 20, mushrooms: 50, jalapeno: 30, dorblu: 15, cheddar: 40, olives: 30, olives_black: 30, ham: 40 }).map(([id, g]) => D.stmt('UPDATE addons SET grams = ? WHERE id = ?', g, id)),
      D.stmt(`DELETE FROM product_mods WHERE kind = 'add' AND ref IN ('mozz', 'pepperoni')`), D.stmt(`DELETE FROM addons WHERE id IN ('mozz', 'pepperoni')`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('addons_g2', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // «Суши и роллы» (пока нет в продаже) — последним разделом везде
    const f = await D.one(`SELECT value FROM settings WHERE key = 'sushi_last'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE categories SET sort = (SELECT COALESCE(MAX(sort), 0) + 10 FROM categories) WHERE id = 'sushi'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('sushi_last', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // все пиццы (и новые, например «с тунцом») — с коробкой, списание всегда
    const f = await D.one(`SELECT value FROM settings WHERE key = 'box_all2'`).catch(() => null);
    if (!f) await D.batch([D.stmt(`UPDATE products SET pack_ing = 'box', pack_mode = 'always' WHERE category_id = 'pizza' AND (pack_ing IS NULL OR pack_ing = '') AND EXISTS (SELECT 1 FROM ingredients WHERE id = 'box')`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('box_all2', '1') ON CONFLICT(key) DO NOTHING`)]).catch(() => {});
  }
  { // 07.12.2026: «Пепперони чоризо» теперь просто «Чоризо» (отдельная пицца, крупные ломтики чоризо)
    const done = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_name1'`);
    if (!done) await D.batch([D.stmt(`UPDATE products SET name_ru = 'Чоризо', name_ka = 'ჩორიზო', name_en = 'Chorizo' WHERE id = 'chorizo'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_name1', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // и ингредиент на складе: «Пепперони чоризо» → «Чоризо»
    const done = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_ing1'`);
    if (!done) await D.batch([D.stmt(`UPDATE ingredients SET name = replace(replace(replace(name, 'პეპერონი ჩორიზო', 'ჩორიზო'), 'Пепперони чоризо', 'Чоризо'), 'Pepperoni chorizo', 'Chorizo') WHERE name LIKE '%ჩორიზო%' OR name LIKE '%оризо%' OR name LIKE '%horizo%'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_ing1', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // склад: «Колбаса чоризо» / «ძეხვი ჩორიზო»
    const done = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_ing2'`);
    if (!done) await D.batch([D.stmt(`UPDATE ingredients SET name = 'ძეხვი ჩორიზო · Колбаса чоризо' WHERE id = 'chorizo' OR name IN ('ძეხვი ჩორიზო · Чоризо', 'ჩორიზო · Чоризо', 'Чоризо', 'ძეხვი ჩორიზო')`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_ing2', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // пицца «Чоризо»: в рецепте вместо пепперони — колбаса чоризо; состав на сайте и в меню
    const done = await D.one(`SELECT value FROM settings WHERE key = 'chorizo_rec1'`);
    if (!done) {
      const rec = await D.all(`SELECT ingredient_id, qty FROM recipes WHERE product_id = 'chorizo'`).catch(() => []);
      const pp = rec.find((r) => r.ingredient_id === 'pepp'), ch = rec.find((r) => r.ingredient_id === 'chorizo');
      const st = [];
      if (pp && ch) st.push(D.stmt(`UPDATE recipes SET qty = qty + ? WHERE product_id = 'chorizo' AND ingredient_id = 'chorizo'`, pp.qty), D.stmt(`DELETE FROM recipes WHERE product_id = 'chorizo' AND ingredient_id = 'pepp'`));
      else if (pp) st.push(D.stmt(`UPDATE recipes SET ingredient_id = 'chorizo' WHERE product_id = 'chorizo' AND ingredient_id = 'pepp'`));
      st.push(D.stmt(`UPDATE products SET desc_ka = 'ცომი, პიცის სოუსი, მოცარელა, ესპანური ჩორიზო', desc_ru = 'тесто, пицца-соус, моцарелла, испанская чоризо', desc_en = 'dough, pizza sauce, mozzarella, Spanish chorizo' WHERE id = 'chorizo'`),
        D.stmt(`INSERT INTO settings (key, value) VALUES ('chorizo_rec1', '1') ON CONFLICT(key) DO NOTHING`));
      await D.batch(st);
    }
  }
  await D.run('ALTER TABLE people ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0').catch(() => {}); // удалённые сотрудники
  { // 07.12.2026: владельцы (Анна Селиванова, Гиорги Катамадзе) — не сотрудники на зарплате, убираем из списка
    const done = await D.one(`SELECT value FROM settings WHERE key = 'people_owners_rm1'`);
    if (!done) await D.batch([D.stmt(`UPDATE people SET deleted = 1, active = 0 WHERE name LIKE '%Селиванова%' OR name LIKE '%Гиорги Катамадзе%' OR name LIKE '%Giorgi Katamadze%' OR name LIKE '%გიორგი ქათამაძე%'`),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('people_owners_rm1', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // 22.12.2026: директора на зарплате с 01.12.2026 — 6000 ₾ на руки каждому, подоходный и пенсия сверху (решение владельца)
    const done = await D.one(`SELECT value FROM settings WHERE key = 'directors_6000'`);
    if (!done) { const DIR = [['Георгий Катамадзе', "name LIKE '%Катамадзе%' OR name LIKE '%Katamadze%' OR name LIKE '%ქათამაძე%'"], ['Анна Селиванова', "name LIKE '%Селиванова%' OR name LIKE '%Selivanova%'"]]; const st = [];
      for (const [nm, w] of DIR) { const ex = await D.one(`SELECT id FROM people WHERE ${w} ORDER BY id LIMIT 1`);
        if (ex) st.push(D.stmt(`UPDATE people SET name = ?, position = 'Директор', pay_type = 'month', pay_amount_tetri = 600000, pay_is_net = 1, pension = 1, active = 1, deleted = 0, owner = 0, share_pool = 0, start_date = '2026-12-01' WHERE id = ?`, nm, ex.id));
        else st.push(D.stmt(`INSERT INTO people (name, position, pay_type, pay_amount_tetri, pay_is_net, pension, active, start_date, share_pool, owner) VALUES (?, 'Директор', 'month', 600000, 1, 1, 1, '2026-12-01', 0, 0)`, nm)); }
      st.push(D.stmt(`INSERT INTO settings (key, value) VALUES ('directors_6000', '1') ON CONFLICT(key) DO NOTHING`)); await D.batch(st); }
  }
  { // 22.12.2026: Анна Селиванова — коммерческий директор
    const done = await D.one(`SELECT value FROM settings WHERE key = 'anna_cd'`);
    if (!done) await D.batch([D.stmt(`UPDATE people SET position = 'Коммерческий директор' WHERE name LIKE '%Селиванова%' OR name LIKE '%Selivanova%'`), D.stmt(`INSERT INTO settings (key, value) VALUES ('anna_cd', '1') ON CONFLICT(key) DO NOTHING`)]);
  }
  { // 07.12.2026: компания сверху 2% не платит — пенсия только 2%, удерживается из зарплаты (по указанию владельца)
    const done = await D.one(`SELECT value FROM settings WHERE key = 'pension_er0'`);
    if (!done) { const t = await D.one(`SELECT value FROM settings WHERE key = 'tax'`); let v = {}; try { v = t ? JSON.parse(t.value) : {}; } catch (e) {} v.pensionEr = 0;
      await D.batch([D.stmt(`INSERT INTO settings (key, value) VALUES ('tax', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify(v)), D.stmt(`INSERT INTO settings (key, value) VALUES ('pension_er0', '1') ON CONFLICT(key) DO NOTHING`)]); }
  }
  await D.run(`UPDATE site_vis SET src = CASE src WHEN 'ig' THEN 'instagram' WHEN 'insta' THEN 'instagram' WHEN 'fb' THEN 'facebook' WHEN 'tg' THEN 'telegram' ELSE src END WHERE src IN ('ig','insta','fb','tg')`).catch(() => {}); // utm_source=ig из Instagram → «Instagram»
  { // 08.12.2026 (по просьбе владельца): удалённый тестовый раздел «cat-fbc2» убрать совсем; его товары (уже в архиве) — в «Дополнительно», продажи остаются
    const done = await D.one(`SELECT value FROM settings WHERE key = 'rm_cat_fbc2'`);
    if (!done) { const c = await D.one(`SELECT id, name_ru, active FROM categories WHERE id = 'cat-fbc2'`).catch(() => null);
      const st = [D.stmt(`INSERT INTO settings (key, value) VALUES ('rm_cat_fbc2', '1') ON CONFLICT(key) DO NOTHING`)];
      if (c && !c.active) st.unshift(D.stmt(`UPDATE products SET category_id = 'extras', archived = 1, active = 0 WHERE category_id = 'cat-fbc2'`), D.stmt(`DELETE FROM categories WHERE id = 'cat-fbc2'`));
      await D.batch(st);
      if (c && !c.active) await audit(env, null, 'category.purge', 'category', 'cat-fbc2', { name: c.name_ru }).catch(() => {}); }
  }
  { // 08.12.2026: поставщики (долги/оплаты) и банк (выписка TBC)
    await D.run(`CREATE TABLE IF NOT EXISTS suppliers (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE COLLATE NOCASE, phone TEXT, items TEXT, n INTEGER NOT NULL DEFAULT 0, last_at TEXT)`);
    for (const c of ['tin TEXT', 'iban TEXT', 'terms TEXT', 'note TEXT', 'active INTEGER NOT NULL DEFAULT 1']) await D.run('ALTER TABLE suppliers ADD COLUMN ' + c).catch(() => {});
    await D.run(`CREATE TABLE IF NOT EXISTS sup_docs (id INTEGER PRIMARY KEY AUTOINCREMENT, supplier_id INTEGER NOT NULL, date TEXT NOT NULL, kind TEXT NOT NULL, amount_tetri INTEGER NOT NULL, method TEXT, invoice TEXT, note TEXT, source TEXT,
      bank_tx_id INTEGER, cash_move_id INTEGER, staff_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')), deleted INTEGER NOT NULL DEFAULT 0)`);
    await D.run(`CREATE TABLE IF NOT EXISTS bank_tx (id INTEGER PRIMARY KEY AUTOINCREMENT, ukey TEXT NOT NULL UNIQUE, date TEXT NOT NULL, amount_tetri INTEGER NOT NULL, currency TEXT NOT NULL DEFAULT 'GEL', partner TEXT, partner_iban TEXT, partner_tin TEXT,
      descr TEXT, doc_no TEXT, kind TEXT NOT NULL DEFAULT 'unknown', ref TEXT, month TEXT, auto INTEGER NOT NULL DEFAULT 1, note TEXT, import_id INTEGER, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    await D.run(`CREATE TABLE IF NOT EXISTS bank_rules (key TEXT PRIMARY KEY, kind TEXT NOT NULL, ref TEXT, add_exp INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now')))`);
    await D.run(`CREATE TABLE IF NOT EXISTS bank_imports (id INTEGER PRIMARY KEY AUTOINCREMENT, at TEXT NOT NULL DEFAULT (datetime('now')), staff_id INTEGER, file TEXT, rows INTEGER, added INTEGER, period_from TEXT, period_to TEXT, account TEXT)`);
    await D.run('ALTER TABLE expenses ADD COLUMN bank_tx_id INTEGER').catch(() => {});
    await D.run('ALTER TABLE platform_invoices ADD COLUMN paid_tx INTEGER').catch(() => {});
  }
  { // 08.12.2026: поставщики из таблицы владельца (პროდუქტიდისტრიბუცია.xlsx) — старая база поставщиков заменена (кроме тех, по кому уже есть долги/оплаты)
    await D.run('ALTER TABLE suppliers ADD COLUMN products TEXT').catch(() => {});
    if (!(await D.one(`SELECT value FROM settings WHERE key = 'sup_import_v1'`))) {
      const ings = await D.all('SELECT id, name FROM ingredients WHERE COALESCE(archived, 0) = 0');
      const used = new Set((await D.all('SELECT DISTINCT supplier_id FROM sup_docs WHERE deleted = 0')).map((r) => r.supplier_id));
      const old = await D.all('SELECT id, name FROM suppliers'); const keepIds = []; let removed = 0;
      for (const o of old) { const isNew = SUP_IMPORT.some(([n]) => normName(n) === normName(o.name)); if (used.has(o.id) || isNew) keepIds.push(o.id); else { await D.run('DELETE FROM suppliers WHERE id = ?', o.id); removed++; } }
      const rep = [];
      for (const [name, phone, prods] of SUP_IMPORT) {
        const ids = [...new Set(prods.flatMap((p) => supMatch(p, ings)))]; rep.push({ name, matched: ids.length, of: prods.length });
        const ex = (await D.all('SELECT id, name FROM suppliers')).find((x) => normName(x.name) === normName(name));
        if (ex) await D.run('UPDATE suppliers SET name = ?, phone = ?, items = ?, products = ? WHERE id = ?', name, phone || null, JSON.stringify(ids), JSON.stringify(prods), ex.id);
        else await D.run('INSERT INTO suppliers (name, phone, items, products, n, terms) VALUES (?,?,?,?,0,?)', name, phone || null, JSON.stringify(ids), JSON.stringify(prods), 'flex');
      }
      await audit(env, null, 'supplier.import', 'supplier', null, { removed, kept_with_docs: keepIds.length, imported: SUP_IMPORT.length, rep }).catch(() => {});
      await D.run(`INSERT INTO settings (key, value) VALUES ('sup_import_v1', ?) ON CONFLICT(key) DO NOTHING`, JSON.stringify({ removed, imported: SUP_IMPORT.length }));
    }
  }
  { // 08.12.2026: НДС по строкам прихода (местные овощи — без НДС), поставщик/накладная в движениях; у поставщика — «цены с НДС» по умолчанию
    for (const c of ['vat INTEGER', 'supplier TEXT', 'invoice TEXT']) await D.run('ALTER TABLE stock_moves ADD COLUMN ' + c).catch(() => {});
    await D.run('ALTER TABLE suppliers ADD COLUMN vat INTEGER NOT NULL DEFAULT 1').catch(() => {});
    if (!(await D.one(`SELECT value FROM settings WHERE key = 'sup_vat_v1'`))) { for (const x of await D.all('SELECT id, name FROM suppliers')) if (/სურსათი/.test(x.name)) await D.run('UPDATE suppliers SET vat = 0 WHERE id = ?', x.id);
      await D.run(`INSERT INTO settings (key, value) VALUES ('sup_vat_v1', '1') ON CONFLICT(key) DO NOTHING`); }
  }
  if (!(await D.one(`SELECT value FROM settings WHERE key = 'site_closed_v1'`))) { // 08.12.2026 18:09 — владелец: печь сломалась, закрыть сайт до его команды (только рабочая база, не тестовая)
    if ((await D.one('SELECT COUNT(*) AS n FROM orders')).n > 50) await D.run(`INSERT INTO settings (key, value) VALUES ('site_closed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ on: true, since: new Date().toISOString() }));
    await D.run(`INSERT INTO settings (key, value) VALUES ('site_closed_v1', '1') ON CONFLICT(key) DO NOTHING`);
  }
  if (!(await D.one(`SELECT value FROM settings WHERE key = 'site_reopen_v1'`))) { // 09.12.2026 18:00 — владелец: печь починили, сайт снова принимает заказы
    await D.run(`INSERT INTO settings (key, value) VALUES ('site_closed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ on: false, since: null }));
    await D.run(`INSERT INTO settings (key, value) VALUES ('site_reopen_v1', '1') ON CONFLICT(key) DO NOTHING`);
    await audit(env, null, 'site.reopened', 'settings', 'site_closed', { by: 'owner request 09.12 18:00' }).catch(() => {});
  }
  if (!(await D.one(`SELECT value FROM settings WHERE key = 'site_hol_0102'`))) { // 02.01.2027 08:15 — владелец: 1–2 января не работаем, заказы с сайта не принимать до 3 января (откроемся сами в 11:00)
    if ((await D.one('SELECT COUNT(*) AS n FROM orders')).n > 50) await D.run(`INSERT INTO settings (key, value) VALUES ('site_closed', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, JSON.stringify({ on: true, since: new Date().toISOString(), reason: 'holiday', until: '2027-01-03T07:00:00Z' }));
    await D.run(`INSERT INTO settings (key, value) VALUES ('site_hol_0102', '1') ON CONFLICT(key) DO NOTHING`);
  }
  { // 19.12.2026 владелец: цены добавок Wolt и Glovo = цена сайта + 1 ₾ (каждая добавка)
    const f = await D.one(`SELECT value FROM settings WHERE key = 'plat_add1'`).catch(() => null);
    if (!f) await D.batch([D.stmt('UPDATE addons SET price_wolt_tetri = price_tetri + 100, price_glovo_tetri = price_tetri + 100'),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('plat_add1', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('plat_add1', e && e.message));
  }
  { // 21.12.2026 владелец: в комбо №1 «Премиум» пиццы «Премиум» нет → «5 сыров» + С лососем + Coca-Cola + Fuse Tea; новое фото, цена по правилу (2 пиццы −2%), включить
    const f = await D.one(`SELECT value FROM settings WHERE key = 'prem_five'`).catch(() => null);
    if (!f) { const c = COMBO_SETS.find((x) => x.id === 'prem2'); const ids = c.items;
      const nm = Object.fromEntries((await D.all(`SELECT id, name_ru, name_ka, name_en FROM products WHERE id IN (${ids.map(() => '?').join(',')})`, ...ids)).map((x) => [x.id, x]));
      if (ids.every((id) => nm[id])) { const pr = (await comboPrices(env, [ids]))[0];
        const slots = ids.map((id) => ({ ka: nm[id].name_ka || nm[id].name_ru, en: nm[id].name_en || nm[id].name_ru, ru: nm[id].name_ru, ids: [id], extra: {} }));
        await D.batch([D.stmt(`UPDATE combos SET slots = ?, price_tetri = ?, photo = ?, desc_ru = ?, desc_ka = ?, desc_en = ?, active = 1 WHERE id = 'prem2'`, JSON.stringify(slots), pr.price, c.photo, setDesc(nm, ids, 'ru'), setDesc(nm, ids, 'ka'), setDesc(nm, ids, 'en')),
          D.stmt(`INSERT INTO settings (key, value) VALUES ('prem_five', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('prem_five', e && e.message)); } }
  }
  { // 28.12.2026 аудит: опечатки в составе пицц на сайте (пробелы после запятой, заглавные, «Green olives», «Мята»); меняем только если текст не правили вручную
    const f = await D.one(`SELECT value FROM settings WHERE key = 'desc_typo1'`).catch(() => null);
    if (!f) await D.batch([
      D.stmt(`UPDATE products SET desc_ru = ? WHERE id = ? AND desc_ru = ?`, "тесто, белый соус, моцарелла, пармезан, дор блю, фета, чеддер, мята", 'five', "тесто, белый соус, моцарелла, пармезан, дор блю, фета, чеддер, Мята"),
      D.stmt(`UPDATE products SET desc_en = ? WHERE id = ? AND desc_en = ?`, "dough, white sauce, mozzarella, parmesan, Dor Blue, feta, cheddar, mint", 'five', "dough, white sauce, mozzarella, parmesan, dor blue, feta, cheddar, Mint"),
      D.stmt(`UPDATE products SET desc_ru = ? WHERE id = ? AND desc_ru = ?`, "тесто, пицца-соус, моцарелла, красный лук, тунец, зелёные оливки", 'tuna', "тесто, пицца-соус, моцарелла, красный лук, тунец,оливки"),
      D.stmt(`UPDATE products SET desc_en = ? WHERE id = ? AND desc_en = ?`, "dough, pizza sauce, mozzarella, red onion, tuna, green olives", 'tuna', "dough, pizza sauce, mozzarella, red onion, tuna,Green olives"),
      D.stmt(`UPDATE products SET desc_ka = ? WHERE id = ? AND desc_ka = ?`, "ცომი, პიცის სოუსი, მოცარელა, წითელი ხახვი, თინუსი, მწვანე ზეთისხილი", 'tuna', "ცომი, პიცის სოუსი, მოცარელა, წითელი ხახვი, თინუსი,მწვანე ზეთისხილი"),
      D.stmt(`UPDATE products SET desc_ru = ? WHERE id = ? AND desc_ru = ?`, "тесто, пицца-соус, моцарелла, красный лук, огурец, говядина, чеддер, бургерный соус, кунжут", 'burger', "тесто, пицца-соус, моцарелла, красный лук, огурец, говядина, чеддер,Бургерный соус , кунжут"),
      D.stmt(`UPDATE products SET desc_ka = ? WHERE id = ? AND desc_ka = ?`, "ცომი, პიცის სოუსი, მოცარელა, წითელი ხახვი, კიტრი, საქონლის ხორცი, ჩედარი, ბურგერის სოუსი, სეზამი", 'burger', "ცომი, პიცის სოუსი, მოცარელა, ხახვი, კიტრი, საქონლის ხორცი, ჩედარი, ბურგერის სოუსი, სეზამი"),
      D.stmt(`INSERT INTO settings (key, value) VALUES ('desc_typo1', '1') ON CONFLICT(key) DO NOTHING`)]).catch((e) => console.log('desc_typo1', e && e.message));
  }
  await D.run(`INSERT INTO settings (key, value) VALUES ('schema_mark', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, SCHEMA_MARK);
  schemaReady.add(env.DB);
}

// ───────── Онлайн-оплата картой: TBC E-Commerce или Bank of Georgia ─────────
// Ключи банка (client_id, client_secret, apikey) хранятся только в базе, в таблице secrets, и никогда не отдаются наружу — даже в админку.
// Клиент платит на странице банка; данные карты к нам не попадают. «Оплачено» ставим ТОЛЬКО после того, как сами спросили банк о статусе
// (уведомлению от банка не верим на слово — по нему лишь идём проверять).
const PAY_TTL_MIN = 30; // неоплаченный онлайн-заказ закрывается через 30 минут
async function payGw(env) { const g = (await secretGet(env, 'paygw')) || {}; return Object.assign({ bank: 'tbc', client_id: '', client_secret: '', apikey: '', on: false }, g); }
const gwReady = (g) => !!(g.client_id && g.client_secret && (g.bank !== 'tbc' || g.apikey));
const PAY_HTTP_TIMEOUT = 15000;
async function bankFetch(url, opt) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), PAY_HTTP_TIMEOUT);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal }, opt)); const txt = await r.text(); let d = null; try { d = txt ? JSON.parse(txt) : {}; } catch (e) { d = { raw: txt.slice(0, 300) }; }
    if (!r.ok) { const m = (d && (d.detail || d.message || d.title || d.error_description || d.error || d.raw)) || ''; throw new HttpError(502, 'bank_error', `Банк ответил ошибкой ${r.status}${m ? ': ' + String(m).slice(0, 160) : ''}`); }
    return d;
  } catch (e) { if (e instanceof HttpError) throw e; throw new HttpError(502, 'bank_unreachable', 'Банк не отвечает: ' + String(e && e.message || e).slice(0, 120)); }
  finally { clearTimeout(t); }
}
const BANKS = {
  tbc: {
    name: 'TBC Bank',
    async token(g) { const d = await bankFetch('https://api.tbcbank.ge/v1/tpay/access-token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', apikey: g.apikey }, body: new URLSearchParams({ client_id: g.client_id, client_secret: g.client_secret }).toString() });
      if (!d.access_token) throw new HttpError(502, 'bank_auth', 'TBC не выдал доступ — проверьте client_id, client_secret и apikey'); return d.access_token; },
    async create(g, tok, x) {
      const a = Number((x.amount / 100).toFixed(2));
      const d = await bankFetch('https://api.tbcbank.ge/v1/tpay/payments', { method: 'POST', headers: { 'content-type': 'application/json', apikey: g.apikey, authorization: 'Bearer ' + tok },
        body: JSON.stringify({ amount: { currency: 'GEL', total: a, subTotal: a, tax: 0, shipping: 0 }, returnurl: x.returnUrl, callbackUrl: x.callbackUrl, merchantPaymentId: x.ref, extra: x.ref.slice(0, 25), expirationMinutes: 12, language: x.lang === 'ka' ? 'KA' : 'EN', description: String(x.desc || '').replace(/[^\x20-\x7E]/g, '').slice(0, 30), skipInfoMessage: true }) });
      const u = (d.links || []).find((l) => l.rel === 'approval_url'); if (!d.payId || !u) throw new HttpError(502, 'bank_error', 'TBC не вернул ссылку на оплату');
      return { ext: d.payId, url: u.uri };
    },
    async status(g, tok, ext) {
      const d = await bankFetch('https://api.tbcbank.ge/v1/tpay/payments/' + encodeURIComponent(ext), { headers: { apikey: g.apikey, authorization: 'Bearer ' + tok } });
      const s = String(d.status || ''); const amt = Math.round(Number(d.amount || 0) * 100);
      return { state: s === 'Succeeded' ? 'paid' : (s === 'Failed' || s === 'Expired') ? 'failed' : (s === 'Returned' || s === 'PartialReturned') ? 'refunded' : 'pending', amount: amt, refunded: Math.round(Number(d.returnedAmount || 0) * 100), method: d.paymentMethod != null ? String(d.paymentMethod) : null, raw: s };
    },
    async refund(g, tok, ext, amount) { await bankFetch(`https://api.tbcbank.ge/v1/tpay/payments/${encodeURIComponent(ext)}/cancel`, { method: 'POST', headers: { 'content-type': 'application/json', apikey: g.apikey, authorization: 'Bearer ' + tok }, body: JSON.stringify({ amount: Number((amount / 100).toFixed(2)) }) }); }
  },
  flitt: {
    name: 'Flitt',
    // подпись Flitt: sha1(секрет|значения всех непустых полей по алфавиту ключей)
    async sign(g, req) { const v = [g.client_secret]; for (const k of Object.keys(req).sort()) { if (k === 'signature' || k === 'response_signature_string') continue; const x = req[k]; if (x === '' || x == null) continue; v.push(String(x)); }
      const h = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(v.join('|'))); return [...new Uint8Array(h)].map((b) => b.toString(16).padStart(2, '0')).join(''); },
    async call(g, path, req) { req.merchant_id = Number(g.client_id); req.signature = await BANKS.flitt.sign(g, req);
      const d = await bankFetch('https://pay.flitt.com/api/' + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ request: req }) }); const r = (d && d.response) || {};
      if (r.response_status !== 'success') throw new HttpError(502, 'bank_error', 'Flitt: ' + String(r.error_message || 'ошибка') + (r.error_code ? ' (' + r.error_code + ')' : '')); return r; },
    async token(g) { // у Flitt нет входа — проверяем ключи запросом статуса несуществующего заказа: «нет такого заказа» = ключи верные
      try { await BANKS.flitt.call(g, 'status/order_id', { order_id: 'PRPROBE' + randomHex(4) }); }
      catch (e) { if (/signature|merchant|1007|1013|1014|1011/i.test(e.message)) throw new HttpError(502, 'bank_auth', 'Flitt не принял ключи — проверьте Merchant ID и Secret key (' + e.message.replace(/^Flitt: /, '') + ')'); if (e.code === 'bank_unreachable') throw e; }
      return 'ok'; },
    async create(g, tok, x) {
      const r = await BANKS.flitt.call(g, 'checkout/url', { order_id: x.ref, order_desc: String(x.desc || 'Pizza Room').slice(0, 1024), amount: x.amount, currency: 'GEL', response_url: x.returnUrl, server_callback_url: x.callbackUrl, lang: ['ka', 'ru', 'en'].includes(x.lang) ? x.lang : 'en', lifetime: PAY_TTL_MIN * 60 });
      if (!r.checkout_url) throw new HttpError(502, 'bank_error', 'Flitt не вернул ссылку на оплату');
      const t = /[?&]token=([a-f0-9]{40})(?:&|$)/i.exec(r.checkout_url); return { ext: x.ref, url: r.checkout_url, token: t ? t[1] : null }; // токен — для формы оплаты прямо на нашем сайте
    },
    async status(g, tok, ext) {
      const r = await BANKS.flitt.call(g, 'status/order_id', { order_id: ext }); const s = String(r.order_status || '');
      return { state: s === 'approved' ? 'paid' : (s === 'declined' || s === 'expired') ? 'failed' : s === 'reversed' ? 'refunded' : 'pending', amount: Number(r.actual_amount || r.amount || 0), refunded: Number(r.reversal_amount || 0), method: r.payment_system || null, raw: s };
    },
    async refund(g, tok, ext, amount) { const r = await BANKS.flitt.call(g, 'reverse/order_id', { order_id: ext, amount, currency: 'GEL' }); if (r.reverse_status && r.reverse_status !== 'approved') throw new HttpError(502, 'bank_error', 'Flitt не провёл возврат: ' + r.reverse_status); }
  },
  bog: {
    name: 'Bank of Georgia',
    async token(g) { const d = await bankFetch('https://oauth2.bog.ge/auth/realms/bog/protocol/openid-connect/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + btoa(g.client_id + ':' + g.client_secret) }, body: 'grant_type=client_credentials' });
      if (!d.access_token) throw new HttpError(502, 'bank_auth', 'Bank of Georgia не выдал доступ — проверьте client_id и client_secret'); return d.access_token; },
    async create(g, tok, x) {
      const a = Number((x.amount / 100).toFixed(2));
      const d = await bankFetch('https://api.bog.ge/payments/v1/ecommerce/orders', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok, 'accept-language': x.lang === 'ka' ? 'ka' : 'en', 'idempotency-key': crypto.randomUUID() },
        body: JSON.stringify({ callback_url: x.callbackUrl, external_order_id: x.ref, ttl: 15, purchase_units: { currency: 'GEL', total_amount: a, basket: [{ product_id: 'order', description: String(x.desc || 'Pizza Room').slice(0, 60), quantity: 1, unit_price: a }] }, redirect_urls: { success: x.returnUrl, fail: x.returnUrl } }) });
      const u = d._links && d._links.redirect && d._links.redirect.href; if (!d.id || !u) throw new HttpError(502, 'bank_error', 'Bank of Georgia не вернул ссылку на оплату');
      return { ext: d.id, url: u };
    },
    async status(g, tok, ext) {
      const d = await bankFetch('https://api.bog.ge/payments/v1/receipt/' + encodeURIComponent(ext), { headers: { authorization: 'Bearer ' + tok } });
      const k = String((d.order_status && d.order_status.key) || ''); const pu = d.purchase_units || {};
      return { state: k === 'completed' ? 'paid' : k === 'rejected' ? 'failed' : (k === 'refunded' || k === 'refunded_partially') ? 'refunded' : 'pending', amount: Math.round(Number(pu.transfer_amount || 0) * 100), refunded: Math.round(Number(pu.refund_amount || 0) * 100), method: (d.payment_detail && d.payment_detail.transfer_method && d.payment_detail.transfer_method.key) || null, raw: k };
    },
    async refund(g, tok, ext, amount) { await bankFetch('https://api.bog.ge/payments/v1/payment/refund/' + encodeURIComponent(ext), { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + tok, 'idempotency-key': crypto.randomUUID() }, body: JSON.stringify({ amount: Number((amount / 100).toFixed(2)) }) }); }
  }
};
const payOrigin = (request) => { const u = new URL(request.url); return /^(localhost|127\.0\.0\.1)$/.test(u.hostname) ? u.origin : 'https://' + u.host; };
// новый платёж в банке: order_id = null — тестовый платёж владельца на 1 ₾
async function payStart(env, request, { orderId, amount, lang, desc, back }) {
  const g = await payGw(env); if (!gwReady(g)) fail(409, 'no_gateway', 'Онлайн-оплата не настроена');
  const B = BANKS[g.bank]; const ref = 'PR' + randomHex(9).toUpperCase(); const o = payOrigin(request);
  const r = await db(env).run('INSERT INTO online_pays (order_id, bank, ref, amount_tetri, status) VALUES (?,?,?,?,?)', orderId, g.bank, ref, amount, 'created');
  const pid = r.last_row_id;
  try {
    const tok = await B.token(g);
    const x = await B.create(g, tok, { amount, ref, lang, desc, returnUrl: o + back, callbackUrl: o + '/api/pay/cb?ref=' + ref });
    if (!/^https:\/\//i.test(String(x.url || ''))) throw new Error('bank returned a non-https payment page');
    await db(env).run('UPDATE online_pays SET ext_id = ?, pay_url = ? WHERE id = ?', x.ext, x.url, pid)
      .catch(() => db(env).run('UPDATE online_pays SET ext_id = ? WHERE id = ?', x.ext, pid)); // старая база без колонки pay_url — оплата всё равно идёт
    return { pid, ref, url: x.url, token: x.token || null };
  } catch (e) { await db(env).run(`UPDATE online_pays SET status = 'failed', note = ? WHERE id = ?`, String(e && e.message || e).slice(0, 200), pid); throw e; }
}
// спросить банк и записать итог. Возвращает актуальную строку платежа.
async function payCheck(env, p) {
  if (!p || !p.ext_id || p.status === 'refunded') return p;
  const g = await payGw(env); if (!gwReady(g) || g.bank !== p.bank) return p;
  const B = BANKS[p.bank]; const D = db(env);
  await D.run(`UPDATE online_pays SET checked_at = datetime('now') WHERE id = ?`, p.id);
  const s = await B.status(g, await B.token(g), p.ext_id);
  if (s.state === 'paid' && p.status !== 'paid') {
    if (s.amount + 1 < p.amount_tetri) { await D.run(`UPDATE online_pays SET note = ? WHERE id = ?`, `Банк подтвердил меньшую сумму: ${(s.amount / 100).toFixed(2)} ₾`, p.id); await notify(env, `⚠️ Онлайн-оплата ${p.ref}: банк подтвердил ${(s.amount / 100).toFixed(2)} ₾ вместо ${(p.amount_tetri / 100).toFixed(2)} ₾. Проверьте в админке → Онлайн-оплата.`); return D.one('SELECT * FROM online_pays WHERE id = ?', p.id); }
    const ch = await D.run(`UPDATE online_pays SET status = 'paid', paid_at = datetime('now'), method = ? WHERE id = ? AND status != 'paid'`, s.method, p.id);
    if (ch.changes && p.order_id) {
      await D.run(`UPDATE orders SET pay_state = 'paid' WHERE id = ? AND status = 'open'`, p.order_id);
      const o = await loadOrder(env, p.order_id);
      if (o.status === 'cancelled') { // оплата пришла, когда заказ уже закрыт — сразу возвращаем деньги
        try { await payRefund(env, Object.assign({}, p, { status: 'paid' }), null, 'Оплата пришла после закрытия заказа'); } catch (e) { await notify(env, `⚠️ Оплата ${(s.amount / 100).toFixed(2)} ₾ пришла по закрытому заказу №${o.id}. Верните вручную: админка → Онлайн-оплата.`); }
        return D.one('SELECT * FROM online_pays WHERE id = ?', p.id);
      }
      const tL = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
      const w = o.want_at ? new Date(Date.parse(o.want_at.replace(' ', 'T') + 'Z') + 4 * 3600e3).toISOString() : null;
      await audit(env, null, 'site.paid_online', 'order', o.id, { ref: p.ref, bank: p.bank, amount_tetri: s.amount });
      await notifyOrderFull(env, o, `🍕 <b>Pizza Room · новый заказ с сайта №${o.id}</b> — 💳 ОПЛАЧЕН ОНЛАЙН (${BANKS[p.bank].name})`);
    } else if (ch.changes) await notify(env, `✅ Тестовая онлайн-оплата ${(s.amount / 100).toFixed(2)} ₾ прошла (${BANKS[p.bank].name}). Верните её в админке → Онлайн-оплата.`);
  } else if (s.state === 'failed' && p.status === 'created') {
    await D.run(`UPDATE online_pays SET status = 'failed', note = ? WHERE id = ?`, 'Банк: ' + s.raw, p.id);
    if (p.order_id) await D.run(`UPDATE orders SET pay_state = 'failed', status = 'cancelled', cancelled_at = ?, cancel_reason = 'Онлайн-оплата не прошла' WHERE id = ? AND status = 'open' AND accepted_at IS NULL AND COALESCE(pay_state, '') = 'pending'`, isoNow(), p.order_id);
  } else if (s.state === 'refunded' && p.status !== 'refunded') {
    await D.run(`UPDATE online_pays SET status = 'refunded', refunded_tetri = ?, refunded_at = COALESCE(refunded_at, datetime('now')) WHERE id = ?`, s.refunded || p.amount_tetri, p.id);
    if (p.order_id) await D.run(`UPDATE orders SET pay_state = 'refunded' WHERE id = ? AND status NOT IN ('paid','cancelled')`, p.order_id);
  }
  return D.one('SELECT * FROM online_pays WHERE id = ?', p.id);
}
async function payRefund(env, p, staffId, why) {
  if (!p || p.status !== 'paid') fail(409, 'not_paid', 'Возвращать нечего: платёж не оплачен или уже возвращён');
  const g = await payGw(env); if (!gwReady(g) || g.bank !== p.bank) fail(409, 'no_gateway', 'Онлайн-оплата не настроена для этого банка');
  const B = BANKS[p.bank]; await B.refund(g, await B.token(g), p.ext_id, p.amount_tetri);
  await db(env).run(`UPDATE online_pays SET status = 'refunded', refunded_tetri = ?, refunded_at = datetime('now'), note = ? WHERE id = ?`, p.amount_tetri, String(why || '').slice(0, 200), p.id);
  if (p.order_id) await db(env).run(`UPDATE orders SET pay_state = 'refunded' WHERE id = ? AND status NOT IN ('paid','cancelled')`, p.order_id); // закрытый заказ «заморожен» — итог виден в online_pays
  await audit(env, staffId, 'pay.refund', 'online_pay', p.id, { ref: p.ref, order_id: p.order_id, amount_tetri: p.amount_tetri, why });
  await notify(env, `↩️ Возврат онлайн-оплаты ${(p.amount_tetri / 100).toFixed(2)} ₾${p.order_id ? ' по заказу №' + p.order_id : ' (тестовый платёж)'}. ${why || ''}`);
}
// неоплаченные онлайн-заказы: через 10 минут спрашиваем банк сами, через 30 минут закрываем
async function paySweep(env) {
  const rows = await db(env).all(`SELECT p.* FROM online_pays p WHERE p.status = 'created' AND p.created_at < datetime('now', '-10 minutes') AND (p.checked_at IS NULL OR p.checked_at < datetime('now', '-2 minutes')) ORDER BY p.id LIMIT 3`);
  for (const p of rows) { let q = p; try { q = await payCheck(env, p); } catch (e) {}
    if (q && q.status === 'created' && Date.parse(p.created_at.replace(' ', 'T') + 'Z') < Date.now() - PAY_TTL_MIN * 60e3) {
      await db(env).run(`UPDATE online_pays SET status = 'failed', note = 'Не оплачен за ${PAY_TTL_MIN} минут' WHERE id = ? AND status = 'created'`, p.id);
      if (p.order_id) await db(env).run(`UPDATE orders SET pay_state = 'failed', status = 'cancelled', cancelled_at = ?, cancel_reason = 'Онлайн-оплата не завершена' WHERE id = ? AND status = 'open' AND COALESCE(pay_state, '') = 'pending'`, isoNow(), p.order_id);
    } }
}
// уведомление банка: только повод проверить статус у самого банка
const gwLocked = (g) => !!(g.checked && gwReady(g)); // ключи проверены связью с банком — дальше только с PIN
on('POST', '/api/pay/cb', null, async ({ env, url }) => {
  const ref = String(url.searchParams.get('ref') || '').slice(0, 40); const p = ref ? await db(env).one('SELECT * FROM online_pays WHERE ref = ?', ref) : null;
  if (p && p.status !== 'refunded') { try { await payCheck(env, p); } catch (e) { console.error('pay_cb', e && e.message); } }
  return { ok: true };
});
on('GET', '/api/paygw', 'settings.edit', async ({ env, me, request }) => {
  ownerOnly(me); const g = await payGw(env); const o = payOrigin(request);
  const list = await db(env).all(`SELECT p.*, o.customer_name, o.status AS order_status FROM online_pays p LEFT JOIN orders o ON o.id = p.order_id ORDER BY p.id DESC LIMIT 60`);
  const S = await getSettings(env); const c = S.company || {};
  return { locked: gwLocked(g), embed: !!g.embed, bank: g.bank, client_id: g.client_id, has_secret: !!g.client_secret, has_apikey: !!g.apikey, on: !!g.on && gwReady(g), ready: gwReady(g), checked: g.checked || null,
    callback: o + '/api/pay/cb', return_url: o + '/', legal: ['terms', 'refund', 'privacy'].map((k) => o + '/' + k), company_ok: !!(c.tin && c.addr_ka), list };
});
on('PUT', '/api/paygw', 'settings.edit', async ({ env, me, body }) => {
  ownerOnly(me); const g = await payGw(env);
  // защита ключей: проверенные ключи меняются только с PIN владельца; неверный PIN — в журнал и в Telegram, после 3 ошибок за час — блок на час
  const touches = (body.bank != null && body.bank !== g.bank) || (body.client_id != null && String(body.client_id).trim() !== g.client_id) || !!body.client_secret || !!body.apikey;
  if (touches && gwLocked(g)) {
    const bad = await db(env).one(`SELECT COUNT(*) AS n FROM audit_log WHERE action = 'paygw.pin_failed' AND ts > datetime('now', '-1 hour')`);
    if (bad && bad.n >= 3) fail(429, 'pin_locked', 'Слишком много неверных PIN — изменение ключей заблокировано на час');
    if (!body.pin) fail(403, 'pin_required', 'Ключи защищены: нужен ваш PIN');
    if (await hashPin(String(body.pin), me.pin_salt) !== me.pin_hash) {
      await audit(env, me.id, 'paygw.pin_failed', 'settings', 'paygw', {});
      await notify(env, `⚠️ Неверный PIN при попытке изменить ключи онлайн-оплаты (${me.name}).`);
      fail(403, 'bad_pin', 'Неверный PIN — попытка записана и отправлена владельцу');
    }
  }
  if (body.bank != null) { if (!['tbc', 'bog', 'flitt'].includes(body.bank)) fail(400, 'bad_bank', 'Банк: TBC, Bank of Georgia или Flitt'); if (body.bank !== g.bank) { g.bank = body.bank; g.on = false; g.checked = null; } }
  const clean = (v, n) => { const s = String(v || '').trim(); if (s.length > 300 || /\s/.test(s)) fail(400, 'bad_' + n, 'Проверьте поле ' + n + ': без пробелов'); return s; };
  if (body.client_id != null) { const v = clean(body.client_id, 'client_id'); if (v !== g.client_id) { g.client_id = v; g.on = false; g.checked = null; } }
  if (body.client_secret) { g.client_secret = clean(body.client_secret, 'client_secret'); g.on = false; g.checked = null; }
  if (body.apikey) { g.apikey = clean(body.apikey, 'apikey'); g.on = false; g.checked = null; }
  if (body.on === true) {
    if (!gwReady(g)) fail(400, 'not_ready', g.bank === 'tbc' ? 'Сначала введите client_id, client_secret и apikey' : g.bank === 'flitt' ? 'Сначала введите Merchant ID и Secret key' : 'Сначала введите client_id и client_secret');
    if (!g.checked) fail(400, 'not_checked', 'Сначала нажмите «Проверить связь с банком»');
    const c = (await getSettings(env)).company || {}; if (!c.tin || !c.addr_ka) fail(400, 'no_company', 'Сначала заполните реквизиты компании (ID и юридический адрес)');
    g.on = true;
  } else if (body.on === false) g.on = false;
  if (typeof body.embed === 'boolean') g.embed = body.embed; // форма оплаты Flitt прямо на сайте (иначе — переход на страницу банка)
  await secretSet(env, 'paygw', g);
  await audit(env, me.id, 'paygw.change', 'settings', 'paygw', { bank: g.bank, on: g.on, client_id_set: !!g.client_id, secret_changed: !!body.client_secret, apikey_changed: !!body.apikey });
  if (touches) await notify(env, `🔐 Ключи онлайн-оплаты изменены (${me.name}): банк ${BANKS[g.bank] ? BANKS[g.bank].name : g.bank}. Если это были не вы — срочно смените PIN.`);
  else if (body.on === false) await notify(env, `⏸ Онлайн-оплата на сайте выключена (${me.name}).`);
  else if (body.on === true) await notify(env, `✅ Онлайн-оплата на сайте включена (${me.name}).`);
  return { ok: true, on: g.on };
});
on('POST', '/api/paygw/check', 'settings.edit', async ({ env, me }) => {
  ownerOnly(me); const g = await payGw(env); if (!gwReady(g)) fail(400, 'not_ready', 'Сначала введите ключи банка');
  await BANKS[g.bank].token(g); g.checked = isoNow(); await secretSet(env, 'paygw', g);
  await audit(env, me.id, 'paygw.check', 'settings', 'paygw', { bank: g.bank, ok: true });
  return { ok: true, bank: BANKS[g.bank].name };
});
on('POST', '/api/paygw/test', 'settings.edit', async ({ env, me, request }) => {
  ownerOnly(me); const r = await payStart(env, request, { orderId: null, amount: 100, lang: 'ka', desc: 'Pizza Room test', back: '/kassa/?paytest=1' });
  await audit(env, me.id, 'paygw.test', 'online_pay', r.pid, { ref: r.ref }); return { url: r.url, id: r.pid };
});
on('POST', '/api/paygw/:id/check', 'settings.edit', async ({ env, me, params }) => {
  ownerOnly(me); const p = await db(env).one('SELECT * FROM online_pays WHERE id = ?', int(params.id, 'id')); if (!p) fail(404, 'not_found', 'Платёж не найден');
  return payCheck(env, p);
});
on('POST', '/api/paygw/:id/refund', 'settings.edit', async ({ env, me, params, body }) => {
  ownerOnly(me); const p = await db(env).one('SELECT * FROM online_pays WHERE id = ?', int(params.id, 'id')); if (!p) fail(404, 'not_found', 'Платёж не найден');
  const why = String(body.reason || '').trim(); if (p.order_id && why.length < 3) fail(400, 'no_reason', 'Укажите причину возврата');
  await payRefund(env, p, me.id, why || 'Тестовый платёж'); return { ok: true };
});

// ───────── Страницы для банка и клиентов: условия, возврат, конфиденциальность (3 языка, реквизиты — из админки) ─────────
const LEGAL_T = {
  ru: { terms: 'Условия использования и продажи', refund: 'Возврат денег и отмена заказа', privacy: 'Политика конфиденциальности', company: 'Продавец', id: 'Идентификационный код', addr: 'Юридический адрес', place: 'Пиццерия', phone: 'Телефон', email: 'Эл. почта', upd: 'Обновлено', back: 'На сайт', hours: 'Часы работы' },
  en: { terms: 'Terms of use and sale', refund: 'Refunds and cancellations', privacy: 'Privacy policy', company: 'Seller', id: 'Identification code', addr: 'Legal address', place: 'Pizzeria', phone: 'Phone', email: 'Email', upd: 'Updated', back: 'Back to the site', hours: 'Opening hours' },
  ka: { terms: 'გამოყენებისა და გაყიდვის პირობები', refund: 'თანხის დაბრუნება და შეკვეთის გაუქმება', privacy: 'კონფიდენციალურობის პოლიტიკა', company: 'გამყიდველი', id: 'საიდენტიფიკაციო კოდი', addr: 'იურიდიული მისამართი', place: 'პიცერია', phone: 'ტელეფონი', email: 'ელ. ფოსტა', upd: 'განახლდა', back: 'საიტზე დაბრუნება', hours: 'სამუშაო საათები' }
};
function legalBody(doc, lang, v) {
  const P = (...a) => a.map((x) => `<p>${x}</p>`).join(''); const H = (x) => `<h2>${x}</h2>`; const U = (...a) => `<ul>${a.map((x) => `<li>${x}</li>`).join('')}</ul>`;
  const bank = v.bank ? v.bank : { ru: 'банка-партнёра', en: 'our partner bank', ka: 'პარტნიორი ბანკის' }[lang];
  const B = {
    ru: {
      terms: H('1. Общие положения') + P(`Сайт pizzaroom.ge принадлежит компании ${v.name} (ИНН/ID ${v.tin || '—'}). Оформляя заказ на сайте, вы соглашаетесь с этими условиями.`) +
        H('2. Заказ') + P('Заказ оформляется на сайте: вы выбираете блюда, способ получения (доставка или самовывоз) и время. Заказ считается принятым, когда пиццерия его подтвердила — статус виден на странице заказа.', 'Если какое-то блюдо закончилось, мы свяжемся с вами и предложим замену или отмену с полным возвратом денег.') +
        H('3. Цены') + P('Цены указаны в грузинских лари (₾) и включают НДС. Стоимость доставки зависит от зоны и показывается до оформления заказа. Итоговая сумма видна перед подтверждением.') +
        H('4. Оплата') + U('При получении — наличными или картой курьеру либо на кассе в пиццерии.', `Онлайн — картой Visa или Mastercard, Apple Pay или Google Pay на защищённой странице ${bank}. Данные карты вводятся только на странице банка; мы их не получаем и не храним.`, 'Онлайн-заказ передаётся на кухню только после того, как банк подтвердил оплату.') +
        H('5. Доставка и самовывоз') + P(`Доставляем по Батуми в зонах, указанных при оформлении. Обычное время доставки — ${v.tmin}–${v.tmax} минут; в часы пик оно может увеличиться — актуальный статус показан на странице заказа. Самовывоз: ${v.place}. ${LEGAL_T.ru.hours}: ${v.open}–${v.close}.`) +
        H('6. Алкоголь') + P('Пиво продаём только лицам старше 18 лет. Курьер или кассир может попросить документ; без него алкоголь не выдаётся, его стоимость возвращается.') +
        H('7. Аллергены') + P('Если у вас аллергия, позвоните нам до заказа — подскажем состав блюд.') +
        H('8. Возврат и отмена') + P('Правила возврата — на странице «Возврат денег и отмена заказа».') +
        H('9. Споры') + P('Мы решаем вопросы по телефону и WhatsApp. Если договориться не удалось, спор решается по законодательству Грузии.'),
      refund: H('1. Отмена заказа') + U('До того как пиццерия начала готовить заказ — отмена бесплатная, деньги возвращаются полностью.', 'Если заказ отменили мы (блюдо закончилось, не можем доставить и т. п.) — деньги возвращаются полностью.', 'После начала приготовления заказ отменить нельзя: еду готовим специально для вас.') +
        H('2. Ошибка в заказе или качество') + P('Если привезли не то, чего-то не хватает или блюдо испорчено, сообщите нам в течение 24 часов (лучше сразу) — с номером заказа и, если можно, фото. Мы заменим блюдо или вернём деньги за него.') +
        H('3. Как возвращаются деньги') + U('Онлайн-оплата: деньги возвращаются на ту же карту. Мы отправляем возврат в течение 1 рабочего дня; банк зачисляет его обычно за 1–10 рабочих дней — срок зависит от банка, выпустившего карту.', 'Оплата при получении: наличными в пиццерии или переводом.') +
        H('4. Куда обращаться') + P(`Телефон и WhatsApp: ${v.phone}${v.email ? ', эл. почта: ' + v.email : ''}. Укажите номер заказа.`),
      privacy: H('1. Кто обрабатывает данные') + P(`${v.name} (ID ${v.tin || '—'}), ${v.addr || v.place}.`) +
        H('2. Какие данные мы получаем') + U('Имя и номер телефона — чтобы связаться с вами по заказу.', 'Адрес доставки и, если вы разрешили, местоположение на карте — чтобы курьер нашёл вас.', 'Состав заказа, комментарий, время заказа.', 'IP-адрес — для защиты сайта от злоупотреблений.') +
        H('3. Банковские карты') + P(`Оплата картой проходит на странице ${bank}. Номер карты, срок действия и CVV мы не получаем и не храним; банк сообщает нам только, прошла ли оплата.`) +
        H('4. Зачем') + P('Чтобы принять, приготовить и доставить заказ, связаться с вами, вести учёт, который требует закон, и защищать сайт. Мы не продаём данные и не используем их для рекламы третьих лиц.') +
        H('5. Кому передаём') + U('Курьеру — имя, телефон и адрес, чтобы доставить заказ.', 'Банку — сумму и номер платежа для онлайн-оплаты.', 'Хостинг-провайдеру Cloudflare, на серверах которого работает сайт.') +
        H('6. Сколько храним') + P('Данные заказов храним столько, сколько требует налоговое законодательство Грузии. На вашем устройстве имя, телефон и адрес сохраняются только если отмечено «Запомнить мои данные», и не дольше 90 дней; удалить их можно кнопкой «Забыть мои данные» в разделе «Мои заказы».') +
        H('7. Файлы cookie') + P('Мы не используем рекламные и отслеживающие cookie. Сайт хранит в браузере только корзину и ваш последний заказ.') +
        H('8. Ваши права') + P(`По Закону Грузии «О защите персональных данных» вы можете узнать, какие данные о вас есть у нас, исправить их или попросить удалить. Пишите или звоните: ${v.phone}${v.email ? ', ' + v.email : ''}.`)
    },
    en: {
      terms: H('1. General') + P(`The website pizzaroom.ge belongs to ${v.name} (ID ${v.tin || '—'}). By placing an order on the website you accept these terms.`) +
        H('2. Orders') + P('You choose dishes, delivery or pickup, and the time on the website. An order is accepted once the pizzeria confirms it — the status is shown on the order page.', 'If a dish has run out, we will contact you and offer a replacement or a cancellation with a full refund.') +
        H('3. Prices') + P('Prices are in Georgian lari (₾) and include VAT. The delivery fee depends on the zone and is shown before you order. You see the final amount before confirming.') +
        H('4. Payment') + U('On receipt — in cash or by card to the courier or at the pizzeria.', `Online — by Visa or Mastercard, Apple Pay or Google Pay on the secure page of ${bank}. Card details are entered only on the bank’s page; we never receive or store them.`, 'An online order goes to the kitchen only after the bank has confirmed the payment.') +
        H('5. Delivery and pickup') + P(`We deliver within Batumi in the zones shown at checkout. Usual delivery time is ${v.tmin}–${v.tmax} minutes; it may be longer at peak hours — the live status is shown on the order page. Pickup: ${v.place}. ${LEGAL_T.en.hours}: ${v.open}–${v.close}.`) +
        H('6. Alcohol') + P('Beer is sold only to persons over 18. The courier or cashier may ask for ID; without it alcohol is not handed over and its price is refunded.') +
        H('7. Allergens') + P('If you have an allergy, call us before ordering and we will tell you what is in each dish.') +
        H('8. Refunds and cancellations') + P('See the “Refunds and cancellations” page.') +
        H('9. Disputes') + P('We resolve issues by phone and WhatsApp. If we cannot agree, the dispute is settled under the laws of Georgia.'),
      refund: H('1. Cancelling an order') + U('Before the pizzeria starts cooking — free cancellation, full refund.', 'If we cancel the order (a dish has run out, we cannot deliver, etc.) — full refund.', 'Once cooking has started, the order cannot be cancelled: the food is made especially for you.') +
        H('2. Wrong order or quality issue') + P('If something is wrong, missing or spoiled, tell us within 24 hours (preferably right away) with the order number and, if possible, a photo. We will replace the dish or refund it.') +
        H('3. How refunds are paid') + U('Online payment: refunded to the same card. We send the refund within 1 business day; the bank usually credits it within 1–10 business days, depending on the bank that issued the card.', 'Payment on receipt: in cash at the pizzeria or by bank transfer.') +
        H('4. Contact') + P(`Phone and WhatsApp: ${v.phone}${v.email ? ', email: ' + v.email : ''}. Please give your order number.`),
      privacy: H('1. Who processes your data') + P(`${v.name} (ID ${v.tin || '—'}), ${v.addr || v.place}.`) +
        H('2. What data we receive') + U('Name and phone number — to contact you about the order.', 'Delivery address and, if you allow it, your location on the map — so the courier can find you.', 'Order contents, comment, order time.', 'IP address — to protect the website from abuse.') +
        H('3. Bank cards') + P(`Card payments are made on the page of ${bank}. We never receive or store the card number, expiry date or CVV; the bank only tells us whether the payment went through.`) +
        H('4. Why') + P('To accept, cook and deliver your order, contact you, keep the records required by law, and protect the website. We do not sell your data or use it for third-party advertising.') +
        H('5. Who we share it with') + U('The courier — name, phone and address, to deliver the order.', 'The bank — amount and payment number, for online payment.', 'Cloudflare, the hosting provider whose servers run the website.') +
        H('6. How long we keep it') + P('Order records are kept as long as Georgian tax law requires. On your device your name, phone and address are stored only if “Remember my details” is ticked, and for no more than 90 days; you can delete them with “Forget my details” in “My orders”.') +
        H('7. Cookies') + P('We do not use advertising or tracking cookies. The website keeps only your cart and your last order in the browser.') +
        H('8. Your rights') + P(`Under the Law of Georgia on Personal Data Protection you may ask what data we hold about you, correct it or ask us to delete it. Contact us: ${v.phone}${v.email ? ', ' + v.email : ''}.`)
    },
    ka: {
      terms: H('1. ზოგადი დებულებები') + P(`საიტი pizzaroom.ge ეკუთვნის ${v.name}-ს (ს/კ ${v.tin || '—'}). საიტზე შეკვეთის გაფორმებით თქვენ ეთანხმებით ამ პირობებს.`) +
        H('2. შეკვეთა') + P('საიტზე ირჩევთ კერძებს, მიღების წესს (მიტანა ან გატანა) და დროს. შეკვეთა მიღებულად ითვლება, როცა პიცერია მას დაადასტურებს — სტატუსი ჩანს შეკვეთის გვერდზე.', 'თუ რომელიმე კერძი ამოიწურა, დაგიკავშირდებით და შემოგთავაზებთ შეცვლას ან გაუქმებას თანხის სრული დაბრუნებით.') +
        H('3. ფასები') + P('ფასები მითითებულია ლარში (₾) და მოიცავს დღგ-ს. მიტანის ღირებულება დამოკიდებულია ზონაზე და ჩანს შეკვეთამდე. საბოლოო თანხას ხედავთ დადასტურებამდე.') +
        H('4. გადახდა') + U('მიღებისას — ნაღდი ფულით ან ბარათით კურიერთან ან პიცერიის სალაროში.', `ონლაინ — Visa ან Mastercard ბარათით, Apple Pay ან Google Pay-ით ${bank} დაცულ გვერდზე. ბარათის მონაცემები შეგყავთ მხოლოდ ბანკის გვერდზე; ჩვენ მათ არ ვიღებთ და არ ვინახავთ.`, 'ონლაინ შეკვეთა სამზარეულოში გადაეცემა მხოლოდ მას შემდეგ, რაც ბანკი გადახდას დაადასტურებს.') +
        H('5. მიტანა და გატანა') + P(`ვაწვდით ბათუმში, შეკვეთისას მითითებულ ზონებში. მიტანის ჩვეული დრო ${v.tmin}–${v.tmax} წუთია; პიკის საათებში შეიძლება გაიზარდოს — მიმდინარე სტატუსი ჩანს შეკვეთის გვერდზე. გატანა: ${v.place}. ${LEGAL_T.ka.hours}: ${v.open}–${v.close}.`) +
        H('6. ალკოჰოლი') + P('ლუდს ვყიდით მხოლოდ 18 წელს გადაცილებულ პირებზე. კურიერმა ან მოლარემ შეიძლება მოგთხოვოთ დოკუმენტი; მის გარეშე ალკოჰოლი არ გადმოგეცემათ და მისი ღირებულება დაგიბრუნდებათ.') +
        H('7. ალერგენები') + P('თუ ალერგია გაქვთ, შეკვეთამდე დაგვირეკეთ — გეტყვით კერძების შემადგენლობას.') +
        H('8. დაბრუნება და გაუქმება') + P('დაბრუნების წესები იხილეთ გვერდზე „თანხის დაბრუნება და შეკვეთის გაუქმება“.') +
        H('9. დავები') + P('საკითხებს ვაგვარებთ ტელეფონით და WhatsApp-ით. თუ შეთანხმება ვერ მოხერხდა, დავა წყდება საქართველოს კანონმდებლობით.'),
      refund: H('1. შეკვეთის გაუქმება') + U('სანამ პიცერია შეკვეთის მომზადებას დაიწყებს — გაუქმება უფასოა, თანხა სრულად ბრუნდება.', 'თუ შეკვეთას ჩვენ ვაუქმებთ (კერძი ამოიწურა, მიტანა ვერ ხერხდება და ა.შ.) — თანხა სრულად ბრუნდება.', 'მომზადების დაწყების შემდეგ შეკვეთის გაუქმება შეუძლებელია: საჭმელს სპეციალურად თქვენთვის ვამზადებთ.') +
        H('2. შეცდომა შეკვეთაში ან ხარისხი') + P('თუ სხვა რამ მოგიტანეთ, რაღაც აკლია ან კერძი გაფუჭებულია, შეგვატყობინეთ 24 საათის განმავლობაში (სჯობს მაშინვე) — შეკვეთის ნომრით და, თუ შესაძლებელია, ფოტოთი. კერძს შევცვლით ან მის თანხას დაგიბრუნებთ.') +
        H('3. როგორ ბრუნდება თანხა') + U('ონლაინ გადახდა: თანხა ბრუნდება იმავე ბარათზე. დაბრუნებას ვაგზავნით 1 სამუშაო დღეში; ბანკი ჩვეულებრივ ჩარიცხავს 1–10 სამუშაო დღეში — ვადა დამოკიდებულია ბარათის გამცემ ბანკზე.', 'მიღებისას გადახდა: ნაღდი ფულით პიცერიაში ან გადარიცხვით.') +
        H('4. დაგვიკავშირდით') + P(`ტელეფონი და WhatsApp: ${v.phone}${v.email ? ', ელ. ფოსტა: ' + v.email : ''}. მიუთითეთ შეკვეთის ნომერი.`),
      privacy: H('1. ვინ ამუშავებს მონაცემებს') + P(`${v.name} (ს/კ ${v.tin || '—'}), ${v.addr || v.place}.`) +
        H('2. რა მონაცემებს ვიღებთ') + U('სახელი და ტელეფონის ნომერი — შეკვეთასთან დაკავშირებით დასაკავშირებლად.', 'მიტანის მისამართი და, თუ ნებას დაგვრთავთ, მდებარეობა რუკაზე — რომ კურიერმა გიპოვოთ.', 'შეკვეთის შემადგენლობა, კომენტარი, შეკვეთის დრო.', 'IP მისამართი — საიტის ბოროტად გამოყენებისგან დასაცავად.') +
        H('3. საბანკო ბარათები') + P(`ბარათით გადახდა ხდება ${bank} გვერდზე. ბარათის ნომერს, მოქმედების ვადას და CVV-ს ჩვენ არ ვიღებთ და არ ვინახავთ; ბანკი მხოლოდ გვატყობინებს, შესრულდა თუ არა გადახდა.`) +
        H('4. რისთვის') + P('შეკვეთის მისაღებად, მოსამზადებლად და მისატანად, თქვენთან დასაკავშირებლად, კანონით მოთხოვნილი აღრიცხვისთვის და საიტის დასაცავად. მონაცემებს არ ვყიდით და მესამე პირების რეკლამისთვის არ ვიყენებთ.') +
        H('5. ვის გადავცემთ') + U('კურიერს — სახელს, ტელეფონს და მისამართს, შეკვეთის მისატანად.', 'ბანკს — თანხას და გადახდის ნომერს, ონლაინ გადახდისთვის.', 'ჰოსტინგ-პროვაიდერ Cloudflare-ს, რომლის სერვერებზეც მუშაობს საიტი.') +
        H('6. რამდენ ხანს ვინახავთ') + P('შეკვეთების მონაცემებს ვინახავთ იმდენ ხანს, რამდენსაც მოითხოვს საქართველოს საგადასახადო კანონმდებლობა. თქვენს მოწყობილობაზე სახელი, ტელეფონი და მისამართი ინახება მხოლოდ მაშინ, თუ მონიშნულია „დაიმახსოვრე ჩემი მონაცემები“, და არაუმეტეს 90 დღისა; წაშლა შეგიძლიათ ღილაკით „წაშალე ჩემი მონაცემები“ განყოფილებაში „ჩემი შეკვეთები“.') +
        H('7. Cookie ფაილები') + P('სარეკლამო და თვალთვალის cookie-ებს არ ვიყენებთ. საიტი ბრაუზერში ინახავს მხოლოდ კალათას და თქვენს ბოლო შეკვეთას.') +
        H('8. თქვენი უფლებები') + P(`საქართველოს კანონის „პერსონალურ მონაცემთა დაცვის შესახებ“ თანახმად, შეგიძლიათ გაიგოთ, რა მონაცემები გვაქვს თქვენ შესახებ, შეასწოროთ ისინი ან მოითხოვოთ წაშლა. დაგვიკავშირდით: ${v.phone}${v.email ? ', ' + v.email : ''}.`)
    }
  };
  return B[lang][doc];
}
const escH = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
async function legalPage(env, doc, lang) {
  const S = await getSettings(env); const c = S.company || {}; const g = await payGw(env); const T = LEGAL_T[lang];
  const pick = (k) => escH(c[k + '_' + lang] || c[k + '_en'] || c[k + '_ka'] || '');
  const place = { ru: 'Batumi Mall, Батуми', en: 'Batumi Mall, Batumi', ka: 'Batumi Mall, ბათუმი' }[lang];
  const v = { name: pick('name') || 'LTD Pizza Room', tin: escH(c.tin), addr: pick('addr'), place, phone: escH(c.phone || S.info.phone), email: escH(c.email), open: escH(S.info.open), close: escH(S.info.close),
    tmin: escH(S.delivery.tmin || 35), tmax: escH(S.delivery.tmax || 40), bank: g.on && gwReady(g) ? escH(BANKS[g.bank].name) : '' };
  const nav = ['terms', 'refund', 'privacy'].map((d) => d === doc ? `<b>${T[d]}</b>` : `<a href="/${d}?lang=${lang}">${T[d]}</a>`).join(' · ');
  const langs = ['ka', 'en', 'ru'].map((l) => l === lang ? `<b>${l.toUpperCase()}</b>` : `<a href="/${doc}?lang=${l}">${l.toUpperCase()}</a>`).join(' ');
  const html = `<!DOCTYPE html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${T[doc]} — Pizza Room</title><link rel="canonical" href="${SITE}/${doc}${lang === 'ka' ? '' : '?lang=' + lang}">
<style>body{margin:0;background:#F3E9D6;color:#2A1D13;font:16px/1.6 Inter,'Noto Sans Georgian',system-ui,sans-serif}main{max-width:760px;margin:0 auto;padding:24px 18px 60px}h1{font-size:26px;line-height:1.25;margin:10px 0 18px}h2{font-size:17px;margin:22px 0 6px}a{color:#8A2414}.top{display:flex;justify-content:space-between;gap:10px;flex-wrap:wrap;font-size:14px}.nav{font-size:14px;margin-top:6px;color:#5C4632}.card{background:#FBF5EA;border-radius:16px;padding:14px 16px;font-size:14px;margin-top:26px}.card div{display:flex;gap:8px;flex-wrap:wrap}.card span{color:#7A6450;min-width:170px}ul{padding-left:20px}li{margin:4px 0}</style></head>
<body><main><div class="top"><a href="/">← ${T.back}</a><span>${langs}</span></div><div class="nav">${nav}</div><h1>${T[doc]}</h1>${legalBody(doc, lang, v)}
<div class="card"><div><span>${T.company}</span><b>${v.name}</b></div><div><span>${T.id}</span><b>${v.tin || '—'}</b></div>${v.addr ? `<div><span>${T.addr}</span><b>${v.addr}</b></div>` : ''}<div><span>${T.place}</span><b>${place}</b></div><div><span>${T.phone}</span><b>${v.phone}</b></div>${v.email ? `<div><span>${T.email}</span><b>${v.email}</b></div>` : ''}</div>
<p style="font-size:12px;color:#7A6450;margin-top:18px">${T.upd}: ${escH(c.updated || isoNow().slice(0, 10))}</p></main></body></html>`;
  return new Response(html, { headers: Object.assign({ 'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=300', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" }, SEC_HEADERS) });
}


// ───────── Страницы для поисковиков (Google, Яндекс) ─────────
// Главные на трёх языках (/, /ru/, /en/), меню с ценами, страница каждой пиццы, перенаправления со старого сайта (WordPress + Ecwid).
const SITE = 'https://pizzaroom.ge';
const YM_ID = 114675747; // счётчик Яндекс.Метрики владельца (аккаунт car24batumi@gmail.com)
const SEO_VERIFY = '<meta name="google-site-verification" content="OVrz1XIXhZk1PymRJWYxzijz_QN6MrxeNNkcKdVLz_8"><meta name="yandex-verification" content="d02d5d2470bfa713"><meta name="yandex-verification" content="a4ba6bc3ac207bd0">';
const ECWID = { 110725460: 'bbq', 125973473: 'chbbq', 141167284: 'carb', 110725414: 'marg', 125987051: 'salmon', 110725413: 'pep', 141161562: 'pepgrill', 141161999: 'diablo',
  373516604: 'burger', 110793318: 'premium', 125973474: 'ranch', 110725415: 'hawaii', 110793149: 'five' };
const LP = { ka: '', ru: '/ru', en: '/en' };
const homeUrl = (l) => SITE + (LP[l] || '') + '/';
const slugOf = (p) => String(p.name_en || p.id).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || p.id;
const SEO_T = {
  ka: { title: 'პიცა ბათუმში — Pizza Room · მიტანა 35–40 წუთში, 50 ₾-დან უფასოდ', desc: 'პიცა გამოძახებით ბათუმში: იტალიური პიცერია 2017 წლიდან, Batumi Mall-ში. მიტანა 35–40 წუთში — 5 ₾, 50 ₾-დან უფასოდ, ან წაღება. ყოველდღე 11:00–23:00.',
    h1: 'პიცა ბათუმში — Pizza Room', lead: 'ცხელი იტალიური პიცა Batumi Mall-ში 2018 წლიდან. შეუკვეთეთ საიტზე: მიტანა ბათუმში 35–40 წუთში ან თავად წაღება Batumi Mall-დან (ზურაბ გორგილაძის ქ. 88).',
    menu: 'მენიუ და ფასები', pizzas: 'პიცები', order: 'შეკვეთა ონლაინ', all: 'მთელი მენიუ', home: 'მთავარი', del: 'მიტანა ბათუმში 35–40 წუთში', pick: 'წაღება Batumi Mall-დან', hours: 'ყოველდღე', phone: 'ტელეფონი', addr: 'მისამართი', addrv: 'ბათუმი, ზურაბ გორგილაძის ქ. 88, Batumi Mall',
    cm: 'სმ', other: 'სხვა პიცები', ptitle: (n, p) => `${n} — ${p} ₾ | პიცის მიტანა ბათუმში | Pizza Room`, pdesc: (n, d) => `${n}: ${d}. 33 სმ. მიტანა ბათუმში 35–40 წუთში ან წაღება Batumi Mall-დან. შეუკვეთეთ pizzaroom.ge-ზე.`,
    mtitle: 'Pizza Room-ის მენიუ — {N} პიცა 33 სმ, {MIN} ₾-დან, მიტანით ბათუმში', mdesc: 'ყველა ფასი: პიცა 33 სმ {MIN} ₾-დან, კომბო სასმელებით. მიტანა ბათუმში 35–40 წუთში ან წაღება Batumi Mall-დან. შეუკვეთეთ ონლაინ ან ტელეფონით.', nf: 'გვერდი ვერ მოიძებნა', nfp: 'შესაძლოა მისამართი შეიცვალა. აი, სად შეგიძლიათ გადახვიდეთ:' },
  ru: { title: 'Пицца в Батуми — пиццерия Pizza Room, доставка бесплатно от 50 ₾', desc: 'Итальянская пиццерия в Батуми с 2017 года, в Batumi Mall, оценка 9,8 в службах доставки. Пицца 33 см от 25 ₾, комбо с напитками. Доставка по Батуми за 35–40 минут: 5 ₾, от 50 ₾ — бесплатно. Ежедневно 11:00–23:00.',
    h1: 'Пицца в Батуми — Pizza Room', lead: 'Горячая итальянская пицца в Batumi Mall с 2018 года. Закажите на сайте: доставка пиццы по Батуми за 35–40 минут или самовывоз из Batumi Mall (ул. Зураба Горгиладзе, 88).',
    menu: 'Меню и цены', pizzas: 'Пиццы', order: 'Заказать онлайн', all: 'Всё меню', home: 'Главная', del: 'Доставка по Батуми за 35–40 минут', pick: 'Самовывоз из Batumi Mall', hours: 'Ежедневно', phone: 'Телефон', addr: 'Адрес', addrv: 'Батуми, ул. Зураба Горгиладзе, 88, Batumi Mall',
    cm: 'см', other: 'Другие пиццы', ptitle: (n, p) => `Пицца ${n} — ${p} ₾ | доставка по Батуми | Pizza Room`, pdesc: (n, d) => `Пицца ${n}: ${d}. 33 см. Доставка по Батуми за 35–40 минут или самовывоз из Batumi Mall. Закажите онлайн на pizzaroom.ge.`,
    mtitle: 'Меню Pizza Room Батуми — {N} пицц 33 см от {MIN} ₾, с доставкой', mdesc: 'Все цены: пицца 33 см от {MIN} ₾, комбо с напитками. Доставка по Батуми за 35–40 минут или самовывоз из Batumi Mall. Закажите онлайн или по телефону.', nf: 'Страница не найдена', nfp: 'Возможно, адрес изменился после обновления сайта. Вот куда можно перейти:' },
  en: { title: 'Pizza in Batumi near you — Pizza Room, free delivery 50+ GEL', desc: 'Italian pizzeria in Batumi since 2017, now at Batumi Mall, rated 9.8 on delivery apps. 33 cm pizza from 25 GEL and combos with drinks. Delivery across Batumi in 35–40 min: 5 GEL, free from 50 GEL. Daily 11:00–23:00.',
    h1: 'Pizza in Batumi — Pizza Room', lead: 'Hot Italian pizza at Batumi Mall since 2018. Order online: pizza delivery across Batumi in 35–40 minutes or pick-up at Batumi Mall (88 Zurab Gorgiladze St).',
    menu: 'Menu and prices', pizzas: 'Pizzas', order: 'Order online', all: 'Full menu', home: 'Home', del: 'Delivery across Batumi in 35–40 min', pick: 'Pick-up at Batumi Mall', hours: 'Daily', phone: 'Phone', addr: 'Address', addrv: 'Batumi, 88 Zurab Gorgiladze St, Batumi Mall',
    cm: 'cm', other: 'Other pizzas', ptitle: (n, p) => `${n} pizza — ${p} GEL | delivery in Batumi | Pizza Room`, pdesc: (n, d) => `${n} pizza: ${d}. 33 cm. Delivery across Batumi in 35–40 minutes or pick-up at Batumi Mall. Order online at pizzaroom.ge.`,
    mtitle: 'Pizza Room Batumi menu — {N} pizzas 33 cm from {MIN} GEL, delivery', mdesc: 'All prices: 33 cm pizza from {MIN} GEL, combos with drinks. Delivery across Batumi in 35–40 minutes or pick-up at Batumi Mall. Order online or by phone.', nf: 'Page not found', nfp: 'The address may have changed after the site update. Here is where you can go:' },
};
// цена «от …» в описаниях — всегда по самой дешёвой пицце из базы, а не вписанная руками
const seoT = (l, pizzas) => { const T = SEO_T[l]; const pr = (pizzas || []).map((p) => p.price_tetri).filter((x) => x > 0); if (!pr.length) return T;
  const m = gelS(Math.min(...pr)); return Object.assign({}, T, { desc: T.desc.replace(/(от |from )\d+( ₾| GEL)/, `$1${m}$2`) }); };
// длина заголовка и описания для выдачи: Google показывает ~60–65 и ~155–160 символов, лишнее обрезает на полуслове
const fitT = (t) => { t = String(t || ''); if (t.length <= 65) return t; let x = t.replace(/ \| Pizza Room$/, ''); if (x.length > 65 && x.includes(' | ')) x = x.slice(0, x.lastIndexOf(' | ')); return x; };
const fitD = (d) => { d = String(d || '').trim(); if (d.length <= 160) return d; const cut = d.slice(0, 160); const e = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.endsWith('.') ? 159 : -1);
  if (e >= 90) return cut.slice(0, e + 1).trim(); return cut.slice(0, cut.lastIndexOf(' ')).replace(/[,:;·—–-]+$/, '').trim() + '…'; };
const NM = (p, l) => p['name_' + l] || p.name_en || p.name_ka;
const DS = (p, l) => String(p['desc_' + l] || p.desc_ru || p.desc_en || '').trim();
const gelS = (t) => { const v = (t || 0) / 100; return Number.isInteger(v) ? String(v) : v.toFixed(2); };
const photoOf = (p) => p.photo || (p.category_id === 'pizza' ? `/img/pizza-${p.id === 'chorizo' ? 'pep' : p.id}-600.webp` : '');
async function seoCatalog(env) {
  const cats = await db(env).all('SELECT id, sort, name_ka, name_en, name_ru FROM categories WHERE active = 1 ORDER BY sort');
  const prods = await db(env).all(`SELECT p.id, p.category_id, p.name_ka, p.name_en, p.name_ru, p.desc_ka, p.desc_en, p.desc_ru, p.size, p.photo, p.in_stock, pr.price_tetri
    FROM products p JOIN prices pr ON pr.product_id = p.id AND pr.price_list = 'base' JOIN categories c ON c.id = p.category_id WHERE p.active = 1 AND c.active = 1 ORDER BY c.sort, CASE WHEN p.category_id = 'pizza' THEN pr.price_tetri END, p.sort`);
  // снятые с продажи («нет в наличии») не показываем Google: ни в списках, ни в карте сайта, ни в меню; страница такой пиццы — noindex
  const live = prods.filter((p) => p.in_stock !== 0);
  return { cats, prods: live, pizzas: live.filter((p) => p.category_id === 'pizza'), pizzasAll: prods.filter((p) => p.category_id === 'pizza') };
}
const altLinks = (path) => ['ka', 'ru', 'en'].map((l) => `<link rel="alternate" hreflang="${l}" href="${SITE}${LP[l]}${path}">`).join('') + `<link rel="alternate" hreflang="x-default" href="${SITE}${LP.en}${path}">`;
const ymSnippet = () => `<script>(function(m,e,t,r,i,k,a){m[i]=m[i]||function(){(m[i].a=m[i].a||[]).push(arguments)};m[i].l=1*new Date();for(var j=0;j<e.scripts.length;j++){if(e.scripts[j].src===r)return;}k=e.createElement(t),a=e.getElementsByTagName(t)[0],k.async=1,k.src=r,a.parentNode.insertBefore(k,a)})(window,document,'script','https://mc.yandex.ru/metrika/tag.js','ym');ym(${YM_ID},'init',{clickmap:true,trackLinks:true,accurateTrackBounce:true});</script><noscript><div><img src="https://mc.yandex.ru/watch/${YM_ID}" style="position:absolute;left:-9999px" alt=""></div></noscript>`;
const SEO_CSP = "default-src 'self'; script-src 'self' 'unsafe-inline' https://mc.yandex.ru https://mc.yandex.com https://static.cloudflareinsights.com https://www.googletagmanager.com; style-src 'self' 'unsafe-inline'; img-src 'self' data: https://mc.yandex.ru https://mc.yandex.com https://madloba.info; connect-src 'self' https://mc.yandex.ru https://mc.yandex.com https://cloudflareinsights.com; frame-src https://mc.yandex.ru https://mc.yandex.com; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";
const SEO_GMAP = 'https://www.google.com/maps/search/?api=1&query=Pizza+Room+Batumi&query_place_id=ChIJC_0skNKHZ0ARK-LIGrZubc4';
const SEO_SAME_AS = ['https://www.instagram.com/pizzaroom.batumi/', 'https://yandex.ru/maps/org/pizza_room/164093774434/', 'https://www.facebook.com/pizzaroombatumi/', 'https://madloba.info/batumi/pizzerias/pizza-room', SEO_GMAP];
function restaurantLd(S, pizzas, l) {
  const info = (S && S.info) || {}; const T = seoT(l, pizzas);
  return { '@context': 'https://schema.org', '@type': 'Restaurant', '@id': SITE + '/#restaurant', name: 'Pizza Room', alternateName: ['Пицца Рум', 'პიცა რუმი', 'Pizza Room Batumi'], url: homeUrl(l),
    description: T.desc, image: [SITE + '/img/og-v2-1200.jpg'], logo: SITE + '/favicon-v4-512.png', telephone: '+995514888800', email: 'pizzaroombatumi@gmail.com', priceRange: '₾₾', servesCuisine: ['Pizza', 'Italian'],
    currenciesAccepted: 'GEL', paymentAccepted: 'Cash, Credit Card', acceptsReservations: false,
    address: { '@type': 'PostalAddress', streetAddress: 'Zurab Gorgiladze St 88, Batumi Mall', addressLocality: 'Batumi', addressRegion: 'Adjara', postalCode: '6010', addressCountry: 'GE' },
    geo: { '@type': 'GeoCoordinates', latitude: 41.64326, longitude: 41.61982 }, hasMap: SEO_GMAP, sameAs: SEO_SAME_AS, areaServed: { '@type': 'City', name: 'Batumi' },
    openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], opens: info.open || '11:00', closes: info.close || '23:00' }],
    hasMenu: SITE + LP[l] + '/menu',
    makesOffer: pizzas.slice(0, 20).map((p) => ({ '@type': 'Offer', price: gelS(p.price_tetri), priceCurrency: 'GEL', itemOffered: { '@type': 'MenuItem', name: NM(p, l), url: `${SITE}${LP[l]}/pizza/${slugOf(p)}` } })) };
}
/* Тексты для главной: пиццерия, почему нас выбирают, частые вопросы (под запросы «пиццерия батуми», «best pizza near me», «где вкусная пицца в батуми») */
const SEO_HOME = {
  ka: { kwH: 'პიცა სახლში და პიცერია ბათუმში ახლოს', kwP: 'გსურთ პიცა სახლში? შეუკვეთეთ პიცა გამოძახებით ბათუმში საიტზე — მოგიტანთ სახლში, ოფისში, სასტუმროში ან აპარტამენტში: ძველ ქალაქში, ახალ ბულვარზე, სანაპიროსთან და აეროპორტის რაიონში. ახლოს ხართ Batumi Mall-თან? გვეწვიეთ პიცერიაში მე-2 სართულზე ან წაიღეთ შეკვეთა თავად. იაფი პიცა — კომბოებში სასმელით.', whyH: 'იტალიური პიცერია Batumi Mall-ში', why: 'Pizza Room 2017 წლიდან აცხობს ნამდვილ იტალიურ პიცას ბათუმში. ცომი, სოუსი და რეცეპტები პირველი დღიდან არ შეცვლილა, ყველი და ძირითადი ინგრედიენტები იტალიიდან მოგვაქვს. პიცას ვაცხობთ შეკვეთისთანავე — წინასწარ არაფერს ვამზადებთ.',
    delH: 'პიცა გამოძახებით — შეკვეთა და მიტანა ბათუმში', delP: 'შეუკვეთეთ პიცა ბათუმში საიტზე ან ტელეფონით +995 514 88 88 00: მიტანა ქალაქის ნებისმიერ მისამართზე 35–40 წუთში, ან წაიღეთ თავად Batumi Mall-დან. ხელმისაწვდომი ფასები — 33 სმ პიცა %MIN% ₾-დან, კომბოები და ყოველკვირეული ფასდაკლებები.', ptsH: 'რატომ გვირჩევენ', pts: ['მხოლოდ იტალიური ინგრედიენტები', 'რეცეპტი უცვლელია 2017 წლიდან', 'შეფასება 9,8 მიტანის სერვისებში და 5,0 Yandex რუკებზე', 'მიტანა ბათუმში 35–40 წუთში, წაღება Batumi Mall-დან'],
    faq: [['როგორ შევუკვეთო პიცა გამოძახებით ბათუმში?', 'აირჩიეთ პიცა საიტზე და მიუთითეთ მისამართი ან დაგვირეკეთ +995 514 88 88 00. პიცას ვაცხობთ შეკვეთისთანავე და მოგიტანთ 35–40 წუთში, ყოველდღე 11:00–23:00. 50 ₾-დან მიტანა უფასოა.'], ['სად ჯობია პიცის შეკვეთა — საიტზე თუ Wolt-სა და Glovo-ში?', 'pizzaroom.ge-ზე პიცის ფასები მიტანის აპლიკაციებზე დაბალია. Batumi Mall-დან წაღება უფასოა, მიტანა ბათუმში 50 ₾-დან — ასევე უფასო.'], ['სად ვჭამოთ გემრიელი პიცა ბათუმში?', 'Pizza Room — იტალიური პიცერია Batumi Mall-ში (ზურაბ გორგილაძის ქ. 88), ყოველდღე 11:00–23:00. სტუმრები გვაფასებენ 9,8-ით მიტანის სერვისებში.'], ['არის პიცერია ჩემთან ახლოს?', 'ბათუმის ნებისმიერ მისამართზე მოგიტანთ 35–40 წუთში. ცენტრში ყოფნისას — Batumi Mall-ში, ზღვასთან ახლოს.'], ['რა ღირს პიცა?', '33 სმ პიცა — %MIN% ₾-დან. სრული მენიუ და ფასები — მენიუს გვერდზე.'], ['სად არის ყველაზე გემრიელი პიცა ბათუმსა და საქართველოში?', 'ამას სტუმრები წყვეტენ: Pizza Room-ს 2017 წლიდან აფასებენ 9,8-ით მიტანის სერვისებში და 5,0-ით Yandex რუკებზე. ჩვენი საიდუმლო — იტალიური ინგრედიენტები და უცვლელი რეცეპტი.'], ['სად ვიყიდო იაფი პიცა ბათუმში?', 'Pizza Room-ში 33 სმ პიცა %MIN% ₾-დან, ხშირად გვაქვს ფასდაკლებები სამუშაო დღეებში და კომბოები სასმელით. Batumi Mall-დან წაღება უფასოა.'], ['როგორ შევუკვეთო პიცა ბათუმში?', 'აირჩიეთ პიცა pizzaroom.ge-ზე, მიუთითეთ მისამართი და გადაიხადეთ ონლაინ ან კურიერთან. შეკვეთას საიტზე ადევნებთ თვალს.']] },
  ru: { kwH: 'Пицца на дом и пиццерия рядом с вами в Батуми', kwP: 'Хотите пиццу на дом? Закажите доставку пиццы по Батуми на сайте — привезём домой, в офис, в отель или в апартаменты: в Старый город, на Новый бульвар, к набережной и в район аэропорта. Вы рядом с Batumi Mall? Заходите в нашу пиццерию на 2 этаже или заберите заказ сами. Пицца недорого — в комбо с напитками.', whyH: 'Итальянская пиццерия в Batumi Mall', why: 'Pizza Room печёт настоящую итальянскую пиццу в Батуми с 2017 года. Тесто, соус и рецепты не меняются с первого дня, сыр и основные продукты — из Италии. Каждую пиццу готовим сразу после заказа, ничего не держим заранее.',
    delH: 'Заказать пиццу в Батуми с доставкой', delP: 'Закажите пиццу в Батуми на сайте или по телефону +995 514 88 88 00: доставка на любой адрес в городе за 35–40 минут или самовывоз из Batumi Mall. Недорого и честно: пицца 33 см от %MIN% ₾, комбо и скидки по будням.', ptsH: 'Почему выбирают Pizza Room', pts: ['Только итальянские продукты', 'Рецепт не меняется с 2017 года', 'Оценка 9,8 в службах доставки и 5,0 на Яндекс Картах', 'Доставка по Батуми за 35–40 минут, самовывоз из Batumi Mall'],
    faq: [['Где дешевле заказать пиццу — на сайте или в Wolt и Glovo?', 'На сайте pizzaroom.ge цены на пиццу ниже, чем в приложениях доставки. Самовывоз из Batumi Mall — бесплатно, доставка по Батуми от 50 ₾ — тоже бесплатно.'], ['Где поесть вкусную пиццу в Батуми?', 'Pizza Room — итальянская пиццерия в Batumi Mall (ул. Зураба Горгиладзе, 88), ежедневно 11:00–23:00. Гости ставят нам 9,8 в службах доставки.'], ['Есть пиццерия рядом со мной?', 'Привезём пиццу на любой адрес в Батуми за 35–40 минут. Если вы в центре — заходите в Batumi Mall, рядом с морем.'], ['Сколько стоит пицца?', 'Пицца 33 см — от %MIN% ₾. Всё меню с ценами — на странице меню.'], ['Где самая вкусная пицца в Батуми и в Грузии?', 'Решают гости: с 2017 года Pizza Room ставят 9,8 в службах доставки и 5,0 на Яндекс Картах. Наш секрет — итальянские продукты и рецепт, который мы не меняем.'], ['Где недорогая пицца в Батуми?', 'В Pizza Room пицца 33 см от %MIN% ₾, по будням бывают скидки, есть комбо с напитком. Самовывоз из Batumi Mall — бесплатно.'], ['Как заказать пиццу в Батуми?', 'Выберите пиццу на pizzaroom.ge, укажите адрес и оплатите онлайн или курьеру. Статус заказа видно прямо на сайте.']] },
  en: { kwH: 'Pizza delivery in Batumi and a pizza place near you', kwP: 'Want pizza delivered? Order pizza delivery in Batumi on our website — to your home, office, hotel or apartment: the Old Town, New Boulevard, the seafront and the airport area. Near Batumi Mall? Visit our pizza place on the 2nd floor or pick up your order yourself. For cheap pizza, choose a combo with drinks.', whyH: 'Italian pizzeria at Batumi Mall', why: 'Pizza Room has been baking real Italian pizza in Batumi since 2017. Our dough, sauce and recipes have not changed since day one, and the cheese and key ingredients come from Italy. Every pizza is baked right after you order — nothing is made in advance.',
    delH: 'Order pizza in Batumi — fast delivery', delP: 'Order pizza in Batumi online or by phone +995 514 88 88 00: delivery to any address in the city in 35–40 minutes, or pick up at Batumi Mall. Affordable prices: 33 cm pizza from %MIN% GEL, combos and weekday deals.', ptsH: 'Why guests choose Pizza Room', pts: ['Italian ingredients only', 'Same recipe since 2017', 'Rated 9.8 on delivery apps and 5.0 on Yandex Maps', 'Delivery across Batumi in 35–40 minutes, pick-up at Batumi Mall'],
    faq: [['Is it cheaper to order on the website or on Wolt and Glovo?', 'Pizza prices on pizzaroom.ge are lower than in delivery apps. Pick-up at Batumi Mall is free, and delivery across Batumi is free from 50 GEL.'], ['Where can I find the best pizza near me in Batumi?', 'Pizza Room is an Italian pizzeria at Batumi Mall (88 Zurab Gorgiladze St), open daily 11:00–23:00. Guests rate us 9.8 on delivery apps.'], ['Is there a pizzeria near me?', 'We deliver to any address in Batumi in 35–40 minutes. In the city centre? Visit us at Batumi Mall, close to the sea.'], ['How much is a pizza?', '33 cm pizza from %MIN% GEL. See the full menu and prices on the menu page.'], ['Where is the best pizza in Batumi and in Georgia?', 'Our guests decide: since 2017 they have rated Pizza Room 9.8 on delivery apps and 5.0 on Yandex Maps. Our secret is Italian ingredients and a recipe we never change.'], ['Where can I get cheap pizza in Batumi?', 'At Pizza Room a 33 cm pizza starts from %MIN% GEL, with weekday discounts and combos with a drink. Pick-up at Batumi Mall is free.'], ['How do I order pizza in Batumi?', 'Choose your pizza on pizzaroom.ge, enter your address and pay online or to the courier. You can track your order on the website.']] } };
const homeFaq = (l, cat) => { const mn = homeFaq.min(cat); return SEO_HOME[l].faq.map(([q, a]) => [q, a.split('%MIN%').join(mn)]); };
homeFaq.min = (cat) => { const pr = cat.pizzas.map((p) => p.price_tetri).filter((x) => x > 0); return pr.length ? gelS(Math.min(...pr)) : '25'; };
function seoBlock(l, cat) {
  const T = SEO_T[l]; const H = SEO_HOME[l];
  const li = cat.pizzas.map((p) => `<li><a href="${LP[l]}/pizza/${slugOf(p)}"><b>${escH(NM(p, l))}</b></a> — ${escH(DS(p, l))}${p.size ? ', ' + escH(String(p.size).replace(/см/g, T.cm)) : ''} · ${gelS(p.price_tetri)} ₾</li>`).join('');
  return `<div id="seo" style="max-width:560px;margin:0 auto;padding:16px;font:15px/1.5 Inter,sans-serif;color:#2A1D13"><h1>${escH(T.h1)}</h1><p>${escH(T.lead)}</p><h2>${escH(T.pizzas)}</h2><ul>${li}</ul>
<h2>${escH(H.whyH)}</h2><p>${escH(H.why)}</p><h2>${escH(H.delH)}</h2><p>${escH(H.delP.replace('%MIN%', homeFaq.min(cat)))}</p><h2>${escH(H.kwH)}</h2><p>${escH(H.kwP)} <a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)} →</a></p><h2>${escH(H.ptsH)}</h2><ul>${H.pts.map((x) => `<li>${escH(x)}</li>`).join('')}</ul>
<h2>FAQ</h2>${homeFaq(l, cat).map(([q, a]) => `<h3>${escH(q)}</h3><p>${escH(a)}</p>`).join('')}
<p><a href="${LP[l]}/menu">${escH(T.menu)}</a> · <a href="${LP[l]}/delivery">${escH(SEO_P[l].del)}</a> · <a href="${LP[l]}/about">${escH(SEO_P[l].about)}</a> · <a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)}</a> · <a href="${LP[l]}/best-pizza">${escH(SEO_BEST[l].nav)}</a> · <a href="${LP[l]}/pizzeria">${escH(SEO_MALL[l].nav)}</a> · <a href="${LP[l]}/hotel-delivery">${escH(SEO_HOTEL[l].nav)}</a> · <a href="${LP[l]}/airport-delivery">${escH(SEO_AIR[l].nav)}</a> · <a href="${LP[l]}/blog/party-pizza">${escH(SEO_PARTY[l].nav)}</a> · ${escH(T.hours)} 11:00–23:00 · <a href="tel:+995514888800">+995 514 88 88 00</a></p><p><a href="/">ქართული</a> · <a href="/ru/">Русский</a> · <a href="/en/">English</a> · <a href="/terms">Terms</a> · <a href="/privacy">Privacy</a></p></div>`;
}
async function seoHome(request, env, l) {
  if (!env.ASSETS) return null;
  const u = new URL(request.url); const res = await env.ASSETS.fetch(new Request(u.origin + '/', { headers: request.headers }));
  if (res.status !== 200) return res;
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]); const T = seoT(l, cat.pizzas); const url = homeUrl(l);
  const ld = JSON.stringify([restaurantLd(S, cat.pizzas, l), { '@context': 'https://schema.org', '@type': 'WebSite', '@id': SITE + '/#website', url: SITE + '/', name: 'Pizza Room', inLanguage: ['ka', 'ru', 'en'] }, { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: homeFaq(l, cat).map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) }]).replace(/</g, '\\u003c');
  // подставляем язык, заголовки и актуальные цены прямо в текст страницы (разметку делает tools/site/port_live.py)
  let html = await res.text(); const ea = (s) => escH(s);
  const rep = (re, f) => { html = html.replace(re, f); };
  rep(/<html lang="[^"]*"/, `<html lang="${l}"`);
  rep(/<title>[\s\S]*?<\/title>/, `<title>${ea(fitT(T.title))}</title>`);
  rep(/<meta name="description" content="[^"]*">/, `<meta name="description" content="${ea(fitD(T.desc))}">`);
  rep(/(<link rel="canonical" href=")[^"]*(" id="seo-canon">)/, `$1${url}$2`);
  rep(/(<meta property="og:title" content=")[^"]*(" id="seo-ogt">)/, (m, a, b) => a + ea(fitT(T.title)) + b);
  rep(/(<meta property="og:description" content=")[^"]*(" id="seo-ogd">)/, (m, a, b) => a + ea(fitD(T.desc)) + b);
  rep(/(<meta property="og:url" content=")[^"]*(" id="seo-ogu">)/, `$1${url}$2`);
  rep(/(<meta property="og:locale" content=")[^"]*(" id="seo-ogl">)/, `$1${{ ka: 'ka_GE', ru: 'ru_RU', en: 'en_US' }[l]}$2`);
  rep(/<script type="application\/ld\+json">[\s\S]*?<\/script>/, () => `<script type="application/ld+json">${ld}</script>`);
  rep(/<div id="seo"[^>]*>[\s\S]*?<\/div>/, () => seoBlock(l, cat));
  // скорость: первое фото пиццы на телефоне — самый крупный элемент (LCP); подсказываем браузеру загрузить его сразу, с тем же srcset, что у карточки
  { const f = (cat.pizzas.find((p) => p.photo) || {}).photo || ''; const m = f.match(/^(\/img\/[^"<>]*-w\d+)-(400|600|800|1600)\.webp$/);
    if (m) rep('<link rel="preload" as="image"', `<link rel="preload" as="image" href="${m[1]}-400.webp" imagesrcset="${m[1]}-400.webp 400w, ${m[1]}-600.webp 600w, ${m[1]}-800.webp 800w, ${m[1]}-1600.webp 1600w" imagesizes="(max-width: 599px) 50vw, (max-width: 899px) 34vw, 240px" fetchpriority="high"><link rel="preload" as="image"`); }
  // заголовки, которые ставит сам сайт при смене языка, — те же, что у сервера (цена «от …» из базы), иначе после загрузки страницы подменялись старыми
  { const TT = {}; for (const x of ['ka', 'ru', 'en']) { const tx = seoT(x, cat.pizzas); TT[x] = { t: tx.title, d: tx.desc, u: homeUrl(x), o: { ka: 'ka_GE', ru: 'ru_RU', en: 'en_US' }[x] }; }
    rep(/(window\.__PR_SEO=\(function\(\)\{var T=)\{[\s\S]*?\}\}(,last=)/, (m, a1, a2) => a1 + JSON.stringify(TT).replace(/</g, '\\u003c') + a2); }
  const out = { headers: res.headers };
  const h = new Headers(out.headers); h.set('cache-control', 'public, max-age=0, must-revalidate'); h.set('content-security-policy', "default-src 'self'; script-src 'self' 'unsafe-inline' https://unpkg.com https://mc.yandex.ru https://mc.yandex.com https://yastatic.net https://static.cloudflareinsights.com https://www.googletagmanager.com https://pay.flitt.com https://*.flitt.com https://pay.google.com https://applepay.cdn-apple.com; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://unpkg.com https://pay.flitt.com https://*.flitt.com; font-src 'self' data: https://fonts.gstatic.com https://pay.flitt.com https://*.flitt.com; img-src 'self' data: blob: https://*.google-analytics.com https://*.googletagmanager.com https://*.tile.openstreetmap.org https://tile.openstreetmap.org https://unpkg.com https://mc.yandex.ru https://mc.yandex.com https://pay.flitt.com https://*.flitt.com https://*.gstatic.com https://pay.google.com; connect-src 'self' https://router.project-osrm.org https://*.google-analytics.com https://*.analytics.google.com https://*.googletagmanager.com https://mc.yandex.ru https://mc.yandex.com https://cloudflareinsights.com https://pay.flitt.com https://*.flitt.com https://pay.google.com https://*.google.com https://*.apple.com; frame-src https://mc.yandex.ru https://mc.yandex.com https:; worker-src 'self'; manifest-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self' https:"); for (const [k, v] of Object.entries(SEC_HEADERS)) h.set(k, v); h.set('strict-transport-security', 'max-age=31536000'); h.delete('etag'); h.set('content-language', l);
  return new Response(html, { status: 200, headers: h });
}
function seoShell(l, { title, desc, path, body, ld, noindex }) {
  const T = SEO_T[l]; title = fitT(title); desc = fitD(desc);
  const langs = ['ka', 'ru', 'en'].map((x) => x === l ? `<b>${x.toUpperCase()}</b>` : `<a href="${LP[x]}${path}">${x.toUpperCase()}</a>`).join(' ');
  return `<!DOCTYPE html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escH(title)}</title><meta name="description" content="${escH(desc)}">
<link rel="canonical" href="${SITE}${LP[l]}${path}">${altLinks(path)}${SEO_VERIFY}<meta name="robots" content="${noindex ? 'noindex, follow' : 'index, follow, max-image-preview:large'}">
<meta property="og:type" content="website"><meta property="og:site_name" content="Pizza Room"><meta property="og:title" content="${escH(title)}"><meta property="og:description" content="${escH(desc)}"><meta property="og:url" content="${SITE}${LP[l]}${path}"><meta property="og:image" content="${SITE}/img/og-v2-1200.jpg"><meta name="twitter:card" content="summary_large_image">
<link rel="icon" href="/favicon.ico" sizes="48x48"><link rel="icon" type="image/png" sizes="96x96" href="/favicon-v4-96.png"><link rel="icon" type="image/png" sizes="192x192" href="/favicon-v4-192.png"><link rel="apple-touch-icon" href="/apple-touch-icon-v4.png"><meta name="theme-color" content="#2A1D13">
<style>body{margin:0;background:#F3E9D6;color:#2A1D13;font:16px/1.55 Inter,'Noto Sans Georgian',system-ui,sans-serif}a{color:#8A2414}main{max-width:820px;margin:0 auto;padding:14px 16px 60px}
header{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap}header img{height:44px}.hdr{display:flex;gap:12px;align-items:center}.hcall{font-weight:700;text-decoration:none;color:#2A1D13}@media(max-width:560px){.hcall{display:none}}main{padding-bottom:90px!important}.cta{position:fixed;left:0;right:0;bottom:0;display:flex;gap:8px;padding:10px 12px calc(10px + env(safe-area-inset-bottom));background:rgba(243,233,214,.96);box-shadow:0 -2px 12px rgba(42,29,19,.12);justify-content:center;z-index:9}.cta a{flex:1;max-width:260px;text-align:center;padding:12px 10px;border-radius:12px;font-weight:700;text-decoration:none;font-size:15px}.cta .c1{background:#FFC32B;color:#2A1D13}.cta .c2{background:#2A1D13;color:#fff}.cta .c3{background:#1F8B4C;color:#fff}nav.bc{font-size:13px;color:#7A6450;margin:10px 0}h1{font-size:28px;line-height:1.2;margin:8px 0 12px}h2{font-size:20px;margin:26px 0 10px}
.btn{display:inline-block;background:#F5B82E;color:#2A1D13;font-weight:700;text-decoration:none;padding:12px 22px;border-radius:14px}.card{background:#FBF5EA;border-radius:18px;padding:14px 16px;margin:14px 0}
.hero{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:18px;align-items:center}.hero img{width:100%;height:auto;aspect-ratio:1;object-fit:cover;border-radius:22px;background:#2B2622}@media(max-width:640px){.hero{grid-template-columns:1fr}.hero img{max-width:300px;margin:0 auto;display:block}}
.price{font-size:30px;font-weight:800}.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(150px,1fr));gap:12px}.grid a{display:block;background:#FBF5EA;border-radius:16px;padding:8px;text-decoration:none;color:#2A1D13;font-size:14px}.grid img{width:100%;height:auto;aspect-ratio:1;object-fit:cover;border-radius:12px}
table{width:100%;border-collapse:collapse}td{padding:8px 4px;border-bottom:1px solid #E5D6BD;vertical-align:top}td.p{text-align:right;white-space:nowrap;font-weight:700}small{color:#7A6450}footer{font-size:13px;color:#7A6450;margin-top:34px}</style>
<script type="application/ld+json">${JSON.stringify(ld).replace(/</g, '\\u003c')}</script>${ymSnippet()}</head>
<body><main><header><a href="${LP[l]}/"><img src="/logo-dark.png" alt="Pizza Room"></a><span class="hdr"><a class="hcall" href="tel:+995514888800">+995 514 88 88 00</a> ${langs}</span></header>${body}
<footer><div class="card"><b>Pizza Room</b> · ${escH(T.addrv)}<br>${escH(T.hours)} 11:00–23:00 · <a href="tel:+995514888800">+995 514 88 88 00</a><br>${escH(T.del)} · ${escH(T.pick)}</div>
<a href="${LP[l]}/">${escH(T.home)}</a> · <a href="${LP[l]}/menu">${escH(T.menu)}</a> · <a href="${LP[l]}/delivery">${escH(SEO_P[l].del)}</a> · <a href="${LP[l]}/about">${escH(SEO_P[l].about)}</a> · <a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)}</a> · <a href="${LP[l]}/best-pizza">${escH(SEO_BEST[l].nav)}</a> · <a href="${LP[l]}/pizzeria">${escH(SEO_MALL[l].nav)}</a> · <a href="/terms${l === 'ka' ? '' : '?lang=' + l}">Terms</a> · <a href="/privacy${l === 'ka' ? '' : '?lang=' + l}">Privacy</a><p style="text-align:center;margin-top:14px"><a href="https://madloba.info/?utm_source=site-button" target="_blank" rel="noopener"><img src="https://madloba.info/static/btn/1.png" alt="madloba.info" title="madloba.info" width="88" height="31" loading="lazy"></a></p></footer><div class="cta"><a class="c1" href="${LP[l]}/">${escH(SEO_CTA[l][0])}</a><a class="c2" href="tel:+995514888800" aria-label="${escH(SEO_CTA[l][1])}">📞 ${escH(SEO_CTA[l][1])}</a><a class="c3" href="https://wa.me/995514888800" rel="noopener">WhatsApp</a></div><script src="/goals.js" defer></script></main></body></html>`;
}
const htmlRes = (html, status = 200, maxAge = 300) => new Response(html, { status, headers: Object.assign({ 'content-type': 'text/html; charset=utf-8', 'cache-control': `public, max-age=${maxAge}`, 'content-security-policy': SEO_CSP }, SEC_HEADERS) });
const freeTxt = (S, l) => { const f = Number(((S && S.delivery) || {}).freeFrom) || 0; return f > 0 ? { ru: ' Заказ от ' + f + ' ₾ — доставка бесплатно.', en: ' Orders from ' + f + ' GEL — free delivery.', ka: ' ' + f + ' ₾-დან შეკვეთაზე მიტანა უფასოა.' }[l] : ''; };
/* FAQ на странице каждой пиццы: цена, размер, доставка, самовывоз — цифры из базы и настроек доставки */
const PIZZA_FAQ = {
  ka: [['რა ღირს პიცა „%N%“?', 'პიცა „%N%“ (%S%) — %P% ₾ საიტზე და Batumi Mall-ში.'], ['შეიძლება „%N%“-ის მიტანა სახლში?', 'დიახ, ბათუმში მიტანა — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾, დრო — %T% წუთი.%FREE% შეკვეთა საიტზე ან +995 514 88 88 00.'], ['შეიძლება თვითონ წავიღო?', 'დიახ, უფასოდ — Batumi Mall, ზურაბ გორგილაძის ქ. 88, ყოველდღე 11:00–23:00. პიცა ცხვება შეკვეთისთანავე.']],
  ru: [['Сколько стоит пицца «%N%»?', 'Пицца «%N%» (%S%) — %P% ₾ на сайте и в Batumi Mall.'], ['Можно заказать «%N%» с доставкой?', 'Да, доставка по Батуми — %CITY% ₾, район аэропорта — %AIR% ₾, время — %T% минут.%FREE% Заказ на сайте или по телефону +995 514 88 88 00.'], ['Можно забрать самому?', 'Да, бесплатно — Batumi Mall, ул. Зураба Горгиладзе, 88, ежедневно 11:00–23:00. Пиццу готовим сразу после заказа.']],
  en: [['How much is the %N% pizza?', '%N% pizza (%S%) costs %P% GEL on the website and at Batumi Mall.'], ['Can I get %N% delivered?', 'Yes — delivery in Batumi is %CITY% GEL, airport area %AIR% GEL, in %T% minutes.%FREE% Order online or call +995 514 88 88 00.'], ['Can I pick it up myself?', 'Yes, free — Batumi Mall, 88 Zurab Gorgiladze St, daily 11:00–23:00. Every pizza is baked right after you order.']] };
/* старые адреса страниц пицц (до переименования) → код пиццы */
const PIZZA_SLUG_ALIAS = { 'pepperoni-chorizo': 'chorizo', 'spanish-chorizo': 'chorizo', 'pepperoni-diablo': 'diablo', 'pepperoni-grill': 'pepgrill' };
async function seoPizza(env, l, slug) {
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]); const T = SEO_T[l];
  let p = cat.pizzasAll.find((x) => slugOf(x) === slug);
  if (!p) { const byId = cat.pizzasAll.find((x) => x.id === slug || x.id === PIZZA_SLUG_ALIAS[slug]); if (byId) return Response.redirect(`${SITE}${LP[l]}/pizza/${slugOf(byId)}`, 301);
    /* пицца переименована или снята с меню — не 404 (Google видел старый адрес), а 301 в меню */
    return Response.redirect(`${SITE}${LP[l]}/menu`, 301); }
  const n = NM(p, l), d = DS(p, l), pr = gelS(p.price_tetri), path = `/pizza/${slugOf(p)}`, img = photoOf(p);
  const others = cat.pizzas.filter((x) => x.id !== p.id).map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('');
  const ld = [{ '@context': 'https://schema.org', '@type': 'Product', name: n, description: d, image: SITE + img, brand: { '@type': 'Brand', name: 'Pizza Room' }, category: 'Pizza',
    offers: { '@type': 'Offer', price: pr, priceCurrency: 'GEL', availability: p.in_stock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock', url: SITE + LP[l] + path, seller: { '@id': SITE + '/#restaurant' } } },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: T.menu, item: `${SITE}${LP[l]}/menu` }, { '@type': 'ListItem', position: 3, name: n, item: SITE + LP[l] + path }] }];
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, dflt) => { const z = Z.find((x) => x.id === id); return z ? z.fee : dflt; };
  const size = String(p.size || '33 см').replace(/см/g, T.cm);
  const faq = PIZZA_FAQ[l].map((qa) => qa.map((s) => s.split('%N%').join(n).replace('%S%', size).replace('%P%', pr).replace('%CITY%', fee('city', 7)).replace('%AIR%', fee('airport', 10)).replace('%FREE%', freeTxt(S, l)).replace('%T%', `${D.tmin || 35}–${D.tmax || 40}`)));
  ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › <a href="${LP[l]}/menu">${escH(T.menu)}</a> › ${escH(n)}</nav>
<h1>${escH(l === 'ru' ? 'Пицца ' + n : l === 'en' ? n + ' pizza' : n)}</h1><div class="hero"><img src="${escH(img)}" alt="${escH(n)} — Pizza Room Batumi" width="600" height="600"><div><p>${escH(d)}</p><p><small>${escH(String(p.size || '33 см').replace(/см/g, T.cm))}</small></p><div class="price">${pr} ₾</div><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p><p>${escH(T.del)}<br>${escH(T.pick)}</p></div></div>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/delivery">${escH(SEO_P[l].del)} →</a> · <a href="${LP[l]}/menu">${escH(T.menu)} →</a></p>
<h2>${escH(T.other)}</h2><div class="grid">${others}</div>`;
  return htmlRes(seoShell(l, { title: T.ptitle(n, pr), desc: T.pdesc(n, d), path, body, ld, noindex: p.in_stock === 0 }));
}
const MENU_FAQ = {
  ka: [['რა ღირს პიცა Pizza Room-ში?', 'პიცა 33 სმ — %MIN%-დან %MAX% ₾-მდე. მენიუში %N% სახის პიცაა.'], ['რა ზომისაა პიცა?', 'ყველა პიცა 33 სმ-იანია, ცხვება შეკვეთისთანავე.'], ['რა ღირს მიტანა ბათუმში?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾, დრო — %T% წუთი.%FREE% Batumi Mall-დან წაღება უფასოა.'], ['როგორ გადავიხადო?', 'ონლაინ ბარათით საიტზე, ან კურიერთან ნაღდით ან ბარათით.']],
  ru: [['Сколько стоит пицца в Pizza Room?', 'Пицца 33 см — от %MIN% до %MAX% ₾. В меню %N% видов пиццы.'], ['Какого размера пицца?', 'Все пиццы 33 см, готовим сразу после заказа.'], ['Сколько стоит доставка по Батуми?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾, время — %T% минут.%FREE% Самовывоз из Batumi Mall бесплатно.'], ['Как оплатить?', 'Картой онлайн на сайте или курьеру наличными / картой.']],
  en: [['How much is a pizza at Pizza Room?', '33 cm pizza costs %MIN% to %MAX% GEL. There are %N% pizzas on the menu.'], ['What size are the pizzas?', 'All pizzas are 33 cm and baked right after you order.'], ['How much is delivery in Batumi?', 'Batumi — %CITY% GEL, airport area — %AIR% GEL, delivery time — %T% minutes.%FREE% Pick-up at Batumi Mall is free.'], ['How can I pay?', 'Online by card on the website, or cash / card to the courier.']] };
async function seoMenu(env, l) {
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]); const T = SEO_T[l]; const P = SEO_P[l];
  const cmL = (x) => escH(String(x).replace(/см/g, T.cm));
  const secs = cat.cats.map((c) => { const items = cat.prods.filter((p) => p.category_id === c.id); if (!items.length) return '';
    return `<h2>${escH(NM(c, l))}</h2><table>${items.map((p) => `<tr><td>${p.category_id === 'pizza' ? `<a href="${LP[l]}/pizza/${slugOf(p)}"><b>${escH(NM(p, l))}</b></a>` : `<b>${escH(NM(p, l))}</b>`}${DS(p, l) ? `<br><small>${escH(DS(p, l))}</small>` : ''}${p.size ? ` <small>· ${cmL(p.size)}</small>` : ''}</td><td class="p">${gelS(p.price_tetri)} ₾</td></tr>`).join('')}</table>`; }).join('');
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const pr = cat.pizzas.map((p) => p.price_tetri); const faq = cat.pizzas.length ? MENU_FAQ[l].map(([q, a]) => [q, a.replace('%MIN%', gelS(Math.min(...pr))).replace('%MAX%', gelS(Math.max(...pr))).replace('%N%', cat.pizzas.length)
    .replace('%CITY%', fee('city', 7)).replace('%AIR%', fee('airport', 10)).replace('%FREE%', freeTxt(S, l)).replace('%T%', `${D.tmin || 35}–${D.tmax || 40}`)]) : [];
  const ld = [{ '@context': 'https://schema.org', '@type': 'Menu', name: 'Pizza Room — ' + T.menu, url: `${SITE}${LP[l]}/menu`, inLanguage: l,
    hasMenuSection: cat.cats.map((c) => ({ '@type': 'MenuSection', name: NM(c, l), hasMenuItem: cat.prods.filter((p) => p.category_id === c.id).map((p) => ({ '@type': 'MenuItem', name: NM(p, l), description: DS(p, l) || undefined, offers: { '@type': 'Offer', price: gelS(p.price_tetri), priceCurrency: 'GEL' } })) })).filter((s) => s.hasMenuItem.length) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: T.menu, item: `${SITE}${LP[l]}/menu` }] }];
  if (faq.length) ld.push({ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) });
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(T.menu)}</nav><h1>${escH(T.menu)} — Pizza Room</h1><p>${escH(T.lead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>${secs}
${faq.length ? `<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}` : ''}<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/about">${escH(P.about)} →</a></p>`;
  const mn = cat.pizzas.map((p) => p.price_tetri).filter((x) => x > 0); const fill = (t) => t.split('{N}').join(String(cat.pizzas.length)).split('{MIN}').join(mn.length ? gelS(Math.min(...mn)) : '25');
  return htmlRes(seoShell(l, { title: fill(T.mtitle), desc: fill(T.mdesc), path: '/menu', body, ld }));
}
function seo404(l) {
  const T = SEO_T[l];
  return htmlRes(seoShell(l, { title: T.nf + ' — Pizza Room', desc: T.desc, path: '/', body: `<h1>${escH(T.nf)}</h1><p>${escH(T.nfp)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p><p><a href="${LP[l]}/menu">${escH(T.menu)}</a></p>`, ld: {} }).replace('<meta name="robots" content="index, follow, max-image-preview:large">', '<meta name="robots" content="noindex">'), 404, 60);
}
/* SEO-страницы под главные запросы: «доставка пиццы Батуми», «пиццерия Батуми» — на 3 языках */
const SEO_CTA = { ka: ['შეკვეთა ონლაინ', 'დარეკვა'], ru: ['Заказать онлайн', 'Позвонить'], en: ['Order online', 'Call'] };
const SEO_P = {
  ka: { dTitle: 'პიცის მიტანა ბათუმში — პიცა ადგილზე მიტანით 35–40 წუთში | Pizza Room', dDesc: 'პიცა ადგილზე მიტანით ბათუმში 35–40 წუთში — სახლში, ოფისში თუ სასტუმროში. შეკვეთა საიტზე ან ტელეფონით, ნაღდით ან ბარათით.',
    dH1: 'პიცის მიტანა ბათუმში', dLead: 'პიცა გამოძახებით და ადგილზე მიტანით ბათუმში: ცხელ იტალიურ პიცას ქალაქის ნებისმიერ მისამართზე — სახლში, ოფისში თუ სასტუმროში — 35–40 წუთში მოგიტანთ. ვაცხობთ შეკვეთისთანავე, მხოლოდ იტალიური ინგრედიენტებით.',
    zones: 'მიტანის ზონები და ფასი', how: 'როგორ შევუკვეთოთ', steps: ['აირჩიეთ პიცა საიტზე ან დარეკეთ +995 514 88 88 00', 'მიუთითეთ მისამართი — საიტი თავად დაითვლის მანძილს და მიტანის დროს', 'გადაიხადეთ ონლაინ ბარათით ან კურიერთან ნაღდით/ბარათით', 'ადევნეთ თვალი შეკვეთას საიტზე — მზადაა, კურიერი გზაშია'],
    faq: [['რამდენ ხანში მოიტანთ?', 'ჩვეულებრივ 35–40 წუთში. დატვირთულ საათებში შეიძლება ცოტა მეტი დასჭირდეს — საიტზე ზუსტ დროს ნახავთ.'], ['რა ღირს მიტანა?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE%'], ['რა საათებში მუშაობთ?', 'ყოველდღე 11:00–23:00.'], ['შეიძლება თვითონ წავიღო?', 'დიახ, Batumi Mall-იდან (ზურაბ გორგილაძის ქ. 88) — უფასოდ.'], ['როგორ გამოვიძახო პიცა სახლში ან სასტუმროში?', 'შეუკვეთეთ pizzaroom.ge-ზე ან დარეკეთ +995 514 88 88 00 და მიუთითეთ მისამართი — პიცას ბათუმის ნებისმიერ წერტილში მოგიტანთ.']],
    aTitle: 'პიცერია ბათუმში — Pizza Room, Batumi Mall', aDesc: 'Pizza Room — ბათუმის ერთ-ერთი პირველი პიცერია: იტალიური პიცა იტალიური ინგრედიენტებით 2017 წლიდან. Batumi Mall, ზურაბ გორგილაძის ქ. 88. დარბაზი, წასაღები, მიტანა.',
    aH1: 'პიცერია ბათუმში — Pizza Room', aLead: '2017 წლიდან ვაცხობთ ნამდვილ იტალიურ პიცას ბათუმში. რეცეპტები არ იცვლება, ინგრედიენტები — მხოლოდ იტალიიდან.', story: [['2017', 'გავხსენით პირველი Pizza Room ბათუმში — ერთი ღუმელი, რამდენიმე რეცეპტი და დიდი სიყვარული პიცისადმი.'], ['2018', 'გადავედით Batumi Mall-ში: დარბაზი, წასაღები და მიტანა ქალაქში ყოველდღე 11:00–23:00.'], ['დღეს', 'შეფასება 9,8 მიტანის სერვისებში, 5,0 Yandex რუკებზე და საკუთარი საიტი ონლაინ შეკვეთით და შეკვეთის თვალყურის დევნებით.']], storyH: 'ჩვენი ისტორია',
    aPts: [['📍 სად ვართ', 'Batumi Mall, მე-2 სართული — ზურაბ გორგილაძის ქ. 88, ბათუმი'], ['🕚 საათები', 'ყოველდღე 11:00–23:00'], ['🍕 რას ვაცხობთ', 'იტალიური პიცა 33 სმ — მარგარიტადან ორაგულამდე, კომბო, სასმელები, ყავა'], ['🛵 მიტანა', 'ბათუმში 35–40 წუთში, ასევე Wolt-სა და Glovo-ზე']],
    map: 'რუკაზე', del: 'პიცის მიტანა', about: 'პიცერიის შესახებ' },
  ru: { dTitle: 'Доставка пиццы в Батуми за 35–40 минут — заказать пиццу онлайн | Pizza Room', dDesc: 'Горячая пицца с доставкой по Батуми за 35–40 минут — домой, в офис или отель. Заказ на сайте или по телефону.',
    dH1: 'Доставка пиццы в Батуми', dLead: 'Пицца на дом в Батуми: привезём горячую итальянскую пиццу в любую точку города — домой, в офис или в отель — за 35–40 минут. Готовим сразу после заказа, только на итальянских продуктах.',
    zones: 'Зоны и стоимость доставки', how: 'Как заказать', steps: ['Выберите пиццу на сайте или позвоните +995 514 88 88 00', 'Укажите адрес — сайт сам покажет расстояние и время доставки', 'Оплатите картой онлайн или курьеру наличными / картой', 'Следите за заказом на сайте: готовится, курьер в пути'],
    faq: [['Сколько ждать доставку?', 'Обычно 35–40 минут. В часы пик может быть чуть дольше — точное время видно на сайте при заказе.'], ['Сколько стоит доставка?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE%'], ['Когда вы работаете?', 'Ежедневно с 11:00 до 23:00.'], ['Можно забрать самому?', 'Да, бесплатно — из Batumi Mall (ул. Зураба Горгиладзе, 88).'], ['Как заказать пиццу на дом или в отель?', 'Закажите на pizzaroom.ge или по телефону +995 514 88 88 00 и укажите адрес — привезём в любую точку Батуми.']],
    aTitle: 'Пиццерия в Батуми — Pizza Room в Batumi Mall', aDesc: 'Pizza Room — одна из первых пиццерий Батуми: итальянская пицца на итальянских продуктах с 2017 года. Batumi Mall, ул. Зураба Горгиладзе, 88. Зал, с собой, доставка.',
    aH1: 'Пиццерия в Батуми — Pizza Room', aLead: 'С 2017 года печём настоящую итальянскую пиццу в Батуми. Рецепты не меняем, продукты — только из Италии.', story: [['2017', 'Открыли первую пиццерию Pizza Room в Батуми: одна печь, несколько рецептов и большая любовь к пицце.'], ['2018', 'Переехали в Batumi Mall: зал, еда с собой и доставка по городу ежедневно с 11:00 до 23:00.'], ['Сегодня', 'Оценка 9,8 в службах доставки, 5,0 на Яндекс Картах и свой сайт с онлайн-заказом и отслеживанием заказа.']], storyH: 'Наша история',
    aPts: [['📍 Где мы', 'Batumi Mall, 2 этаж — ул. Зураба Горгиладзе, 88, Батуми'], ['🕚 Часы работы', 'Ежедневно 11:00–23:00'], ['🍕 Что готовим', 'Итальянская пицца 33 см — от Маргариты до пиццы с лососем, комбо, напитки, кофе'], ['🛵 Доставка', 'По Батуми за 35–40 минут, а также на Wolt и Glovo']],
    map: 'На карте', del: 'Доставка пиццы', about: 'О пиццерии' },
  en: { dTitle: 'Pizza delivery Batumi in 35–40 minutes — order pizza online | Pizza Room', dDesc: 'Hot pizza delivered anywhere in Batumi in 35–40 minutes — home, office or hotel. Order online or by phone.',
    dH1: 'Pizza delivery in Batumi', dLead: 'We deliver hot Italian pizza anywhere in Batumi — to your home, office or hotel — in 35–40 minutes. Baked right after you order, with Italian ingredients only.',
    zones: 'Delivery areas and fees', how: 'How to order', steps: ['Pick your pizza on the website or call +995 514 88 88 00', 'Enter your address — the site shows distance and delivery time', 'Pay online by card, or cash / card to the courier', 'Track your order live: baking, courier on the way'],
    faq: [['How long does delivery take?', 'Usually 35–40 minutes. At peak times it may take a little longer — the site shows the exact time.'], ['How much is delivery?', 'Batumi — %CITY% GEL, airport area — %AIR% GEL.%FREE%'], ['What are your hours?', 'Every day 11:00–23:00.'], ['Can I pick up myself?', 'Yes, free — at Batumi Mall, 88 Zurab Gorgiladze St.'], ['Can you deliver pizza to my hotel or apartment?', 'Yes — order at pizzaroom.ge or call +995 514 88 88 00 and enter the address. We deliver anywhere in Batumi.']],
    aTitle: 'Pizzeria in Batumi — Pizza Room at Batumi Mall', aDesc: 'Pizza Room — one of the first pizzerias in Batumi: Italian pizza with Italian ingredients since 2017. Batumi Mall, 88 Zurab Gorgiladze St. Dine-in, takeaway, delivery.',
    aH1: 'Pizzeria in Batumi — Pizza Room', aLead: 'Since 2017 we have been baking real Italian pizza in Batumi. Our recipes never change, and our ingredients come from Italy.', story: [['2017', 'We opened the first Pizza Room in Batumi: one oven, a few recipes and a big love for pizza.'], ['2018', 'We moved to Batumi Mall: dine-in, takeaway and delivery across the city, every day 11:00–23:00.'], ['Today', 'Rated 9.8 on delivery apps and 5.0 on Yandex Maps, with our own website for online orders and live order tracking.']], storyH: 'Our story',
    aPts: [['📍 Where we are', 'Batumi Mall, 2nd floor — 88 Zurab Gorgiladze St., Batumi'], ['🕚 Opening hours', 'Every day 11:00–23:00'], ['🍕 What we bake', '33 cm Italian pizza — from Margherita to salmon, combos, drinks, coffee'], ['🛵 Delivery', 'Across Batumi in 35–40 minutes, also on Wolt and Glovo']],
    map: 'On the map', del: 'Pizza delivery', about: 'About the pizzeria' } };
async function seoDelivery(env, l) {
  const T = SEO_T[l], P = SEO_P[l]; const S = await getSettings(env); const Z = (S.delivery && S.delivery.zones) || [];
  const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; }; const FF = Number((S.delivery || {}).freeFrom) || 0;
  const faq = P.faq.map(([q, a]) => [q, a.replace('%CITY%', fee('city', 7)).replace('%AIR%', fee('airport', 10)).replace('%FREE%', freeTxt(S, l))]);
  const cat = await seoCatalog(env); const top = cat.pizzas.slice().sort((a, b) => a.price_tetri - b.price_tetri).slice(0, 6);
  const ld = [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: P.del, item: `${SITE}${LP[l]}/delivery` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(P.del)}</nav><h1>${escH(P.dH1)}</h1><p>${escH(P.dLead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(P.zones)}</h2><table>${Z.map((z) => `<tr><td><b>${escH(z[l] || z.ru)}</b></td><td class="p">${z.fee} ₾</td></tr>`).join('')}${FF ? `<tr><td><b>${escH({ ru: 'Заказ от ' + FF + ' ₾', en: 'Orders from ' + FF + ' GEL', ka: FF + ' ₾-დან შეკვეთა' }[l])}</b></td><td class="p">${escH({ ru: 'бесплатно', en: 'free', ka: 'უფასოდ' }[l])}</td></tr>` : ''}<tr><td>${escH(l === 'ru' ? 'Время доставки' : l === 'en' ? 'Delivery time' : 'მიტანის დრო')}</td><td class="p">${(S.delivery || {}).tmin || 35}–${(S.delivery || {}).tmax || 40} ${l === 'ru' ? 'мин' : l === 'en' ? 'min' : 'წთ'}</td></tr></table>
<h2>${escH(P.how)}</h2><ol>${P.steps.map((x) => `<li>${escH(x)}</li>`).join('')}</ol>
<h2>${escH(T.pizzas)}</h2><div class="grid">${top.map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/airport-delivery">${escH(SEO_AIR[l].nav)} →</a> · <a href="${LP[l]}/hotel-delivery">${escH(SEO_HOTEL[l].nav)} →</a> · <a href="${LP[l]}/about">${escH(P.about)} →</a></p>`;
  return htmlRes(seoShell(l, { title: P.dTitle, desc: FF ? P.dDesc.replace('. ', '.' + freeTxt(S, l) + ' ') : P.dDesc, path: '/delivery', body, ld }));
}
async function seoAbout(env, l) {
  const T = SEO_T[l], P = SEO_P[l];
  const ld = [{ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: P.about, item: `${SITE}${LP[l]}/about` }] },
    { '@context': 'https://schema.org', '@type': 'Restaurant', '@id': SITE + '/#restaurant', name: 'Pizza Room', url: SITE + '/', telephone: '+995514888800', servesCuisine: ['Pizza', 'Italian'], priceRange: '₾₾', foundingDate: '2017',
      address: { '@type': 'PostalAddress', streetAddress: 'Zurab Gorgiladze St. 88 (Batumi Mall)', addressLocality: 'Batumi', addressCountry: 'GE' }, geo: { '@type': 'GeoCoordinates', latitude: 41.64318, longitude: 41.61974 },
      openingHoursSpecification: [{ '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'], opens: '11:00', closes: '23:00' }], hasMenu: `${SITE}${LP[l]}/menu`, hasMap: SEO_GMAP, sameAs: SEO_SAME_AS }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(P.about)}</nav><h1>${escH(P.aH1)}</h1><p>${escH(P.aLead)}</p>
<h2>${escH(P.storyH)}</h2>${P.story.map(([y, d]) => `<p><b>${escH(y)}</b> — ${escH(d)}</p>`).join('')}<h2>${escH(SEO_HOME[l].ptsH)}</h2><ul>${SEO_HOME[l].pts.map((x) => `<li>${escH(x)}</li>`).join('')}</ul>
${P.aPts.map(([t, d]) => `<div class="card"><b>${escH(t)}</b><br>${escH(d)}</div>`).join('')}
<p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a> &nbsp; <a href="${escH(SEO_GMAP)}" rel="noopener">${escH(P.map)}: Google</a> · <a href="https://yandex.com/maps/?pt=41.61974,41.64318&z=17" rel="noopener">Yandex</a></p>
<p>Instagram: <a href="https://www.instagram.com/pizzaroom.batumi/" rel="noopener">@pizzaroom.batumi</a> · <a href="https://www.facebook.com/pizzaroombatumi/" rel="noopener">Facebook</a></p>
<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/menu">${escH(T.menu)} →</a></p>`;
  return htmlRes(seoShell(l, { title: P.aTitle, desc: P.aDesc, path: '/about', body, ld }));
}
/* «Пицца недорого в Батуми» — самые доступные пиццы и комбо, цены только из базы (запросы «пицца недорого батуми», «cheap pizza batumi», «იაფი პიცა ბათუმში») */
const SEO_DEAL = {
  ka: { t: 'იაფი პიცა ბათუმში — კომბო და ფასები %MIN% ₾-დან | Pizza Room', d: 'იაფი და გემრიელი პიცა ბათუმში: 33 სმ პიცა %MIN% ₾-დან, კომბოები, მიტანა ბათუმში %CITY% ₾, წაღება Batumi Mall-დან უფასოდ. შეუკვეთეთ pizzaroom.ge-ზე.',
    h1: 'იაფი პიცა ბათუმში — კომბო და ფასები', lead: 'იტალიური პიცა იტალიური ინგრედიენტებით — ხელმისაწვდომ ფასად. 33 სმ პიცა %MIN% ₾-დან, კომბოები და უფასო წაღება Batumi Mall-დან.',
    cheap: 'ყველაზე ხელმისაწვდომი პიცები', combo: 'კომბოები', was: 'ცალ-ცალკე', save: 'როგორ დავზოგოთ', tips: ['წაიღეთ თავად Batumi Mall-დან — უფასოდ, მიტანის ფასის გარეშე', 'აირჩიეთ კომბო — ცალ-ცალკე ყიდვაზე იაფია'],
    faq: [['რა ღირს ყველაზე იაფი პიცა?', '33 სმ პიცა „%CN%“ — %MIN% ₾. სრული მენიუ და ფასები — მენიუს გვერდზე.'], ['რა ღირს მიტანა?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE% Batumi Mall-დან წაღება უფასოა.'], ['სად ვიყიდო იაფი პიცა ბათუმში?', 'Pizza Room-ში, Batumi Mall (ზურაბ გორგილაძის ქ. 88), ყოველდღე 11:00–23:00, ან შეუკვეთეთ pizzaroom.ge-ზე.']], nav: 'იაფი პიცა და კომბო' },
  ru: { t: 'Пицца недорого в Батуми — комбо и цены от %MIN% ₾ | Pizza Room', d: 'Недорогая и вкусная пицца в Батуми: пицца 33 см от %MIN% ₾, комбо, доставка по Батуми %CITY% ₾, самовывоз из Batumi Mall бесплатно. Закажите на pizzaroom.ge.',
    h1: 'Пицца недорого в Батуми — комбо и цены', lead: 'Итальянская пицца на итальянских продуктах — по доступной цене. Пицца 33 см от %MIN% ₾, комбо и бесплатный самовывоз из Batumi Mall.',
    cheap: 'Самые доступные пиццы', combo: 'Комбо', was: 'по отдельности', save: 'Как сэкономить', tips: ['Заберите заказ сами из Batumi Mall — бесплатно, без оплаты доставки', 'Берите комбо — дешевле, чем покупать по отдельности'],
    faq: [['Сколько стоит самая недорогая пицца?', 'Пицца «%CN%» 33 см — %MIN% ₾. Всё меню с ценами — на странице меню.'], ['Сколько стоит доставка?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE% Самовывоз из Batumi Mall бесплатно.'], ['Где купить недорогую пиццу в Батуми?', 'В Pizza Room в Batumi Mall (ул. Зураба Горгиладзе, 88), ежедневно 11:00–23:00, или закажите на pizzaroom.ge.']], nav: 'Пицца недорого и комбо' },
  en: { t: 'Cheap pizza in Batumi — combos and prices from %MIN% GEL | Pizza Room', d: 'Cheap and tasty pizza in Batumi: 33 cm pizza from %MIN% GEL, combos, delivery in Batumi %CITY% GEL, free pick-up at Batumi Mall. Order at pizzaroom.ge.',
    h1: 'Cheap pizza in Batumi — combos and prices', lead: 'Italian pizza with Italian ingredients at an affordable price. 33 cm pizza from %MIN% GEL, combos and free pick-up at Batumi Mall.',
    cheap: 'Most affordable pizzas', combo: 'Combos', was: 'separately', save: 'How to save', tips: ['Pick up your order at Batumi Mall — free, no delivery fee', 'Choose a combo — cheaper than buying separately'],
    faq: [['How much is the cheapest pizza?', '%CN% pizza, 33 cm — %MIN% GEL. See the full menu and prices on the menu page.'], ['How much is delivery?', 'Batumi — %CITY% GEL, airport area — %AIR% GEL.%FREE% Pick-up at Batumi Mall is free.'], ['Where can I buy cheap pizza in Batumi?', 'At Pizza Room, Batumi Mall (88 Zurab Gorgiladze St), daily 11:00–23:00, or order at pizzaroom.ge.']], nav: 'Cheap pizza & combos' } };
async function seoDeals(env, l) {
  const T = SEO_T[l], P = SEO_P[l], X = SEO_DEAL[l];
  const [cat, S, cmb] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({})), publicCombos(env).catch(() => [])]);
  const cheap = cat.pizzas.slice().sort((a, b) => a.price_tetri - b.price_tetri).slice(0, 6); if (!cheap.length) return seo404(l);
  const combos = cmb.filter((c) => !c.age18 && !c.paused && c.price_tetri > 0);
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const sub = (s) => s.split('%MIN%').join(gelS(cheap[0].price_tetri)).split('%CN%').join(NM(cheap[0], l)).split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l));
  const tips = X.tips.filter((x, i) => i !== 1 || combos.some((c) => c.old_price_tetri > c.price_tetri));
  const faq = X.faq.map((qa) => qa.map(sub));
  const ld = [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: X.nav, item: `${SITE}${LP[l]}/combo` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(sub(X.lead))}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(X.cheap)}</h2><div class="grid">${cheap.map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div>
${combos.length ? `<h2>${escH(X.combo)}</h2><table>${combos.map((c) => `<tr><td><b>${escH(c['name_' + l] || c.name_ru)}</b>${(c['desc_' + l] || c.desc_ru) ? `<br><small>${escH(c['desc_' + l] || c.desc_ru)}</small>` : ''}</td><td class="p">${gelS(c.price_tetri)} ₾${c.old_price_tetri > c.price_tetri ? `<br><small><s>${gelS(c.old_price_tetri)} ₾</s> ${escH(X.was)}</small>` : ''}</td></tr>`).join('')}</table>` : ''}
<h2>${escH(X.save)}</h2><ul>${tips.map((x) => `<li>${escH(x)}</li>`).join('')}</ul>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/menu">${escH(T.menu)} →</a> · <a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/about">${escH(P.about)} →</a> · <a href="${LP[l]}/blog/party-pizza">${escH(SEO_PARTY[l].nav)} →</a></p>`;
  return htmlRes(seoShell(l, { title: sub(X.t), desc: sub(X.d), path: '/combo', body, ld }));
}
/* «Самая вкусная пицца в Батуми / best pizza near me / საუკეთესო პიცა ბათუმში» — только правдивые факты; «популярные» — по реальным продажам за 90 дней */
const SEO_BEST = {
  ka: { t: 'საუკეთესო პიცა ბათუმში თქვენთან ახლოს — შეფასება 9,8 | Pizza Room', d: 'ეძებთ საუკეთესო პიცას ბათუმში? Pizza Room, Batumi Mall: 33 სმ იტალიური პიცა იტალიური ინგრედიენტებით, რეცეპტი 2017 წლიდან. შეფასება 9,8 მიტანის სერვისებში, 5,0 Yandex-ზე. მიტანა %T% წუთში.',
    h1: 'საუკეთესო პიცა ბათუმში — რატომ Pizza Room', lead: 'ეძებთ გემრიელ პიცას ახლოს? Pizza Room — იტალიური პიცერია Batumi Mall-ში: ვაცხობთ 33 სმ პიცას მხოლოდ იტალიური ინგრედიენტებით, რეცეპტით, რომელიც 2017 წლიდან არ შეცვლილა. მოგიტანთ %T% წუთში ან წაიღეთ თავად.',
    whyH: 'რატომ არის ჩვენი პიცა გემრიელი', why: ['მხოლოდ იტალიური ინგრედიენტები', 'რეცეპტი 2017 წლიდან არ იცვლება', '33 სმ პიცა ცხვება შეკვეთისთანავე', 'სტუმრების შეფასება: 9,8 მიტანის სერვისებში და 5,0 Yandex Maps-ზე'],
    popH: 'ყველაზე ხშირად შეკვეთილი პიცები', allH: 'ჩვენი პიცები', nearH: 'პიცა თქვენთან ახლოს',
    near: ['📍 Batumi Mall, ზურაბ გორგილაძის ქ. 88 — ყოველდღე 11:00–23:00', '🛍 წაღება Batumi Mall-დან — უფასოდ', '🛵 მიტანა ბათუმში %T% წუთში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE%'],
    faq: [['სად არის ყველაზე გემრიელი პიცა ბათუმში?', 'გადაწყვეტა თქვენზეა — სტუმრები Pizza Room-ს აფასებენ 9,8-ით მიტანის სერვისებში და 5,0-ით Yandex Maps-ზე. იტალიურ პიცას Batumi Mall-ში 2018 წლიდან ვაცხობთ.'], ['სად ვიპოვო პიცერია ახლოს ბათუმში?', 'Pizza Room — Batumi Mall, ზურაბ გორგილაძის ქ. 88, ყოველდღე 11:00–23:00. თუ შორს ხართ — ბათუმის ნებისმიერ მისამართზე მოგიტანთ %T% წუთში.'], ['რა ღირს პიცა?', '33 სმ პიცა — %MIN%-დან %MAX% ₾-მდე. ყველა ფასი — მენიუში.']], nav: 'საუკეთესო პიცა ბათუმში' },
  ru: { t: 'Где самая вкусная пицца в Батуми — Pizza Room в Batumi Mall', d: 'Где поесть самую вкусную пиццу в Батуми: Pizza Room в Batumi Mall — итальянская пицца 33 см на итальянских продуктах, рецепт с 2017 года. Оценка 9,8 в службах доставки, 5,0 в Яндексе. Доставка за %T% минут.',
    h1: 'Самая вкусная пицца в Батуми — почему выбирают Pizza Room', lead: 'Ищете вкусную пиццу рядом? Pizza Room — итальянская пиццерия в Batumi Mall: печём пиццу 33 см только на итальянских продуктах, по рецепту, который не меняется с 2017 года. Привезём за %T% минут или заберите сами.',
    whyH: 'Почему нашу пиццу называют вкусной', why: ['Только итальянские продукты', 'Рецепт не меняется с 2017 года', 'Пицца 33 см печётся сразу после заказа', 'Оценка гостей: 9,8 в службах доставки и 5,0 в Яндекс Картах'],
    popH: 'Пиццы, которые заказывают чаще всего', allH: 'Наши пиццы', nearH: 'Пицца рядом с вами',
    near: ['📍 Batumi Mall, ул. Зураба Горгиладзе, 88 — ежедневно 11:00–23:00', '🛍 Самовывоз из Batumi Mall — бесплатно', '🛵 Доставка по Батуми за %T% минут — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE%'],
    faq: [['Где самая вкусная пицца в Батуми?', 'Решать вам — гости ставят Pizza Room 9,8 в службах доставки и 5,0 в Яндекс Картах. Итальянскую пиццу в Batumi Mall мы печём с 2018 года.'], ['Где пиццерия рядом со мной в Батуми?', 'Pizza Room — Batumi Mall, ул. Зураба Горгиладзе, 88, ежедневно 11:00–23:00. Если вам далеко — привезём в любую точку Батуми за %T% минут.'], ['Сколько стоит пицца?', 'Пицца 33 см — от %MIN% до %MAX% ₾. Все цены — в меню.']], nav: 'Самая вкусная пицца в Батуми' },
  en: { t: 'Best pizza in Batumi near you — rated 9.8 | Pizza Room', d: 'Looking for the best pizza near you in Batumi? Pizza Room at Batumi Mall: 33 cm Italian pizza with Italian ingredients, same recipe since 2017. Rated 9.8 on delivery apps, 5.0 on Yandex. Delivery in %T% minutes.',
    h1: 'Best pizza in Batumi — why guests choose Pizza Room', lead: 'Looking for great pizza near you? Pizza Room is an Italian pizzeria at Batumi Mall: we bake 33 cm pizza with Italian ingredients only, to a recipe unchanged since 2017. Delivered in %T% minutes, or pick it up yourself.',
    whyH: 'Why guests call our pizza the best', why: ['Italian ingredients only', 'The same recipe since 2017', '33 cm pizza baked right after you order', 'Guest ratings: 9.8 on delivery apps and 5.0 on Yandex Maps'],
    popH: 'Most ordered pizzas', allH: 'Our pizzas', nearH: 'Pizza near you',
    near: ['📍 Batumi Mall, 88 Zurab Gorgiladze St — every day 11:00–23:00', '🛍 Pick-up at Batumi Mall — free', '🛵 Delivery across Batumi in %T% minutes — %CITY% GEL, airport area — %AIR% GEL.%FREE%'],
    faq: [['Where is the best pizza in Batumi?', 'You decide — guests rate Pizza Room 9.8 on delivery apps and 5.0 on Yandex Maps. We have been baking Italian pizza at Batumi Mall since 2018.'], ['Where is a pizzeria near me in Batumi?', 'Pizza Room — Batumi Mall, 88 Zurab Gorgiladze St, every day 11:00–23:00. If you are far away, we deliver anywhere in Batumi in %T% minutes.'], ['How much is a pizza?', '33 cm pizza costs from %MIN% to %MAX% GEL. All prices are on the menu.']], nav: 'Best pizza in Batumi' } };
const SEO_MALL = {
  ka: { t: 'პიცერია ბათუმში — Pizza Room, Batumi Mall (მე-2 სართული) | 11:00–23:00', d: 'პიცერია Pizza Room ბათუმში: Batumi Mall, ზურაბ გორგილაძის ქ. 88, მე-2 სართული. იტალიური პიცა 33 სმ, დარბაზი, წაღება უფასოდ, მიტანა ბათუმში %T% წუთში. ყოველდღე 11:00–23:00.',
    h1: 'პიცერია Pizza Room — Batumi Mall, ბათუმი', lead: 'იტალიური პიცერია ბათუმის ცენტრში, Batumi Mall-ის მე-2 სართულზე. დაჯექით დარბაზში, წაიღეთ თან ან შეუკვეთეთ მიტანა — პიცა ცხვება შეკვეთისთანავე, მხოლოდ იტალიური ინგრედიენტებით.',
    findH: 'როგორ მოგვძებნოთ', find: ['📍 Batumi Mall, ზურაბ გორგილაძის ქ. 88 — მე-2 სართული', '🕚 ყოველდღე 11:00–23:00 (მიტანის შეკვეთები — 22:30-მდე)', '📞 +995 514 88 88 00 · WhatsApp'],
    hallH: 'დარბაზში და წასაღებად', hall: ['🍕 დარბაზი Batumi Mall-ში — მოდით მეგობრებთან ან ოჯახთან ერთად', '☕ ყავა და ჩაი — მხოლოდ დარბაზში და წასაღებად', '🛍 წაღება უფასოა: შეუკვეთეთ საიტზე ან ტელეფონით და აიღეთ მზა პიცა', '🛵 მიტანა ბათუმში %T% წუთში — %CITY% ₾.%FREE%'],
    popH: 'ჩვენი პიცები',
    faq: [['სად მდებარეობს პიცერია Pizza Room?', 'ბათუმში, Batumi Mall-ში — ზურაბ გორგილაძის ქ. 88, მე-2 სართული. ყოველდღე 11:00–23:00.'], ['შეიძლება დარბაზში ჭამა?', 'დიახ, Batumi Mall-ში გვაქვს დარბაზი. ასევე შეგიძლიათ პიცა თან წაიღოთ — უფასოდ.'], ['შეიძლება წინასწარ შეკვეთა და მერე აღება?', 'დიახ — შეუკვეთეთ საიტზე ან დარეკეთ +995 514 88 88 00, აირჩიეთ „წაღება“ და მოდით მზა პიცაზე.'], ['რა ღირს მიტანა?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE%']], nav: 'პიცერია Batumi Mall-ში' },
  ru: { t: 'Пиццерия в Батуми — Pizza Room в Batumi Mall (2 этаж) | 11:00–23:00', d: 'Пиццерия Pizza Room в Батуми: Batumi Mall, ул. Горгиладзе, 88, 2 этаж. Пицца 33 см, зал, самовывоз, доставка по Батуми за %T% минут. Ежедневно 11:00–23:00.',
    h1: 'Пиццерия Pizza Room — Batumi Mall, Батуми', lead: 'Итальянская пиццерия в центре Батуми, на 2 этаже Batumi Mall. Посидите в зале, заберите с собой или закажите доставку — пиццу печём сразу после заказа, только на итальянских продуктах.',
    findH: 'Как нас найти', find: ['📍 Batumi Mall, ул. Зураба Горгиладзе, 88 — 2 этаж', '🕚 Ежедневно 11:00–23:00 (заказы на доставку — до 22:30)', '📞 +995 514 88 88 00 · WhatsApp'],
    hallH: 'В зале и с собой', hall: ['🍕 Зал в Batumi Mall — приходите с друзьями и семьёй', '☕ Кофе и чай — только в зале и навынос', '🛍 Самовывоз бесплатно: закажите на сайте или по телефону и заберите готовую пиццу', '🛵 Доставка по Батуми за %T% минут — %CITY% ₾.%FREE%'],
    popH: 'Наши пиццы',
    faq: [['Где находится пиццерия Pizza Room?', 'В Батуми, в Batumi Mall — ул. Зураба Горгиладзе, 88, 2 этаж. Ежедневно 11:00–23:00.'], ['Можно поесть в зале?', 'Да, у нас есть зал в Batumi Mall. Пиццу можно и забрать с собой — бесплатно.'], ['Можно заказать заранее и забрать?', 'Да — закажите на сайте или позвоните +995 514 88 88 00, выберите «Самовывоз» и приходите за готовой пиццей.'], ['Сколько стоит доставка?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE%']], nav: 'Пиццерия в Batumi Mall' },
  en: { t: 'Pizzeria in Batumi — Pizza Room at Batumi Mall (2nd floor) | 11:00–23:00', d: 'Pizza Room pizzeria in Batumi: Batumi Mall, 88 Gorgiladze St, 2nd floor. 33 cm Italian pizza, dine-in, pick-up, delivery in %T% minutes. Daily 11:00–23:00.',
    h1: 'Pizza Room pizzeria — Batumi Mall, Batumi', lead: 'An Italian pizzeria in central Batumi, on the 2nd floor of Batumi Mall. Dine in, take away or order delivery — every pizza is baked right after you order, with Italian ingredients only.',
    findH: 'How to find us', find: ['📍 Batumi Mall, 88 Zurab Gorgiladze St — 2nd floor', '🕚 Every day 11:00–23:00 (delivery orders until 22:30)', '📞 +995 514 88 88 00 · WhatsApp'],
    hallH: 'Dine in or take away', hall: ['🍕 Dining hall at Batumi Mall — come with friends or family', '☕ Coffee and tea — dine-in and take-away only', '🛍 Free pick-up: order on the website or by phone and collect your pizza ready', '🛵 Delivery across Batumi in %T% minutes — %CITY% GEL.%FREE%'],
    popH: 'Our pizzas',
    faq: [['Where is Pizza Room pizzeria?', 'In Batumi, at Batumi Mall — 88 Zurab Gorgiladze St, 2nd floor. Open every day 11:00–23:00.'], ['Can I eat in?', 'Yes, we have a dining hall at Batumi Mall. You can also take your pizza away — free of charge.'], ['Can I order ahead and pick it up?', 'Yes — order on the website or call +995 514 88 88 00, choose “Pick-up” and come for your ready pizza.'], ['How much is delivery?', 'Across Batumi — %CITY% GEL, airport area — %AIR% GEL.%FREE%']], nav: 'Pizzeria at Batumi Mall' } };
async function seoMall(env, l) {
  const T = SEO_T[l], P = SEO_P[l], X = SEO_MALL[l];
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]);
  const pz = cat.pizzas.filter((p) => p.price_tetri > 0); if (!pz.length) return seo404(l);
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const sub = (s) => s.split('%T%').join(`${D.tmin || 35}–${D.tmax || 40}`).split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l));
  const faq = X.faq.map((qa) => qa.map(sub));
  const ld = [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: X.nav, item: `${SITE}${LP[l]}/pizzeria` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(X.lead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(X.findH)}</h2>${X.find.map((x) => `<div class="card">${escH(x)}</div>`).join('')}<p><a href="${escH(SEO_GMAP)}" rel="noopener">${escH(P.map)}: Google</a> · <a href="https://yandex.com/maps/?pt=41.61974,41.64318&z=17" rel="noopener">Yandex</a> · <a href="https://waze.com/ul?ll=41.64318,41.61974&navigate=yes" rel="noopener">Waze</a></p>
<h2>${escH(X.hallH)}</h2><ul>${X.hall.map((x) => `<li>${escH(sub(x))}</li>`).join('')}</ul>
<h2>${escH(X.popH)}</h2><div class="grid">${pz.slice(0, 6).map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/best-pizza">${escH(SEO_BEST[l].nav)} →</a> · <a href="${LP[l]}/about">${escH(P.about)} →</a></p>`;
  return htmlRes(seoShell(l, { title: sub(X.t), desc: sub(X.d), path: '/pizzeria', body, ld }));
}
/* «Доставка пиццы в район аэропорта Батуми» — цена и порог бесплатной доставки из настроек (запросы «доставка пиццы аэропорт батуми», «pizza delivery batumi airport») */
const SEO_AIR = {
  ka: { t: 'პიცის მიტანა აეროპორტის რაიონში, ბათუმი — %AIR% ₾ | Pizza Room', d: 'ცხელი იტალიური პიცის მიტანა ბათუმის აეროპორტის რაიონში — %AIR% ₾.%FREE% შეკვეთა საიტზე ან +995 514 88 88 00. Pizza Room — ბათუმში 2017 წლიდან, Batumi Mall-ში.',
    h1: 'პიცის მიტანა ბათუმის აეროპორტის რაიონში', lead: 'ცხოვრობთ ან ისვენებთ აეროპორტთან ახლოს? მოგიტანთ ცხელ იტალიურ პიცას სახლში, სასტუმროში ან აპარტამენტში. პიცა ცხვება შეკვეთისთანავე, მხოლოდ იტალიური ინგრედიენტებით.',
    feeH: 'რა ღირს მიტანა', fee: ['🛵 აეროპორტის რაიონი — %AIR% ₾', '🏙 ბათუმი — %CITY% ₾', '⏱ ზუსტ დროს საიტი გაჩვენებთ შეკვეთისას, მისამართის მიხედვით', '🕚 ყოველდღე 11:00–23:00 (მიტანის შეკვეთები — 22:30-მდე)'],
    howH: 'როგორ შევუკვეთოთ', how: ['აირჩიეთ პიცა საიტზე', 'მიუთითეთ მისამართი — სასტუმროს შემთხვევაში ნომერიც', 'გადაიხადეთ ონლაინ ბარათით ან კურიერს', 'ან დაგვირეკეთ / მოგვწერეთ WhatsApp-ზე: +995 514 88 88 00'],
    popH: 'ჩვენი პიცები',
    faq: [['მიგაქვთ პიცა აეროპორტის რაიონში?', 'დიახ — მიტანა აეროპორტის რაიონში ღირს %AIR% ₾.%FREE%'], ['შეიძლება სასტუმროში შეკვეთა?', 'დიახ, მიუთითეთ სასტუმროს სახელი და ნომერი — კურიერი მოგიტანთ.'], ['როგორ გადავიხადო?', 'ონლაინ ბარათით საიტზე ან ნაღდით / ბარათით კურიერთან.']], nav: 'მიტანა აეროპორტის რაიონში' },
  ru: { t: 'Доставка пиццы в район аэропорта Батуми — %AIR% ₾ | Pizza Room', d: 'Горячая итальянская пицца с доставкой в район аэропорта Батуми — %AIR% ₾.%FREE% Заказ на сайте или по телефону +995 514 88 88 00. Pizza Room — в Батуми с 2017 года, Batumi Mall.',
    h1: 'Доставка пиццы в район аэропорта Батуми', lead: 'Живёте или отдыхаете рядом с аэропортом? Привезём горячую итальянскую пиццу домой, в отель или в апартаменты. Пиццу печём сразу после заказа, только на итальянских продуктах.',
    feeH: 'Сколько стоит доставка', fee: ['🛵 Район аэропорта — %AIR% ₾', '🏙 По Батуми — %CITY% ₾', '⏱ Точное время сайт покажет при заказе — по вашему адресу', '🕚 Ежедневно 11:00–23:00 (заказы на доставку — до 22:30)'],
    howH: 'Как заказать', how: ['Выберите пиццу на сайте', 'Укажите адрес — для отеля добавьте номер комнаты', 'Оплатите картой онлайн или курьеру', 'Или позвоните / напишите в WhatsApp: +995 514 88 88 00'],
    popH: 'Наши пиццы',
    faq: [['Вы доставляете пиццу в район аэропорта?', 'Да — доставка в район аэропорта стоит %AIR% ₾.%FREE%'], ['Можно заказать в отель?', 'Да, укажите название отеля и номер комнаты — курьер привезёт.'], ['Как оплатить?', 'Картой онлайн на сайте или наличными / картой курьеру.']], nav: 'Доставка в район аэропорта' },
  en: { t: 'Pizza delivery to Batumi airport area — %AIR% GEL | Pizza Room', d: 'Hot Italian pizza delivered to the Batumi airport area — %AIR% GEL.%FREE% Order online or call +995 514 88 88 00. Pizza Room — in Batumi since 2017, Batumi Mall.',
    h1: 'Pizza delivery to the Batumi airport area', lead: 'Staying or living near the airport? We deliver hot Italian pizza to your home, hotel or apartment. Every pizza is baked right after you order, with Italian ingredients only.',
    feeH: 'Delivery fee', fee: ['🛵 Airport area — %AIR% GEL', '🏙 Batumi — %CITY% GEL', '⏱ The site shows the exact time for your address when you order', '🕚 Every day 11:00–23:00 (delivery orders until 22:30)'],
    howH: 'How to order', how: ['Pick your pizza on the website', 'Enter your address — for a hotel, add the room number', 'Pay online by card, or to the courier', 'Or call / WhatsApp us: +995 514 88 88 00'],
    popH: 'Our pizzas',
    faq: [['Do you deliver pizza to the airport area?', 'Yes — delivery to the airport area costs %AIR% GEL.%FREE%'], ['Can I order to my hotel?', 'Yes, give the hotel name and room number — the courier will bring it.'], ['How can I pay?', 'Online by card on the website, or cash / card to the courier.']], nav: 'Delivery to the airport area' } };
const SEO_HOTEL = {
  ka: { t: 'პიცის მიტანა სასტუმროსა და აპარტამენტში, ბათუმი | Pizza Room', d: 'ცხელი იტალიური პიცა პირდაპირ სასტუმროს ნომერში ან აპარტამენტში ბათუმში — მიტანა %CITY% ₾.%FREE% შეკვეთა საიტზე ან +995 514 88 88 00.',
    h1: 'პიცის მიტანა სასტუმროსა და აპარტამენტში ბათუმში', lead: 'ისვენებთ ბათუმში და არ გინდათ ღამით რესტორნის ძებნა? მოგიტანთ ცხელ იტალიურ პიცას პირდაპირ სასტუმროს ნომერში ან აპარტამენტში. პიცა ცხვება შეკვეთისთანავე, მხოლოდ იტალიური პროდუქტებით.',
    feeH: 'რა ღირს მიტანა', fee: ['🏙 ბათუმი — %CITY% ₾', '🛵 აეროპორტის რაიონი — %AIR% ₾', '⏱ ზუსტ დროს საიტი გაჩვენებთ შეკვეთისას, მისამართის მიხედვით', '🕚 ყოველდღე 11:00–23:00 (მიტანის შეკვეთები — 22:30-მდე)'],
    howH: 'როგორ შევუკვეთოთ სასტუმროში', how: ['აირჩიეთ პიცა საიტზე', 'მისამართში ჩაწერეთ სასტუმროს ან კომპლექსის სახელი, კორპუსი, სართული და ნომერი', 'გადაიხადეთ ონლაინ ბარათით — კურიერს ფულის მომზადება არ დაგჭირდებათ', 'ან მოგვწერეთ WhatsApp-ზე: +995 514 88 88 00'],
    popH: 'ჩვენი პიცები',
    faq: [['მოგაქვთ პიცა სასტუმროს ნომერში?', 'დიახ — მიუთითეთ სასტუმროს სახელი და ნომერი, კურიერი მოგიტანთ. მიტანა ბათუმში ღირს %CITY% ₾.%FREE%'], ['შეიძლება შეკვეთა აპარტამენტში დიდ კომპლექსში?', 'დიახ, მიუთითეთ კომპლექსის სახელი, ბლოკი, სართული და ბინის ნომერი.'], ['როგორ გადავიხადო?', 'ბარათით ონლაინ საიტზე, ან ნაღდი ფულით / ბარათით კურიერთან.']], nav: 'მიტანა სასტუმროში' },
  ru: { t: 'Доставка пиццы в отель и апартаменты в Батуми | Pizza Room', d: 'Горячая итальянская пицца прямо в номер отеля или в апартаменты в Батуми — доставка %CITY% ₾.%FREE% Заказ на сайте или по телефону +995 514 88 88 00.',
    h1: 'Доставка пиццы в отель и апартаменты в Батуми', lead: 'Отдыхаете в Батуми и не хочется вечером искать ресторан? Привезём горячую итальянскую пиццу прямо в номер отеля или в апартаменты. Пиццу печём сразу после заказа, только на итальянских продуктах.',
    feeH: 'Сколько стоит доставка', fee: ['🏙 По Батуми — %CITY% ₾', '🛵 Район аэропорта — %AIR% ₾', '⏱ Точное время сайт покажет при заказе — по вашему адресу', '🕚 Ежедневно 11:00–23:00 (заказы на доставку — до 22:30)'],
    howH: 'Как заказать в отель', how: ['Выберите пиццу на сайте', 'В адресе укажите название отеля или комплекса, блок, этаж и номер', 'Оплатите картой онлайн — курьеру не нужно готовить наличные', 'Или напишите в WhatsApp: +995 514 88 88 00'],
    popH: 'Наши пиццы',
    faq: [['Вы привозите пиццу прямо в отель?', 'Да — укажите название отеля и номер комнаты, курьер привезёт. Доставка по Батуми — %CITY% ₾.%FREE%'], ['Можно заказать в апартаменты в большом комплексе?', 'Да, укажите название комплекса, блок, этаж и номер квартиры.'], ['Как оплатить?', 'Картой онлайн на сайте или наличными / картой курьеру.']], nav: 'Доставка в отель' },
  en: { t: 'Pizza delivery to your hotel or apartment in Batumi | Pizza Room', d: 'Hot Italian pizza delivered straight to your hotel room or apartment in Batumi — delivery %CITY% GEL.%FREE% Order online or call +995 514 88 88 00.',
    h1: 'Pizza delivery to your hotel or apartment in Batumi', lead: 'On holiday in Batumi and don\'t feel like looking for a restaurant at night? We deliver hot Italian pizza straight to your hotel room or apartment. Every pizza is baked right after you order, with Italian ingredients only.',
    feeH: 'Delivery fee', fee: ['🏙 Batumi — %CITY% GEL', '🛵 Airport area — %AIR% GEL', '⏱ The site shows the exact time for your address when you order', '🕚 Every day 11:00–23:00 (delivery orders until 22:30)'],
    howH: 'How to order to a hotel', how: ['Pick your pizza on the website', 'In the address, add the hotel or complex name, block, floor and room number', 'Pay online by card — no need to have cash for the courier', 'Or message us on WhatsApp: +995 514 88 88 00'],
    popH: 'Our pizzas',
    faq: [['Do you deliver pizza to hotels?', 'Yes — give the hotel name and room number and the courier will bring it. Delivery in Batumi costs %CITY% GEL.%FREE%'], ['Can I order to an apartment in a large complex?', 'Yes, give the complex name, block, floor and apartment number.'], ['How can I pay?', 'Online by card on the website, or cash / card to the courier.']], nav: 'Hotel delivery' } };
async function seoAirport(env, l, kind) {
  const T = SEO_T[l], P = SEO_P[l], X = kind === 'hotel' ? SEO_HOTEL[l] : SEO_AIR[l]; const PATH = kind === 'hotel' ? '/hotel-delivery' : '/airport-delivery';
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]);
  const pz = cat.pizzas.filter((p) => p.price_tetri > 0); if (!pz.length) return seo404(l);
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const sub = (s) => s.split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l));
  const faq = X.faq.map((qa) => qa.map(sub));
  const ld = [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: P.del, item: `${SITE}${LP[l]}/delivery` }, { '@type': 'ListItem', position: 3, name: X.nav, item: `${SITE}${LP[l]}${PATH}` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › <a href="${LP[l]}/delivery">${escH(P.del)}</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(X.lead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(X.feeH)}</h2>${X.fee.map((x) => `<div class="card">${escH(sub(x))}</div>`).join('')}${freeTxt(S, l) ? `<p>${escH(freeTxt(S, l).trim())}</p>` : ''}
<h2>${escH(X.howH)}</h2><ol>${X.how.map((x) => `<li>${escH(x)}</li>`).join('')}</ol>
<h2>${escH(X.popH)}</h2><div class="grid">${pz.slice(0, 6).map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/pizzeria">${escH(SEO_MALL[l].nav)} →</a> · <a href="${LP[l]}/best-pizza">${escH(SEO_BEST[l].nav)} →</a> · <a href="${LP[l]}${kind === 'hotel' ? '/airport-delivery' : '/hotel-delivery'}">${escH((kind === 'hotel' ? SEO_AIR : SEO_HOTEL)[l].nav)} →</a></p>`;
  return htmlRes(seoShell(l, { title: sub(X.t), desc: sub(X.d), path: PATH, body, ld }));
}
async function seoBest(env, l) {
  const T = SEO_T[l], P = SEO_P[l], X = SEO_BEST[l];
  const [cat, S, sold] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({})),
    db(env).all(`SELECT oi.product_id AS id, SUM(oi.qty) AS n FROM order_items oi JOIN orders o ON o.id = oi.order_id WHERE o.status = 'paid' AND o.created_at >= datetime('now', '-90 days') GROUP BY oi.product_id`).catch(() => [])]);
  const pz = cat.pizzas.filter((p) => p.price_tetri > 0); if (!pz.length) return seo404(l);
  const n = {}; for (const r of sold || []) n[r.id] = Number(r.n) || 0;
  const hasSales = pz.filter((p) => n[p.id] > 0).length >= 3;
  const list = hasSales ? pz.slice().sort((a, b) => (n[b.id] || 0) - (n[a.id] || 0)).slice(0, 6) : pz.slice(0, 6);
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const pr = pz.map((p) => p.price_tetri);
  const sub = (s) => s.split('%T%').join(`${D.tmin || 35}–${D.tmax || 40}`).split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l)).split('%MIN%').join(gelS(Math.min(...pr))).split('%MAX%').join(gelS(Math.max(...pr)));
  const faq = X.faq.map((qa) => qa.map(sub));
  const ld = [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: X.nav, item: `${SITE}${LP[l]}/best-pizza` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(sub(X.lead))}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(X.whyH)}</h2><ul>${X.why.map((x) => `<li>${escH(x)}</li>`).join('')}</ul>
<h2>${escH(hasSales ? X.popH : X.allH)}</h2><div class="grid">${list.map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>
<h2>${escH(X.nearH)}</h2>${X.near.map((x) => `<div class="card">${escH(sub(x))}</div>`).join('')}<p><a href="${escH(SEO_GMAP)}" rel="noopener">${escH(P.map)}: Google</a> · <a href="https://yandex.com/maps/?pt=41.61974,41.64318&z=17" rel="noopener">Yandex</a></p>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)} →</a> · <a href="${LP[l]}/about">${escH(P.about)} →</a></p>`;
  return htmlRes(seoShell(l, { title: sub(X.t), desc: sub(X.d), path: '/best-pizza', body, ld }));
}
/* Блог: статьи под реальные запросы (1 в неделю). Факты — только из меню, комбо и настроек доставки */
const SEO_BLOG = {
  ka: { nav: 'ბლოგი', t: 'ბლოგი — რჩევები პიცაზე ბათუმში | Pizza Room', d: 'Pizza Room-ის ბლოგი: რამდენი პიცა შევუკვეთოთ კომპანიისთვის, როგორ დავზოგოთ და როგორ შევუკვეთოთ მიტანა ბათუმში.', h1: 'Pizza Room-ის ბლოგი', more: 'წაკითხვა' },
  ru: { nav: 'Блог', t: 'Блог — советы о пицце в Батуми | Pizza Room', d: 'Блог Pizza Room: сколько пиццы заказать на компанию, как сэкономить и как заказать доставку пиццы в Батуми.', h1: 'Блог Pizza Room', more: 'Читать' },
  en: { nav: 'Blog', t: 'Blog — pizza tips in Batumi | Pizza Room', d: 'Pizza Room blog: how much pizza to order for a group, how to save and how to order pizza delivery in Batumi.', h1: 'Pizza Room blog', more: 'Read' } };
const SEO_PARTY = {
  ka: { t: 'პიცა კომპანიისთვის ბათუმში — რამდენი შევუკვეთოთ | Pizza Room', d: 'რამდენი პიცა შევუკვეთოთ წვეულებისთვის, დაბადების დღისთვის ან ოფისისთვის: მარტივი ცხრილი, პარტი-კომბოები და მიტანა ბათუმში %CITY% ₾.%FREE%',
    h1: 'პიცა კომპანიისთვის: რამდენი შევუკვეთოთ და როგორ დავზოგოთ', lead: 'დაბადების დღე, მეგობრები სახლში, ოფისი ან ფეხბურთის საღამო — პიცა ყველაზე მარტივი გამოსავალია. აქ მოკლედ: რამდენი პიცა ავიღოთ, რომელი გემოები ავირჩიოთ და როგორ დავზოგოთ.',
    howH: 'რამდენი პიცა შევუკვეთოთ', how: 'ჩვენი პიცა 33 სმ-ია. თუ სუფრაზე სხვა საჭმელიც არის, ერთი პიცა ჩვეულებრივ ორ ადამიანზე საკმარისია. თუ პიცა მთავარი კერძია — აიღეთ ცოტა მეტი, ერთი პიცა ერთ-ორ ადამიანზე.',
    tbl: [['სტუმრები', 'სხვა საჭმელთან ერთად', 'პიცა — მთავარი კერძი'], ['4', '2 პიცა', '3 პიცა'], ['6', '3 პიცა', '4–5 პიცა'], ['10', '5 პიცა', '7–8 პიცა'], ['15', '7–8 პიცა', '10–12 პიცა']],
    mixH: 'რომელი გემოები ავირჩიოთ', mix: ['ერთი-ორი კლასიკური — ყველას უყვარს', 'ერთი ხორციანი — მშიერი სტუმრებისთვის', 'ერთი თეთრი სოუსით ან ყველით — ვინც ცხარეს არ ჭამს', 'ბავშვებისთვის — მარტივი გემოები, ცხარის გარეშე'], popH: 'ჩვენი პიცები',
    comboH: 'კომბოები კომპანიისთვის', comboNo: 'კომბოების სრული სია და ფასები — კომბოს გვერდზე.',
    delH: 'მიტანა და წაღება', del: ['🏙 მიტანა ბათუმში — %CITY% ₾', '🛵 აეროპორტის რაიონი — %AIR% ₾', '🏬 წაღება Batumi Mall-დან (ზურაბ გორგილაძის ქ. 88) — უფასოდ', '🕚 ყოველდღე 11:00–23:00 (მიტანის შეკვეთები — 22:30-მდე)'], tip: 'დიდი შეკვეთა კონკრეტული დროისთვის გჭირდებათ? დაგვირეკეთ ან მოგვწერეთ WhatsApp-ზე წინასწარ: +995 514 88 88 00.',
    faq: [['რა ზომისაა პიცა?', 'ყველა პიცა 33 სმ-ია.'], ['რამდენი პიცა ავიღო 10 ადამიანზე?', 'თუ სხვა საჭმელიც არის — დაახლოებით 5 პიცა, თუ პიცა მთავარი კერძია — 7–8.'], ['რა ღირს მიტანა?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE% Batumi Mall-დან წაღება უფასოა.']], nav: 'პიცა კომპანიისთვის' },
  ru: { t: 'Пицца на компанию и праздник в Батуми — сколько заказать | Pizza Room', d: 'Сколько пиццы заказать на вечеринку, день рождения или в офис: простая таблица, комбо на компанию и доставка по Батуми %CITY% ₾.%FREE%',
    h1: 'Пицца на компанию: сколько заказать и как сэкономить', lead: 'День рождения, друзья дома, офис или вечер футбола — пицца самый простой выход. Коротко: сколько пиццы брать, какие вкусы выбрать и как сэкономить.',
    howH: 'Сколько пиццы заказать', how: 'Наша пицца — 33 см. Если на столе есть другая еда, одной пиццы обычно хватает на двоих. Если пицца — главное блюдо, берите с запасом: одна пицца на одного-двух человек.',
    tbl: [['Гостей', 'Есть другая еда', 'Пицца — главное блюдо'], ['4', '2 пиццы', '3 пиццы'], ['6', '3 пиццы', '4–5 пицц'], ['10', '5 пицц', '7–8 пицц'], ['15', '7–8 пицц', '10–12 пицц']],
    mixH: 'Какие вкусы выбрать', mix: ['Одну-две классические — их любят все', 'Одну мясную — для самых голодных', 'Одну на белом соусе или сырную — для тех, кто не ест острое', 'Детям — простые вкусы без острого'], popH: 'Наши пиццы',
    comboH: 'Комбо на компанию', comboNo: 'Все комбо и цены — на странице комбо.',
    delH: 'Доставка и самовывоз', del: ['🏙 Доставка по Батуми — %CITY% ₾', '🛵 Район аэропорта — %AIR% ₾', '🏬 Самовывоз из Batumi Mall (ул. Зураба Горгиладзе, 88) — бесплатно', '🕚 Ежедневно 11:00–23:00 (заказы на доставку — до 22:30)'], tip: 'Нужен большой заказ к определённому времени? Позвоните или напишите в WhatsApp заранее: +995 514 88 88 00.',
    faq: [['Какого размера пицца?', 'Все пиццы — 33 см.'], ['Сколько пиццы взять на 10 человек?', 'Если есть другая еда — около 5 пицц, если пицца — главное блюдо — 7–8.'], ['Сколько стоит доставка?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE% Самовывоз из Batumi Mall бесплатно.']], nav: 'Пицца на компанию' },
  en: { t: 'Pizza for a party or group in Batumi — how much to order | Pizza Room', d: 'How much pizza to order for a party, birthday or office: a simple table, group combos and delivery in Batumi %CITY% GEL.%FREE%',
    h1: 'Pizza for a group: how much to order and how to save', lead: 'Birthday, friends at home, office lunch or a football night — pizza is the easiest choice. In short: how many pizzas to get, which flavours to pick and how to save.',
    howH: 'How much pizza to order', how: 'Our pizzas are 33 cm. If there is other food on the table, one pizza usually feeds two people. If pizza is the main dish, order a bit more: one pizza per one or two people.',
    tbl: [['Guests', 'With other food', 'Pizza is the main dish'], ['4', '2 pizzas', '3 pizzas'], ['6', '3 pizzas', '4–5 pizzas'], ['10', '5 pizzas', '7–8 pizzas'], ['15', '7–8 pizzas', '10–12 pizzas']],
    mixH: 'Which flavours to choose', mix: ['One or two classics — everyone likes them', 'One meat pizza — for the hungriest', 'One white-sauce or cheese pizza — for those who avoid spicy', 'For kids — simple flavours, nothing spicy'], popH: 'Our pizzas',
    comboH: 'Group combos', comboNo: 'All combos and prices are on the combo page.',
    delH: 'Delivery and pick-up', del: ['🏙 Delivery in Batumi — %CITY% GEL', '🛵 Airport area — %AIR% GEL', '🏬 Pick-up at Batumi Mall (88 Zurab Gorgiladze St) — free', '🕚 Every day 11:00–23:00 (delivery orders until 22:30)'], tip: 'Need a big order for a set time? Call or WhatsApp us in advance: +995 514 88 88 00.',
    faq: [['What size are the pizzas?', 'All pizzas are 33 cm.'], ['How many pizzas for 10 people?', 'With other food — about 5 pizzas; if pizza is the main dish — 7–8.'], ['How much is delivery?', 'Batumi — %CITY% GEL, airport area — %AIR% GEL.%FREE% Pick-up at Batumi Mall is free.']], nav: 'Pizza for a group' } };
/* Статья 2: «доставка еды в Батуми» — заказ напрямую. Цены сайта ниже, чем в Wolt/Glovo (сверено 28.12.2026); суммы доставки — из настроек */
const SEO_DIRECT = {
  ka: { t: 'საჭმლის მიტანა ბათუმში — პირდაპირ შეკვეთა უფრო იაფია | Pizza Room', d: 'როგორ შევუკვეთოთ საჭმელი ბათუმში აპლიკაციის გარეშე: pizzaroom.ge-ზე ფასები Wolt-სა და Glovo-ზე დაბალია. მიტანა %CITY% ₾.%FREE%',
    h1: 'საჭმლის მიტანა ბათუმში: რატომ ჯობია პირდაპირ შეკვეთა', lead: 'ბათუმში საჭმელს უმეტესად აპლიკაციებით უკვეთავენ. მაგრამ თუ რესტორანს საკუთარი საიტი აქვს, პირდაპირ შეკვეთა ხშირად უფრო იაფი და მარტივია. ასეა Pizza Room-შიც.',
    secs: [['რატომ პირდაპირ', ['pizzaroom.ge-ზე პიცის ფასები მიტანის აპლიკაციებზე დაბალია', 'Batumi Mall-დან წაღება უფასოა', 'გადახდა ონლაინ ბარათით ან კურიერთან', 'შეკვეთის სტატუსს საიტზე ხედავთ']], ['რისი შეკვეთა შეიძლება', null], ['რა ღირს მიტანა', ['🏙 ბათუმი — %CITY% ₾', '🛵 აეროპორტის რაიონი — %AIR% ₾', '🕚 ყოველდღე 11:00–23:00 (მიტანის შეკვეთები — 22:30-მდე)']], ['როგორ შევუკვეთოთ', ['აირჩიეთ კერძები საიტზე', 'მიუთითეთ მისამართი', 'გადაიხადეთ ონლაინ ან კურიერთან', 'ან დაგვირეკეთ / მოგვწერეთ WhatsApp-ზე: +995 514 88 88 00']]],
    faq: [['სად ჯობია შეკვეთა — საიტზე თუ აპლიკაციაში?', 'pizzaroom.ge-ზე პიცის ფასები Wolt-სა და Glovo-ზე დაბალია, წაღება კი უფასოა.'], ['რა ღირს მიტანა ბათუმში?', 'ბათუმში — %CITY% ₾, აეროპორტის რაიონში — %AIR% ₾.%FREE%'], ['როდის შეიძლება შეკვეთა?', 'ყოველდღე 11:00–23:00, მიტანის შეკვეთები — 22:30-მდე.']], nav: 'საჭმლის მიტანა პირდაპირ' },
  ru: { t: 'Доставка еды в Батуми напрямую — дешевле, чем через приложения | Pizza Room', d: 'Как заказать еду в Батуми без приложений: на pizzaroom.ge цены ниже, чем в Wolt и Glovo. Доставка по Батуми %CITY% ₾.%FREE%',
    h1: 'Доставка еды в Батуми: почему выгоднее заказывать напрямую', lead: 'В Батуми еду чаще всего заказывают через приложения. Но если у ресторана есть свой сайт, заказ напрямую обычно дешевле и проще. В Pizza Room именно так.',
    secs: [['Почему напрямую', ['На pizzaroom.ge цены на пиццу ниже, чем в приложениях доставки', 'Самовывоз из Batumi Mall — бесплатно', 'Оплата картой онлайн или курьеру', 'Статус заказа видно на сайте']], ['Что можно заказать', null], ['Сколько стоит доставка', ['🏙 По Батуми — %CITY% ₾', '🛵 Район аэропорта — %AIR% ₾', '🕚 Ежедневно 11:00–23:00 (заказы на доставку — до 22:30)']], ['Как заказать', ['Выберите блюда на сайте', 'Укажите адрес', 'Оплатите онлайн или курьеру', 'Или позвоните / напишите в WhatsApp: +995 514 88 88 00']]],
    faq: [['Где выгоднее заказывать — на сайте или в приложении?', 'На pizzaroom.ge цены на пиццу ниже, чем в Wolt и Glovo, а самовывоз бесплатный.'], ['Сколько стоит доставка по Батуми?', 'По Батуми — %CITY% ₾, район аэропорта — %AIR% ₾.%FREE%'], ['Когда можно заказать?', 'Ежедневно 11:00–23:00, заказы на доставку — до 22:30.']], nav: 'Доставка еды напрямую' },
  en: { t: 'Food delivery in Batumi — order direct and pay less than in apps | Pizza Room', d: 'How to order food in Batumi without apps: prices on pizzaroom.ge are lower than on Wolt and Glovo. Delivery in Batumi %CITY% GEL.%FREE%',
    h1: 'Food delivery in Batumi: why ordering direct pays off', lead: 'In Batumi most people order food through delivery apps. But when a restaurant has its own website, ordering direct is usually cheaper and simpler. That is the case at Pizza Room.',
    secs: [['Why order direct', ['Pizza prices on pizzaroom.ge are lower than in delivery apps', 'Pick-up at Batumi Mall is free', 'Pay online by card or to the courier', 'See your order status on the website']], ['What you can order', null], ['Delivery fee', ['🏙 Batumi — %CITY% GEL', '🛵 Airport area — %AIR% GEL', '🕚 Every day 11:00–23:00 (delivery orders until 22:30)']], ['How to order', ['Pick your food on the website', 'Enter your address', 'Pay online or to the courier', 'Or call / WhatsApp us: +995 514 88 88 00']]],
    faq: [['Is it cheaper on the website or in an app?', 'Pizza prices on pizzaroom.ge are lower than on Wolt and Glovo, and pick-up is free.'], ['How much is delivery in Batumi?', 'Batumi — %CITY% GEL, airport area — %AIR% GEL.%FREE%'], ['When can I order?', 'Every day 11:00–23:00, delivery orders until 22:30.']], nav: 'Food delivery direct' } };
async function seoArticle(env, l, post) {
  const T = SEO_T[l], P = SEO_P[l], X = post.X[l], B = SEO_BLOG[l]; const PATH = '/blog/' + post.slug;
  const [cat, S] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({}))]);
  const pz = cat.pizzas.filter((p) => p.price_tetri > 0); if (!pz.length) return seo404(l);
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const sub = (s) => s.split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l));
  const faq = X.faq.map((qa) => qa.map(sub));
  const used = new Set(cat.prods.filter((p) => p.price_tetri > 0).map((p) => p.category_id));
  const cats = cat.cats.filter((c) => used.has(c.id)).map((c) => c['name_' + l] || c.name_ru || c.id);
  const ld = [{ '@context': 'https://schema.org', '@type': 'Article', headline: X.h1, inLanguage: l, datePublished: post.date, author: { '@type': 'Organization', name: 'Pizza Room' }, publisher: { '@type': 'Organization', name: 'Pizza Room', logo: { '@type': 'ImageObject', url: `${SITE}/favicon-v4-192.png` } }, image: `${SITE}/img/og-1200.jpg`, mainEntityOfPage: `${SITE}${LP[l]}${PATH}` },
    { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: B.nav, item: `${SITE}${LP[l]}/blog` }, { '@type': 'ListItem', position: 3, name: X.nav, item: `${SITE}${LP[l]}${PATH}` }] }];
  const secs = X.secs.map(([h, list], i) => `<h2>${escH(h)}</h2>` + (list ? (i === 3 ? `<ol>${list.map((x) => `<li>${escH(sub(x))}</li>`).join('')}</ol>` : list.map((x) => `<div class="card">${escH(sub(x))}</div>`).join('')) + (i === 2 && freeTxt(S, l) ? `<p>${escH(freeTxt(S, l).trim())}</p>` : '')
    : `<ul>${cats.map((x) => `<li>${escH(x)}</li>`).join('')}</ul><div class="grid">${pz.slice(0, 6).map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>`)).join('\n');
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › <a href="${LP[l]}/blog">${escH(B.nav)}</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(X.lead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
${secs}
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)} →</a> · <a href="${LP[l]}/blog/party-pizza">${escH(SEO_PARTY[l].nav)} →</a></p>`;
  return htmlRes(seoShell(l, { title: X.t, desc: sub(X.d), path: PATH, body, ld }));
}
const BLOG_POSTS = [{ slug: 'order-direct', X: SEO_DIRECT, date: '2026-12-28', fn: seoArticle }, { slug: 'party-pizza', X: SEO_PARTY, date: '2026-12-28' }];
async function seoBlog(env, l) {
  const B = SEO_BLOG[l];
  const ld = [{ '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: B.nav, item: `${SITE}${LP[l]}/blog` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › ${escH(B.nav)}</nav><h1>${escH(B.h1)}</h1>${BLOG_POSTS.map((p) => `<div class="card"><b><a href="${LP[l]}/blog/${p.slug}">${escH(p.X[l].h1)}</a></b><br>${escH(p.X[l].lead)}<br><a href="${LP[l]}/blog/${p.slug}">${escH(B.more)} →</a></div>`).join('')}`;
  return htmlRes(seoShell(l, { title: B.t, desc: B.d, path: '/blog', body, ld }));
}
async function seoParty(env, l) {
  const T = SEO_T[l], P = SEO_P[l], X = SEO_PARTY[l], B = SEO_BLOG[l]; const PATH = '/blog/party-pizza';
  const [cat, S, cmb] = await Promise.all([seoCatalog(env), getSettings(env).catch(() => ({})), publicCombos(env).catch(() => [])]);
  const pz = cat.pizzas.filter((p) => p.price_tetri > 0); if (!pz.length) return seo404(l);
  const all = cmb.filter((c) => !c.age18 && !c.paused && c.price_tetri > 0);
  const combos = (all.some((c) => c.grp === 'party') ? all.filter((c) => c.grp === 'party') : all.slice().sort((a, b) => b.price_tetri - a.price_tetri)).slice(0, 4); // на компанию — самые большие
  const D = (S && S.delivery) || {}; const Z = D.zones || []; const fee = (id, d) => { const z = Z.find((x) => x.id === id); return z ? z.fee : d; };
  const sub = (s) => s.split('%CITY%').join(fee('city', 7)).split('%AIR%').join(fee('airport', 10)).split('%FREE%').join(freeTxt(S, l));
  const faq = X.faq.map((qa) => qa.map(sub));
  const ld = [{ '@context': 'https://schema.org', '@type': 'Article', headline: X.h1, inLanguage: l, datePublished: '2026-12-28', author: { '@type': 'Organization', name: 'Pizza Room' }, publisher: { '@type': 'Organization', name: 'Pizza Room', logo: { '@type': 'ImageObject', url: `${SITE}/favicon-v4-192.png` } }, image: `${SITE}/img/og-v2-1200.jpg`, mainEntityOfPage: `${SITE}${LP[l]}${PATH}` },
    { '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: faq.map(([q, a]) => ({ '@type': 'Question', name: q, acceptedAnswer: { '@type': 'Answer', text: a } })) },
    { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: [{ '@type': 'ListItem', position: 1, name: 'Pizza Room', item: homeUrl(l) }, { '@type': 'ListItem', position: 2, name: B.nav, item: `${SITE}${LP[l]}/blog` }, { '@type': 'ListItem', position: 3, name: X.nav, item: `${SITE}${LP[l]}${PATH}` }] }];
  const body = `<nav class="bc"><a href="${LP[l]}/">Pizza Room</a> › <a href="${LP[l]}/blog">${escH(B.nav)}</a> › ${escH(X.nav)}</nav><h1>${escH(X.h1)}</h1><p>${escH(X.lead)}</p><p><a class="btn" href="${LP[l]}/">${escH(T.order)}</a></p>
<h2>${escH(X.howH)}</h2><p>${escH(X.how)}</p><table>${X.tbl.map((r, i) => `<tr>${r.map((c) => i ? `<td>${escH(c)}</td>` : `<th>${escH(c)}</th>`).join('')}</tr>`).join('')}</table>
<h2>${escH(X.mixH)}</h2><ul>${X.mix.map((x) => `<li>${escH(x)}</li>`).join('')}</ul>
<h2>${escH(X.popH)}</h2><div class="grid">${pz.slice(0, 6).map((x) => `<a href="${LP[l]}/pizza/${slugOf(x)}"><img src="${escH(photoOf(x))}" alt="${escH(NM(x, l))}" loading="lazy" width="300" height="300"><b>${escH(NM(x, l))}</b><br>${gelS(x.price_tetri)} ₾</a>`).join('')}</div><p><a href="${LP[l]}/menu">${escH(T.all)} →</a></p>
<h2>${escH(X.comboH)}</h2>${combos.length ? `<table>${combos.map((c) => `<tr><td><b>${escH(c['name_' + l] || c.name_ru)}</b>${(c['desc_' + l] || c.desc_ru) ? `<br><small>${escH(c['desc_' + l] || c.desc_ru)}</small>` : ''}</td><td class="p">${gelS(c.price_tetri)} ₾</td></tr>`).join('')}</table>` : ''}<p><a href="${LP[l]}/combo">${escH(X.comboNo)}</a></p>
<h2>${escH(X.delH)}</h2>${X.del.map((x) => `<div class="card">${escH(sub(x))}</div>`).join('')}${freeTxt(S, l) ? `<p>${escH(freeTxt(S, l).trim())}</p>` : ''}<p>${escH(X.tip)}</p>
<h2>FAQ</h2>${faq.map(([q, a]) => `<div class="card"><b>${escH(q)}</b><br>${escH(a)}</div>`).join('')}<p><a href="${LP[l]}/combo">${escH(SEO_DEAL[l].nav)} →</a> · <a href="${LP[l]}/delivery">${escH(P.del)} →</a> · <a href="${LP[l]}/hotel-delivery">${escH(SEO_HOTEL[l].nav)} →</a></p>`;
  return htmlRes(seoShell(l, { title: X.t, desc: sub(X.d), path: PATH, body, ld }));
}
async function seoSitemap(env) {
  const cat = await seoCatalog(env); const today = isoNow().slice(0, 10);
  const alt = (path) => ['ka', 'ru', 'en'].map((l) => `<xhtml:link rel="alternate" hreflang="${l}" href="${SITE}${LP[l]}${path}"/>`).join('') + `<xhtml:link rel="alternate" hreflang="x-default" href="${SITE}${LP.en}${path}"/>`;
  const urls = [];
  const add = (path, pr, cf, img) => ['ka', 'ru', 'en'].forEach((l) => urls.push(`<url><loc>${SITE}${LP[l]}${path}</loc><lastmod>${today}</lastmod><changefreq>${cf}</changefreq><priority>${pr}</priority>${alt(path)}${img ? `<image:image><image:loc>${SITE}${escH(img)}</image:loc></image:image>` : ''}</url>`));
  add('/', '1.0', 'daily'); add('/menu', '0.9', 'weekly'); add('/delivery', '0.9', 'monthly'); add('/about', '0.7', 'monthly'); add('/combo', '0.8', 'weekly'); add('/best-pizza', '0.8', 'weekly'); add('/pizzeria', '0.8', 'monthly'); add('/airport-delivery', '0.7', 'monthly'); add('/hotel-delivery', '0.7', 'monthly'); add('/blog', '0.5', 'weekly'); BLOG_POSTS.forEach((p) => add(`/blog/${p.slug}`, '0.6', 'monthly')); cat.pizzas.forEach((p) => add(`/pizza/${slugOf(p)}`, '0.8', 'weekly', photoOf(p)));
  ['terms', 'refund', 'privacy'].forEach((d) => urls.push(`<url><loc>${SITE}/${d}</loc><changefreq>yearly</changefreq><priority>0.2</priority></url>`));
  return new Response(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xhtml="http://www.w3.org/1999/xhtml" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${urls.join('\n')}\n</urlset>`,
    { headers: { 'content-type': 'application/xml; charset=utf-8', 'cache-control': 'public, max-age=3600' } });
}
// Отдельные приложения для персонала: /pos/ — только касса, /kitchen/ — только кухня (та же программа, но без админки и со своим входом)
async function staffApp(env, url, app) {
  const r = await env.ASSETS.fetch(new Request(url.origin + '/kassa/', { method: 'GET' }));
  let html = await r.text();
  html = html.replace(/<link rel="manifest" href="[^"]*">/, `<link rel="manifest" href="/${app}.webmanifest?v=1">`)
    .replace('<title>Pizza Room</title>', `<title>Pizza Room · ${app === 'pos' ? 'სალარო' : 'სამზარეულო'}</title><script>window.PR_APP = '${app}';</script>`);
  const h = new Headers(r.headers); h.set('content-type', 'text/html; charset=utf-8'); h.set('cache-control', 'no-cache'); h.set('x-robots-tag', 'noindex, nofollow'); h.delete('content-length'); h.delete('etag');
  return new Response(html, { status: 200, headers: h });
}
// Возвращает ответ для «сайтовых» адресов или null, если адрес не наш (тогда работает API)
// Время доставки в текстах сайта для поисковиков берётся из настроек админки (не расходится с тем, что видит гость при заказе)
async function seoRoute(request, env, url) {
  const res = await seoRoute0(request, env, url);
  if (!res || res.status !== 200 || !/text\/html/.test(res.headers.get('content-type') || '')) return res;
  let D = {}; try { D = ((await getSettings(env)) || {}).delivery || {}; } catch (e) { return res; }
  const t = `${D.tmin || 35}–${D.tmax || 40}`;
  // цена доставки и «бесплатно от» в заголовках/описаниях — тоже из админки (тексты написаны под 5 ₾ / 50 ₾)
  const cz = (D.zones || []).find((z) => z.id === 'city') || {}; const fee = Number(cz.fee); const ff = Number(D.freeFrom) || 0;
  const feeOk = fee === 5 && ff === 50;
  if (t === '35–40' && feeOk) return res;
  let html = (await res.text()).split('35–40').join(t);
  if (!feeOk) { const fs = Number.isFinite(fee) && fee >= 0 ? String(fee) : '';
    const R = [[', доставка бесплатно от 50 ₾', ff ? `, доставка бесплатно от ${ff} ₾` : ', доставка пиццы'], [' — пицца с доставкой, бесплатно от 50 ₾', ff ? ` — пицца с доставкой, бесплатно от ${ff} ₾` : ' — пицца с доставкой'],
      [', free delivery 50+ GEL', ff ? `, free delivery ${ff}+ GEL` : ', pizza delivery'],
      [': 5 ₾, от 50 ₾ — бесплатно', fs ? `: ${fs} ₾${ff ? `, от ${ff} ₾ — бесплатно` : ''}` : ''],
      [': 5 GEL, free from 50 GEL', fs ? `: ${fs} GEL${ff ? `, free from ${ff} GEL` : ''}` : ''],
      [' წუთში, 50 ₾-დან უფასოდ', ff ? ` წუთში, ${ff} ₾-დან უფასოდ` : ' წუთში'],
      [': 5 ₾, 50 ₾-დან უფასოდ', fs ? `: ${fs} ₾${ff ? `, ${ff} ₾-დან უფასოდ` : ''}` : '']];
    for (const [x, y] of R) html = html.split(x).join(y); }
  const h = new Headers(res.headers); h.delete('content-length'); h.delete('etag');
  return new Response(html, { status: res.status, headers: h });
}
// счётчик: сколько раз гости нажали «оценить» (Google/Яндекс) и откуда пришли — QR на чеке, PDF или WhatsApp
async function reviewHit(env, where, src, request) {
  if (BOT_UA.test(request.headers.get('user-agent') || '')) return;
  const s = /^(qr|pdf|wa)$/.test(src || '') ? src : 'qr'; const day = new Date(Date.now() + 4 * 3600e3).toISOString().slice(0, 10);
  await db(env).run(`INSERT INTO review_hits (day, target, src, n) VALUES (?, ?, ?, 1) ON CONFLICT(day, target, src) DO UPDATE SET n = n + 1`, day, where, s);
}
on('GET', '/api/reviews/stats', 'reports.view', async ({ env }) => {
  const rows = await db(env).all(`SELECT target, src, SUM(n) AS n, SUM(CASE WHEN day >= date('now', '+4 hours', '-30 days') THEN n ELSE 0 END) AS n30 FROM review_hits GROUP BY target, src`).catch(() => []);
  const asked = await db(env).all(`SELECT phone, at, by_name FROM review_asks ORDER BY at DESC LIMIT 3000`).catch(() => []);
  return { hits: rows, asked };
});
on('POST', '/api/reviews/asked', 'reports.view', async ({ env, me, body }) => {
  const ph = String((body && body.phone) || '').replace(/[^\d+]/g, '').slice(0, 20); if (ph.replace(/\D/g, '').length < 7) fail(400, 'bad_phone', 'Телефон');
  await db(env).run(`INSERT INTO review_asks (phone, at, by_name) VALUES (?, datetime('now'), ?) ON CONFLICT(phone) DO UPDATE SET at = excluded.at, by_name = excluded.by_name`, ph, (me && me.name) || '');
  return { ok: true };
});
// QR с чека: выбор, где оставить отзыв — Google или Яндекс (язык — по браузеру)
const REVIEW_G = 'https://search.google.com/local/writereview?placeid=ChIJC_0skNKHZ0ARK-LIGrZubc4';
const REVIEW_Y = 'https://yandex.ru/maps/org/pizza_room/164093774434/reviews/?add-review=true';
function reviewPage(request) {
  const src = /^(qr|pdf|wa)$/.test(new URL(request.url).searchParams.get('s') || '') ? new URL(request.url).searchParams.get('s') : 'qr';
  const q = new URL(request.url).searchParams.get('l'); const al = String(request.headers.get('accept-language') || '').toLowerCase(); const l = ['ka', 'ru', 'en'].includes(q) ? q : /^ka/.test(al) ? 'ka' : /^ru|^uk|^be/.test(al) ? 'ru' : /^en/.test(al) ? 'en' : 'ka';
  const X = { ka: ['გმადლობთ, რომ აირჩიეთ Pizza Room!', 'მოგეწონათ? შეგვაფასეთ — ეს ძალიან გვეხმარება', 'შეფასება Google-ზე', 'შეფასება Yandex-ზე'],
    ru: ['Спасибо, что выбрали Pizza Room!', 'Понравилось? Оцените нас — это нам очень помогает', 'Оценить в Google', 'Оценить в Яндексе'],
    en: ['Thank you for choosing Pizza Room!', 'Enjoyed it? Rate us — it really helps', 'Rate us on Google', 'Rate us on Yandex'] }[l];
  const html = `<!doctype html><html lang="${l}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>Pizza Room — ★★★★★</title>
<style>body{margin:0;background:#EFE5D3;color:#3a2a1e;font-family:system-ui,-apple-system,'Noto Sans Georgian',sans-serif;display:flex;min-height:100vh;align-items:center;justify-content:center}main{max-width:380px;width:100%;padding:28px 22px;text-align:center}img{width:120px}h1{font-size:22px;margin:14px 0 6px}p{margin:0 0 22px;font-size:16px}.s{font-size:34px;color:#FFC32B;letter-spacing:4px;margin-bottom:8px}a.b{display:block;padding:17px;border-radius:16px;font-weight:700;font-size:18px;text-decoration:none;margin:12px 0}.g{background:#FFC32B;color:#3a2a1e}.y{background:#3a2a1e;color:#fff}nav{margin-top:18px;font-size:14px}nav a{color:#3a2a1e;margin:0 6px}</style></head>
<body><main><img src="/logo-dark.png" alt="Pizza Room"><div class="s">★★★★★</div><h1>${X[0]}</h1><p>${X[1]}</p><a class="b g" href="/review/go/google?s=${src}" rel="noopener">${X[2]}</a><a class="b y" href="/review/go/yandex?s=${src}" rel="noopener">${X[3]}</a>
<nav><a href="/review?l=ka&s=${src}">ქართ</a>·<a href="/review?l=ru&s=${src}">Рус</a>·<a href="/review?l=en&s=${src}">Eng</a></nav></main></body></html>`;
  return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' } });
}
async function seoRoute0(request, env, url) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  let path = url.pathname; if (path.startsWith('/api/')) return null;
  const R = (to) => Response.redirect(to.startsWith('http') ? to : SITE + to, 301);
  if (url.hostname.startsWith('www.') || url.protocol === 'http:') return R(path + url.search);
  try { path = decodeURIComponent(path); } catch (e) {}
  { const am = path.match(/^\/(pos|kitchen)(\/)?$/); if (am) { if (!am[2]) return R(`/${am[1]}/`); return staffApp(env, url, am[1]); } }
  if (/^\/(terms|refund|privacy)\/?$/.test(path)) return null; // юридические страницы — свой обработчик
  const lm = path.match(/^\/(ru|en|ka)(\/.*)?$/); const l = lm ? lm[1] : 'ka'; const rest = lm ? (lm[2] || '/') : path;
  if (l === 'ka' && lm) return R(rest + url.search); // /ka/... → без префикса
  if (rest === '/' && !lm) { const ql = url.searchParams.get('lang'); if (ql === 'ru' || ql === 'en') return R(`/${ql}/`); if (ql === 'ka') return R('/'); } // старые ссылки /?lang=ru → /ru/ (дубли главной в Google)
  if (rest === '/' ) { if (lm && path !== `/${l}/`) return R(`/${l}/`); try { return await seoHome(request, env, l); } catch (e) { console.error('seo_home', e && e.stack || e); return env.ASSETS ? env.ASSETS.fetch(new Request(url.origin + '/', { headers: request.headers })) : null; } }
  if (path === '/review' || path === '/review/') return reviewPage(request);
  { const rg = path.match(/^\/review\/go\/(google|yandex)\/?$/); if (rg) { await reviewHit(env, rg[1], url.searchParams.get('s'), request).catch(() => {}); return Response.redirect(rg[1] === 'google' ? REVIEW_G : REVIEW_Y, 302); } }
  if (path === '/sitemap.xml') return seoSitemap(env);
  if (rest === '/menu' || rest === '/menu/') return seoMenu(env, l);
  if (rest === '/combo' || rest === '/combo/') return seoDeals(env, l);
  if (rest === '/best-pizza' || rest === '/best-pizza/') return seoBest(env, l);
  if (rest === '/pizzeria' || rest === '/pizzeria/') return seoMall(env, l);
  if (rest === '/airport-delivery' || rest === '/airport-delivery/') return seoAirport(env, l);
  if (rest === '/hotel-delivery' || rest === '/hotel-delivery/') return seoAirport(env, l, 'hotel');
  if (rest === '/blog' || rest === '/blog/') return seoBlog(env, l);
  if (rest === '/blog/party-pizza' || rest === '/blog/party-pizza/') return seoParty(env, l);
  { const bm = rest.match(/^\/blog\/([a-z0-9-]+)\/?$/); const bp = bm && BLOG_POSTS.find((x) => x.slug === bm[1] && x.fn); if (bp) return bp.fn(env, l, bp); }
  if (/^\/(delivery|about)\/?$/.test(rest)) return rest.startsWith('/delivery') ? seoDelivery(env, l) : seoAbout(env, l);
  const pz = rest.match(/^\/pizza\/([a-z0-9-]+)\/?$/); if (pz) return (await seoPizza(env, l, pz[1])) || seo404(l);
  // старый сайт: товары Ecwid «…-p110725413», страницы WordPress
  const ec = rest.match(/-p(\d{6,12})\/?$/);
  if (ec) { const id = ECWID[ec[1]]; if (id) { const cat = await seoCatalog(env); const p = cat.pizzas.find((x) => x.id === id); if (p) return R(`${LP[l]}/pizza/${slugOf(p)}`); } return R(`${LP[l]}/menu`); }
  if (/^\/(cart|account|signin|search|app|products?|store|shop|menu-2|pizza\/?$|category|tag|author|feed|comments)(\/|$)/i.test(rest)) return R(`${LP[l]}/`);
  if (/^\/sitemap[-_].*\.xml$/i.test(rest)) return R('/sitemap.xml');
  if (/^\/(wp-admin|wp-login\.php|xmlrpc\.php|wp-json|wp-includes|wp-content|\.env|\.git)/i.test(rest)) return new Response('Gone', { status: 410, headers: { 'content-type': 'text/plain', 'x-robots-tag': 'noindex' } });
  if (/\.(php|asp|aspx|jsp|cgi)$/i.test(rest)) return new Response('Gone', { status: 410, headers: { 'content-type': 'text/plain' } });
  return seo404(l);
}

// ───────── вход в сервер ─────────
const SAME_ORIGIN_ONLY = /^\/api\/(public\/|login$|recover|client-error$)/;
const sameSite = (og, url) => { try { const o = new URL(og); return o.host === url.host || /^(www\.)?pizzaroom\.ge$/.test(o.hostname) && /^(www\.)?pizzaroom\.ge$/.test(url.hostname); } catch (e) { return false; } };
export async function handle(request, env0, ctx) {
  const url = new URL(request.url); let staffSeen = false;
  const env = Object.create(env0); env.__qc = new Map(); env.__ctx = ctx; // свой кэш чтений у каждого запроса
  try {
    await ensureSchema(env); if (!FREE_FROM.at || Date.now() - FREE_FROM.at > 30000) await getSettings(env).catch(() => {});
    if (request.method !== 'GET' && /staff|people|pin|logout|login|role|owner/.test(url.pathname)) SESS.clear();
    const lg = request.method === 'GET' && url.pathname.match(/^\/(terms|refund|privacy)\/?$/);
    const sp = await seoRoute(request, env, url); if (sp) return sp;
    if (lg) { const l0 = url.searchParams.get('lang'); const al = String(request.headers.get('accept-language') || '').slice(0, 2); return legalPage(env, lg[1], ['ka', 'ru', 'en'].includes(l0) ? l0 : ['ru', 'en'].includes(al) ? al : 'ka'); }
    for (const r of routes) {
      if (r.method !== request.method) continue;
      const m = url.pathname.match(r.re); if (!m) continue;
      let body = {};
      if (request.method !== 'GET') {
        if (Number(request.headers.get('content-length') || 0) > MAX_BODY) fail(413, 'too_large', 'Слишком большой запрос');
        const txt = await request.text(); if (txt.length > MAX_BODY) fail(413, 'too_large', 'Слишком большой запрос');
        try { body = txt ? JSON.parse(txt) : {}; } catch (e) { body = {}; }
        if (!body || typeof body !== 'object' || Array.isArray(body)) body = {};
      }
      // защита от подделки запросов с чужих сайтов: формы сайта, вход и восстановление PIN принимаем только со своего адреса
      if (request.method !== 'GET' && SAME_ORIGIN_ONLY.test(url.pathname)) { const og = request.headers.get('origin');
        if (!og || !sameSite(og, url)) fail(403, 'bad_origin', 'Запрос не с нашего сайта. Обновите страницу pizzaroom.ge'); }
      let me = null;
      if (r.perm) { me = await authenticate(request, env); if (!can(me, r.perm)) fail(403, 'forbidden', 'Нет прав на это действие'); staffSeen = true; }
      const data = await r.handler({ env, me, body, url, request, params: m.groups || {} });
      return json(data);
    }
    return json({ error: 'not_found', message: 'Нет такого адреса' }, 404);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    console.error('server_error', url.pathname, e && e.stack || e);
    // подробности ошибки — только сотрудникам (вошедшим по PIN); посторонним не показываем устройство базы
    return json(Object.assign({ error: 'server_error', message: 'Ошибка сервера' }, staffSeen ? { detail: String(e && e.message || e) } : /limit|exceeded|overloaded|unavailable|timeout|reset|network/i.test(String(e && e.message)) ? { detail: String(e.message).slice(0, 160) } : {}), 500);
  }
}

// Быстрый сайт: публичные данные (меню, настройки) кэшируются на сервере Cloudflare рядом с клиентом на 15 секунд —
// телефон получает их сразу, без похода в базу. Изменения в админке появляются на сайте в течение 15 секунд.
const EDGE = ['/api/public/catalog', '/api/public/settings', '/api/public/menu'];
async function edgeCached(request, env, ctx) {
  const u = new URL(request.url);
  if (request.method !== 'GET' || !EDGE.includes(u.pathname) || typeof caches === 'undefined' || request.headers.get('authorization')) return handle(request, env, ctx);
  const key = new Request(u.origin + u.pathname, { method: 'GET' }); const c = caches.default;
  const hit = await c.match(key); if (hit) { const r = new Response(hit.body, hit); r.headers.set('cache-control', 'no-store'); return r; }
  const res = await handle(request, env, ctx); if (res.status !== 200) return res;
  const out = new Response(res.body, res); out.headers.set('cache-control', 'public, max-age=15, s-maxage=15');
  ctx.waitUntil(c.put(key, out.clone()));
  // браузеру — не хранить: иначе Cloudflare (Browser Cache TTL) растягивает до 4 часов и телефоны видят старое меню
  const cli = new Response(out.body, out); cli.headers.set('cache-control', 'no-store'); return cli;
}
// ссылка, скопированная из сообщения с точкой/запятой на конце (pizzaroom.ge/kassa. , /pos.-) → правильный адрес
const staffFix = (request) => { const u = new URL(request.url); const m = u.pathname.match(/^\/(kassa|pos|kitchen)(?:[^A-Za-z0-9/][^/]*)\/?$/); if (!m) return null; u.pathname = '/' + m[1] + '/'; return Response.redirect(u.toString(), 301); };
export default { fetch: (request, env, ctx) => staffFix(request) || edgeCached(request, env, ctx), scheduled: (event, env, ctx) => ctx.waitUntil(event.cron === '*/2 * * * *' ? orderReminders(env) : dailyJob(env)) };
