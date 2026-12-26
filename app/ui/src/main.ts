// SwiftDL main window. Talks to the Rust backend through api.ts; opened
// in a normal browser, mock.ts stands in for the backend.

import "./styles.css";
import { invoke, listen, currentWindow, $ } from "./api";
import type { Item, Settings, IntegrationStatus, BrowserStatus, Incoming, ProbeInfo, Header, Status, Commands, UpdateInfo, PhoneLink } from "./api";
import { icon, CATS, catOf, catDir, parts, bytes, speed, dur, when, esc, host, segBar, defaultCategories, isAbsolute } from "./util";
import type { Category } from "./util";

const appWindow = currentWindow();
const target = (e: Event) => e.target as HTMLElement;

const hydrate = () => document.querySelectorAll<HTMLElement>("i[data-icon]").forEach((el) => {
  const tpl = document.createElement("template");
  tpl.innerHTML = icon(el.dataset.icon || "file");
  const svg = tpl.content.firstElementChild as SVGElement;
  if (el.className) svg.classList.add(...el.className.split(" "));
  el.replaceWith(svg);
});

const cat = (it: { category: string }) => CATS[it.category] || CATS.Other;
const typeIcon = (name: string) => `<span class="ni-type" style="--c:${(CATS[name] || CATS.Other).color}">${icon((CATS[name] || CATS.Other).icon)}</span>`;
const ftile = (it: { category: string }, lg = false) => `<div class="ftile ${lg ? "lg" : ""}" style="--c:${cat(it).color}">${icon(cat(it).icon)}</div>`;

// Status glyph: a progress ring that fills clockwise while downloading
// (pause bars inside when paused), a dotted ring when queued, and filled
// badges for done and failed.
type StatusLike = { status: Status; size: number | null; downloaded: number };
function statusIcon(it: StatusLike) {
  const s = it.status;
  if (s === "completed") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="var(--green)"/><path d="m5.1 8.2 2 2 3.8-4" fill="none" stroke="#fff" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  if (s === "error") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7.25" fill="var(--red)"/><path d="M8 4.6v4.2" stroke="#fff" stroke-width="1.7" stroke-linecap="round"/><circle cx="8" cy="11.2" r="1" fill="#fff"/></svg>`;
  if (s === "queued") return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.4" fill="none" stroke="var(--faint)" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="0.1 3.25"/></svg>`;
  const color = s === "paused" ? "var(--amber)" : "var(--accent)";
  const r = 6.4, c = 2 * Math.PI * r, p = Math.max(0.03, Math.min(1, pct(it) / 100));
  const inner = s === "paused"
    ? `<path d="M6.6 6v4M9.4 6v4" stroke="${color}" stroke-width="1.5" stroke-linecap="round"/>`
    : `<path d="M8 5.4v4.6M6.1 8.3 8 10.2l1.9-1.9" fill="none" stroke="${color}" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>`;
  return `<svg class="status" viewBox="0 0 16 16"><circle cx="8" cy="8" r="${r}" fill="none" stroke="var(--track)" stroke-width="1.7"/><circle cx="8" cy="8" r="${r}" fill="none" stroke="${color}" stroke-width="1.7" stroke-linecap="round" stroke-dasharray="${(c * p).toFixed(2)} ${c.toFixed(2)}" transform="rotate(-90 8 8)"/>${inner}</svg>`;
}

const pct = (it: StatusLike) => (it.size ? Math.min(100, (it.downloaded / it.size) * 100) : it.status === "completed" ? 100 : 0);
const eta = (it: Item) => (it.speed > 0 && it.size ? (it.size - it.downloaded) / it.speed : Infinity);
// Place in the waiting line (1 = next).
const queuePos = (it: Item) => state.items.filter((i) => i.status === "queued").findIndex((i) => i.id === it.id) + 1;
const isActive = (it: Item) => it.status === "downloading" || it.status === "queued";
const ext = (name: string) => (/\.([a-z0-9]{1,5})$/i.exec(name || "") || [])[1]?.toUpperCase() || "";
const STATUS: Record<Status, string> = { downloading: "下载中", queued: "排队中", paused: "已暂停", completed: "已完成", error: "失败" };

// ---------- state ----------
const HISTORY = 120;
const LIMITS = [0, 256, 1024, 5120, 10240];
interface State {
  version: string;
  items: Item[]; settings: Settings | null; view: string; search: string; selected: number | null; picked: Set<number>; pending: Incoming[];
  speedHist: Map<number, number[]>; totalHist: number[]; typesOpen: boolean; integration: IntegrationStatus | null;
}
const state: State = {
  version: "",
  items: [], settings: null, view: "all", search: "", selected: null, picked: new Set<number>(), pending: [],
  speedHist: new Map(), totalHist: [], typesOpen: true, integration: null,
};
const missingIds = new Set<number>();
let missingFetchTimer: number | null = null;
let selecting = false;

const settings = (): Settings => state.settings as Settings;
interface View { name: string; icon: string; test: (i: Item) => boolean }
const VIEWS: Record<string, View> = {
  all: { name: "全部下载", icon: "inbox", test: () => true },
  active: { name: "进行中", icon: "arrowDown", test: (i) => i.status !== "completed" && i.status !== "error" },
  completed: { name: "已完成", icon: "doneCircle", test: (i) => i.status === "completed" },
  failed: { name: "失败", icon: "alert", test: (i) => i.status === "error" },
};
const byId = (id: number | null) => state.items.find((i) => i.id === id);
function visible() {
  const v = VIEWS[state.view];
  const q = state.search.trim().toLowerCase();
  return state.items.filter((it) => (v ? v.test(it) : it.category === state.view) &&
    (!q || it.filename.toLowerCase().includes(q) || it.url.toLowerCase().includes(q)));
}
const GROUPS: [Status, string][] = [
  ["downloading", "下载中"], ["queued", "排队中"], ["paused", "已暂停"], ["error", "失败"], ["completed", "已完成"],
];
function grouped(list: Item[]) {
  const sort = settings()?.listSortBy || "date";
  return GROUPS.map(([s, title]) => {
    const items = list.filter((i) => i.status === s);
    if (s === "queued") {
      // Waiting downloads are listed in the order they will start.
      const queue = new Map(state.items.map((i, n) => [i.id, n]));
      items.sort((a, b) => (queue.get(a.id) || 0) - (queue.get(b.id) || 0));
    } else {
      items.sort((a, b) => {
        if (sort === "name") {
          const d = a.filename.localeCompare(b.filename, undefined, { sensitivity: "base" });
          if (d) return d;
        } else if (sort === "size") {
          const sa = a.size ?? -1, sb = b.size ?? -1;
          const d = sb - sa;
          if (d) return d;
        } else {
          const ca = (s === "completed" ? (a.completedAt || a.addedAt) : a.addedAt);
          const cb = (s === "completed" ? (b.completedAt || b.addedAt) : b.addedAt);
          const d = cb - ca;
          if (d) return d;
        }
        const d2 = b.addedAt - a.addedAt;
        return d2 || a.id - b.id;
      });
    }
    return { s, title, items };
  }).filter((g) => g.items.length);
}
const orderIds = () => grouped(visible()).flatMap((g) => g.items.map((i) => i.id));

function scheduleRefreshMissing() {
  if (missingFetchTimer != null) window.clearTimeout(missingFetchTimer);
  missingFetchTimer = window.setTimeout(() => { void refreshMissing(); }, 200);
}

async function refreshMissing() {
  try {
    const ids = visible().filter((i) => i.status === "completed").map((i) => i.id);
    if (!ids.length) {
      if (missingIds.size) {
        const prev = new Set(missingIds);
        missingIds.clear();
        for (const id of prev) {
          const el = rowEls.get(id);
          const it = byId(id);
          if (el && it) updateRow(el, it);
        }
      }
      return;
    }
    const existing = await invoke("check_files_exists", { ids });
    const existingSet = new Set(existing);
    const nowMissing = ids.filter((id) => !existingSet.has(id));
    const oldMissing = new Set(missingIds);
    for (const id of existing) if (missingIds.has(id)) missingIds.delete(id);
    for (const id of nowMissing) missingIds.add(id);
    const added = nowMissing.filter((id) => !oldMissing.has(id));
    const removed = [...oldMissing].filter((id) => !missingIds.has(id) && ids.includes(id));
    const changed = [...new Set([...added, ...removed])];
    if (changed.length) {
      for (const id of changed) {
        const el = rowEls.get(id);
        const it = byId(id);
        if (el && it) updateRow(el, it);
      }
    }
  } catch {
    // silent drop
  }
}




// ---------- charts ----------
function areaChart(canvas: HTMLCanvasElement, data: number[], { grid = false, fill = true } = {}) {
  const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
  if (!w || !h) return;
  if (canvas.width !== Math.round(w * dpr)) { canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr); }
  const ctx = canvas.getContext("2d")!;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const css = getComputedStyle(document.documentElement);
  const accent = css.getPropertyValue("--accent").trim();
  const line = css.getPropertyValue("--border").trim();
  const faint = css.getPropertyValue("--faint").trim();
  const max = Math.max(1, ...data) * 1.2;
  // With a scale, labels get their own margin on the right so the graph
  // never draws over them.
  const gutter = grid ? 58 : 0;
  const pw = w - gutter, top = grid ? 6 : 2, bottom = grid ? 6 : 2;
  const yOf = (v: number) => h - bottom - (v / max) * (h - top - bottom);
  if (grid) {
    ctx.lineWidth = 1;
    ctx.font = `500 10.5px ${css.getPropertyValue("--font")}`;
    ctx.textBaseline = "middle";
    const hasData = data.some((v) => v > 0);
    for (const frac of [1 / 1.2, 0.5 / 1.2, 0]) {
      const y = Math.round(yOf(max * frac)) + 0.5;
      ctx.strokeStyle = line;
      ctx.setLineDash(frac ? [3, 3] : []);
      ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(pw, y); ctx.stroke();
      ctx.fillStyle = faint;
      if (hasData || !frac) ctx.fillText(frac ? speed(max * frac) : "0", pw + 8, y);
    }
    ctx.setLineDash([]);
  }
  const n = HISTORY, span = Math.max(Math.min(data.length, n), 30) - 1;
  const pts = data.slice(-n).map((v, i, a): [number, number] => [pw - (a.length - 1 - i) * (pw / span), yOf(v)]);
  if (pts.length < 2) return;
  const path = new Path2D();
  pts.forEach(([x, y], i) => {
    if (!i) path.moveTo(x, y);
    else { const [px, py] = pts[i - 1], cx = (px + x) / 2; path.bezierCurveTo(cx, py, cx, y, x, y); }
  });
  const area = new Path2D(path);
  area.lineTo(pts[pts.length - 1][0], h - bottom); area.lineTo(pts[0][0], h - bottom); area.closePath();
  const g = ctx.createLinearGradient(0, 0, 0, h);
  g.addColorStop(0, accent + "40"); g.addColorStop(1, accent + "00");
  if (fill) { ctx.fillStyle = g; ctx.fill(area); }
  ctx.strokeStyle = accent; ctx.lineWidth = 1.5; ctx.stroke(path);
}

// ---------- sidebar ----------
function renderNav() {
  const count = (fn: (i: Item) => boolean) => state.items.filter(fn).length;
  const live = state.items.some((i) => i.status === "downloading");
  const item = (view: string, label: string, ic: string, n: number, extra = "") =>
    `<button class="nav-item ${state.view === view ? "on" : ""}" data-view="${view}"><span class="ni-icon">${ic}</span><span class="ni-label">${label}</span>${extra}<span class="ni-count">${n || ""}</span></button>`;
  let html = item("all", "全部下载", icon("inbox"), state.items.length) +
    item("active", "进行中", icon("arrowDown"), count(VIEWS.active.test), live ? '<span class="ni-live"></span>' : "") +
    item("completed", "已完成", icon("doneCircle"), count(VIEWS.completed.test));
  const failed = count(VIEWS.failed.test);
  if (failed || state.view === "failed") html += item("failed", "失败", icon("alert"), failed);
  html += `<button class="nav-sec ${state.typesOpen ? "" : "closed"}" data-toggle="types">类型 ${icon("chevDown")}</button>`;
  if (state.typesOpen) for (const name of Object.keys(CATS)) html += item(name, catLabel(name), typeIcon(name), count((i) => i.category === name));
  if ($("nav").innerHTML !== html) $("nav").innerHTML = html;

  const active = state.items.filter((i) => i.status === "downloading");
  const queued = state.items.filter((i) => i.status === "queued").length;
  const total = active.reduce((s, i) => s + (i.speed || 0), 0);
  const [v, u] = total > 0 ? parts(total) : ["0", "B"];
  $("net-speed").textContent = v;
  $("net-unit").textContent = `${u}/s`;
  const left = active.reduce((s, i) => s + Math.max(0, (i.size || 0) - i.downloaded), 0);
  $("net-foot").textContent = active.length ? `${active.length} active${queued ? `, ${queued} queued` : ""} · ${bytes(left)} left` : queued ? `${queued} queued` : "Idle";
  const lim = state.settings?.speedLimitKib || 0;
  $("limit-btn").textContent = lim ? `≤ ${bytes(lim * 1024)}/s` : "不限速";
  $("limit-btn").classList.toggle("on", !!lim);
  areaChart($("net-graph"), state.totalHist);
}

