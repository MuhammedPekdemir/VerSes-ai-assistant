// VerSes ön yüzü: ElevenLabs ajanına bağlanır, client tool çağrılarını FastAPI'ye iletir,
// sonuçları transkriptte ve sağ paneldeki grafik / tablo / SQL görünümlerinde gösterir.
// ElevenLabs istemcisi yalnızca oturum açılırken yüklenir: önce projedeki kopya, olmazsa CDN.
// Yüklenemese bile sayfanın geri kalanı (giriş grafiği, butonlar) çalışmaya devam eder.
const SDK_YOLLARI = ["./vendor/elevenlabs-client-1.28.0.js", "https://cdn.jsdelivr.net/npm/@elevenlabs/client@1.28.0/+esm"];
let sdk = null;
async function loadSdk() {
  if (sdk) return sdk;
  for (const yol of SDK_YOLLARI) {
    try { sdk = (await import(yol)).Conversation; if (sdk) return sdk; } catch (e) { console.warn("ElevenLabs istemcisi yüklenemedi:", yol, e); }
  }
  throw new Error("ElevenLabs istemcisi yüklenemedi. İnternet bağlantını kontrol et; sayfayı yenileyip tekrar dene.");
}

// Plotly 4,5 MB: giriş sayfasını yavaşlatmasın diye analiz ekranı açılınca yüklenir
let plotlyYukleme = null;
function loadPlotly() {
  if (window.Plotly) return Promise.resolve();
  return (plotlyYukleme ??= new Promise((ok, hata) => {
    const s = document.createElement("script");
    s.src = "vendor/plotly-2.35.2.min.js";
    s.onload = () => ok();
    s.onerror = () => { plotlyYukleme = null; s.remove(); hata(new Error("Grafik kütüphanesi yüklenemedi.")); };
    document.head.append(s);
  }));
}

const $ = (id) => document.getElementById(id);
const ui = {
  status: $("status"), mic: $("mic"), transcript: $("transcript"), chatBody: document.querySelector(".chat-body"),
  form: $("text-form"), input: $("text-input"),
  chart: $("chart"), table: $("table"), sqlView: $("sql"), chartTitle: $("chart-title"),
  sqlBox: $("sql-box"), sqlMeta: $("sql-meta"), copySql: $("copy-sql"),
  wave: document.querySelector(".mic .wave"),
  startVoice: $("start-voice"), startText: $("start-text"), home: $("home"),
  landing: $("landing"), chat: $("chat"), stage: $("stage"),
  panel: $("panel"), panelHome: $("panel-home"), panelEmpty: $("panel-empty"), panelBody: $("panel-body"),
  panelClose: $("panel-close"), history: $("history"), panelCount: $("panel-count"),
  prevResult: $("prev-result"), nextResult: $("next-result"), summary: $("summary"), cardQ: $("card-q"),
  newChat: $("new-chat"), csvBtn: $("dl-csv"), pngBtn: $("dl-png"),
  heroBars: $("hero-bars"), heroNote: $("hero-note"),
};

let conversation = null;
let voiceMode = false;
// Ajanın son araç sonucu: show_chart bunu çizer. Paneldeki görünüm ayrı tutulur (shown), böylece
// kullanıcı eski bir grafiği açtığında ajanın bir sonraki show_chart çağrısı yanlış veriyi çizmez.
let last = null;   // { columns, rows, chart, title?, sql, meta }
let shown = null;  // panelde açık olan sonuç
// Tek satırlık son sonuç (ör. "Ekim cirosu"). Ajan hemen ardından dökümü (haftalık ciro gibi) çizdirirse
// bu toplam, grafiğin üstünde büyük sayı olarak gösterilir; böylece tek sayılık cevapta da panel boş kalmaz.
let headline = null; // { columns, rows, at }
const HEADLINE_MS = 3 * 60 * 1000;
let schemaCache = null;  // giriş ekranı da şemayı okur (sayılar için); ajan aynısını alır

// LLM'e giden sonucu kısa tutmak için: grafik ve tablo tüm satırları kullanır, ajan ilk 100'ü görür
const LLM_ROW_LIMIT = 100;

// ---------------------------------------------------------------- biçimlendirme
const nf = new Intl.NumberFormat("tr-TR", { maximumFractionDigits: 2 });
const AYLAR_UZUN = ["Ocak", "Şubat", "Mart", "Nisan", "Mayıs", "Haziran", "Temmuz", "Ağustos", "Eylül", "Ekim", "Kasım", "Aralık"];
const longMonth = (v) => `${AYLAR_UZUN[+v.slice(5, 7) - 1]} ${v.slice(0, 4)}`;
// Cümle içinde okunur tutar: 12.255.096 → "12,3 milyon"
const spoken = (v) => (Math.abs(v) >= 1e6 ? `${nf.format(+(v / 1e6).toFixed(1))} milyon` : nf.format(Math.round(v)));
const AYLAR = ["Oca", "Şub", "Mar", "Nis", "May", "Haz", "Tem", "Ağu", "Eyl", "Eki", "Kas", "Ara"];
// Yıl, ay numarası ve kimlik kolonları sayı gibi görünür ama binlik ayraçla yazılmamalı (2025, "2.025" değil)
const RAW_COL = /(^|_)(yil|yıl|year|ay_no|id)$|_id$|^id_/i;
const MONEY_COL = /(_tl$|ciro|tutar|gelir|fiyat|sepet)/i;
const fmtCell = (v, col = "") => (typeof v === "number" ? (RAW_COL.test(col) ? String(v) : nf.format(v)) : v ?? "");
const esc = (v) => String(v).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const isMonth = (v) => typeof v === "string" && /^\d{4}-\d{2}$/.test(v);
const isDay = (v) => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v);
function dateLabel(v) {
  if (isMonth(v)) return `${AYLAR[+v.slice(5, 7) - 1]} ${v.slice(0, 4)}`;
  if (isDay(v)) return `${+v.slice(8, 10)} ${AYLAR[+v.slice(5, 7) - 1]} ${v.slice(0, 4)}`;
  return v;
}
// Tam ayları kısa yaz: 2026-04-01 – 2026-05-31 → "Nis–May 2026"; değilse gün gün
function periodLabel(a, b) {
  const [y1, m1, d1] = a.split("-").map(Number), [y2, m2, d2] = b.split("-").map(Number);
  const lastDay = new Date(Date.UTC(y2, m2, 0)).getUTCDate();
  if (d1 === 1 && d2 === lastDay) {
    if (y1 === y2 && m1 === m2) return `${AYLAR[m1 - 1]} ${y1}`;
    if (y1 === y2) return `${AYLAR[m1 - 1]}–${AYLAR[m2 - 1]} ${y1}`;
    return `${AYLAR[m1 - 1]} ${y1} – ${AYLAR[m2 - 1]} ${y2}`;
  }
  return `${dateLabel(a)} – ${dateLabel(b)}`;
}
const shortDate = (v) => (isMonth(v) ? `${AYLAR[+v.slice(5, 7) - 1]} ${v.slice(2, 4)}` : dateLabel(v));
// -12.33 → "−%12,33": Türkçede yüzde işareti sayıdan önce gelir
const pct = (v) => (v == null ? "hesaplanamadı" : `${v < 0 ? "−" : v > 0 ? "+" : ""}%${nf.format(Math.abs(v))}`);
// ciro_tl → "Ciro", ort_teslim_gun → "Ort teslim gun": KPI etiketinde ham kolon adı yerine
const TR_KELIME = { gun: "gün", siparis: "sipariş", musteri: "müşteri", sayisi: "sayısı", urun: "ürün", orani: "oranı", yuzde: "(%)", satis: "satış", iade: "iade", sehir: "şehir", odeme: "ödeme", turu: "türü", suresi: "süresi", yil: "yıl", baslangic: "başlangıcı", tutari: "tutarı" };
const prettyCol = (c) => {
  const t = String(c).replace(/_tl$/i, "").split("_").map((k) => TR_KELIME[k.toLowerCase()] || k).join(" ").trim();
  return t ? t.charAt(0).toLocaleUpperCase("tr") + t.slice(1) : String(c);
};
// Ajan SQL'i tek satır yazınca okunur olsun diye ana anahtar kelimelerden önce satır kır (tırnak içi hariç)
function prettySql(sql) {
  if (!sql || sql.includes("\n")) return sql;
  return sql.split(/('(?:[^']|'')*')/).map((part, i) => (i % 2 ? part : part.replace(
    /\s+(FROM|(?:LEFT |INNER |CROSS )?JOIN|WHERE|GROUP BY|HAVING|ORDER BY|LIMIT|UNION(?: ALL)?)\b/gi, "\n$1"))).join("");
}

