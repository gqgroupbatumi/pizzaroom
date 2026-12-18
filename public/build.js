/* Pizza Room — «Собери свою пиццу» (конструктор).
   Открывается по ссылке …/#build (пока скрыт: на главной кнопки нет, только для проверки владельцем).
   Берёт настоящие пиццы, добавки и «без …» из каталога сайта (window.__PR_MENU / __PR_EXTRAS),
   рисует пиццу сверху (canvas, без библиотек) и кладёт выбор в корзину сайта — тем же способом, что «Изменить состав». */
(function () {
  'use strict';
  var TX = {
    ru: { t: 'Собери свою пиццу', base: 'Основа', add: 'Добавить', rm: 'Убрать — бесплатно', bake: 'Испечь 🔥', baking: 'Печём…', cart: 'В корзину', close: 'Закрыть',
      s0: 'Выберите основу и добавки', s1: 'В печи… 🔥', s2: 'Готово! Горячая и ароматная', added: 'в корзине', stop: 'Сейчас нет в наличии', none: 'Для этой пиццы добавок нет', hint: 'Нажимайте — ингредиенты сами лягут на пиццу', max: 'до', wo: 'Без:' },
    ka: { t: 'ააწყვეთ თქვენი პიცა', base: 'ფუძე', add: 'დამატება', rm: 'ამოღება — უფასოდ', bake: 'გამოცხობა 🔥', baking: 'ვაცხობთ…', cart: 'კალათაში', close: 'დახურვა',
      s0: 'აირჩიეთ ფუძე და დამატებები', s1: 'ღუმელშია… 🔥', s2: 'მზადაა! ცხელი და არომატული', added: 'კალათაშია', stop: 'ახლა არ გვაქვს', none: 'ამ პიცისთვის დამატებები არ არის', hint: 'დააჭირეთ — ინგრედიენტები თავად დაეწყობა პიცაზე', max: 'მაქს.', wo: 'გარეშე:' },
    en: { t: 'Build your pizza', base: 'Base', add: 'Add', rm: 'Remove — free', bake: 'Bake 🔥', baking: 'Baking…', cart: 'Add to cart', close: 'Close',
      s0: 'Pick a base and extras', s1: 'In the oven… 🔥', s2: 'Done! Hot and fragrant', added: 'in your cart', stop: 'Out of stock now', none: 'No extras for this pizza', hint: 'Tap — ingredients land on the pizza by themselves', max: 'up to', wo: 'Without:' }
  };
  // ингредиент → как рисуем (по русскому/английскому/грузинскому названию)
  var KIND = [
    ['pepperoni', /пеппер|pepperon|პეპერონ/i], ['chorizo', /чоризо|chorizo|ჩორიზო/i], ['salami', /салями|salami|სალამ/i],
    ['bacon', /бекон|bacon|ბეკონ/i], ['ham', /ветчин|\bham\b|ლორ/i], ['chicken', /кур|цыпл|chicken|ქათ/i], ['beef', /говяд|beef|ფარშ|საქონ/i],
    ['tuna', /тунец|тунц|tuna|თინუს/i], ['salmon', /лосос|salmon|ორაგ/i],
    ['mushrooms', /шампин|гриб|mushroom|champign|სოკო|შამპინ/i], ['onion', /лук|onion|ხახვ/i], ['tomato', /помидор|томат(?!.*соус)|tomato|პომიდ/i],
    ['basil', /базилик|basil|ბაზილ|мят|mint|პიტნ/i], ['arugula', /руккол|arugula|რუკოლ/i], ['dill', /укроп|dill|კამა/i],
    ['olives_black', /маслин|black olive|olives_black|შავი ზეთ/i], ['olives', /олив|olive|ზეთისხ/i], ['jalapeno', /халапен|jalape|ხალაპენ/i],
    ['pineapple', /ананас|pineapple|ანანას/i], ['cucumber', /огур|cucumber|კიტრ/i],
    ['parmesan', /пармез|parmes|პარმეზ/i], ['cheddar', /чеддер|cheddar|ჩედერ/i], ['dorblu', /дор ?блю|dorblu|dor blue|დორ ?ბლ/i], ['feta', /фета|feta|ფეტა/i],
    ['cream', /крем-сыр|cream cheese|კრემ/i], ['mozz', /моцарел|mozzarel|მოცარელ/i],
    ['bbq', /барбекю|bbq|ბარბექ/i], ['ranch', /ранч|ranch|რანჩ/i], ['grill', /гриль-соус|grill sauce/i], ['sesame', /кунжут|sesame|სეზამ|ქუნჯ/i]
  ];
  var CNT = { pepperoni: 14, chorizo: 16, salami: 9, bacon: 10, ham: 11, chicken: 12, beef: 22, tuna: 14, salmon: 9, mushrooms: 12, onion: 12, tomato: 8, basil: 7, arugula: 26, dill: 18,
    olives_black: 14, olives: 14, jalapeno: 13, pineapple: 13, cucumber: 9, parmesan: 40, cheddar: 26, dorblu: 18, feta: 16, cream: 10, sesame: 70 };
  var SZ = { pepperoni: .1, chorizo: .075, salami: .13, bacon: .11, ham: .08, chicken: .075, beef: .035, tuna: .06, salmon: .1, mushrooms: .085, onion: .085, tomato: .11, basil: .09, arugula: .07, dill: .05,
    olives_black: .05, olives: .05, jalapeno: .06, pineapple: .06, cucumber: .085, parmesan: .03, cheddar: .035, dorblu: .035, feta: .04, cream: .06, sesame: .01 };
  var AFTER = { arugula: 1, dill: 1, bbq: 1, ranch: 1, grill: 1 }; // кладут после печи (свежая зелень, соусы сверху)
  var DRIZ = { bbq: '#5A2A12', ranch: '#FBF6EA', grill: '#3A1E10' };
  function kindOf(s) { s = String(s || ''); for (var i = 0; i < KIND.length; i++) if (KIND[i][1].test(s)) return KIND[i][0]; return 'other'; }

  // ---------- утилиты ----------
  function rng(s) { return function () { s |= 0; s = s + 0x6D2B79F5 | 0; var t = Math.imul(s ^ s >>> 15, 1 | s); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; }; }
  function hash(s) { var h = 7; for (var i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0; return h; }
  function lerp(a, b, t) { return a + (b - a) * t; }
  function mix(c1, c2, t) { var a = parseInt(c1.slice(1), 16), b = parseInt(c2.slice(1), 16); return 'rgb(' + Math.round(lerp(a >> 16, b >> 16, t)) + ',' + Math.round(lerp(a >> 8 & 255, b >> 8 & 255, t)) + ',' + Math.round(lerp(a & 255, b & 255, t)) + ')'; }
  function ease(t) { return 1 - Math.pow(1 - t, 3); }
  function cl(t) { return Math.max(0, Math.min(1, t)); }
  function sample(n, maxr, seed, minD) { var r = rng(seed), pts = [], tries = 0; while (pts.length < n && tries < 5000) { tries++; var a = r() * Math.PI * 2, d = Math.sqrt(r()) * maxr, x = Math.cos(a) * d, y = Math.sin(a) * d, ok = true;
      for (var i = 0; i < pts.length; i++) if (Math.hypot(pts[i].x - x, pts[i].y - y) < minD) { ok = false; break; }
      if (ok) pts.push({ x: x, y: y, rot: r() * Math.PI * 2, s: .85 + r() * .3, k: r() }); } return pts; }
  function shape(seed) { var r = rng(seed + 3), o = []; for (var i = 0; i < 9; i++) o.push(.75 + r() * .45); return o; }
  var G = (function () { var r = rng(7), g = {};
    g.sauce = []; for (var i = 0; i < 14; i++) g.sauce.push([r() * Math.PI * 2, (r() - .5) * .03, 1 + Math.floor(r() * 5)]);
    g.speck = sample(70, .82, 11, .03); g.shred = sample(240, .8, 41, .018); g.shred2 = sample(170, .8, 43, .02);
    g.cheese = sample(85, .8, 21, .075).map(function (p) { p.r = .055 + p.k * .04; p.w = shape(p.k * 1000); return p; });
    g.brown = sample(60, .82, 31, .05); g.char = []; for (i = 0; i < 34; i++) g.char.push({ a: r() * Math.PI * 2, d: .9 + r() * .07, s: .012 + r() * .022 });
    g.steam = []; for (i = 0; i < 26; i++) g.steam.push({ x: (r() - .5) * 1.3, d: r(), s: .06 + r() * .08, sp: .5 + r() * .6 });
    return g; })();
  var PTS = {}; function pts(kind, v) { var k = kind + v; if (!PTS[k]) PTS[k] = sample(CNT[kind] || 12, kind === 'sesame' || kind === 'parmesan' ? .8 : .72, hash(k) + 101, kind === 'sesame' || kind === 'parmesan' ? .03 : (SZ[kind] || .07) * 1.25); return PTS[k]; }

  // ---------- рисунки ингредиентов (центр 0,0; r — размер; b — степень пропекания 0…1) ----------
  function circ(c, x, y, r) { c.beginPath(); c.arc(x, y, r, 0, 7); }
  function disc(c, r, c1, c2, rim) { var g = c.createRadialGradient(-r * .2, -r * .2, r * .1, 0, 0, r); g.addColorStop(0, c1); g.addColorStop(1, c2); c.fillStyle = g; circ(c, 0, 0, r); c.fill(); if (rim) { c.strokeStyle = rim; c.lineWidth = r * .08; circ(c, 0, 0, r * .95); c.stroke(); } }
  function dots(c, r, col, list) { c.fillStyle = col; list.forEach(function (d) { circ(c, d[0] * r, d[1] * r, d[2] * r); c.fill(); }); }
  var FAT = [[.3, -.2, .11], [-.35, .25, .09], [.05, .45, .08], [-.2, -.4, .07], [.45, .3, .06]];
  var SPR = {
    pepperoni: function (c, r, b) { disc(c, r, mix('#D9472E', '#B23A26', b), mix('#8F2214', '#7E1E12', b), mix('#6E170C', '#4A0E06', b)); dots(c, r, 'rgba(255,' + (200 - 60 * b | 0) + ',' + (180 - 60 * b | 0) + ',' + (.5 - .25 * b) + ')', FAT);
      if (b > 0) { c.strokeStyle = 'rgba(70,12,6,' + (.7 * b) + ')'; c.lineWidth = r * .15; circ(c, 0, 0, r * .88); c.stroke(); } },
    chorizo: function (c, r, b) { disc(c, r, mix('#C2402A', '#9E2E1C', b), mix('#7C1E10', '#5E160B', b), '#5A140A'); dots(c, r, 'rgba(255,220,200,.45)', FAT); },
    salami: function (c, r, b) { disc(c, r, mix('#D9686A', '#B8504C', b), mix('#A8393A', '#86282A', b), '#7A2224'); dots(c, r, 'rgba(255,245,235,.8)', [[.3, -.2, .1], [-.35, .25, .1], [.05, .45, .09], [-.2, -.4, .08], [.45, .3, .07], [-.5, -.05, .07], [.1, 0, .08]]); },
    ham: function (c, r, b) { var w = r * 1.05, h = r * .85; c.beginPath(); c.moveTo(-w, -h * .8); c.quadraticCurveTo(0, -h * 1.15, w, -h * .85); c.quadraticCurveTo(w * 1.1, 0, w * .9, h); c.quadraticCurveTo(0, h * 1.1, -w * .95, h * .9); c.quadraticCurveTo(-w * 1.12, 0, -w, -h * .8); c.closePath();
      c.fillStyle = mix('#EFA3A0', '#D07C72', b); c.fill(); c.strokeStyle = mix('#F6C9C4', '#E0A196', b); c.lineWidth = r * .09; c.beginPath(); c.moveTo(-w * .6, -h * .2); c.quadraticCurveTo(0, h * .25, w * .55, -h * .35); c.stroke(); },
    bacon: function (c, r, b) { var w = r * 1.15, h = r * .3; function band(o, hh, col) { c.beginPath(); for (var i = 0; i <= 10; i++) { var x = -w + i * w / 5; c.lineTo(x, o - hh + Math.sin(i * 1.3) * r * .08); } for (i = 10; i >= 0; i--) { x = -w + i * w / 5; c.lineTo(x, o + hh + Math.sin(i * 1.3) * r * .08); } c.closePath(); c.fillStyle = col; c.fill(); }
      band(0, h, mix('#B9473A', '#8A2F1E', b)); band(-h * .15, h * .32, mix('#F2D2BE', '#E2B08A', b)); band(h * .55, h * .14, mix('#D46A58', '#A44128', b)); },
    chicken: function (c, r, b) { c.fillStyle = mix('#F1E2C7', '#D9B07C', b); c.beginPath(); c.ellipse(0, 0, r, r * .7, .3, 0, 7); c.fill(); c.strokeStyle = 'rgba(170,120,70,' + (.3 + .4 * b) + ')'; c.lineWidth = r * .08; c.beginPath(); c.moveTo(-r * .6, -r * .1); c.lineTo(r * .6, r * .1); c.moveTo(-r * .5, r * .25); c.lineTo(r * .4, r * .35); c.stroke(); },
    beef: function (c, r, b) { c.fillStyle = mix('#7A3B2A', '#4E2416', b); c.beginPath(); c.ellipse(0, 0, r, r * .8, 0, 0, 7); c.fill(); c.fillStyle = 'rgba(255,220,190,.25)'; circ(c, -r * .3, -r * .3, r * .3); c.fill(); },
    tuna: function (c, r, b) { c.fillStyle = mix('#E9C9B4', '#D4A784', b); c.beginPath(); c.ellipse(0, 0, r, r * .6, 0, 0, 7); c.fill(); c.strokeStyle = 'rgba(150,100,70,.35)'; c.lineWidth = r * .07; c.beginPath(); c.moveTo(-r * .7, 0); c.lineTo(r * .7, 0); c.stroke(); },
    salmon: function (c, r, b) { c.beginPath(); c.moveTo(-r, -r * .45); c.quadraticCurveTo(0, -r * .8, r, -r * .3); c.quadraticCurveTo(r * .8, r * .55, -r * .2, r * .5); c.quadraticCurveTo(-r * 1.1, r * .3, -r, -r * .45); c.closePath(); c.fillStyle = mix('#F48C5E', '#E07548', b); c.fill();
      c.strokeStyle = 'rgba(255,235,220,.7)'; c.lineWidth = r * .07; for (var i = -2; i <= 2; i++) { c.beginPath(); c.moveTo(i * r * .3 - r * .1, -r * .4); c.quadraticCurveTo(i * r * .3 + r * .1, 0, i * r * .3, r * .35); c.stroke(); } },
    mushrooms: function (c, r, b) { c.beginPath(); c.arc(0, 0, r, Math.PI, 0); c.bezierCurveTo(r, r * .12, r * .55, r * .08, r * .36, r * .1); c.lineTo(r * .3, r * .8); c.quadraticCurveTo(0, r * .95, -r * .3, r * .8); c.lineTo(-r * .36, r * .1); c.bezierCurveTo(-r * .55, r * .08, -r, r * .12, -r, 0); c.closePath();
      c.fillStyle = mix('#EFE3CC', '#C9A27A', b); c.fill(); c.strokeStyle = mix('#9A7A57', '#6B4A2C', b); c.lineWidth = r * .14; c.beginPath(); c.arc(0, 0, r * .93, Math.PI * 1.03, Math.PI * 1.97); c.stroke(); },
    onion: function (c, r, b) { c.strokeStyle = mix('#9B3D7A', '#7A2E5E', b); c.lineWidth = r * .14; c.beginPath(); c.arc(0, 0, r, .3, 3.6); c.stroke(); c.strokeStyle = mix('#E7C6DC', '#C99BB7', b); c.lineWidth = r * .1; c.beginPath(); c.arc(0, 0, r * .82, .4, 3.4); c.stroke(); },
    tomato: function (c, r, b) { disc(c, r, mix('#E8452F', '#C8341F', b), mix('#C5301D', '#A42614', b)); c.fillStyle = mix('#F7A08C', '#E07A62', b); for (var i = 0; i < 4; i++) { c.save(); c.rotate(i * Math.PI / 2 + .4); c.beginPath(); c.ellipse(r * .45, 0, r * .3, r * .18, 0, 0, 7); c.fill();
      c.fillStyle = '#F6E7A8'; circ(c, r * .45, 0, r * .05); c.fill(); c.fillStyle = mix('#F7A08C', '#E07A62', b); c.restore(); } },
    basil: function (c, r, b) { c.fillStyle = mix('#3E8E35', '#2F6E27', b); c.beginPath(); c.moveTo(-r, 0); c.quadraticCurveTo(-r * .2, -r * .7, r, 0); c.quadraticCurveTo(-r * .2, r * .7, -r, 0); c.fill(); c.strokeStyle = 'rgba(200,240,180,.45)'; c.lineWidth = r * .05; c.beginPath(); c.moveTo(-r * .9, 0); c.lineTo(r * .85, 0); c.stroke(); },
    arugula: function (c, r) { c.fillStyle = '#4C8F2E'; c.beginPath(); c.moveTo(-r, 0); for (var i = 0; i <= 8; i++) { var x = -r + i * r / 4; c.lineTo(x, -r * (i % 2 ? .45 : .2)); } c.lineTo(r, 0); for (i = 8; i >= 0; i--) { x = -r + i * r / 4; c.lineTo(x, r * (i % 2 ? .4 : .18)); } c.closePath(); c.fill(); },
    dill: function (c, r) { c.strokeStyle = '#5C9E3A'; c.lineWidth = r * .08; c.beginPath(); c.moveTo(-r, 0); c.lineTo(r, 0); for (var i = -3; i <= 3; i++) { c.moveTo(i * r * .28, 0); c.lineTo(i * r * .28 + r * .2, -r * .35); c.moveTo(i * r * .28, 0); c.lineTo(i * r * .28 + r * .2, r * .35); } c.stroke(); },
    olives_black: function (c, r, b) { c.strokeStyle = mix('#2A2526', '#151112', b); c.lineWidth = r * .42; circ(c, 0, 0, r * .62); c.stroke(); c.strokeStyle = 'rgba(255,255,255,.28)'; c.lineWidth = r * .1; c.beginPath(); c.arc(0, 0, r * .75, 3.7, 4.6); c.stroke(); },
    olives: function (c, r, b) { c.strokeStyle = mix('#8C9A3A', '#6F7C2A', b); c.lineWidth = r * .42; circ(c, 0, 0, r * .62); c.stroke(); c.fillStyle = '#C8402A'; circ(c, 0, 0, r * .3); c.fill(); },
    jalapeno: function (c, r, b) { c.fillStyle = 'rgba(200,225,150,' + (.85 - .3 * b) + ')'; circ(c, 0, 0, r * .72); c.fill(); c.strokeStyle = mix('#3F9A2C', '#356F1E', b); c.lineWidth = r * .3; circ(c, 0, 0, r * .84); c.stroke();
      c.fillStyle = '#F5EFD6'; [[.2, .1], [-.25, .05], [0, -.28], [.05, .3]].forEach(function (d) { c.beginPath(); c.ellipse(d[0] * r, d[1] * r, r * .09, r * .06, d[0] * 3, 0, 7); c.fill(); }); },
    pineapple: function (c, r, b) { c.beginPath(); c.moveTo(-r, r * .5); c.lineTo(r, r * .5); c.lineTo(r * .3, -r * .6); c.lineTo(-r * .3, -r * .6); c.closePath(); c.fillStyle = mix('#F7D44C', '#E9B63A', b); c.fill(); c.strokeStyle = 'rgba(200,150,30,.5)'; c.lineWidth = r * .07; c.stroke(); },
    cucumber: function (c, r) { disc(c, r, '#D8EDB8', '#BFDDA0'); c.strokeStyle = '#3F7A2A'; c.lineWidth = r * .14; circ(c, 0, 0, r * .93); c.stroke(); c.fillStyle = 'rgba(240,250,220,.9)'; for (var i = 0; i < 5; i++) { c.save(); c.rotate(i * 1.26); circ(c, r * .35, 0, r * .07); c.fill(); c.restore(); } },
    parmesan: function (c, r, b) { c.fillStyle = mix('#FFF6D8', '#F3DFA0', b); c.beginPath(); c.ellipse(0, 0, r, r * .45, 0, 0, 7); c.fill(); },
    cheddar: function (c, r, b) { c.fillStyle = mix('#F5A623', '#E8901A', b); c.beginPath(); c.ellipse(0, 0, r * (1 + b * .4), r * (.55 + b * .4), 0, 0, 7); c.fill(); },
    dorblu: function (c, r, b) { c.fillStyle = mix('#F7F2E6', '#F0E3C4', b); c.beginPath(); c.ellipse(0, 0, r, r * .8, .5, 0, 7); c.fill(); dots(c, r, 'rgba(70,95,120,.75)', [[.2, -.1, .18], [-.3, .2, .14], [.1, .35, .1]]); },
    feta: function (c, r, b) { c.fillStyle = mix('#FFFFFF', '#F6EBCF', b); c.fillRect(-r * .8, -r * .7, r * 1.6, r * 1.4); c.fillStyle = 'rgba(0,0,0,.06)'; c.fillRect(-r * .8, r * .4, r * 1.6, r * .3); },
    cream: function (c, r) { var g = c.createRadialGradient(-r * .3, -r * .3, 1, 0, 0, r); g.addColorStop(0, '#FFFFFF'); g.addColorStop(1, '#EEE6D6'); c.fillStyle = g; c.beginPath(); c.ellipse(0, 0, r, r * .85, .3, 0, 7); c.fill(); },
    sesame: function (c, r) { c.fillStyle = '#F4E6C0'; c.beginPath(); c.ellipse(0, 0, r, r * .55, 0, 0, 7); c.fill(); },
    other: function (c, r, b) { disc(c, r * .7, mix('#E9C58A', '#CF9F5E', b), mix('#C99A5C', '#A8783E', b)); }
  };

  // ---------- состояние ----------
  var MAXA = 3; // не больше 3 добавок на пиццу — чтобы пицца оставалась нашей
  var root, cv, cx, S = 0, R = 0, C = 0, lang = 'ka', pz = null, sauce = 'tomato', dbl = false;
  var items = {}; // ключ → {kind, v, on, t0, t1, after}
  var add = [], rm = [], state = 0, bake = 0, bakeStart = 0, tBase = 0, running = false, dirty = 0;
  function L() { return TX[lang] || TX.ka; }
  function EX() { return window.__PR_EXTRAS || { addons: [], rm: {} }; }
  function pizzas() { return (window.__PR_MENU || []).filter(function (p) { return p.tags && p.tags[0] === 'pizza'; }); }
  function addonsFor(p) { var E = EX(); if (!p) return []; if (E.addFor && E.addFor[p.id]) return E.addFor[p.id].map(function (id) { return E.addons.find(function (a) { return a.id === id; }); }).filter(Boolean);
    return (E.configured || []).indexOf(p.id) >= 0 ? [] : E.addons; }
  function rmFor(p) { return p ? ((EX().rm || {})[p.id] || []) : []; }
  function nm(a) { return a['name_' + lang] || a.name_ru; }
  function fmt(x) { return (Math.round(x * 100) / 100).toString().replace('.', ','); }
  function total() { if (!pz) return 0; var t = pz.price; add.forEach(function (id) { var a = EX().addons.find(function (x) { return x.id === id; }); if (a) t += a.price_tetri / 100; }); return t; }

  function setBase(p) {
    pz = p; add = []; rm = []; state = 0; bake = 0; tBase = performance.now(); items = {}; PTS = {};
    var d = (p.n.ru[1] || '') + ''; sauce = /бел|сливк|cream|white/i.test(d) && !/пицца-соус|томат/i.test(d) ? 'white' : 'tomato'; dbl = /2x|2 ?х|двойн/i.test(d);
    var seen = {}; d.split(/,\s*/).forEach(function (part, i) { var k = kindOf(part); if (k === 'mozz' || k === 'other' || /тесто|соус$|пицца-соус|белый соус|сливки/i.test(part) && !DRIZ[k]) return; if (seen[k]) return; seen[k] = 1;
      var rmIng = rmFor(p).find(function (r) { return kindOf(r.ru) === k || kindOf(r.ing) === k; });
      items['b:' + k] = { kind: k, v: 0, on: true, t0: tBase + 900 + i * 120, rmIng: rmIng ? rmIng.ing : null, after: !!AFTER[k] }; });
    var im = root && root.querySelector('#prbI'); if (im) { im.classList.remove('in'); im.onload = function () { void im.offsetWidth; im.classList.add('in'); }; im.src = p.big || p.img; if (im.complete) setTimeout(function () { im.classList.add('in'); }, 30); }
    ui(); kick(2600);
  }
  function toggleAdd(a) { var now = performance.now(), k = kindOf(a.id + ' ' + a.name_ru + ' ' + a.name_en); var key = 'a:' + a.id;
    if (add.indexOf(a.id) < 0 && add.length >= MAXA) return;
    if (add.indexOf(a.id) >= 0) { add = add.filter(function (x) { return x !== a.id; }); if (items[key]) { items[key].on = false; items[key].t1 = now; } }
    else { add.push(a.id); items[key] = { kind: k, v: items['b:' + k] ? 1 : 0, on: true, t0: now, after: !!AFTER[k], addon: 1 }; }
    unbake(); ui(); kick(1400); }
  function toggleRm(r) { var now = performance.now(); var key = Object.keys(items).find(function (k) { return items[k].rmIng === r.ing; });
    if (rm.indexOf(r.ing) >= 0) { rm = rm.filter(function (x) { return x !== r.ing; }); if (key) { items[key].on = true; items[key].t0 = now; } }
    else { rm.push(r.ing); if (key) { items[key].on = false; items[key].t1 = now; } }
    unbake(); ui(); kick(1400); }
  function unbake() { if (state) { state = 0; bake = 0; } }

  // ---------- отрисовка ----------
  function wavy(rad) { cx.beginPath(); for (var i = 0; i <= 120; i++) { var a = i / 120 * Math.PI * 2, k = 1; G.sauce.forEach(function (s) { k += s[1] * Math.sin(a * s[2] + s[0]); }); var rr = rad * k; if (i) cx.lineTo(C + Math.cos(a) * rr, C + Math.sin(a) * rr); else cx.moveTo(C + Math.cos(a) * rr, C + Math.sin(a) * rr); } cx.closePath(); }
  function blob(x, y, rad, w, rot) { cx.beginPath(); var n = w.length; for (var i = 0; i <= n * 2; i++) { var a = rot + i / (n * 2) * Math.PI * 2, k = w[i % n] * (i % 2 ? 1 : .92), px = x + Math.cos(a) * rad * k, py = y + Math.sin(a) * rad * k; if (i) cx.lineTo(px, py); else cx.moveTo(px, py); } cx.closePath(); }
  function drawItem(it, now, b) { var anim = false, P = pts(it.kind, it.v), kind = it.kind;
    if (DRIZ[kind]) { if (!it.on || b < 1) return false; var pr = cl((now - bakeStart - 2800) / 900); if (pr < 1) anim = true; cx.save(); cx.beginPath(); circ(cx, C, C, R * .8); cx.clip(); cx.strokeStyle = DRIZ[kind]; cx.globalAlpha = .92; cx.lineWidth = R * .02; cx.lineCap = 'round';
      for (var j = 0; j < 5; j++) { var off = (j - 2) * R * .32 + (it.v ? R * .16 : 0); cx.beginPath(); var steps = Math.floor(40 * pr); for (var i = 0; i <= steps; i++) { var u = i / 40, x = C - R + u * R * 2, y = C + off + (x - C) * .45 + Math.sin(u * 14 + j) * R * .035; if (i) cx.lineTo(x, y); else cx.moveTo(x, y); } cx.stroke(); }
      cx.restore(); return anim; }
    if (it.after && b < 1) return false;
    var start = it.after ? bakeStart + 2700 : it.t0;
    P.forEach(function (p, i) { var a = 1, sc = 1, dy = 0, pr;
      if (it.on) { pr = cl((now - start - i * (P.length > 30 ? 12 : 40)) / 380); if (pr <= 0) { anim = true; return; } if (pr < 1) anim = true; var e = ease(pr); a = e; sc = 1 + (1 - e) * .9; dy = -(1 - e) * R * .18; }
      else { pr = cl((now - it.t1) / 260); if (pr >= 1) return; anim = true; a = 1 - pr; sc = 1 + pr * .3; }
      var r = (SZ[kind] || .07) * R * 1.2 * p.s * (1 - b * .05), bb = it.after ? 0 : b; cx.save(); cx.globalAlpha = a; cx.translate(C + p.x * R, C + p.y * R + dy); cx.rotate(p.rot); cx.scale(sc, sc);
      if (/^(pepperoni|chorizo|salami|tomato|cucumber)$/.test(kind)) { cx.save(); cx.translate(R * .008, R * .012); cx.globalAlpha = a * .25; cx.fillStyle = '#000'; circ(cx, 0, 0, r * .9); cx.fill(); cx.restore(); }
      (SPR[kind] || SPR.other)(cx, r, bb); cx.restore(); });
    return anim; }
  function draw(now) {
    cx.clearRect(0, 0, S, S); var anim = false, b = bake, t = now - tBase;
    if (!pz) return false;
    // база — настоящее фото нашей пиццы (слой <img> под холстом); на холсте только добавки, печь и пар
    var extraMozz = add.some(function (id) { return /mozz|моцар/i.test(id); });
    if (extraMozz) { var mi = items['a:' + add.filter(function (id) { return /mozz|моцар/i.test(id); })[0]], m0 = mi ? mi.t0 : now, melt = ease(cl(b * 1.4));
      G.shred2.forEach(function (p, i) { var pr = cl((now - m0 - i * 3) / 300); if (pr < 1) anim = true; if (pr <= 0) return; var x = C + p.x * R * .95, y = C + p.y * R * .95 - (1 - pr) * R * .08;
        if (melt > 0) { cx.fillStyle = 'rgba(250,228,165,' + (.55 * melt) + ')'; cx.beginPath(); cx.ellipse(x, y, R * .045, R * .035, p.rot, 0, 7); cx.fill(); }
        if (melt < 1) { cx.save(); cx.translate(x, y); cx.rotate(p.rot); cx.globalAlpha = pr * (1 - melt); cx.fillStyle = 'rgba(0,0,0,.2)'; cx.beginPath(); cx.ellipse(R * .003, R * .005, R * (.03 + p.k * .02), R * .011, 0, 0, 7); cx.fill(); cx.fillStyle = p.k > .5 ? '#FFF8E3' : '#F6EBCB'; cx.beginPath(); cx.ellipse(0, 0, R * (.03 + p.k * .02), R * .011, 0, 0, 7); cx.fill(); cx.restore(); } }); }
    var ORDER = ['salami', 'pepperoni', 'chorizo', 'ham', 'bacon', 'chicken', 'beef', 'tuna', 'salmon', 'tomato', 'mushrooms', 'onion', 'pineapple', 'cucumber', 'jalapeno', 'olives', 'olives_black', 'other', 'basil', 'feta', 'dorblu', 'cheddar', 'cream', 'parmesan', 'sesame', 'arugula', 'dill', 'bbq', 'ranch', 'grill'];
    Object.keys(items).filter(function (k) { return k.indexOf('a:') === 0 && items[k].kind !== 'mozz'; }).sort(function (a, b2) { return ORDER.indexOf(items[a].kind) - ORDER.indexOf(items[b2].kind); })
      .forEach(function (k) { if (drawItem(items[k], now, b)) anim = true; });
    if (state === 1) { var tt = cl((now - bakeStart) / 2600), gl = Math.sin(tt * Math.PI), og = cx.createRadialGradient(C, C, R * .2, C, C, S * .75); og.addColorStop(0, 'rgba(255,140,40,' + (.12 * gl) + ')'); og.addColorStop(1, 'rgba(255,80,10,' + (.5 * gl) + ')'); cx.fillStyle = og; cx.fillRect(0, 0, S, S); anim = true; }
    if (state === 2) { var st = (now - bakeStart - 2600) / 1000; if (st < 4.5) { anim = true; G.steam.forEach(function (p) { var life = (st * p.sp + p.d) % 1, fade = Math.sin(life * Math.PI) * cl(4.5 - st), x = C + p.x * R * .7 + Math.sin(life * 6 + p.d * 9) * R * .05, y = C + R * .3 - life * R * 1.1, rr = p.s * R * (1 + life);
      var g = cx.createRadialGradient(x, y, 1, x, y, rr); g.addColorStop(0, 'rgba(255,255,255,' + (.3 * fade) + ')'); g.addColorStop(1, 'rgba(255,255,255,0)'); cx.fillStyle = g; circ(cx, x, y, rr); cx.fill(); }); } }
    return anim;
    /* старый вариант (нарисованная основа) оставлен ниже на случай, если вернём */
    // тесто
    var dr = ease(cl(t / 450)); if (dr < 1) anim = true;
    cx.save(); cx.shadowColor = 'rgba(0,0,0,.4)'; cx.shadowBlur = S * .02; cx.shadowOffsetY = S * .006;
    var dg = cx.createRadialGradient(C, C, R * .78 * dr, C, C, R * dr); dg.addColorStop(0, mix('#EBD7AE', '#E5B26A', b)); dg.addColorStop(.55, mix('#E3C996', '#D7944B', b)); dg.addColorStop(1, mix('#D4B47E', '#A9652B', b));
    cx.fillStyle = dg; circ(cx, C, C, R * dr); cx.fill(); cx.restore();
    if (b < 1) G.speck.forEach(function (p) { cx.fillStyle = 'rgba(255,255,255,' + (.5 * (1 - b) * dr) + ')'; var d = .9 + p.k * .08; circ(cx, C + Math.cos(p.rot) * d * R * dr, C + Math.sin(p.rot) * d * R * dr, R * .006); cx.fill(); });
    if (b > 0) G.char.forEach(function (p) { cx.fillStyle = 'rgba(60,30,12,' + (.55 * b) + ')'; circ(cx, C + Math.cos(p.a) * p.d * R, C + Math.sin(p.a) * p.d * R, p.s * R); cx.fill(); });
    // соус — растекается
    var sr = ease(cl((t - 250) / 550)); if (sr < 1) anim = true;
    if (sr > 0) { var scol = sauce === 'tomato' ? [mix('#C8402A', '#A8301C', b), mix('#A92D1B', '#86200F', b)] : [mix('#F4ECDA', '#EEDDB5', b), mix('#E6D8BA', '#D9BE86', b)];
      var sa = cx.createRadialGradient(C, C, R * .1, C, C, R * .86); sa.addColorStop(0, scol[0]); sa.addColorStop(1, scol[1]); cx.fillStyle = sa; wavy(R * .86 * sr); cx.fill();
      G.speck.forEach(function (p) { if (Math.hypot(p.x, p.y) > .86 * sr) return; cx.fillStyle = sauce === 'tomato' ? 'rgba(90,15,5,.35)' : 'rgba(150,120,70,.25)'; circ(cx, C + p.x * R, C + p.y * R, R * .008 * p.s); cx.fill(); }); }
    // сыр
    var extraMozz = add.some(function (id) { return /mozz|моцар/i.test(id); }), dd = dbl || extraMozz;
    var pool = ease(cl(b * 1.4));
    if (pool > 0) { cx.save(); cx.globalAlpha = pool * .94; var pg = cx.createRadialGradient(C, C, R * .2, C, C, R * .84); pg.addColorStop(0, '#FBE9B5'); pg.addColorStop(1, '#F0CF83'); cx.fillStyle = pg; wavy(R * (dd ? .83 : .8)); cx.fill(); cx.restore();
      G.cheese.forEach(function (p) { cx.fillStyle = 'rgba(255,247,222,' + (.28 * pool) + ')'; blob(C + p.x * R, C + p.y * R, p.r * R * 1.2, p.w, p.rot); cx.fill(); }); }
    var sh = dd ? G.shred.concat(G.shred2) : G.shred, sa2 = 1 - ease(cl(b * 1.6));
    if (sa2 > 0) sh.forEach(function (p, i) { var pr = cl((t - 650 - i * 1.5) / 300); if (pr < 1) anim = true; if (pr <= 0) return; var l = R * (.022 + p.k * .022), w = R * (.0075 + p.s * .004);
      cx.save(); cx.translate(C + p.x * R, C + p.y * R - (1 - pr) * R * .06); cx.rotate(p.rot); cx.globalAlpha = sa2 * pr; cx.fillStyle = 'rgba(0,0,0,.18)'; cx.beginPath(); cx.ellipse(R * .002, R * .004, l, w, 0, 0, 7); cx.fill();
      cx.fillStyle = p.k > .5 ? '#FFF8E3' : '#F6EBCB'; cx.beginPath(); cx.ellipse(0, 0, l, w, 0, 0, 7); cx.fill(); cx.restore(); });
    if (b > 0) G.brown.forEach(function (p) { cx.fillStyle = 'rgba(' + (150 + p.k * 40 | 0) + ',' + (85 + p.k * 30 | 0) + ',30,' + (b * (.35 + p.k * .5)) + ')'; cx.beginPath(); cx.ellipse(C + p.x * R, C + p.y * R, R * (.012 + p.k * .02), R * (.009 + p.k * .015), p.rot, 0, 7); cx.fill(); });
    // начинка: мясо → овощи → сыры сверху → зелень/соусы после печи
    var ORDER = ['salami', 'pepperoni', 'chorizo', 'ham', 'bacon', 'chicken', 'beef', 'tuna', 'salmon', 'tomato', 'mushrooms', 'onion', 'pineapple', 'cucumber', 'jalapeno', 'olives', 'olives_black', 'other', 'basil', 'feta', 'dorblu', 'cheddar', 'cream', 'parmesan', 'sesame', 'arugula', 'dill', 'bbq', 'ranch', 'grill'];
    var keys = Object.keys(items).sort(function (a, b2) { return ORDER.indexOf(items[a].kind) - ORDER.indexOf(items[b2].kind); });
    keys.forEach(function (k) { if (items[k].kind === 'mozz') return; if (drawItem(items[k], now, b)) anim = true; });
    if (b > 0) { var oil = cx.createRadialGradient(C + R * .2, C - R * .25, 1, C + R * .2, C - R * .25, R * .5); oil.addColorStop(0, 'rgba(255,250,220,' + (.18 * b) + ')'); oil.addColorStop(1, 'rgba(255,250,220,0)'); cx.fillStyle = oil; circ(cx, C, C, R * .85); cx.fill(); }
    if (state === 1) { var tt = cl((now - bakeStart) / 2600), gl = Math.sin(tt * Math.PI), og = cx.createRadialGradient(C, C, R * .2, C, C, S * .75); og.addColorStop(0, 'rgba(255,140,40,' + (.1 * gl) + ')'); og.addColorStop(1, 'rgba(255,80,10,' + (.45 * gl) + ')'); cx.fillStyle = og; cx.fillRect(0, 0, S, S); anim = true; }
    if (state === 2) { var st = (now - bakeStart - 2600) / 1000; if (st < 4.5) { anim = true; G.steam.forEach(function (p) { var life = (st * p.sp + p.d) % 1, fade = Math.sin(life * Math.PI) * cl(4.5 - st), x = C + p.x * R * .7 + Math.sin(life * 6 + p.d * 9) * R * .05, y = C + R * .3 - life * R * 1.1, rr = p.s * R * (1 + life);
      var g = cx.createRadialGradient(x, y, 1, x, y, rr); g.addColorStop(0, 'rgba(255,255,255,' + (.28 * fade) + ')'); g.addColorStop(1, 'rgba(255,255,255,0)'); cx.fillStyle = g; circ(cx, x, y, rr); cx.fill(); }); } }
    return anim;
  }
  function loop(now) { if (!root || root.style.display === 'none') { running = false; return; }
    if (state === 1) { bake = cl((now - bakeStart) / 2600); if (bake >= 1) { state = 2; ui(); } }
    var a = draw(now); if (a || now < dirty || state === 1) requestAnimationFrame(loop); else running = false; }
  function kick(ms) { dirty = performance.now() + (ms || 100); if (!running) { running = true; requestAnimationFrame(loop); } }
  function size() { if (!cv) return; var w = cv.clientWidth, d = Math.min(window.devicePixelRatio || 1, 2.5); S = Math.round(w * d); cv.width = cv.height = S; C = S / 2; R = S * .375; kick(60); }

  // ---------- интерфейс ----------
  var CSS = '#prb{position:fixed;inset:0;z-index:2147483000;background:#FFF3D9;color:#31221A;font-family:Montserrat,"Noto Sans Georgian",Inter,-apple-system,sans-serif;display:flex;flex-direction:column;overflow:hidden}' +
    '#prb *{box-sizing:border-box;-webkit-tap-highlight-color:transparent}' +
    '#prb .hd{margin:calc(8px + env(safe-area-inset-top)) 12px 8px;background:#FFC32B;border-radius:24px;display:flex;align-items:center;gap:10px;padding:8px 8px 8px 12px;box-shadow:0 6px 18px rgba(49,34,26,.12)}' +
    '#prb .hd img{height:38px}#prb .hd b{flex:1;font-size:17px;font-weight:800;line-height:1.15}' +
    '#prb .x{width:42px;height:42px;flex:none;border-radius:50%;border:0;background:#31221A;color:#FFC32B;font-size:18px;font-weight:800;cursor:pointer}' +
    '#prb .sc{flex:1;overflow-y:auto;-webkit-overflow-scrolling:touch;padding:0 12px 16px}#prb .stg{position:sticky;top:0;z-index:2;background:#FFF3D9;padding:2px 0 10px}' +
    '#prb .st{position:relative;width:min(100%,42vh);margin:0 auto;aspect-ratio:1;border-radius:26px;overflow:hidden;background:url(/img/wood-800.jpg) center/cover #2A1D13;box-shadow:0 14px 30px rgba(49,34,26,.3)}' +
    '#prb .ph{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;opacity:0;transform:scale(1.3) rotate(-35deg);transition:transform .8s cubic-bezier(.2,.9,.25,1.15),opacity .35s}#prb .ph.in{opacity:1;transform:none}' +
    '#prb canvas{position:absolute;inset:0;width:100%;height:100%}#prb .msg{position:absolute;left:50%;bottom:12px;transform:translateX(-50%);background:rgba(49,34,26,.82);color:#FFF3D9;border-radius:999px;padding:7px 14px;font-size:12px;font-weight:600;white-space:nowrap}' +
    '#prb h4{margin:16px 2px 8px;font-size:18px;font-weight:800;color:#31221A;display:flex;justify-content:space-between;align-items:baseline}#prb h4 small{font-size:12px;font-weight:600;color:#8A7158}' +
    '#prb .row{display:flex;gap:10px;overflow-x:auto;padding:2px 2px 6px;scroll-snap-type:x proximity}#prb .row::-webkit-scrollbar{display:none}' +
    '#prb .pb{flex:none;scroll-snap-align:start;width:104px;border:0;background:#FFF9ED;border-radius:22px;padding:8px 6px 10px;cursor:pointer;text-align:center;font:inherit;color:#31221A;box-shadow:0 0 0 1px #EAD9B8 inset}' +
    '#prb .pb img{width:84px;height:84px;border-radius:50%;object-fit:cover;display:block;margin:0 auto 6px}#prb .pb span{display:block;font-size:12px;font-weight:800;line-height:1.15;min-height:28px}#prb .pb i{font-style:normal;font-size:13px;font-weight:800}' +
    '#prb .pb.on{background:#31221A;color:#FFF3D9;box-shadow:0 6px 14px rgba(49,34,26,.25)}#prb .pb.on i{color:#FFC32B}' +
    '#prb .ch{display:flex;flex-wrap:wrap;gap:8px}#prb .c{border:0;background:#EAD9B8;border-radius:999px;padding:10px 15px;font:inherit;font-size:14px;font-weight:700;color:#31221A;cursor:pointer;transition:transform .12s}' +
    '#prb .c:active{transform:scale(.95)}#prb .c.on{background:#31221A;color:#FFC32B}#prb .c.rmv.on{background:#C0392B;color:#fff}#prb .c[disabled]{opacity:.4}#prb .c small{font-weight:700;opacity:.8;margin-left:4px}' +
    '#prb .nn{font-size:13px;color:#8A7158}#prb .ds{font-size:13px;color:#6B5643;margin:8px 2px 0;line-height:1.4}' +
    '#prb .bar{display:flex;align-items:center;gap:8px;margin:0 12px calc(10px + env(safe-area-inset-bottom));padding:8px;background:#FFC32B;border-radius:26px;box-shadow:0 -4px 18px rgba(49,34,26,.12)}' +
    '#prb .go{flex:1;display:flex;align-items:center;justify-content:space-between;gap:8px;border:0;border-radius:20px;background:#FFC32B;color:#31221A;font:inherit;font-weight:800;font-size:15px;padding:8px 8px 8px 12px;cursor:pointer}#prb .go:disabled{opacity:.55}' +
    '#prb .go b{background:#31221A;color:#FFC32B;border-radius:14px;padding:10px 12px;white-space:nowrap}' +
    '#prb .bk{border:0;background:#31221A;color:#FFC32B;border-radius:18px;padding:14px 14px;font:inherit;font-weight:800;font-size:14px;cursor:pointer;white-space:nowrap}#prb .bk:disabled{opacity:.7}' +
    '@media(min-width:900px){#prb .sc{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:24px;max-width:1100px;margin:0 auto;width:100%}#prb .st{width:100%}#prb .hd,#prb .bar{width:calc(100% - 24px);max-width:1076px;margin-left:auto;margin-right:auto}}';
  function el(h) { var d = document.createElement('div'); d.innerHTML = h; return d.firstChild; }
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function build() {
    if (root) return; var st = document.createElement('style'); st.textContent = CSS; document.head.appendChild(st);
    root = el('<div id="prb" role="dialog" aria-modal="true"><div class="hd"><img src="/img/logo-dark.png" alt="Pizza Room"><b id="prbT"></b><button class="x" id="prbX" aria-label="close">✕</button></div>' +
      '<div class="sc"><div class="stg"><div class="st"><img class="ph" id="prbI" alt=""><canvas id="prbC"></canvas><div class="msg" id="prbM"></div></div></div><div id="prbU"></div></div>' +
      '<div class="bar"><button class="bk" id="prbB"></button><button class="go" id="prbG"></button></div></div>');
    document.body.appendChild(root); cv = root.querySelector('#prbC'); cx = cv.getContext('2d');
    root.querySelector('#prbX').onclick = close;
    root.querySelector('#prbB').onclick = function () { if (state === 0) { state = 1; bakeStart = performance.now(); ui(); kick(); } };
    root.querySelector('#prbG').onclick = toCart;
    window.addEventListener('resize', size);
  }
  function ui() {
    if (!root) return; var T = L(), P = pizzas(); root.querySelector('#prbT').textContent = T.t;
    var h = '<h4>' + esc(T.base) + '</h4><div class="row">' + P.map(function (p) { return '<button class="pb' + (pz && pz.id === p.id ? ' on' : '') + '" data-p="' + esc(p.id) + '"' + (p.inStock ? '' : ' disabled style="opacity:.45"') + '><img loading="lazy" alt="" src="' + esc(p.img) + '"><span>' + esc(p.n[lang][0]) + '</span><i>' + fmt(p.price) + ' ₾</i></button>'; }).join('') + '</div>';
    if (pz) { h += '<div class="ds">' + esc(pz.n[lang][1]) + '</div>';
      var A = addonsFor(pz), Rm = rmFor(pz), full = add.length >= MAXA;
      h += '<h4>' + esc(T.add) + '<small>' + esc(T.max) + ' ' + add.length + '/' + MAXA + '</small></h4>' + (A.length ? '<div class="ch">' + A.map(function (a) { var on = add.indexOf(a.id) >= 0; return '<button class="c' + (on ? ' on' : '') + '" data-a="' + esc(a.id) + '"' + (!on && full ? ' disabled' : '') + '>' + (on ? '✓ ' : '+ ') + esc(nm(a)) + '<small>+' + fmt(a.price_tetri / 100) + ' ₾</small></button>'; }).join('') + '</div>' : '<div class="nn">' + esc(T.none) + '</div>');
      if (Rm.length) h += '<h4>' + esc(T.rm) + '</h4><div class="ch">' + Rm.map(function (r) { var on = rm.indexOf(r.ing) >= 0; return '<button class="c rmv' + (on ? ' on' : '') + '" data-r="' + esc(r.ing) + '">' + (on ? '✓ ' : '− ') + esc(lang === 'ka' ? r.ka : lang === 'en' ? (r.en || r.ru) : r.ru) + '</button>'; }).join('') + '</div>'; }
    var U = root.querySelector('#prbU'); U.innerHTML = h;
    U.querySelectorAll('[data-p]').forEach(function (b) { b.onclick = function () { var p = P.find(function (x) { return x.id === b.dataset.p; }); if (p && p.inStock) setBase(p); }; });
    U.querySelectorAll('[data-a]').forEach(function (b) { b.onclick = function () { var a = EX().addons.find(function (x) { return x.id === b.dataset.a; }); if (a) toggleAdd(a); }; });
    U.querySelectorAll('[data-r]').forEach(function (b) { b.onclick = function () { var r = rmFor(pz).find(function (x) { return x.ing === b.dataset.r; }); if (r) toggleRm(r); }; });
    var bk = root.querySelector('#prbB'); bk.textContent = state === 0 ? T.bake : state === 1 ? T.baking : '✓'; bk.disabled = state !== 0; bk.style.display = state === 2 ? 'none' : '';
    var go = root.querySelector('#prbG'); go.innerHTML = '<span>' + esc(T.cart) + '</span>' + (pz ? '<b>' + fmt(total()) + ' ₾</b>' : ''); go.disabled = !pz || state === 1 || !pz.inStock;
    var rmT = pz && rm.length ? T.wo + ' ' + rmFor(pz).filter(function (r) { return rm.indexOf(r.ing) >= 0; }).map(function (r) { return (lang === 'ka' ? r.ka : lang === 'en' ? (r.en || r.ru) : r.ru).toLowerCase(); }).join(', ') : '';
    root.querySelector('#prbM').textContent = !pz ? T.hint : state === 1 ? T.s1 : state === 2 ? T.s2 : (rmT || T.s0);
  }
  function toCart() {
    var c = window.__PR_COMP; if (!c || !pz) return; var s = c.state || {};
    if (add.length || rm.length) { var key = JSON.stringify([pz.id, add.slice().sort(), rm.slice().sort()]), cs = (s.custom || []).map(function (x) { return Object.assign({}, x); });
      var ex = cs.find(function (x) { return JSON.stringify([x.id, x.add.slice().sort(), x.rm.slice().sort()]) === key; }); if (ex) ex.qty += 1; else cs.push({ id: pz.id, add: add.slice(), rm: rm.slice(), qty: 1 }); c.setState({ custom: cs }); }
    else { var q = Object.assign({}, s.qty); q[pz.id] = (q[pz.id] || 0) + 1; c.setState({ qty: q }); }
    try { (window.PR_EV || function () {})('add', pz.id); (window.PR_EV || function () {})('build', pz.id); } catch (e) {}
    if (typeof c.flash === 'function') c.flash(pz.n[lang][0] + ' — ' + L().added);
    close(); try { c.setState({ screen: 'cart' }); window.scrollTo(0, 0); } catch (e) {}
  }
  function open() {
    if (!window.__PR_MENU || !window.__PR_COMP) return setTimeout(open, 300);
    lang = (window.__PR_COMP.state && window.__PR_COMP.state.lang) || window.__PR_LANG || (location.pathname.indexOf('/ru') === 0 ? 'ru' : location.pathname.indexOf('/en') === 0 ? 'en' : 'ka');
    build(); root.style.display = 'flex'; document.documentElement.style.overflow = 'hidden'; size();
    if (!pz) { var P = pizzas().filter(function (p) { return p.inStock; }); var first = P.find(function (p) { return p.id === 'marg'; }) || P[0]; if (first) setBase(first); else ui(); } else { ui(); kick(300); }
    try { (window.PR_EV || function () {})('build_open', ''); } catch (e) {}
  }
  function close() { if (root) root.style.display = 'none'; document.documentElement.style.overflow = ''; if (location.hash === '#build') history.replaceState(null, '', location.pathname + location.search); }
  window.PR_BUILD = open;
  function check() { if (location.hash === '#build') open(); }
  window.addEventListener('hashchange', check); if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', check); else check();
})();
