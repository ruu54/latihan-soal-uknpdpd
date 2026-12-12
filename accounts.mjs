import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { BlobNotFoundError, get, head, list, put } from "@vercel/blob";

const derive = promisify(scrypt);
const root = "latihan-soal/accounts-v1/";
const settingsPath = root + "settings.json";
const ownerPath = root + "owner.json";
const moderatorPath = id => root + "roles/" + id + ".json";
const userPath = id => root + "users/" + id + ".json";
const guestLogPrefix = root + "guest-log/";
const sessionCookie = "__Host-akupede";
const packagePattern = /^bank-[a-f0-9]{64}$/;

function answer(data, status = 200, headers = {}) {
  return Response.json(data, { status, headers: { "Cache-Control": "no-store", ...headers } });
}

const digest = value => createHash("sha256").update(value).digest("hex");
const sign = (purpose, value) => createHmac("sha256", process.env.ADMIN_KEY.trim()).update(purpose + ":" + value).digest("hex");
const same = (a, b) => timingSafeEqual(Buffer.from(digest(a)), Buffer.from(digest(b)));

async function read(path, forWrite = false) {
  let metadata;
  if (forWrite) {
    try {
      metadata = await head(path);
    } catch (error) {
      if (error instanceof BlobNotFoundError) return null;
      throw error;
    }
  }
  const blob = await get(path, { access: "private", useCache: false });
  if (!blob) return null;
  return { value: await new Response(blob.stream).json(), etag: metadata?.etag };
}

function write(path, value, existing) {
  return put(path, JSON.stringify(value), {
    access: "private", addRandomSuffix: false, contentType: "application/json",
    cacheControlMaxAge: 60,
    allowOverwrite: Boolean(existing), ...(existing ? { ifMatch: existing.etag } : {})
  });
}

async function recordLastSession(path, lastSessionAt, field = "lastSessionAt") {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const current = await read(path, true);
      if (!current || current.value[field] >= lastSessionAt) return;
      if (field === "lastActiveAt" && Date.parse(lastSessionAt) - Date.parse(current.value[field]) < 60000) return;
      await write(path, { ...current.value, [field]: lastSessionAt }, current);
      return;
    } catch {
      if (attempt === 2) console.warn("Unable to record last account session");
    }
  }
}

function sessionHeaders(session) {
  const prefix = sessionCookie + "=";
  const suffix = "; Path=/; Secure; HttpOnly; SameSite=Strict";
  if (!session) return { "Set-Cookie": prefix + suffix + "; Max-Age=0" };
  const payload = Buffer.from(JSON.stringify(session)).toString("base64url");
  const cookie = prefix + payload + "." + sign("session", payload) + suffix;
  return { "Set-Cookie": cookie + (session.kind === "user" ? "; Max-Age=2592000" : "") };
}

export function getSession(request) {
  if (!process.env.ADMIN_KEY?.trim()) return null;
  const cookie = request.headers.get("cookie")?.split(/;\s*/).find(part => part.startsWith(sessionCookie + "="));
  const [payload, signature] = cookie?.slice(sessionCookie.length + 1).split(".") ?? [];
  if (!payload || payload.length > 400 || !signature || !same(sign("session", payload), signature)) return null;
  try {
    const session = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return session.expires > Date.now() ? session : null;
  } catch {
    return null;
  }
}

async function roleFor(id) {
  if ((await read(ownerPath))?.value.id === id) return "admin";
  return (await read(moderatorPath(id)))?.value.role === "moderator" ? "moderator" : "member";
}

export async function accountRole(request) {
  const session = getSession(request);
  return session?.kind === "user" ? roleFor(session.id) : "guest";
}

function openSession(kind, name, id) {
  const session = { kind, name, id, expires: Date.now() + (kind === "guest" ? 12 * 3600000 : 30 * 86400000) };
  return sessionHeaders(session);
}

const specialGroupsPath = root + "special-groups.json";
const specialGrantPrefix = id => root + "special-grants/" + id + "/";

export async function specialGroups() {
  return (await read(specialGroupsPath))?.value ?? [];
}