// ---------- header ----------
function renderHeader(list: Item[]) {
  const v = VIEWS[state.view];
  $("h-icon").innerHTML = v ? icon(v.icon) : typeIcon(state.view);
  $("h-name").textContent = v ? v.name : catLabel(state.view);
  $("h-count").textContent = list.length ? String(list.length) : "";
  $("btn-pause-all").hidden = !list.some(isActive);
  $("btn-resume-all").hidden = !list.some((i) => i.status === "paused" || i.status === "error");
  $("btn-select").hidden = !list.length;
  $("btn-select").textContent = selecting ? "完成" : "Select";
  const showBulk = selecting || state.picked.size > 1;
  $("bulk-bar").hidden = !showBulk || !list.length;
  if (showBulk && list.length) {
    const pickedItems = list.filter((i) => state.picked.has(i.id));
    const n = pickedItems.length;
    $("bulk-count").textContent = `${n} selected`;
    $("bulk-all").textContent = list.length && n === list.length ? "全不选" : "全选";
    $("bulk-pause").disabled = !pickedItems.some(isActive);
    $("bulk-resume").disabled = !pickedItems.some((i) => i.status === "paused" || i.status === "error");
    $("bulk-delete").disabled = !n;
  }
  const sortEl = document.getElementById("sort-list") as HTMLElement | null;
  if (sortEl) {
    const cur = settings()?.listSortBy || "date";
    for (const b of sortEl.querySelectorAll<HTMLButtonElement>("[data-v]")) {
      const on = b.dataset.v === cur;
      b.classList.toggle("on", on);
      b.setAttribute("aria-pressed", String(on));
    }
  }
}

// ---------- list ----------
interface RowEl extends HTMLDivElement { _c: HTMLElement[]; _k: string[] }
const rowEls = new Map<number, RowEl>(), headEls = new Map<string, HTMLDivElement>();
function makeRow(id: number): RowEl {
  const el = document.createElement("div") as RowEl;
  el.className = "row"; el.dataset.id = String(id);
  el.innerHTML = `<span class="r-status"></span><div class="r-main"></div><div class="r-meta"></div>`;
  el._c = [...el.children] as HTMLElement[]; el._k = [];
  return el;
}
function set(el: RowEl, i: number, html: string) { if (el._k[i] !== html) { el._k[i] = html; el._c[i].innerHTML = html; } }
function meta(it: Item) {
  const p = Math.floor(pct(it));
  const mini = (cls: string) => `<span class="mini ${cls}"><i style="width:${pct(it)}%"></i></span><span class="pct">${it.size ? p + "%" : ""}</span>`;
  switch (it.status) {
    case "downloading":
      return `${mini("")}<span class="m-size">${bytes(it.downloaded)} / ${bytes(it.size)}</span><span class="m-speed">${it.speed > 0 ? speed(it.speed) : "Connecting…"}</span><span class="m-eta">${dur(eta(it))}</span>`;
    case "queued": return `${mini("queued")}<span class="m-size">${it.size ? bytes(it.size) : "—"}</span><span class="m-speed" style="color:var(--muted);font-weight:500">Queued · #${queuePos(it)}</span><span class="m-eta"></span>`;
    case "paused": return `${mini("paused")}<span class="m-size">${bytes(it.downloaded)} / ${bytes(it.size)}</span><span class="m-speed" style="color:var(--amber);font-weight:500">已暂停</span><span class="m-eta"></span>`;
    case "error": return `<span class="m-size">${bytes(it.size)}</span><span class="m-when">${when(it.addedAt)}</span>`;
    default: return `<span class="cat"><i style="background:${cat(it).color}"></i>${esc(catLabel(it.category))}</span><span class="m-size">${bytes(it.size)}</span><span class="m-when">${when(it.completedAt)}</span>`;
  }
}
function updateRow(el: RowEl, it: Item) {
  el.classList.toggle("sel", state.selected === it.id || state.picked.has(it.id));
  set(el, 0, selecting ? `<input type="checkbox" class="r-check" aria-label="Select ${esc(it.filename)}"${state.picked.has(it.id) ? " checked" : ""}>` : statusIcon(it));
  const e = ext(it.filename);
  set(el, 1, `<span class="r-name" title="${esc(it.filename)}">${esc(it.filename.replace(/\.[^.]+$/, "") || it.filename)}</span>${e ? `<span class="r-ext">${e}</span>` : ""}${it.status === "completed" && missingIds.has(it.id) ? `<span class="r-missing">Missing file</span>` : ""}${it.status === "error" ? `<span class="r-err">${esc(it.error || "Failed")}</span>` : ""}`);
  set(el, 2, meta(it));
}
function renderList() {
  const list = visible();
  const nodes = [];
  for (const g of grouped(list)) {
    let h = headEls.get(g.s);
    if (!h) { h = document.createElement("div"); h.className = "ghead"; headEls.set(g.s, h); }
    const right = g.s === "downloading" ? speed(g.items.reduce((s, i) => s + (i.speed || 0), 0)) : g.s === "completed" ? bytes(g.items.reduce((s, i) => s + (i.size || 0), 0)) : "";
    const html = `${statusIcon({ status: g.s, size: 4, downloaded: 3 })}<span>${g.title}</span><span class="gc">${g.items.length}</span><span class="gr">${right}</span>${g.s === "completed" ? `<button type="button" class="gclear" data-clear title="Remove finished downloads from the list (the files stay)">清空</button>` : ""}`;
    if (h.innerHTML !== html) h.innerHTML = html;
    nodes.push(h);
    for (const it of g.items) {
      let el = rowEls.get(it.id);
      if (!el) { el = makeRow(it.id); rowEls.set(it.id, el); }
      updateRow(el, it);
      nodes.push(el);
    }
  }
  for (const id of rowEls.keys()) if (!byId(id)) rowEls.delete(id);
  const root = $("rows");
  if (root.children.length !== nodes.length || nodes.some((n, i) => root.children[i] !== n)) root.replaceChildren(...nodes);

  $("empty").hidden = list.length > 0;
  scheduleRefreshMissing();
  if (!list.length) {
    const q = state.search.trim();
    $("empty-title").textContent = q ? "无匹配结果" : state.items.length ? "这里还没有内容" : "暂无下载";
    $("empty-text").textContent = q ? `No downloads match “${q}”.` : state.items.length ? "该视图中的下载会显示在这里。" : "粘贴链接、拖到本窗口，或在浏览器中发起下载。";
    $("empty-actions").hidden = !!q || state.items.length > 0;
  }
  return list;
}

// ---------- inspector ----------
let insKey: string | null = null;
function renderInspector() {
  const panel = $("inspector");
  const it = byId(state.selected);
  if (!it) { panel.hidden = true; insKey = null; return; }
  panel.hidden = false;
  const key = `${it.id}:${it.status}`;
  const dl = it.status === "downloading";
  if (insKey !== key) {
    insKey = key;
    panel.innerHTML = `<div class="ins-scroll">
        <div class="ins-top"><span class="ins-glyph">${icon(cat(it).icon)}</span><div class="ins-head"><div class="ins-title">${esc(it.filename)}</div><div class="ins-meta" id="ins-chips"></div></div><button class="sq-btn" data-ins="close" title="关闭（Esc）">${icon("x")}</button></div>
        <div class="ins-sec"><div class="ins-sec-head">Progress<span id="ins-pct"></span></div><div class="segbar" id="ins-bar"></div><dl class="props" id="ins-stats"></dl></div>
        <div class="ins-sec" id="ins-graph-sec"><div class="ins-sec-head">速度<span id="ins-peak"></span></div><canvas id="ins-graph"></canvas></div>
        <div class="ins-sec"><div class="ins-sec-head">Details</div><dl class="props" id="ins-props"></dl></div>
      </div>
      <div class="ins-foot" id="ins-foot"></div>`;
  }
  const finishing = dl && !!it.size && it.downloaded >= it.size;
  const meta = `<span class="st-${it.status}">${finishing ? "正在收尾…" : STATUS[it.status]}</span><span class="trunc">from ${esc(host(it.url))}</span>`;
  if ($("ins-chips").innerHTML !== meta) $("ins-chips").innerHTML = meta;

  $("ins-pct").textContent = it.size ? `${Math.floor(pct(it))}%` : "";
  const bar = $("ins-bar");
  bar.className = `segbar ${it.status}`;
  segBar(bar, null, undefined, pct(it));
  const row = (k: string, v: string) => `<dt>${k}</dt><dd><span>${v}</span></dd>`;
  const stats = it.status === "completed"
    ? row("大小", bytes(it.size)) + row("已完成", when(it.completedAt) || "—") + (it.verified ? row("Checksum", "SHA-256 matches") : "")
    : row("已下载", it.size ? `${bytes(it.downloaded)} of ${bytes(it.size)}` : bytes(it.downloaded)) +
      (dl && !finishing ? row("速度", speed(it.speed)) + row("剩余时间", dur(eta(it))) : "") +
      (dl && it.connections ? row("连接数", String(it.connections)) : "");
  if ($("ins-stats").innerHTML !== stats) $("ins-stats").innerHTML = stats;

  const hist = state.speedHist.get(it.id) || [];
  $("ins-graph-sec").hidden = !hist.some((v: number) => v > 0);
  if (!$("ins-graph-sec").hidden) { areaChart($("ins-graph"), hist, { fill: false }); $("ins-peak").textContent = `Peak ${speed(Math.max(...hist))}`; }

  const dir = it.path.replace(/[\\/][^\\/]*$/, "");
  const props = `
    <dt>保存位置</dt><dd><button type="button" class="link" data-ins="folder" title="${esc(it.path)}">${esc(dir)}</button><button type="button" class="copy" data-ins="copy-path" title="复制路径" aria-label="复制路径">${icon("copy")}</button></dd>
    <dt>Source</dt><dd><span title="${esc(it.url)}">${esc(it.url)}</span><button type="button" class="copy" data-ins="copy" title="复制链接" aria-label="复制链接">${icon("copy")}</button></dd>
    <dt>Queue</dt><dd><select class="queue-select" id="ins-queue" aria-label="Download queue" ${it.status === "downloading" || it.status === "completed" ? "disabled" : ""}><option value="">Default</option>${Object.keys(settings().queues || {}).map((q) => `<option value="${esc(q)}"${q === it.queue ? " selected" : ""}>${esc(q)}</option>`).join("")}</select></dd>
    <dt>Resumable</dt><dd><span>${it.resumable ? "是" : "否，服务器不支持"}</span></dd>
    <dt>Added</dt><dd><span>${new Date(it.addedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" })}</span></dd>
    ${it.error ? `<dt>Error</dt><dd><span style="color:var(--red)" title="${esc(it.error)}">${esc(it.error)}</span></dd>` : ""}`;
  if ($("ins-props").innerHTML !== props) $("ins-props").innerHTML = props;

  const primary = it.status === "completed" ? `<button class="btn primary" data-ins="open">打开</button>`
    : it.status === "error" ? `<button class="btn" data-ins="browser" title="在浏览器中打开该链接，用你自己的登录会话下载">用浏览器下载</button><button class="btn primary" data-ins="resume">重试</button>`
    : isActive(it) ? `<button class="btn" data-ins="pause">暂停</button>`
    : `<button class="btn primary" data-ins="resume">继续</button>`;
  const foot = `<button class="btn" data-ins="folder">在文件夹中显示</button>${primary}<button class="btn icon" data-ins="more" title="更多">${icon("more")}</button>`;
  if ($("ins-foot").innerHTML !== foot) $("ins-foot").innerHTML = foot;
}

