#!/usr/bin/env node
/**
 * يبني catalog.json تلقائياً من واجهة متجر ري سبورت العامة — بلا تصدير يدوي،
 * وبلا متصفّح، وبلا أي واجهة إدارية. يعمل في أي جدولة (GitHub Actions مثلاً).
 *
 *   node scripts/sync-catalog.mjs [--out assets/data/catalog.json]
 *
 * المصادر (كلّها تحتاج ترويسة Store-Identifier وحدها):
 *   GET /store/v1/categories                                   → شجرة التصنيفات
 *   GET /store/v1/products?source=categories&source_value[]=…   → منتجات كل تصنيف
 *   GET /store/v1/products/{id}/details                         → وصف وسعر وصور
 *   GET /ar/x/p{id}  (HTML)                                     → معرّفات الخيارات
 *
 * ⚠️ فخّان مقيسان:
 *   · `source_value` **يجب أن يكون مصفوفة** `source_value[]=` وإلا رجعت صفر نتائج.
 *   · `/products` بلا تصنيف مقفول على ١٥ نتيجة ويتجاهل الترقيم — لذلك نمرّ على
 *     كل التصنيفات ونوحّد المعرّفات.
 */
import fs from 'node:fs';
import path from 'node:path';

const cfg = JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../store.config.json'), 'utf8'));
const STORE_ID = cfg.storeId;
const API = cfg.api;
const SITE = cfg.site;
// مسار الإخراج قابل للتهيئة ليعمل داخل مستودع الكتالوج أو داخل التطبيق
const OUT = process.env.CATALOG_OUT
  ? path.resolve(process.env.CATALOG_OUT)
  : path.join(import.meta.dirname, '../assets/data/catalog.json');

const H = {
  'Store-Identifier': STORE_ID,
  'accept-language': 'ar',
  currency: 'SAR',
  Accept: 'application/json',
};
// الإنجليزية: نفس الواجهة بترويسة اللغة فقط — المتجر مترجَم بالكامل (أسماء · أوصاف · خيارات)
const H_EN = { ...H, 'accept-language': 'en' };

const SPORTS = ['كرة الطائرة', 'الجري', 'المشي', 'كرة السلة', 'كرة القدم'];

/**
 * مصدر التوريد لكل منتج (JP · CN · local) — يُولَّد من قاعدة stockd بـ
 * `risport-tracker/scripts/export-sourcing.mjs`. يُدمَج في كل منتج ليعرف التطبيق
 * أن يقول «نطلبه لك من اليابان» بدل صمتٍ يفاجئ العميل بعد الشراء.
 * غيابه لا يُفشل المزامنة — المنتج يخرج بلا `origin` فلا تظهر كتلة.
 */
let SOURCING = { origin: {}, brandOrigin: {}, leadWeeks: [2, 4] };
try {
  SOURCING = { ...SOURCING, ...JSON.parse(fs.readFileSync(path.join(import.meta.dirname, '../sourcing.json'), 'utf8')) };
} catch { console.warn('⚠ sourcing.json غير موجود — الكتالوج بلا بلد توريد'); }

const originOf = (id, brand) => SOURCING.origin?.[String(id)] ?? SOURCING.brandOrigin?.[brand] ?? null;

/** خدمات تُباع كمنتجات على سلة (طلب مقاس/منتج خاص) — لا تدخل الكتالوج */
const isService = (p) => /^\s*طلب\s/.test(p?.name ?? '') && /خاص/.test(p?.name ?? '');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * ترتيب المقاسات — المتجر يُرجعها بترتيب إدخالها لا بترتيبها المنطقي
 * (شوهد: 42 · 42.5 · 43.5 · 44 … ثم 36 · 37). ونتعامل مع ثلاث صيغ:
 *   رقمية      «42.5»                    → بالرقم
 *   حرفية      «M: 35-37» · «XL: 40-45»  → بسلّم S→XXL
 *   ذات لاحقة  «42 للطلب تواصل معنا»      → بالرقم المستخرج، وتُؤخّر عن نظيرتها
 */
const LETTER = ['XXS', 'XS', 'S', 'M', 'L', 'XL', 'XXL', 'XXXL'];

