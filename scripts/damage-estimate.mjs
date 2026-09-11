#!/usr/bin/env node
/**
 * Кошторис ремонту в цінах України за фото — з командного рядка.
 *
 *   node scripts/damage-estimate.mjs --lot 42             # лот із lots
 *   node scripts/damage-estimate.mjs --lot 42 --force     # перерахувати
 *   node scripts/damage-estimate.mjs --all --dry          # що б порахувалось
 *   node scripts/damage-estimate.mjs --photos 42          # лише завантажити фото
 *   node scripts/damage-estimate.mjs --resale 3           # рядок із resales
 *   node scripts/damage-estimate.mjs --resales --photos   # фото всіх перепродажів
 *   node scripts/damage-estimate.mjs --resale 3 --import est.json
 *
 * Той самий `lib/damage-vision.js`, що й у `/api/lots/:id/damage`, тож CLI і
 * сервер пишуть однакові рядки — як `scripts/resale.mjs` і `/api/resales`.
 *
 * Дві таблиці, одна арифметика: у `lots` — лоти, які МИ розглядали, у
 * `resales` — чужі авто, що вже приїхали. Кошторис їм потрібен однаковий
 * («скільки коштує полагодити це тут»), тож гілка різниться лише тим, куди
 * пишеться результат: `lots` — прямим UPDATE, `resales` — через
 * `store.setDamage`, який ще й перераховує net/margin.
 *
 * `--import` існує тому, що vision-гілка потребує ANTHROPIC_API_KEY, а фото
 * качаються й без нього. Кошторис, складений в іншому місці (у сесії Claude
 * Code, руками оцінювача) за тією ж схемою `ASSESSMENT_SCHEMA`, лягає тим
 * самим шляхом: `reconcile()` перевіряє арифметику, `damage_model` каже, хто
 * саме його склав. Без цього єдиною альтернативою був би UPDATE руками —
 * без перевірки підсумків і без провенансу.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const vision = require(path.join(ROOT, "lib", "damage-vision.js"));
const resaleDbLib = require(path.join(ROOT, "lib", "resale-db.js"));

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const val = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : null;
};

const DB_PATH = process.env.DB_PATH || path.join(ROOT, "data", "searches.db");
const db = new DatabaseSync(DB_PATH);

const dry = has("--dry");
const force = has("--force");
const importFile = val("--import");
// `--photos` без значення = «лише завантажити фото». Стара форма
// `--photos 42` (id лота) лишається робочою: числовий аргумент після прапорця
// читається як id.
const photosArg = val("--photos");
const photosOnly = has("--photos");
const lotId =
  val("--lot") || (/^\d+$/.test(photosArg || "") ? photosArg : null);
const resaleId = val("--resale");

/** Ціль = рядок таблиці + те, як його показати і куди записати кошторис. */
function lotTargets() {
  let rows;
  if (lotId) {
    rows = db.prepare("SELECT * FROM lots WHERE id = ?").all(Number(lotId));
  } else {
    rows = db
      .prepare(
        "SELECT * FROM lots WHERE images_json IS NOT NULL AND images_json <> '' " +
          (force ? "" : "AND (damage_json IS NULL OR damage_json = '') ") +
          "ORDER BY id DESC",
      )
      .all();
  }
  return rows.map((row) => ({
    kind: "lot",
    row,
    lot: row,
    name: `лот #${row.id} ${row.year} ${row.make} ${row.model} (${row.auction} ${row.lot_number})`,
    save(a, model, photoCount) {
      db.prepare(
        "UPDATE lots SET ua_repair_cost = ?, ua_repair_source = 'vision', " +
          "damage_json = ?, damage_model = ?, damage_ts = ?, " +
          "damage_photo_count = ? WHERE id = ?",
      ).run(
        Math.round(a.totalUsd),
        JSON.stringify(a),
        model,
        new Date().toISOString(),
        photoCount,
        row.id,
      );
    },
  }));
}