// ---------- browser integration ----------
let loadedOnce = false;
async function loadIntegration() {
  const before = state.integration?.lastSeen || 0;
  try { state.integration = await invoke("integration_status"); } catch { state.integration = null; }
  const now = state.integration;
  // The extension checks in as soon as it is added or reloaded: say so at once.
  if (now?.lastSeen && now.lastSeen > before && (!before || $("dlg-ext").open)) {
    const who = now.browsers.filter((x) => x.lastSeen).sort((x, y) => (y.lastSeen || 0) - (x.lastSeen || 0))[0];
    if ($("dlg-ext").open) $("dlg-ext").close();
    if (loadedOnce) toast(`Connected in ${who?.name || "你的浏览器"}`, "ok");
  }
  loadedOnce = true;
  renderOnboard();
  if ($("dlg-settings").open) renderBrowserPanel();
}
const installedBrowsers = (): BrowserStatus[] => (state.integration?.browsers || []).filter((b) => b.installed);
function renderOnboard() {
  const card = $("onboard");
  const i = state.integration;
  const show = !!i && !i.lastSeen && !state.settings?.onboardingDismissed && installedBrowsers().length > 0;
  card.hidden = !show;
  if (!show || !i) return;
  // Until the extension is on the Chrome Web Store, store buttons would lead
  // to a missing page, so offer the guided manual install instead.
  const actions = i.storeAvailable
    ? installedBrowsers().slice(0, 3).map((b) => `<button class="link-btn" data-store="${b.id}">Add to ${b.name}</button>`).join("")
    : `<button class="link-btn" data-guide>添加扩展</button>`;
  const html = `<span class="ob-icon">${icon("globe")}</span>
    <span class="ob-text"><b>Connect your browser</b>Catch downloads automatically and get a download button on videos</span>
    <span class="ob-actions">${actions}<button class="sq-btn" data-dismiss title="忽略">${icon("x")}</button></span>`;
  // innerHTML never reads back identical, so compare with what we wrote last;
  // rebuilding it on every poll replaced the button mid-click.
  if (card.dataset.html !== html) { card.innerHTML = html; card.dataset.html = html; }
}
// One flow for every entry point: the banner, the empty state, the command
// palette and each browser in Settings → Browser.
const EXT_PAGE: Record<string, string> = { edge: "edge://extensions", brave: "brave://extensions", vivaldi: "vivaldi://extensions", firefox: "about:debugging" };
let guidePoll = 0;
async function openExtensionGuide(browserId?: string) {
  const i = state.integration;
  // Firefox has its listing on Firefox Add-ons; Chromium browsers wait for the Chrome Web Store.
  if (browserId === "firefox" || (i?.storeAvailable && browserId)) return openStore(browserId);
  const dir = await invoke("extension_dir").catch(() => null);
  const ff = browserId === "firefox";
  const path = (dir || "%LOCALAPPDATA%\\SwiftDL\\extension") + (ff ? "-firefox" : "");
  $("ext-path").textContent = path;
  $("ext-path").title = path;
  const b = installedBrowsers().find((x) => x.id === browserId);
  $("ext-step1").innerHTML = ff
    ? "Firefox: open <code>about:debugging</code>, choose This Firefox, then Load Temporary Add-on and pick <code>manifest.json</code> in the folder below"
    : `Type <code>${EXT_PAGE[browserId || ""] || "chrome://extensions"}</code> in the address bar${b ? `, or open it in ${b.name}:` : ""}`;
  const choices = b ? [b] : installedBrowsers().filter((x) => x.id !== "firefox");
  $("ext-browsers").innerHTML = choices.map((x) => `<button type="button" class="btn sm" data-open-ext="${x.id}"><img class="blogo sm" src="browsers/${x.id}.svg" alt="">Open in ${x.name}</button>`).join("");
  $("ext-wait").textContent = "正在等待扩展连接…";
  if (!$("dlg-ext").open) $("dlg-ext").showModal();
  if (b) openExtPage(b.id);
  // Check often while the guide is open, so it notices the connection at once.
  clearInterval(guidePoll);
  guidePoll = window.setInterval(() => {
    if (!$("dlg-ext").open) return clearInterval(guidePoll);
    loadIntegration();
  }, 1500);
}
async function openExtPage(id: string) {
  copy($("ext-path").textContent || "", "Folder path copied, paste it into the picker");
  try { await invoke("open_extensions_page", { browser: id }); }
  catch (e) { toast(esc(String(e)), "err"); }
}
$("ext-browsers").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-open-ext]"); if (b) openExtPage(b.dataset.openExt!); });
$("ext-copy").innerHTML = icon("copy");
$("ext-copy").onclick = () => copy($("ext-path").textContent || "", "Folder path copied");
$("ext-open").onclick = () => call("open_extension_folder");
$("ext-ff-store").onclick = (e) => { e.preventDefault(); openStore("firefox"); };
$("onboard").addEventListener("click", async (e) => {
  if (target(e).closest<HTMLElement>("[data-guide]")) return openExtensionGuide();
  const s = target(e).closest<HTMLElement>("[data-store]");
  if (s) return openStore(s.dataset.store!);
  if (target(e).closest<HTMLElement>("[data-dismiss]")) {
    await saveSettings({ ...settings(), onboardingDismissed: true });
    renderOnboard();
  }
});
async function openStore(browser: string) {
  await call("open_store", { browser });
  toast(browser === "firefox" ? "已打开 Firefox 扩展商店，请在那里点击“添加到 Firefox”。" : "已打开扩展页面，请在那里点击“添加到浏览器”。", "ok");
}
function renderBrowserPanel() {
  const i = state.integration;
  if (!i) return;
  const store = i.storeAvailable;
  const hint = "点击下方浏览器旁的“添加”";
  const connected = i.browsers.filter((b) => b.lastSeen).sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
  const logo = (b: BrowserStatus, cls = "") => `<img class="blogo ${cls}" src="browsers/${b.id}.svg" alt="" width="28" height="28">`;
  $("ext-status").innerHTML = connected.length
    ? `${logo(connected[0])}<div class="sr-text"><b>Connected in ${connected.map((b) => b.name).join(", ").replace(/, ([^,]*)$/, " and $1")}</b><span>Last active ${when(connected[0].lastSeen).toLowerCase()}</span></div>`
    : `<div class="sr-text"><b>Not connected yet</b><span>${hint}</span></div>`;
  const rank = (b: BrowserStatus) => (b.lastSeen ? 2 : b.installed ? 1 : 0);
  $("browser-list").innerHTML = [...i.browsers].sort((a, b) => rank(b) - rank(a)).map((b) => {
    const sub = b.lastSeen ? `Connected · last active ${when(b.lastSeen).toLowerCase()}`
      : !b.installed ? "未安装"
      : store && b.autoOffer ? "已安装 · 下次启动时会提示启用扩展" : "已安装";
    return `<div class="set-row">
      ${logo(b, b.installed || b.lastSeen ? "" : "off")}
      <div class="sr-text"><b>${b.name}</b><span>${sub}</span></div>
      ${!b.lastSeen && b.installed ? `<button type="button" class="btn sm" data-add="${b.id}">Add to ${b.name}</button>` : ""}</div>`;
  }).join("");
  $("ext-saveas").hidden = !connected.length;
  // The automatic offer only works once the extension is on the store.
  ($("set-offer").closest(".set-group") as HTMLElement).hidden = !store;
}
$("set-log").onclick = () => call("open_log");
$("browser-list").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-add]"); if (b) openExtensionGuide(b.dataset.add); });

function render() {
  if (state.selected != null && !byId(state.selected)) state.selected = null;
  for (const id of [...state.picked]) if (!byId(id)) state.picked.delete(id);
  const list = renderList();
  renderNav();
  renderHeader(list);
  renderInspector();
}

// ---------- toasts ----------
type ToastKind = "info" | "ok" | "err" | "dl";
function toast(msg: string, kind: ToastKind = "info") {
  const el = document.createElement("div");
  el.className = "toast";
  const ic = kind === "ok" ? "check" : kind === "err" ? "alert" : kind === "dl" ? "download" : "info";
  el.innerHTML = `<span class="t-ic ${kind}">${icon(ic)}</span><span>${msg}</span>`;
  $("toasts").append(el);
  setTimeout(() => { el.classList.add("out"); setTimeout(() => el.remove(), 200); }, 2800);
  while ($("toasts").children.length > 3) $("toasts").firstElementChild?.remove();
}
/** invoke(), with any error shown as a toast. */
async function call<K extends keyof Commands>(cmd: K, ...args: Commands[K][0] extends void ? [] : [Commands[K][0]]): Promise<Commands[K][1]> {
  try { return await invoke(cmd, ...args); } catch (e) { toast(esc(String(e)), "err"); throw e; }
}

// ---------- actions ----------
const resume = (ids: number[]) => { if (ids.length) call("resume", { ids }); };
const restart = (ids: number[]) => { if (ids.length) call("restart", { ids }); };
const pause = (ids: number[]) => { if (ids.length) call("pause", { ids }); };
const copy = (text: string, msg: string) => navigator.clipboard.writeText(text).then(() => toast(msg, "ok"));
function toggle(it: Item | null | undefined) {
  if (!it || it.status === "completed") return;
  if (isActive(it)) pause([it.id]); else resume([it.id]);
}
function askDelete(it: Item | null | undefined) {
  if (!it) return;
  const dlg = $("dlg-delete");
  const live = it.status !== "completed";
  $("del-title").textContent = live ? "取消此下载？" : "从列表中移除？";
  $("del-text").textContent = live ? `“${it.filename}” will stop and its partial data will be deleted.` : `“${it.filename}” will be removed from SwiftDL.`;
  $("del-ok").textContent = live ? "取消下载" : "移除";
  $("del-files").checked = false;
  $("del-files-row").hidden = live;
  dlg.returnValue = "";
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    call("remove", { ids: [it.id], deleteFiles: $("del-files").checked });
    toast(live ? "下载已取消" : "已从列表移除", "ok");
  };
  dlg.showModal();
}
// The downloads an action applies to. While picking several, exactly the ticked
// ones on screen (what the bar counts); otherwise the selected one.
const chosen = (): Item[] => {
  if (selecting || state.picked.size > 1) return visible().filter((i) => state.picked.has(i.id));
  const ids = new Set(state.picked);
  if (state.selected != null) ids.add(state.selected);
  return state.items.filter((i) => ids.has(i.id));
};
function askDeleteMany(items: Item[]) {
  if (items.length < 2) return askDelete(items[0]);
  const dlg = $("dlg-delete");
  const live = items.filter((i) => i.status !== "completed").length;
  $("del-title").textContent = `Remove ${items.length} downloads?`;
  $("del-text").textContent = live ? `${live} still running or waiting will stop and their partial data will be deleted. The rest will be removed from SwiftDL.` : `${items.length} downloads will be removed from SwiftDL.`;
  $("del-ok").textContent = `Remove ${items.length}`;
  $("del-files").checked = false;
  $("del-files-row").hidden = live === items.length;
  dlg.returnValue = "";
  dlg.onclose = () => {
    if (dlg.returnValue !== "ok") return;
    call("remove", { ids: items.map((i) => i.id), deleteFiles: $("del-files").checked });
    state.picked.clear();
    toast(`Removed ${items.length} downloads`, "ok");
  };
  dlg.showModal();
}
function manyMenu(items: Item[], x: number, y: number) {
  const ids = items.map((i) => i.id);
  showMenu(x, y, [
    { title: `${items.length} downloads selected` },
    { icon: "pause", label: `Pause ${items.length}`, run: () => pause(ids) },
    { icon: "play", label: `Resume ${items.length}`, run: () => resume(ids) },
    "-",
    { icon: "trash", label: `Remove ${items.length}…`, danger: true, run: () => askDeleteMany(items) },
  ]);
}
function act(name: string, it: Item | null | undefined, anchor?: HTMLElement) {
  if (!it) return;
  switch (name) {
    case "open": return void call("open_file", { id: it.id }).catch(() => { void refreshMissing(); });
    case "folder": return void call("open_folder", { id: it.id }).catch(() => { void refreshMissing(); });
    case "pause": return pause([it.id]);
    case "resume": return resume([it.id]);
    case "browser": return void call("open_in_browser", { url: it.url });
    case "copy": return void copy(it.url, "链接已复制");
    case "copy-path": return void copy(it.path, "路径已复制");
    case "delete": return askDelete(it);
    case "more": { const r = anchor!.getBoundingClientRect(); return itemMenu(it, r.right - 220, r.top - 8, true); }
  }
}
function select(id: number | null, scroll = true) {
  state.selected = id;
  render();
  if (scroll && id != null) rowEls.get(id)?.scrollIntoView({ block: "nearest" });
}
function move(d: number) {
  const ids = orderIds();
  if (!ids.length) return;
  const i = state.selected == null ? -1 : ids.indexOf(state.selected);
  select(ids[i < 0 ? (d > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, i + d))]);
}

