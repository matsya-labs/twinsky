// Twinsky engine: turns chat export files into one timeline. Pure logic, no DOM.
// Port of the Python reference pipeline in ../twinsky/ (kept for the parity test).
//
//   readFile(blob, path, settings) -> [{path, format, size, note, msgs}]   one entry per chat file
//   build(settings, sources)      -> {data, report, stats}                 the viewer data
//
// A stored message keeps the raw sender handles, so a change of names or handles in the
// settings applies on the next build without reading the files again. Mail, SMS and
// Hangouts files are pre-filtered at read time (only items that involve a known handle
// are kept); for those a handle added later needs the file to be added again.

export const KINDS = ["text", "media", "call", "deleted", "system", "email"];
export const SOURCES = ["whatsapp", "sms", "gtalk", "hangouts", "email", "sametime", "hike"];
const TOLERANCE = 120; // seconds; WhatsApp only has minute precision
const PRIORITY = { hangouts: 0, gtalk: 1, sms: 1, email: 1, whatsapp: 2, hike: 2, sametime: 3 }; // lower wins
const SKIP_NOTES = {
  encrypted: "Looks encrypted, skipped (Hike backup?)",
  binary: "Unknown binary file, skipped",
  sqlite: "SQLite database, no reader yet (decrypted Hike?)",
  zip64: "Zip file too large to open here; unzip it and add the files inside",
};

// ------------------------------------------------------------------ text helpers
const INVISIBLE = /[\u200B\u200E\u200F\u202A-\u202E\uFEFF]/g;
const LINES = /\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/;

export function clean(s) {
  return (s || "").normalize("NFC").replace(INVISIBLE, "").replace(/[\u202F\u00A0]/g, " ").trim();
}

function splitLines(s) {
  const out = s.split(LINES);
  if (out.length && out[out.length - 1] === "") out.pop();
  return out;
}

const NAMED = {
  amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: "\u00A0", copy: "©", reg: "®", trade: "™",
  hellip: "…", mdash: "—", ndash: "–", lsquo: "‘", rsquo: "’", ldquo: "“", rdquo: "”", laquo: "«",
  raquo: "»", bull: "•", middot: "·", euro: "€", pound: "£", yen: "¥", cent: "¢", deg: "°", times: "×",
  auml: "ä", ouml: "ö", uuml: "ü", Auml: "Ä", Ouml: "Ö", Uuml: "Ü", szlig: "ß", eacute: "é", egrave: "è",
  agrave: "à", aacute: "á", ccedil: "ç", iacute: "í", oacute: "ó", uacute: "ú", ntilde: "ñ", shy: "\u00AD",
  zwj: "\u200D", zwnj: "\u200C", lrm: "\u200E", rlm: "\u200F", ensp: "\u2002", emsp: "\u2003", thinsp: "\u2009",
};

export function unescapeHtml(s) {
  return s.replace(/&(#\d+|#[xX][0-9a-fA-F]+|[A-Za-z]+);?/g, (all, e) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return n > 0 && n <= 0x10FFFF ? String.fromCodePoint(n) : all;
    }
    return NAMED[e] ?? all;
  });
}

export function htmlToText(s) {
  s = s.replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, "");
  s = s.replace(/<\s*(br|\/p|\/div|\/tr|\/li|\/h\d)\b[^>]*>/gi, "\n");
  s = unescapeHtml(s.replace(/<[^>]+>/g, ""));
  return splitLines(s).map(l => l.trim()).join("\n");
}

function casefold(s) { return s.toLowerCase().replace(/ß/g, "ss").replace(/ς/g, "σ"); }

function dedupKey(m) {
  if (m.kind === "media") return "<media>";
  if (m.kind === "call") return "<call>";
  if (m.kind === "deleted") return "<deleted>";
  return casefold(clean((m.sub || "") + " " + m.body)).split(/\s+/).filter(Boolean).join(" ");
}

// ------------------------------------------------------------------ settings
const PHONE = /^[\d\s+()\-./]+$/;

export function normHandle(handle) {
  const h = String(handle).trim().toLowerCase().split(/\s+/).filter(Boolean).join(" ");
  if (h.includes("@")) return h.split("/")[0]; // strip XMPP resource
  const digits = h.replace(/\D/g, "");
  if (digits.length >= 8 && PHONE.test(h)) return "tel:" + digits.slice(-10); // ignore country code
  return h;
}

export class Config {
  constructor(settings) {
    const people = settings.people || {};
    this.names = { me: people.me?.name || "Me", her: people.her?.name || "Her" };
    this.handles = new Map();
    for (const who of ["me", "her"]) {
      const p = people[who] || {};
      for (const h of [p.name || "", ...(p.handles || [])]) if (String(h).trim()) this.handles.set(normHandle(h), who);
    }
    this.stays = settings.stays || [];
    this.visits = settings.visits || [];
  }

  /** Map any handle (name, email, phone, account id) to "me" / "her". */
  who(...candidates) {
    for (const c of candidates) {
      if (c) { const w = this.handles.get(normHandle(c)); if (w) return w; }
    }
    return null;
  }

  known(...candidates) { return this.who(...candidates) !== null; }
}

// ------------------------------------------------------------------ time
const DAY = 86400;
const dtf = new Map();
const offsets = new Map();

function formatter(tz) {
  let f = dtf.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "numeric",
      day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    dtf.set(tz, f);
  }
  return f;
}

/** UTC offset in seconds of a timezone at a UTC instant (cached per UTC hour). */
export function offsetAt(tz, t) {
  let cache = offsets.get(tz);
  if (!cache) offsets.set(tz, cache = new Map());
  const hour = Math.floor(t / 3600);
  let o = cache.get(hour);
  if (o === undefined) {
    const p = {};
    for (const { type, value } of formatter(tz).formatToParts(hour * 3600 * 1000)) p[type] = +value;
    o = Date.UTC(p.year, p.month - 1, p.day, p.hour % 24, p.minute, p.second) / 1000 - hour * 3600;
    cache.set(hour, o);
  }
  return o;
}

