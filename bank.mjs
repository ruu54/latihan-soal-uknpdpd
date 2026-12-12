import { createHash, randomUUID } from "node:crypto";

export const columns = ["soal", "a", "b", "c", "d", "e", "kunci", "pembahasan"];
export const optionColumns = ["bahas_a", "bahas_b", "bahas_c", "bahas_d", "bahas_e"];
export const prefix = "latihan-soal/import/";

export class InputError extends Error {}

function clean(value, limit) {
  const text = String(value ?? "").trim();
  if (text.length > limit) throw new InputError(`Teks melebihi ${limit} karakter.`);
  return text;
}

export function parseRows(rows, imagesByRow = new Map()) {
  const [header = [], ...data] = rows;
  const normalized = header.map(value => String(value ?? "").replace(/^\uFEFF/, "").trim().toLowerCase());
  for (const column of columns.slice(0, -1)) {
    if (!normalized.includes(column)) throw new InputError(`Kolom "${column}" wajib ada.`);
  }
  if (data.length > 500) throw new InputError("Maksimal 500 soal per impor.");
  const questions = [];
  for (const [index, row] of data.entries()) {
    if (!row.some(value => String(value ?? "").trim())) continue;
    const field = (name, limit) => clean(row[normalized.indexOf(name)], limit);
    try {
      const text = field("soal", 6000);
      const options = columns.slice(1, 6).map(name => field(name, 2500));
      const key = field("kunci", 1).toUpperCase();
      if (!text || options.some(option => !option) || !/^[A-E]$/.test(key)) {
        throw new InputError("Isi soal, opsi A–E, dan kunci berupa satu huruf A–E.");
      }
      const optionExplanations = optionColumns.map(name => field(name, 2500));
      if (optionExplanations.some(explanation => !explanation)) {
        throw new InputError("Lengkapi alasan untuk setiap opsi di kolom bahas_a sampai bahas_e.");
      }
      const sourceUrl = field("url_rujukan", 1500);
      if (sourceUrl && !URL.canParse(sourceUrl)) throw new InputError("URL rujukan tidak valid.");
      if (sourceUrl && new URL(sourceUrl).protocol !== "https:") throw new InputError("URL rujukan harus memakai HTTPS.");
      const source = field("rujukan", 250);
      const image = imagesByRow.get(index + 1);
      if (field("gambar", 100) && !image) {
        throw new InputError("Gambar belum terbaca. Sisipkan PNG atau JPEG di atas sel pada kolom gambar.");
      }
      questions.push({
        text, options, answer: key.charCodeAt(0) - 65, explanation: field("pembahasan", 6000),
        optionExplanations, ...(source ? { source } : {}), ...(sourceUrl ? { sourceUrl } : {}),
        ...(image ? { image } : {})
      });
    } catch (error) {
      throw new InputError(`Baris ${index + 2}: ${error.message}`);
    }
  }
  if (!questions.length) throw new InputError("Isi setidaknya satu soal.");
  return questions;
}

export function prepareImport(form, questions, existing, deletedIds = new Set(), placement) {
  const targetId = clean(form.get("target"), 90);
  const title = targetId ? "" : clean(form.get("title"), 100);
  const topic = targetId ? "" : clean(form.get("topic"), 120);
  if (!targetId && !title) throw new InputError("Isi nama paket baru.");
  if (targetId && !existing.some(pack => pack.id === targetId)) {
    throw new InputError("Paket tujuan tidak ditemukan. Muat ulang halaman admin.");
  }
  let signature = createHash("sha256").update(JSON.stringify({ targetId, title, topic, questions, placement })).digest("hex");
  while (!targetId && deletedIds.has("bank-" + signature)) {
    signature = createHash("sha256").update(signature).digest("hex");
  }
  return {
    importId: signature,
    packId: targetId || "bank-" + signature,
    title,
    topic,
    placement,
    createdAt: new Date().toISOString(),
    questions: questions.map((question, index) => ({ id: signature + "-" + (index + 1), ...question }))
  };
}

function embeddedImageBytes(image) {
  if (!image?.startsWith("data:image/")) return 0;
  return Buffer.from(image.slice(image.indexOf(",") + 1), "base64").length;
}