// Büyük tutarları sesli cevaptaki gibi kısalt: 12.255.096 → "12,3 mn"
function compact(v) {
  const a = Math.abs(v);
  if (a >= 1e9) return `${nf.format(+(v / 1e9).toFixed(1))} mr`;
  if (a >= 1e6) return `${nf.format(+(v / 1e6).toFixed(1))} mn`;
  if (a >= 1e4) return `${nf.format(+(v / 1e3).toFixed(0))} bin`;
  return nf.format(v);
}

function setStatus(text, state = "idle") {
  ui.status.textContent = text;
  ui.status.dataset.state = state;
}

// ---------------------------------------------------------------- aşama göstergesi
// idle | listening | thinking | tool | speaking: yazı kutusunun üstündeki durum satırı ve mikrofon dalgası bunu izler.
// Her aşamada işi hangi ElevenLabs parçasının yaptığı da yazılır.
let stage = "idle";
const STAGE_TEXT = {
  listening: ["Dinliyorum", "ElevenLabs Scribe konuşmanı yazıya döküyor"],
  thinking: ["Düşünüyor", "ElevenLabs ajanı soruyu yorumluyor"],
  tool: ["Veriye bakıyor", "Ajan veritabanında sorgu çalıştırıyor"],
  speaking: ["Konuşuyor", "Eleven v4 Turbo · istersen araya girebilirsin"],
};
function idleText() {
  return ["Hazır", conversation ? "Yaz ya da sesli sohbet için mikrofona bas" : "Mikrofona bas ya da sorunu yaz"];
}
function setStage(s) {
  stage = s;
  if (waiting) armWaiting(); // ajandan ses geldi: zaman aşımını baştan say
  document.body.dataset.stage = s;
  const [b, t] = STAGE_TEXT[s] || idleText();
  ui.stage.innerHTML = `<b>${b}</b><span>${t}</span>`;
}

function scrollToEnd() {
  ui.chatBody.scrollTop = ui.chatBody.scrollHeight;
}

let lastQuestion = ""; // sonuç kartında hangi soruya cevap olduğunu göstermek için
let lastAi = null; // sözü kesilirse işaretlemek için son ajan mesajı
function addMsg(role, text) {
  ui.transcript.querySelector(".hint")?.remove();
  ui.newChat.hidden = false;
  if (role === "user") ui.transcript.querySelector(".suggests")?.remove();
  if (role === "user") {
    headline = null; // yeni soru: önceki sorunun toplamı yeni grafiğe karışmasın
    lastQuestion = String(text).trim();
  }
  const el = document.createElement("div");
  el.className = `msg ${role}`;
  // Ses modelinin duygu etiketlerini ([happy], [slow] gibi) ekranda gösterme
  el.textContent = role === "ai" ? String(text).replace(/\[[a-z ]{2,20}\]\s*/gi, "").trim() : text;
  ui.transcript.append(el);
  scrollToEnd();
  return el;
}

