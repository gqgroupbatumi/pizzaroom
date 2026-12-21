rows = {l.split('|')[0]: l.split('|') for l in open('/home/claude/menu/data.txt', encoding='utf8').read().strip().split('\n')}
HIT = {'pep', 'carb', 'five'}
HOT = {'diablo'}
SEC = {
    'classic': ('კლასიკური', 'Классические', 'Classic', ['pep', 'marg', 'chorizo', 'hawaii', 'pepgrill', 'diablo']),
    'meat': ('ხორციანი', 'Мясные', 'Meat', ['bbq', 'chbbq', 'burger']),
    'cream': ('თეთრი სოუსით', 'На белом соусе', 'Creamy', ['ranch', 'five', 'carb']),
    'sea': ('თევზით', 'С рыбой', 'Seafood', ['tuna', 'salmon']),
}


def card(id):
    _, p, img, ka, ru, en, dka, dru, den, _s = rows[id]
    b = ''
    if id in HIT:
        b += '<span class="bd hit">★ ჰიტი · ХИТ</span>'
    if id in HOT:
        b += '<span class="bd hot">ცხარე · ОСТРАЯ</span>'
    return f'''<div class="c"><div class="ph" style="background-image:url({img}-800.webp)">{b}</div>
<div class="t"><div class="ka nm">{ka}</div><div class="nm2">{ru} · {en}</div>
<div class="d ka">{dka}</div><div class="d">{dru}</div><div class="d en">{den}</div>
<div class="pr"><b>{p} ₾</b><span>Ø 33 cm</span></div></div></div>'''


def tile(big, small, sub):
    return f'<div class="c tile"><div><b>{big}</b><span class="ka">{small}</span><i>{sub}</i></div></div>'


def sec(k, extra=''):
    ka, ru, en, ids = SEC[k]
    return f'<div class="sh"><span class="ka">{ka}</span> · {ru} · {en}</div><div class="g">{"".join(card(i) for i in ids)}{extra}</div>'


