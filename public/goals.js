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

/* Google Analytics 4 (G-Z2D64M1TFW): события магазина — список, корзина, оформление, покупка.
   Только товары и суммы в GEL, без имени, телефона и адреса покупателя. Админ-просмотр (?admin=) не считается. */
(function () {
  var GA = 'G-Z2D64M1TFW';
  if (/[?&]admin=/.test(location.search)) return;
  window.dataLayer = window.dataLayer || [];
  window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
  window.gtag('js', new Date()); window.gtag('config', GA);
  // скрипт Google грузим после загрузки страницы (+3 с), чтобы не тормозить первую отрисовку на телефоне; события до этого ждут в очереди dataLayer
  function loadGa() { try { var sc = document.createElement('script'); sc.async = true; sc.src = 'https://www.googletagmanager.com/gtag/js?id=' + GA; document.head.appendChild(sc); } catch (e) {} }
  if (document.readyState === 'complete') setTimeout(loadGa, 3000); else window.addEventListener('load', function () { setTimeout(loadGa, 3000); });
  function ev(name, p) { try { window.gtag('event', name, p || {}); } catch (e) {} }
  function menu() { return window.__PR_MENU || []; }
  function item(id, q) { var M = menu(), m = null; for (var i = 0; i < M.length; i++) if (M[i].id === id) { m = M[i]; break; }
    return { item_id: String(id), item_name: m ? (m.n && m.n.en && m.n.en[0]) || String(id) : String(id), item_category: m && m.tags ? m.tags[0] : '', price: m ? m.price : 0, quantity: q }; }
  function cart(s) { var out = [], q = s.qty || {};
    for (var k in q) { var n = Number(q[k]) || 0; if (n > 0) out.push(item(k, n)); }
    (s.combos || []).forEach(function (c) { out.push({ item_id: 'combo_' + (c.id || ''), item_name: (c.name && c.name.en) || 'Combo', item_category: 'combo', price: Number(c.price) || 0, quantity: Number(c.qty) || 1 }); });
    (s.custom || []).forEach(function (c) { out.push({ item_id: 'custom', item_name: 'Custom pizza', item_category: 'pizza', price: Number(c.price) || 0, quantity: Number(c.qty) || 1 }); });
    return out; }
  function val(its) { var v = 0; its.forEach(function (x) { v += (x.price || 0) * (x.quantity || 1); }); return Math.round(v * 100) / 100; }
  var listed = false, prevQ = {}, prevScr = '', snap = [];
  setInterval(function () {
    try {
      var c = window.__PR_COMP; if (!c || !c.state) return; var s = c.state, q = s.qty || {};
      if (!listed && menu().length) { listed = true; ev('view_item_list', { item_list_name: 'menu', items: menu().slice(0, 20).map(function (m, i) { var it = item(m.id, 1); it.index = i; return it; }) }); }
      var keys = {}; for (var k in q) keys[k] = 1; for (var k2 in prevQ) keys[k2] = 1;
      for (var id in keys) { var a = Number(prevQ[id]) || 0, b = Number(q[id]) || 0;
        if (b > a) { var it = item(id, b - a); ev('add_to_cart', { currency: 'GEL', value: it.price * it.quantity, items: [it] }); }
        else if (b < a) { var it2 = item(id, a - b); ev('remove_from_cart', { currency: 'GEL', value: it2.price * it2.quantity, items: [it2] }); } }
      prevQ = {}; for (var k3 in q) prevQ[k3] = q[k3];
      if (s.screen !== prevScr) { var its = cart(s);
        if (s.screen === 'cart') ev('view_cart', { currency: 'GEL', value: val(its), items: its });
        if (s.screen === 'checkout') ev('begin_checkout', { currency: 'GEL', value: val(its), items: its }); }
      if (s.screen === 'checkout' || s.screen === 'cart') { var c2 = cart(s); if (c2.length) snap = c2; }
      prevScr = s.screen;
    } catch (e) {}
  }, 700);
  // покупка: ответ сервера на создание заказа; один заказ — одно событие
  try {
    var f0 = window.fetch;
    if (f0) window.fetch = function (u, o) {
      var p = f0.apply(this, arguments);
      try {
        if (o && String(o.method || '').toUpperCase() === 'POST' && /\/api\/public\/order$/.test(String(u))) {
          p.then(function (r) { if (r && r.ok) r.clone().json().then(function (d) {
            if (!d || !d.id || d.repeat) return; var key = 'pr_ga_tx', seen = ''; try { seen = localStorage.getItem(key) || ''; } catch (e) {}
            if ((',' + seen + ',').indexOf(',' + d.id + ',') >= 0) return;
            try { localStorage.setItem(key, (seen ? seen + ',' : '') + d.id); } catch (e) {}
            ev('purchase', { transaction_id: String(d.id), value: (d.total_tetri || 0) / 100, currency: 'GEL', items: snap });
          }).catch(function () {}); }).catch(function () {});
        }
      } catch (e) {}
      return p;
    };
  } catch (e) {}
})();