function resaleTargets(store) {
  let rows;
  if (resaleId) {
    rows = [store.byId(Number(resaleId))].filter(Boolean);
  } else {
    // Без аукціонного боку кошторису нема з чого складати: у таких рядках
    // немає ні фото, ні пошкоджень (європейські Macan, які в США не
    // продавались). `--force` перебирає й уже пораховані.
    rows = store
      .all()
      .filter(
        (r) =>
          r.images_json && r.images_json !== "[]" && (force || !r.damage_json),
      );
  }
  return rows.map((row) => ({
    kind: "resale",
    row,
    lot: vision.resaleAsLot(row),
    name: `перепродаж #${row.id} ${row.year || "?"} ${row.make || "?"} ${row.model || "?"} · ${row.vin}`,
    save(a, model, photoCount) {
      store.setDamage(row.id, {
        uaRepairCost: Math.round(a.totalUsd),
        uaRepairSource: val("--source") || "vision",
        assessment: a,
        model,
        photoCount,
      });
    },
  }));
}

const store = resaleDbLib.attach(db);
let targets;
if (resaleId || has("--resales")) targets = resaleTargets(store);
else if (lotId || has("--all")) targets = lotTargets();
else {
  console.error(
    "Вкажи --lot <id>, --all, --resale <id>, --resales або --photos <id>",
  );
  process.exit(1);
}
if (!targets.length) {
  console.error(
    "Нічого не знайдено (можливо, все вже пораховано — спробуй --force)",
  );
  process.exit(1);
}
if (importFile && targets.length !== 1) {
  console.error(
    "--import працює лише з однією ціллю: --lot <id> або --resale <id>",
  );
  process.exit(1);
}

const usd = (n) => "$" + Math.round(Number(n) || 0).toLocaleString("en-US");

function report(a) {
  console.log("  ", a.summary);
  for (const it of a.items) {
    console.log(
      "   ",
      (it.part || "").padEnd(34).slice(0, 34),
      (it.action || "").padEnd(8),
      usd(it.totalUsd).padStart(8),
      it.confidence === "low" ? "⚠ низька певність" : "",
    );
  }
  console.log(
    "    ─ деталі",
    usd(a.partsTotalUsd),
    "| роботи",
    usd(a.labourTotalUsd),
    "| фарбування",
    usd(a.paintTotalUsd),
    "| запас",
    usd(a.contingencyUsd),
  );
  console.log(
    "    РАЗОМ:",
    usd(a.totalUsd),
    a.drift ? `(у поданому підсумку було ${usd(a.totalUsd + a.drift)})` : "",
  );
  if (a.unknowns && a.unknowns.length)
    console.log("    поза довідником:", a.unknowns.join("; "));
}

for (const t of targets) {
  console.log("\n" + t.name);
  console.log(
    "  пошкодження за аукціоном:",
    t.row.primary_damage || "—",
    "/",
    t.row.secondary_damage || "—",
  );

  const photos = await vision.downloadLotPhotos(t.lot, { dry });
  const got = photos.filter((p) => p.bytes > 0).length;
  console.log(`  фото: ${photos.length} у рядку, ${got} на диску`);
  if (photosOnly) continue;

  if (importFile) {
    // Підсумки перераховуються з позицій тим самим `reconcile`, що й
    // відповідь моделі: кошторис, поданий ззовні, не має жодної переваги.
    const a = vision.reconcile(JSON.parse(fs.readFileSync(importFile, "utf8")));
    report(a);
    if (dry) {
      console.log("    --dry: не записано");
      continue;
    }
    t.save(a, val("--model") || "claude-opus-5 (сесія Claude Code)", got);
    console.log("    записано в", DB_PATH);
    continue;
  }

  if (dry) {
    console.log("  --dry: модель не викликається");
    continue;
  }

  try {
    const out = await vision.assessDamage(t.lot, { photos });
    report(out.assessment);
    t.save(out.assessment, out.model, out.photoCount);
    console.log("    записано в", DB_PATH);
  } catch (e) {
    console.error("    ✗", e.message);
  }
}
