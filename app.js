// Twinsky app: storage, setup screens, file import and the build loop. Everything stays on the device.
import * as E from "./engine.js";
import { Viewer, esc, placeName } from "./viewer.js";

const APP_VERSION = "0.1.1";
const $ = id => document.getElementById(id);
const FORMAT = { whatsapp: "WhatsApp chat", sms: "SMS backup", mbox: "Mailbox (Gmail / Google Talk)", eml: "Email",
  hangouts: "Hangouts", sametime: "Sametime transcript", encrypted: "Encrypted file", binary: "Unknown file",
  sqlite: "Database", zip64: "Large zip" };
const FILTERED = new Set(["mbox", "eml", "sms", "hangouts"]); // pre-filtered by handles when read

// ------------------------------------------------------------------ storage (IndexedDB)
const db = new Promise((resolve, reject) => {
  const req = indexedDB.open("twinsky", 1);
  req.onupgradeneeded = () => {
    req.result.createObjectStore("kv");
    req.result.createObjectStore("sources", { keyPath: "path" });
  };
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

async function tx(store, mode, fn) {
  const d = await db;
  return new Promise((resolve, reject) => {
    const t = d.transaction(store, mode), s = t.objectStore(store);
    const r = fn(s);
    t.oncomplete = () => resolve(r?.result);
    t.onerror = () => reject(t.error);
  });
}
const kvGet = key => tx("kv", "readonly", s => s.get(key));
const kvPut = (key, val) => tx("kv", "readwrite", s => s.put(val, key));
const allSources = () => tx("sources", "readonly", s => s.getAll());
const putSource = src => tx("sources", "readwrite", s => s.put(src));
const delSource = path => tx("sources", "readwrite", s => s.delete(path));

// ------------------------------------------------------------------ state
const S = { settings: null, sources: [], result: null };

function defaultSettings() {
  const here = Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return { people: { me: { name: "", handles: [] }, her: { name: "", handles: [] } },
    stays: [{ who: "both", tz: here, from: "2010-01-01" }], visits: [] };
}

let saveTimer, buildTimer;
function settingsChanged({ rebuild = true } = {}) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => kvPut("settings", S.settings), 300);
  if (rebuild) { clearTimeout(buildTimer); buildTimer = setTimeout(rebuildNow, 500); }
}

function rebuildNow() {
  clearTimeout(buildTimer);
  const t0 = performance.now();
  S.result = E.build(S.settings, S.sources);
  S.buildMs = performance.now() - t0;
  viewer.load(S.result.data);
  syncTools();
  renderSummary();
  renderReports();
}

// ------------------------------------------------------------------ toast and tabs
let toastTimer;
function toast(text) {
  const t = $("toast");
  t.textContent = text; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 2600);
}

function showTab(name) {
  const setup = name === "setup";
  $("viewSetup").hidden = !setup; $("viewThread").hidden = setup;
  $("tabSetup").setAttribute("aria-selected", setup); $("tabThread").setAttribute("aria-selected", !setup);
  syncTools();
  window.scrollTo(0, 0);
  if (!setup) viewer.rerender();
}

function syncTools() { // search and filters only on a timeline with messages
  $("tools").hidden = $("chips").hidden = !$("viewSetup").hidden || !S.result?.data.m.length;
  measureHeader();
}

function measureHeader() {
  document.documentElement.style.setProperty("--head", $("top").offsetHeight + "px");
}

// ------------------------------------------------------------------ step 1: people
function renderPeople() {
  for (const w of ["me", "her"]) {
    const p = S.settings.people[w];
    $(w + "Name").value = p.name;
    $(w + "Handles").value = p.handles.join("\n");
  }
  updatePickers();
}

function wirePeople() {
  for (const w of ["me", "her"]) {
    $(w + "Name").addEventListener("input", e => {
      S.settings.people[w].name = e.target.value.trim(); updatePickers(); renderWhoOptions(); settingsChanged();
    });
    $(w + "Handles").addEventListener("input", e => {
      S.settings.people[w].handles = e.target.value.split("\n").map(x => x.trim()).filter(Boolean); settingsChanged();
    });
  }
}

function names() {
  const p = S.settings.people;
  return { me: p.me.name || "First person", her: p.her.name || "Second person" };
}