export function prepareQuestionEdit(form, bank, uploadedImage, explanationImage, maximumImageBytes = 2 * 1024 * 1024) {
  const packId = clean(form.get("target"), 90);
  const questionId = clean(form.get("questionId"), 100);
  const pack = bank.packages.find(item => item.id === packId);
  const current = pack?.questions.find(question => question.id === questionId);
  if (!current) throw new InputError("Soal tidak ditemukan atau sudah dihapus.");
  if ((current.revision ?? "") !== form.get("revision")) {
    throw new InputError("Soal sudah diubah. Buka ulang editor untuk memuat versi terbaru.");
  }
  const text = clean(form.get("text"), 6000);
  const options = ["A", "B", "C", "D", "E"].map(letter => clean(form.get("option" + letter), 2500));
  const key = clean(form.get("answer"), 1);
  if (!text || options.some(option => !option) || !/^[A-E]$/.test(key)) {
    throw new InputError("Isi soal, opsi A–E, dan pilih kunci jawaban.");
  }
  const question = { ...current, text, options, answer: key.charCodeAt(0) - 65 };
  switch (form.get("imageMode")) {
    case "keep":
      break;
    case "remove":
      delete question.image;
      break;
    case "upload":
      if (!uploadedImage) throw new InputError("Pilih gambar PNG atau JPEG.");
      question.image = uploadedImage;
      break;
    case "link": {
      const link = clean(form.get("imageUrl"), 2000);
      if (!URL.canParse(link)) throw new InputError("Link gambar tidak valid.");
      const url = new URL(link);
      if (url.protocol !== "https:" || url.username || url.password) throw new InputError("Gunakan link gambar HTTPS.");
      question.image = url.href;
      break;
    }
    default:
      throw new InputError("Pilih tindakan untuk gambar.");
  }
  if (form.has("explanation")) question.explanation = clean(form.get("explanation"), 6000);
  const explanationFields = ["A", "B", "C", "D", "E"].map(letter => "explanation" + letter);
  if (explanationFields.some(name => form.has(name))) {
    question.optionExplanations = explanationFields.map((name, index) =>
      form.has(name) ? clean(form.get(name), 2500) : (current.optionExplanations?.[index] ?? ""));
  }
  if (explanationImage) question.explanationImage = explanationImage;
  else if (form.get("removeExplanationImage") === "yes") delete question.explanationImage;
  if (embeddedImageBytes(question.image) + embeddedImageBytes(question.explanationImage) > maximumImageBytes) {
    throw new InputError("Total gambar tertanam untuk satu soal maksimal 2 MB. Perkecil gambar atau gunakan link untuk gambar soal.");
  }
  const importId = randomUUID();
  question.revision = importId;
  return { importId, packId, editedQuestion: question, createdAt: new Date().toISOString() };
}

export function prepareRemoval(form, bank) {
  const packId = clean(form.get("target"), 90);
  const questionId = clean(form.get("questionId"), 100);
  const pack = bank.packages.find(item => item.id === packId);
  const exists = pack?.questions.some(question => question.id === questionId);
  if (!exists) throw new InputError("Soal tidak ditemukan atau sudah dihapus.");
  const importId = createHash("sha256").update(JSON.stringify({ packId, questionId, action: "delete" })).digest("hex");
  return { importId, packId, removedQuestionId: questionId, createdAt: new Date().toISOString() };
}

export function preparePackageChange(form, bank, mode) {
  const packId = clean(form.get("target"), 90);
  const pack = bank.packages.find(item => item.id === packId);
  if (!pack) throw new InputError("Paket tidak ditemukan atau sudah dihapus.");
  if (mode === "rename-package") {
    const renamedTitle = clean(form.get("title"), 100);
    if (!renamedTitle) throw new InputError("Isi nama paket.");
    if (renamedTitle === pack.title) return null;
    return { importId: randomUUID(), packId, renamedTitle, createdAt: new Date().toISOString() };
  }
  const importId = createHash("sha256").update(JSON.stringify({ packId, action: "delete-package" })).digest("hex");
  return { importId, packId, removedPackage: true, createdAt: new Date().toISOString() };
}

export function collectBank(imports, deletedIds = new Set()) {
  const packages = new Map();
  const ordered = [...imports].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.importId.localeCompare(b.importId));
  for (const item of ordered) {
    if (item.title) packages.set(item.packId, { id: item.packId, title: item.title, topic: item.topic, mode: "practice", groupId: null, questions: [], lastUploadedAt: item.createdAt });
  }
  const removedByPackage = new Map();
  for (const item of ordered) {
    if (item.removedQuestionId) {
      if (!removedByPackage.has(item.packId)) removedByPackage.set(item.packId, new Set());
      removedByPackage.get(item.packId).add(item.removedQuestionId);
      continue;
    }
    const pack = packages.get(item.packId);
    if (pack && item.placement) Object.assign(pack, item.placement);
    if (item.removedPackage) {
      deletedIds.add(item.packId);
    } else if (pack && item.renamedTitle) {
      pack.title = item.renamedTitle;
    } else if (pack && item.editedQuestion) {
      const index = pack.questions.findIndex(question => question.id === item.editedQuestion.id);
      if (index >= 0) pack.questions[index] = item.editedQuestion;
    } else if (pack && Array.isArray(item.questions)) {
      pack.questions.push(...item.questions);
      if (item.questions.length) pack.lastUploadedAt = item.createdAt;
    }
  }
  for (const id of deletedIds) {
    packages.delete(id);
  }
  for (const pack of packages.values()) {
    const removed = removedByPackage.get(pack.id);
    if (removed) pack.questions = pack.questions.filter(question => !removed.has(question.id));
  }
  return { packages: [...packages.values()] };
}
