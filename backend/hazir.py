"""
Hazır cevaplar: sitedeki örnek sorular ElevenLabs ajanına gitmeden doğrudan veritabanından cevaplanır.

Böylece örnekler anında açılır, kredi harcamaz ve ajan kapalıyken de çalışır. Cevap metnindeki
her sayı o anda sorgudan hesaplanır. Yalnızca birebir tanınan sorular cevaplanır; benzeyen ama
farklı bir soruya yanlış sayı vermek yerine tanınan sorular önerilir.
"""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Callable

from . import tools

GECERLI = "durum != 'İptal Edildi'"
KALEM = """FROM siparis_kalemleri k
JOIN siparisler s ON s.siparis_id = k.siparis_id
JOIN urunler u ON u.urun_id = k.urun_id
JOIN kategoriler c ON c.kategori_id = u.kategori_id"""
TESLIM = "julianday(teslim_tarihi) - julianday(siparis_tarihi)"


# --- Türkçe sayı biçimleri ------------------------------------------------------
def sayi(v: float, basamak: int = 0) -> str:
    return f"{v:,.{basamak}f}".replace(",", "X").replace(".", ",").replace("X", ".")


def tl(v: float) -> str:
    if abs(v) >= 1e6:
        return f"{sayi(v / 1e6, 1)} milyon TL"
    return f"{sayi(v)} TL"


def yuzde(v: float) -> str:
    return f"%{sayi(abs(v), 1)}"


# --- Sorular --------------------------------------------------------------------
@dataclass(frozen=True)
class Hazir:
    id: str
    soru: str
    baslik: str
    cevap: Callable[[dict], str]          # {"r": satırlar, "t": toplam satırı, "trend": sonuç} -> metin
    sql: str = ""                         # grafiğe ve tabloya giden sorgu
    toplam_sql: str = ""                  # grafiğin üstündeki tek sayılık toplam
    trend: dict | None = None             # sql yerine analyze_trend çalıştırılır
    grafik: dict | None = None            # önerilen grafiği ezer
    devam: tuple[str, ...] = ()           # cevabın altında önerilen sorular
    es: tuple[str, ...] = ()              # aynı sorunun başka yazılışları


def _trend_cevap(v: dict) -> str:
    t, k = v["trend"], v["trend"]["en_belirgin_kirilim"]
    yon = "geriledi" if t["degisim_yuzde"] < 0 else "arttı"
    kyon = "geriledi" if k["fark"] < 0 else "arttı"
    return (f"Haziranda ürün cirosu mayısa göre {yuzde(t['degisim_yuzde'])} {yon}. "
            f"Genel gidişten en çok ayrılan kategori {k['grup']}: cirosu {yuzde(k['degisim_yuzde'])} {kyon}.")


def _elektronik_cevap(v: dict) -> str:
    ay = {r[0]: r for r in v["r"]}
    once, sonra = ay["2026-05"], ay["2026-06"]
    adet = (sonra[1] - once[1]) / once[1] * 100
    fiyat = (sonra[2] / sonra[1]) / (once[2] / once[1]) * 100 - 100
    return (f"Elektronikte satış adedi mayısta {sayi(once[1])}, haziranda {sayi(sonra[1])}: "
            f"{yuzde(adet)} {'düşüş' if adet < 0 else 'artış'}. Ürün başına ortalama gelir ise "
            f"{yuzde(fiyat)} {'azaldı' if fiyat < 0 else 'arttı'}. "
            "Veri düşüşün nerede olduğunu gösteriyor, ama stok ya da tedarik gibi dış nedenleri içermiyor.")


def _black_friday_cevap(v: dict) -> str:
    bf = [r[1] for r in v["r"] if "2025-11-24" <= r[0] <= "2025-11-30"]
    diger = [r[1] for r in v["r"] if r[0] < "2025-11-24"]
    a, b = sum(diger) / len(diger), sum(bf) / len(bf)
    return (f"Black Friday haftasında günde ortalama {sayi(b)} sipariş geldi. "
            f"Kasımın önceki günlerinde bu sayı {sayi(a)} idi; yani yaklaşık {sayi(b / a, 1)} kat.")