async function api(path, body) {
  try {
    const signal = AbortSignal.timeout?.(20000); // sunucu takılırsa ekran sonsuza dek beklemesin
    const res = await fetch(path, body === undefined ? { signal } : {
      signal, method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok) {
      // FastAPI doğrulama hataları (422) detail listesi döner; ajana okunur bir mesaj ver
      const detail = data?.detail;
      const msg = Array.isArray(detail) ? detail.map((d) => `${(d.loc || []).slice(1).join(".")}: ${d.msg}`).join("; ") : detail;
      return { ok: false, error: `Sunucu hatası (${res.status})${msg ? ": " + msg : ""}` };
    }
    return data ?? { ok: false, error: "Sunucudan geçersiz cevap geldi." };
  } catch (e) {
    return { ok: false, error: e?.name === "TimeoutError" ? "Sunucu 20 saniyede cevap vermedi." : `Sunucuya ulaşılamadı: ${e.message || e}` };
  }
}

// ---------------------------------------------------------------- araç sonuçlarını panele hazırlama
// Ajanın araçları ve hazır cevaplar aynı biçimi kullanır.
function queryResult(r) {
  const meta = `${nf.format(r.row_count)} satır${r.truncated ? " (sınırda kesildi)" : ""} · ${r.elapsed_ms} ms`;
  return { columns: r.columns, rows: r.rows, chart: r.chart, sql: prettySql(r.sql), meta };
}

const BOYUT_AD = { kategori: "Kategori", sehir: "Şehir", odeme_turu: "Ödeme türü", kargo_firmasi: "Kargo firması", marka: "Marka" };
function trendResult(r, dimension) {
  const boyut = r.en_belirgin_kirilim?.boyut;
  if (!boyut) return null;
  const a = periodLabel(r.donem_a.baslangic, r.donem_a.bitis);
  const b = periodLabel(r.donem_b.baslangic, r.donem_b.bitis);
  // Dönemler farklı uzunluktaysa (23 gün / 7 gün) toplamlar yanıltır: günlük ortalamaları karşılaştır
  const gunluk = r.gunluk_degisim_yuzde != null;
  const degisim = gunluk ? r.gunluk_degisim_yuzde : r.degisim_yuzde;
  const ek = gunluk ? ", günlük ort." : "";
  const once = `Önce (${a}${ek})`, sonra = `Sonra (${b}${ek})`;
  const yuvarla = (v) => Math.round(v * 100) / 100;
  const rows = (r.kirilimlar[boyut] || []).map((k) => {
    if (!gunluk) return [k.grup, k.donem_a, k.donem_b, k.degisim_yuzde];
    const x = k.donem_a / r.donem_a.gun_sayisi, y = k.donem_b / r.donem_b.gun_sayisi;
    return [k.grup, yuvarla(x), yuvarla(y), x ? yuvarla(((y - x) / x) * 100) : null];
  });
  const ad = BOYUT_AD[boyut] || boyut;
  return {
    columns: [ad, once, sonra, "Değişim %"],
    rows,
    chart: { type: "bar", x: ad, y: [once, sonra] },
    title: `${r.metrik_etiketi}: ${ad.toLocaleLowerCase("tr")} kırılımı`,
    sql: `-- analyze_trend aracı (sabit şablonlu SQL)\nmetrik : ${r.metrik}\nönce   : ${r.donem_a.baslangic} – ${r.donem_a.bitis}\nsonra  : ${r.donem_b.baslangic} – ${r.donem_b.bitis}\nboyut  : ${dimension || "hepsi"}`,
    meta: `Önce ${a} · Sonra ${b} · analyze_trend`,
    summary: { value: pct(degisim), dir: degisim < 0 ? "down" : degisim > 0 ? "up" : "", label: `${gunluk ? "günlük ortalama değişimi" : "genel değişim"} · ${a} → ${b}` },
  };
}

// ---------------------------------------------------------------- client tools
const clientTools = {
  async get_schema() {
    setStage("tool");
    // Şema oturum boyunca değişmez; ajan tekrar isterse sunucuya gitmeden aynısını ver
    if (!schemaCache) {
      const r = await api("/tools/get_schema");
      if (!r.ok) { addMsg("tool err", "Veritabanı şeması okunamadı"); return JSON.stringify(r); }
      schemaCache = r;
    }
    return JSON.stringify(schemaCache);
  },

  async run_query({ sql } = {}) {
    setStage("tool");
    // Sorgu ayrıntıları sohbeti kalabalıklaştırmasın: satır sayısı ve süre sonuç panelinde görünür
    const r = await api("/tools/run_query", { sql: sql ?? "" });
    if (!r.ok) {
      last = null; // ajan hatayı okuyup sorguyu düzeltir
      return JSON.stringify(r);
    }
    last = queryResult(r);
    if (r.rows.length === 1 && r.rows[0].some((v) => typeof v === "number")) {
      headline = { columns: r.columns, rows: r.rows, at: Date.now() };
    }
    const { chart, ...forLlm } = r;
    if (r.rows.length > LLM_ROW_LIMIT) {
      forLlm.rows = r.rows.slice(0, LLM_ROW_LIMIT);
      forLlm.note = `Ekranda ${r.rows.length} satırın tamamı var; burada ilk ${LLM_ROW_LIMIT} satır gösterildi.`;
    }
    forLlm.suggested_chart = chart?.type;
    return JSON.stringify(forLlm);
  },

  async analyze_trend(params = {}) {
    headline = null;
    setStage("tool");
    const r = await api("/tools/analyze_trend", params);
    if (!r.ok) {
      last = null;
      return JSON.stringify(r);
    }
    last = trendResult(r, params.dimension);
    return JSON.stringify(r);
  },

  show_chart({ title, chart_type = "auto", x, y } = {}) {
    if (!last) return "Gösterilecek sonuç yok. Önce run_query çağır.";
    const spec = { ...last.chart };
    if (chart_type && chart_type !== "auto") spec.type = chart_type;
    if (x && last.columns.includes(x)) spec.x = x;
    // Çok satırlı sonucu tek büyük sayı olarak göstermek yalnızca ilk satırı gösterir; öneriye dön
    if (spec.type === "kpi" && last.rows.length > 1) spec.type = last.chart.type === "kpi" ? "table" : last.chart.type;
    // Seri kolonu olan sonuçta (ay, kategori, ciro) çubuklar üst üste biner; çizgi kullan
    if (spec.type === "bar" && spec.series) spec.type = "line";
    if (y) {
      const ys = (Array.isArray(y) ? y : String(y).split(",")).map((s) => s.trim()).filter((c) => last.columns.includes(c));
      if (ys.length) spec.y = ys;
    }
    const snap = { data: last, spec, title: title || last.title || "Sonuç", q: lastQuestion };
    // Döküm grafiğinden hemen önce tek sayılık bir toplam sorgulandıysa onu grafiğin üstüne koy
    if (spec.type !== "kpi" && headline && headline.rows !== last.rows && Date.now() - headline.at < HEADLINE_MS) {
      snap.headline = headline;
    }
    headline = null;
    addResult(snap);
    return "Grafik ekranda açıldı.";
  },
};

// ---------------------------------------------------------------- sonuç kartları ve sağ panel
// Her show_chart sohbete bir kart ekler; tıklayınca o sonuç sağ panelde açılır.
const KIND = { kpi: "Sonuç hazır", line: "Grafik hazır", bar: "Grafik hazır", table: "Tablo hazır" };

// Kart üzerindeki küçük önizleme: verinin gerçek şekli (çizgi ya da çubuk), süs değil
function thumb(spec, data) {
  const { columns, rows } = data;
  if (spec.type === "kpi") {
    const i = columns.findIndex((_, j) => typeof rows[0]?.[j] === "number");
    return `<span class="k">${i >= 0 ? esc(compact(rows[0][i])) : "—"}</span>`;
  }
  const yi = columns.indexOf(spec.y?.[0]);
  if (spec.type === "table" || yi < 0) {
    return `<svg viewBox="0 0 52 32" aria-hidden="true">${[4, 12, 20, 28].map((y) =>
      `<line x1="0" x2="52" y1="${y}" y2="${y}" stroke="var(--rule-strong)" stroke-width="1.5"/>`).join("")}</svg>`;
  }
  // Seri kolonu varsa (uzun format) aynı x'leri topla
  let vals;
  if (spec.series && columns.includes(spec.series)) {
    const xi = columns.indexOf(spec.x), sums = new Map();
    for (const r of rows) sums.set(r[xi], (sums.get(r[xi]) || 0) + (+r[yi] || 0));
    vals = [...sums.values()];
  } else vals = rows.map((r) => +r[yi] || 0);
  vals = vals.slice(0, spec.type === "line" ? 60 : 14);
  const max = Math.max(...vals, 0) || 1, min = Math.min(...vals, 0);
  const sy = (v) => 31 - ((v - min) / (max - min || 1)) * 29;
  if (spec.type === "line") {
    const pts = vals.map((v, i) => `${(i / Math.max(vals.length - 1, 1)) * 52},${sy(v).toFixed(1)}`).join(" ");
    return `<svg viewBox="0 0 52 32" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="var(--accent)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/></svg>`;
  }
  const w = 52 / vals.length;
  return `<svg viewBox="0 0 52 32" aria-hidden="true">${vals.map((v, i) => {
    const h = Math.max(2, 31 - sy(Math.max(v, 0))); // küçük değerler nokta gibi kaybolmasın
    return `<rect x="${(i * w + w * 0.15).toFixed(1)}" y="${(31 - h).toFixed(1)}" width="${(w * 0.7).toFixed(1)}" height="${h.toFixed(1)}" rx="1" fill="var(--accent)"/>`;
  }).join("")}</svg>`;
}

// Geniş ekranda sonuç paneli sağda sabit durur; dar ekranda sohbetin içine, açılan kartın altına taşınır.
const results = [];
const narrow = matchMedia("(max-width: 980px)");

function addResult(snap) {
  snap.n = results.length + 1;
  results.push(snap);

  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "result-btn";
  btn.innerHTML = `<span class="thumb">${thumb(snap.spec, snap.data)}</span>
    <span class="txt"><b>${KIND[snap.spec.type] || KIND.bar}</b><small></small></span><span class="go">Göster →</span>`;
  btn.querySelector("small").textContent = snap.title;
  btn.addEventListener("click", () => openResult(snap));
  snap.btn = btn;
  ui.transcript.append(btn);

  // En yeni sonuç kendiliğinden açılır: ekran boş kalmasın
  openResult(snap, { auto: true });
  scrollToEnd();
}

function placePanel() {
  if (narrow.matches && shown) {
    if (ui.panel.previousElementSibling !== shown.btn) shown.btn.after(ui.panel);
  } else if (ui.panel.parentElement !== ui.panelHome) {
    ui.panelHome.append(ui.panel);
  }
}

function openResult(snap, { auto = false } = {}) {
  shown = snap;
  for (const r of results) r.btn.classList.toggle("active", r === snap);
  placePanel();
  ui.panelEmpty.hidden = true;
  ui.panelBody.hidden = false;
  ui.chartTitle.textContent = snap.title;
  ui.panelCount.textContent = results.length > 1 ? `Sonuç ${snap.n} / ${results.length}` : "Sonuç";
  ui.history.hidden = results.length < 2;
  ui.prevResult.disabled = snap.n <= 1;
  ui.nextResult.disabled = snap.n >= results.length;
  ui.cardQ.hidden = !snap.q;
  ui.cardQ.textContent = snap.q ? `“${snap.q}”` : "";
  ui.cardQ.title = snap.q || "";
  const sum = snap.data.summary;
  ui.summary.hidden = !sum;
  ui.summary.innerHTML = sum ? `<strong class="${sum.dir}">${esc(sum.value)}</strong><span>${esc(sum.label)}</span>` : "";
  ui.sqlMeta.textContent = snap.data.meta || "";
  ui.sqlBox.firstElementChild.textContent = snap.data.sql || "";
  renderTable(snap.data);
  setView("chart");
  clearChart();
  // Panel yerleşip boyut alınca çiz ki Plotly doğru genişliği kullansın
  requestAnimationFrame(drawShown);
  if (!auto) {
    ui.chartTitle.focus({ preventScroll: true });
    if (narrow.matches) ui.panel.scrollIntoView({ block: "nearest", behavior: "smooth" });
  }
}

async function drawShown() {
  const snap = shown;
  if (!snap) return;
  if (!window.Plotly && snap.spec.type !== "kpi" && snap.spec.type !== "table") {
    ui.chart.innerHTML = `<p class="chart-wait">Grafik hazırlanıyor…</p>`;
    try { await loadPlotly(); } catch (e) { console.error(e); }
    if (shown !== snap) return; // bu arada başka bir sonuç açıldı
  }
  try { renderChart(snap.spec, snap.data, snap.headline); } catch (e) { console.error(e); setView("table"); }
  ui.pngBtn.hidden = !ui.chart.querySelector(".js-plotly-plot");
}

// Plotly pencere boyutu dinleyicisi bırakır; eski grafiği düzgün kapat ki sonuçlar biriktikçe sayfa ağırlaşmasın
function clearChart() {
  const eski = ui.chart.querySelector(".js-plotly-plot");
  if (eski && window.Plotly) Plotly.purge(eski);
  ui.chart.innerHTML = "";
}

// Yalnızca dar ekranda: sohbetin içindeki paneli kapat
function closePanel() {
  if (!narrow.matches || !shown) return;
  const btn = shown.btn;
  shown = null;
  for (const r of results) r.btn.classList.remove("active");
  ui.panelHome.append(ui.panel);
  if (btn?.isConnected) btn.focus({ preventScroll: true });
}
ui.panelClose.addEventListener("click", closePanel);
ui.prevResult.addEventListener("click", () => shown && results[shown.n - 2] && openResult(results[shown.n - 2]));
ui.nextResult.addEventListener("click", () => shown && results[shown.n] && openResult(results[shown.n]));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") closePanel(); });
narrow.addEventListener("change", () => {
  if (narrow.matches) { placePanel(); return; }
  // Genişe dönünce panel sağa geri gelir; kapatılmışsa son sonucu yeniden aç
  const snap = shown || results[results.length - 1];
  if (snap) openResult(snap, { auto: true }); else placePanel();
});

ui.copySql.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(ui.sqlBox.textContent);
    ui.copySql.textContent = "Kopyalandı";
  } catch {
    ui.copySql.textContent = "Kopyalanamadı";
  }
  setTimeout(() => { ui.copySql.textContent = "Sorguyu kopyala"; }, 1500);
});

