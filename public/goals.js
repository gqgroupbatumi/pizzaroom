/* Цели Яндекс Метрики: на каком шаге люди бросают заказ.
   Ничего не меняет на странице — только сообщает Метрике о шагах:
   cart_add (добавил в корзину), cart_open (открыл корзину), checkout (открыл оформление),
   order (заказ оформлен), call (нажал на телефон), whatsapp (нажал WhatsApp). */
(function () {
  var ID = 114675747, sent = {};
  function goal(name, params, every) {
    if (!every && sent[name]) return; sent[name] = 1;
    try { if (window.ym) window.ym(ID, 'reachGoal', name, params || {}); } catch (e) {}
  }
  // заказ оформлен: ответ сервера на отправку заказа
  try {
    var f0 = window.fetch;
    if (f0) window.fetch = function (u, o) {
      var p = f0.apply(this, arguments);
      try {
        if (o && String(o.method || '').toUpperCase() === 'POST' && /\/api\/public\/order$/.test(String(u))) {
          p.then(function (r) { if (r && r.ok) r.clone().json().then(function (d) { goal('order', { order_price: (d && d.total_tetri || 0) / 100, currency: 'GEL' }, true); }).catch(function () { goal('order', {}, true); }); }).catch(function () {});
        }
      } catch (e) {}
      return p;
    };
  } catch (e) {}
  // шаги в корзине: смотрим на состояние приложения, ничего в нём не трогаем
  var last = { scr: '', n: 0 };
  setInterval(function () {
    try {
      var c = window.__PR_COMP; if (!c || !c.state) return; var s = c.state;
      var q = s.qty || {}, n = 0; for (var k in q) n += Number(q[k]) || 0; n += (s.combos || []).length + (s.custom || []).length;
      if (n > last.n) goal('cart_add');
      if (s.screen !== last.scr) { if (s.screen === 'cart') goal('cart_open'); if (s.screen === 'checkout') goal('checkout'); }
      last = { scr: s.screen, n: n };
    } catch (e) {}
  }, 700);
  // звонок и WhatsApp
  document.addEventListener('click', function (e) {
    var a = e.target && e.target.closest && e.target.closest('a[href]'); if (!a) return; var h = a.getAttribute('href') || '';
    if (/^tel:/i.test(h)) goal('call', {}, true); else if (/wa\.me|whatsapp/i.test(h)) goal('whatsapp', {}, true);
  }, true);
})();