export async function saveSpecialTag(tag, name) {
  const code = typeof tag === "string" ? tag.trim().toUpperCase() : "";
  if (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(code) || (name !== undefined && (!name || name.length > 80))) {
    return { message: "Tag harus 2–40 karakter berupa huruf, angka, atau tanda hubung.", status: 400 };
  }
  const id = code.toLowerCase();
  const entryCode = (await read(settingsPath))?.value.code;
  if (entryCode === sign("access", code) || entryCode === sign("access", id)) {
    return { message: "Tag khusus harus berbeda dari kode masuk aplikasi.", status: 400 };
  }
  const codeHash = sign("special-code", code);
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await read(specialGroupsPath, true);
    const groups = current?.value ?? [];
    const old = groups.find(group => group.id === id);
    if (old?.tag && name === undefined) return { id, name: old.name };
    if (groups.some(group => group.id !== id && same(group.codeHash, codeHash))) {
      return { message: "Tag bentrok dengan kode kelompok lain.", status: 409 };
    }
    if (!old && groups.length >= 50) return { message: "Maksimal 50 kelompok akses.", status: 400 };
    const group = { id, name: name ?? old?.name ?? code, codeHash, tag: true };
    if (old?.legacyCodeHash || (old && !old.tag)) group.legacyCodeHash = old.legacyCodeHash ?? old.codeHash;
    try {
      await write(specialGroupsPath, [...groups.filter(item => item.id !== id), group], current);
      return { id, name: group.name };
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
}

export async function specialGrants(session) {
  if (session?.kind !== "user") return new Set();
  const prefix = specialGrantPrefix(session.id);
  const { blobs } = await list({ prefix, limit: 100 });
  const active = await Promise.all(blobs.map(async blob => {
    const grant = await read(blob.pathname);
    return grant && !grant.value.revokedAt ? blob.pathname.slice(prefix.length, -5) : null;
  }));
  return new Set(active.filter(Boolean));
}

async function limitAuth(request) {
  const ip = request.headers.get("x-vercel-forwarded-for")?.split(",")[0]?.trim() || "unknown";
  const window = Math.floor(Date.now() / 600000);
  const path = root + "limits/" + sign("rate", ip) + ".json";
  for (let attempt = 0; attempt < 3; attempt++) {
    const old = await read(path, true);
    const count = old?.value.window === window ? old.value.count : 0;
    if (count >= 15) return false;
    try {
      await write(path, { window, count: count + 1 }, old);
      return true;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
}

function validAttempt(attempt) {
  const id = value => typeof value === "string" && /^[a-f0-9]{64}-\d{1,4}$/.test(value);
  if (!attempt || !Array.isArray(attempt.ids) || !attempt.ids.length || attempt.ids.length > 500 || !attempt.ids.every(id)) return false;
  const ids = new Set(attempt.ids);
  if (ids.size !== attempt.ids.length || !Number.isInteger(attempt.cursor) || attempt.cursor < 0 || attempt.cursor >= ids.size) return false;
  return ["answers", "checked", "flagged"].every(field => {
    const values = attempt[field];
    return values && typeof values === "object" && !Array.isArray(values) &&
      Object.entries(values).every(([key, value]) => ids.has(key) &&
        (field === "answers" ? Number.isInteger(value) && value >= 0 && value < 5 : typeof value === "boolean"));
  });
}

function validProgress(record) {
  if (!record || !["attempt", "result", "history"].every(key => !Object.hasOwn(record, key) || record[key])) return false;
  if (!["attempt", "result"].every(key => !record[key] || validAttempt(record[key]))) return false;
  return Array.isArray(record.history) && record.history.length <= 100 && record.history.every(item =>
    item && typeof item.id === "string" && item.id.length <= 64 && Number.isFinite(Date.parse(item.date)) &&
    Number.isInteger(item.total) && item.total > 0 && item.total <= 500 &&
    Number.isInteger(item.correct) && item.correct >= 0 && item.correct <= item.total);
}

export async function handleAccount(request, authorized) {
  try {
    if (!process.env.ADMIN_KEY?.trim() || !process.env.BLOB_READ_WRITE_TOKEN) return answer({ message: "Layanan akun belum tersedia." }, 503);
    const session = getSession(request);
    if (request.method === "GET") {
      const settings = await read(settingsPath);
      return answer({
        configured: Boolean(settings), hasAdmin: Boolean(await read(ownerPath)), kind: session?.kind, name: session?.name,
        role: session?.kind === "user" ? await roleFor(session.id) : "guest",
        packages: session?.kind === "user" ? (await read(root + "progress/" + session.id + ".json"))?.value ?? {} : {}
      });
    }
    if (request.method !== "POST" || !request.headers.get("content-type")?.startsWith("application/json")) {
      return answer({ message: "Permintaan tidak didukung." }, 405);
    }
    if (Number(request.headers.get("content-length")) > 460000) return answer({ message: "Data progres terlalu besar." }, 413);
    const raw = await request.text();
    if (raw.length > 460000) return answer({ message: "Data progres terlalu besar." }, 413);
    let data;
    try { data = JSON.parse(raw); } catch { return answer({ message: "Data tidak valid." }, 400); }
    const action = data?.action;
    if (action === "special-groups" || action === "save-special-group") {
      if (await accountRole(request) !== "admin") return answer({ message: "Hanya admin yang dapat mengatur kelompok akses." }, 403);
      if (action === "special-groups") {
        return answer({ groups: (await specialGroups()).map(({ id, name }) => ({ id, name })) });
      }
      const name = typeof data.name === "string" ? data.name.trim() || undefined : undefined;
      const result = await saveSpecialTag(data.id, name);
      return answer(result, result.status ?? 200);
    }
    if (action === "redeem-special") {
      if (session?.kind !== "user") return answer({ message: "Masuk dengan akun member untuk redeem kode." }, 401);
      const code = typeof data.code === "string" ? data.code.trim() : "";
      if (code.length < 2 || code.length > 64) return answer({ message: "Kode khusus tidak valid." }, 400);
      if (!await limitAuth(request)) return answer({ message: "Terlalu banyak percobaan. Coba lagi dalam beberapa menit." }, 429);
      const codeHash = sign("special-code", code);
      const groups = await specialGroups();
      const group = groups.find(item => (!item.tag && same(item.codeHash, codeHash)) || (item.legacyCodeHash && same(item.legacyCodeHash, codeHash))) ??
        groups.find(item => item.tag && same(item.codeHash, sign("special-code", code.toUpperCase())));
      if (!group) return answer({ message: "Kode khusus tidak valid." }, 403);
      const path = specialGrantPrefix(session.id) + group.id + ".json";
      const grant = await read(path);
      if (grant?.value.revokedAt) return answer({ message: "Akses tag ini dicabut oleh admin." }, 403);
      if (!grant) {
        try {
          await write(path, { grantedAt: new Date().toISOString() }, null);
        } catch (error) {
          const saved = await read(path);
          if (!saved) throw error;
          if (saved.value.revokedAt) return answer({ message: "Akses tag ini dicabut oleh admin." }, 403);
        }
      }
      return answer({ name: group.name });
    }
    if (action === "access-code") {
      if (await accountRole(request) !== "admin") return answer({ message: "Hanya admin yang dapat mengubah kode masuk." }, 403);
      const code = typeof data.code === "string" ? data.code.trim() : "";
      if (code.length < 8 || code.length > 64) return answer({ message: "Kode akses harus 8–64 karakter." }, 400);
      if ((await specialGroups()).some(group => same(group.codeHash, sign("special-code", group.tag ? code.toUpperCase() : code)) || (group.legacyCodeHash && same(group.legacyCodeHash, sign("special-code", code))))) {
        return answer({ message: "Kode masuk harus berbeda dari kode khusus." }, 400);
      }
      await write(settingsPath, { code: sign("access", code) }, await read(settingsPath, true));
      return answer({ configured: true });
    }
    if (action === "activity") {
      if (!session) return answer({ message: "Sesi berakhir." }, 401);
      const path = session.kind === "user" ? userPath(session.id) :
        typeof session.id === "string" && /^\d{13}-[a-f0-9]{24}$/.test(session.id) ? guestLogPrefix + session.id + ".json" : null;
      if (path) await recordLastSession(path, new Date().toISOString(), "lastActiveAt");
      return answer({});
    }
    if (action === "user-directory") {
      if (await accountRole(request) !== "admin") return answer({ message: "Hanya admin yang dapat melihat daftar pengguna." }, 403);
      if (!["users", "guests"].includes(data.group)) return answer({ message: "Daftar pengguna tidak dikenal." }, 400);
      if (data.cursor !== undefined && (typeof data.cursor !== "string" || data.cursor.length > 4096)) {
        return answer({ message: "Halaman daftar tidak valid." }, 400);
      }
      const prefix = data.group === "guests" ? guestLogPrefix : root + "users/";
      const page = await list({ prefix, cursor: data.cursor, limit: 25 });
      const entries = (await Promise.all(page.blobs.map(async blob => {
        const item = await read(blob.pathname);
        if (!item) return null;
        const entry = { name: item.value.name, date: [item.value.lastActiveAt, item.value.lastSessionAt, item.value.date].filter(Boolean).sort().at(-1) ?? null };
        if (data.group === "guests") return entry;
        const id = digest(item.value.name.toLocaleLowerCase("id"));
        const [role, tags] = await Promise.all([roleFor(id), specialGrants({ kind: "user", id })]);
        return { ...entry, role, tags: [...tags] };
      }))).filter(Boolean);
      return answer({ entries, cursor: page.hasMore ? page.cursor : null });
    }
    if (action === "set-account-tag") {
      if (await accountRole(request) !== "admin") return answer({ message: "Hanya admin yang dapat mengubah tag akun." }, 403);
      const username = typeof data.username === "string" ? data.username.trim().normalize("NFKC") : "";
      const id = digest(username.toLocaleLowerCase("id"));
      if (id === session.id || typeof data.enabled !== "boolean") return answer({ message: "Pilih akun member atau moderator." }, 400);
      const groupId = typeof data.tag === "string" ? data.tag.trim().toLowerCase() : "";
      if (!(await specialGroups()).some(group => group.id === groupId)) return answer({ message: "Tag tidak ditemukan." }, 404);
      if (!await read(userPath(id))) return answer({ message: "Username belum terdaftar." }, 404);
      const path = specialGrantPrefix(id) + groupId + ".json";
      for (let attempt = 0; attempt < 3; attempt++) {
        const current = await read(path, true);
        const date = new Date().toISOString();
        try {
          await write(path, data.enabled ? { grantedAt: date } : { revokedAt: date }, current);
          return answer({ tag: groupId, enabled: data.enabled });
        } catch (error) {
          if (attempt === 2) throw error;
        }
      }
    }
    if (action === "set-role") {
      if (await accountRole(request) !== "admin") return answer({ message: "Hanya admin yang dapat mengubah peran." }, 403);
      const username = typeof data.username === "string" ? data.username.trim().normalize("NFKC") : "";
      const id = digest(username.toLocaleLowerCase("id"));
      if (!["member", "moderator"].includes(data.role) || id === session.id) return answer({ message: "Pilih akun member atau moderator." }, 400);
      if (!await read(userPath(id))) return answer({ message: "Username belum terdaftar." }, 404);
      const path = moderatorPath(id);
      await write(path, { role: data.role }, await read(path, true));
      return answer({ role: data.role });
    }
    if (action === "logout") return answer({}, 200, sessionHeaders());
    if (action === "progress") {
      if (session?.kind !== "user" || session.name !== data.username) return answer({ message: "Sesi akun berakhir. Masuk lagi untuk menyimpan progres." }, 401);
      if (typeof data.packageId !== "string" || !packagePattern.test(data.packageId) || !validProgress(data.record)) {
        return answer({ message: "Data progres tidak valid." }, 400);
      }
      const path = root + "progress/" + session.id + ".json";
      for (let attempt = 0; attempt < 4; attempt++) {
        const previous = await read(path, true);
        const packages = previous?.value ?? {};
        const current = packages[data.packageId];
        if (current?.version !== data.version) return answer({ message: "Progres paket ini sudah berubah di perangkat lain. Masuk ulang untuk memuat versi terbaru." }, 409);
        const version = randomBytes(12).toString("hex");
        const record = { version, history: data.record.history.map(({ id, date, correct, total }) => ({ id, date, correct, total })) };
        for (const key of ["attempt", "result"]) {
          if (!data.record[key]) continue;
          const { ids, cursor, answers, checked, flagged } = data.record[key];
          record[key] = { ids, cursor, answers, checked, flagged };
        }
        packages[data.packageId] = record;
        try {
          await write(path, packages, previous);
          return answer({ version });
        } catch (error) {
          if (attempt === 3) throw error;
        }
      }
    }
    if (!["login", "register", "guest", "bootstrap"].includes(action)) return answer({ message: "Aksi tidak dikenal." }, 400);
    if (!await limitAuth(request)) return answer({ message: "Terlalu banyak percobaan. Coba lagi dalam beberapa menit." }, 429);
    if (action === "bootstrap") {
      if (!authorized(request, process.env.ADMIN_KEY.trim())) return answer({ message: "Kunci admin lama salah." }, 401);
      if (await read(ownerPath)) return answer({ message: "Akun admin sudah dibuat. Gunakan halaman masuk biasa." }, 409);
    }
    if (action === "register" || action === "guest") {
      const settings = await read(settingsPath);
      if (!settings) return answer({ message: "Kode akses belum disetel oleh admin." }, 403);
      if (typeof data.code !== "string" || data.code.length > 64 || !same(sign("access", data.code.trim()), settings.value.code)) {
        return answer({ message: "Kode akses salah." }, 403);
      }
    }
    if (action === "guest") {
      const name = typeof data.guestName === "string" ? data.guestName.trim().normalize("NFKC").replace(/ +/g, " ") : "";
      if (!/^[\p{L}\p{N}][\p{L}\p{M}\p{N} .’'-]{1,39}$/u.test(name)) {
        return answer({ message: "Isi nama tamu dengan 2–40 karakter." }, 400);
      }
      const date = new Date();
      // Ascending blob paths put recent guest sessions first.
      const stamp = String(9999999999999 - date.getTime()).padStart(13, "0");
      const id = stamp + "-" + randomBytes(12).toString("hex");
      const path = guestLogPrefix + id + ".json";
      await write(path, { name, date: date.toISOString() }, null);
      return answer({ kind: "guest", name }, 200, openSession("guest", name, id));
    }
    const name = typeof data.username === "string" ? data.username.trim().normalize("NFKC") : "";
    const password = typeof data.password === "string" ? data.password : "";
    if (!/^[\p{L}\p{N}][\p{L}\p{N}_.-]{2,29}$/u.test(name) || password.length < 8 || password.length > 128) {
      return answer({ message: "Username 3–30 karakter dan password minimal 8 karakter." }, 400);
    }
    const id = digest(name.toLocaleLowerCase("id"));
    const path = userPath(id);
    const old = await read(path);
    if (action === "register" || (action === "bootstrap" && !old)) {
      if (old) return answer({ message: "Username sudah dipakai." }, 409);
      const salt = randomBytes(16).toString("hex");
      const hash = (await derive(password, salt, 64)).toString("hex");
      try {
        await write(path, { name, salt, hash, lastSessionAt: new Date().toISOString() }, null);
      } catch (error) {
        if (await read(path)) return answer({ message: "Username sudah dipakai." }, 409);
        throw error;
      }
      if (action === "bootstrap") await write(ownerPath, { id }, null);
      return answer({ kind: "user", name, role: action === "bootstrap" ? "admin" : "member", packages: {} }, 201, openSession("user", name, id));
    }
    const hash = (await derive(password, old?.value.salt ?? "unused-account-salt", 64)).toString("hex");
    if (!old || !same(hash, old.value.hash)) return answer({ message: "Username atau password salah." }, 401);
    if (action === "bootstrap") await write(ownerPath, { id }, null);
    await recordLastSession(path, new Date().toISOString());
    const packages = (await read(root + "progress/" + id + ".json"))?.value ?? {};
    return answer({ kind: "user", name: old.value.name, role: await roleFor(id), packages }, 200, openSession("user", old.value.name, id));
  } catch (error) {
    const reason = String(error.message ?? "").replace(/https?:\/\/\S+/g, "[URL]").replace(/[a-z0-9_-]{24,}/gi, "[id]").slice(0, 180);
    console.error("Account request failed", error.name, reason);
    return answer({ message: "Layanan akun belum dapat memproses permintaan. Coba lagi." }, 503);
  }
}