function sizeRank(name) {
  const t = String(name ?? '').trim();
  const num = t.match(/^\s*(\d+(?:[.,]\d+)?)/);
  if (num) {
    const v = parseFloat(num[1].replace(',', '.'));
    const bare = /^\s*\d+(?:[.,]\d+)?\s*$/.test(t);
    return [0, v, bare ? 0 : 1, t];        // المجرّد قبل ذي اللاحقة
  }
  const letter = LETTER.findIndex((l) => new RegExp(`^${l}\\b`, 'i').test(t));
  if (letter >= 0) return [1, letter, 0, t];
  return [2, 0, 0, t];                      // ما لا يُفهم يبقى في الآخر بترتيبه النصّي
}

function bySize(a, b) {
  const x = sizeRank(a), y = sizeRank(b);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  return String(x[3]).localeCompare(String(y[3]), 'ar');
}

const TIMEOUT_MS = 20000;

/** نداء بمهلة — بدونها تعليقةٌ واحدة تُجمّد المهمّة حتى ينتهي وقت الـAction */
async function fetchT(url, init = {}, headers = H) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try { return await fetch(url, { ...init, headers, signal: ac.signal }); }
  finally { clearTimeout(t); }
}

async function getJson(url, tries = 4, headers = H) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetchT(url, {}, headers);
      if (r.ok) return JSON.parse(await r.text());
      if (r.status === 429 || r.status >= 500) {          // يستحقّ إعادة
        await sleep(800 * 2 ** i);
        continue;
      }
      return null;                                        // 4xx حقيقي — لا تُعِد
    } catch {}
    await sleep(800 * 2 ** i);                            // تراجع أُسّي
  }
  return null;
}

const clean = (v) =>
  v == null ? null
    : String(v).replace(/<[^>]+>/g, ' ').replace(/&nbsp;?/g, ' ')
        .replace(/\s+/g, ' ').trim() || null;

/**
 * الوصف ككتل منظّمة بدل نصّ مسطّح.
 *
 * سلة تُرجع الوصف بهيكل نظيف (h3 · p · ul/li · strong). تسطيحه بـclean()
 * كان يلصق العناوين بالفقرات فيصل التطبيق «جدار نص». هنا نحفظ الهيكل:
 *   [{ t:'h'|'p'|'li', s: ['نص عادي', {b:'نص غامق'}, …] }, …]
 * والتطبيق يرسمه بعناوين فرعية ونقاط وغامق حقيقي.
 */