SORULAR = [
    Hazir(
        "gecen-ay-ciro", "Geçen ay ciro ne kadardı?", "Ekim 2026 cirosu, haftalık",
        lambda v: f"Verinin son ayı olan Ekim 2026'da ciro {tl(v['t'][0])} oldu. "
                  f"En yüksek hafta {tl(max(r[1] for r in v['r']))} ile öne çıktı.",
        sql=f"""SELECT MIN(siparis_tarihi) AS hafta_baslangic, ROUND(SUM(toplam_tutar_tl)) AS ciro_tl
FROM siparisler
WHERE {GECERLI} AND siparis_tarihi BETWEEN '2026-10-01' AND '2026-10-31'
GROUP BY strftime('%W', siparis_tarihi)
ORDER BY 1""",
        toplam_sql=f"SELECT ROUND(SUM(toplam_tutar_tl)) AS ciro_tl FROM siparisler WHERE {GECERLI} AND siparis_tarihi BETWEEN '2026-10-01' AND '2026-10-31'",
        grafik={"type": "bar"}, devam=("yil-kategori", "aylik-ciro", "sepet"),
        es=("Ekim 2026 cirosu ne kadar?", "Geçen ayın cirosu ne kadar?"),
    ),
    Hazir(
        "aylik-ciro", "Aylara göre ciro nasıl değişti?", "Aylık ciro",
        lambda v: f"Ciro {tools.ay_adi(v['r'][0][0])} ayında {tl(v['r'][0][1])}, {tools.ay_adi(v['r'][-1][0])} ayında {tl(v['r'][-1][1])}. "
                  + (lambda z: f"En yüksek ay {tl(z[1])} ile {tools.ay_adi(z[0])}.")(max(v["r"], key=lambda r: r[1])),
        sql=f"""SELECT substr(siparis_tarihi, 1, 7) AS ay, ROUND(SUM(toplam_tutar_tl)) AS ciro_tl
FROM siparisler
WHERE {GECERLI}
GROUP BY 1
ORDER BY 1""",
        devam=("black-friday", "haziran", "yil-kategori"),
    ),
    Hazir(
        "yil-kategori", "Bu yıl en çok ciro yapan kategori hangisi?", "2026 cirosu, kategoriye göre",
        lambda v: f"2026'da en çok ciro yapan kategori {v['r'][0][0]}: {tl(v['r'][0][1])}. "
                  f"İkinci sırada {tl(v['r'][1][1])} ile {v['r'][1][0]} var.",
        sql=f"""SELECT c.kategori_adi AS kategori, ROUND(SUM(k.tutar_tl)) AS ciro_tl
{KALEM}
WHERE s.{GECERLI} AND s.siparis_tarihi >= '2026-01-01'
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("kategori-aylik", "iade-kategori", "haziran"),
    ),
    Hazir(
        "kategori-aylik", "Bu yıl kategorilere göre aylık satışları göster", "2026 aylık ciro, kategoriye göre",
        lambda v: (lambda z: f"2026'nın en yüksek aylık cirosu {tl(z[2])} ile {tools.ay_adi(z[0])} ayında {z[1]} kategorisinde. "
                             "Grafiğin üstündeki listeden bir kategori seçip öne çıkarabilirsin.")(max(v["r"], key=lambda r: r[2])),
        sql=f"""SELECT substr(s.siparis_tarihi, 1, 7) AS ay, c.kategori_adi AS kategori, ROUND(SUM(k.tutar_tl)) AS ciro_tl
{KALEM}
WHERE s.{GECERLI} AND s.siparis_tarihi >= '2026-01-01'
GROUP BY 1, 2
ORDER BY 1, 2""",
        devam=("haziran-elektronik", "yil-kategori", "iade-kategori"),
    ),
    Hazir(
        "haziran", "Haziranda satışlar neden düştü?", "Ürün cirosu, Mayıs ve Haziran 2026",
        _trend_cevap,
        trend=dict(metric="ciro", donem_a_bas="2026-05-01", donem_a_bit="2026-05-31",
                   donem_b_bas="2026-06-01", donem_b_bit="2026-06-30", dimension="kategori"),
        devam=("haziran-elektronik", "kategori-aylik", "aylik-ciro"),
        es=("Haziran 2026'da satışlar neden düştü?",),
    ),
    Hazir(
        "haziran-elektronik", "Haziranda Elektronik satışları neden düştü?", "Elektronik satış adedi, 2026",
        _elektronik_cevap,
        sql=f"""SELECT substr(s.siparis_tarihi, 1, 7) AS ay, SUM(k.adet) AS satis_adedi, ROUND(SUM(k.tutar_tl)) AS ciro_tl
{KALEM}
WHERE s.{GECERLI} AND c.kategori_adi = 'Elektronik' AND s.siparis_tarihi >= '2026-01-01'
GROUP BY 1
ORDER BY 1""",
        devam=("haziran", "kategori-aylik", "yil-kategori"),
    ),
    Hazir(
        "sehir", "En çok sipariş hangi şehirden geliyor?", "Sipariş sayısı, şehre göre",
        lambda v: f"En çok sipariş veren şehir {v['r'][0][0]}: {sayi(v['r'][0][1])} sipariş, toplamın "
                  f"{yuzde(100 * v['r'][0][1] / sum(r[1] for r in v['r']))} kadarı. Ardından {v['r'][1][0]} ve {v['r'][2][0]} geliyor.",
        sql="""SELECT sehir, COUNT(*) AS siparis_sayisi
FROM siparisler
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("mart-gecikme", "sepet", "kargo"),
    ),
    Hazir(
        "sepet", "2026'da ortalama sepet tutarı ne kadar?", "Ortalama sepet, 2026 aylık",
        lambda v: f"2026'da ortalama sepet {tl(v['t'][0])}. Ocakta {tl(v['r'][0][1])} olan ortalama, ekimde {tl(v['r'][-1][1])}.",
        sql=f"""SELECT substr(siparis_tarihi, 1, 7) AS ay, ROUND(AVG(toplam_tutar_tl)) AS ortalama_sepet_tl
FROM siparisler
WHERE {GECERLI} AND siparis_tarihi >= '2026-01-01'
GROUP BY 1
ORDER BY 1""",
        toplam_sql=f"SELECT ROUND(AVG(toplam_tutar_tl)) AS ortalama_sepet_tl FROM siparisler WHERE {GECERLI} AND siparis_tarihi >= '2026-01-01'",
        devam=("odeme", "gecen-ay-ciro", "sehir"),
    ),
    Hazir(
        "odeme", "Siparişlerin yüzde kaçı kredi kartıyla ödeniyor?", "Ödeme türlerinin payı (%)",
        lambda v: (lambda p: f"Siparişlerin {yuzde(p['Kredi Kartı'])} kadarı kredi kartıyla ödeniyor. "
                             f"Banka kartının payı {yuzde(p['Banka Kartı'])}, kapıda ödemenin payı {yuzde(p['Kapıda Ödeme'])}.")({r[0]: r[1] for r in v["r"]}),
        sql="""SELECT odeme_turu, ROUND(100.0 * COUNT(*) / (SELECT COUNT(*) FROM siparisler), 1) AS pay_yuzde
FROM siparisler
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("sepet", "sehir", "gecen-ay-ciro"),
    ),
    Hazir(
        "teslim", "Ortalama teslim süresi kaç gün?", "Ortalama teslim süresi, aylık (gün)",
        lambda v: f"Siparişler ortalama {sayi(v['t'][0], 1)} günde teslim ediliyor. "
                  + (lambda z: f"En yavaş ay {sayi(z[1], 1)} günle {tools.ay_adi(z[0])}.")(max(v["r"], key=lambda r: r[1])),
        sql=f"""SELECT substr(siparis_tarihi, 1, 7) AS ay, ROUND(AVG({TESLIM}), 2) AS ortalama_gun
FROM siparisler
WHERE teslim_tarihi IS NOT NULL
GROUP BY 1
ORDER BY 1""",
        toplam_sql=f"SELECT ROUND(AVG({TESLIM}), 1) AS ortalama_gun FROM siparisler WHERE teslim_tarihi IS NOT NULL",
        devam=("mart-gecikme", "kargo", "iade-neden"),
    ),
    Hazir(
        "mart-gecikme", "Mart 2026'da teslimat en çok hangi şehirde gecikti?", "Ortalama teslim süresi, Mart 2026 (gün)",
        lambda v: f"Mart 2026'da en yavaş teslimat {v['r'][0][0]} şehrindeydi: ortalama {sayi(v['r'][0][1], 1)} gün. "
                  f"İkinci sıradaki {v['r'][1][0]} için bu süre {sayi(v['r'][1][1], 1)} gün.",
        sql=f"""SELECT sehir, ROUND(AVG({TESLIM}), 2) AS ortalama_gun, COUNT(*) AS siparis_sayisi
FROM siparisler
WHERE teslim_tarihi IS NOT NULL AND siparis_tarihi BETWEEN '2026-03-01' AND '2026-03-31'
GROUP BY 1
HAVING COUNT(*) >= 30
ORDER BY 2 DESC""",
        grafik={"type": "bar", "y": ["ortalama_gun"]}, devam=("teslim", "iade-neden", "kargo"),
        es=("Mart 2026'da hangi şehirde teslimat gecikti?",),
    ),
    Hazir(
        "kargo", "En çok hangi kargo firmasıyla gönderiyoruz?", "Sipariş sayısı, kargo firmasına göre",
        lambda v: f"En çok kullanılan firma {v['r'][0][0]}: {sayi(v['r'][0][1])} sipariş, toplamın "
                  f"{yuzde(100 * v['r'][0][1] / sum(r[1] for r in v['r']))} kadarı.",
        sql="""SELECT kargo_firmasi, COUNT(*) AS siparis_sayisi
FROM siparisler
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("teslim", "mart-gecikme", "sehir"),
    ),
    Hazir(
        "iade-orani", "Genel iade oranımız yüzde kaç?", "İade oranı, kategoriye göre (%)",
        lambda v: f"Satılan kalemlerin {yuzde(v['t'][0])} kadarı iade ediliyor. "
                  f"Oranın en yüksek olduğu kategori {yuzde(v['r'][0][1])} ile {v['r'][0][0]}.",
        sql=f"""SELECT c.kategori_adi AS kategori, ROUND(100.0 * COUNT(i.iade_id) / COUNT(k.kalem_id), 1) AS iade_orani_yuzde
{KALEM}
LEFT JOIN iadeler i ON i.kalem_id = k.kalem_id
WHERE s.{GECERLI}
GROUP BY 1
ORDER BY 2 DESC""",
        toplam_sql=f"""SELECT ROUND(100.0 * COUNT(i.iade_id) / COUNT(k.kalem_id), 1) AS iade_orani_yuzde
FROM siparis_kalemleri k JOIN siparisler s ON s.siparis_id = k.siparis_id LEFT JOIN iadeler i ON i.kalem_id = k.kalem_id
WHERE s.{GECERLI}""",
        devam=("iade-neden", "iade-kategori", "mart-gecikme"),
    ),
    Hazir(
        "iade-neden", "Müşteriler en çok hangi nedenle iade ediyor?", "İade nedenleri",
        lambda v: f"En sık iade nedeni “{v['r'][0][0]}”: {sayi(v['r'][0][1])} iade, toplamın "
                  f"{yuzde(100 * v['r'][0][1] / sum(r[1] for r in v['r']))} kadarı.",
        sql="""SELECT iade_nedeni, COUNT(*) AS iade_sayisi
FROM iadeler
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("iade-kategori", "iade-orani", "teslim"),
    ),
    Hazir(
        "iade-kategori", "Hangi kategoride iade oranı en yüksek?", "İade oranı, kategoriye göre (%)",
        lambda v: f"İade oranı en yüksek kategori {yuzde(v['r'][0][1])} ile {v['r'][0][0]}. "
                  f"En düşük oran {yuzde(v['r'][-1][1])} ile {v['r'][-1][0]} kategorisinde.",
        sql=f"""SELECT c.kategori_adi AS kategori, ROUND(100.0 * COUNT(i.iade_id) / COUNT(k.kalem_id), 1) AS iade_orani_yuzde
{KALEM}
LEFT JOIN iadeler i ON i.kalem_id = k.kalem_id
WHERE s.{GECERLI}
GROUP BY 1
ORDER BY 2 DESC""",
        devam=("iade-neden", "iade-orani", "yil-kategori"),
    ),
    Hazir(
        "black-friday", "Black Friday haftasında günlük sipariş kaç kat arttı?", "Kasım 2025, günlük sipariş",
        _black_friday_cevap,
        sql="""SELECT siparis_tarihi AS gun, COUNT(*) AS siparis_sayisi
FROM siparisler
WHERE siparis_tarihi BETWEEN '2025-11-01' AND '2025-11-30'
GROUP BY 1
ORDER BY 1""",
        devam=("aylik-ciro", "sepet", "haziran"),
    ),
]
_ID = {h.id: h for h in SORULAR}


# --- Eşleştirme -----------------------------------------------------------------
def sadelestir(s: str) -> str:
    s = unicodedata.normalize("NFC", s or "").replace("İ", "i").replace("I", "ı").lower()
    return " ".join(re.findall(r"[a-z0-9çğıöşüâîû]+", s))


_ESLESME = {sadelestir(m): h for h in SORULAR for m in (h.soru, *h.es)}
_DOLGU = {"ne", "en", "çok", "bu", "da", "de", "mi", "mı", "kaç", "kadar", "hangi", "nasıl", "ve", "ile", "göre", "bir"}


def oner(soru: str, n: int = 3) -> list[str]:
    """Soruyla ortak kelimesi en çok olan hazır sorular; ortak kelime yoksa ilk birkaçı."""
    kelimeler = set(sadelestir(soru).split()) - _DOLGU

    def puan(h: Hazir) -> int:
        hedef = set(sadelestir(f"{h.soru} {h.baslik}").split()) - _DOLGU
        # Türkçe ekler için kök benzerliği: "iadeler" ile "iade" aynı sayılsın
        return sum(any(k == g or (min(len(k), len(g)) >= 4 and k[:4] == g[:4]) for g in hedef) for k in kelimeler)

    return [h.soru for h in sorted(SORULAR, key=puan, reverse=True)[:n]]


def cevapla(db_path: Path, soru: str) -> dict:
    h = _ESLESME.get(sadelestir(soru))
    if h is None:
        return {"ok": False, "oneriler": oner(soru)}
    return _hesapla(str(db_path), tools.surum(db_path), h.id)


@lru_cache(maxsize=64)
def _hesapla(db_path: str, _surum: int, kimlik: str) -> dict:
    h, db = _ID[kimlik], Path(db_path)
    out = {"ok": True, "id": h.id, "soru": h.soru, "baslik": h.baslik, "devam": [_ID[d].soru for d in h.devam]}
    v: dict = {}
    if h.trend:
        out["trend"] = v["trend"] = tools.analyze_trend(db, **h.trend)
        sonuclar = [out["trend"]]
    else:
        out["sonuc"] = tools.run_query(db, h.sql)
        sonuclar = [out["sonuc"]]
        if h.toplam_sql:
            out["toplam"] = tools.run_query(db, h.toplam_sql)
            sonuclar.append(out["toplam"])
    for r in sonuclar:
        if not r["ok"]:
            # Önbelleğe hatalı cevap girmesin diye istisna: lru_cache yalnızca dönen değeri saklar
            raise tools.SQLGuardError(r["error"])
    if not h.trend:
        if h.grafik:
            out["sonuc"]["chart"] = {**out["sonuc"]["chart"], **h.grafik}
        v["r"] = out["sonuc"]["rows"]
        v["t"] = out["toplam"]["rows"][0] if h.toplam_sql else None
    out["cevap"] = h.cevap(v)
    return out
