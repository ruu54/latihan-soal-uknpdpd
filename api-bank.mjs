import { createHash, timingSafeEqual } from "node:crypto";
import { get, head, list, put } from "@vercel/blob";
import { parse } from "csv-parse/sync";
import ExcelJS from "exceljs";
import { collectBank, columns, InputError, optionColumns, parseRows, prefix, prepareImport, prepareRemoval } from "./bank.mjs";

const responseHeaders = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" };
const maximumUpload = 2 * 1024 * 1024;

function reply(data, status = 200) {
  return Response.json(data, { status, headers: responseHeaders });
}

function authorized(request) {
  const expected = process.env.ADMIN_KEY;
  const actual = request.headers.get("authorization");
  if (!expected || expected.length < 20 || !actual) return false;
  const hash = value => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(actual), hash("Bearer " + expected));
}

async function fetchBank() {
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
  return collectBank(imports);
}

async function readRows(file) {
  if (!(file instanceof File) || !file.size) throw new InputError("Pilih file CSV atau XLSX yang berisi soal.");
  if (file.size > maximumUpload) throw new InputError("Ukuran file maksimal 2 MB.");
  if (/\.csv$/i.test(file.name)) {
    const text = (await file.text()).replace(/^\uFEFF/, "");
    const header = text.split(/\r?\n/, 1)[0];
    const delimiter = header.includes(";") && !header.includes(",") ? ";" : ",";
    try {
      return parse(text, { delimiter, relax_column_count: true, max_record_size: 40000 });
    } catch {
      throw new InputError("CSV tidak terbaca. Periksa pemisah kolom dan tanda kutip.");
    }
  }
  if (/\.xlsx$/i.test(file.name)) {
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
      return rows;
    } catch (error) {
      if (error instanceof InputError) throw error;
      throw new InputError("File XLSX tidak terbaca.");
    }
  }
  throw new InputError("Gunakan file .csv atau .xlsx.");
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
    if (request.method === "POST" && !authorized(request)) return reply({ message: "Kunci admin tidak valid." }, 401);
    if (!process.env.BLOB_READ_WRITE_TOKEN) return reply({ message: "Penyimpanan bank soal belum terhubung." }, 503);
    try {
      if (request.method === "GET") {
        const bank = await fetchBank();
        return reply({ packages: bank.packages, demoChanges: bank.demoPackages.map(({ id, added, removed }) => ({ id, added, removed })) });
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
      const fields = [...columns, ...optionColumns];
      const rows = mode === "manual" ? [fields, fields.map(field => form.get(field))] : await readRows(form.get("file"));
      const questions = parseRows(rows);
      const target = String(form.get("target") ?? "");
      const item = prepareImport(form, questions, target ? (await fetchBank()).packages : []);
      const duplicate = await writeImport(item);
      return reply({ id: item.packId, count: item.questions.length, duplicate }, duplicate ? 200 : 201);
    } catch (error) {
      if (error instanceof InputError) return reply({ message: error.message }, 400);
      console.error("Bank storage operation failed", error.name);
      return reply({ message: "Bank soal belum bisa diakses. Coba lagi." }, 502);
    }
  }
};

