import { accountRole, getSession, handleAccount, specialGrants, saveSpecialTag } from "./accounts.mjs";
import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { get, head, list, put } from "@vercel/blob";
import ExcelJS from "exceljs";
import { collectBank, InputError, parseRows, prefix, prepareImport, preparePackageChange, prepareQuestionEdit, prepareRemoval } from "./bank.mjs";

const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const maximumUpload = 2 * 1024 * 1024;

function reply(data, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}

function authorized(request, expected) {
  const actual = request.headers.get("authorization");
  if (!actual) return false;
  const hash = value => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(actual), hash("Bearer " + expected));
}

async function fetchBank(deletedIds) {
  let cursor;
  const imports = [];
  do {
    const page = await list({ prefix, cursor, limit: 100 });
    for (let offset = 0; offset < page.blobs.length; offset += 10) {
      const records = await Promise.all(page.blobs.slice(offset, offset + 10).map(async blob => {
        const result = await get(blob.pathname, { access: "private" });
        if (!result || result.statusCode !== 200) throw new Error("Cannot read import");
        return new Response(result.stream).json();
      }));
      imports.push(...records);
    }
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return collectBank(imports, deletedIds);
}

async function packagePlacement(form) {
  const mode = form.get("packageMode") ?? "practice";
  const access = form.get("packageAccess") ?? "ordinary";
  if (!["practice", "tryout"].includes(mode) || !["ordinary", "special"].includes(access)) {
    throw new InputError("Pilih mode dan akses paket yang valid.");
  }
  if (access === "ordinary") return { mode, groupId: null };
  const group = await saveSpecialTag(form.get("groupId"));
  if (!group.id) throw new InputError(group.message);
  return { mode, groupId: group.id };
}

async function visibleBank(bank, session, role) {
  if (role === "admin") return bank;
  const grants = bank.packages.some(pack => pack.groupId) ? await specialGrants(session) : new Set();
  return { packages: bank.packages.filter(pack => !pack.groupId || grants.has(pack.groupId))
    .map(({ groupId, ...pack }) => ({ ...pack, special: Boolean(groupId),
      ...(pack.mode === "tryout" ? { questionCount: pack.questions.length, questions: [] } : {}) })) };
}

async function readRows(file) {
  if (!(file instanceof File) || !file.size || !/\.xlsx$/i.test(file.name)) {
    throw new InputError("Unggah file Excel .xlsx yang berisi soal.");
  }
  if (file.size > maximumUpload) throw new InputError("Ukuran file maksimal 2 MB.");
  const rows = [];
  try {
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(Buffer.from(await file.arrayBuffer()));
    const sheet = workbook.worksheets[0];
    if (!sheet) throw new InputError("File Excel tidak memiliki lembar kerja.");
    if (sheet.rowCount > 501) throw new InputError("Maksimal 500 soal per impor.");
    for (let number = 1; number <= sheet.rowCount; number++) {
      const row = sheet.getRow(number);
      rows.push(Array.from({ length: Math.min(row.cellCount, 32) }, (_, index) => row.getCell(index + 1).text));
    }
    return { rows, imagesByRow: extractImages(workbook, sheet, rows) };
  } catch (error) {
    if (error instanceof InputError) throw error;
    throw new InputError("File XLSX tidak terbaca.");
  }
}

function imageType(buffer) {
  if (buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) return "png";
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return "jpeg";
  return null;
}

async function readQuestionImage(file) {
  if (!(file instanceof File) || !file.size) throw new InputError("Pilih gambar PNG atau JPEG.");
  if (file.size > maximumUpload) throw new InputError("Ukuran gambar maksimal 2 MB.");
  const buffer = Buffer.from(await file.arrayBuffer());
  const type = imageType(buffer);
  if (!type) throw new InputError("Format gambar harus PNG atau JPEG.");
  return `data:image/${type};base64,${buffer.toString("base64")}`;
}

function extractImages(workbook, sheet, rows) {
  const imagesByRow = new Map();
  const imageColumn = rows[0]?.findIndex(value => value.trim().toLowerCase() === "gambar") ?? -1;
  if (imageColumn < 0) return imagesByRow;
  let totalSize = 0;
  for (const item of sheet.getImages()) {
    const { nativeRow: row, nativeCol: column } = item.range.tl;
    if (column !== imageColumn || row < 1 || row >= rows.length) continue;
    if (imagesByRow.has(row)) throw new InputError(`Baris ${row + 1}: hanya satu gambar per soal.`);
    const media = workbook.getImage(item.imageId);
    const buffer = Buffer.from(media?.buffer ?? []);
    const type = imageType(buffer);
    if (!type) throw new InputError(`Baris ${row + 1}: gunakan gambar PNG atau JPEG.`);
    totalSize += buffer.length;
    if (totalSize > maximumUpload) throw new InputError("Jumlah ukuran gambar maksimal 2 MB.");
    imagesByRow.set(row, `data:image/${type};base64,${buffer.toString("base64")}`);
  }
  return imagesByRow;
}

async function writeImport(item) {
  const pathname = prefix + item.importId + ".json";
  try {
    await put(pathname, JSON.stringify(item), { access: "private", addRandomSuffix: false, allowOverwrite: false, contentType: "application/json" });
    return false;
  } catch (error) {
    try {
      await head(pathname);
      return true;
    } catch {
      throw error;
    }
  }
}

const reportPrefix = "latihan-soal/reports/";
const reportReasons = new Set(["Kunci jawaban keliru", "Soal atau opsi ambigu", "Pembahasan kurang tepat", "Gambar tidak tampil", "Lainnya"]);
const reportStatuses = new Set(["Baru", "Ditinjau", "Selesai"]);
const reportIdPattern = /^[a-f0-9]{64}$/;

async function readReport(pathname) {
  const blob = await get(pathname, { access: "private" });
  if (!blob || blob.statusCode !== 200) return null;
  return new Response(blob.stream).json();
}

async function handleReport(action, data) {
  if (!process.env.BLOB_READ_WRITE_TOKEN) return reply({ message: "Penyimpanan laporan belum terhubung." }, 503);
  try {
    if (action === "report-list") {
      const page = await list({ prefix: reportPrefix, cursor: typeof data.cursor === "string" ? data.cursor : undefined, limit: 25 });
      const reports = (await Promise.all(page.blobs.map(blob => readReport(blob.pathname)))).filter(Boolean);
      reports.sort((left, right) => right.createdAt.localeCompare(left.createdAt));
      return reply({ reports, cursor: page.hasMore ? page.cursor : null });
    }
    if (action === "report-status") {
      if (typeof data.id !== "string" || !reportIdPattern.test(data.id) || !reportStatuses.has(data.status)) {
        return reply({ message: "Status atau identitas laporan tidak valid." }, 400);
      }
      const pathname = reportPrefix + data.id + ".json";
      const report = await readReport(pathname);
      if (!report) return reply({ message: "Laporan tidak ditemukan." }, 404);
      await put(pathname, JSON.stringify({ ...report, status: data.status }), {
        access: "private", addRandomSuffix: false, allowOverwrite: true, contentType: "application/json"
      });
      return reply({ status: data.status });
    }

    const { packageId, questionId, reason } = data;
    const note = typeof data.note === "string" ? data.note.trim() : "";
    if (typeof packageId !== "string" || packageId.length > 150 || typeof questionId !== "string" ||
        questionId.length > 150 || !reportReasons.has(reason) || note.length > 1000) {
      return reply({ message: "Pilih alasan dan isi catatan maksimal 1.000 karakter." }, 400);
    }
    const pack = (await fetchBank()).packages.find(item => item.id === packageId);
    const index = pack?.questions.findIndex(question => question.id === questionId) ?? -1;
    if (index < 0) return reply({ message: "Soal ini sudah tidak tersedia di bank soal." }, 404);
    const question = pack.questions[index];
    const key = "ABCDE"[question.answer];
    const shownKey = typeof data.shownKey === "string" && /^[A-E]$/.test(data.shownKey) ? data.shownKey : key;
    const id = createHash("sha256").update(JSON.stringify([packageId, questionId, reason, note, shownKey])).digest("hex");
    const pathname = reportPrefix + id + ".json";
    const report = {
      id, packageId, questionId, packageTitle: pack.title, questionNumber: index + 1,
      question: question.text, options: question.options, key, shownKey, reason, note,
      status: "Baru", createdAt: new Date().toISOString()
    };
    try {
      await put(pathname, JSON.stringify(report), {
        access: "private", addRandomSuffix: false, allowOverwrite: false, contentType: "application/json"
      });
    } catch (error) {
      try {
        await head(pathname);
      } catch {
        throw error;
      }
    }
    return reply({ received: true });
  } catch (error) {
    console.error("Question report operation failed", error.name);
    return reply({ message: "Laporan belum bisa diproses. Coba lagi." }, 502);
  }
}

export default {
  async fetch(request) {
    if (new URL(request.url).searchParams.has("account")) return handleAccount(request, authorized);
    if (!["GET", "POST"].includes(request.method)) return reply({ message: "Metode tidak didukung." }, 405);
    let role;
    if (request.method === "POST") {
      const isJson = request.headers.get("content-type")?.startsWith("application/json");
      let data;
      if (isJson) {
        const reader = request.body?.getReader();
        if (!reader) return reply({ message: "Data laporan tidak valid." }, 400);
        const decoder = new TextDecoder();
        let raw = "";
        let size = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > 8192) {
            await reader.cancel();
            return reply({ message: "Data terlalu besar." }, 413);
          }
          raw += decoder.decode(value, { stream: true });
        }
        try {
          data = JSON.parse(raw + decoder.decode());
        } catch {
          return reply({ message: "Data tidak valid." }, 400);
        }
        if (data?.action === "report-create") {
          if (!getSession(request)) return reply({ message: "Masuk untuk melaporkan soal." }, 401);
          return handleReport(data.action, data);
        }
      }
      role = await accountRole(request).catch(() => null);
      if (role !== "admin" && role !== "moderator") return reply({ message: "Akses pengelolaan soal diperlukan." }, 403);
      if (isJson) {
        if (role === "admin" && (data?.action === "report-list" || data?.action === "report-status")) return handleReport(data.action, data);
        return reply({ message: "Aksi tidak diizinkan." }, 403);
      }
    }
    if (!process.env.BLOB_READ_WRITE_TOKEN) return reply({ message: "Penyimpanan bank soal belum terhubung." }, 503);
    try {
      if (request.method === "GET") {
        const session = getSession(request);
        if (!session) return reply({ message: "Masuk untuk melihat paket latihan." }, 401);
        return reply(await visibleBank(await fetchBank(), session, await accountRole(request)));
      }
      if (!request.headers.get("content-type")?.startsWith("multipart/form-data")) {
        return reply({ message: "Format unggahan tidak didukung." }, 415);
      }
      if (Number(request.headers.get("content-length")) > maximumUpload + 160000) {
        return reply({ message: "Ukuran file maksimal 2 MB." }, 413);
      }
      const form = await request.formData();
      const mode = form.get("mode");
      if (mode === "edit-question") {
        const image = form.get("imageMode") === "upload" ? await readQuestionImage(form.get("imageFile")) : undefined;
        const explanationFile = form.get("explanationImageFile");
        const explanationImage = explanationFile instanceof File && explanationFile.size
          ? await readQuestionImage(explanationFile) : undefined;
        const item = prepareQuestionEdit(form, await visibleBank(await fetchBank(), getSession(request), role), image, explanationImage, maximumUpload);
        await writeImport(item);
        return reply({ id: item.packId, edited: true });
      }
      if (role !== "admin") return reply({ message: "Moderator hanya dapat mengedit soal." }, 403);
      if (mode === "delete") {
        const item = prepareRemoval(form, await fetchBank());
        await writeImport(item);
        return reply({ id: item.packId, removed: true });
      }
      if (mode === "package-placement") {
        const packId = form.get("target");
        if (!(await fetchBank()).packages.some(pack => pack.id === packId)) throw new InputError("Paket tidak ditemukan.");
        const placement = await packagePlacement(form);
        const importId = createHash("sha256").update(randomUUID()).digest("hex");
        await writeImport({ importId, packId, placement, createdAt: new Date().toISOString() });
        return reply({ id: packId, placementSaved: true });
      }
      if (mode === "rename-package" || mode === "delete-package") {
        const item = preparePackageChange(form, await fetchBank(), mode);
        if (item) await writeImport(item);
        return mode === "rename-package"
          ? reply({ id: String(form.get("target") ?? "").trim(), renamed: true })
          : reply({ removedPackage: true });
      }
      const { rows, imagesByRow } = await readRows(form.get("file"));
      const questions = parseRows(rows, imagesByRow);
      const deletedIds = new Set();
      const bank = await fetchBank(deletedIds);
      const placement = !String(form.get("target") ?? "").trim() ? await packagePlacement(form) : undefined;
      const item = prepareImport(form, questions, bank.packages, deletedIds,
        placement?.groupId || placement?.mode === "tryout" ? placement : undefined);
      const duplicate = await writeImport(item);
      return reply({ id: item.packId, count: item.questions.length, duplicate }, duplicate ? 200 : 201);
    } catch (error) {
      if (error instanceof InputError) return reply({ message: error.message }, 400);
      console.error("Bank storage operation failed", error.name);
      return reply({ message: "Bank soal belum bisa diakses. Coba lagi." }, 502);
    }
  }
};