// ---------- menus ----------
interface MenuEntry { label: string; icon?: string; keys?: string[]; enabled?: boolean; danger?: boolean; checked?: boolean; dot?: string; run: () => void }
type MenuLine = MenuEntry | "-" | { title: string };
function showMenu(x: number, y: number, entries: MenuLine[], above = false) {
  const menu = $("menu");
  menu.innerHTML = entries.map((e, i) => e === "-" ? `<div class="msep"></div>` : "title" in e ? `<div class="mtitle">${e.title}</div>` :
    `<button data-i="${i}" class="${e.danger ? "danger" : ""}" ${e.enabled === false ? "disabled" : ""}>${e.icon ? icon(e.icon) : e.dot ? `<span class="ni-dot" style="background:${e.dot};margin:0 3px"></span>` : ""}<span>${e.label}</span>${e.checked ? `<span class="mcheck">${icon("check")}</span>` : e.keys ? `<span class="mh">${e.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>` : ""}</button>`).join("");
  menu.onclick = (ev) => { const b = target(ev).closest<HTMLElement>("button[data-i]"); if (b) { menu.hidden = true; (entries[Number(b.dataset.i)] as MenuEntry).run(); } };
  menu.hidden = false;
  const r = menu.getBoundingClientRect();
  if (above) y = y - r.height;
  menu.style.left = `${Math.max(8, Math.min(x, innerWidth - r.width - 8))}px`;
  menu.style.top = `${Math.max(8, Math.min(y, innerHeight - r.height - 8))}px`;
}
async function downloadNext(it: Item) {
  const ok = await invoke("download_next", { id: it.id }).catch(() => false);
  toast(ok ? "将作为下一个下载" : "它不在等待队列中", ok ? "ok" : undefined);
}
// A link that expired: copy the fresh one, then this carries on where it stopped.
async function replaceLink(it: Item) {
  const url = await readClip();
  if (!url) return toast("请先复制新链接，再重新选择此项");
  try { await invoke("set_url", { id: it.id, url }); toast("链接已替换，继续下载", "ok"); }
  catch (e) { toast(esc(String(e)), "err"); }
}
function itemMenu(it: Item, x: number, y: number, above = false) {
  showMenu(x, y, [
    { icon: "open", label: "打开", keys: ["Enter"], enabled: it.status === "completed", run: () => act("open", it) },
    { icon: "folder", label: "在文件夹中显示", keys: ["O"], run: () => act("folder", it) },
    "-",
    isActive(it) ? { icon: "pause", label: "暂停", keys: ["Space"], run: () => pause([it.id]) }
      : { icon: it.status === "error" ? "retry" : "play", label: it.status === "error" ? "重试" : "继续", keys: ["Space"], enabled: it.status !== "completed", run: () => resume([it.id]) },
    { icon: "retry", label: "Start over", enabled: it.status === "error" && !it.format && !it.torrentFiles, run: () => restart([it.id]) },
    { icon: "play", label: "下一个下载", enabled: it.status === "queued", run: () => downloadNext(it) },
    { icon: "open", label: "用浏览器下载", enabled: it.status === "error", run: () => act("browser", it) },
    { icon: "link", label: "用剪贴板链接替换", enabled: it.status === "error" || it.status === "paused", run: () => replaceLink(it) },
    { icon: "link", label: "复制链接", keys: ["C"], run: () => act("copy", it) },
    "-",
    { icon: "trash", label: it.status === "completed" ? "移除…" : "取消下载…", keys: ["Del"], danger: true, run: () => askDelete(it) },
  ], above);
}
document.addEventListener("mousedown", (e) => { if (!target(e).closest<HTMLElement>("#menu") && !target(e).closest<HTMLElement>("#limit-btn") && !target(e).closest<HTMLElement>("[data-ins=more]")) $("menu").hidden = true; });
document.addEventListener("contextmenu", (e) => { if (!target(e).closest<HTMLElement>("input, textarea")) e.preventDefault(); });

// ---------- events ----------
// Double-click is read from mousedown's click count: a live row's details
// are replaced every half second, and "dblclick" doesn't fire when the
// element under the first click is gone by the second.
$("rows").addEventListener("click", async (e) => {
  if (!target(e).closest<HTMLElement>("[data-clear]")) return;
  const ids = state.items.filter((i) => i.status === "completed").map((i) => i.id);
  if (!ids.length) return;
  await call("remove", { ids, deleteFiles: false });
  toast(`Cleared ${ids.length} from the list`, "ok");
});
$("rows").addEventListener("mousedown", (e) => {
  const r = target(e).closest<HTMLElement>(".row"), it = r ? byId(Number(r.dataset.id)) : undefined;
  if (!it || e.button !== 0) return;
  if (selecting) {
    e.preventDefault();
    if (state.picked.has(it.id)) state.picked.delete(it.id); else state.picked.add(it.id);
    render();
    return;
  }
  if (e.detail === 2) { if (it.status === "completed") act("open", it); else toggle(it); return; }
  // Ctrl/Cmd+click adds or removes one; Shift+click takes everything in between.
  if (e.ctrlKey || e.metaKey) {
    if (state.selected != null) state.picked.add(state.selected);
    if (state.picked.has(it.id) && state.selected !== it.id) state.picked.delete(it.id); else state.picked.add(it.id);
    state.selected = it.id;
    render();
    return;
  }
  if (e.shiftKey && state.selected != null) {
    const ids = orderIds(), a = ids.indexOf(state.selected), b = ids.indexOf(it.id);
    if (a >= 0 && b >= 0) { state.picked = new Set(ids.slice(Math.min(a, b), Math.max(a, b) + 1)); render(); return; }
  }
  state.picked.clear();
  select(it.id, false);
});
$("rows").addEventListener("contextmenu", (e) => { const r = target(e).closest<HTMLElement>(".row"); const it = r ? byId(Number(r.dataset.id)) : undefined; if (it && state.picked.size > 1 && state.picked.has(it.id)) { e.preventDefault(); manyMenu(chosen(), e.clientX, e.clientY); } else if (it) { e.preventDefault(); itemMenu(it, e.clientX, e.clientY); } });
$("list").addEventListener("mousedown", (e) => { if (!target(e).closest<HTMLElement>(".row") && !target(e).closest<HTMLElement>(".ghead") && !target(e).closest<HTMLElement>(".empty") && !target(e).closest<HTMLElement>("#bulk-bar") && state.selected != null) { state.selected = null; render(); } });
$("inspector").addEventListener("change", async (e) => {
  const input = target(e) as HTMLSelectElement;
  const it = byId(state.selected);
  if (input.id !== "ins-queue" || !it) return;
  try { await invoke("set_queue", { id: it.id, queue: input.value }); }
  catch (error) { toast(String(error), "err"); renderInspector(); }
});
$("inspector").addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-ins]");
  if (!b) return;
  if (b.dataset.ins === "close") { state.selected = null; render(); return; }
  act(b.dataset.ins!, byId(state.selected), b);
});
$("nav").addEventListener("click", (e) => {
  if (target(e).closest<HTMLElement>("[data-toggle]")) { state.typesOpen = !state.typesOpen; render(); return; }
  const b = target(e).closest<HTMLElement>("[data-view]");
  if (b) { state.view = b.dataset.view!; state.search = ""; render(); }
});
$("btn-pause-all").onclick = () => pause(visible().filter(isActive).map((i) => i.id));
$("btn-resume-all").onclick = () => resume(visible().filter((i: Item) => i.status === "paused" || i.status === "error").map((i) => i.id));
const exitSelect = () => { selecting = false; state.picked.clear(); render(); };
$("btn-select").onclick = () => { if (selecting) exitSelect(); else { selecting = true; if (state.selected != null) state.picked.add(state.selected); render(); } };
$("bulk-done").onclick = exitSelect;
$("bulk-all").onclick = () => { const ids = orderIds(); const all = ids.length && ids.every((id) => state.picked.has(id)); state.picked = all ? new Set() : new Set(ids); render(); };
$("bulk-pause").onclick = () => pause(chosen().filter(isActive).map((i) => i.id));
$("bulk-resume").onclick = () => resume(chosen().filter((i) => i.status === "paused" || i.status === "error").map((i) => i.id));
$("bulk-delete").onclick = () => { const items = chosen(); if (items.length) askDeleteMany(items); };
document.getElementById("sort-list")?.addEventListener("click", (e) => {
  const b = (e.target as HTMLElement).closest<HTMLButtonElement>("[data-v]");
  if (!b?.dataset.v) return;
  const v = b.dataset.v as Settings["listSortBy"];
  if (!["date","name","size"].includes(v as string)) return;
  if (settings().listSortBy === v) return;
  void saveSettings({ ...settings(), listSortBy: v });
});
$("btn-add").onclick = $("empty-add").onclick = () => openComposer();
$("btn-palette").onclick = $("btn-search").onclick = () => openPalette();
$("btn-settings").onclick = () => openSettings();
$("empty-ext").onclick = () => openExtensionGuide();
$("w-min").onclick = () => appWindow?.minimize();
$("w-max").onclick = () => appWindow?.toggleMaximize();
$("w-close").onclick = () => appWindow?.close();
if (!appWindow) $("win-ctrls").hidden = true;

async function setLimit(k: number) {
  await saveSettings({ ...settings(), speedLimitKib: k });
  toast(k ? `Speed limited to ${bytes(k * 1024)}/s` : "已取消限速", "ok");
}
const limitEntries = (): MenuLine[] => [
  { title: "速度限制" },
  ...LIMITS.map((k): MenuEntry => ({ label: k ? `${bytes(k * 1024)}/s` : "不限速", checked: k === settings().speedLimitKib, run: () => setLimit(k) })),
  "-",
  { icon: "sliders", label: "自定义…", run: () => openSettings("speed") },
];
$("limit-btn").onclick = (e) => { const r = (e.currentTarget as HTMLElement).getBoundingClientRect(); showMenu(r.left, r.top - 6, limitEntries(), true); };

document.addEventListener("keydown", (e) => {
  const mod = e.ctrlKey || e.metaKey, k = e.key;
  if (mod && k.toLowerCase() === "k") { e.preventDefault(); if (!$("dlg-palette").open) openPalette(); return; }
  if (document.querySelector("dialog[open]") || target(e).closest?.("input, textarea, select")) return;
  const it = byId(state.selected);
  if (mod && k.toLowerCase() === "n") { e.preventDefault(); openComposer(); }
  else if (mod && k === ",") { e.preventDefault(); openSettings(); }
  else if (mod && k.toLowerCase() === "a") { e.preventDefault(); state.picked = new Set(orderIds()); render(); }
  else if (mod) return;
  else if (k === "ArrowDown" || k === "j") { e.preventDefault(); move(1); }
  else if (k === "ArrowUp" || k === "k") { e.preventDefault(); move(-1); }
  else if (k === " ") { e.preventDefault(); toggle(it); }
  else if (k === "Enter" && it) { e.preventDefault(); if (it.status === "completed") act("open", it); else toggle(it); }
  else if ((k === "Delete" || k === "Backspace") && (it || state.picked.size)) { e.preventDefault(); const items = chosen(); if (items.length) askDeleteMany(items); }
  else if (k === "o" && it) act("folder", it);
  else if (k === "c" && it) act("copy", it);
  else if (k === "n") openComposer();
  else if (k === "/") { e.preventDefault(); openPalette(); }
  else if (k === "Escape") { selecting = false; state.selected = null; state.picked.clear(); render(); }
});

const firstUrl = (t: string | null | undefined) => (t || "").split(/\s+/).find((s) => /^(https?:\/\/|magnet:\?)\S+$/i.test(s));
function expandPastedLinks(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (u: string) => { if (!seen.has(u)) { seen.add(u); out.push(u); } };
  for (const raw of (text || "").split(/\s+/)) {
    const token = raw.trim();
    if (!/^(https?:\/\/|ftp:\/\/|magnet:\?)\S+/i.test(token)) continue;
    // Brackets in a magnet link are part of its name, not a pattern.
    const m = /^magnet:/i.test(token) ? null : token.match(/\[(\d+)-(\d+)\]/);
    if (m) {
      const a = Number(m[1]), b = Number(m[2]), width = m[1].length;
      if (Number.isFinite(a) && Number.isFinite(b) && b >= a && b - a < 500) {
        for (let i = a; i <= b; i++) push(token.replace(m[0], String(i).padStart(width, "0")));
        continue;
      }
    }
    push(token);
  }
  return out;
}
function urlDisplayName(url: string): string {
  try {
    const seg = decodeURIComponent(new URL(url).pathname.split("/").filter(Boolean).pop() || "");
    if (seg) return seg;
  } catch {}
  return url;
}
document.addEventListener("paste", (e) => {
  if (document.querySelector("dialog[open]") || target(e).closest?.("input, textarea, select")) return;
  const text = e.clipboardData?.getData("text") || "";
  const many = expandPastedLinks(text);
  if (many.length > 1 || (many.length === 1 && /\[\d+-\d+\]/.test(text))) {
    e.preventDefault();
    openLinkReview(many);
    return;
  }
  const url = firstUrl(text);
  if (url) openComposer({ url });
});
let drag = 0;
document.addEventListener("dragenter", (e) => { if ([...(e.dataTransfer?.types || [])].some((t) => t === "text/uri-list" || t === "text/plain")) { drag++; $("drop").hidden = false; } });
document.addEventListener("dragleave", () => { if (--drag <= 0) { drag = 0; $("drop").hidden = true; } });
document.addEventListener("dragover", (e) => e.preventDefault());
document.addEventListener("drop", (e) => {
  e.preventDefault(); drag = 0; $("drop").hidden = true;
  const url = firstUrl(e.dataTransfer?.getData("text/uri-list") || e.dataTransfer?.getData("text/plain"));
  if (url) openComposer({ url });
});