/** Wall-clock time (seconds, as if UTC) in tz -> UTC seconds. Ambiguous and skipped times
 *  take the offset before the change, like Python's zoneinfo with fold=0. */
export function toUtc(wall, tz) {
  const pre = offsetAt(tz, wall - DAY), post = offsetAt(tz, wall + DAY);
  for (const o of [pre, post]) if (offsetAt(tz, wall - o) === o) return wall - o;
  return wall - pre;
}

function wallSec(y, mo, d, h = 0, mi = 0, s = 0) {
  const ms = Date.UTC(y, mo - 1, d, h, mi, s);
  const dt = new Date(ms);
  if (y < 1970 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return ms / 1000;
}

function dateSec(iso) { // "YYYY-MM-DD" -> midnight UTC
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso || "");
  return m ? Date.UTC(+m[1], m[2] - 1, +m[3]) / 1000 : null;
}

export class Locations {
  constructor(cfg) {
    this.stays = cfg.stays.map(s => [dateSec(s.from), s.who, s.tz]).filter(s => s[0] !== null && s[2])
      .sort((a, b) => a[0] - b[0] || cmp(a[1], b[1]) || cmp(a[2], b[2]));
    this.visits = cfg.visits.map(v => [dateSec(v.from), dateSec(v.to), v.who, v.tz])
      .filter(v => v[0] !== null && v[1] !== null && v[3]).map(v => [v[0], v[1] + DAY, v[2], v[3]]);
  }

  where(who, t) {
    let tz = this.stays.length ? this.stays[0][2] : "UTC";
    for (const [start, w, z] of this.stays) if (start <= t && (w === who || w === "both")) tz = z;
    for (const [a, b, w, z] of this.visits) if (a <= t && t < b && (w === who || w === "both")) tz = z;
    return tz;
  }

  /** [[epoch, tz]] change points, for the viewer. */
  segments(who) {
    const pts = [...new Set([...this.stays.map(s => s[0]), ...this.visits.map(v => v[0]), ...this.visits.map(v => v[1])])]
      .sort((a, b) => a - b);
    const out = [];
    for (const p of pts) {
      const z = this.where(who, p);
      if (!out.length || out[out.length - 1][1] !== z) out.push([p, z]);
    }
    return out;
  }

  /** Every timezone named in the settings, in order of first use: the candidates for an export. */
  zones() {
    return [...new Set([...this.stays.map(s => s[2]), ...this.visits.map(v => v[3])])];
  }
}

function cmp(a, b) { return a < b ? -1 : a > b ? 1 : 0; }

function bisectLeft(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (arr[mid] < x) lo = mid + 1; else hi = mid; }
  return lo;
}

function bisectRight(arr, x) {
  let lo = 0, hi = arr.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (x < arr[mid]) hi = mid; else lo = mid + 1; }
  return lo;
}

// ------------------------------------------------------------------ bytes and files
const SKIP_EXT = new Set(["jpg", "jpeg", "png", "gif", "webp", "heic", "mp4", "3gp", "mov", "opus", "mp3", "aac",
  "m4a", "pdf", "vcf", "css", "js", "ico", "svg", "wav", "ogg", "webm", "avi", "mkv"]);

function bytesToBinary(u8) { // one char per byte, for header and boundary parsing
  let s = "";
  for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000));
  return s;
}

function binaryToBytes(s) {
  const u8 = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) u8[i] = s.charCodeAt(i) & 0xFF;
  return u8;
}