function updatePickers() {
  const ready = S.settings.people.me.name && S.settings.people.her.name;
  for (const id of ["pickFilesBtn", "pickFolderBtn"]) {
    $(id).setAttribute("aria-disabled", !ready);
    $(id).title = ready ? "" : "Fill in both names in step 1 first";
  }
}

// ------------------------------------------------------------------ step 2: places
const zoneList = (() => { try { return Intl.supportedValuesOf("timeZone"); } catch { return ["Asia/Kolkata", "Europe/Berlin", "UTC"]; } })();

function whoSelect(value, withBoth) {
  const n = names();
  const opts = (withBoth ? [["both", "Both"]] : []).concat([["me", n.me], ["her", n.her]]);
  return `<select data-k="who">${opts.map(([v, t]) => `<option value="${v}"${v === value ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`;
}

function placeRow(kind, item, i) {
  const visit = kind === "visits";
  return `<div class="place" data-list="${kind}" data-i="${i}">
    <label class="inline">${visit ? "Who visited" : "Who"}${whoSelect(item.who, !visit)}</label>
    <label class="inline zone">${visit ? "Visited" : "Lived in"} <span class="where">${esc(placeName(item.tz))}</span>
      <input data-k="tz" list="zones" value="${esc(item.tz)}" placeholder="Europe/Berlin" autocomplete="off" spellcheck="false"></label>
    <label class="inline">From<input data-k="from" type="date" value="${esc(item.from)}"></label>
    ${visit ? `<label class="inline">To<input data-k="to" type="date" value="${esc(item.to)}"></label>` : ""}
    <button class="icon-btn" data-del aria-label="Remove">✕</button>
  </div>`;
}

function renderPlaces() {
  $("stays").innerHTML = S.settings.stays.map((s, i) => placeRow("stays", s, i)).join("") || `<p class="hint">No moves yet.</p>`;
  $("visits").innerHTML = S.settings.visits.map((v, i) => placeRow("visits", v, i)).join("") || `<p class="hint">No visits yet.</p>`;
}

function renderWhoOptions() { // names changed: refresh labels without losing focus elsewhere
  const n = names();
  document.querySelectorAll('.place select[data-k="who"] option').forEach(o => { if (n[o.value]) o.textContent = n[o.value]; });
  document.querySelectorAll('.file select[data-k="owner"] option').forEach(o => { if (n[o.value]) o.textContent = n[o.value]; });
}

function wirePlaces() {
  $("zones").innerHTML = zoneList.map(z => `<option value="${z}">${esc(placeName(z))}</option>`).join("");
  for (const box of [$("stays"), $("visits")]) {
    box.addEventListener("input", e => {
      const row = e.target.closest(".place"); if (!row || !e.target.dataset.k) return;
      const item = S.settings[row.dataset.list][+row.dataset.i], k = e.target.dataset.k;
      const val = e.target.value.trim();
      if (k === "tz") {
        row.querySelector(".where").textContent = placeName(val);
        if (!zoneList.includes(val)) return; // wait for a valid zone
      }
      item[k] = val;
      settingsChanged();
    });
    box.addEventListener("click", e => {
      if (!e.target.closest("[data-del]")) return;
      const row = e.target.closest(".place");
      S.settings[row.dataset.list].splice(+row.dataset.i, 1);
      renderPlaces(); settingsChanged();
    });
  }
  $("addStay").onclick = () => {
    const last = S.settings.stays.at(-1);
    S.settings.stays.push({ who: "me", tz: last?.tz || "UTC", from: new Date().toISOString().slice(0, 10) });
    renderPlaces(); settingsChanged();
  };
  $("addVisit").onclick = () => {
    const today = new Date().toISOString().slice(0, 10);
    S.settings.visits.push({ who: "her", tz: S.settings.stays.at(-1)?.tz || "UTC", from: today, to: today });
    renderPlaces(); settingsChanged();
  };
}

// ------------------------------------------------------------------ step 3: files
async function addFiles(list) {
  if (!(S.settings.people.me.name && S.settings.people.her.name)) { toast("Fill in both names in step 1 first"); return; }
  const files = [...list].filter(f => f.size > 0);
  if (!files.length) return;
  const prog = $("progress");
  let added = 0, skipped = 0;
  const t0 = performance.now();
  for (const [n, f] of files.entries()) {
    const path = f.webkitRelativePath || f.relPath || f.name;
    prog.textContent = `Reading ${n + 1} of ${files.length}: ${path}`;
    let entries;
    try {
      entries = await E.readFile(f, path, S.settings, (p, frac) => {
        prog.textContent = `Reading ${n + 1} of ${files.length}: ${p}${frac !== undefined ? ` · ${Math.round(frac * 100)} %` : ""}`;
      });
    } catch (err) {
      console.warn("read failed", path, err);
      entries = [{ path, format: "binary", size: f.size, note: `Could not read this file: ${err.message}`, msgs: [] }];
    }
    if (!entries.length) { skipped++; continue; }
    for (const entry of entries) {
      const old = S.sources.find(s => s.path === entry.path);
      if (old && old.size !== entry.size) entry.path = uniquePath(entry.path); // same name, other file
      const prev = S.sources.find(s => s.path === entry.path);
      const src = { ...entry, label: prev?.label ?? defaultLabelFor(entry.path), owner: prev?.owner || "me", tz: prev?.tz || "", added: Date.now() };
      S.sources = S.sources.filter(s => s.path !== src.path).concat(src);
      await putSource(src);
      added++;
    }
  }
  const secs = ((performance.now() - t0) / 1000).toFixed(1);
  prog.textContent = `${added} file${added === 1 ? "" : "s"} read in ${secs} s` + (skipped ? ` · ${skipped} skipped (not a chat file)` : "");
  renderFileList();
  rebuildNow();
}

function uniquePath(path) {
  const m = /^(.*?)(\.[^./]*)?$/.exec(path);
  for (let n = 2; ; n++) { const p = `${m[1]} #${n}${m[2] || ""}`; if (!S.sources.some(s => s.path === p)) return p; }
}

function defaultLabelFor(path) {
  const parts = path.split("/");
  return parts.length > 1 ? parts[parts.length - 2] : "";
}

function fileCard(src) {
  const n = names();
  const zones = new E.Locations(new E.Config(S.settings)).zones();
  if (src.tz && !zones.includes(src.tz)) zones.push(src.tz);
  const floating = ["whatsapp", "sametime"].includes(src.format);
  return `<div class="file" data-path="${esc(src.path)}">
    <div class="head">
      <div class="name">${esc(src.path.split("/").pop())}<small>${esc(FORMAT[src.format] || src.format)} · ${esc(src.path)} · ${(src.size / 1024).toFixed(src.size < 102400 ? 1 : 0)} KB</small></div>
      <button class="icon-btn" data-remove aria-label="Remove this file">✕</button>
    </div>
    <div class="report"></div>
    <div class="opts">
      <label class="inline">Label (phone, account)<input data-k="label" value="${esc(src.label)}" placeholder="e.g. Pixel"></label>
      <label class="inline">Exported by
        <select data-k="owner"><option value="me"${src.owner === "me" ? " selected" : ""}>${esc(n.me)}</option><option value="her"${src.owner === "her" ? " selected" : ""}>${esc(n.her)}</option></select></label>
      <label class="inline">Times in the file${floating ? "" : " (fixed)"}
        <select data-k="tz"${floating ? "" : " disabled"}><option value="">${floating ? "Find out" : "Exact in the export"}</option>${
          floating ? zones.map(z => `<option value="${esc(z)}"${z === src.tz ? " selected" : ""}>${esc(placeName(z))} time</option>`).join("") : ""}</select></label>
    </div>
  </div>`;
}

function renderFileList() {
  const sorted = [...S.sources].sort((a, b) => a.path < b.path ? -1 : 1);
  $("fileList").innerHTML = sorted.map(fileCard).join("");
  $("trySamples").hidden = S.sources.length > 0;
  renderReports();
}

function renderReports() {
  if (!S.result) return;
  const n = names();
  for (const r of S.result.report) {
    const card = [...document.querySelectorAll(".file")].find(c => c.dataset.path === r.path);
    if (!card) continue;
    card.style.setProperty("--c", `var(--${r.source}, var(--muted))`);
    const src = S.sources.find(s => s.path === r.path);
    let html = "";
    if (r.messages || !r.notes.length) {
      html += `<div class="facts">${r.messages.toLocaleString("en-GB")} messages${r.duplicates ? ` · ${r.duplicates} also in other files` : ""}`;
      if (r.tz) {
        const how = { matched: "matched with other files", guess: "a guess", set: "set by you" }[r.tzHow] || r.tzHow;
        html += ` · times read as ${esc(placeName(r.tz))} time (${how}: ${esc(r.tzWhy)})`;
      }
      html += `</div>`;
    }
    for (const note of r.notes) html += `<div class="note">${esc(note)}</div>`;
    if (FILTERED.has(r.format) && !r.messages && src?.msgs.length === 0)
      html += `<div class="note warn">Nothing kept from this file. Check the email addresses and phone numbers in step 1, then add the file again.</div>`;
    if (r.tzHow === "guess")
      html += `<div class="note">Check a few times in the timeline. If they are off, pick the timezone of the phone at export time below.</div>`;
    if (r.unknown?.length) {
      html += r.unknown.slice(0, 3).map(name => `<div class="fix">“${esc(name)}” is
        <button class="btn small" data-claim="me" data-name="${esc(name)}">${esc(n.me)}</button>
        <button class="btn small" data-claim="her" data-name="${esc(name)}">${esc(n.her)}</button></div>`).join("");
    }
    card.querySelector(".report").innerHTML = html;
  }
}

function renderSummary() {
  const st = S.result.stats;
  if (!S.sources.length) { $("summary").innerHTML = ""; return; }
  const span = st.first ? `${new Date(st.first * 1000).getUTCFullYear()}–${new Date(st.last * 1000).getUTCFullYear()}` : "";
  $("summary").innerHTML = `<div class="summary"><span><b>${st.shown.toLocaleString("en-GB")}</b> messages in the timeline${st.duplicates ? ` · ${st.duplicates} duplicates hidden` : ""}${span ? ` · ${span}` : ""}</span>
    <button class="btn small primary" id="openThread">Open the timeline</button></div>`;
  $("openThread").onclick = () => showTab("thread");
}

function wireFiles() {
  $("pickFiles").onchange = e => { addFiles(e.target.files); e.target.value = ""; };
  $("pickFolder").onchange = e => { addFiles(e.target.files); e.target.value = ""; };
  const drop = $("drop");
  drop.addEventListener("dragover", e => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", async e => {
    e.preventDefault(); drop.classList.remove("over");
    const items = [...e.dataTransfer.items].map(i => i.webkitGetAsEntry?.()).filter(Boolean);
    addFiles(items.length ? await filesFromEntries(items) : e.dataTransfer.files);
  });
  $("fileList").addEventListener("input", e => {
    const card = e.target.closest(".file"), k = e.target.dataset.k;
    if (!card || !k) return;
    const src = S.sources.find(s => s.path === card.dataset.path);
    src[k] = e.target.value;
    putSource(src);
    clearTimeout(buildTimer); buildTimer = setTimeout(rebuildNow, k === "label" ? 600 : 50);
  });
  $("fileList").addEventListener("click", async e => {
    const card = e.target.closest(".file"); if (!card) return;
    if (e.target.closest("[data-remove]")) {
      if (!confirm(`Remove ${card.dataset.path.split("/").pop()} and its messages from Twinsky?`)) return;
      S.sources = S.sources.filter(s => s.path !== card.dataset.path);
      await delSource(card.dataset.path);
      renderFileList(); rebuildNow();
      return;
    }
    const claim = e.target.closest("[data-claim]");
    if (claim) {
      S.settings.people[claim.dataset.claim].handles.push(claim.dataset.name);
      renderPeople(); settingsChanged({ rebuild: false }); rebuildNow();
      toast(`Added “${claim.dataset.name}” to ${names()[claim.dataset.claim]}`);
    }
  });
  $("trySamples").onclick = loadSamples;
}