// ---------- command palette ----------
interface PalItem { label: string; icon?: string; type?: string; status?: Item; sub?: string; keys?: string[]; run: () => void }
type PalLine = PalItem | { title: string };
const pal: { items: PalLine[]; sel: number } = { items: [], sel: 0 };
const selectable = () => pal.items.filter((i): i is PalItem => !("title" in i));
function paletteItems(q: string): PalLine[] {
  q = q.trim().toLowerCase();
  const match = (s: string) => !q || s.toLowerCase().includes(q);
  const out: PalLine[] = [];
  const actions: PalItem[] = [
    { icon: "plus", label: "新建下载", keys: ["Ctrl", "N"], run: () => openComposer() },
    { icon: "pause", label: "暂停全部下载", run: () => pause(state.items.filter(isActive).map((i) => i.id)) },
    { icon: "play", label: "继续全部下载", run: () => resume(state.items.filter((i) => i.status === "paused" || i.status === "error").map((i) => i.id)) },
    ...LIMITS.map((k): PalItem => ({ icon: "gauge", label: k ? `Limit speed to ${bytes(k * 1024)}/s` : "取消限速", run: () => setLimit(k) })),
    { icon: "settings", label: "打开设置", keys: ["Ctrl", ","], run: () => openSettings() },
    { icon: "globe", label: "设置浏览器扩展", run: () => openExtensionGuide() },
  ].filter((a) => match(a.label));
  const views: PalItem[] = [
    ...Object.entries(VIEWS).map(([k, v]): PalItem => ({ icon: v.icon, label: `转到 ${v.name}`, run: () => { state.view = k; render(); } })),
    ...Object.keys(CATS).map((c): PalItem => ({ type: c, label: `转到 ${catLabel(c)}`, run: () => { state.view = c; render(); } })),
  ].filter((a) => match(a.label));
  const dls = state.items.filter((i) => q && (i.filename.toLowerCase().includes(q) || i.url.toLowerCase().includes(q))).slice(0, 8)
    .map((i): PalItem => ({ status: i, label: i.filename, sub: STATUS[i.status], run: () => { state.view = "all"; select(i.id); } }));
  if (dls.length) out.push({ title: "下载" }, ...dls);
  if (actions.length) out.push({ title: "操作" }, ...actions);
  if (views.length && q) out.push({ title: "导航" }, ...views);
  else if (!q) out.push({ title: "导航" }, ...views.slice(0, 4));
  return out;
}
function renderPalette() {
  const q = $("pal-q").value;
  pal.items = paletteItems(q);
  const sel = selectable();
  pal.sel = Math.min(pal.sel, Math.max(0, sel.length - 1));
  let n = -1;
  $("pal-list").innerHTML = sel.length ? pal.items.map((i) => {
    if ("title" in i) return `<div class="pal-sec">${i.title}</div>`;
    n++;
    const ic = i.status ? statusIcon(i.status) : i.type ? typeIcon(i.type) : icon(i.icon || "file");
    return `<button class="pal-item ${n === pal.sel ? "on" : ""}" data-n="${n}"><span class="pi-ic">${ic}</span><span class="pi-label">${esc(i.label)}${i.sub ? `<span class="pi-sub">${i.sub}</span>` : ""}</span>${i.keys ? `<span class="pi-right">${i.keys.map((k) => `<kbd>${k}</kbd>`).join("")}</span>` : ""}</button>`;
  }).join("") : `<div class="pal-empty">No results for “${esc(q)}”</div>`;
  $("pal-list").querySelector(".pal-item.on")?.scrollIntoView({ block: "nearest" });
}
function openPalette() {
  pal.sel = 0;
  $("pal-q").value = "";
  renderPalette();
  $("dlg-palette").showModal();
  $("pal-q").focus();
}
function runPalette(n: number) {
  const item = selectable()[n];
  if (!item) return;
  $("dlg-palette").close();
  item.run();
}
$("pal-q").addEventListener("input", () => { pal.sel = 0; renderPalette(); });
$("pal-q").addEventListener("keydown", (e) => {
  const count = selectable().length;
  if (e.key === "ArrowDown") { e.preventDefault(); pal.sel = (pal.sel + 1) % Math.max(1, count); renderPalette(); }
  else if (e.key === "ArrowUp") { e.preventDefault(); pal.sel = (pal.sel - 1 + count) % Math.max(1, count); renderPalette(); }
  else if (e.key === "Enter") { e.preventDefault(); runPalette(pal.sel); }
});
$("pal-list").addEventListener("mousemove", (e) => {
  const b = target(e).closest<HTMLElement>(".pal-item");
  if (b && Number(b.dataset.n) !== pal.sel) { pal.sel = Number(b.dataset.n); $("pal-list").querySelectorAll(".pal-item").forEach((x) => x.classList.toggle("on", x === b)); }
});
$("pal-list").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>(".pal-item"); if (b) runPalette(Number(b.dataset.n)); });
$("dlg-palette").addEventListener("click", (e) => { if (e.target === $("dlg-palette")) $("dlg-palette").close(); });

// ---------- composer (new download) ----------
const add: { headers: Header[]; seq: number; timer: number; dirTouched: boolean; dir: string; info: ProbeInfo | null; suggest: string } =
  { headers: [], seq: 0, timer: 0, dirTouched: false, dir: "", info: null, suggest: "" };
interface ComposerInput { url: string; headers?: Header[]; filename?: string | null }
function openComposer(incoming?: ComposerInput) {
  const dlg = $("dlg-add");
  if (dlg.open) return;
  add.headers = incoming?.headers || [];
  add.suggest = incoming?.filename || "";
  add.dirTouched = false;
  add.info = null;
  add.dir = state.settings?.downloadDir || "";
  $("add-url").value = incoming?.url || "";
  $("add-file").hidden = true;
  renderChips();
  setState("idle");
  dlg.showModal();
  $("add-url").focus();
  if (incoming?.url) probe();
  else readClip().then((u) => { if (u && !$("add-url").value) { $("add-url").value = u; $("add-url").select(); probe(); } });
}
// Opt-in: switching back to SwiftDL after copying a download link offers to download it.
let lastClip = "";
window.addEventListener("focus", async () => {
  if (!state.settings?.watchClipboard || $("dlg-add").open || $("dlg-settings").open) return;
  const u = await readClip();
  if (!u || u === lastClip) return;
  const file = /\.(zip|rar|7z|iso|exe|msi|dmg|pkg|deb|rpm|apk|mp4|mkv|mp3|flac|pdf|torrent)(\?|#|$)/i.test(u) || /^magnet:/i.test(u);
  if (!file && !(await invoke("is_media_url", { url: u }).catch(() => false))) return;
  lastClip = u;
  openComposer();
});
const readClip = (): Promise<string | undefined> => (navigator.clipboard?.readText?.() || Promise.resolve("")).then(firstUrl).catch(() => undefined);
function setState(kind: "idle" | "loading" | "error" | "done", msg = "") {
  const el = $("add-state");
  el.className = `comp-state ${kind === "error" ? "err" : ""}`;
  el.innerHTML = kind === "loading" ? `<span class="spinner"></span>Fetching file details…` : kind === "error" ? `${icon("alert")}${esc(msg)}` : kind === "idle" ? `SwiftDL checks the file's name and size before downloading.` : "";
  el.hidden = kind === "done";
  $("add-start").disabled = $("add-later").disabled = kind !== "done";
}
function renderChips() {
  const i = add.info;
  const folder = add.dir.split(/[\\/]/).filter(Boolean).slice(-2).join(" / ") || add.dir;
  $("add-chips").innerHTML = i ? [
    `<span class="chip">${icon("hash")}<span>${i.size != null ? bytes(i.size) : "大小未知"}</span></span>`,
    `<span class="chip"><i class="dot" style="background:${(CATS[i.category] || CATS.Other).color}"></i><span>${esc(catLabel(i.category))}</span></span>`,
    i.resumable ? `<span class="chip ok">${icon("bolt")}<span>Up to ${state.settings?.connections || 8} connections</span></span>` : `<span class="chip warn">${icon("info")}<span>Single connection, no resume</span></span>`,
    `<button type="button" class="chip" id="add-folder" title="${esc(add.dir)}">${icon("folder")}<span>${esc(folder)}</span>${icon("chevDown")}</button>`,
  ].join("") : "";
}
async function probe() {
  const url = $("add-url").value.trim();
  if (!/^(https?:\/\/|ftp:\/\/|magnet:\?)\S+/i.test(url)) { add.info = null; $("add-file").hidden = true; renderChips(); if (url) setState("error", "粘贴网页链接（http://、https:// 或 ftp://）或磁力链接"); else setState("idle"); return; }
  // A playlist page: choose which videos, and video or audio.
  if (await invoke("is_playlist_url", { url }).catch(() => false)) {
    $("dlg-add").close();
    openPlaylist(url);
    return;
  }
  // A Metalink lists several mirrors of one file: download from all of them.
  if (/\.(meta4|metalink)(\?|#|$)/i.test(url)) {
    try {
      const [name, n] = await invoke("add_metalink", { url });
      $("dlg-add").close();
      if (state.view !== "all" && state.view !== "active") state.view = "all";
      toast(`Downloading ${esc(name)} from ${n} address${n === 1 ? "" : "es"}`, "dl");
    } catch (e) { setState("error", `Couldn't read that Metalink: ${e}`); }
    return;
  }
  const seq = ++add.seq;
  // Video sites need a quality and torrents a file choice: their own window.
  const special = await invoke("is_media_url", { url }).catch(() => false) || await invoke("is_torrent_url", { url, filename: null }).catch(() => false);
  if (special) {
    $("dlg-add").close();
    invoke("open_new_download", { url });
    return;
  }
  setState("loading");
  try {
    const info = await invoke("probe_url", { url, headers: add.headers });
    if (seq !== add.seq) return;
    const suggested = /\.[a-z0-9]{2,5}$/i.test(add.suggest) ? add.suggest.split(/[\\/]/).pop()! : "";
    const name = suggested || info.filename;
    const category = suggested ? catOf(name, settings().categories) : info.category;
    const resolved = suggested ? { ...info, filename: name, category, dir: catDir(settings(), category) } : info;
    add.info = resolved;
    if (!add.dirTouched) add.dir = resolved.dir;
    // A name from the extension (e.g. the video page's title) beats a
    // generic server name like "videoplayback".
    $("add-filename").value = name;
    $("add-tile").innerHTML = ftile(resolved);
    $("add-sub").textContent = host(url);
    $("add-file").hidden = false;
    renderChips();
    setState("done");
  } catch (e) {
    if (seq !== add.seq) return;
    add.info = null; $("add-file").hidden = true; renderChips();
    setState("error", `Couldn't reach that link: ${e}`);
  }
}
// ---------- playlists ----------
type PlEntry = { url: string; title: string; duration: number | null };
const pl = { items: [] as PlEntry[], picked: new Set<string>(), mode: "high" };
const length = (s: number | null) => (s ? (s >= 3600 ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}:${String(Math.floor(s % 60)).padStart(2, "0")}` : `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`) : "");
function renderPlaylist() {
  $("pl-chips").querySelectorAll<HTMLElement>("[data-m]").forEach((c) => c.classList.toggle("on", c.dataset.m === pl.mode));
  $("pl-list").innerHTML = pl.items.map((f) => `<label class="grab-row"><input type="checkbox" data-u="${esc(f.url)}"${pl.picked.has(f.url) ? " checked" : ""}><span class="gn" title="${esc(f.title)}">${esc(f.title)}</span><span class="gh">${length(f.duration)}</span></label>`).join("");
  const n = pl.picked.size;
  $("pl-go").disabled = !n;
  $("pl-go").textContent = n ? `Download ${n} video${n === 1 ? "" : "s"}` : "Download";
  $("pl-all").textContent = pl.items.length && pl.picked.size === pl.items.length ? "全不选" : "全选";
}
async function openPlaylist(url: string) {
  pl.items = []; pl.picked.clear(); pl.mode = "high";
  $("pl-title").textContent = "";
  $("pl-state").textContent = "正在读取播放列表…";
  renderPlaylist();
  $("dlg-playlist").showModal();
  try {
    const info = await invoke("probe_playlist", { url });
    pl.items = info.entries; pl.picked = new Set(info.entries.map((e) => e.url));
    $("pl-title").textContent = info.title;
    $("pl-state").textContent = `${info.entries.length} videos`;
    renderPlaylist();
  } catch (e) { $("pl-state").textContent = `Couldn't read that playlist: ${e}`; }
}
$("pl-x").onclick = () => $("dlg-playlist").close();
$("pl-chips").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-m]"); if (b) { pl.mode = b.dataset.m!; renderPlaylist(); } });
$("pl-list").addEventListener("change", (e) => { const i = target(e) as HTMLInputElement; if (i.dataset.u) { i.checked ? pl.picked.add(i.dataset.u) : pl.picked.delete(i.dataset.u); renderPlaylist(); } });
$("pl-all").onclick = () => { pl.picked = pl.picked.size === pl.items.length ? new Set() : new Set(pl.items.map((e) => e.url)); renderPlaylist(); };
$("pl-go").onclick = async () => {
  const entries = pl.items.filter((e) => pl.picked.has(e.url)).map((e) => ({ url: e.url, title: e.title }));
  const n = await invoke("add_playlist", { entries, mode: pl.mode }).catch(() => 0);
  $("dlg-playlist").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  toast(`Adding ${n} download${n === 1 ? "" : "s"}`, "dl");
};

// ---------- find files on a page ----------
type Found = { url: string; name: string };
const grab = { all: [] as Found[], picked: new Set<string>(), cat: "File", q: "" };
const looksLikeFile = (n: string) => /\.[a-z0-9]{2,5}$/i.test(n) && !/\.(html?|php|aspx?|jsp|js|css|json|xml|map)$/i.test(n);
function grabVisible(): Found[] {
  const query = grab.q.trim().toLowerCase();
  return grab.all.filter((f) => (grab.cat === "File" ? looksLikeFile(f.name) : grab.cat === "All" ? true : looksLikeFile(f.name) && catOf(f.name, state.settings?.categories) === grab.cat)
    && (!query || f.name.toLowerCase().includes(query) || f.url.toLowerCase().includes(query)));
}
function renderGrab() {
  const list = grabVisible();
  const cats = ["File", ...Object.keys(CATS).filter((c) => c !== "Other" && grab.all.some((f) => looksLikeFile(f.name) && catOf(f.name, state.settings?.categories) === c)), "All"];
  $("grab-chips").innerHTML = cats.map((c) => `<button type="button" class="chip${c === grab.cat ? " on" : ""}" data-c="${c}" aria-pressed="${c === grab.cat}"><span>${c === "File" ? "All files" : c === "All" ? "Every link" : c}</span></button>`).join("");
  $("grab-list").innerHTML = list.map((f) => `<label class="grab-row"><input type="checkbox" data-u="${esc(f.url)}"${grab.picked.has(f.url) ? " checked" : ""}><span class="gn" title="${esc(f.url)}">${esc(f.name || f.url)}</span><span class="gh">${esc(host(f.url))}</span></label>`).join("") || `<p class="muted" style="padding:10px 12px">Nothing here.</p>`;
  const n = grab.picked.size;
  if (grab.all.length) $("grab-state").textContent = `${list.length} shown · ${n} selected`;
  $("grab-go").disabled = !n;
  $("grab-go").textContent = n ? `Download ${n} file${n === 1 ? "" : "s"}` : "Download";
  $("grab-all").textContent = list.length && list.every((f) => grab.picked.has(f.url)) ? "全不选" : "全选";
}
let grabRequest = 0;
async function loadGrab() {
  const request = ++grabRequest;
  const url = $("grab-url").value.trim();
  if (!/^https?:\/\//i.test(url)) return;
  $("grab-state").textContent = "正在读取页面…";
  try {
    const found = await invoke("grab_page", { url });
    if (request !== grabRequest) return;
    grab.all = found;
    grab.picked.clear();
    $("grab-state").textContent = grab.all.length ? `${grabVisible().length} files on this page` : "此页面未找到链接";
    renderGrab();
  } catch (e) { if (request === grabRequest) $("grab-state").textContent = `Couldn't read that page: ${e}`; }
}
$("add-grab").onclick = () => {
  const url = $("add-url").value.trim();
  $("dlg-add").close();
  $("grab-url").value = /^https?:\/\//i.test(url) ? url : "";
  grabRequest++; grab.all = []; grab.picked.clear(); grab.cat = "File"; grab.q = ""; $("grab-filter").value = ""; $("grab-state").textContent = ""; renderGrab();
  $("dlg-grab").showModal();
  $("grab-url").focus();
  if ($("grab-url").value) loadGrab();
};
$("grab-x").onclick = () => $("dlg-grab").close();
$("grab-url").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); loadGrab(); } });
$("grab-url").addEventListener("paste", () => setTimeout(loadGrab, 50));
$("grab-filter").addEventListener("input", () => { grab.q = $("grab-filter").value; renderGrab(); });
$("grab-chips").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-c]"); if (b) { grab.cat = b.dataset.c!; renderGrab(); } });
$("grab-list").addEventListener("change", (e) => { const i = target(e) as HTMLInputElement; if (i.dataset.u) { i.checked ? grab.picked.add(i.dataset.u) : grab.picked.delete(i.dataset.u); renderGrab(); } });
$("grab-all").onclick = () => { const list = grabVisible(); const all = list.every((f) => grab.picked.has(f.url)); list.forEach((f) => (all ? grab.picked.delete(f.url) : grab.picked.add(f.url))); renderGrab(); };
$("grab-go").onclick = async () => {
  const n = await invoke("add_links", { text: [...grab.picked].join("\n") }).catch(() => 0);
  $("dlg-grab").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  toast(`Adding ${n} download${n === 1 ? "" : "s"}`, "dl");
};

