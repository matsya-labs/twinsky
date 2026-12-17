// Twinsky timeline viewer: renders the data built by engine.js into the Timeline tab.

const SRC = { whatsapp: "WhatsApp", sms: "SMS", gtalk: "Google Talk", hangouts: "Hangouts", email: "Email", sametime: "Sametime", hike: "Hike" };
const PLACE = { "Asia/Kolkata": "India", "Europe/Berlin": "Germany" };
const ICON = { jpg: "📷", jpeg: "📷", png: "📷", webp: "📷", heic: "📷", photo: "📷", gif: "🎞️", mp4: "🎬",
  "3gp": "🎬", mov: "🎬", opus: "🎙️", mp3: "🎵", aac: "🎙️", m4a: "🎙️", pdf: "📄", vcf: "👤" };
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const UI_KEY = "twinsky-ui";

export function placeName(tz) { return PLACE[tz] || (tz || "").split("/").pop().replace(/_/g, " "); }
export function sourceName(src) { return SRC[src] || src; }
export function esc(t) { return String(t ?? "").replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c])); }

const $ = id => document.getElementById(id);
const fmtCache = {};
function fmt(tz, opts) { const k = tz + JSON.stringify(opts); return fmtCache[k] ||= new Intl.DateTimeFormat("en-GB", { timeZone: tz, ...opts }); }

export class Viewer {
  constructor(onEmpty) {
    this.onEmpty = onEmpty;
    this.thread = $("thread");
    this.query = "";
    this.state = { hidden: new Set(), dups: false, persp: "sender", lo: 0, hi: -1 };
    try {
      const saved = JSON.parse(localStorage.getItem(UI_KEY) || "{}");
      this.state.hidden = new Set(saved.hidden || []);
      this.state.persp = saved.persp || "sender";
    } catch { /* first run */ }
    this.wire();
  }

  wire() {
    const persp = $("persp");
    persp.onchange = () => { this.state.persp = persp.value; this.save(); this.rerender(); };
    $("dups").onchange = e => { this.state.dups = e.target.checked; this.rerender(); };
    $("jump").onchange = e => { if (e.target.value !== "") this.showMonth(+e.target.value); };
    let timer;
    $("q").oninput = () => { clearTimeout(timer); timer = setTimeout(() => this.search($("q").value.trim()), 200); };
    $("rail").onclick = e => { const b = e.target.closest(".mo[data-m]"); if (b) this.showMonth(+b.dataset.m); };
    $("results").onclick = e => { const h = e.target.closest(".hit"); if (h) this.showMonth(this.monthOf[+h.dataset.i], +h.dataset.i); };
    $("chips").onclick = e => {
      const c = e.target.closest(".chip"); if (!c) return;
      const k = c.dataset.src, h = this.state.hidden;
      h.has(k) ? h.delete(k) : h.add(k);
      c.classList.toggle("off"); this.save(); this.rerender();
    };
    this.thread.addEventListener("click", e => {
      const b = e.target.closest(".earlier");
      if (b) {
        const idx = +b.dataset.load, before = document.documentElement.scrollHeight;
        b.insertAdjacentHTML("afterend", this.renderMonth(idx));
        if (idx > 0) b.insertAdjacentHTML("beforebegin", this.earlierButton(idx - 1));
        b.remove(); this.state.lo = idx;
        window.scrollBy(0, document.documentElement.scrollHeight - before);
        return;
      }
      if (window.getSelection()?.toString()) return; // selecting text, not tapping
      e.target.closest(".msg")?.classList.toggle("open");
    });
    let ticking = false;
    window.addEventListener("scroll", () => {
      if (ticking || !this.msgs || $("viewThread").hidden) return;
      ticking = true;
      requestAnimationFrame(() => {
        ticking = false;
        this.fillBelow();
        let cur = null;
        for (const sec of this.thread.querySelectorAll("section")) {
          if (sec.getBoundingClientRect().top < 200) cur = sec; else break;
        }
        if (cur) this.markCurrent(+cur.dataset.month);
      });
    });
  }

