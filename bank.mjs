import { createHash } from "node:crypto";

export const columns = ["soal", "a", "b", "c", "d", "e", "kunci", "pembahasan"];
export const optionColumns = ["bahas_a", "bahas_b", "bahas_c", "bahas_d", "bahas_e"];
export const demoIds = ["dummy-1", "dummy-2", "dummy-3"];
export const prefix = "latihan-soal/import/";

export class InputError extends Error {}

function clean(value, limit) {
  const text = String(value ?? "").trim();
  if (text.length > limit) throw new InputError(`Teks melebihi ${limit} karakter.`);
  return text;
}

export function parseRows(rows) {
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
      questions.push({ text, options, answer: key.charCodeAt(0) - 65, explanation: field("pembahasan", 6000), optionExplanations });
    } catch (error) {
      throw new InputError(`Baris ${index + 2}: ${error.message}`);
    }
  }
  if (!questions.length) throw new InputError("Isi setidaknya satu soal.");
  return questions;
}

export function prepareImport(form, questions, existing) {
  const targetId = clean(form.get("target"), 90);
  const title = targetId ? "" : clean(form.get("title"), 100);
  const topic = targetId ? "" : clean(form.get("topic"), 120);
  if (!targetId && !title) throw new InputError("Isi nama paket baru.");
  if (targetId && !demoIds.includes(targetId) && !existing.some(pack => pack.id === targetId)) {
    throw new InputError("Paket tujuan tidak ditemukan. Muat ulang halaman admin.");
  }
  const signature = createHash("sha256").update(JSON.stringify({ targetId, title, topic, questions })).digest("hex");
  return {
    importId: signature,
    packId: targetId || "bank-" + signature,
    title,
    topic,
    createdAt: new Date().toISOString(),
    questions: questions.map((question, index) => ({ id: signature + "-" + (index + 1), ...question }))
  };
}

export function prepareRemoval(form, bank) {
  const packId = clean(form.get("target"), 90);
  const questionId = clean(form.get("questionId"), 100);
  const pack = [...bank.packages, ...bank.demoPackages].find(item => item.id === packId);
  const exists = pack?.questions.some(question => question.id === questionId);
  if (!exists) throw new InputError("Soal tidak ditemukan atau sudah dihapus.");
  const importId = createHash("sha256").update(JSON.stringify({ packId, questionId, action: "delete" })).digest("hex");
  return { importId, packId, removedQuestionId: questionId, createdAt: new Date().toISOString() };
}

export function collectBank(imports) {
  const packages = new Map();
  const ordered = [...imports].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.importId.localeCompare(b.importId));
  const demoPackages = demoIds.map(id => ({
    id,
    questions: Array.from({ length: 5 }, (_, index) => ({ id: String(index + 1) })),
    added: [],
    removed: []
  }));
  for (const item of ordered) {
    if (item.title) packages.set(item.packId, { id: item.packId, title: item.title, topic: item.topic, questions: [] });
  }
  const removedByPackage = new Map();
  for (const item of ordered) {
    if (item.removedQuestionId) {
      if (!removedByPackage.has(item.packId)) removedByPackage.set(item.packId, new Set());
      removedByPackage.get(item.packId).add(item.removedQuestionId);
      continue;
    }
    const demo = demoPackages.find(pack => pack.id === item.packId);
    if (demo) demo.added.push(...item.questions);
    else packages.get(item.packId)?.questions.push(...item.questions);
  }
  for (const pack of demoPackages) {
    pack.removed = [...(removedByPackage.get(pack.id) ?? [])];
    pack.added = pack.added.filter(question => !pack.removed.includes(question.id));
    pack.questions = [...pack.questions.filter(question => !pack.removed.includes(question.id)), ...pack.added];
  }
  for (const pack of packages.values()) {
    const removed = removedByPackage.get(pack.id);
    if (removed) pack.questions = pack.questions.filter(question => !removed.has(question.id));
  }
  return { packages: [...packages.values()], demoPackages };
}