function openLinkReview(urls: string[]) {
  if ($("dlg-add").open) $("dlg-add").close();
  grabRequest++;
  $("grab-url").value = "";
  $("grab-filter").value = "";
  grab.all = urls.map((url) => ({ url, name: urlDisplayName(url) }));
  grab.picked = new Set(urls);
  grab.cat = "All";
  grab.q = "";
  $("grab-state").textContent = `${urls.length} link${urls.length === 1 ? "" : "s"} ready to review`;
  renderGrab();
  if (!$("dlg-grab").open) $("dlg-grab").showModal();
  $("grab-filter").focus();
}

// Several links, or a [01-50] pattern: review them first before downloading.
$("add-url").addEventListener("paste", (e) => {
  const text = e.clipboardData?.getData("text") || "";
  if (!/\s/.test(text.trim()) && !/\[\d+-\d+\]/.test(text)) return;
  e.preventDefault();
  const urls = expandPastedLinks(text);
  if (!urls.length) return toast("粘贴内容中未找到链接", "err");
  openLinkReview(urls);
});
$("add-url").addEventListener("input", () => { clearTimeout(add.timer); add.timer = window.setTimeout(probe, 400); });
$("add-chips").addEventListener("click", async (e) => {
  if (!target(e).closest<HTMLElement>("#add-folder")) return;
  const dir = await call("pick_folder", { start: add.dir || null });
  if (dir) { add.dir = dir; add.dirTouched = true; renderChips(); }
});
$("add-paste").onclick = async () => { const u = await readClip(); if (u) { $("add-url").value = u; probe(); } else toast("剪贴板中没有链接"); };
$("add-x").onclick = () => $("dlg-add").close();
$("add-later").onclick = () => submitAdd(false);
$("form-add").addEventListener("submit", (e) => { e.preventDefault(); if (!$("add-start").disabled) submitAdd(true); });
$("dlg-add").addEventListener("keydown", (e) => { if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !$("add-start").disabled) { e.preventDefault(); submitAdd(true); } });
$("dlg-add").addEventListener("close", () => { add.seq++; setTimeout(nextPending, 150); });
async function submitAdd(start: boolean) {
  const filename = $("add-filename").value.trim();
  if (!filename) return;
  const id = await call("add_download", { req: { url: $("add-url").value.trim(), filename, dir: add.dir || settings().downloadDir, headers: add.headers, start } });
  $("dlg-add").close();
  if (state.view !== "all" && state.view !== "active") state.view = "all";
  select(id);
  toast(start ? `Downloading ${esc(filename)}` : `${esc(filename)} added for later`, start ? "dl" : "ok");
}
function nextPending() {
  if ($("dlg-add").open) return;
  const inc = state.pending.shift();
  if (!inc) return;
  const headers: Header[] = [];
  if (inc.cookies) headers.push(["Cookie", inc.cookies]);
  if (inc.referrer) headers.push(["Referer", inc.referrer]);
  if (inc.userAgent) headers.push(["User-Agent", inc.userAgent]);
  openComposer({ url: inc.url, headers, filename: inc.filename });
}