// ---------------------------------------------------------------- indirme
function download(blob, ad) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = ad;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const fileName = (title, uzanti) => `verses-${title.toLocaleLowerCase("tr").replace(/[^a-z0-9çğıöşü]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "sonuc"}.${uzanti}`;

// Türkçe Excel'in doğrudan açabildiği biçim: noktalı virgül ayraç, ondalık virgül, BOM
function toCsv({ columns, rows }) {
  const hucre = (v) => {
    if (v == null) return "";
    if (typeof v === "number") return String(v).replace(".", ",");
    const s = /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v); // formül gibi başlayan metin Excel'de çalışmasın
    return /[";\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return "\ufeff" + [columns, ...rows].map((r) => r.map(hucre).join(";")).join("\r\n");
}
ui.csvBtn.addEventListener("click", () => {
  if (shown) download(new Blob([toCsv(shown.data)], { type: "text/csv;charset=utf-8" }), fileName(shown.title, "csv"));
});
ui.pngBtn.addEventListener("click", async () => {
  const plot = ui.chart.querySelector(".js-plotly-plot"), snap = shown;
  if (!plot || !snap) return;
  try {
    const url = await Plotly.toImage({
      data: plot.data,
      layout: {
        ...plot.layout, paper_bgcolor: cssVar("--surface"), margin: { t: 80, r: 32, b: 40, l: 32 },
        title: { text: esc(snap.title), x: 0.03, xanchor: "left", font: { size: 20, color: cssVar("--ink") } },
        showlegend: plot.data.length > 1, legend: { orientation: "h", y: -0.15 },
      },
    }, { format: "png", width: 1200, height: 675, scale: 2 });
    download(await (await fetch(url)).blob(), fileName(snap.title, "png"));
  } catch (e) { console.error(e); addMsg("tool err", "Grafik indirilemedi."); }
});

// ---------------------------------------------------------------- ekranlar
let landingY = 0; // girişe dönünce kullanıcı kaldığı yerden devam etsin
function showScreen(name) {
  if (name === "chat" && !ui.landing.hidden) landingY = window.scrollY;
  document.body.dataset.screen = name;
  ui.landing.hidden = name !== "landing";
  ui.chat.hidden = name !== "chat";
  window.scrollTo({ top: name === "landing" ? landingY : 0, behavior: "instant" });
  if (name === "chat") loadPlotly().catch(() => {}); // ilk grafik beklemesin
}

// Tarayıcının geri tuşu siteden çıkmak yerine girişe döndürür
const CHAT_HASH = "#sohbet";
function openChat() {
  if (!ui.chat.hidden) return;
  window.history.pushState({ chat: true }, "", CHAT_HASH);
  showScreen("chat");
}
async function leaveChat() {
  showScreen("landing");
  await endConversation();
  setVoiceUi(false);
  setStatus("Bağlı değil");
}
window.addEventListener("popstate", () => {
  const chat = location.hash === CHAT_HASH;
  if (chat === !ui.chat.hidden) return; // sayfa içi bağlantı (#ornekler)
  if (chat) showScreen("chat"); else leaveChat();
});

// ---------------------------------------------------------------- görselleştirme
const cssVar = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

// Grafiğin üstündeki toplam: tek satırlık sonucun sayı kolonları (ör. "10.009.483,95 TL · Ciro")
function headlineHtml(h) {
  const nums = h.columns.map((c, i) => [c, h.rows[0][i]]).filter(([, v]) => typeof v === "number");
  return `<div class="chart-head">${nums.map(([c, v]) =>
    `<div class="big"><strong>${esc(fmtCell(v, c))}${MONEY_COL.test(c) ? "<small>TL</small>" : ""}</strong><span>${esc(prettyCol(c))}</span></div>`).join("")}</div>`;
}

function renderChart(spec, data, head = null) {
  const { columns, rows } = data;
  const col = (name) => columns.indexOf(name);
  clearChart();
  if (!rows.length) { ui.chart.innerHTML = `<div class="kpi"><div class="big"><span>Bu sorgu sonuç döndürmedi.</span></div></div>`; return; }

  if (spec.type === "kpi") {
    const ys = spec.y?.length ? spec.y : columns.filter((_, i) => typeof rows[0]?.[i] === "number");
    // 1 satırlık sonuçtaki metin kolonları (ör. en çok satan şehir) sayının bağlamıdır; atma
    const ctx = columns.map((c, i) => [c, rows[0][i]]).filter(([c, v]) => !ys.includes(c) && v != null && typeof v !== "number");
    ui.chart.innerHTML = `<div class="kpi">
      ${ctx.length ? `<p class="ctx">${ctx.map(([c, v]) => `${esc(prettyCol(c))}: <b>${esc(dateLabel(v))}</b>`).join(" · ")}</p>` : ""}
      ${ys.map((c) => {
        const v = rows[0][col(c)];
        return `<div class="big"><strong>${esc(fmtCell(v, c))}${MONEY_COL.test(c) && typeof v === "number" ? "<small>TL</small>" : ""}</strong><span>${esc(prettyCol(c))}</span></div>`;
      }).join("")}</div>`;
    return;
  }
  // x verilmemişse ilk metin kolonunu kullan (ör. ajan kpi önerisini "bar" ile ezdiyse)
  if (!spec.x || col(spec.x) < 0) spec = { ...spec, x: columns.find((_, i) => typeof rows[0][i] !== "number") };
  if (spec.type === "table" || !spec.x || !spec.y?.length || !window.Plotly) { setView("table"); return; }

  // Plotly kendi kutusuna çizer; üstte toplam ve renk anahtarı varsa onlar üstte durur.
  ui.chart.innerHTML = `${head ? headlineHtml(head) : ""}<div class="legend-slot"></div><div class="plot"></div>`;
  const plotEl = ui.chart.querySelector(".plot");
  const slot = ui.chart.querySelector(".legend-slot");

  // Renk dili giriş sayfasındaki grafikle aynı: veri gri, öne çıkan tek şey mavi.
  const accent = cssVar("--accent"), gray = cssVar("--bar"), surface = cssVar("--surface");
  const xs = rows.map((r) => r[col(spec.x)]);
  const timeAxis = xs.every((v) => isMonth(v) || isDay(v));
  // Çok noktalı zaman ekseninde kısa etiket (Oca 26), az noktada tam (Oca 2026)
  const cokNokta = new Set(xs).size > 8, tekYil = new Set(xs.map((v) => String(v).slice(0, 4))).size === 1;
  const xLabel = (v) => (!timeAxis ? v : !cokNokta ? dateLabel(v)
    : isDay(v) && tekYil ? dateLabel(v).slice(0, -5) : shortDate(v)); // aynı yılın günleri: "24 Kas"
  // Uzun kategori adları ya da çok sayıda kategori: yatay çubuk daha okunur
  const horizontal = spec.type === "bar" && !timeAxis &&
    (xs.length > 8 || xs.some((v) => String(v).length > 12));

  // Değer biçimi verinin büyüklüğüne göre: 12M gibi kısaltma yalnızca büyük sayılarda.
  // "~s" küçük değerleri "50m" (mili) yazar; oranlarda (0,05) ve günlerde (2,3) ondalık göster.
  const allVals = spec.y.flatMap((c) => rows.map((r) => Math.abs(+r[col(c)] || 0)));
  const maxVal = Math.max(0, ...allVals);
  const valFmt = maxVal >= 1e4 ? ",.0f" : maxVal >= 10 ? ",.1~f" : ",.3~f";
  const tickFmt = maxVal >= 1e4 ? "~s" : maxVal >= 10 ? ",.0f" : ",.2~f";
  let traces, onLegend = null;
  if (spec.type === "line" && spec.series && col(spec.series) >= 0) {
    // Uzun formatı (ay, kategori, değer) her kategori için ayrı çizgiye çevir
    const groups = new Map();
    for (const r of rows) {
      const g = r[col(spec.series)];
      if (!groups.has(g)) groups.set(g, { x: [], y: [] });
      groups.get(g).x.push(xLabel(r[col(spec.x)]));
      groups.get(g).y.push(r[col(spec.y[0])]);
    }
    const names = [...groups.keys()].map(String);
    // Varsayılan vurgu: toplamı en büyük seri. Diğerleri geride gri durur; listeden başka seri seçilebilir.
    const totals = [...groups.values()].map((d) => d.y.reduce((t, v) => t + (+v || 0), 0));
    let pick = totals.indexOf(Math.max(...totals));
    const style = (i) => (i === pick
      ? { color: accent, width: 3 }
      : { color: gray, width: 1.4 });
    traces = [...groups].map(([name, d], i) => ({
      ...d, name: String(name), type: "scatter", mode: "lines",
      line: style(i), opacity: i === pick ? 1 : 0.45,
      hovertemplate: `%{y:${valFmt}}<extra>%{fullData.name}</extra>`,
    }));
    // Vurgulu seri en üstte çizilsin
    traces.push(traces.splice(pick, 1)[0]);
    const order = traces.map((t) => t.name);
    slot.innerHTML = `<div class="legend" role="group" aria-label="Vurgulanacak seri">${names.map((n, i) =>
      `<button type="button" data-i="${i}" aria-pressed="${i === pick}">${esc(n)}</button>`).join("")}</div>`;
    onLegend = (i) => {
      pick = i;
      const idx = names.map((n) => order.indexOf(n));
      Plotly.restyle(plotEl, {
        "line.color": names.map((_, j) => style(j).color),
        "line.width": names.map((_, j) => style(j).width),
        opacity: names.map((_, j) => (j === pick ? 1 : 0.45)),
      }, idx);
      Plotly.moveTraces(plotEl, order.indexOf(names[pick]));
      order.push(order.splice(order.indexOf(names[pick]), 1)[0]);
      slot.querySelectorAll("button").forEach((b) => b.setAttribute("aria-pressed", String(+b.dataset.i === pick)));
    };
    slot.querySelectorAll("button").forEach((b) => b.addEventListener("click", () => onLegend(+b.dataset.i)));
  } else {
    const many = rows.length > 24;
    const multi = spec.y.length > 1;
    // Tek seri: en büyük değer mavi, gerisi gri. Çok seri (ör. önce / sonra): son seri mavi, öncekiler gri tonlarda.
    traces = spec.y.map((c, i) => {
      const vals = rows.map((r) => r[col(c)]);
      const isHi = !multi || i === spec.y.length - 1;
      const tone = multi ? (isHi ? accent : gray) : accent;
      const t = {
        name: c,
        type: spec.type === "line" ? "scatter" : "bar",
        hovertemplate: `%{${horizontal ? "x" : "y"}:${valFmt}}<extra>${esc(c)}</extra>`,
      };
      if (spec.type === "line") {
        t.mode = many ? "lines" : "lines+markers";
        t.line = { color: tone, width: isHi ? 2.5 : 1.6 };
        t.marker = { color: tone, size: 7, line: { color: surface, width: 2 } };
        if (!multi) { t.fill = "tozeroy"; t.fillcolor = cssVar("--accent-soft"); }
      } else if (!multi) {
        const max = Math.max(...vals.map((v) => +v || 0));
        t.marker = { color: vals.map((v) => (+v === max ? accent : gray)) };
      } else {
        t.marker = { color: tone, opacity: isHi ? 1 : 0.55 };
      }
      if (horizontal) { t.orientation = "h"; t.x = vals; t.y = xs.map(xLabel); }
      else { t.x = xs.map(xLabel); t.y = vals; }
      return t;
    });
    if (multi) {
      slot.innerHTML = `<div class="key">${spec.y.map((c, i) =>
        `<span><i class="${i === spec.y.length - 1 ? "hi" : ""}" style="${i === spec.y.length - 1 ? "" : "opacity:.55"}"></i>${esc(c)}</span>`).join("")}</div>`;
    }
  }

  const ink2 = cssVar("--ink-2"), rule = cssVar("--rule"), ink = cssVar("--ink");
  const valueAxis = { gridcolor: rule, zerolinecolor: cssVar("--rule-strong"), tickformat: tickFmt, automargin: true, tickfont: { family: cssVar("--mono"), size: 11, color: cssVar("--muted") } };
  const catAxis = { type: "category", automargin: true, showgrid: false, linecolor: cssVar("--rule-strong"), tickfont: { size: 12, color: ink2 } };
  Plotly.newPlot(plotEl, traces, {
    margin: { t: 8, r: 8, b: 8, l: 8 },
    paper_bgcolor: "rgba(0,0,0,0)", plot_bgcolor: "rgba(0,0,0,0)",
    font: { color: ink2, family: cssVar("--sans"), size: 12 },
    xaxis: horizontal ? valueAxis : { ...catAxis, nticks: 12 },
    yaxis: horizontal ? { ...catAxis, autorange: "reversed" } : valueAxis,
    separators: ",.",
    barmode: "group", bargap: 0.3, bargroupgap: 0.08, barcornerradius: 3,
    hovermode: spec.type === "line" ? "x unified" : "closest",
    hoverlabel: { bgcolor: ink, bordercolor: ink, font: { color: cssVar("--bg"), family: cssVar("--sans") } },
    showlegend: false,
  }, { responsive: true, displayModeBar: false });
}

function renderTable(data) {
  const { columns, rows } = data;
  const numeric = columns.map((_, i) => rows.some((r) => typeof r[i] === "number"));
  const head = columns.map((c, i) => `<th class="${numeric[i] ? "num" : ""}">${esc(c)}</th>`).join("");
  const body = rows.slice(0, 500).map((r) =>
    `<tr>${r.map((v, i) => `<td class="${typeof v === "number" ? "num" : ""}">${esc(fmtCell(v, columns[i]))}</td>`).join("")}</tr>`).join("");
  ui.table.innerHTML = rows.length
    ? `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`
    : `<p style="padding:16px" class="muted">Sorgu sonuç döndürmedi.</p>`;
}

function setView(v) {
  ui.chart.hidden = v !== "chart";
  ui.table.hidden = v !== "table";
  ui.sqlView.hidden = v !== "sql";
  document.querySelectorAll(".tab").forEach((t) => {
    t.setAttribute("aria-selected", String(t.dataset.view === v));
    t.tabIndex = t.dataset.view === v ? 0 : -1;
  });
  if (v === "chart" && window.Plotly && ui.chart.querySelector(".js-plotly-plot")) Plotly.Plots.resize(ui.chart.querySelector(".js-plotly-plot"));
}
document.querySelectorAll(".tab").forEach((t) => t.addEventListener("click", () => setView(t.dataset.view)));
// Sekmeler arasında ok tuşlarıyla gezinme
document.querySelector(".seg").addEventListener("keydown", (e) => {
  const yon = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (!yon) return;
  const tabs = [...document.querySelectorAll(".tab")];
  const t = tabs[(tabs.indexOf(document.activeElement) + yon + tabs.length) % tabs.length];
  setView(t.dataset.view);
  t.focus();
});
setView("chart");

// ---------------------------------------------------------------- oturum
let starting = null;
function start(textOnly) {
  starting ??= openSession(textOnly).finally(() => { starting = null; });
  return starting;
}

function errText(m) {
  if (m == null) return "bilinmeyen hata";
  if (typeof m === "string") return m;
  return m.message || m.reason || JSON.stringify(m);
}

// Her oturum bir numara alır. endConversation numarayı artırır; böylece kapatılmış (ya da hâlâ
// bağlanmakta olan) eski oturumun geç gelen olayları ekrandaki durumu bozamaz.
let sessionGen = 0;
class SessionCancelled extends Error {}

// Yazılıdan sesliye geçişte ajan önceki konuşmayı bilsin diye kısa geçmiş tutulur
const history = []; // { who: "user" | "ai", text }
function remember(who, text) {
  history.push({ who, text: String(text).slice(0, 400) });
  if (history.length > 12) history.shift();
}

// Ajandan cevap beklenen yazılı soru. Oturum koparsa ya da cevap gecikirse kullanıcı sessizce bekletilmez.
let waiting = null; // { text, at, timer }
const WAIT_MS = 45000;
function armWaiting() {
  clearTimeout(waiting.timer);
  waiting.timer = setTimeout(() => {
    const soru = waiting?.text;
    clearWaiting();
    setStage(voiceMode ? "listening" : "idle");
    agentNotice("Cevap beklenenden uzun sürdü.", soru);
  }, WAIT_MS);
}
function clearWaiting() {
  if (waiting) clearTimeout(waiting.timer);
  waiting = null;
}

const KOTA = /quota|credit|payment|insufficient/i;
function agentReason(m) {
  const t = errText(m);
  return KOTA.test(t) ? "ElevenLabs kullanım hakkı dolmuş görünüyor." : `Ajana ulaşılamadı: ${t}`;
}

// Ajan cevap veremediğinde: ne olduğunu söyle, tekrar deneme ve ajansız çalışan sorular sun
async function agentNotice(text, soru = "") {
  const gen = chatGen;
  addMsg("tool err", text);
  const r = await api("/api/hazir", { soru });
  if (gen !== chatGen) return;
  addSuggestions(r.oneriler || (r.ok ? [r.soru] : []), "Bu sorular ajan olmadan da çalışır", soru);
}

async function openSession(textOnly) {
  const gen = sessionGen;
  const mine = () => gen === sessionGen;
  setStatus("Bağlanıyor…");
  const [s, Conversation] = await Promise.all([api("/api/session"), loadSdk()]);
  if (!mine()) throw new SessionCancelled();
  if (!s.ok) throw new Error(s.error);
  const auth = s.signed_url ? { signedUrl: s.signed_url } : { agentId: s.agent_id };
  const gecmis = history.slice(); // bu oturumdan önceki konuşma
  let conv, kopus = null, sonHata = "", ilkMesaj = true;
  try {
    conv = await Conversation.startSession({
    ...auth,
    textOnly,
    clientTools,
    onConnect: () => {
      if (!mine()) return;
      setStatus(textOnly ? "Bağlı · yazılı" : "Bağlı · sesli", "connected");
      if (stage === "idle") setStage("idle");
    },
    onDisconnect: (d) => {
      if (!mine()) return; // eski oturumun geç gelen kapanışı
      const soru = waiting?.text, hata = d?.reason === "error";
      clearWaiting();
      sessionGen++;
      conversation = null; setVoiceUi(false); setStatus("Bağlı değil");
      const sebep = sonHata || d?.message || "bağlantı kapandı";
      if (!conv) { kopus = sebep; return; } // bağlanırken koptu: aşağıda hata olarak fırlatılır
      if (hata || soru) agentNotice(agentReason(sebep), soru);
    },
    onError: (m) => {
      if (!mine()) return;
      sonHata = errText(m);
      // Hatanın ardından bağlantı genellikle kopar ve mesajı orada yazarız; kopmadıysa burada göster
      setTimeout(() => { if (mine()) { setStatus("Hata", "error"); addMsg("tool err", `Hata: ${errText(m)}`); } }, 1200);
    },
    onMessage: ({ message, role, source }) => {
      if (!mine()) return;
      const who = (role || source) === "user" ? "user" : "ai";
      remember(who, message);
      const el = addMsg(who, message);
      if (who === "ai") lastAi = el;
      if (who === "user") { setStage("thinking"); return; }
      // Oturum açılır açılmaz gelen karşılama mesajı sorunun cevabı değildir; beklemeye devam et
      const karsilama = ilkMesaj && waiting && Date.now() - waiting.at < 1500;
      ilkMesaj = false;
      if (karsilama) return;
      clearWaiting();
      if (!voiceMode) setStage("idle"); // sesli modda konuşma bitince onModeChange dinlemeye döndürür
    },
    // Kullanıcı ajanın sözünü keserse ElevenLabs konuşmayı durdurur; bunu mesajın yanında göster
    onInterruption: () => {
      if (!mine()) return;
      lastAi?.classList.add("cut");
      if (voiceMode) setStage("listening");
    },
    onModeChange: ({ mode }) => {
      if (!mine()) return;
      if (mode === "speaking") setStage("speaking");
      else if (voiceMode && stage !== "thinking" && stage !== "tool") setStage("listening");
    },
  });
  } catch (e) {
    // İmzalı bağlantı alınamadıysa sunucunun uyarısı hatanın asıl sebebini söyler
    throw new Error(errText(e) + (s.warning ? ` (${s.warning})` : ""));
  }
  if (!mine()) {
    // Bağlanırken kullanıcı vazgeçti (ör. ana sayfaya döndü) ya da bağlantı koptu: oturumu açık bırakma
    try { await conv.endSession(); } catch { /* zaten kapalı */ }
    if (kopus) throw new Error(kopus);
    throw new SessionCancelled();
  }
  conversation = conv;
  if (gecmis.length) {
    const ozet = gecmis.map((m) => `${m.who === "user" ? "Kullanıcı" : "VerSes"}: ${m.text}`).join("\n");
    try {
      conv.sendContextualUpdate(`Bu oturumdan önce kullanıcıyla yazılı olarak şu konuşma geçti. Takip sorularında bu bağlamı kullan:\n${ozet}`);
    } catch (e) { console.warn("Bağlam gönderilemedi:", e); }
  }
  return conv;
}

async function endConversation() {
  sessionGen++; // bağlanmakta olan oturum da iptal sayılır
  clearWaiting();
  const c = conversation;
  conversation = null;
  if (c) { try { await c.endSession(); } catch { /* zaten kapalı */ } }
}

function setVoiceUi(on) {
  voiceMode = on;
  if (on && !waveOn) { waveOn = true; requestAnimationFrame(drawWave); }
  ui.mic.classList.toggle("live", on);
  ui.mic.setAttribute("aria-pressed", String(on));
  ui.mic.setAttribute("aria-label", on ? "Sesli konuşmayı bitir" : "Sesli konuşmayı başlat");
  setStage(on ? "listening" : "idle");
}

let toggling = false;
async function toggleVoice() {
  if (toggling) return; // çift tıklamada iki oturum açılmasın
  toggling = true;
  try {
    if (voiceMode) { await endConversation(); setVoiceUi(false); setStatus("Bağlı değil"); return; }
    if (starting) await starting.catch(() => {});
    if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error(), { name: "InsecureContext" });
    // Önce mikrofon iznini al: izin yoksa açık yazılı oturum boşuna kapanmasın.
    // Akışı hemen kapat; SDK kendi akışını açar, bizimki açık kalırsa tarayıcı mikrofonu kullanımda gösterir.
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((t) => t.stop());
    await endConversation(); // yazılı oturum açıksa kapat, sesliye geç
    await start(false);
    setVoiceUi(true);
  } catch (e) {
    if (e instanceof SessionCancelled) return;
    const izin = {
      NotAllowedError: "Mikrofon izni verilmedi. Adres çubuğundan izin verebilir ya da yazarak sorabilirsin.",
      NotFoundError: "Mikrofon bulunamadı. Bir mikrofon bağlayabilir ya da yazarak sorabilirsin.",
      NotReadableError: "Mikrofon başka bir uygulama tarafından kullanılıyor.",
      InsecureContext: "Tarayıcı mikrofonu yalnızca https ya da localhost adresinde açar. Yazarak sorabilirsin.",
    }[e?.name];
    setStatus(izin ? "Bağlı değil" : "Ajan bağlı değil", izin ? "idle" : "error");
    if (izin) addMsg("tool err", izin); else agentNotice(agentReason(e));
  } finally {
    toggling = false;
  }
}