async function filesFromEntries(entries) {
  const out = [];
  const walk = async (entry, prefix) => {
    if (entry.isFile) {
      const f = await new Promise((res, rej) => entry.file(res, rej));
      f.relPath = prefix + f.name;
      out.push(f);
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      for (;;) {
        const batch = await new Promise((res, rej) => reader.readEntries(res, rej));
        if (!batch.length) break;
        for (const child of batch) await walk(child, prefix + entry.name + "/");
      }
    }
  };
  for (const e of entries) await walk(e, "");
  return out;
}

async function loadSamples() {
  if ((S.sources.length || S.settings.people.me.name) && !confirm("Load the fictional samples? This replaces your settings and files.")) return;
  const idx = await (await fetch("samples/index.json")).json();
  S.settings = idx.settings;
  await tx("sources", "readwrite", s => s.clear());
  S.sources = [];
  await kvPut("settings", S.settings);
  renderPeople(); renderPlaces();
  const files = [];
  for (const f of idx.files) {
    const blob = await (await fetch("samples/" + f.path.split("/").map(encodeURIComponent).join("/"))).blob();
    const file = new File([blob], f.path.split("/").pop());
    file.relPath = f.path;
    files.push(file);
  }
  await addFiles(files);
  for (const f of idx.files) { // labels and owners as in samples/config.toml
    const src = S.sources.find(s => s.path === f.path);
    if (src) { Object.assign(src, { label: f.label, owner: f.owner, tz: f.tz }); await putSource(src); }
  }
  renderFileList(); rebuildNow();
  toast("Samples loaded: Arjun and Meera are fictional");
}