CSS = '''*{margin:0;padding:0;box-sizing:border-box}
html{background:#1c120b}
body{width:1240px;height:1754px;overflow:hidden;font-family:Montserrat,'Noto Sans Georgian',sans-serif;color:#F3E9D6;
 background:linear-gradient(rgba(18,11,6,.60),rgba(18,11,6,.74)),url(wood.jpg) center/cover no-repeat;padding:46px 54px 40px;display:flex;flex-direction:column}
.ka{font-family:'Noto Sans Georgian','DejaVu Sans',sans-serif}
.hd{display:flex;align-items:center;gap:26px;margin-bottom:18px}.hd img{height:112px}
.hd h1{flex:1;font-size:50px;font-weight:900;letter-spacing:.5px}.hd h1 small{display:block;font-size:20px;font-weight:600;color:#FFC32B;letter-spacing:2px;margin-top:4px}
.hd .r{text-align:right;font-size:21px;font-weight:700;line-height:1.55}
.sh{display:flex;align-items:center;gap:16px;font-size:25px;font-weight:900;color:#FFC32B;text-transform:uppercase;letter-spacing:1px;margin:14px 0 10px}
.sh:after{content:'';flex:1;height:2px;background:linear-gradient(90deg,#FFC32B,transparent)}
.g{display:grid;grid-template-columns:1fr 1fr;gap:14px}
.c{display:flex;gap:16px;background:rgba(20,12,7,.66);border:1px solid rgba(255,195,43,.22);border-radius:22px;padding:12px;min-height:var(--ch,200px)}
.ph{width:var(--ph,176px);height:var(--ph,176px);border-radius:16px;background:center/118% no-repeat;flex:none;position:relative;box-shadow:0 8px 22px rgba(0,0,0,.5)}
.bd{position:absolute;left:8px;top:8px;font-size:13px;font-weight:900;padding:5px 10px;border-radius:20px;letter-spacing:.3px;white-space:nowrap}
.hit{background:#FFC32B;color:#2A1D13}.hot{background:#E2382B;color:#fff}
.t{flex:1;display:flex;flex-direction:column}.nm{font-size:var(--nf,23px);font-weight:800;color:#fff;line-height:1.2}
.nm2{font-size:17px;font-weight:700;color:#FFC32B;margin:3px 0 7px}
.d{font-size:var(--df,13.5px);line-height:1.36;color:#E8DCC6}.d.en{color:#B9AA92}
.pr{margin-top:auto;display:flex;align-items:baseline;gap:10px;padding-top:8px}.pr b{background:#FFC32B;color:#2A1D13;font-size:30px;font-weight:900;border-radius:30px;padding:3px 18px}
.pr span{font-size:14px;font-weight:700;color:#B9AA92}
.tile{align-items:center;justify-content:center;text-align:center;background:linear-gradient(135deg,rgba(255,195,43,.95),rgba(245,160,20,.95));color:#2A1D13;border:none}
.tile b{display:block;font-size:40px;font-weight:900;line-height:1.05}.tile span{display:block;font-size:19px;font-weight:800;margin-top:8px}.tile i{display:block;font-style:normal;font-size:17px;font-weight:700;margin-top:4px}
.ban{margin:4px 0 2px;display:flex;gap:12px}.ban div{flex:1;background:rgba(255,195,43,.12);border:1px solid rgba(255,195,43,.35);border-radius:16px;padding:11px 14px;font-size:16px;font-weight:700;text-align:center;line-height:1.35}
.ban b{display:block;color:#FFC32B;font-size:19px}
.sp{flex:1}
.qrc{flex-direction:column;align-items:center;justify-content:center;text-align:center;border:2px solid #FFC32B}.qrc img{width:230px;height:230px;background:#fff;border-radius:16px;padding:10px;margin-bottom:14px}.qrc b{display:block;font-size:26px;font-weight:900;color:#FFC32B;line-height:1.25}.qrc span{display:block;font-size:32px;font-weight:900;color:#fff;margin-top:8px}.qrc i{display:block;font-style:normal;font-size:16px;color:#E8DCC6;margin-top:6px}
.qr{margin-top:16px;display:flex;align-items:center;gap:26px;background:rgba(20,12,7,.7);border:2px solid #FFC32B;border-radius:22px;padding:18px 24px}.qr img{width:170px;height:170px;background:#fff;border-radius:14px;padding:8px}.qr b{display:block;font-size:30px;font-weight:900;color:#FFC32B;line-height:1.25}.qr span{display:block;font-size:34px;font-weight:900;color:#fff;margin-top:6px}.qr i{display:block;font-style:normal;font-size:16px;color:#E8DCC6;margin-top:6px}
.dp{width:var(--ph,176px);flex:none;display:flex;gap:6px}.dp div{flex:1;border-radius:16px;background:center/cover;box-shadow:0 8px 22px rgba(0,0,0,.5)}
.dl p{display:flex;justify-content:space-between;gap:8px;font-size:16px;font-weight:700;padding:7px 0;border-bottom:1px dashed rgba(255,195,43,.3)}.dl b{color:#FFC32B;white-space:nowrap}
.ft{background:#FFC32B;color:#2A1D13;border-radius:20px;padding:16px 24px;font-size:21px;font-weight:800;text-align:center;line-height:1.5;margin-top:16px}'''
HEAD = '''<div class="hd"><img src="logo-light.png"><h1><span class="ka">მენიუ</span> · Меню · Menu<small>ITALIAN PIZZA · BATUMI · SINCE 2017</small></h1><div class="r">+995 514 88 88 00<br>pizzaroom.ge<br>Batumi Mall, 2 этаж</div></div>'''
FOOT = '<div class="sp"></div><div class="ft"><span class="ka">მიტანა ბათუმში 5 ₾ · 50 ₾-დან უფასოდ</span><br>Доставка по Батуми 5 ₾ · бесплатно от 50 ₾ · ежедневно 11:00–23:00</div>'
BAN = '''<div class="ban"><div><b class="ka">🇮🇹 იტალიური პროდუქტები</b>Итальянские продукты · Italian</div><div><b>9,8 ★</b>в службах доставки · delivery apps</div><div><b>35–45 мин</b><span class="ka">მიტანა</span> · доставка · delivery</div></div>'''