// ---------- settings ----------
// Interface size: the whole window scales (the download windows keep their size).
// The whole page is zoomed by the app: CSS zoom made the layout taller than the
// window, cutting off its bottom when maximized (#29).
const applyScale = (pct?: number) => { invoke("set_zoom", { percent: pct && pct >= 80 && pct <= 160 ? pct : 100 }).catch(() => {}); };
let setScale = 100, setDebridProvider = "realdebrid", setVideoDef = "ask", setSponsor = "off";
function renderSponsor() { $("set-sponsor").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setSponsor)); }
$("set-sponsor").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setSponsor = b.dataset.v!; renderSponsor(); } });
function renderVideoDef() { $("set-videodef").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setVideoDef)); }
$("set-videodef").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setVideoDef = b.dataset.v!; renderVideoDef(); } });
// The local API needs a secret: make one when it is turned on without one.
const apiHint = () => { $("set-api-hint").textContent = `Web remote: http://127.0.0.1:${$("set-api-port").value || 6800}   ·   For tools: /jsonrpc`; };
$("set-api").addEventListener("change", () => {
  if ($("set-api").checked && !$("set-api-secret").value.trim()) {
    $("set-api-secret").value = [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("");
  }
});
$("set-api-port").addEventListener("input", apiHint);
function renderScale() { $("set-scale").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", Number(b.dataset.v) === setScale)); }
$("set-scale").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setScale = Number(b.dataset.v); renderScale(); applyScale(setScale); } });
function renderDebridProvider() { $("set-debrid-provider").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setDebridProvider)); }
$("set-debrid-provider").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setDebridProvider = b.dataset.v!; renderDebridProvider(); } });
let setDir = "", setLimitKib = 0, setThemeChoice = "system", setSeed = "stop", setWhenDone = "nothing", setStartAt = 0;
function renderWhenDone() {
  $("set-whendone").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setWhenDone));
}
$("set-whendone").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setWhenDone = b.dataset.v!; renderWhenDone(); } });
// Automatic update checks, staged in the form until Save.
let setUpdateInterval = 12;
function renderUpdateInterval() {
  const on = $("set-auto-check-updates").checked;
  $("set-update-interval").querySelectorAll<HTMLButtonElement>("[data-v]").forEach((b) => {
    b.classList.toggle("on", Number(b.dataset.v) === setUpdateInterval);
    b.disabled = !on;
  });
}
$("set-update-interval").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setUpdateInterval = Number(b.dataset.v); renderUpdateInterval(); } });
$("set-auto-check-updates").addEventListener("change", renderUpdateInterval);
// "02:00 开始" means the next 02:00: tonight, or tomorrow if it has passed.
function nextTime(hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  const d = new Date(); d.setHours(h, m, 0, 0);
  if (d.getTime() <= Date.now()) d.setDate(d.getDate() + 1);
  return d.getTime();
}
function renderStartAt() {
  const on = setStartAt > Date.now();
  $("set-startat").value = on ? new Date(setStartAt).toTimeString().slice(0, 5) : "";
  $("set-startat-hint").textContent = on ? `Downloads wait until ${new Date(setStartAt).toLocaleString([], { weekday: "short", hour: "2-digit", minute: "2-digit" })}` : "下载任务将等到该时间，仅一次";
}
$("set-startat").addEventListener("change", () => { setStartAt = $("set-startat").value ? nextTime($("set-startat").value) : 0; renderStartAt(); });
$("set-startat-clear").addEventListener("click", () => { setStartAt = 0; renderStartAt(); });
function renderSeed() {
  $("set-seed").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setSeed));
}
$("set-seed").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-v]"); if (b) { setSeed = b.dataset.v!; renderSeed(); } });
function renderThemeChoice() {
  $("set-theme").querySelectorAll<HTMLElement>("[data-v]").forEach((b) => b.classList.toggle("on", b.dataset.v === setThemeChoice));
}
// Picking a theme previews it at once; Cancel puts the saved one back.
$("set-theme").addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-v]");
  if (!b) return;
  setThemeChoice = b.dataset.v!;
  renderThemeChoice();
  window.setTheme(setThemeChoice);
});
const restoreTheme = () => { window.setTheme(settings().theme); applyScale(settings().uiScale); };
$("dlg-settings").addEventListener("cancel", restoreTheme); // Escape
$("dlg-settings").addEventListener("close", () => { restoreTheme(); applyScale(state.settings?.uiScale); });
function openSettings(tab = "general") {
  const s = settings();
  setThemeChoice = s.theme || "system";
  renderThemeChoice();
  setSeed = s.seedUntil || "stop";
  renderSeed();
  setWhenDone = s.whenDone || "nothing";
  renderWhenDone();
  $("set-queues").value = Object.entries(s.queues || {}).map(([name, limit]) => `${name} = ${limit}`).join("\n");
  setStartAt = s.startAt || 0;
  $("set-daily-start").value = s.dailyStart || "";
  $("set-daily-end").value = s.dailyEnd || "";
  renderStartAt();
  setDir = s.downloadDir; $("set-dir").textContent = setDir;
  $("set-sort").checked = s.sortIntoCategories;
  setCats = structuredClone(s.categories?.length ? s.categories : defaultCategories());
  $("set-cats-panel").hidden = true;
  renderCats();
  $("set-ask").checked = s.askBeforeDownload;
  $("set-notify").checked = s.notifyOnComplete;
  $("set-clip").checked = s.watchClipboard;
  $("set-startup").checked = s.runAtStartup;
  $("set-extract").checked = s.extractArchives;
  $("set-proxy").value = s.proxy || "";
  $("set-bind").value = s.bindAddress || "";
  $("set-debrid").value = s.debridToken || "";
  setDebridProvider = s.debridProvider || "realdebrid";
  renderDebridProvider();
  setScale = s.uiScale || 100;
  renderScale();
  setVideoDef = s.videoDefault || "ask";
  $("set-subs").value = s.videoSubtitles || "";
  setSponsor = s.videoSponsorblock || "off";
  renderSponsor();
  $("set-vinfo").checked = s.videoEmbedInfo ?? true;
  renderVideoDef();
  $("set-auto-check-updates").checked = s.autoCheckUpdates !== false;
  setUpdateInterval = UPDATE_INTERVALS.includes(s.updateIntervalHours) ? s.updateIntervalHours : 12;
  renderUpdateInterval();
  $("set-check-update").disabled = checking || installBusy();
  setUpdateStatus(checking ? "Checking…" : s.skippedUpdateVersion ? `Version ${s.skippedUpdateVersion} is skipped. Check for updates to look again.` : `You have version ${state.version}.`);
  $("set-api").checked = s.apiEnabled;
  $("set-api-port").value = String(s.apiPort || 6800);
  $("set-api-secret").value = s.apiSecret || "";
  $("set-api-lan").checked = s.apiLan;
  apiHint();
  $("set-offer").checked = s.offerExtension;
  $("set-progress-win").checked = s.showProgressWindow;
  $("set-tray").checked = s.closeToTray;
  loadIntegration();
  $("set-conns").value = String(s.connections);
  $("set-concurrent").value = String(s.maxConcurrent);
  setLimitKib = s.speedLimitKib;
  renderLimits();
  $("set-err").textContent = "";
  showTab(tab);
  $("dlg-settings").showModal();
}
function renderLimits() {
  $("set-limits").innerHTML = LIMITS.map((k) => `<button type="button" data-k="${k}" class="${k === setLimitKib ? "on" : ""}">${k ? bytes(k * 1024) + "/s" : "Off"}</button>`).join("");
  const c = $("set-limit-custom");
  if (document.activeElement !== c) c.value = LIMITS.includes(setLimitKib) ? "" : String(setLimitKib);
}
$("set-limits").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-k]"); if (b) { setLimitKib = Number(b.dataset.k); renderLimits(); } });
$("set-limit-custom").addEventListener("input", (e) => { setLimitKib = Math.max(0, Number.parseInt($("set-limit-custom").value, 10) || 0); renderLimits(); });
function showTab(tab: string) {
  $("set-err").textContent = "";
  $("set-nav").querySelectorAll<HTMLElement>("[data-tab]").forEach((b) => b.classList.toggle("on", b.dataset.tab === tab));
  document.querySelectorAll<HTMLElement>("[data-panel]").forEach((p) => (p.hidden = p.dataset.panel !== tab));
  // Nothing to save on these tabs (Browser has a setting only once the store listing exists).
  ($("dlg-settings").querySelector(".set-foot") as HTMLElement).hidden = tab === "about" || (tab === "browser" && !state.integration?.storeAvailable);
}
$("set-nav").addEventListener("click", (e) => { const b = target(e).closest<HTMLElement>("[data-tab]"); if (b) showTab(b.dataset.tab!); });
document.querySelectorAll<HTMLElement>(".stepper").forEach((st) => st.addEventListener("click", (e) => {
  const b = target(e).closest<HTMLElement>("[data-d]");
  if (!b) return;
  const input = $(st.dataset.for!);
  input.value = String(Math.min(+input.max, Math.max(+input.min, (+input.value || 0) + Number(b.dataset.d))));
}));
// ---------- Settings → Categories (#30) ----------
// Each category's folder (a name inside the download folder, or a full path)
// and file types. An extension belongs to one category, so typing it into one
// takes it out of the others.
let setCats: Category[] = [];
const parseExts = (v: string) => [...new Set(v.split(/[\s,;]+/).map((e) => e.trim().replace(/^\*?\./, "").toLowerCase()).filter(Boolean))];
function catsSummary() {
  const changed = JSON.stringify(setCats) !== JSON.stringify(defaultCategories());
  $("set-cats-sum").textContent = changed ? "使用自定义文件夹与文件类型" : "为每个分类设置文件夹与文件类型";
}
function renderCats() {
  $("set-cats").innerHTML = setCats.map((c, i) => `<div class="cat-row">
    <span class="cat-name"><i style="background:${(CATS[c.name] || CATS.Other).color}"></i>${esc(catLabel(c.name))}</span>
    <span class="cat-folder"><input class="txt" data-i="${i}" data-f="folder" value="${esc(c.folder)}" placeholder="下载目录" spellcheck="false" autocomplete="off" title="${esc(c.folder)}"><button type="button" class="sq-btn" data-pick="${i}" title="选择文件夹">${icon("folder")}</button></span>
    <input class="txt" data-i="${i}" data-f="ext" value="${esc(c.extensions.join(", "))}" placeholder="无" spellcheck="false" autocomplete="off">
  </div>`).join("");
  catsSummary();
}
$("set-cats-edit").onclick = () => { const p = $("set-cats-panel"); p.hidden = !p.hidden; $("set-cats-edit").textContent = p.hidden ? "编辑…" : "完成"; };
$("set-cats-reset").onclick = () => { setCats = defaultCategories(); renderCats(); };
$("set-cats").addEventListener("input", (e) => {
  const t = target(e) as HTMLInputElement;
  const c = setCats[Number(t.dataset.i)];
  if (!c) return;
  if (t.dataset.f === "folder") { c.folder = t.value; t.title = t.value; }
  else c.extensions = parseExts(t.value);
  catsSummary();
});
// Leaving a file-types box: take its extensions out of the other categories.
$("set-cats").addEventListener("change", (e) => {
  const t = target(e) as HTMLInputElement;
  if (t.dataset.f !== "ext") return;
  const c = setCats[Number(t.dataset.i)];
  const moved: string[] = [];
  for (const o of setCats) {
    if (o === c) continue;
    const keep = o.extensions.filter((x) => !c.extensions.includes(x));
    if (keep.length !== o.extensions.length) { moved.push(`.${o.extensions.filter((x) => !keep.includes(x)).join(", .")}（原属${catLabel(o.name)}）`); o.extensions = keep; }
  }
  renderCats();
  if (moved.length) toast(`已把 ${moved.join("; ")} 移到${catLabel(c.name)}`, "ok");
});
$("set-cats").addEventListener("click", async (e) => {
  const b = target(e).closest<HTMLElement>("[data-pick]");
  if (!b) return;
  const c = setCats[Number(b.dataset.pick)];
  const d = await call("pick_folder", { start: isAbsolute(c.folder) ? c.folder : setDir || null });
  if (d) { c.folder = d; renderCats(); }
});
// ---------- Connect your phone ----------
// A QR code for the web remote, on this PC's network address, with the
// secret in the link so the phone is signed in at once.
async function showPhone() {
  const dlg = $("dlg-phone"), body = $("phone-body");
  const render = (p: PhoneLink) => {
    if (p.state === "ready" && p.qr) {
      body.innerHTML = `<div class="phone-qr">${p.qr}</div>
        <ol><li>手机与这台电脑连接同一个 Wi-Fi。</li><li>用手机相机扫描二维码并打开链接。</li><li>添加到主屏幕，下次一键打开。</li></ol>
        <div class="phone-url">${esc(p.url || "")}</div>
        <p class="phone-warn">任何接入本 Wi-Fi 并扫描此二维码的人都能控制 SwiftDL。如需关闭，请在下方“本地 API”中修改密钥。</p>`;
    } else if (p.state === "restart") {
      body.innerHTML = `<p>需要重启一次 SwiftDL 才能开启手机连接。重启后未完成的下载会继续。</p><button type="button" class="btn primary" id="phone-restart">重启 SwiftDL</button>`;
      $("phone-restart").onclick = () => invoke("restart_app");
    } else if (p.state === "offline") {
      body.innerHTML = `<p>这台电脑当前似乎没有联网。请连接 Wi-Fi 或网线后重试。</p>`;
    } else {
      body.innerHTML = `<p>Your phone opens a page from SwiftDL over your Wi-Fi: paste a link there and it downloads on this PC, and you can follow and pause downloads.</p>
        <p class="phone-warn">This turns on the Local API for your network, with a long random secret. Only do this on a network you trust: the connection isn't encrypted.</p>
        <button type="button" class="btn primary" id="phone-on">开启并显示二维码</button>`;
      $("phone-on").onclick = async () => {
        const p2 = await invoke("connect_phone");
        const s = (state.settings = (await invoke("get_state")).settings);
        // Keep the open Settings form in step, or saving it would undo this.
        $("set-api").checked = s.apiEnabled;
        $("set-api-lan").checked = s.apiLan;
        $("set-api-secret").value = s.apiSecret;
        render(p2);
      };
    }
  };
  render(await invoke("phone_link"));
  if (!dlg.open) dlg.showModal();
}
$("set-phone").onclick = () => showPhone();

// ---------- Connect an AI assistant (MCP) ----------
// Assistants start SwiftDL's own program with --mcp; it talks to this app
// through the local API. Shows the line to paste for Claude Code, and the
// config for Claude Desktop and other MCP apps.
async function showAi(enable = false) {
  const dlg = $("dlg-ai"), body = $("ai-body");
  const a = await invoke("ai_setup", { enable });
  if (enable) {
    const s = (state.settings = (await invoke("get_state")).settings);
    $("set-api").checked = s.apiEnabled;
    $("set-api-secret").value = s.apiSecret;
  }
  if (a.state === "off") {
    body.innerHTML = `<p>之后 Claude 等助手就能替你添加下载（例如“把这个视频按 1080p 下载”），并汇报下载进度。下载仍在 SwiftDL 中照常进行。</p>
      <p class="phone-warn">仅在当前电脑上开启本地 API，并生成随机密钥。</p>
      <button type="button" class="btn primary" id="ai-on">开启</button>`;
    $("ai-on").onclick = () => showAi(true);
  } else if (a.state === "restart") {
    body.innerHTML = `<p>需要重启一次 SwiftDL 才能开启该连接。重启后未完成的下载会继续。</p><button type="button" class="btn primary" id="ai-restart">重启 SwiftDL</button>`;
    $("ai-restart").onclick = () => invoke("restart_app");
  } else {
    const exe = a.exe;
    const cli = `claude mcp add swiftdl -- "${exe}" --mcp`;
    const json = JSON.stringify({ mcpServers: { swiftdl: { command: exe, args: ["--mcp"] } } }, null, 2);
    body.innerHTML = `<h4>Claude Code</h4><div class="code"><pre>${esc(cli)}</pre><button type="button" class="btn sm" data-copy="cli">Copy</button></div>
      <h4>Claude Desktop and other apps</h4><div class="code"><pre>${esc(json)}</pre><button type="button" class="btn sm" data-copy="json">Copy</button></div>
      <p class="try">In Claude Desktop, add this in Settings → Developer → Edit Config, then restart it. Then try: "用 SwiftDL 下载最新版 Ubuntu ISO。"</p>`;
    body.querySelectorAll<HTMLElement>("[data-copy]").forEach((b) => (b.onclick = async () => {
      try { await navigator.clipboard.writeText(b.dataset.copy === "cli" ? cli : json); b.textContent = "Copied"; } catch { toast("无法复制：请手动选中文本"); }
    }));
  }
  if (!dlg.open) dlg.showModal();
}
$("set-ai").onclick = () => showAi();
$("set-browse").onclick = async () => { const d = await call("pick_folder", { start: setDir || null }); if (d) { setDir = d; $("set-dir").textContent = d; } };
$("set-cancel").onclick = $("set-x").onclick = () => { restoreTheme(); $("dlg-settings").close(); };
async function saveSettings(s: Settings) {
  await call("set_settings", { settings: s });
  // The backend tidies some values (categories), so keep its copy.
  try { state.settings = (await invoke("get_state")).settings; } catch { state.settings = s; }
  scheduleUpdateChecks();
  render();
}
$("form-settings").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("set-err").textContent = "";
  if (!!$("set-daily-start").value !== !!$("set-daily-end").value) {
    showTab("speed");
    $("set-err").textContent = "Set both daily window times, or clear both.";
    ($("set-daily-start").value ? $("set-daily-end") : $("set-daily-start")).focus();
    return;
  }
  const queues: Record<string, number> = Object.create(null);
  for (const line of $("set-queues").value.split("\n").map((line: string) => line.trim()).filter(Boolean)) {
    const match = /^(.*?)\s*=\s*(\d+)$/.exec(line);
    const name = match ? match[1].trim() : "";
    if (!match || !name || name.length > 60 || Number(match[2]) < 1 || Number(match[2]) > 10 || Object.hasOwn(queues, name)) {
      showTab("speed");
      $("set-err").textContent = "Use one unique queue per line: name = limit (1–10).";
      $("set-queues").focus();
      return;
    }
    queues[name] = Number(match[2]);
  }
  const clamp = (v: string, lo: number, hi: number, d: number) => Math.min(hi, Math.max(lo, Number.parseInt(v, 10) || d));
  await saveSettings({
    downloadDir: setDir || settings().downloadDir,
    sortIntoCategories: $("set-sort").checked,
    categories: setCats,
    connections: clamp($("set-conns").value, 1, 32, 8),
    maxConcurrent: clamp($("set-concurrent").value, 1, 10, 3),
    queues,
    speedLimitKib: setLimitKib,
    askBeforeDownload: $("set-ask").checked,
    notifyOnComplete: $("set-notify").checked,
    watchClipboard: $("set-clip").checked,
    runAtStartup: $("set-startup").checked,
    extractArchives: $("set-extract").checked,
    proxy: $("set-proxy").value.trim(),
    bindAddress: $("set-bind").value.trim(),
    debridProvider: setDebridProvider,
    debridToken: $("set-debrid").value.trim(),
    uiScale: setScale,
    videoDefault: setVideoDef,
    videoSubtitles: $("set-subs").value.trim(),
    videoSponsorblock: setSponsor,
    videoEmbedInfo: $("set-vinfo").checked,
    apiEnabled: $("set-api").checked && !!$("set-api-secret").value.trim(),
    apiPort: clamp($("set-api-port").value, 1024, 65535, 6800),
    apiSecret: $("set-api-secret").value.trim(),
    apiLan: $("set-api-lan").checked && $("set-api-secret").value.trim().length >= 12,
    offerExtension: $("set-offer").checked,
    showProgressWindow: $("set-progress-win").checked,
    closeToTray: $("set-tray").checked,
    onboardingDismissed: settings().onboardingDismissed,
    theme: setThemeChoice,
    seedUntil: setSeed,
    whenDone: setWhenDone,
    startAt: setStartAt,
    dailyStart: $("set-daily-start").value,
    dailyEnd: $("set-daily-end").value,
    autoCheckUpdates: $("set-auto-check-updates").checked,
    updateIntervalHours: setUpdateInterval,
    skippedUpdateVersion: settings().skippedUpdateVersion,
    listSortBy: settings().listSortBy || "date",
  });
  $("dlg-settings").close();
  toast("设置已保存", "ok");
});