// ------------------------------------------------------------------ backup and wipe
function wireData() {
  $("exportBtn").onclick = () => {
    const blob = new Blob([JSON.stringify({ app: "twinsky", version: APP_VERSION, saved: new Date().toISOString(), settings: S.settings, sources: S.sources })],
      { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `twinsky-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  };
  $("importFile").onchange = async e => {
    const f = e.target.files[0]; e.target.value = "";
    if (!f) return;
    let data;
    try { data = JSON.parse(await f.text()); } catch { toast("This is not a Twinsky backup"); return; }
    if (data.app !== "twinsky" || !data.settings || !Array.isArray(data.sources)) { toast("This is not a Twinsky backup"); return; }
    if (!confirm(`Load this backup (${data.sources.length} files)? It replaces everything on this device.`)) return;
    S.settings = data.settings;
    await tx("sources", "readwrite", s => s.clear());
    for (const s of data.sources) await putSource(s);
    S.sources = data.sources;
    await kvPut("settings", S.settings);
    renderPeople(); renderPlaces(); renderFileList(); rebuildNow();
    toast("Backup loaded");
  };
  $("wipeBtn").onclick = async () => {
    if (!confirm("Delete all Twinsky data on this device: settings, files and messages?")) return;
    await tx("sources", "readwrite", s => s.clear());
    await tx("kv", "readwrite", s => s.clear());
    localStorage.removeItem("twinsky-ui");
    S.settings = defaultSettings(); S.sources = [];
    renderPeople(); renderPlaces(); renderFileList(); rebuildNow();
    $("progress").textContent = "";
    toast("Everything deleted");
  };
}

// ------------------------------------------------------------------ start
const viewer = new Viewer(() => `<div class="empty-state"><h2>No messages yet</h2>
  <p>Open <b>Setup</b>, fill in your names and add your exported chat files. Or look around with the fictional samples first.</p>
  <p><button class="btn primary" data-go="setup">Go to Setup</button></p></div>`);

async function start() {
  $("version").textContent = `Twinsky ${APP_VERSION} · Matsya Labs`;
  $("tabThread").onclick = () => showTab("thread");
  $("tabSetup").onclick = () => showTab("setup");
  $("thread").addEventListener("click", e => { if (e.target.closest('[data-go="setup"]')) showTab("setup"); });
  new ResizeObserver(measureHeader).observe($("top"));
  S.settings = (await kvGet("settings")) || defaultSettings();
  S.sources = (await allSources()) || [];
  wirePeople(); wirePlaces(); wireFiles(); wireData();
  renderPeople(); renderPlaces(); renderFileList();
  rebuildNow();
  showTab(S.sources.length ? "thread" : "setup");
  if ("serviceWorker" in navigator && location.protocol.startsWith("http")) navigator.serviceWorker.register("sw.js").catch(() => {});
}

window.__twinsky = { S, rebuildNow, version: APP_VERSION };
start();