ui.mic.addEventListener("click", toggleVoice);
ui.startVoice.addEventListener("click", () => { openChat(); toggleVoice(); });
ui.startText.addEventListener("click", () => { openChat(); ui.input.focus(); });
document.querySelectorAll(".ask").forEach((b) => b.addEventListener("click", () => {
  openChat();
  sendText(b.textContent);
}));
ui.home.addEventListener("click", () => {
  if (window.history.state?.chat) { window.history.back(); return; } // popstate girişi açar
  window.history.replaceState(null, "", location.pathname);
  leaveChat();
});

// Yeni sohbet: konuşma, sonuçlar ve ajanın bağlamı sıfırlanır
let chatGen = 0;
const HINT_HTML = ui.transcript.innerHTML;
ui.newChat.addEventListener("click", async () => {
  chatGen++;
  if (ui.panel.parentElement !== ui.panelHome) ui.panelHome.append(ui.panel);
  results.length = 0; history.length = 0;
  last = shown = headline = lastAi = null; lastQuestion = "";
  clearChart();
  ui.panelBody.hidden = true; ui.panelEmpty.hidden = false;
  ui.transcript.innerHTML = HINT_HTML;
  ui.newChat.hidden = true;
  ui.input.value = ""; ui.input.focus();
  await endConversation();
  setVoiceUi(false); setStatus("Bağlı değil");
});