def page(n, body, vars=''):
    open(f'/home/claude/menu/q{n}.html', 'w', encoding='utf8').write(
        f'<!DOCTYPE html><html><head><meta charset="utf-8"><style>{CSS} body{{{vars}}}</style></head><body>{HEAD}{body}{FOOT}</body></html>')


DRINKS = """<div class="c dr"><div class="dp"><div style="background-image:url(drink-cola-d2-600.webp)"></div><div style="background-image:url(drink-icetea_peach-d2-600.webp)"></div></div><div class="t"><div class="ka nm">სასმელები</div><div class="nm2">Напитки · Drinks</div>
<div class="dl"><p>Coca-Cola · Zero · Fanta · Sprite<b>3,70 ₾</b></p><p>Fuse Tea<b>4,20 ₾</b></p><p>Laimon Fresh<b>4,60 ₾</b></p><p>Квас «Лидский»<b>4,50 ₾</b></p><p>Вода · Бахмаро<b>2,40 ₾</b></p></div></div></div>"""
page(1, BAN + sec('classic') + sec('meat', tile('50 ₾+', 'მიტანა უფასოდ', 'бесплатная доставка · free delivery')))
QR = """<div class="qr"><img src="qr_site.png"><div><b class="ka">შეუკვეთეთ ონლაინ</b><b>Закажите онлайн · Order online</b><span>pizzaroom.ge</span><i>Наведите камеру телефона на QR-код · Scan with your phone camera</i></div></div>"""
QRC = """<div class="c qrc"><img src="qr_site.png"><b class="ka">შეუკვეთეთ ონლაინ</b><b>Закажите онлайн<br>Order online</b><span>pizzaroom.ge</span><i>Наведите камеру на QR-код</i></div>"""
page(2, '<div class="sh"><span class="ka">თეთრი სოუსით და თევზით</span> · Белый соус и рыба · Creamy &amp; seafood</div><div class="g">' + ''.join(card(i) for i in ['ranch','five','carb','tuna','salmon']) + QRC + '</div>', '--ch:420px;--ph:290px;--df:17px;--nf:28px')
CB = [('prem2-k5', '№1 Премиум', 'პრემიუმი', '5 сыров + С лососем + Coca-Cola + Fuse Tea', 69), ('fire-k4', '№2 Чили', 'ჩილი', 'Пепперони халапеньо + Чоризо + 2 Coca-Cola', 60),
      ('kids-k5', '№3 Детский', 'საბავშვო', 'Маргарита + Гавайская + Чоризо + Cappy ×2 + Fuse Tea', 90), ('sunday-k4', '№4 Семейный', 'საოჯახო', 'Маргарита + Карбонара + 5 сыров + 2 Coca-Cola + Fuse Tea', 93),
      ('meat2-k4', '№5 Мясной', 'ხორციანი', 'Барбекю с беконом + Пицца-бургер + Курица барбекю + 2 Coca-Cola + Fuse Tea', 95), ('evening-k4', '№6 Футбол', 'ფეხბურთი', 'Пепперони + Пепперони гриль + Цыплёнок ранч + 3 Coca-Cola', 88),
      ('party-classic-k4', '№7 Пати — 5 пицц', 'პარტი', '5 пицц + 4 Coca-Cola + Fuse Tea', 136), ('party-office-k4', '№8 Большая компания — 7 пицц', 'დიდი კომპანია', '7 пицц + 5 Coca-Cola + 2 Fuse Tea', 202)]
cc = ''.join(f'<div class="c"><div class="ph" style="background-image:url({f}-600.webp);background-size:cover"></div><div class="t"><div class="ka nm">{ka}</div><div class="nm2">Комбо {ru}</div><div class="d" style="font-size:18px;line-height:1.4">{d}</div><div class="pr"><b>{p} ₾</b></div></div></div>' for f, ru, ka, d, p in CB)
page(3, '<div class="sh"><span class="ka">კომბო</span> · Комбо · Combo</div><div class="g">' + cc + '</div>', '--ch:322px;--ph:290px;--nf:26px')