  save() { try { localStorage.setItem(UI_KEY, JSON.stringify({ hidden: [...this.state.hidden], persp: this.state.persp })); } catch { /* private mode */ } }

  /** Show new data; keeps the month on screen when there is one. */
  load(D) {
    const keepKey = this.months?.[this.state.lo]?.key;
    this.D = D;
    const names = [D.people.me, D.people.her];
    this.msgs = D.m.map((r, i) => ({ i, t: r[0], s: r[1], k: D.kinds[r[2]], b: r[3] || "", f: r[4], a: r[5], d: r[6], sub: r[7], day: r[8], src: r[9] }));
    for (const m of this.msgs) m.lc = ((m.sub ? m.sub + " · " : "") + m.b).toLowerCase();
    this.months = []; this.monthOf = new Int32Array(this.msgs.length);
    for (const m of this.msgs) {
      const key = Math.floor(m.day / 100);
      if (!this.months.length || this.months.at(-1).key !== key) this.months.push({ key, start: m.i, end: m.i, n: 0 });
      const mo = this.months.at(-1); mo.end = m.i; if (!m.d) mo.n++;
      this.monthOf[m.i] = this.months.length - 1;
    }
    const persp = $("persp");
    persp.options[1].text = `${names[0]}'s time`;
    persp.options[2].text = `${names[1]}'s time`;
    persp.value = this.state.persp;
    $("dups").checked = this.state.dups;

    const shown = this.msgs.filter(m => !m.d);
    $("subtitle").textContent = shown.length
      ? `${names[0]} & ${names[1]} · ${String(shown[0].day).slice(0, 4)}–${String(shown.at(-1).day).slice(0, 4)} · ${shown.length.toLocaleString("en-GB")} messages`
      : "Two skies, one thread";
    if (!this.msgs.length) {
      $("rail").innerHTML = $("results").innerHTML = "";
      this.thread.innerHTML = this.onEmpty();
      return;
    }
    this.buildChips(); this.buildRail(); this.buildJump();
    if (this.query) this.search(this.query);
    let start = 0;
    const h = location.hash.match(/^#(\d{4})-(\d{2})$/);
    if (keepKey !== undefined) start = Math.max(0, this.months.findIndex(m => m.key >= keepKey));
    else if (h) start = Math.max(0, this.months.findIndex(m => m.key >= +h[1] * 100 + +h[2]));
    this.showMonth(start === -1 ? 0 : start);
  }

  buildChips() {
    const counts = {};
    for (const m of this.msgs) if (!m.d) counts[m.src] = (counts[m.src] || 0) + 1;
    $("chips").innerHTML = Object.keys(SRC).filter(k => counts[k]).map(k =>
      `<span class="chip${this.state.hidden.has(k) ? " off" : ""}" data-src="${k}" role="button" tabindex="0" style="--c:var(--${k})"><i></i>${SRC[k]} <small>${counts[k].toLocaleString("en-GB")}</small></span>`).join("");
  }

  buildRail() {
    const byKey = new Map(this.months.map((m, i) => [m.key, i]));
    const max = Math.max(1, ...this.months.map(m => m.n));
    const years = [...new Set(this.months.map(m => Math.floor(m.key / 100)))];
    $("rail").innerHTML = years.map(y => `<div class="year"><b>${y}</b><div class="months">${
      MONTHS.map((name, mi) => {
        const idx = byKey.get(y * 100 + mi + 1);
        if (idx === undefined) return `<span class="mo empty" title="${name} ${y}"></span>`;
        const v = Math.sqrt(this.months[idx].n / max).toFixed(3);
        return `<button class="mo" data-m="${idx}" style="--v:${v}" title="${name} ${y} · ${this.months[idx].n} messages" aria-label="${name} ${y}, ${this.months[idx].n} messages"></button>`;
      }).join("")}</div></div>`).join("");
  }

  buildJump() {
    $("jump").innerHTML = `<option value="">Jump to…</option>` + this.months.map((m, i) =>
      `<option value="${i}">${MONTHS[m.key % 100 - 1].slice(0, 3)} ${Math.floor(m.key / 100)} · ${m.n}</option>`).join("");
  }

  // ---------- time
  tzAt(who, t) {
    const seg = this.D.where[who] || []; let tz = seg.length ? seg[0][1] : "UTC";
    for (const [start, z] of seg) { if (start <= t) tz = z; else break; }
    return tz;
  }
  clock(m) {
    const who = this.state.persp === "sender" ? (m.s === 1 ? "her" : "me") : this.state.persp;
    return fmt(this.tzAt(who, m.t), { hour: "2-digit", minute: "2-digit" }).format(m.t * 1000);
  }
  bothClocks(m) {
    return ["me", "her"].map(w => {
      const tz = this.tzAt(w, m.t);
      return `${fmt(tz, { weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }).format(m.t * 1000)} for ${this.D.people[w]} (${placeName(tz)})`;
    }).join("\n");
  }
  dayLabel(day) {
    const y = Math.floor(day / 10000), mo = Math.floor(day / 100) % 100, d = day % 100;
    return new Date(Date.UTC(y, mo - 1, d)).toLocaleDateString("en-GB", { timeZone: "UTC", weekday: "long", day: "numeric", month: "long", year: "numeric" });
  }

  // ---------- rendering
  visible(m) { return !this.state.hidden.has(m.src) && (this.state.dups || !m.d); }

  renderMonth(idx) {
    const mo = this.months[idx], D = this.D;
    const y = Math.floor(mo.key / 100), mi = mo.key % 100;
    let html = `<section data-month="${idx}"><div class="month-title"><span>${MONTHS[mi - 1]} ${y}</span></div>`;
    let lastDay = 0;
    for (let i = mo.start; i <= mo.end; i++) {
      const m = this.msgs[i];
      if (!this.visible(m)) continue;
      if (m.day !== lastDay) {
        lastDay = m.day;
        const a = this.tzAt("me", m.t), b = this.tzAt("her", m.t);
        const apart = a !== b ? `<span class="apart">${esc(D.people.me)} in ${esc(placeName(a))} · ${esc(D.people.her)} in ${esc(placeName(b))}</span>` : "";
        html += `<div class="day"><b>${this.dayLabel(m.day)}</b>${apart}</div>`;
      }
      html += this.bubble(m);
    }
    return html + "</section>";
  }

  bubble(m) {
    const D = this.D, file = D.files[m.f], src = m.src;
    const info = esc(`${this.bothClocks(m)}\n${SRC[src] || src} · ${file.label}${file.tz ? ` · export read as ${placeName(file.tz)} time (${file.tz_how})` : ""}${m.d ? "\nDuplicate of a message from another file" : ""}`);
    const who = m.s === 0 ? "me" : m.s === 1 ? "her" : "sys";
    if (m.k === "system")
      return `<div class="row center" data-i="${m.i}"><span class="pill" style="--c:var(--${src})" title="${info}">${esc(m.b)}</span></div>`;
    if (m.k === "call")
      return `<div class="row center" data-i="${m.i}"><span class="pill" style="--c:var(--${src})" title="${info}">📞 ${esc(D.people[who] || "")} · ${esc(m.b)} · ${this.clock(m)}</span></div>`;
    let inner = "";
    if (m.sub) inner += `<div class="subject">✉️ ${this.highlight(esc(m.sub))}</div>`;
    if (m.k === "media" || (m.a && m.k !== "email")) {
      const name = m.a && m.a !== "media" ? m.a : "media";
      const ext = name.split(".").pop().toLowerCase();
      inner += `<div class="media">${ICON[ext] || "📎"} ${esc(name === "media" ? "Media not included in the export" : name)}</div>`;
    } else if (m.a) inner += `<div class="media">📎 ${esc(m.a)}</div>`;
    if (m.k === "deleted") inner += `<div class="text deleted">Message deleted</div>`;
    else if (m.b) inner += `<div class="text">${this.highlight(esc(m.b))}</div>`;
    return `<div class="row ${who}" data-i="${m.i}"><div class="msg${m.d ? " dup" : ""}" style="--c:var(--${src})">${inner}
      <div class="meta"><span class="src">${SRC[src] || src}</span><span>${this.clock(m)}</span></div><div class="info">${info}</div></div></div>`;
  }

  highlight(html) {
    if (this.query.length < 2) return html;
    const q = esc(this.query).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return html.replace(new RegExp(q, "gi"), x => `<mark>${x}</mark>`);
  }

  earlierButton(idx) {
    const mo = this.months[idx];
    return `<button class="earlier" data-load="${idx}">↑ ${MONTHS[mo.key % 100 - 1]} ${Math.floor(mo.key / 100)}</button>`;
  }

  showMonth(idx, focus, flash = true) {
    this.state.lo = this.state.hi = idx;
    this.thread.innerHTML = (idx > 0 ? this.earlierButton(idx - 1) : "") + this.renderMonth(idx) + `<div id="sentinel"></div>`;
    this.markCurrent(idx);
    this.fillBelow();
    if (focus !== undefined) {
      const el = this.thread.querySelector(`[data-i="${focus}"]`);
      if (el) { el.scrollIntoView({ block: flash ? "center" : "start" }); if (flash) el.classList.add("flash"); }
    } else window.scrollTo(0, 0);
  }

  fillBelow() { // append months until the page reaches well past the viewport
    const sentinel = $("sentinel");
    while (sentinel && this.state.hi < this.months.length - 1 && sentinel.getBoundingClientRect().top < innerHeight + 800) {
      this.state.hi++;
      sentinel.insertAdjacentHTML("beforebegin", this.renderMonth(this.state.hi));
    }
  }

  rerender() {
    if (!this.msgs?.length) return;
    if (window.scrollY < 10) { this.showMonth(this.state.lo); return; } // at the top: stay there
    const top = [...this.thread.querySelectorAll(".row")].find(r => r.getBoundingClientRect().top > 100);
    const i = top ? +top.dataset.i : this.months[this.state.lo]?.start;
    if (i !== undefined) this.showMonth(this.monthOf[i], top ? i : undefined, false);
  }

  markCurrent(idx) {
    document.querySelectorAll(".mo.cur").forEach(e => e.classList.remove("cur"));
    document.querySelector(`.mo[data-m="${idx}"]`)?.classList.add("cur");
    const j = $("jump"); if (j && j.value !== String(idx)) j.value = String(idx);
  }

  search(q) {
    this.query = q;
    const aside = $("aside"), res = $("results");
    if (q.length < 2) { aside.classList.remove("searching"); res.innerHTML = ""; this.rerender(); return; }
    const lq = q.toLowerCase(), hits = [];
    for (const m of this.msgs) if (this.visible(m) && m.lc.includes(lq)) { hits.push(m); if (hits.length >= 300) break; }
    aside.classList.add("searching");
    res.innerHTML = `<p style="color:var(--muted);font-size:13px;margin:8px 8px 6px">${hits.length >= 300 ? "300+" : hits.length} matches</p>` +
      hits.map(m => {
        const pos = m.lc.indexOf(lq), start = Math.max(0, pos - 30);
        const snip = (start ? "…" : "") + ((m.sub ? m.sub + " · " : "") + m.b).slice(start, pos + lq.length + 50);
        return `<button class="hit" data-i="${m.i}"><small>${this.dayLabel(m.day)} · ${esc(this.D.people[m.s === 1 ? "her" : "me"])} · ${SRC[m.src]}</small>${this.highlight(esc(snip))}</button>`;
      }).join("");
    this.rerender();
  }
}