async function sendText(text, { retry = false } = {}) {
  text = text.trim();
  if (!text) return;
  const gen = chatGen;
  if (retry) lastQuestion = text;
  else addMsg("user", text); // bağlantıyı beklemeden göster; hata olursa kullanıcı sorusunu kaybetmesin
  // Ajan bağlı değilken örnek sorular doğrudan veritabanından cevaplanır: anında açılır, kredi harcamaz
  if (!conversation && !starting) {
    const r = await api("/api/hazir", { soru: text });
    if (gen !== chatGen) return;
    if (r.ok) { showReady(r); return; }
  }
  try {
    setStage("thinking");
    const conv = conversation || await start(true);
    if (gen !== chatGen) return;
    remember("user", text);
    clearWaiting();
    waiting = { text, at: Date.now(), timer: 0 };
    armWaiting();
    conv.sendUserMessage(text);
    setStage("thinking");
  } catch (e) {
    if (e instanceof SessionCancelled || gen !== chatGen) return;
    clearWaiting();
    setStage("idle");
    setStatus("Ajan bağlı değil", "error");
    agentNotice(agentReason(e), text);
  }
}

// ---------------------------------------------------------------- hazır cevaplar
function showReady(r) {
  remember("user", r.soru); remember("ai", r.cevap); // sonra ajana geçilirse bağlamı bilsin
  addMsg("ai", r.cevap);
  last = r.trend ? trendResult(r.trend, "kategori") : queryResult(r.sonuc);
  headline = null;
  if (last) {
    const snap = { data: last, spec: { ...last.chart }, title: r.baslik, q: lastQuestion };
    if (r.toplam) snap.headline = { columns: r.toplam.columns, rows: r.toplam.rows };
    addResult(snap);
  }
  addSuggestions(r.devam, "Şunları da sorabilirsin");
}