function descBlocks(html) {
  if (!html || typeof html !== 'string') return null;
  const decode = (x) => x
    .replace(/&nbsp;?/g, ' ').replace(/&quot;/g, '"').replace(/&#0?39;/g, "'")
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
  const segsOf = (inner) => {
    // <strong>/<b> فقط تبقى؛ heuristic تناوبي — يصحّ لأن محرّر سلة لا يعشّشها
    const balanced = (inner.match(/<(?:strong|b)\b/gi) ?? []).length === (inner.match(/<\/(?:strong|b)>/gi) ?? []).length;
    const parts = balanced ? inner.split(/<\/?(?:strong|b)\b[^>]*>/gi) : [inner];
    const out = [];
    parts.forEach((part, i) => {
      const txt = decode(part.replace(/<br\s*\/?>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ');
      if (!txt.trim()) return;
      if (balanced && i % 2 === 1) out.push({ b: txt });
      else out.push(txt);
    });
    // دمج فراغات الحواف: لا تبدأ كتلة بمسافة
    if (typeof out[0] === 'string') out[0] = out[0].replace(/^\s+/, '');
    return out;
  };
  const blocks = [];
  const re = /<(h[1-6]|p|li)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m, last = 0;
  const pushText = (raw, type) => {
    const segs = segsOf(raw);
    if (segs.length) blocks.push({ t: type, s: segs });
  };
  while ((m = re.exec(html))) {
    const gap = html.slice(last, m.index).replace(/<[^>]+>/g, ' ');
    if (gap.trim()) pushText(gap, 'p');                    // نصّ خارج الوسوم لا يضيع
    pushText(m[2], m[1].toLowerCase() === 'li' ? 'li' : m[1].toLowerCase() === 'p' ? 'p' : 'h');
    last = m.index + m[0].length;
  }
  const tail = html.slice(last).replace(/<[^>]+>/g, ' ');
  if (tail.trim()) pushText(tail, 'p');
  return blocks.length >= 2 ? blocks : null;              // كتلة واحدة = لا هيكل يستحق
}

/** يفكّ ترميز HTML entities في قيمة سمة */
const unescapeAttr = (s) =>
  s.replace(/&quot;/g, '"').replace(/&#039;/g, "'").replace(/&amp;/g, '&')
   .replace(/&lt;/g, '<').replace(/&gt;/g, '>');

/**
 * الخيارات **والمعرض** موجودان في HTML المخدوم — لا حاجة لمتصفّح.
 * `details` من الـAPI يعطي صورة واحدة بعرض ٥٠٠ فقط، والمعرض داخل
 * `<salla-slider id="details-slider-{id}">` في الصفحة.
 */
const pageError = new Map();                      // id → آخر سبب فشل لصفحته (للسجلّ)
async function fetchProductPage(productId, lang = 'ar') {
  try {
    let html = null;
    for (let i = 0; i < 3 && html === null; i++) {
      const r = await fetchT(`${SITE}/${lang}/x/p${productId}`).catch(() => null);
      if (r?.ok) html = await r.text();
      else {
        pageError.set(productId, r ? `HTTP ${r.status}` : 'مهلة/شبكة');
        await sleep(800 * 2 ** i);
      }
    }
    // فشلٌ ≠ «لا خيارات». إرجاع [] هنا يجعل المنتج بلا مقاسات فيُرفض عند الدفع.
    if (html === null) return null;

    let options = [];
    const m = html.match(/<salla-product-options[^>]*\soptions="([^"]*)"/);
    if (m) {
      options = JSON.parse(unescapeAttr(m[1])).map((o) => ({
        id: String(o.id),
        name: clean(o.name),
        required: !!o.required,
        values: (o.details ?? []).map((d) => ({
        id: String(d.id),
        name: clean(d.name),
        out: !!d.is_out,                       // نافد — نعرضه باهتاً بدل أن يكتشفه عند الدفع
        // كل لون له صورته: اختيار اللون يقفز بالمعرض إليها بدل أن يبقى
        // العميل ينظر إلى لون آخر ويظنّ أنه ما اختاره.
        img: typeof d.image === 'string' && d.image.startsWith('http') ? d.image : null,
      })),
      }));
    }

    let images = [];
    const i = html.indexOf(`id="details-slider-${productId}"`);
    const j = html.indexOf('</salla-slider>', i);
    if (i > 0 && j > i) {
      images = [...new Set(
        [...html.slice(i, j).matchAll(/(?:src|data-src)="(https:\/\/cdn\.salla\.sa\/[^"]+)"/g)]
          .map((x) => x[1])
      )];
    }
    return { options, images };
  } catch {
    return null;
  }
}

/**
 * فئة المنتج من **جذر** أوّل تصنيف يُعرف جذره؛ والاسم شبكة أمان أخيرة.
 * `rootOf`/`ROOT_CATEGORY` تُمرَّران عبر الإغلاق من `main`.
 */
let categoryOf = (_names, isShoe) => (isShoe ? 'shoes' : 'gear');

async function main() {
  // ── ١) شجرة التصنيفات ──────────────────────────────────────────────
  const catsRoot = (await getJson(`${API}/categories`))?.data ?? [];
  const cats = [];
  /**
   * اسم التصنيف → اسم **جذره** في الشجرة.
   *
   * هذا ما يحسم فئة المنتج. واجهة المتجر تُرجع مع كل منتج **الورقة التي صُنّف
   * تحتها فقط** — «تيشيرتات وأطقم» بلا أبيها «ملابس رياضية» — فالتصنيف الثنائي
   * `isShoe ? shoes : gear` كان يرمي كل قطعة ملابس في «معدّات وإكسسوارات»
   * (٢٠ من أصل ٢٨). الجذر يحسمها بلا تخمين ولا قوائم أسماء.
   */
  const rootOf = new Map();
  (function walk(list, root) {
    for (const c of list) {
      const name = clean(c.name);
      const id = (c.url ?? '').split('/c').pop();
      const myRoot = root ?? name;
      if (name) rootOf.set(name, myRoot);
      if (/^\d+$/.test(id)) cats.push({ id, name });
      walk(c.sub_categories ?? [], myRoot);
    }
  })(catsRoot, null);
  console.log(`… ${cats.length} تصنيفاً`);

  /** جذور الشجرة التي تُترجَم إلى فئة منتج (البقية — «تسوّق حسب الرياضة» — عرضية) */
  const ROOT_CATEGORY = new Map([
    ['الأحذية', 'shoes'],
    ['ملابس رياضية', 'apparel'],
    ['معدات وإكسسوارات', 'gear'],
  ]);
  categoryOf = (names, isShoe) => {
    for (const n of names) {
      const cat = ROOT_CATEGORY.get(rootOf.get(n));
      if (cat) return cat;
    }
    return isShoe ? 'shoes' : 'gear';       // متجر بلا شجرة صالحة: السلوك القديم
  };

  // الشجرة بالإنجليزية — لأسماء التصنيفات/الرياضات المترجمة (اختيارية: فشلها لا يوقف البناء)
  const catEn = new Map();                      // catId → English name
  const catsRootEn = (await getJson(`${API}/categories`, 2, H_EN))?.data ?? [];
  (function walk(list) {
    for (const c of list) {
      const id = (c.url ?? '').split('/c').pop();
      if (/^\d+$/.test(id)) catEn.set(id, clean(c.name));
      walk(c.sub_categories ?? []);
    }
  })(catsRootEn);
  const tagEn = new Map();                      // Arabic category name → English
  for (const c of cats) if (catEn.get(c.id)) tagEn.set(c.name, catEn.get(c.id));

  // ── ٢) اتحاد المنتجات عبر التصنيفات ───────────────────────────────
  const found = new Map();                       // id → { product, cats:Set }
  const listEn = new Map();                      // id → { name, brand } بالإنجليزية (من قوائم التصنيفات)
  const catFails = [];
  const MAX_PAGES = 60;                          // ٩٠٠ منتج للتصنيف — أكبرها اليوم ١٢ صفحة
  for (const c of cats) {
    // ⚠️ الترقيم **بالمؤشّر** لا برقم الصفحة: الواجهة تتجاهل `page` و`per_page`
    // وتعيد أول ١٥ منتجاً دائماً، ولا تُكمل إلا عبر رابط `cursor.next` الذي
    // تُرجعه هي. الحلقة القديمة (`page=2,3…`) كانت تقرأ الصفحة الأولى عشر
    // مرّات، فكل تصنيف يتجاوز ١٥ منتجاً يفقد بقيّته بصمت — هكذا خرجت ٨ أحذية
    // كرة طائرة من أصل ١١ بلا رياضة (الملابس تسبقها في تصنيف «كرة الطائرة»).
    const first = `${API}/products?source=categories&filterable=1&source_value%5B%5D=${c.id}&per_page=100`;
    let url = first;
    const seenUrls = new Set();
    for (let page = 1; url; page++) {
      // بلوغ الحدّ أو مؤشّر يدور في حلقة ⇒ ما بعده يضيع بصمت، فنرفض النشر
      if (page > MAX_PAGES || seenUrls.has(url)) {
        console.error(`✗ التصنيف «${c.name}» لم تنتهِ صفحاته (${page - 1}) — لا تُنشر بيانات ناقصة`);
        process.exit(1);
      }
      seenUrls.add(url);
      const d = await getJson(url);
      if (d === null) { catFails.push(c.name); break; }
      for (const p of d?.data ?? []) {
        if (!found.has(p.id)) found.set(p.id, { p, cats: new Set() });
        found.get(p.id).cats.add(c.name);
      }
      url = d?.cursor?.next ?? null;             // آخر صفحة ⇒ null
    }
    // النسخة الإنجليزية من نفس القائمة — الماركة بالإنجليزية لا تأتي إلا من هنا (details لا يحملها)
    // ومؤشّرها مستقلّ عن العربي، فتُتابَع على حدة
    let urlEn = first;
    for (let page = 1; urlEn && page <= MAX_PAGES; page++) {
      const dEn = await getJson(urlEn, 2, H_EN);
      for (const p of dEn?.data ?? []) {
        if (!listEn.has(p.id)) listEn.set(p.id, { name: clean(p.name), brand: clean(p.brand?.name) });
      }
      urlEn = dEn?.cursor?.next ?? null;
    }
  }
  // تصنيف فاشل = منتجاته غائبة. النشر حينها يحذفها من التطبيق ظلماً.
  if (catFails.length) {
    console.error(`✗ فشلت ${catFails.length} تصنيفات: ${catFails.join(' · ')} — لا تُنشر بيانات ناقصة`);
    process.exit(1);
  }
  console.log(`… ${found.size} منتجاً فريداً`);

  // ── ٣) التفاصيل والخيارات ─────────────────────────────────────────
  // النسخة السابقة — تُستعمل كشبكة أمان عند فشل نداء لمنتج بعينه
  let prevById = new Map();
  try {
    prevById = new Map(JSON.parse(fs.readFileSync(OUT, 'utf8')).products.map((p) => [p.id, p]));
  } catch {}

  const products = [];
  const brandEnMap = new Map();                  // الماركة بالعربية → بالإنجليزية
  let done = 0, slowRetries = 0;
  const carried = [];
  const services = [];
  for (const [id, { p, cats: cnames }] of found) {
    // «طلب حذاء او مقاس خاص» خدمة لا منتج (قرار المالك 2026-09-02): التطبيق
    // له شاشة طلب خاص أصلية (واتساب)، فلا يُعرض هذا كبطاقة بين الأحذية.
    if (isService(p)) { services.push(clean(p.name)); continue; }
    // النافد **يبقى** في الكتالوج بعلامة `status:'out'` لا يُحذف.
    // حذفه كان يعني ثلاثة أضرار: العميل يظنّ أنك لا تبيع الصنف أصلاً،
    // ولا يمكن رصد عودته للمخزون، ولا يمكن بناء «نبّهني عند التوفّر».
    const isOut = p.is_available === false;

    const det = (await getJson(`${API}/products/${id}/details`))?.data ?? {};
    let page = await fetchProductPage(id);
    // المتجر يخنق أحياناً دفعة متتالية: مهلة أطول ثم محاولة أخيرة. الحدّ يمنع
    // عطلاً عاماً من إطالة المهمّة بلا فائدة.
    if (!page && slowRetries < 20) {
      slowRetries++;
      await sleep(8000);
      page = await fetchProductPage(id);
    }
    // الإنجليزية: تفاصيل + صفحة (لأسماء الخيارات وقيمها). فشلها ⇒ نسخة سابقة أو لا شيء
    const detEn = (await getJson(`${API}/products/${id}/details`, 2, H_EN))?.data ?? {};
    const pageEn = await fetchProductPage(id, 'en');

    // تعذّرت الصفحة؟ خُذ خيارات وصور النسخة السابقة بدل نشر منتج بلا مقاسات
    // (منتج بلا خيارات يُقبل في التطبيق ثم ترفضه سلة بـ422 عند الدفع).
    const prevP = prevById.get(String(id));
    const options = page?.options ?? prevP?.options ?? [];
    const gallery = page?.images ?? prevP?.images ?? [];
    if (!page) carried.push(`${id} ${clean(det.name ?? p.name)} — ${pageError.get(id) ?? 'تعذّرت القراءة'}`);

    const names = [...cnames];
    const sport = SPORTS.find((s) => names.some((n) => n && n.includes(s))) ?? null;
    const isShoe = names.some((n) => n && n.includes('أحذية')) ||
                   /حذاء/.test(det.name ?? p.name ?? '');

    // رتّب قيم خيار المقاس **داخل الخيار نفسه** — شاشة المنتج ترسم من options
    for (const o of options) {
      if (/مقاس|size/i.test(o.name ?? '')) o.values.sort((a, b) => bySize(a.name, b.name));
    }

    const sizeOpt = options.find((o) => /مقاس|size/i.test(o.name ?? ''));
    const colorOpt = options.find((o) => /لون|color/i.test(o.name ?? ''));

    const price = det.sale_price || det.price || p.price || null;
    const regular = det.regular_price || det.price || null;

    // ── الترجمة الإنجليزية للمنتج ─────────────────────────────────────
    const enList = listEn.get(id) ?? {};
    const enOptions = {};
    for (const o of pageEn?.options ?? []) {
      enOptions[o.id] = { name: o.name, values: Object.fromEntries(o.values.map((v) => [v.id, v.name])) };
    }
    const brandAr = clean(det.brand?.name ?? p.brand?.name) ?? 'أخرى';
    // ماركة غير مترجَمة في المتجر تعود بالعربية نفسها — لا نعتبرها ترجمة
    const brandEn = enList.brand && /[A-Za-z]/.test(enList.brand) ? enList.brand : null;
    if (brandEn) brandEnMap.set(brandAr, brandEn);
    const sportEn = sport ? (tagEn.get(sport) ?? null) : null;
    const hasEn = !!(detEn.name || enList.name);
    const prevEn = prevP?.en;
    const en = hasEn ? {
      name: clean(detEn.name) ?? enList.name ?? null,
      brand: brandEn,
      sport: sportEn,
      tagline: clean(detEn.promotion_title),
      subtitle: clean(detEn.subtitle),
      description: clean(detEn.description),
      desc: descBlocks(detEn.description) ?? prevEn?.desc ?? undefined,
      tags: names.filter((n) => n && !SPORTS.includes(n)).map((n) => tagEn.get(n) ?? n),
      options: Object.keys(enOptions).length ? enOptions : (prevEn?.options ?? {}),
    } : (prevEn ?? undefined);

    // المعرض من الصفحة، وإلا الصورة الوحيدة من الـAPI
    const imgs = gallery.length ? gallery
      : [det.image?.url].filter((u) => typeof u === 'string' && u.startsWith('http'));

    products.push({
      id: String(id),
      sallaId: String(id),
      sku: clean(det.sku ?? p.sku),
      name: clean(det.name ?? p.name),
      brand: brandAr,
      category: categoryOf(names, isShoe),
      sport,
      tags: names.filter((n) => n && !SPORTS.includes(n)),
      price: price ? Number(price) : null,
      compareAt: regular && price && Number(regular) > Number(price) ? Number(regular) : null,
      tagline: clean(det.promotion_title ?? p.promotion_title),
      subtitle: clean(det.subtitle),
      description: clean(det.description ?? p.description),
      desc: descBlocks(det.description ?? p.description) ?? prevP?.desc ?? undefined,
      images: imgs,
      optionNames: { size: sizeOpt?.name ?? null, color: colorOpt?.name ?? null },
      sizes: sizeOpt?.values.map((v) => v.name) ?? [],
      colors: colorOpt?.values.map((v) => v.name) ?? [],
      options,
      model: null,
      origin: originOf(id, brandAr),
      status: isOut ? 'out' : 'live',
      url: `${SITE}/ar/x/p${id}`,
      ...(en ? { en } : {}),
    });
    if (++done % 5 === 0) process.stdout.write(`\r  ${done}/${found.size}`);
  }

  products.sort((a, b) =>
    (a.status === 'out' ? 1 : 0) - (b.status === 'out' ? 1 : 0) ||   // النافد آخراً
    (a.category === 'shoes' ? 0 : 1) - (b.category === 'shoes' ? 0 : 1) ||
    a.brand.localeCompare(b.brand, 'ar') || (a.price ?? 0) - (b.price ?? 0));

  const sportsAr = [...new Set(products.map((p) => p.sport).filter(Boolean))].sort();
  const catalog = {
    version: 4,
    generatedAt: new Date().toISOString(),
    // نبضة كل ساعتين: مهمّة النشر تتجاهل تغيّر الطابع وحده، فكتالوج ثابت كان
    // يبدو «قديماً» للرقيب (حدّه ٣ ساعات). لا كل ساعة: كل نشر يُعيد تنزيله للعملاء.
    heartbeat: Math.floor(Date.now() / 7200e3),
    source: 'storefront-api',
    store: { name: 'ري سبورت', url: SITE, currency: 'SAR' },
    brands: [...new Set(products.map((p) => p.brand))].sort(),
    sports: sportsAr,
    /** مدّة التوريد المعلَنة للمنتجات التي تُطلب من الخارج (أسابيع) */
    leadWeeks: SOURCING.leadWeeks ?? [2, 4],
    products,
    // خرائط الترجمة على مستوى الكتالوج — التطبيق يعرض بها المرشّحات والتصنيفات بالإنجليزية
    i18n: {
      en: {
        brands: Object.fromEntries(brandEnMap),
        sports: Object.fromEntries(sportsAr.filter((s) => tagEn.get(s)).map((s) => [s, tagEn.get(s)])),
        tags: Object.fromEntries([...tagEn].filter(([ar]) => !SPORTS.includes(ar))),
      },
    },
  };

  // ── كشف التغيّر مقابل النسخة السابقة ────────────────────────────────
  // يفيد ثلاثة أشياء: قسم «وصل حديثاً» في التطبيق، وأساس الإشعارات لاحقاً،
  // وسجلّ يخبرك ما تغيّر في متجرك دون أن تفتح اللوحة.
  let changes = { added: [], removed: [], priceUp: [], priceDown: [], restocked: [] };
  try {
    const prev = JSON.parse(fs.readFileSync(OUT, 'utf8'));
    const before = new Map((prev.products ?? []).map((p) => [p.id, p]));
    const after = new Map(products.map((p) => [p.id, p]));

    for (const [id, p] of after) {
      const b = before.get(id);
      if (!b) { changes.added.push({ id, name: p.name, price: p.price }); continue; }
      if (b.price != null && p.price != null && b.price !== p.price) {
        (p.price > b.price ? changes.priceUp : changes.priceDown)
          .push({ id, name: p.name, from: b.price, to: p.price });
      }
      // عاد للمخزون: قيمة كانت نافدة ولم تعد
      const wasOut = new Set((b.options ?? []).flatMap((o) => o.values.filter((v) => v.out).map((v) => v.id)));
      const back = (p.options ?? []).flatMap((o) =>
        o.values.filter((v) => !v.out && wasOut.has(v.id)).map((v) => `${o.name} ${v.name}`));
      if (back.length) changes.restocked.push({ id, name: p.name, values: back });
      if (b.status === 'out' && p.status === 'live') {
        changes.restocked.push({ id, name: p.name, values: ['المنتج كلّه'] });
      }
    }
    for (const [id, b] of before) if (!after.has(id)) changes.removed.push({ id, name: b.name });
  } catch { /* أول تشغيل — لا سابق نقارن به */ }

  // حارس جودة: اختفاء مفاجئ لثلث المنتجات يعني عطلاً في سلة لا حذفاً حقيقياً.
  // نشرُ كتالوج ناقص أسوأ من الإبقاء على القديم — التطبيق يعرض ما لا يوجد.
  if (changes.removed.length > Math.max(3, products.length * 0.3)) {
    console.error(`✗ اختفى ${changes.removed.length} منتجاً دفعة واحدة — يُرجَّح عطل لا حذف. لا تُنشر.`);
    process.exit(1);
  }

  const CHANGES = path.join(path.dirname(OUT), 'changes.json');
  fs.writeFileSync(CHANGES, JSON.stringify({ at: catalog.generatedAt, ...changes }, null, 2));

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(catalog, null, 2));

  const withOpts = products.filter((p) => p.options.length).length;
  const withImgs = products.filter((p) => p.images.length).length;
  if (services.length) console.log(`\n  خدمات مستبعَدة: ${services.join(' · ')}`);
  console.log(`\n✓ ${products.length} منتجاً → ${path.relative(process.cwd(), OUT)}`);
  const outCount = products.filter((p) => p.status === 'out').length;
  console.log(`  خيارات: ${withOpts}/${products.length} · صور: ${withImgs}/${products.length} · نافد: ${outCount}`);
  console.log(`  ماركات: ${catalog.brands.join(' · ')}`);
  const org = (v) => products.filter((p) => p.origin === v).length;
  const noOrigin = products.filter((p) => !p.origin);
  console.log(`  توريد: ${org('JP')} اليابان · ${org('CN')} الصين · ${org('local')} مستودع الرياض`
    + (noOrigin.length ? ` · ⚠ ${noOrigin.length} بلا مصدر (${noOrigin.map((p) => p.id).join(' ')})` : ''));
  const withEn = products.filter((p) => p.en?.name).length;
  console.log(`  إنجليزي: ${withEn}/${products.length} منتجاً مترجَماً · ${brandEnMap.size} ماركات · ${Object.keys(catalog.i18n.en.sports).length} رياضات`);
  if (carried.length) console.log(`  ⚠ ${carried.length} منتجاً تعذّرت صفحته — استُعملت بيانات النسخة السابقة:\n    ${carried.join('\n    ')}`);

  const chg = [
    changes.added.length && `+${changes.added.length} جديد`,
    changes.removed.length && `-${changes.removed.length} مُزال`,
    changes.priceUp.length && `↑${changes.priceUp.length} سعر`,
    changes.priceDown.length && `↓${changes.priceDown.length} سعر`,
    changes.restocked.length && `↺${changes.restocked.length} عاد للمخزون`,
  ].filter(Boolean);
  console.log(`  تغيّرات: ${chg.length ? chg.join(' · ') : 'لا شيء'}`);
}

main();