// ---------- data ----------
function ingest(items: Item[]) {
  state.items = items;
  let total = 0;
  for (const it of items) {
    if (it.status !== "downloading") continue;
    const h = state.speedHist.get(it.id) || [];
    h.push(it.speed || 0);
    if (h.length > HISTORY) h.shift();
    state.speedHist.set(it.id, h);
    total += it.speed || 0;
  }
  state.totalHist.push(total);
  if (state.totalHist.length > HISTORY) state.totalHist.shift();
  render();
}
// Updates: checked a few seconds after start, then on the interval from
// Settings. A skipped version stays quiet; the next one shows again.
let update: UpdateInfo | null = null;
// Legacy only: older builds kept the skipped version here. Migrated to
// Settings on boot, then removed (see migrateSkippedUpdate).
const SKIP_KEY = "swiftdl.skipUpdate";
const UPDATE_INTERVALS = [1, 6, 12, 24];
const updateIntervalHours = () => {
  const h = settings().updateIntervalHours;
  return UPDATE_INTERVALS.includes(h) ? h : 12;
};
// The install's phase lives here, not in renderUpdate's arguments, so a
// periodic re-check or a re-render can never wipe an in-progress banner.
type Phase =
  | { kind: "idle" }
  | { kind: "downloading"; downloaded: number; total: number | null }
  | { kind: "verifying" }
  | { kind: "starting" }
  | { kind: "error"; message: string };
let phase: Phase = { kind: "idle" };
let checking = false;
const installBusy = () => phase.kind !== "idle" && phase.kind !== "error";
const notSkipped = () => update?.version !== (settings().skippedUpdateVersion || "");
function setUpdateStatus(text: string) {
  $("set-update-status").textContent = text;
}
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));
async function persistSkippedVersion(version: string) {
  await invoke("set_skipped_update_version", { version });
  if (state.settings) state.settings.skippedUpdateVersion = version;
}
function clearLegacySkipKey() {
  try { localStorage.removeItem(SKIP_KEY); } catch {}
}
// One-time move of the old localStorage skip into Settings, before any
// update check is scheduled. A failed write keeps the key for the next boot.
async function migrateSkippedUpdate() {
  let legacy = "";
  try { legacy = localStorage.getItem(SKIP_KEY) || ""; } catch { return; }
  if (!legacy) return;
  if (settings().skippedUpdateVersion) { clearLegacySkipKey(); return; }
  try {
    await persistSkippedVersion(legacy);
    clearLegacySkipKey();
  } catch {}
}
let updateTimeout: ReturnType<typeof setTimeout> | null = null;
let updateTimer: ReturnType<typeof setInterval> | null = null;
let appliedCheck: { on: boolean; hours: number } | null = null;
// Applies the saved automatic-check settings to the timers. Unchanged
// settings leave the timers alone, so unrelated saves don't shift checks.
function scheduleUpdateChecks() {
  const on = settings().autoCheckUpdates !== false;
  const hours = updateIntervalHours();
  if (appliedCheck && appliedCheck.on === on && appliedCheck.hours === hours) return;
  const wasOn = appliedCheck?.on ?? false;
  if (updateTimeout) { clearTimeout(updateTimeout); updateTimeout = null; }
  if (updateTimer) { clearInterval(updateTimer); updateTimer = null; }
  appliedCheck = { on, hours };
  if (!on) return;
  // An interval-only change replaces the recurring timer without an extra
  // check a few seconds later.
  if (!wasOn) updateTimeout = setTimeout(() => { void checkUpdate("auto"); }, 5000);
  updateTimer = setInterval(() => { void checkUpdate("auto"); }, hours * 3_600_000);
}
function renderUpdate() {
  const card = $("update");
  // A busy install keeps its banner even if this version was skipped.
  card.hidden = !update || (!installBusy() && !notSkipped());
  if (card.hidden || !update) return;
  if (phase.kind !== "idle" && phase.kind !== "error") {
    const label =
      phase.kind === "downloading" ? "正在下载更新…"
      : phase.kind === "verifying" ? "Checking the download…"
      : "Installing update. SwiftDL will restart.";
    // The live region only ever carries the phase; the ticking percent goes
    // to its own plain span, so screen readers hear the phase, not the noise.
    card.innerHTML = `<span class="ob-icon">${icon("download")}</span>
      <span class="ob-text"><b>SwiftDL ${esc(update.version)} is available</b><span class="up-status" aria-live="polite">${esc(label)}</span><span class="up-percent"></span></span>
      <span class="up-progress" role="progressbar" aria-label="Update download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden></span>`;
    return;
  }
  if (phase.kind === "error") {
    card.innerHTML = `<span class="ob-icon">${icon("download")}</span>
      <span class="ob-text"><b>Update failed</b><span class="up-status" aria-live="polite" title="${esc(phase.message)}">${esc(phase.message)}</span></span>
      <span class="ob-actions"><button class="link-btn" data-notes>Open release page</button><button class="link-btn" data-install>重试</button><button class="sq-btn" data-skip title="Skip this version">${icon("x")}</button></span>
      <span class="up-progress" hidden></span>`;
    return;
  }
  const install = update.canInstall ? "安装并重启" : "获取";
  card.innerHTML = `<span class="ob-icon">${icon("download")}</span>
    <span class="ob-text"><b>SwiftDL ${esc(update.version)} is available</b><span class="up-status">You have ${esc(state.version)}</span></span>
    <span class="ob-actions"><button class="link-btn" data-notes>What's new</button><button class="link-btn" data-install>${install}</button><button class="sq-btn" data-skip title="Skip this version">${icon("x")}</button></span>
    <span class="up-progress" role="progressbar" aria-label="Update download" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0" hidden></span>`;
}
function fmtMb(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
/** The bar inside the update banner; only its value and the percent change here. */
function renderProgress(p: { downloaded: number; total: number | null }) {
  if (phase.kind !== "downloading") return;
  phase.downloaded = p.downloaded;
  if (p.total != null) phase.total = p.total;
  const card = $("update"), bar = card.querySelector(".up-progress") as HTMLElement | null;
  const percentEl = card.querySelector(".up-percent");
  if (!bar) return;
  const total = phase.total;
  bar.hidden = total == null || total === 0;
  if (total != null && total > 0) {
    const percent = Math.min(100, Math.max(0, (p.downloaded / total) * 100));
    bar.style.width = `${percent}%`;
    bar.setAttribute("aria-valuenow", String(Math.round(percent)));
    const of = `${fmtMb(p.downloaded)} of ${fmtMb(total)}`;
    bar.setAttribute("aria-valuetext", of);
    if (percentEl) percentEl.textContent = ` ${Math.round(percent)}%, ${of}`;
  } else if (percentEl) {
    percentEl.textContent = ` ${fmtMb(p.downloaded)}`;
  }
}
async function checkUpdate(source: "auto" | "manual" | "recovery" = "auto") {
  if (checking || installBusy()) return;
  checking = true;
  $("set-check-update").disabled = true;
  setUpdateStatus("Checking…");
  try {
    if (source === "manual") {
      // Looking again means the skipped version counts no more, even if
      // this check fails or finds nothing newer.
      try {
        if (settings().skippedUpdateVersion) await persistSkippedVersion("");
        clearLegacySkipKey();
      } catch (err) {
        setUpdateStatus(`Couldn't check for updates: ${errText(err)}`);
        return;
      }
      let fresh: UpdateInfo | null;
      try { fresh = await invoke("check_update"); } catch (err) {
        // An install started meanwhile already owns the banner and status.
        if (!installBusy()) setUpdateStatus(`Couldn't check for updates: ${errText(err)}`);
        return;
      }
      // The install may have started while this check was in flight; its
      // result is stale then, and must not overwrite the busy banner.
      if (installBusy()) return;
      if (phase.kind === "error" && fresh?.version !== update?.version) phase = { kind: "idle" };
      update = fresh;
      renderUpdate();
      setUpdateStatus(fresh ? `Version ${fresh.version} is available.` : "SwiftDL is up to date.");
      return;
    }
    let fresh: UpdateInfo | null;
    try { fresh = await invoke("check_update"); } catch { return; }
    if (installBusy()) return;
    // Automatic checks turned off while this one was in flight: drop it.
    if (source === "auto" && settings().autoCheckUpdates === false) return;
    if (phase.kind === "error" && fresh?.version !== update?.version) phase = { kind: "idle" };
    update = fresh;
    renderUpdate();
    if (source === "recovery") setUpdateStatus(fresh ? `Version ${fresh.version} is available.` : "SwiftDL is up to date.");
  } finally {
    checking = false;
    $("set-check-update").disabled = installBusy();
    // An automatic check doesn't own the Settings status line; put the
    // plain summary back if it left "Checking…" behind.
    if (source === "auto" && $("set-update-status").textContent === "Checking…") {
      const skipped = settings().skippedUpdateVersion || "";
      setUpdateStatus(skipped ? `Version ${skipped} is skipped. Check for updates to look again.` : `You have version ${state.version}.`);
    }
  }
}
$("set-check-update").addEventListener("click", () => { void checkUpdate("manual"); });
$("update").addEventListener("click", async (e) => {
  const b = (e.target as HTMLElement).closest("button");
  if (!b || !update) return;
  if (b.hasAttribute("data-notes")) invoke("open_url", { url: update.page });
  else if (b.hasAttribute("data-skip")) {
    // A busy install keeps its banner; only an idle or failed one can skip.
    if (installBusy()) return;
    try {
      await persistSkippedVersion(update.version);
      phase = { kind: "idle" };
      renderUpdate();
    } catch {
      toast("Couldn't skip this version", "err");
    }
  } else if (b.hasAttribute("data-install")) {
    // Without an in-place install the backend only opens the release page;
    // open it here so the banner never claims to be downloading.
    if (!update.canInstall) { invoke("open_url", { url: update.page }); return; }
    phase = { kind: "downloading", downloaded: 0, total: update.size || null };
    renderUpdate();
    try {
      await invoke("install_update", { version: update.version });
      phase = { kind: "idle" };
      renderUpdate();
    } catch (err) {
      phase = { kind: "error", message: String(err) };
      renderUpdate();
      // The release may have moved since the banner was shown; the error text
      // stays up, but Retry and the banner must reflect the new release.
      checkUpdate("recovery");
    }
  }
});
// Progress for an in-place update, streamed by the installer download. Tauri
// does not promise the event lands before the invoke reply, so a late event
// must never light the banner up on its own: only an install in flight listens.
listen("update-progress", (e) => {
  const { phase: kind, downloaded, total } = e.payload;
  if (phase.kind !== "downloading" && phase.kind !== "verifying") return;
  if (kind === "downloading") {
    renderProgress({ downloaded, total });
  } else if (kind === "verifying" || kind === "starting") {
    if (phase.kind !== kind) {
      phase = { kind };
      renderUpdate();
    }
  }
}).catch(() => {});
async function boot() {
  hydrate();
  const s = await invoke("get_state");
  state.settings = s.settings;
  window.setTheme(s.settings.theme);
  applyScale(s.settings.uiScale);
  state.pending = s.pending;
  state.version = s.version;
  $("version").textContent = `Version ${s.version}`;
  ingest(s.items);
  nextPending();
  loadIntegration();
  void refreshMissing();
  // Every 2 s until a browser connects, so adding the extension shows up at
  // once; after that a slow check is enough. Also on coming back to the window.
  let tick = 0;
  setInterval(() => { if (!state.integration?.lastSeen || ++tick % 8 === 0) loadIntegration(); }, 2000);
  window.addEventListener("focus", () => { loadIntegration(); scheduleRefreshMissing(); });
  await migrateSkippedUpdate();
  scheduleUpdateChecks();
  await listen("downloads", (e) => { ingest(e.payload); });
  // A one-time setting finished (when-done fired, or the queue's start time came).
  await listen("settings", (e) => { state.settings = e.payload; scheduleUpdateChecks(); if ($("dlg-settings").open) openSettings(); });
  await listen("incoming", () => invoke("get_state").then((s) => { state.pending.push(...s.pending); nextPending(); }));
  setInterval(() => {
    if (!state.items.some((i) => i.status === "downloading")) {
      state.totalHist.push(0);
      if (state.totalHist.length > HISTORY) state.totalHist.shift();
      areaChart($("net-graph"), state.totalHist);
    }
  }, 500);
  addEventListener("resize", () => render());
}
boot();