function addSuggestions(sorular, baslik, tekrar = "") {
  ui.transcript.querySelector(".suggests")?.remove();
  if (!sorular?.length && !tekrar) return;
  const el = document.createElement("div");
  el.className = "suggests";
  const ekle = (metin, sinif, f) => {
    const b = document.createElement("button");
    b.type = "button"; b.className = sinif; b.textContent = metin;
    b.addEventListener("click", f);
    el.append(b);
  };
  if (tekrar) ekle("Tekrar dene", "suggest retry", () => { el.remove(); sendText(tekrar, { retry: true }); });
  if (sorular?.length) {
    const p = document.createElement("p");
    p.textContent = baslik;
    el.append(p);
    for (const s of sorular) ekle(s, "suggest", () => sendText(s));
  }
  ui.transcript.append(el);
  scrollToEnd();
}

ui.form.addEventListener("submit", (e) => {
  e.preventDefault();
  sendText(ui.input.value);
  ui.input.value = "";
});
ui.transcript.addEventListener("click", (e) => {
  const chip = e.target.closest(".chip");
  if (chip) sendText(chip.textContent);
});

// ---------------------------------------------------------------- mikrofon dalgası
// Sesli modda düğmenin içindeki beş çubuk mikrofon (dinlerken) ya da ajanın sesi (konuşurken) ile oynar.
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
let level = 0;
let waveOn = false; // döngü yalnızca sesli modda çalışır
function volume() {
  if (!conversation || !voiceMode) return 0;
  try {
    return stage === "speaking" ? conversation.getOutputVolume() : stage === "listening" ? conversation.getInputVolume() : 0;
  } catch { return 0; }
}
function drawWave(t) {
  if (!voiceMode) { waveOn = false; return; }
  level += (Math.min(1, volume() * 2.4) - level) * 0.25;
  if (voiceMode && ui.wave.offsetParent) {
    const ctx = ui.wave.getContext("2d"), W = ui.wave.width, H = ui.wave.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = getComputedStyle(ui.mic).color;
    const bw = W * 0.07, gap = W * 0.05, n = 5, x0 = (W - (n * bw + (n - 1) * gap)) / 2;
    for (let i = 0; i < n; i++) {
      const phase = reduceMotion ? 0 : Math.sin(t / 160 + i * 1.3);
      const busy = stage === "thinking" || stage === "tool" ? 0.25 + 0.12 * phase : 0;
      const h = H * Math.max(0.1, Math.min(0.62, 0.1 + level * (0.55 + 0.2 * phase) * [0.6, 0.85, 1, 0.85, 0.6][i] + busy));
      const x = x0 + i * (bw + gap), y = (H - h) / 2;
      ctx.beginPath();
      ctx.roundRect ? ctx.roundRect(x, y, bw, h, bw / 2) : ctx.rect(x, y, bw, h);
      ctx.fill();
    }
  }
  requestAnimationFrame(drawWave);
}
setStage("idle");

