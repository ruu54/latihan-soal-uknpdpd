import { createHash, timingSafeEqual } from "node:crypto";
import { get, head, list, put } from "@vercel/blob";
import ExcelJS from "exceljs";
import { collectBank, InputError, parseRows, prefix, prepareImport, preparePackageChange, prepareRemoval } from "./bank.mjs";

const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const maximumUpload = 2 * 1024 * 1024;
const minimumAdminKeyLength = 12;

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
    const png = buffer.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    const jpeg = buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    if (!png && !jpeg) throw new InputError(`Baris ${row + 1}: gunakan gambar PNG atau JPEG.`);
    totalSize += buffer.length;
    if (totalSize > maximumUpload) throw new InputError("Jumlah ukuran gambar maksimal 2 MB.");
    imagesByRow.set(row, `data:image/${png ? "png" : "jpeg"};base64,${buffer.toString("base64")}`);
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

export default {
  async fetch(request) {
    if (!["GET", "POST"].includes(request.method)) return reply({ message: "Metode tidak didukung." }, 405);
    if (request.method === "POST") {
      const expected = process.env.ADMIN_KEY?.trim();
      if (!expected || expected.length < minimumAdminKeyLength) {
        return reply({ message: "Kunci Admin belum disetel. Atur ADMIN_KEY minimal 12 karakter di Vercel." }, 503);
      }
      if (!authorized(request, expected)) return reply({ message: "Password admin tidak valid." }, 401);
      if (request.headers.get("content-type")?.startsWith("application/json")) {
        const body = await request.json().catch(() => null);
        return body?.action === "admin-login"
          ? reply({ authenticated: true })
          : reply({ message: "Aksi admin tidak didukung." }, 400);
      }
    }
    if (!process.env.BLOB_READ_WRITE_TOKEN) return reply({ message: "Penyimpanan bank soal belum terhubung." }, 503);
    try {
      if (request.method === "GET") {
        return reply(await fetchBank());
      }
      if (!request.headers.get("content-type")?.startsWith("multipart/form-data")) {
        return reply({ message: "Format unggahan tidak didukung." }, 415);
      }
      if (Number(request.headers.get("content-length")) > maximumUpload + 16000) {
        return reply({ message: "Ukuran file maksimal 2 MB." }, 413);
      }
      const form = await request.formData();
      const mode = form.get("mode");
      if (mode === "delete") {
        const item = prepareRemoval(form, await fetchBank());
        await writeImport(item);
        return reply({ id: item.packId, removed: true });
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
      const item = prepareImport(form, questions, bank.packages, deletedIds);
      const duplicate = await writeImport(item);
      return reply({ id: item.packId, count: item.questions.length, duplicate }, duplicate ? 200 : 201);
    } catch (error) {
      if (error instanceof InputError) return reply({ message: error.message }, 400);
      console.error("Bank storage operation failed", error.name);
      return reply({ message: "Bank soal belum bisa diakses. Coba lagi." }, 502);
    }
  }
};