function decodeBytes(u8, charset) {
  let label = (charset || "utf-8").trim().toLowerCase().replace(/^["']|["']$/g, "");
  if (label === "utf8") label = "utf-8";
  try { return new TextDecoder(label).decode(u8); } catch { return new TextDecoder("utf-8").decode(u8); }
}

async function textOf(blob) {
  const u8 = new Uint8Array(await blob.arrayBuffer());
  if (u8[0] === 0xFF && u8[1] === 0xFE) return new TextDecoder("utf-16le").decode(u8.subarray(2));
  if (u8[0] === 0xFE && u8[1] === 0xFF) return new TextDecoder("utf-16be").decode(u8.subarray(2));
  return new TextDecoder("utf-8").decode(u8); // drops a UTF-8 BOM
}

/** Format of an export file, judged by its content. null = not a chat file. */
export function detect(head, name) {
  const base = name.split("/").pop();
  const ext = base.includes(".") ? base.split(".").pop().toLowerCase() : "";
  if (SKIP_EXT.has(ext) || base.startsWith(".")) return null;
  if (!head.length) return null;
  if (head[0] === 0x50 && head[1] === 0x4B && head[2] === 0x03 && head[3] === 0x04) return "zip";
  if (bytesToBinary(head.subarray(0, 16)) === "SQLite format 3\0") return "sqlite";
  let text;
  if ((head[0] === 0xFF && head[1] === 0xFE) || (head[0] === 0xFE && head[1] === 0xFF)) {
    text = new TextDecoder(head[0] === 0xFF ? "utf-16le" : "utf-16be").decode(head.subarray(2));
  } else if (head.subarray(0, 1024).includes(0)) {
    return new Set(head.subarray(0, 4096)).size > 240 ? "encrypted" : "binary";
  } else {
    text = new TextDecoder("utf-8").decode(head);
  }
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
  const low = text.slice(0, 4000).toLowerCase();
  if (low.includes("<smses")) return "sms";
  if (text.startsWith("From ")) return "mbox";
  if (ext === "eml" || (/^(from|date|subject): /im.test(text.slice(0, 3000))
      && /^(message-id|mime-version|received): /im.test(text.slice(0, 5000)))) return "eml";
  if (text.trimStart().startsWith("{") && (text.includes('"conversations"') || text.includes('"conversation_state"'))) return "hangouts";
  if (low.includes("<html") || low.includes("<!doctype html")) return "sametime";
  let n = 0;
  for (const l of splitLines(text).slice(0, 200)) if (WA_LINE.test(l)) n++;
  return n >= 3 ? "whatsapp" : null;
}

/** Read one picked file (a zip is opened and each chat file inside is read). */
export async function readFile(blob, path, settings, onProgress = () => {}) {
  const cfg = new Config(settings);
  const head = new Uint8Array(await blob.slice(0, 65536).arrayBuffer());
  const format = detect(head, path);
  if (!format) return [];
  if (format === "zip") {
    let entries;
    try { entries = await unzip(blob); } catch (e) {
      return [{ path, format: e.message === "zip64" ? "zip64" : "binary", size: blob.size, note: SKIP_NOTES[e.message === "zip64" ? "zip64" : "binary"], msgs: [] }];
    }
    const out = [];
    for (const e of entries) out.push(...await readFile(await e.blob(), path + "/" + e.name, settings, onProgress));
    return out;
  }
  const entry = { path, format, size: blob.size, note: SKIP_NOTES[format] || "", msgs: [] };
  if (SKIP_NOTES[format]) return [entry];
  onProgress(path);
  const [msgs, note] = await PARSERS[format](blob, path, cfg, onProgress);
  msgs.forEach((m, i) => { m.seq = i; });
  entry.msgs = msgs;
  entry.note = note || "";
  return [entry];
}

// Minimal zip reader: stored and deflated entries, no zip64, no encryption.
async function unzip(blob) {
  const tailLen = Math.min(blob.size, 65557);
  const tail = new DataView(await blob.slice(blob.size - tailLen).arrayBuffer());
  let eocd = -1;
  for (let i = tailLen - 22; i >= 0; i--) if (tail.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("binary");
  const count = tail.getUint16(eocd + 10, true), cdSize = tail.getUint32(eocd + 12, true), cdOff = tail.getUint32(eocd + 16, true);
  if (count === 0xFFFF || cdOff === 0xFFFFFFFF) throw new Error("zip64");
  const cd = new DataView(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer());
  const entries = [];
  for (let p = 0, i = 0; i < count && p + 46 <= cd.byteLength; i++) {
    if (cd.getUint32(p, true) !== 0x02014b50) break;
    const flags = cd.getUint16(p + 8, true), method = cd.getUint16(p + 10, true);
    const csize = cd.getUint32(p + 20, true), nlen = cd.getUint16(p + 28, true);
    const xlen = cd.getUint16(p + 30, true), clen = cd.getUint16(p + 32, true), local = cd.getUint32(p + 42, true);
    if (csize === 0xFFFFFFFF || local === 0xFFFFFFFF) throw new Error("zip64");
    const nameBytes = new Uint8Array(cd.buffer, cd.byteOffset + p + 46, nlen);
    const name = flags & 0x800 ? new TextDecoder().decode(nameBytes) : bytesToBinary(nameBytes);
    p += 46 + nlen + xlen + clen;
    if (name.endsWith("/") || flags & 1 || name.startsWith("__MACOSX/")) continue;
    entries.push({ name, blob: async () => {
      const lh = new DataView(await blob.slice(local, local + 30).arrayBuffer());
      const start = local + 30 + lh.getUint16(26, true) + lh.getUint16(28, true);
      const raw = blob.slice(start, start + csize);
      if (method === 0) return raw;
      if (method !== 8) return new Blob([]);
      return new Response(raw.stream().pipeThrough(new DecompressionStream("deflate-raw"))).blob();
    } });
  }
  return entries.sort((a, b) => cmp(a.name, b.name));
}

// ------------------------------------------------------------------ WhatsApp
// "Export chat" .txt (Android + iOS, English + German). Times are the exporting phone's
// wall clock at export time, so they are floating and resolved later.
const SP = "[ \u202F\u00A0]";
const WA_LINE = new RegExp(
  "^[\u200E\u200F]?\\[?(?<a>\\d{1,2})(?<sep>[./-])(?<b>\\d{1,2})\\k<sep>(?<y>\\d{2,4}),?" + SP + "+" +
  "(?<H>\\d{1,2}):(?<M>\\d{2})(?::(?<S>\\d{2}))?(?:" + SP + "*(?<ap>[AaPp])\\.?" + SP + "?[Mm]\\.?)?" +
  "\\]?[ ]?(?:- )?(?<rest>.*)$");
const OMITTED = new Set(["<media omitted>", "<medien ausgeschlossen>", "<medien weggelassen>", "<image omitted>",
  "<bild weggelassen>", "<video omitted>", "<audio omitted>", "<gif omitted>", "<sticker omitted>",
  "<sticker weggelassen>", "<gif weggelassen>", "<video weggelassen>", "<audio weggelassen>"]);
const ATTACHED = /^(?<f>\S+\.\w{2,4}) \((?:file attached|datei angehängt)\)\s*(?<cap>[\s\S]*)$/i;
const IOS_ATTACHED = /^<(?:attached|anhang): (?<f>[^>]+)>\s*(?<cap>[\s\S]*)$/i;
const DELETED = new Set(["this message was deleted", "you deleted this message",
  "diese nachricht wurde gelöscht", "du hast diese nachricht gelöscht"]);
const CALL = /^(missed (voice|video) call|verpasster (sprach|video)anruf|(voice|video) call|(sprach|video)anruf)/i;
const EDITED = /\s*<(this message was edited|diese nachricht wurde bearbeitet)>$/i;

function classify(body) {
  const b = clean(body).replace(EDITED, "");
  const low = casefold(b);
  if (OMITTED.has(low)) return ["media", "", "media"];
  const m = ATTACHED.exec(b) || IOS_ATTACHED.exec(b);
  if (m) return ["media", m.groups.cap.trim(), m.groups.f];
  if (DELETED.has(low)) return ["deleted", "", null];
  if (CALL.test(b)) return ["call", b, null];
  return ["text", b, null];
}

async function parseWhatsapp(blob) {
  const raw = [];
  for (const line of splitLines(await textOf(blob))) {
    const m = WA_LINE.exec(line);
    if (m) raw.push([m.groups, m.groups.rest]);
    else if (raw.length) raw[raw.length - 1][1] += "\n" + line; // multi-line message
  }
  // dd/mm vs mm/dd: decided by whichever field ever exceeds 12 (default: day first)
  const dayfirst = !(raw.some(([g]) => +g.b > 12) && !raw.some(([g]) => +g.a > 12));
  const out = [];
  let bad = 0;
  for (const [g, rest] of raw) {
    const [d, mo] = dayfirst ? [+g.a, +g.b] : [+g.b, +g.a];
    let y = +g.y; if (y < 100) y += 2000;
    let hour = +g.H;
    if (g.ap) hour = hour % 12 + (g.ap.toLowerCase() === "p" ? 12 : 0);
    const loc = wallSec(y, mo, d, hour, +g.M, +(g.S || 0));
    if (loc === null) { bad++; continue; }
    const msg = { src: "whatsapp", loc, utc: null, prec: g.S ? 1 : 60, kind: "text", body: "", who: null };
    const i = rest.indexOf(": ");
    const name = i >= 0 ? clean(rest.slice(0, i)) : "";
    if (i >= 0 && name.length <= 40 && !name.includes("\n")) {
      msg.who = [name];
      [msg.kind, msg.body, msg.att] = classify(rest.slice(i + 2));
    } else {
      msg.who = "system"; msg.kind = "system"; msg.body = clean(rest);
    }
    if (!msg.att) delete msg.att;
    out.push(msg);
  }
  const notes = [];
  if (!dayfirst) notes.push("month-first dates");
  if (bad) notes.push(`${bad} lines with an impossible date skipped`);
  return [out, notes.join("; ")];
}

// ------------------------------------------------------------------ SMS Backup & Restore XML
const XML_ATTR = /([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function xmlAttrs(s) {
  const a = {};
  for (const m of s.matchAll(XML_ATTR)) a[m[1]] = unescapeHtml(m[2] ?? m[3]);
  return a;
}

function v(a, k) { const x = a[k]; return x === undefined || x === "" || x === "null" ? null : x; }

function smsTs(ms) { ms = +ms; if (ms < 1e11) ms *= 1000; return ms / 1000; } // some MMS dates are in seconds

async function parseSms(blob, path, cfg) {
  const text = await textOf(blob);
  const out = [];
  let skipped = 0;
  const rx = /<sms\b((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>|<mms\b((?:[^>"']|"[^"]*"|'[^']*')*)>([\s\S]*?)<\/mms>/g;
  for (const m of text.matchAll(rx)) {
    if (m[1] !== undefined) {
      const a = xmlAttrs(m[1]);
      if (!cfg.known(v(a, "address"))) { skipped++; continue; }
      if (a.type !== "1" && a.type !== "2") continue;
      out.push({ src: "sms", utc: smsTs(a.date), loc: null, prec: 1, kind: "text", body: clean(v(a, "body") || ""),
        sms: { dir: a.type === "1" ? "in" : "out", addr: [v(a, "address")] } });
    } else {
      const a = xmlAttrs(m[2]);
      const addrs = (v(a, "address") || "").split("~");
      if (!addrs.some(x => cfg.known(x))) { skipped++; continue; }
      if (a.msg_box !== "1" && a.msg_box !== "2") continue;
      const texts = [], media = [];
      for (const p of m[3].matchAll(/<part\b((?:[^>"']|"[^"]*"|'[^']*')*?)\/?>/g)) {
        const pa = xmlAttrs(p[1]), ct = pa.ct || "";
        if (ct === "text/plain") texts.push(v(pa, "text") || "");
        else if (["image", "video", "audio"].includes(ct.split("/")[0])) media.push(v(pa, "cl") || v(pa, "name") || ct);
      }
      const msg = { src: "sms", utc: smsTs(a.date), loc: null, prec: 1, kind: media.length ? "media" : "text",
        body: clean(texts.join("\n")), sms: { dir: a.msg_box === "1" ? "in" : "out", addr: addrs } };
      if (media.length) msg.att = media.join(", ");
      out.push(msg);
    }
  }
  return [out, skipped ? `${skipped} messages with other contacts ignored` : ""];
}

// ------------------------------------------------------------------ Hangouts (Takeout JSON, both layouts)
function* conversations(data) {
  for (const c of data.conversations || []) {
    const conv = c.conversation?.conversation || {};
    yield [conv.participant_data || [], c.events || []];
  }
  for (const c of data.conversation_state || []) {
    const st = c.conversation_state || {};
    yield [st.conversation?.participant_data || [], st.event || []];
  }
}

async function parseHangouts(blob, path, cfg) {
  let data;
  try { data = JSON.parse(await textOf(blob)); } catch { return [[], "Not valid JSON, skipped"]; }
  const out = [];
  let groups = 0, others = 0;
  for (const [participants, events] of conversations(data)) {
    const people = new Map(participants.map(p => [p.id?.gaia_id, p.fallback_name]));
    if (people.size > 2) { groups++; continue; }
    const pp = [...people].map(([g, n]) => [g, n].filter(Boolean));
    if (!pp.every(c => cfg.known(...c))) { others++; continue; } // a one-to-one chat with someone else
    for (const ev of events) {
      const gaia = ev.sender_id?.gaia_id;
      const msg = { src: "hangouts", utc: +ev.timestamp / 1e6, loc: null, prec: 1, kind: "text", body: "",
        who: [gaia, people.get(gaia)].filter(Boolean), pp };
      if (ev.event_type === "REGULAR_CHAT_MESSAGE") {
        const content = ev.chat_message?.message_content || {};
        msg.body = clean((content.segment || []).map(s => s.type === "LINE_BREAK" ? "\n" : s.text || "").join(""));
        const media = (content.attachment || []).map(a => {
          const t = a.embed_item?.type || [];
          return t.length ? t[0].replace("PLUS_", "").toLowerCase() : "attachment";
        }).join(", ");
        if (media) { msg.kind = "media"; msg.att = media; }
      } else if (ev.event_type === "HANGOUT_EVENT") {
        const h = ev.hangout_event || {};
        if (h.event_type !== "END_HANGOUT") continue;
        msg.kind = "call";
        msg.body = `Hangouts call · ${Math.round(+(h.hangout_duration_secs || 0) / 60)} min`;
      } else continue;
      out.push(msg);
    }
  }
  const notes = [];
  if (groups) notes.push(`${groups} group conversations ignored`);
  if (others) notes.push(`${others} conversations with other people ignored`);
  return [out, notes.join("; ")];
}

// ------------------------------------------------------------------ Sametime (saved HTML transcripts)
// PROVISIONAL: built from a synthetic sample. Check against a redacted real transcript.
const ST_TIME = "(?<H>\\d{1,2}):(?<M>\\d{2})(?::(?<S>\\d{2}))?\\s?(?<ap>[AaPp][Mm])?";
const ST_DATE = "(?:(?<d>\\d{1,2})[./](?<mo>\\d{1,2})[./](?<y>\\d{2,4})\\s+)?";
const ST_SHAPES = [
  new RegExp("^(?<name>[^:\\[\\]()]{1,60}?)\\s*\\(" + ST_DATE + ST_TIME + "\\)\\s*:\\s?(?<text>.*)$"),
  new RegExp("^\\[?" + ST_DATE + ST_TIME + "\\]?\\s+(?<name>[^:\\[\\]]{1,60}?):\\s?(?<text>.*)$"),
];
const MONTHS = Object.fromEntries("january february march april may june july august september october november december"
  .split(" ").map((m, i) => [m, i + 1]));
const ST_DATES = [
  [/(\d{4})-(\d{2})-(\d{2})/g, g => [+g[1], +g[2], +g[3]]],
  [/\b(\d{1,2})[./](\d{1,2})[./](\d{4})\b/g, g => [+g[3], +g[2], +g[1]]],
  [/\b(\d{1,2})\s+([A-Za-z]+)\s+(\d{4})/g, g => [+g[3], MONTHS[g[2].toLowerCase()], +g[1]]],
  [/\b([A-Za-z]+)\s+(\d{1,2}),?\s+(\d{4})/g, g => [+g[3], MONTHS[g[1].toLowerCase()], +g[2]]],
  [/(20\d\d)(\d{2})(\d{2})/g, g => [+g[1], +g[2], +g[3]]],
];

function findDate(text) {
  for (const [rx, conv] of ST_DATES) {
    for (const g of text.matchAll(rx)) {
      const [y, mo, d] = conv(g);
      if (mo && wallSec(y, mo, d) !== null) return [y, mo, d];
    }
  }
  return null;
}

async function parseSametime(blob, path) {
  const lines = splitLines(htmlToText(await textOf(blob))).filter(Boolean);
  let day = null;
  for (const l of lines.slice(0, 15)) { // header area
    if (!ST_SHAPES.some(rx => rx.test(l)) && (day = findDate(l))) break;
  }
  day = day || findDate(path.split("/").pop());
  if (!day) return [[], "No date found in the header or the file name"];
  let base = wallSec(...day);
  const out = [];
  let prev = null;
  for (const l of lines) {
    let m = null;
    for (const rx of ST_SHAPES) if ((m = rx.exec(l))) break;
    if (!m) { if (out.length) out[out.length - 1].body += "\n" + clean(l); continue; }
    const g = m.groups;
    let hour = +g.H;
    if (g.ap) hour = hour % 12 + (g.ap[0].toLowerCase() === "p" ? 12 : 0);
    if (g.y) {
      let y = +g.y; if (y < 100) y += 2000;
      base = wallSec(y, +g.mo, +g.d) ?? base;
    }
    let t = base + hour * 3600 + +g.M * 60 + +(g.S || 0);
    if (prev !== null && !g.y && t < prev - 3600) { base += DAY; t += DAY; } // crossed midnight
    prev = t;
    out.push({ src: "sametime", loc: t, utc: null, prec: g.S ? 1 : 60, kind: "text", body: clean(g.text), who: [g.name.trim()] });
  }
  return [out, "Provisional reader"];
}

// ------------------------------------------------------------------ mail: mbox and .eml
// Gmail Takeout mbox holds emails and old Google Talk chats (label "Chat"). Only mail
// between the two of you is kept; everything else is skipped after reading its headers.
const XMSG = /<cli:message\b([^>]*)>([\s\S]*?)<\/cli:message>/g;
const XBODY = /<cli:body>([\s\S]*?)<\/cli:body>/;
const QUOTE_START = new RegExp(
  "^\\s*(On .{5,200} wrote:|Am .{5,200} schrieb .{1,200}:|-{2,}\\s*(Original Message|Ursprüngliche Nachricht)\\s*-{2,}" +
  "|(From|Von): .+|-- )\\s*$", "i");
const EMAIL = /[^\s<>,;:"'()[\]]+@[^\s<>,;:"'()[\]]+/g;
const TZ_NAMES = { UT: 0, UTC: 0, GMT: 0, Z: 0, EST: -5, EDT: -4, CST: -6, CDT: -5, MST: -7, MDT: -6, PST: -8, PDT: -7 };
const MON = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

function splitHead(bin) {
  const m = /\r?\n\r?\n/.exec(bin);
  const head = m ? bin.slice(0, m.index) : bin, body = m ? bin.slice(m.index + m[0].length) : "";
  const headers = new Map();
  for (const line of head.replace(/\r?\n[ \t]+/g, " ").split(/\r?\n/)) {
    const i = line.indexOf(":");
    if (i > 0) { const k = line.slice(0, i).trim().toLowerCase(); if (!headers.has(k)) headers.set(k, line.slice(i + 1).trim()); }
  }
  return { headers, body };
}

function decodeWords(bin) { // RFC 2047 encoded words; raw 8-bit headers are read as UTF-8
  const s = bin.replace(/(=\?[^?]+\?[BbQq]\?[^?]*\?=)\s+(?==\?)/g, "$1");
  const parts = [];
  let last = 0;
  for (const m of s.matchAll(/=\?([^?*]+)(?:\*[^?]*)?\?([BbQq])\?([^?]*)\?=/g)) {
    parts.push(decodeBytes(binaryToBytes(s.slice(last, m.index)), "utf-8"));
    let bytes;
    if (m[2].toUpperCase() === "B") { try { bytes = binaryToBytes(atob(m[3].replace(/[^A-Za-z0-9+/=]/g, ""))); } catch { bytes = binaryToBytes(m[3]); } }
    else bytes = binaryToBytes(m[3].replace(/_/g, " ").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
    parts.push(decodeBytes(bytes, m[1]));
    last = m.index + m[0].length;
  }
  parts.push(decodeBytes(binaryToBytes(s.slice(last)), "utf-8"));
  return parts.join("");
}

function headerParams(value) {
  const [type, ...rest] = (value || "").split(";");
  const params = {};
  for (const m of rest.join(";").matchAll(/([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;\s]+))/g)) {
    let k = m[1].toLowerCase(), val = m[2] !== undefined ? m[2].replace(/\\(.)/g, "$1") : m[3];
    if (k.endsWith("*")) { // RFC 2231: charset''percent-encoded
      k = k.replace(/\*\d*\*?$/, "");
      const x = /^([^']*)'[^']*'(.*)$/.exec(val);
      val = x ? decodeBytes(binaryToBytes(x[2].replace(/%([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)))), x[1] || "utf-8") : val;
      params[k] = (params[k] && !x ? params[k] : "") + val;
    } else if (!(k in params)) params[k] = val;
  }
  return { type: type.trim().toLowerCase(), params };
}

function parseMime(bin, depth = 0) {
  const { headers, body } = splitHead(bin);
  const ct = headerParams(headers.get("content-type") || "text/plain");
  const part = { headers, ct, body };
  if (ct.type.startsWith("multipart/") && ct.params.boundary && depth < 8) {
    const b = "--" + ct.params.boundary;
    const chunks = body.split(new RegExp("(?:^|\\r?\\n)" + b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "(?:--)?[ \\t]*(?:\\r?\\n|$)"));
    part.children = chunks.slice(1).filter(c => c.trim()).map(c => parseMime(c, depth + 1));
  }
  return part;
}

function leaves(part, out = []) {
  if (part.children) part.children.forEach(c => leaves(c, out));
  else out.push(part);
  return out;
}

function partBytes(part) {
  const enc = (part.headers.get("content-transfer-encoding") || "").trim().toLowerCase();
  if (enc === "base64") {
    try { return binaryToBytes(atob(part.body.replace(/[^A-Za-z0-9+/=]/g, ""))); } catch { return binaryToBytes(part.body); }
  }
  if (enc === "quoted-printable") {
    return binaryToBytes(part.body.replace(/=\r?\n/g, "").replace(/=([0-9A-Fa-f]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16))));
  }
  return binaryToBytes(part.body);
}

function partText(part) { return decodeBytes(partBytes(part), part.ct.params.charset); }

function filename(part) {
  const cd = headerParams(part.headers.get("content-disposition") || "");
  const name = cd.params.filename || part.ct.params.name;
  return name ? decodeWords(name) : null;
}

function isAttachment(part) {
  return /^\s*attachment/i.test(part.headers.get("content-disposition") || "");
}

function mailDate(value) {
  const m = /(\d{1,2})\s+([A-Za-z]{3})[a-z]*\s+(\d{2,4})\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*([+-]\d{4}|[A-Za-z]{1,5})?/.exec(value || "");
  if (!m || !MON[m[2].toLowerCase()]) return [null, null];
  let y = +m[3]; if (y < 50) y += 2000; else if (y < 100) y += 1900;
  const wall = wallSec(y, MON[m[2].toLowerCase()], +m[1], +m[4], +m[5], +(m[6] || 0));
  if (wall === null) return [null, null];
  const z = m[7];
  if (!z || z === "-0000") return [null, wall]; // no zone: floating
  if (/^[+-]\d{4}$/.test(z)) {
    const sign = z[0] === "-" ? -1 : 1;
    return [wall - sign * (+z.slice(1, 3) * 3600 + +z.slice(3) * 60), null];
  }
  const h = TZ_NAMES[z.toUpperCase()];
  return h === undefined ? [null, wall] : [wall - h * 3600, null];
}

export function stripQuoted(text) {
  const keep = [];
  for (const line of splitLines(text)) {
    if (QUOTE_START.test(line)) break;
    if (!line.trimStart().startsWith(">")) keep.push(line);
  }
  return keep.join("\n").trim();
}

function chatMessages(root, headers, cfg, out) {
  let xml = null;
  for (const p of leaves(root)) {
    if (!p.ct.type.startsWith("text/")) continue;
    const t = partText(p);
    if (t.includes("<cli:message")) { xml = t; break; }
  }
  if (xml === null) return false;
  const [utc, loc] = mailDate(headers.get("date"));
  const found = [...xml.matchAll(XMSG)].map(m => [xmlAttrs(m[1]), m[2]]);
  const pp = [...new Set(found.flatMap(([a]) => ["from", "to"].map(k => (a[k] || "").split("/")[0]).filter(Boolean)))];
  if (!pp.every(h => cfg.known(h))) return true; // a chat with someone else
  for (const [a, inner] of found) {
    const body = XBODY.exec(inner);
    const from = (a.from || "").split("/")[0];
    if (!from || !body) continue;
    const stamp = a["int:time-stamp"];
    out.push({ src: "gtalk", utc: stamp ? +stamp / 1000 : utc, loc: stamp ? null : loc, prec: 1, kind: "text",
      body: clean(unescapeHtml(body[1])), who: [from], pp: pp.map(h => [h]) });
  }
  return true;
}

function oneMail(bin, cfg, out) {
  const { headers } = splitHead(bin);
  const from = (decodeWords(headers.get("from") || "").match(EMAIL) || [])[0];
  const rcpts = ["to", "cc"].flatMap(h => decodeWords(headers.get(h) || "").match(EMAIL) || []);
  const subject = decodeWords(headers.get("subject") || "");
  const labels = (headers.get("x-gmail-labels") || "").split(",").map(l => l.trim().toLowerCase());
  const chatty = labels.includes("chat") || labels.includes("chats") || subject.toLowerCase().includes("chat");
  if (!chatty && !(cfg.known(from) && rcpts.some(r => cfg.known(r)))) return; // skipped unread
  const root = parseMime(bin);
  if (chatty && chatMessages(root, headers, cfg, out)) return;
  if (!(cfg.known(from) && rcpts.some(r => cfg.known(r)))) return;
  const all = leaves(root);
  const body = all.find(p => p.ct.type === "text/plain" && !isAttachment(p))
    || all.find(p => p.ct.type === "text/html" && !isAttachment(p));
  let text = "";
  if (body) { text = partText(body); if (body.ct.type === "text/html") text = htmlToText(text); }
  const files = all.filter(p => p !== body).map(filename).filter(Boolean);
  const [utc, loc] = mailDate(headers.get("date"));
  const msg = { src: "email", utc, loc, prec: 1, kind: "email", sub: clean(subject), body: clean(stripQuoted(text)),
    mail: { from: [from], rcpts } };
  if (files.length) msg.att = files.join(", ");
  out.push(msg);
}

async function parseMbox(blob, path, cfg, onProgress) {
  const out = [];
  let seen = 0, buf = "", pos = 0;
  const CHUNK = 4 << 20;
  const flush = final => {
    // messages start at a line beginning with "From "
    const starts = [];
    const rx = /(?:^|\n)From [^\n]*\n/g;
    for (const m of buf.matchAll(rx)) starts.push([m.index + (m[0][0] === "\n" ? 1 : 0), m.index + m[0].length]);
    const usable = final ? starts.length : starts.length - 1;
    for (let i = 0; i < usable; i++) {
      const end = i + 1 < starts.length ? starts[i + 1][0] : buf.length;
      seen++;
      oneMail(buf.slice(starts[i][1], end), cfg, out);
    }
    buf = final ? "" : starts.length ? buf.slice(starts[starts.length - 1][0]) : buf;
  };
  while (pos < blob.size) {
    const u8 = new Uint8Array(await blob.slice(pos, pos + CHUNK).arrayBuffer());
    pos += u8.length;
    buf += bytesToBinary(u8);
    flush(false);
    onProgress(path, pos / blob.size);
  }
  flush(true);
  return [out, `${seen} mails scanned`];
}

async function parseEml(blob, path, cfg) {
  const out = [];
  oneMail(bytesToBinary(new Uint8Array(await blob.arrayBuffer())), cfg, out);
  return [out, ""];
}

const PARSERS = { whatsapp: parseWhatsapp, sms: parseSms, mbox: parseMbox, eml: parseEml, hangouts: parseHangouts, sametime: parseSametime };

// ------------------------------------------------------------------ build
/** Give every stored message its sender ("me", "her", "system") or null when it is not between you two. */
function resolveSender(m, cfg, owner) {
  if (m.pp) { // a conversation must be between exactly you two
    const people = new Set(m.pp.map(c => cfg.who(...c)));
    if (people.size !== 2 || people.has(null)) return [null, "conv"];
  }
  if (m.who === "system") return ["system"];
  if (m.sms) {
    const other = owner === "me" ? "her" : "me";
    if (!m.sms.addr.some(a => cfg.who(a) === other)) return [null, "contact"];
    return [m.sms.dir === "in" ? other : owner];
  }
  if (m.mail) {
    const s = cfg.who(...m.mail.from);
    if (s !== "me" && s !== "her") return [null, "mail"];
    const other = s === "me" ? "her" : "me";
    if (!m.mail.rcpts.some(r => cfg.who(r) === other)) return [null, "mail"];
    return [s];
  }
  const w = cfg.who(...(m.who || []));
  return w ? [w] : [null, "unknown"];
}

class MatchIndex { // (sender, text) -> sorted UTC seconds, to test a timezone guess
  constructor() { this.idx = new Map(); }
  static key(m) {
    if (m.sender !== "me" && m.sender !== "her") return null;
    const k = dedupKey(m);
    return k.length >= 6 && !k.startsWith("<") ? m.sender + "\u0000" + k : null;
  }
  add(msgs) {
    for (const m of msgs) {
      const k = m.utc !== null ? MatchIndex.key(m) : null;
      if (!k) continue;
      let arr = this.idx.get(k);
      if (!arr) this.idx.set(k, arr = []);
      arr.splice(bisectRight(arr, m.utc), 0, m.utc);
    }
  }
  count(msgs, tz) {
    let hits = 0;
    for (const m of msgs) {
      const k = MatchIndex.key(m), ts = k && this.idx.get(k);
      if (!ts) continue;
      const t = toUtc(m.loc, tz), i = bisectLeft(ts, t - TOLERANCE);
      if (i < ts.length && ts[i] <= t + TOLERANCE) hits++;
    }
    return hits;
  }
}

/** Give every floating-time message a UTC time. Order of trust: the file's setting >
 *  overlap with already-placed messages > where the exporting person lived at the file's last message. */
function resolveTimezones(msgs, files, locs) {
  const floating = new Map();
  for (const m of msgs) if (m.utc === null && m.loc !== null) {
    if (!floating.has(m.file)) floating.set(m.file, []);
    floating.get(m.file).push(m);
  }
  const zones = locs.zones().length ? locs.zones() : ["UTC"];
  const decisions = new Map(), pool = new MatchIndex();
  pool.add(msgs);
  const place = (f, tz, how, evidence = "") => {
    for (const m of floating.get(f)) { m.utc = toUtc(m.loc, tz); m.tz = tz; m.tzHow = how; }
    pool.add(floating.get(f));
    decisions.set(f, [tz, how, evidence]);
  };
  const keys = [...floating.keys()].sort(cmp);
  for (const f of keys) if (files.get(f)?.tz) place(f, files.get(f).tz, "set", "chosen in the file settings");
  const pending = new Set(keys.filter(f => !decisions.has(f)));
  while (pending.size) {
    let progress = false;
    for (const f of [...pending].sort(cmp)) {
      const scores = zones.map(tz => [tz, pool.count(floating.get(f), tz)]);
      let best = scores[0];
      for (const s of scores) if (s[1] > best[1]) best = s;
      const runnerUp = Math.max(0, ...scores.filter(s => s !== best).map(s => s[1]));
      if (best[1] >= 3 && best[1] >= 3 * runnerUp) {
        place(f, best[0], "matched", `${best[1]} messages overlap other files`);
        pending.delete(f);
        progress = true;
      }
    }
    if (!progress) { // guess the biggest file, then retry matching the rest against it
      let f = null;
      for (const p of [...pending].sort(cmp)) if (f === null || floating.get(p).length > floating.get(f).length) f = p;
      const owner = files.get(f)?.owner || "me";
      const last = Math.max(...floating.get(f).map(m => m.loc));
      place(f, locs.where(owner, last), "guess", `where ${owner === "me" ? "the first person" : "the second person"} lived at the last message`);
      pending.delete(f);
    }
  }
  return decisions;
}

/** Mark the same message seen in two files. One-to-one per file pair, so a genuine "ok"
 *  sent twice is never collapsed. Duplicates are marked, never deleted. */
function dedup(msgs) {
  const groups = new Map();
  for (const m of msgs) if (m.sender === "me" || m.sender === "her") {
    const k = m.sender + "\u0000" + dedupKey(m);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(m);
  }
  let dups = 0;
  for (const g of groups.values()) {
    if (new Set(g.map(m => m.file)).size < 2) continue;
    g.sort((a, b) => (PRIORITY[a.src] ?? 9) - (PRIORITY[b.src] ?? 9) || a.prec - b.prec || cmp(a.file, b.file) || a.seq - b.seq);
    const keptT = [], kept = [], used = new Set();
    for (const m of g) {
      const t = m.utc;
      let best = null;
      for (let i = bisectLeft(keptT, t - TOLERANCE); i < keptT.length && keptT[i] <= t + TOLERANCE; i++) {
        const c = kept[i];
        if (c.file !== m.file && !used.has(c.id + "|" + m.file) && (!best || Math.abs(keptT[i] - t) < Math.abs(best[0] - t))) best = [keptT[i], c];
      }
      if (best) { m.dupOf = best[1].id; used.add(best[1].id + "|" + m.file); dups++; }
      else { const i = bisectRight(keptT, t); keptT.splice(i, 0, t); kept.splice(i, 0, m); }
    }
  }
  return dups;
}

function localDay(t, tz) {
  const d = new Date((t + offsetAt(tz, t)) * 1000);
  return d.getUTCFullYear() * 10000 + (d.getUTCMonth() + 1) * 100 + d.getUTCDate();
}

/**
 * sources: [{path, format, label, owner, tz, note, msgs}] as stored.
 * Returns the viewer data, a report row per source and totals.
 */
export function build(settings, sources) {
  const cfg = new Config(settings), locs = new Locations(cfg);
  const sorted = [...sources].sort((a, b) => cmp(a.path, b.path));
  const files = new Map(sorted.map(s => [s.path, s]));
  const report = [], msgs = [];
  for (const s of sorted) {
    const row = { path: s.path, format: s.format, source: s.msgs[0]?.src || s.format, label: s.label || defaultLabel(s.path),
      owner: s.owner || "me", tzSet: s.tz || "", tz: null, tzHow: null, tzWhy: null, messages: 0, duplicates: 0, notes: s.note ? [s.note] : [] };
    report.push(row);
    const unknown = new Map();
    let conv = 0, contact = 0, mail = 0, undated = 0;
    for (const raw of s.msgs) {
      const [sender, why] = resolveSender(raw, cfg, row.owner);
      if (!sender) {
        if (why === "unknown") { const n = (raw.who || [])[0] || "?"; unknown.set(n, (unknown.get(n) || 0) + 1); }
        else if (why === "conv") conv++; else if (why === "contact") contact++; else mail++;
        continue;
      }
      if (raw.utc === null && raw.loc === null) { undated++; continue; }
      msgs.push({ ...raw, sender, file: s.path, sub: raw.sub || null, att: raw.att || null, tz: null, tzHow: raw.utc !== null ? "absolute" : null, id: 0, dupOf: null });
      row.messages++;
    }
    if (unknown.size) {
      const top = [...unknown].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([n, c]) => `${n} ×${c}`).join(", ");
      row.notes.push(`Unknown senders left out: ${top}. Add them to the names and handles if they are you two.`);
      row.unknown = [...unknown].sort((a, b) => b[1] - a[1]).map(([n]) => n);
    }
    if (conv) row.notes.push(`${conv} messages from chats with other people left out`);
    if (contact) row.notes.push(`${contact} messages with other contacts left out`);
    if (mail) row.notes.push(`${mail} mails not between you two left out`);
    if (undated) row.notes.push(`${undated} messages without a date left out`);
  }

  for (const [f, [tz, how, why]] of resolveTimezones(msgs, files, locs)) {
    const row = report.find(r => r.path === f);
    Object.assign(row, { tz, tzHow: how, tzWhy: why });
  }

  msgs.sort((a, b) => a.utc - b.utc || cmp(a.file, b.file) || a.seq - b.seq);
  msgs.forEach((m, i) => { m.id = i + 1; });
  const dups = dedup(msgs);
  const perFile = new Map();
  for (const m of msgs) if (m.dupOf) perFile.set(m.file, (perFile.get(m.file) || 0) + 1);
  for (const r of report) r.duplicates = perFile.get(r.path) || 0;

  const fileIdx = new Map(report.map((r, i) => [r.path, i]));
  const senderIdx = { me: 0, her: 1 };
  const data = {
    people: { me: cfg.names.me, her: cfg.names.her },
    where: { me: locs.segments("me"), her: locs.segments("her") },
    kinds: KINDS,
    files: report.map(r => ({ label: r.label, source: r.source, tz: r.tz, tz_how: r.tzHow })),
    m: msgs.map(m => [Math.floor(m.utc), senderIdx[m.sender] ?? 2, KINDS.indexOf(m.kind), m.body, fileIdx.get(m.file),
      m.att, m.dupOf !== null, m.sub, localDay(m.utc, locs.where("me", m.utc)), m.src]),
  };
  const stats = { messages: msgs.length, duplicates: dups, shown: msgs.length - dups,
    first: msgs.length ? msgs[0].utc : null, last: msgs.length ? msgs[msgs.length - 1].utc : null };
  return { data, report, stats, msgs };
}

export function defaultLabel(path) {
  const parts = path.split("/");
  return parts.length > 1 ? parts[0] : parts[0].replace(/\.[^.]+$/, "");
}