// ---------------------------------------------------------------- giriş: canlı veriden aylık ciro
const HERO_SQL = `SELECT substr(siparis_tarihi, 1, 7) AS ay, ROUND(SUM(toplam_tutar_tl)) AS ciro
FROM siparisler WHERE durum != 'İptal Edildi' GROUP BY 1 ORDER BY 1`;

let heroRows = null;
let heroW = 0;
function drawHero(rows, animate = true) {
  heroRows = rows;
  const box = ui.heroBars;
  if (!box.clientWidth) { heroW = 0; return; } // sayfa gizli: görününce ResizeObserver çizer
  // SVG'yi kutunun gerçek piksel boyutunda çiz: ölçekleme yazıları esnetmesin
  const W = Math.max(280, box.clientWidth), H = Math.max(180, box.clientHeight), top = 34, bottom = 40, n = rows.length;
  const max = Math.max(...rows.map((r) => r[1])) || 1;
  const step = W / n, bw = Math.max(4, step * 0.62);
  const peak = rows.reduce((p, r, i) => (r[1] > rows[p][1] ? i : p), 0);
  const y = (v) => top + (H - top - bottom) * (1 - v / max);
  let svg = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" aria-hidden="true">`;
  rows.forEach(([ay, v], i) => {
    const x = i * step + (step - bw) / 2, yy = y(v);
    svg += `<g class="col" data-i="${i}"><rect x="${i * step}" y="0" width="${step}" height="${H - bottom}" fill="transparent"/>`
      + `<rect class="bar${i === peak ? " peak" : ""}" style="--i:${i}" x="${x.toFixed(1)}" y="${yy.toFixed(1)}" width="${bw.toFixed(1)}" height="${(H - bottom - yy).toFixed(1)}" rx="2"/></g>`;
    const m = +ay.slice(5, 7);
    if (m === 1 || i === 0) svg += `<text class="tick year" x="${(i * step + step / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${ay.slice(0, 4)}</text>`;
    if (m % 3 === 1 && step * 3 > 34) svg += `<text class="tick" x="${(i * step + step / 2).toFixed(1)}" y="${H - 24}" text-anchor="middle">${AYLAR[m - 1]}</text>`;
  });
  svg += `<line class="base" x1="0" x2="${W}" y1="${H - bottom + 0.5}" y2="${H - bottom + 0.5}"/>`;
  // Zirve ayı doğrudan etiketlenir: metin mürekkep renginde, çubuk vurgu renginde
  const px = peak * step + step / 2, anchor = px > W * 0.75 ? "end" : px < W * 0.25 ? "start" : "middle";
  svg += `<text class="peak-label" x="${px.toFixed(1)}" y="${(y(rows[peak][1]) - 12).toFixed(1)}" text-anchor="${anchor}">${dateLabel(rows[peak][0])} <tspan class="v">${compact(rows[peak][1])} TL</tspan></text>`;
  svg += "</svg>";
  box.innerHTML = svg;
  box.setAttribute("aria-label", `Aylık ciro, ${dateLabel(rows[0][0])} ile ${dateLabel(rows[n - 1][0])} arası. En yüksek ay ${dateLabel(rows[peak][0])}: ${compact(rows[peak][1])} TL.`);
  ui.heroNote.textContent = `En yüksek ay ${longMonth(rows[peak][0])}: ${spoken(rows[peak][1])} TL. Grafik, ${longMonth(rows[0][0])} – ${longMonth(rows[n - 1][0])} verisinden canlı çiziliyor.`;
  if (animate) requestAnimationFrame(() => box.classList.add("ready"));

  // Üzerine gelince ay ve tutar: SVG ölçeklendiği için konumu sütunun ekrandaki yerinden al
  const tip = document.createElement("div");
  tip.className = "tip"; tip.hidden = true; box.append(tip);
  box.querySelectorAll(".col").forEach((g) => {
    g.addEventListener("pointerenter", () => {
      const i = +g.dataset.i, bar = g.querySelector(".bar").getBoundingClientRect(), b = box.getBoundingClientRect();
      tip.innerHTML = `<b>${dateLabel(rows[i][0])}</b>${nf.format(rows[i][1])} TL`;
      tip.style.left = `${bar.left - b.left + bar.width / 2}px`;
      tip.style.top = `${bar.top - b.top}px`;
      tip.hidden = false;
    });
    g.addEventListener("pointerleave", () => { tip.hidden = true; });
  });
}

function drawHeroPlaceholder() {
  // Sunucu kapalıysa düz bir iskelet göster; sahte veri çizme
  ui.heroBars.classList.add("empty");
  ui.heroBars.innerHTML = `<svg width="100%" height="100%" aria-hidden="true"><line class="base" x1="0" x2="100%" y1="85%" y2="85%"/></svg>`;
  ui.heroBars.setAttribute("aria-label", "Grafik için sunucuya ulaşılamadı");
  ui.heroNote.textContent = "Sunucuya ulaşılamadı. Uygulamayı uvicorn ile başlattığından emin ol.";
}

async function loadLanding() {
  const [q, s] = await Promise.all([api("/tools/run_query", { sql: HERO_SQL }), api("/tools/get_schema")]);
  if (q.ok && q.rows.length) drawHero(q.rows); else drawHeroPlaceholder();
  if (s.ok) schemaCache = s;
}
loadLanding();
// Pencere boyutu değişince giriş grafiğini yeni genişlikte yeniden çiz (animasyonsuz)
new ResizeObserver(([e]) => {
  const w = Math.round(e.contentRect.width);
  if (heroRows && w && w !== heroW) { heroW = w; drawHero(heroRows, false); }
}).observe(ui.heroBars);

// ---------------------------------------------------------------- tema
// Varsayılan koyu; seçim tarayıcıda saklanır. Grafikler renkleri CSS'ten okuduğu için yeniden çizilir.
function setTheme(t) {
  document.documentElement.dataset.theme = t;
  try { localStorage.setItem("verses-tema", t); } catch {}
  document.querySelectorAll(".theme-toggle").forEach((b) => b.setAttribute("aria-label", t === "dark" ? "Açık temaya geç" : "Koyu temaya geç"));
  if (heroRows) drawHero(heroRows, false);
  if (shown && !ui.chart.hidden) drawShown();
}
document.querySelectorAll(".theme-toggle").forEach((b) => b.addEventListener("click", () =>
  setTheme(document.documentElement.dataset.theme === "dark" ? "light" : "dark")));
setTheme(document.documentElement.dataset.theme === "light" ? "light" : "dark");

if (location.hash === CHAT_HASH) showScreen("chat"); // sayfa sohbetteyken yenilendi

// Test ve değerlendirme betikleri için
window.voicebi = { clientTools, sendText, get last() { return last; } };
