/* Pizza Room — новогоднее оформление сайта.
   Включается само с 1 декабря по 14 января (по Батуми). Выключить: в админке «Настройки → Сайт → Новогоднее оформление».
   Лёгкое: снег на canvas (останавливается, когда вкладка скрыта; отключается при «уменьшить движение»), гирлянда и поздравление.
   Проверка в любой день: ?ny=1, выключить у себя: ?ny=0 */
(function () {
  try {
    var q = location.search, now = new Date(Date.now() + 4 * 3600e3), m = now.getUTCMonth() + 1, d = now.getUTCDate();
    var season = (m === 12) || (m === 1 && d <= 14);
    if (/[?&]ny=0/.test(q)) return; var force = /[?&]ny=1/.test(q);
    if (!season && !force) return;
    var go = function (off) { if (off && !force) return; start(); };
    fetch('/api/public/settings').then(function (r) { return r.json(); }).then(function (s) { go(s && s.season && s.season.ny === false); }).catch(function () { go(false); });
  } catch (e) {}

  function lang() { var p = location.pathname.split('/')[1]; return ['ka', 'ru', 'en'].indexOf(p) >= 0 ? p : (document.documentElement.lang || 'ka').slice(0, 2); }
  function start() {
    var T = { ka: ['🎄 გილოცავთ შობა-ახალ წელს!', 'Pizza Room გისურვებთ თბილ და გემრიელ 2027 წელს'],
      ru: ['🎄 С наступающим Новым годом!', 'Pizza Room желает вам тёплого и вкусного 2027 года'],
      en: ['🎄 Happy New Year!', 'Pizza Room wishes you a warm and tasty 2027'] };
    var css = document.createElement('style');
    css.textContent =
      '#ny-snow{position:fixed;inset:0;pointer-events:none;z-index:40}' +
      '.ny-gar{position:absolute;left:0;right:0;top:0;height:30px;z-index:3;pointer-events:none;overflow:hidden}' +
      '.ny-gar svg{position:absolute;top:0;left:0;width:100%;height:30px}' +
      '.ny-gar i{position:absolute;top:9px;width:9px;height:13px;border-radius:50% 50% 50% 50%/60% 60% 40% 40%;animation:nyTw 1.8s infinite ease-in-out}' +
      '.ny-gar i:before{content:"";position:absolute;top:-3px;left:2px;width:5px;height:4px;background:#5b5045;border-radius:1px}' +
      '@keyframes nyTw{0%,100%{opacity:1;filter:brightness(1.25) drop-shadow(0 0 6px currentColor)}50%{opacity:.45;filter:none}}' +
      '.ny-cap{position:absolute;left:-2px;right:-2px;top:-7px;height:22px;z-index:2;pointer-events:none}' +
      '.ny-card{position:absolute;left:14px;bottom:14px;z-index:3;max-width:70%;background:rgba(20,15,11,.72);backdrop-filter:blur(6px);-webkit-backdrop-filter:blur(6px);border:1px solid rgba(255,214,90,.45);border-radius:14px;padding:9px 13px;color:#fff;font-family:inherit;box-shadow:0 8px 24px rgba(0,0,0,.35)}' +
      '.ny-card b{display:block;color:#FFD65A;font-size:15px;line-height:1.25}.ny-card span{display:block;font-size:12px;opacity:.9;margin-top:2px}' +
      '@media(min-width:900px){.ny-card{left:22px;bottom:22px}.ny-card b{font-size:19px}.ny-card span{font-size:14px}}' +
      '@media(prefers-reduced-motion:reduce){.ny-gar i{animation:none}}';
    document.head.appendChild(css);
    css.textContent += '.ny-hdr{position:relative}.ny-hdr>.ny-gar{top:-6px;bottom:auto;z-index:30}' +
      '.ny-toast{position:fixed;left:50%;bottom:88px;transform:translateX(-50%) translateY(20px);opacity:0;transition:all .5s;z-index:60;max-width:min(92vw,420px);text-align:center;cursor:pointer}' +
      '.ny-toast.on{opacity:1;transform:translateX(-50%) translateY(0)}.ny-toast.ny-card{position:fixed;left:50%;bottom:88px}';
    function garland(el, w) {
      var C = ['#FF4D4D', '#FFD65A', '#4DD37A', '#4DB2FF', '#FF7AD9'], n = Math.max(8, Math.round((w || 360) / 34)), h = '';
      for (var i = 0; i < n; i++) { var x = (i + .5) * (100 / n); h += '<i style="left:calc(' + x + '% - 4px);color:' + C[i % 5] + ';background:' + C[i % 5] + ';animation-delay:' + ((i % 4) * .45) + 's;top:' + (9 + (i % 2) * 4) + 'px"></i>'; }
      var g = document.createElement('div'); g.className = 'ny-gar';
      g.innerHTML = '<svg viewBox="0 0 100 30" preserveAspectRatio="none"><path d="M0 6 Q' + (50 / n) + ' 16 ' + (100 / n) + ' 6' + Array.apply(null, Array(n - 1)).map(function (_, k) { return ' T' + ((k + 2) * 100 / n) + ' 6'; }).join('') + '" stroke="#5b5045" stroke-width=".5" fill="none"/></svg>' + h;
      el.appendChild(g); }
    function capOn(el) { var cap = document.createElement('div'); cap.className = 'ny-cap';
      cap.innerHTML = '<svg viewBox="0 0 400 22" preserveAspectRatio="none" width="100%" height="22"><path d="M0 0 H400 V9 Q392 15 380 9 Q366 20 352 10 Q338 16 324 9 Q310 19 296 10 Q282 17 268 9 Q254 20 240 10 Q226 16 212 9 Q198 19 184 10 Q170 17 156 9 Q142 20 128 10 Q114 16 100 9 Q86 19 74 10 Q60 17 46 9 Q34 20 22 10 Q10 16 0 8 Z" fill="#fff" opacity=".96"/></svg>';
      el.appendChild(cap); }
    // сайт перерисовывает страницу при переходах — раз в секунду досыпаем украшения туда, где их нет
    function decorate() {
      document.querySelectorAll('.pr-st-hero, .pr-hero-card').forEach(function (c) { if (c.querySelector(':scope>.ny-cap')) return; if (getComputedStyle(c).position === 'static') c.style.position = 'relative'; capOn(c); });
    }
    decorate(); setInterval(decorate, 1000);
    // ── Дед Мороз: выглядывает слева снизу (справа — кнопки WhatsApp и звонка), машет рукой; нажали — поздравление
    var SANTA = '<svg viewBox="0 0 140 170" xmlns="http://www.w3.org/2000/svg">' +
      '<g class="ny-arm"><path d="M104 118 Q128 96 124 70" stroke="#C8102E" stroke-width="15" fill="none" stroke-linecap="round"/><circle cx="124" cy="64" r="11" fill="#1F7A3A"/><rect x="113" y="72" width="22" height="7" rx="3.5" fill="#fff"/></g>' +
      '<path d="M18 170 Q22 120 70 112 Q118 120 122 170Z" fill="#C8102E"/><rect x="62" y="122" width="16" height="48" fill="#fff" opacity=".95"/>' +
      '<circle cx="70" cy="80" r="30" fill="#F6C9A8"/>' +
      '<path d="M36 84 Q34 132 70 140 Q106 132 104 84 Q96 104 70 100 Q44 104 36 84Z" fill="#fff"/>' +
      '<path d="M50 96 Q60 88 70 95 Q80 88 90 96 Q80 104 70 99 Q60 104 50 96Z" fill="#f2f2f2" stroke="#ddd" stroke-width=".8"/>' +
      '<circle cx="70" cy="89" r="5.5" fill="#E8907A"/><circle cx="58" cy="77" r="3.2" fill="#2B1A12"/><circle cx="82" cy="77" r="3.2" fill="#2B1A12"/><circle cx="59" cy="76" r="1" fill="#fff"/><circle cx="83" cy="76" r="1" fill="#fff"/>' +
      '<circle cx="50" cy="88" r="5" fill="#F4A0A0" opacity=".6"/><circle cx="90" cy="88" r="5" fill="#F4A0A0" opacity=".6"/>' +
      '<path d="M50 70 Q58 66 64 70 M76 70 Q82 66 90 70" stroke="#fff" stroke-width="4" stroke-linecap="round" fill="none"/>' +
      '<path d="M38 62 L64 22 Q92 4 118 34 L110 42 Q96 26 82 30 L104 62Z" fill="#C8102E"/><path d="M64 22 Q70 40 82 30" fill="#A00C24"/>' +
      '<rect x="32" y="56" width="78" height="16" rx="8" fill="#fff"/><circle cx="116" cy="42" r="10" fill="#fff"/></svg>';
    css.textContent += '.ny-santa{position:fixed;left:-8px;bottom:96px;z-index:45;width:62px;cursor:pointer;filter:drop-shadow(0 10px 16px rgba(0,0,0,.3));animation:nyPeek 8s ease-in-out infinite;-webkit-tap-highlight-color:transparent}' +
      '.ny-santa svg{width:100%;height:auto;display:block;transform:rotate(10deg)}.ny-arm{transform-origin:104px 118px;animation:nyWave 1.4s ease-in-out infinite}' +
      '@keyframes nyWave{0%,100%{transform:rotate(0)}50%{transform:rotate(16deg)}}@keyframes nyPeek{0%,100%{transform:translateX(-75%)}30%,60%{transform:translateX(0)}}' +
      '@media(min-width:900px){.ny-santa{width:100px;bottom:30px}}@media(min-width:821px) and (max-width:1500px){.ny-santa{width:60px;left:-14px;bottom:20px}}' +
      '.ny-hat{position:absolute;z-index:5;pointer-events:none;width:46px;transform:rotate(-18deg)}' +
      '.ny-bell{position:absolute;top:0;z-index:35;width:70px;pointer-events:none}.ny-bell svg{width:100%;height:auto}.ny-bell .sw{transform-origin:35px 0;animation:nyRing 3.2s ease-in-out infinite}.ny-bell.r .sw{animation-delay:-1.6s}.ny-bell.b2{width:46px;top:6px;z-index:34}.ny-bell.b2 .sw{animation-delay:-.8s;animation-duration:2.6s}.ny-bell.r.b2 .sw{animation-delay:-2.2s}' +
      '@keyframes nyRing{0%,100%{transform:rotate(-6deg)}50%{transform:rotate(6deg)}}@media(max-width:1300px){.ny-bell{width:30px;left:0!important;right:auto}.ny-bell.r{left:auto!important;right:0!important}}' +
      '.ny-card.red{background:linear-gradient(135deg,#C8102E,#8E0B20);border-color:#fff;border-width:2px}.ny-card.red b{color:#fff}' +
      '@media(prefers-reduced-motion:reduce){.ny-santa,.ny-arm,.ny-bell .sw{animation:none}}' +
      // телефон: украшения не закрывают меню, корзину и переключатель языка
      '@media(max-width:820px){.ny-bell{display:none}.ny-santa{left:auto;right:-16px;bottom:74px;width:44px;z-index:19}.ny-santa svg{transform:rotate(-8deg)}body:has(.pr-bar) .ny-santa{display:none}.ny-toast,.ny-toast.ny-card{bottom:auto;top:64px}}';
    var sw = document.createElement('div'); sw.className = 'ny-santa'; sw.setAttribute('aria-label', 'Ho-ho-ho'); sw.innerHTML = SANTA; document.body.appendChild(sw);
    // колокольчики по краям — только на широком компьютере, где по бокам есть пустое место
    var BELL = '<svg viewBox="0 0 70 190"><g class="sw"><line x1="35" y1="0" x2="35" y2="96" stroke="#C8102E" stroke-width="3"/><path d="M14 150 Q14 112 35 104 Q56 112 56 150 L62 158 H8Z" fill="#F2B632" stroke="#B07A10" stroke-width="2"/><circle cx="35" cy="162" r="6" fill="#B07A10"/>' +
      '<path d="M35 100 Q14 86 18 104 Q24 112 35 104 Q46 112 52 104 Q56 86 35 100Z" fill="#C8102E"/><circle cx="35" cy="102" r="5" fill="#8E0B20"/></g></svg>';
    // по два колокольчика с каждой стороны: большой у края и поменьше рядом, качаются вразнобой
    ['l', 'r'].forEach(function (k) { [0].forEach(function (n) { var b = document.createElement('div'); b.className = 'ny-bell ' + k + (n ? ' b2' : ''); b.innerHTML = BELL;
      b.style[k === 'l' ? 'left' : 'right'] = 'max(' + (4 + n * 40) + 'px, calc((100vw - 1180px) / 2 - ' + (96 - n * 40) + 'px))'; document.body.appendChild(b); }); });
    // колокольчики висят от верхнего края шапки сайта (под тестовой полосой) и прокручиваются вместе со страницей
    function bellsTop() { var hd = document.querySelector('header'); if (!hd) return; var t = hd.getBoundingClientRect().top + scrollY; document.querySelectorAll('.ny-bell').forEach(function (b) { b.style.top = t + 'px'; }); }
    bellsTop(); setInterval(bellsTop, 1000); addEventListener('resize', bellsTop);
    // красная шапка Деда Мороза на логотипе в шапке сайта
    var HAT = '<svg viewBox="0 0 60 44"><path d="M6 34 Q10 6 34 4 Q52 4 56 22 L46 26 Q42 14 34 14 Q20 16 18 34Z" fill="#C8102E"/><rect x="2" y="30" width="40" height="11" rx="5.5" fill="#fff"/><circle cx="54" cy="24" r="6" fill="#fff"/></svg>';
    function hatOn() { var hd = document.querySelector('header'); var lg = hd && hd.querySelector('img'); if (!lg || hd.querySelector('.ny-hat')) return; var r = lg.getBoundingClientRect(), hr = hd.getBoundingClientRect(); if (!r.width) return;
      var h = document.createElement('div'); h.className = 'ny-hat'; h.innerHTML = HAT; var hw = Math.max(26, r.width * 0.3); h.style.width = hw + 'px'; h.style.left = (r.left - hr.left + r.width * 0.5 - hw * 0.42) + 'px'; h.style.top = (r.top - hr.top - hw * 0.55) + 'px'; hd.appendChild(h); }
    hatOn(); setInterval(hatOn, 1000); addEventListener('resize', function () { var h = document.querySelector('.ny-hat'); if (h) h.remove(); hatOn(); });
    function greet() { var t = T[lang()] || T.ka, cd = document.createElement('div'); cd.className = 'ny-card ny-toast red';
      cd.innerHTML = '<b>' + t[0] + '</b><span>' + t[1] + '</span>'; cd.style.fontFamily = getComputedStyle(document.querySelector('header button, header a, h1') || document.body).fontFamily; document.body.appendChild(cd); cd.onclick = function () { cd.classList.remove('on'); };
      setTimeout(function () { cd.classList.add('on'); }, 50); setTimeout(function () { cd.classList.remove('on'); setTimeout(function () { cd.remove(); }, 600); }, 7000); }
    sw.onclick = function () { var o = document.querySelector('.ny-toast'); if (o) o.remove(); greet(); };
    try { if (!sessionStorage.getItem('ny_t')) { sessionStorage.setItem('ny_t', '1'); setTimeout(greet, 1500); } } catch (e) {}
    // снег
    if (window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var cv = document.createElement('canvas'); cv.id = 'ny-snow'; document.body.appendChild(cv);
    var ctx = cv.getContext('2d'), W, H, dpr = Math.min(2, window.devicePixelRatio || 1), F = [], run = true;
    function size() { W = innerWidth; H = innerHeight; cv.width = W * dpr; cv.height = H * dpr; cv.style.width = W + 'px'; cv.style.height = H + 'px'; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); }
    size(); addEventListener('resize', size);
    var N = W < 700 ? 22 : 70;
    for (var k = 0; k < N; k++) F.push({ x: Math.random() * W, y: Math.random() * H, r: 1 + Math.random() * 2.6, s: .35 + Math.random() * .9, a: Math.random() * 6.28, o: .5 + Math.random() * .45 });
    document.addEventListener('visibilitychange', function () { run = document.visibilityState === 'visible'; if (run) requestAnimationFrame(tick); });
    var last = 0;
    function tick(ts) {
      if (!run) return;
      if (ts - last > 30) { // ~30 кадров в секунду — экономим батарею телефона
        last = ts; ctx.clearRect(0, 0, W, H);
        for (var i = 0; i < F.length; i++) { var f = F[i]; f.y += f.s; f.a += .015; f.x += Math.sin(f.a) * .45;
          if (f.y > H + 5) { f.y = -5; f.x = Math.random() * W; }
          ctx.beginPath(); ctx.arc(f.x, f.y, f.r, 0, 6.283); ctx.fillStyle = 'rgba(255,255,255,' + f.o + ')'; ctx.shadowColor = 'rgba(160,190,220,.6)'; ctx.shadowBlur = 2; ctx.fill(); }
      }
      requestAnimationFrame(tick);
    }
    requestAnimationFrame(tick);
  }
})();
