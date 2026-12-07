// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
import "./style.css";
import { chromeIcon, iconFor, iconSvg, uiIcon } from "./icons";
import { invoke } from "@tauri-apps/api/core";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { open as pickDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow, LogicalPosition } from "@tauri-apps/api/window";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { getVersion } from "@tauri-apps/api/app";
import { listen } from "@tauri-apps/api/event";
import { BINARY_EXTS, EditorHost, TEXT_EXTS, languageOf, stripAnsi, type Doc } from "./editor";
import { renderMarkdown } from "monaco-editor/esm/vs/base/browser/markdownRenderer.js";
import { TerminalHost } from "./terminal";

interface Entry { name: string; path: string; is_dir: boolean }
/** 一次批量读目录的结果：目录内容 + 它自己的 mtime（文件树轮询按目录比就靠它） */
interface DirListing { path: string; mtime: number; entries: Entry[] }
interface ReadFile { content: string; mtime: number; size: number; encoding: string; huge?: boolean; binary?: boolean; truncated?: boolean }
/** 图片 / PDF / Office 预览的原始字节（size 是磁盘上的大小，不是 base64 长度） */
interface BinaryFile { content: string; size: number }

/** 直接进编辑器（Monaco）的上限：再大就不进模型了，走只读虚拟滚动预览 */
const TEXT_SOFT_MAX = 8 * 1024 * 1024;
/** 硬上限：再大就不开了。backend 先问大小，超了就只回字节数，不传内容 */
const TEXT_HARD_MAX = 96 * 1024 * 1024;

const $ = <T extends HTMLElement>(sel: string) => document.querySelector(sel) as T;

// ---------- 多窗口：一个进程里可以开多个窗口，每个窗口一套自己的状态 ----------
// 窗口 label 由 Rust 生成（w<时间戳>），主窗口没有 query 参数
const WIN = new URLSearchParams(location.search).get("w") ?? "main";
const IS_MAIN = WIN === "main";
/** 各窗口独立的键加前缀；ssh-profiles / font-size 共享（换窗口也还是那几台机器、同一个字号） */
const SHARED_KEYS = new Set(["ssh-profiles", "font-size"]);
const ls = {
  key: (k: string) => (IS_MAIN || SHARED_KEYS.has(k) ? k : `${WIN}:${k}`),
  get: (k: string) => window.localStorage.getItem(ls.key(k)),
  set: (k: string, v: string) => window.localStorage.setItem(ls.key(k), v),
  remove: (k: string) => window.localStorage.removeItem(ls.key(k)),
};

// ---------- 连接状态：host 为 null 表示本地 ----------
let host: string | null = null;
let port = 22;
let root: string | null = null;
const expanded = new Set<string>();
// 文件页当前看的是哪个文件：文件树把它的父级目录展开、行滚进可视区（VS Code 的 autoReveal）
let lastReveal = "";

function connArg() {
  return { host, port };
}

// ---------- 上下文：本机 + 每个 SSH 连接各一份 ----------
interface Ctx {
  id: string;
  kind: "local" | "ssh" | "web";
  label: string;
  host: string | null;
  port: number;
  root: string | null;   // 主根：git / 搜索 / 终端 / 快速打开默认用它
  roots?: RootEntry[];   // 多根工作区（一个 .code-workspace 里的几个 folders）；不填 = 只有 root
  online?: boolean;    // 只有 SSH 用：false = 从上次会话恢复出来的、还没连
  wantRoot?: string;   // 重连后要回的目录（不是 $HOME 的时候）
  gitRel?: string;     // 源代码管理盯着哪个仓库："" = 工作区根，否则是它下面的相对路径
  treeOpen?: Set<string>; // 这个项目上次展开了哪些文件夹（切标签回来/重连回来别又折起来）
  ws?: CtxWs;          // 来自 .code-workspace 的工作区设置（见 openWorkspaceFile）
  url?: string;        // 浏览器上下文要加载的网址（kind==="web"）
  webView?: WebView;   // 浏览器上下文的看板（iframe + 地址栏），切走时只隐藏
}

/** 一个工作区里的一个根目录（VS Code 的 folders[]）；name 是 folders[].name */
interface RootEntry {
  path: string;
  name?: string;
}

/** 从 VS Code 的 .code-workspace 里只认我们用得上的几项 */
interface CtxWs {
  file?: string;               // 这个配置来自哪个 .code-workspace（标签悬停能看）
  label?: string;              // folders[].name，没给就用文件夹名
  minimap?: boolean;           // editor.minimap.enabled
  wordWrap?: boolean;          // editor.wordWrap != "off"
  unicodeHighlight?: boolean;  // editor.unicodeHighlight.ambiguousCharacters
  filesExclude?: string[];     // files.exclude 里值为 true 的 glob（只在文件树里隐藏）
}

const CTX_KEY = "contexts";
let ctxSeq = 1;
const contexts: Ctx[] = [{ id: "local:1", kind: "local", label: "本机", host: null, port: 22, root: null }];
let activeId = "local:1";

/** 本机和 SSH 标签都存；SSH 下次启动先当"未连接"，点一下再连 */
function saveCtxs() {
  const cur = curCtx();
  if (cur) cur.root = root;
  // 浏览器上下文是临时的（网址在菜单里记着），不跟着会话恢复
  const tabs = contexts.filter((c) => c.kind !== "web").map((c) => ({
    id: c.id,
    kind: c.kind, // 存 kind：拖到新窗口的 SSH 标签 id 不一定以 ssh: 开头
    label: c.label,
    root: c.root,
    gitRel: c.gitRel,
    ...(c.roots?.length ? { roots: c.roots } : {}),
    ...(c.ws ? { ws: c.ws } : {}),
    ...(c.kind === "ssh" ? { host: c.host, port: c.port } : {}),
  }));
  ls.set(CTX_KEY, JSON.stringify({ locals: tabs, activeId: tabs.some((t) => t.id === activeId) ? activeId : (tabs[0]?.id ?? activeId) }));
}

function restoreCtxs() {
  try {
    const raw = ls.get(CTX_KEY);
    if (!raw) return;
    const data = JSON.parse(raw) as {
      locals?: { id: string; kind?: "local" | "ssh"; label: string; root: string | null; host?: string | null; port?: number; gitRel?: string; ws?: CtxWs; roots?: RootEntry[] }[];
      activeId?: string;
    };
    if (!data.locals?.length) return;
    contexts.length = 0;
    for (const l of data.locals) {
      const isSsh = l.kind ? l.kind === "ssh" : l.id.startsWith("ssh:");
      contexts.push({
        id: l.id,
        kind: isSsh ? "ssh" : "local",
        label: l.label,
        host: isSsh ? (l.host ?? null) : null,
        port: l.port ?? 22,
        root: l.root,
        gitRel: l.gitRel ?? "",
        ws: l.ws,
        roots: l.roots,
        online: isSsh ? false : undefined,
      });
    }
    activeId = contexts.some((c) => c.id === data.activeId) ? data.activeId! : contexts[0].id;
    // 旧版本存出过重复 id（新标签的编号撞上了恢复回来的）：撞了的换新号，
    // 不然两个标签会一起高亮，编辑器和终端也分不清该切给谁
    const seen = new Set<string>();
    for (const c of contexts) {
      if (!seen.has(c.id)) {
        seen.add(c.id);
        continue;
      }
      do ctxSeq += 1;
      while (contexts.some((x) => x.id === `local:${ctxSeq}`));
      c.id = `local:${ctxSeq}`;
      seen.add(c.id);
    }
  } catch { /* 存坏了就用默认 */ }
}

function newLocalContext(): Ctx {
  // 编号要从已有的 id 里挑空的：恢复回来的标签可能已经占用了 local:2、local:3
  let id: string;
  do {
    ctxSeq += 1;
    id = `local:${ctxSeq}`;
  } while (contexts.some((c) => c.id === id));
  const c: Ctx = { id, kind: "local", label: `本机 ${ctxSeq}`, host: null, port: 22, root: null };
  contexts.push(c);
  return c;
}

/** 从上次会话恢复出来、还没连上的 SSH 标签：这时候别去碰它，否则每 5 秒一次 ssh 握手/弹密码 */
function offlineCtx(): boolean {
  const c = curCtx();
  return c.kind === "ssh" && c.online === false;
}

function curCtx(): Ctx {
  return contexts.find((c) => c.id === activeId) ?? contexts[0];
}

/** 这个标签下的根目录列表（普通打开的文件夹 = 一个根） */
function ctxRoots(c: Ctx = curCtx()): RootEntry[] {
  if (c.roots?.length) return c.roots;
  return c.root ? [{ path: c.root }] : [];
}

/** 根在树里的显示名：folders[].name 优先，否则目录名 */
function rootName(r: RootEntry): string {
  return r.name || baseName(r.path) || r.path;
}

/** 这个路径属于哪个根（嵌套根时取最长匹配）；不属于任何根就 null */
function rootOf(p: string): string | null {
  const q = p.replace(/\\/g, "/");
  let best: string | null = null;
  for (const r of ctxRoots()) {
    const b = r.path.replace(/[\\/]+$/, "");
    if ((q === b || q.startsWith(`${b}/`)) && (!best || b.length > best.length)) best = b;
  }
  return best;
}

/** 多根时路径带上根名（`proj-b/README.md`），单根就是普通的相对路径 */
function wsRelPath(p: string): string {
  const b = rootOf(p);
  if (!b) return relPath(p);
  const rel = p === b ? "." : p.slice(b.length + 1);
  const roots = ctxRoots();
  if (roots.length <= 1) return rel;
  const r = roots.find((x) => x.path.replace(/[\\/]+$/, "") === b);
  return `${r ? rootName(r) : baseName(b)}/${rel}`;
}

// ---------- 长按项目标签拖出去 = 这个项目单开一个窗口 ----------
let tearCtx: string | null = null; // 已长按、正在拖的那个
let tearMoved = false; // 这次 pointerup 别当成普通点击
let holdTimer: number | undefined;

function tearReset() {
  if (holdTimer !== undefined) {
    clearTimeout(holdTimer);
    holdTimer = undefined;
  }
  tearCtx = null;
  document.querySelectorAll(".ctx-tab.tearing").forEach((e) => e.classList.remove("tearing"));
}

/** 侧栏标题：当前标签是工作区（.code-workspace）时，资源管理器后面加个（工作区） */
const PANEL_TITLES: Record<string, string> = { explorer: "资源管理器", search: "搜索", scm: "源代码管理", ssh: "SSH 连接" };
let sideAct = "explorer";
function renderSidebarTitle() {
  const base = PANEL_TITLES[sideAct] ?? PANEL_TITLES.explorer;
  $<HTMLSpanElement>("#sidebar-title").textContent =
    sideAct === "explorer" && (curCtx().ws || ctxRoots().length > 1) ? `${base}（工作区）` : base;
}

// 一离开标签栏就拖出去（不依赖 pointerup：拖到窗口外面时收不到 pointerup）
window.addEventListener("pointermove", (ev) => {
  if (!tearCtx) return;
  const r = $("#ctx-tabs").getBoundingClientRect();
  if (ev.clientY > r.bottom + 8 || ev.clientX < r.left - 8 || ev.clientX > r.right + 8) {
    const id = tearCtx;
    tearReset();
    tearMoved = true;
    void tearOut(id);
  }
});
window.addEventListener("pointerup", () => {
  const armed = tearCtx !== null;
  tearReset();
  if (armed) tearMoved = true; // 长按过就当是拖，不要切上下文
});

async function tearOut(id: string) {
  const c = contexts.find((x) => x.id === id);
  if (!c) return;
  const r = id === activeId ? root : c.root;
  if (!r) {
    setMsg(c.kind === "ssh" ? "SSH 尚未连接，请先切换到该标签页" : "此标签页尚未打开文件夹");
    return;
  }
  const payload = JSON.stringify({ kind: c.kind, label: c.label, root: r, host: c.host, port: c.port, ws: c.ws, roots: c.roots });
  const win = `w${Date.now()}`;
  try {
    await invoke("open_window", { id: win, title: `NifeCode — ${c.label}`, payload });
  } catch (e) {
    setMsg(`新窗口打开失败：${e}`);
    return;
  }
  if (contexts.length > 1) await closeContext(id, c.kind === "ssh", true);
  setMsg(`已将「${c.label}」移到新窗口`);
}

function renderCtxBar() {
  const bar = $("#ctx-tabs");
  bar.innerHTML = "";
  renderSidebarTitle();
  for (const c of contexts) {
    const el = document.createElement("div");
    el.className = "ctx-tab" + (c.id === activeId ? " active" : "") + (c.online === false ? " offline" : "");
    const nm = document.createElement("span");
    nm.textContent = c.kind === "ssh" ? `SSH · ${c.label}` : c.label;
    if (c.kind === "web") {
      // 浏览器上下文：悬停看完整网址，顺带说明「只看不控」
      nm.title = `${c.url ?? ""}\n（页面内部的跳转不会同步到这里）`;
    } else {
      // 标签悬停能看这份工作区有哪几个根，以及配置来自哪个 .code-workspace
      const rs = ctxRoots(c);
      nm.title = [c.ws?.file ? `工作区配置：${c.ws.file}` : "", ...rs.map((r) => (rs.length > 1 ? `${rootName(r)}: ${r.path}` : r.path))]
        .filter(Boolean)
        .join("\n");
    }
    el.appendChild(nm);
    // 本机标签至少留一个（编辑器总得有个地方开文件）：
    // 有多个本机项目时 ✕ 就是关标签；只剩这一个时 ✕ 关的是它里面的文件夹（标签留着变回空的本机）
    const localSolo = contexts.filter((x) => x.kind === "local").length <= 1;
    const closable = c.kind !== "local" || !localSolo || ctxRoots(c).length > 0;
    if (closable) {
      const x = document.createElement("span");
      x.className = "x";
      x.textContent = "✕";
      x.title =
        c.kind === "ssh" ? "断开此连接" : c.kind === "web" ? "关闭此页面" : localSolo ? "关闭文件夹" : "关闭此标签页";
      x.onclick = (e) => { e.stopPropagation(); void closeContext(c.id); };
      el.appendChild(x);
    }
    el.onpointerdown = (ev) => {
      if (ev.button !== 0) return;
      if (c.kind === "web") return; // 浏览器上下文不参与「拖出去成新窗口」
      tearMoved = false;
      if (holdTimer !== undefined) clearTimeout(holdTimer);
      holdTimer = window.setTimeout(() => {
        holdTimer = undefined;
        tearCtx = c.id;
        el.classList.add("tearing");
        setMsg(`松开即可将「${c.label}」移到新窗口`);
      }, 320);
    };
    el.onclick = () => {
      if (tearMoved) {
        tearMoved = false;
        return;
      }
      switchContext(c.id);
    };
    bar.appendChild(el);
  }
}

function applyActive() {
  const c = curCtx();
  host = c.host;
  port = c.port;
  root = c.root;
  // 搜索结果里存的是上一个项目的绝对路径，切项目后留着就会被点开到错的项目里（甚至拿本地路径去 SSH 读）
  $("#search-list").innerHTML = "";
}

function switchContext(id: string) {
  if (id === activeId) return;
  const cur = curCtx();
  cur.root = root;
  cur.host = host;
  cur.port = port;
  cur.treeOpen = new Set(expanded); // 记下这个项目展开了哪些，回来时恢复
  if (!contexts.some((c) => c.id === id)) return;
  activeId = id;
  applyActive();
  applyCtxSettings(curCtx()); // 每个工作区可以有自己的 minimap/换行配置
  void invoke("window_claim_root", { id: WIN, host, root: root ?? "", check: false }).catch(() => {});
  editor.setCtx(id);     // 编辑区跟着项目走：只看这个项目打开的文件
  const c = curCtx();
  // 浏览器上下文：整块主区换成网页，文件标签栏 / 文件树 / 终端列都收起来
  if (c.kind === "web") {
    setWebChrome(true);
    mountWebView(c.webView!); // 只切显示，不重新加载：切回来还是原来那一页
    renderCtxBar();
    setConnLabel();
    saveCtxs();
    setMsg(c.url ?? c.label);
    return;
  }
  setWebChrome(false);
  renderTabs();
  renderStatusInfo();
  bindTermSet();
  const prof = contexts.some((c) => c.id === id && c.kind === "ssh")
    ? sshProfiles().find((p) => `ssh:${p.id}` === id)
    : undefined;
  if (prof) void invoke("ssh_set_identity", { target: prof.target, port: prof.port, key: prof.key ?? null }).catch(() => {});
  renderCtxBar();
  setConnLabel();
  renderSsh();
  expanded.clear();
  for (const p of curCtx().treeOpen ?? []) expanded.add(p);
  clearSel();
  $("#tree").innerHTML = "";
  if (c.kind === "ssh" && c.online === false) {
    // 上次会话恢复出来的标签：点一下就重连，连上再回原来的目录
    $("#tree").innerHTML = `<div class="tree-tip">未连接，正在重新连接</div>`;
    setMsg(`正在重新连接 ${c.label}`);
    void reconnectCtx(c);
    return;
  }
  if (root) void refreshTree();
  if (root) void loadGit(); // 文件树的 git 着色也吃这份数据，不在源代码管理面板时也要拉
  else renderGit(null);
  // 切标签就把当前标签、以及上一个项目展开的文件夹落盘：异常退出/关窗口也能回到原样
  saveCtxs();
  setMsg(root ?? "未打开文件夹");
}

/** 恢复出来的 SSH 标签：用保存的配置重连（key 也在配置里） */
async function reconnectCtx(c: Ctx) {
  const prof = sshProfiles().find((p) => `ssh:${p.id}` === c.id);
  if (!prof) {
    $("#tree").innerHTML = `<div class="tree-tip">找不到这个连接的配置了</div>`;
    setMsg("找不到该连接的配置");
    return;
  }
  c.wantRoot = c.root ?? undefined;
  await connectProfile(prof);
}

async function closeContext(id: string, keepSession = false, detach = false) {
  const c = contexts.find((x) => x.id === id);
  if (!c) return;
  // 这个项目里还有没保存的文件：先问，别直接连缓冲区一起扔掉
  const dirties = editor.docsOf(id).filter((d) => editor.isDirty(d));
  if (dirties.length) {
    const r = await ask("未保存的更改", `「${c.label}」中还有 ${dirties.length} 个文件未保存：${dirties.map((d) => baseName(d.path)).join("、")}。`, [
      { label: "全部保存", value: "save", primary: true },
      { label: "不保存", value: "discard" },
      { label: "取消", value: "cancel" },
    ]);
    if (r === "cancel") return;
    if (r === "save") {
      for (const d of dirties) {
        try {
          await saveDoc(d);
        } catch (e) {
          setMsg(`保存失败：${baseName(d.path)}（${e}）`);
          return;
        }
      }
    }
  }
  // 浏览器上下文：关掉就是关掉——清 iframe、断连接，再把上下文摘掉
  if (c.kind === "web") {
    c.webView?.dispose();
    webViews.delete(id);
    contexts.splice(contexts.indexOf(c), 1);
    if (activeId === id) {
      const next = contexts.find((x) => x.kind === "local") ?? contexts[0] ?? newLocalContext();
      activeId = next.id;
      applyActive();
      setWebChrome(false);
      editor.setCtx(activeId);
      renderTabs();
      renderStatusInfo();
      expanded.clear();
      for (const p of next.treeOpen ?? []) expanded.add(p);
      clearSel();
      $("#tree").innerHTML = "";
      if (root) void refreshTree();
      renderGit(null);
      bindTermSet();
    }
    renderCtxBar();
    setConnLabel();
    saveCtxs();
    return;
  }
  if (c.kind === "local") {
    const locals = contexts.filter((x) => x.kind === "local");
    // 最后一个本机标签不删（编辑器总得有个地方开文件）：✕ 只把里面的文件夹关掉。
    // 拖到新窗口（detach）是另一回事：标签确实走了，本窗口补一个空的本机
    if (locals.length <= 1 && !detach) {
      if (!ctxRoots(c).length) return;
      closeFolderOf(c);
      renderCtxBar();
      setMsg("已关闭文件夹");
      return;
    }
    contexts.splice(contexts.indexOf(c), 1);
    let next = contexts.find((x) => x.kind === "local");
    if (!next) next = newLocalContext();
    if (activeId === id) {
      activeId = next.id;
      applyActive();
      editor.dropCtx(id);
      diffTabs.delete(id);
      diffActive.delete(id);
      editor.setCtx(activeId);
      renderTabs();
      renderStatusInfo();
      expanded.clear();
      for (const p of next.treeOpen ?? []) expanded.add(p); // 这个项目上次展开了哪些，回来还是展开的
  clearSel();
      $("#tree").innerHTML = "";
      if (root) void refreshTree();
      renderGit(null);
    }
    editor.dropCtx(id);
    dropCtxPreviews(id); // 预览可能不是当前标签页的（关的是别的项目），单独收一次
    renderCtxBar();
    setConnLabel();
    saveCtxs();
    dropTermSet(id);
    bindTermSet();
    return;
  }
  // shortcut: 关任何一个 SSH 标签都会把所有常驻通道关掉，下次用再重开（约 3 秒）
  // 拖到新窗口时 keepSession=true：那条通道留给新窗口直接用
  if (!keepSession) {
    await invoke("ssh_close").catch(() => {});
    await invoke("fwd_stop_all").catch(() => {});
    // 只清这台机器（host+port）的私钥绑定，别的 SSH 标签不受影响
    if (c.kind === "ssh" && c.host) {
      void invoke("ssh_set_identity", { target: c.host, port: c.port ?? 22, key: null }).catch(() => {});
    }
  }
  contexts.splice(contexts.indexOf(c), 1);
  if (activeId === id) {
    // 之前写的是 "local"，但那不是一个真实标签的 id：切过去没有标签高亮，host/port 也还留在那台机器上
    let next = contexts.find((x) => x.kind === "local") ?? contexts[0];
    if (!next) next = newLocalContext(); // 关掉最后一个标签：留一个空的本机项目，否则下面 next.id 就是 undefined
    activeId = next.id;
    applyActive();
    editor.setCtx(activeId);
    renderTabs();
    renderStatusInfo();
    expanded.clear();
    for (const p of next.treeOpen ?? []) expanded.add(p);
  clearSel();
    $("#tree").innerHTML = "";
    if (root) void refreshTree();
    renderGit(null);
  }
  renderCtxBar();
  setConnLabel();
  saveCtxs();
  dropTermSet(id);
  bindTermSet();
  editor.dropCtx(id);
  diffTabs.delete(id);
  diffActive.delete(id);
  dropCtxPreviews(id);
  setMsg("已断开 SSH，当前为本机");
}

// ---------- 错误捕获：Agent 可以从 /state 读到最后一次错误 ----------
let lastError: string | null = null;
window.addEventListener("error", (e) => { lastError = String(e.message); });
window.addEventListener("unhandledrejection", (e) => { lastError = String(e.reason); });

// ---------- 状态栏 ----------
/** 状态栏右下角的"编码 / 换行符"，跟着当前文档走 */
function renderStatusInfo() {
  // 预览标签（PDF/图片/视频…）没有编码/换行符这些概念，就别显示上一个文件的了
  const d = activePreviews.get(activeId) ? undefined : editor.current();
  const enc = $<HTMLSpanElement>("#st-enc");
  const eol = $<HTMLSpanElement>("#st-eol");
  enc.textContent = d ? d.encoding.toUpperCase() : "";
  eol.textContent = d ? editor.eolOf(d.path) : "";
  enc.style.display = d ? "" : "none";
  eol.style.display = d ? "" : "none";
  const md = $<HTMLSpanElement>("#st-md");
  md.style.display = isMarkdown(d?.path) ? "" : "none";
  md.classList.toggle("on", !!mdPreview);
  // .code-workspace 当文本打开时，状态栏给一个「打开工作区」（CSS 里默认 display:none，所以这里要写回 inline）
  $<HTMLSpanElement>("#st-ws").style.display = isWsFile(d?.path ?? "") ? "inline" : "none";
  // 标签栏右边那个「预览」按钮：只对 .md 出现（状态栏那个位置太不起眼）
  const mdTab = $<HTMLButtonElement>("#tab-md");
  mdTab.classList.toggle("show", isMarkdown(d?.path));
  mdTab.classList.toggle("on", !!mdPreview);
}

/** 换编码重新读盘（有未保存改动先问） */
async function pickEncoding() {
  const d = editor.current();
  if (!d) return;
  const r = await ask("选择编码", "将按新编码重新从磁盘读取此文件。", [
    { label: "UTF-8", value: "utf-8", primary: d.encoding !== "utf-8" },
    { label: "GBK", value: "gbk", primary: d.encoding === "gbk" },
    { label: "取消", value: "cancel" },
  ]);
  if (r === "cancel") return;
  if (editor.isDirty(d)) {
    const k = await ask("未保存的更改", `「${baseName(d.path)}」有未保存的更改，重新读取将丢失这些更改。`, [
      { label: "仍然读取", value: "ok" },
      { label: "取消", value: "no" },
    ]);
    if (k !== "ok") return;
  }
  try {
    const res = await invoke<ReadFile>("read_file", {
      host: d.host,
      port: d.port,
      path: d.path,
      encoding: r,
      maxBytes: TEXT_HARD_MAX,
    });
    editor.reopenDoc(d, res.content, res.mtime, res.encoding);
    editor.setEncoding(d.path, res.encoding);
    renderTabs(d.path);
    renderStatusInfo();
    setMsg(`编码：${res.encoding.toUpperCase()}`);
  } catch (e) {
    setMsg(`读取失败：${e}`);
  }
}

function setMsg(msg: string) {
  $<HTMLSpanElement>("#st-msg").textContent = msg;
}

/** 关闭流程正在跑（连点 ✕ / 正在保存）时别再叠一个 */
let closing = false;
/** 关闭时单个文件的保存上限：远端死链接能卡十几秒，不能让它无限期挂着 */
const CLOSE_SAVE_TIMEOUT = 15_000;

/** 给一个 Promise 加上时限：超时就抛，不让调用方无限等 */
function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`${what}超时（${Math.round(ms / 1000)} 秒）`)), ms);
    p.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });
}
function setConnLabel(pending?: string) {
  $<HTMLSpanElement>("#st-conn").textContent = pending ?? (host ? `SSH ${host}` : "本机");
}

// ---------- 模态框 ----------
type Btn = { label: string; value: string; primary?: boolean };
// 弹框的键盘：回车 = 主按钮，Esc = 取消。挂在 document 的捕获阶段是因为
// 没有输入框的弹框（删除确认、连接失败…）焦点还留在编辑器/文件树上，
// 按键根本不会冒泡到 #modal 里——这就是“回车没反应”的原因。
let askKeys: ((ev: KeyboardEvent) => void) | null = null;
function dropAskKeys() {
  if (!askKeys) return;
  document.removeEventListener("keydown", askKeys, true);
  askKeys = null;
}
function ask(title: string, bodyHTML: string, buttons: Btn[]): Promise<string> {
  return new Promise((resolve) => {
    const m = $<HTMLDivElement>("#modal");
    m.querySelector(".title")!.textContent = title;
    const body = m.querySelector(".body") as HTMLDivElement;
    body.innerHTML = bodyHTML;
    const acts = m.querySelector(".actions") as HTMLDivElement;
    acts.innerHTML = "";
    const done = (v: string) => {
      dropAskKeys(); // 弹框关了就把键盘交回去
      m.classList.add("hidden");
      resolve(v);
    };
    for (const b of buttons) {
      const el = document.createElement("button");
      el.textContent = b.label;
      if (!b.primary) el.className = "secondary";
      el.onclick = () => done(b.value);
      acts.appendChild(el);
    }
    // 回车 = 点主按钮（没标 primary 就点最后一个），Esc = 取消。
    // 以前 Esc 只把框藏起来、不 resolve，等着这一下的调用方（关标签、换编码…）会永远等下去。
    const primary = acts.querySelector<HTMLButtonElement>("button:not(.secondary)") ?? (acts.lastElementChild as HTMLButtonElement | null);
    // Esc = 「取消」。先找 value 正好是 cancel 的那个：不然 Esc 可能落到「不保存」/「仍然关闭」这种会丢改动的按钮上
    const cancel =
      buttons.find((b) => b.value === "cancel")?.value ?? buttons.find((b) => !b.primary)?.value ?? buttons[buttons.length - 1].value;
    dropAskKeys(); // 上一个弹框如果还挂着，先摘掉
    askKeys = (ev) => {
      if (m.classList.contains("hidden")) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        done(cancel);
        return;
      }
      if (ev.key !== "Enter" || ev.shiftKey || ev.ctrlKey || ev.metaKey || ev.altKey) return;
      const t = ev.target as HTMLElement | null;
      if (t && t.tagName === "TEXTAREA") return; // 多行输入里回车是换行
      if (t && t.tagName === "BUTTON" && t.closest(".body")) return; // 框里的自绘按钮（清理缓存、检查更新…）按自己的来
      ev.preventDefault();
      ev.stopPropagation();
      primary?.click();
    };
    document.addEventListener("keydown", askKeys, true);
    m.classList.remove("hidden");
    const first = body.querySelector("input") as HTMLInputElement | null;
    first?.focus();
  });
}
function closeModal() { $("#modal").classList.add("hidden"); }

// ---------- 关于 ----------
const ABOUT_LOGO = `<svg width="104" height="104" viewBox="0 0 32 32" aria-hidden="true">
  <rect x="5" y="5" width="22" height="22" fill="#452760"/>
  <rect x="11" y="10" width="4" height="12" fill="#f0ecf8"/>
</svg>`;

async function showAbout() {
  const v = await getVersion().catch(() => "");
  void ask(
    "关于",
    `<div class="about">
      <div class="logo">${ABOUT_LOGO}</div>
      <div class="name">NifeCode</div>
      <div class="ver">版本 ${v || "开发版"}</div>
      <div class="slogan">AI Native · 轻量 · 快</div>
      <div class="hp"></div>
      <a id="about-repo" title="点击复制仓库地址">github.com/OliverMao/NifeCode</a>
      <div class="lic">GPL-3.0 许可 · © 2026 OliverMao</div>
      <button id="about-update" class="mini">检查更新</button>
    </div>`,
    [{ label: "确定", value: "ok", primary: true }]
  );
  const a = document.getElementById("about-repo");
  if (a) a.onclick = () => copyText("https://github.com/OliverMao/NifeCode");
  const u = document.getElementById("about-update") as HTMLButtonElement | null;
  if (u) {
    u.onclick = async () => {
      u.disabled = true;
      u.textContent = "检查中";
      const r = await checkUpdate(true);
      u.disabled = false;
      u.textContent = r === "none" ? "已是最新" : "检查更新";
    };
  }
}

// ---------- 更新 ----------
interface UpdateInfo {
  current: string;
  latest: string;
  size: number;
  url: string;
  notes: string;
}

/** 查更新；发现新版就在这里问用户要不要换。返回值给「关于」里的按钮用 */
let updateBusy = false; // 连点按钮 / 启动检查撞在一起时，只跑一次
async function checkUpdate(manual: boolean): Promise<"none" | "found" | "fail"> {
  if (updateBusy) return "none";
  updateBusy = true;
  try {
    return await runUpdateCheck(manual);
  } finally {
    updateBusy = false;
  }
}

async function runUpdateCheck(manual: boolean): Promise<"none" | "found" | "fail"> {
  if (manual) setMsg("正在检查更新");
  let info: UpdateInfo | null = null;
  try {
    info = await invoke<UpdateInfo | null>("update_check");
  } catch (e) {
    if (manual) setMsg(`检查更新失败：${e}`);
    return "fail";
  }
  if (!info) {
    if (manual) setMsg("已是最新版本");
    return "none";
  }
  setMsg(`发现新版本 ${info.latest}`);
  const mb = (info.size / 1048576).toFixed(1);
  const yes = await ask(
    "发现新版本",
    `<div class="upd">
      <p>${info.current} → <b>${info.latest}</b>（${mb} MB）</p>
      <p class="dim">下载完会替换当前程序并自动重启，工作区标签和设置都保留。</p>
    </div>`,
    [
      { label: "稍后", value: "no" },
      { label: "下载并重启", value: "yes", primary: true },
    ]
  );
  if (yes !== "yes") return "found";
  setMsg(`正在下载 ${info.latest}`);
  try {
    await invoke("update_install", { url: info.url, size: info.size });
  } catch (e) {
    setMsg("更新失败");
    await ask("更新失败", `<p>${String(e).replace(/</g, "&lt;")}</p><p class="dim">也可以从 GitHub Releases 手动下载。</p>`, [
      { label: "确定", value: "ok", primary: true },
    ]);
  }
  return "found";
}

// ---------- 未保存内容快照（崩溃/断电后还能捞回来） ----------
const DIRTY_KEY = "dirty-buffers";
let dirtySig = "";
function snapshotDirty() {
  const docs = editor.dirtyDocs();
  // 内容一个字都没变就别再 getValue + stringify 一遍：这函数每 3 秒跑一次，
  // 大文件全量序列化是同步的，会实打实地卡住打字（versionId 是免费的）
  const sig = docs.map((d) => `${d.key}:${d.model.getAlternativeVersionId()}`).join("|");
  if (sig === dirtySig) return;
  dirtySig = sig;
  const list = docs
    // shortcut: 只存本机文档，远端要靠连接才能恢复；单文件超过 2MB 不存，升级点：存到磁盘而不是 localStorage
    .filter((d) => !d.host)
    .map((d) => ({
      path: d.path,
      content: d.model.getValue().slice(0, 2_000_000),
      encoding: d.encoding,
      ctx: editor.ctxsOf(d)[0] ?? activeId,
    }));
  try {
    if (list.length) ls.set(DIRTY_KEY, JSON.stringify(list));
    else ls.remove(DIRTY_KEY);
  } catch {
    /* 存不下就算了，别让快照把界面搞崩 */
  }
}

async function restoreDirty() {
  if (!settings.snapshot) return;
  const raw = ls.get(DIRTY_KEY);
  if (!raw) return;
  ls.remove(DIRTY_KEY); // 只恢复一次
  let list: { path: string; content: string; encoding: string; ctx?: string }[] = [];
  try {
    list = JSON.parse(raw);
  } catch {
    return;
  }
  if (!Array.isArray(list) || !list.length) return;
  const r = await ask(
    "恢复未保存的更改",
    `上次退出时有 ${list.length} 个文件未保存：${list.map((x) => baseName(x.path)).join("、")}。是否恢复这些更改？`,
    [
      { label: "恢复", value: "ok", primary: true },
      { label: "丢弃", value: "no" },
    ]
  );
  if (r !== "ok") return;
  let n = 0;
  for (const it of list) {
    const res = await invoke<ReadFile>("read_file", { host: null, port: 22, path: it.path }).catch(() => null);
    if (!res) continue;
    // 恢复回它原来所属的项目标签，别全堆在当前标签里
    editor.setCtx(it.ctx && contexts.some((c) => c.id === it.ctx) ? it.ctx : activeId);
    editor.openDirty(it.path, it.content, res.mtime, null, 22, it.encoding);
    n++;
  }
  editor.setCtx(activeId);
  renderTabs();
  renderStatusInfo();
  setMsg(n ? `已恢复 ${n} 个文件` : "没有可恢复的文件");
}

// ---------- 编辑器 ----------
// ---------- 设置 ----------
interface Settings {
  minimap: boolean;
  wordWrap: boolean;
  unicodeHighlight: boolean;
  stripAnsi: boolean;
  eol: "lf" | "crlf";
  shell: string;
  confirmClose: boolean;
  snapshot: boolean;
  restoreTabs: boolean;
}
const SET_DEFAULTS: Settings = { minimap: true, wordWrap: false, unicodeHighlight: false, stripAnsi: true, eol: "lf", shell: "", confirmClose: true, snapshot: true, restoreTabs: false };

function loadSettings(): Settings {
  const b = (k: string, d: boolean) => (ls.get(k) === null ? d : ls.get(k) === "1");
  return {
    minimap: b("minimap", SET_DEFAULTS.minimap),
    wordWrap: b("editor-wrap", SET_DEFAULTS.wordWrap),
    unicodeHighlight: b("unicode-highlight", SET_DEFAULTS.unicodeHighlight),
    stripAnsi: b("strip-ansi", SET_DEFAULTS.stripAnsi),
    eol: (ls.get("eol") as "lf" | "crlf") || SET_DEFAULTS.eol,
    shell: ls.get("term-shell") ?? SET_DEFAULTS.shell,
    confirmClose: b("confirm-close", SET_DEFAULTS.confirmClose),
    snapshot: b("snapshot", SET_DEFAULTS.snapshot),
    restoreTabs: b("restore-tabs", SET_DEFAULTS.restoreTabs),
  };
}
const settings = loadSettings();

function applyEditorSettings() {
  editor.setStripAnsi(settings.stripAnsi);
  applyCtxSettings();
}

/** 当前工作区生效的编辑器选项：.code-workspace 里配了就听它的，没配用全局设置 */
function applyCtxSettings(c = curCtx()) {
  const w = c.ws ?? {};
  editor.setMinimap(w.minimap ?? settings.minimap);
  editor.setWordWrap(w.wordWrap ?? settings.wordWrap);
  editor.setUnicodeHighlight(w.unicodeHighlight ?? settings.unicodeHighlight);
}

async function showSettings() {
  const shells = shellList.length ? shellList : await loadShells();
  // 右键菜单的开关以注册表为准（用户可能自己手动删了）
  const menuOn = await invoke<boolean>("shell_menu_state").catch(() => false);
  const installed = await invoke<boolean>("is_installed").catch(() => false);
  const rows: string[] = [];
  const row = (k: string, hint: string, v: string) =>
    `<div class="set-row"><div class="k"><b>${k}</b><span>${hint}</span></div><div class="v">${v}</div></div>`;
  const sec = (t: string) => `<div class="set-sec">${t}</div>`;
  const check = (id: string, on: boolean) => `<input id="${id}" type="checkbox" ${on ? "checked" : ""} />`;

  rows.push(sec("外观"));
  rows.push(
    row(
      "字体大小",
      "同时缩放编辑器、终端与界面",
      `<input id="set-font" type="range" min="9" max="28" value="${fontSize}" /><span class="num" id="set-font-num">${fontSize}</span>`
    )
  );

  rows.push(sec("编辑器"));
  rows.push(row("代码缩略图", "显示在编辑器右侧", check("set-minimap", settings.minimap)));
  rows.push(row("自动换行", "按窗口宽度折行", check("set-wrap", settings.wordWrap)));
  rows.push(
    row(
      "易混淆字符高亮",
      "Monaco 默认会给易混淆字符（如中文标点，：；！？）加上黄色高亮标记，通常无需开启",
      check("set-unicode", settings.unicodeHighlight)
    )
  );
  rows.push(
    row(
      "去掉日志颜色码",
      "打开纯文本时忽略 ANSI 转义序列（如 ESC[0;36m），保存时会一并去除",
      check("set-ansi", settings.stripAnsi)
    )
  );
  rows.push(
    row(
      "换行符",
      "文件不含换行符时使用",
      `<select id="set-eol">
         <option value="lf" ${settings.eol === "lf" ? "selected" : ""}>LF</option>
         <option value="crlf" ${settings.eol === "crlf" ? "selected" : ""}>CRLF</option>
       </select>`
    )
  );

  rows.push(sec("终端"));
  rows.push(
    row(
      "默认 Shell",
      "新建终端时使用",
      `<select id="set-shell">
         <option value="">最近一次使用</option>
         ${shells.map((sh) => `<option value="${sh.id}" ${settings.shell === sh.id ? "selected" : ""}>${sh.name}</option>`).join("")}
       </select>`
    )
  );

  rows.push(sec("常规"));
  rows.push(row("关闭前确认", "有未保存的更改时询问", check("set-confirm", settings.confirmClose)));
  rows.push(row("会话恢复", "异常退出后恢复未保存内容", check("set-snapshot", settings.snapshot)));
  rows.push(row("启动时恢复上次的标签页", "关闭时启动为一个空的本机标签页（不自动打开上次的项目）", check("set-restore-tabs", settings.restoreTabs)));

  rows.push(sec("系统集成"));
  rows.push(
    row(
      installed ? "资源管理器右键（已安装版）" : "资源管理器右键（便携版）",
      "文件和文件夹的右键菜单中增加「用 NifeCode 打开」：文件夹作为工作区打开，文件直接打开。" +
        "Windows 11 新版右键菜单仅对打包应用生效，此项位于「显示更多选项」中" +
        (installed ? "" : "；便携版记录当前 exe 路径，移动或重命名后需重启一次"),
      check("set-shell-menu", menuOn)
    )
  );

  rows.push(sec("存储"));
  rows.push(
    row(
      "缓存",
      "仅清理可自动重建的缓存，不影响设置与登录状态",
      `<span id="set-cache-size" class="muted">读取中</span>
       <button id="set-cache-clear" class="mini">清理</button>`
    )
  );

  // ask() 一调用就把 DOM 画好了；这里先不 await，先把事件挂上再等关闭
  $("#modal").classList.add("wide");
  const closed = ask("设置", `<div class="set">${rows.join("")}</div>`, [
    { label: "关闭", value: "ok", primary: true },
  ]);

  const on = <T extends HTMLElement>(id: string) => document.getElementById(id) as T | null;
  const save = (k: string, v: string) => ls.set(k, v);

  const font = on<HTMLInputElement>("set-font");
  font?.addEventListener("input", () => {
    applyFontSize(Number(font.value));
    const n = on<HTMLSpanElement>("set-font-num");
    if (n) n.textContent = String(fontSize);
  });

  on<HTMLInputElement>("set-minimap")?.addEventListener("change", (e) => {
    settings.minimap = (e.target as HTMLInputElement).checked;
    save("minimap", settings.minimap ? "1" : "0");
    applyCtxSettings();
  });
  on<HTMLInputElement>("set-wrap")?.addEventListener("change", (e) => {
    settings.wordWrap = (e.target as HTMLInputElement).checked;
    save("editor-wrap", settings.wordWrap ? "1" : "0");
    applyCtxSettings();
  });
  on<HTMLInputElement>("set-unicode")?.addEventListener("change", (e) => {
    settings.unicodeHighlight = (e.target as HTMLInputElement).checked;
    save("unicode-highlight", settings.unicodeHighlight ? "1" : "0");
    applyCtxSettings();
  });
  on<HTMLInputElement>("set-ansi")?.addEventListener("change", (e) => {
    settings.stripAnsi = (e.target as HTMLInputElement).checked;
    save("strip-ansi", settings.stripAnsi ? "1" : "0");
    editor.setStripAnsi(settings.stripAnsi); // 下次打开才生效，已开着的文件不动它
  });
  on<HTMLSelectElement>("set-eol")?.addEventListener("change", (e) => {
    settings.eol = (e.target as HTMLSelectElement).value as "lf" | "crlf";
    save("eol", settings.eol);
  });
  on<HTMLSelectElement>("set-shell")?.addEventListener("change", (e) => {
    settings.shell = (e.target as HTMLSelectElement).value;
    preferredShell = settings.shell;
    save(SHELL_KEY, settings.shell);
  });
  on<HTMLInputElement>("set-confirm")?.addEventListener("change", (e) => {
    settings.confirmClose = (e.target as HTMLInputElement).checked;
    save("confirm-close", settings.confirmClose ? "1" : "0");
  });
  on<HTMLInputElement>("set-snapshot")?.addEventListener("change", (e) => {
    settings.snapshot = (e.target as HTMLInputElement).checked;
    save("snapshot", settings.snapshot ? "1" : "0");
  });
  on<HTMLInputElement>("set-restore-tabs")?.addEventListener("change", (e) => {
    settings.restoreTabs = (e.target as HTMLInputElement).checked;
    save("restore-tabs", settings.restoreTabs ? "1" : "0"); // 下次启动生效
  });
  on<HTMLInputElement>("set-shell-menu")?.addEventListener("change", async (e) => {
    const cb = e.target as HTMLInputElement;
    cb.disabled = true;
    try {
      await invoke("shell_menu_set", { on: cb.checked });
      setMsg(cb.checked ? "已添加资源管理器右键菜单" : "已移除资源管理器右键菜单");
    } catch (err) {
      cb.checked = !cb.checked; // 失败就还原，别让人以为改好了
      setMsg(`修改右键菜单失败：${err}`);
    }
    cb.disabled = false;
  });

  // 缓存：进来算一次大小，清理后重算
  const sizeEl = on<HTMLSpanElement>("set-cache-size");
  const fmt = (b: number) =>
    b >= 1024 * 1024 ? `${(b / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1024))} KB`;
  const refreshCache = async () => {
    const info = await invoke<{ bytes: number }>("app_cache_size").catch(() => null);
    if (sizeEl) sizeEl.textContent = info ? fmt(info.bytes) : "—";
  };
  void refreshCache();
  on<HTMLButtonElement>("set-cache-clear")?.addEventListener("click", async (e) => {
    const btn = e.currentTarget as HTMLButtonElement;
    btn.disabled = true;
    btn.textContent = "清理中";
    try {
      const freed = await invoke<number>("app_cache_clear");
      setMsg(`已清理缓存 ${fmt(freed)}`);
      await refreshCache();
      btn.textContent = "已清理";
    } catch (err) {
      setMsg(`清理失败：${err}`);
      btn.textContent = "重试";
    }
    setTimeout(() => {
      btn.disabled = false;
      if (!btn.textContent || btn.textContent !== "清理") btn.textContent = "清理";
    }, 1200);
  });

  await closed;
  $("#modal").classList.remove("wide");
}

// ---------- 字号缩放（Ctrl+= / Ctrl+- / Ctrl+0）----------
const FONT_KEY = "font-size";
const FONT_DEFAULT = 13;
let fontSize = Number(ls.get(FONT_KEY)) || FONT_DEFAULT;

/** quiet = 别的窗口刚刚改过，跟着变就行（不再回写存储、也不再往状态栏喊一句） */
function applyFontSize(px: number, quiet = false) {
  fontSize = Math.max(9, Math.min(28, Math.round(px)));
  if (!quiet) ls.set(FONT_KEY, String(fontSize));
  // 界面字号也跟着变：文件树、编辑器、终端、标签、状态栏、面板都是同一个 --ui
  document.documentElement.style.setProperty("--ui", `${fontSize}px`);
  editor.setFontSize(fontSize);
  for (const set of termSets.values()) set.host.setFontSize(fontSize);
  if (!quiet) setMsg(`字号 ${fontSize}px`);
}

function bumpFont(d: number | "reset") {
  applyFontSize(d === "reset" ? FONT_DEFAULT : fontSize + d);
}

// 别的窗口改了字号：这边跟着变（字号是所有窗口共享的一份）
window.addEventListener("storage", (e) => {
  if (e.key !== ls.key(FONT_KEY)) return;
  const px = Number(e.newValue);
  if (px) applyFontSize(px, true);
});

const editor = new EditorHost(
  $("#editor"),
  (path, dirty) => markTabDirty(path, dirty),
  (line, col) => {
    $<HTMLSpanElement>("#st-pos").textContent = `行 ${line}，列 ${col}`;
    (window as any).__cur = { line, column: col }; // 给 bridge 的 cursor 用
  },
  () => void saveCurrent(),
  (text) => void openLink(text)
);
editor.setCtx(activeId);
editor.onDocChange(() => syncMdPreview());

// ---------- 标签页 ----------

// ---------- 文件夹选择器（本机 / 远端共用，不走系统对话框：有些机器弹资源管理器很卡）----------
interface PickOpts {
  pick?: "none" | "ws" | "file"; // 列表里能选什么（默认只能选目录，顺带列 .code-workspace）
  okText?: string;                 // 确定按钮文案（比如「添加到工作区」）
  title?: string;
}

/** 文件夹选择器（本机 / 远端共用）；pick 决定列表里能不能选文件（VS Code 的「打开文件/打开工作区」也要用它） */
async function pickFolder(start?: string, conn = connArg(), opts: PickOpts = {}): Promise<string | null> {
  const pick = opts.pick ?? "none";
  // 本机没打开工作区时先落到用户目录：Windows 的 "/" 是当前盘根，拿去当工作区很奇怪
  const from = start || (conn.host ? "/" : (await invoke<string | null>("home_dir").catch(() => null)) ?? "/");
  const m = $("#modal");
  m.querySelector(".title")!.textContent =
    opts.title ?? (pick === "file" ? "打开文件" : pick === "ws" ? "打开工作区文件" : conn.host ? "打开远端文件夹" : "打开本机文件夹");
  const body = m.querySelector(".body") as HTMLDivElement;
  const acts = m.querySelector(".actions") as HTMLDivElement;
  body.style.whiteSpace = "normal";
  body.innerHTML = `
    <div class="pk-path">
      <input id="pk-input" spellcheck="false" placeholder="${conn.host ? "/home/user/project" : "D:/projects/xxx"}" />
    </div>
    <div id="pk-list" class="pk-list"></div>`;
  acts.innerHTML = "";
  m.classList.remove("hidden");
  dropAskKeys(); // 这个面板自己管回车（回车 = 进目录），别让弹框那套把它吃掉

  const input = body.querySelector("#pk-input") as HTMLInputElement;
  const list = body.querySelector("#pk-list") as HTMLDivElement;
  let cur = from;

  const addRow = (label: string, onPick: () => void, kind: "up" | "dir" | "ws" | "file") => {
    const row = document.createElement("div");
    row.className = "pk-row";
    const ico = document.createElement("span");
    ico.className = "ico";
    if (kind === "dir") ico.innerHTML = iconSvg(iconFor(label, true, false));
    else if (kind === "ws" || kind === "file") ico.innerHTML = iconSvg(iconFor(label, false, false));
    else ico.textContent = "↰";
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = label;
    row.append(ico, name);
    row.onclick = onPick;
    list.appendChild(row);
  };

  // .code-workspace / 普通文件是文件不是文件夹，但得能在这里选中，所以上面列表里跟目录一起列；
  // 选中的回调在 Promise 里才拿得到（done），先用一个变量接一下
  let pickPath: (p: string) => void = () => {};

  const go = async (path: string) => {
    cur = path;
    input.value = path;
    list.innerHTML = `<div class="pk-empty">读取中</div>`;
    let entries: Entry[];
    try {
      entries = await invoke<Entry[]>("read_dir", { ...conn, path });
    } catch (e) {
      list.innerHTML = `<div class="pk-empty">打开失败：${String(e).slice(0, 120)}</div>`;
      return;
    }
    list.innerHTML = "";
    const parent = parentDir(path);
    if (parent && parent !== path) addRow("..", () => void go(parent), "up");
    const filesIn = (pred: (n: string) => boolean) => entries.filter((e) => !e.is_dir && pred(e.name)).sort((a, b) => a.name.localeCompare(b.name));
    const dirs = entries.filter((e) => e.is_dir).sort((a, b) => a.name.localeCompare(b.name));
    // pick=none：只把 .code-workspace 当快速入口（常规文件夹选择顺带支持）；pick=ws：只列工作区；pick=file：列所有文件
    const files = pick === "file" ? filesIn(() => true) : filesIn((n) => isWsFile(n));
    if (dirs.length === 0 && files.length === 0) list.innerHTML = `<div class="pk-empty">（没有子文件夹）</div>`;
    for (const d of dirs) addRow(d.name, () => void go(d.path), "dir");
    for (const f of files) addRow(pick === "file" ? f.name : `${f.name}（工作区）`, () => pickPath(f.path), pick === "file" ? "file" : "ws");
  };

  return new Promise<string | null>((resolve) => {
    const done = (v: string | null) => {
      m.classList.add("hidden");
      body.style.whiteSpace = "";
      m.onclick = null;
      resolve(v);
    };
    pickPath = (p) => done(p);
    const ok = document.createElement("button");
    ok.textContent = opts.okText ?? (pick === "none" ? "打开" : "选这个文件夹");
    const cancel = document.createElement("button");
    cancel.textContent = "取消";
    cancel.className = "secondary";
    ok.onclick = () => done(cur);
    cancel.onclick = () => done(null);
    acts.append(cancel, ok);

    input.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        ev.preventDefault();
        const v = input.value.trim();
        if (v) void go(v);
      } else if (ev.key === "Escape") {
        ev.preventDefault();
        done(null);
      }
    };
    // 点遮罩关掉
    m.onclick = (ev) => { if (ev.target === m) done(null); };

    void go(from);
    input.focus();
    input.select();
  });
}

// ---------- 悬停提示：内容被截断时才显示完整路径 ----------
let tipTimer = 0;

function placeTip(text: string, ev: MouseEvent) {
  const tip = $("#tip");
  tip.textContent = text;
  tip.classList.remove("hidden");
  const r = tip.getBoundingClientRect();
  let x = ev.clientX + 14;
  let y = ev.clientY + 18;
  if (x + r.width > window.innerWidth - 8) x = Math.max(8, window.innerWidth - r.width - 8);
  if (y + r.height > window.innerHeight - 8) y = Math.max(8, ev.clientY - r.height - 12);
  tip.style.left = `${x}px`;
  tip.style.top = `${y}px`;
}

function hideTip() {
  if (tipTimer) clearTimeout(tipTimer);
  tipTimer = 0;
  $("#tip").classList.add("hidden");
}

/** 给一个"可能被截断"的元素挂上提示；text 是要显示的完整内容。always = 不管没截断都显示 */
function bindTip(el: HTMLElement, measure: HTMLElement, text: () => string, always = false) {
  el.addEventListener("mouseenter", (ev) => {
    if (!always && measure.scrollWidth <= measure.clientWidth + 1) return; // 没截断就不打扰
    const e2 = ev as MouseEvent;
    if (tipTimer) clearTimeout(tipTimer);
    tipTimer = window.setTimeout(() => placeTip(text(), e2), 350);
  });
  el.addEventListener("mouseleave", hideTip);
  el.addEventListener("mousedown", hideTip);
}

function baseName(p: string) {
  return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
}

/** 关标签（✕ / Ctrl+W 共用）：文本和预览都走这里，有未保存改动先问 */
async function closeTab(p: string) {
  const d = editor.docsFor(p);
  const pv = ctxPreviews().get(p);
  if (!d && !pv) return;
  if (d && editor.isDirty(d)) {
    const r = await ask("未保存的更改", `「${baseName(p)}」有未保存的更改，是否保存？`, [
      { label: "保存", value: "save", primary: true },
      { label: "不保存", value: "discard" },
      { label: "取消", value: "cancel" },
    ]);
    if (r === "cancel") return;
    if (r === "save") await savePath(p);
  }
  const wasActive = activeTabPath() === p;
  const order = allTabPaths();
  const i = order.indexOf(p);
  if (pv) removePreview(p);
  else editor.close(p);
  // 关的是当前标签就顺手切到邻居（VS Code 也是这样），不然编辑器会空着
  if (wasActive) {
    const left = allTabPaths();
    const next = left[Math.min(i, left.length - 1)] ?? left[left.length - 1];
    if (next) activateTab(next);
    else {
      activePreviews.set(activeId, null);
      showEditorArea();
    }
  }
  renderTabs();
}

/** 一次关多个；中途有未保存的会让你选，选了取消就停下 */
async function closeMany(paths: string[]) {
  for (const p of paths) {
    if (!editor.docsFor(p) && !ctxPreviews().has(p)) continue;
    await closeTab(p);
    if (editor.docsFor(p) || ctxPreviews().has(p)) return; // 还开着 = 用户点了取消
  }
}

/**
 * 磁盘上已经没了的东西（删除）：指向它的标签直接关掉，**不问保存** ——
 * 文件都不在了，这时候存一下就是把它又写回去。
 */
function closeGone(paths: string[]) {
  if (!paths.length) return;
  const key = (p: string) => (host === null ? cleanPath(p).toLowerCase() : cleanPath(p));
  const under = (p: string) => paths.some((d) => {
    // 同一个文件可能被不同写法开过（盘符大小写/反斜杠），比之前先统一一下
    const dd = key(d);
    return key(p) === dd || key(p).startsWith(`${dd.replace(/[\/]+$/, "")}/`);
  });
  const cur = activeTabPath();
  const order = allTabPaths();
  // 只关当前项目里的标签：同样的路径在别的项目里也开着时，那是另一边的标签
  for (const p of editor.paths()) if (under(p)) editor.close(p);
  for (const p of [...ctxPreviews().keys()]) if (under(p)) removePreview(p);
  if (!cur || !under(cur)) {
    renderTabs(); // 关的不是当前标签，重画一遍就完事
    return;
  }
  // 关的是正在看的那个：落到它右边还开着的标签，没有了就取最后一个（VS Code 也是这样）
  const left = allTabPaths();
  const i = order.indexOf(cur);
  const next = left.find((p) => order.indexOf(p) > i) ?? left[left.length - 1];
  if (next) activateTab(next);
  else {
    activePreviews.set(activeId, null);
    showEditorArea();
  }
  renderTabs();
}

/** 左上角唯一的菜单（点 logo 出来）：打开/新建/加文件夹/设置/关于都在这儿 */
function mainMenu(): MenuItem[] {
  const dir = pasteTarget();
  // 本机 / 远端分开列：SSH 标签上「打开文件夹」只能选远端目录，本机目录就再也点不到了
  const ssh = curCtx().kind === "ssh" ? curCtx() : null;
  return [
    { label: "新建文件…", run: () => { if (dir) void newEntry(dir, false); } },
    { label: "新建文件夹…", run: () => { if (dir) void newEntry(dir, true); } },
    "sep",
    { label: "打开本机文件…", run: () => void openFileDialog() },
    { label: "打开本机文件夹…", run: () => void openFolderDialog() },
    { label: "打开本机工作区文件…", run: () => void openWorkspaceDialog() },
    { label: "在浏览器中打开网址…", run: () => void openUrlDialog() },
    ...(ssh
      ? ([{ label: `打开远端文件…（${ssh.label}）`, run: () => void openRemoteFileDialog() },
          { label: `打开远端文件夹…（${ssh.label}）`, run: () => void openRemoteFolderDialog() }] as MenuItem[])
      : []),
    { label: "将文件夹添加到工作区…", run: () => void addFolderToWorkspace() },
    "sep",
    { label: "保存", run: () => void saveCurrent() },
    { label: "全部保存", run: () => void saveAll() },
    "sep",
    // VS Code 的位置：保存/另存为之后就是工作区那两个（单文件夹也能「另存为工作区」）
    ...(ctxRoots().length
      ? ([
          ...(curCtx().ws?.file ? [{ label: "保存工作区", run: () => void saveWorkspace() } as MenuItem] : []),
          { label: "将工作区另存为…", run: () => void saveWorkspaceAs() } as MenuItem,
        ])
      : []),
    "sep",
    { label: "关闭文件夹", run: () => closeFolder() },
    { label: "设置…", run: () => void showSettings() },
    "sep",
    { label: "关于 NifeCode", run: () => void showAbout() },
    { label: "退出", run: () => void getCurrentWindow().close() },
  ];
}

/** 标签右键菜单 */
function tabMenu(p: string): MenuItem[] {
  const paths = allTabPaths(); // 文本 + 预览，顺序和标签栏一致
  const i = paths.indexOf(p);
  const others = paths.filter((x) => x !== p);
  const right = paths.slice(i + 1);
  // 预览没有"未保存"这回事，都算已保存
  const clean = paths.filter((x) => {
    if (ctxPreviews().has(x)) return true;
    const d = editor.docsFor(x);
    return !!d && !editor.isDirty(d);
  });
  const items: MenuItem[] = [{ label: "关闭", run: () => void closeTab(p) }];
  if (others.length) items.push({ label: "关闭其他", run: () => void closeMany(others) });
  if (right.length) items.push({ label: "关闭右侧", run: () => void closeMany(right) });
  if (clean.length) items.push({ label: "关闭已保存", run: () => void closeMany(clean) });
  if (paths.length > 1) items.push({ label: "全部关闭", run: () => void closeMany(paths) });
  items.push(
    "sep",
    { label: "复制路径", run: () => copyText(p) },
    { label: "复制相对路径", run: () => copyText(relPath(p)) }
  );
  if (!host) {
    items.push("sep", {
      label: "在资源管理器中显示",
      run: () => { void invoke("fs_reveal", { path: p }).catch((err) => setMsg(`打开失败：${err}`)); },
    });
  }
  return items;
}

function markTabDirty(path: string, dirty: boolean) {
  tabEls.get(path)?.classList.toggle("dirty", dirty);
}
const tabEls = new Map<string, HTMLElement>(); // 标签行缓存：每次击键都要改脏标记，别每次从 DOM 里线性找

// ---------- 对照（diff）标签页：和文件标签同级，占编辑器那块地方 ----------
interface DiffTab { id: string; path: string; title: string; oldText: string; newText: string }
const diffTabs = new Map<string, DiffTab[]>();       // 每个上下文一组，切项目不串台
const diffActive = new Map<string, string | null>(); // 每个上下文当前看的是哪个 diff
let diffShownId = "";                                // 编辑器位置上现在铺的是哪个 diff
let diffEd: import("monaco-editor").editor.IStandaloneDiffEditor | null = null;
let diffModel: { original: any; modified: any } | null = null;

function diffHost(): HTMLElement {
  let h = document.getElementById("diff-host");
  if (!h) {
    h = document.createElement("div");
    h.id = "diff-host";
    h.className = "hidden";
    $<HTMLDivElement>("#main").appendChild(h);
  }
  return h;
}

/** 编辑器位置交还给普通编辑器 */
function showEditorArea() {
  diffShownId = "";
  diffHost().classList.add("hidden");
  previewHost().classList.add("hidden");
  $<HTMLElement>("#editor").classList.remove("hidden");
}

/** 把某个 diff 铺到编辑器位置（同一时间只留一个 Monaco diff 实例，模型换内容） */
async function mountDiff(t: DiffTab) {
  if (diffShownId === t.id) return;
  diffShownId = t.id;
  const h = diffHost();
  $<HTMLElement>("#editor").classList.add("hidden");
  // diff 铺上来时预览没意义：先藏起来（标签还在，切回去就回来了）
  activePreviews.set(activeId, null);
  previewHost().classList.add("hidden");
  closeMdPreview();
  h.classList.remove("hidden");
  const { monaco } = await import("./editor");
  if (!diffEd) {
    diffEd = monaco.editor.createDiffEditor(h, {
      theme: "nifecode",
      automaticLayout: true,
      renderSideBySide: true,
      // 一律左右两栏：中栏窄的时候 Monaco 默认会自动切成"单栏内联"，那就不叫对照了
      useInlineViewWhenSpaceIsLimited: false,
      wordWrap: "on",
      readOnly: true, // 对照只是看，改文本请关掉它回文件标签
      unicodeHighlight: { ambiguousCharacters: settings.unicodeHighlight, nonBasicASCII: false },
    });
  }
  diffModel?.original.dispose();
  diffModel?.modified.dispose();
  diffModel = {
    original: monaco.editor.createModel(t.oldText, undefined, monaco.Uri.parse(`inmemory://original/${t.id}`)),
    modified: monaco.editor.createModel(t.newText, undefined, monaco.Uri.parse(`inmemory://proposed/${t.id}`)),
  };
  diffEd.setModel(diffModel);
  $<HTMLSpanElement>("#st-msg").textContent = `${t.path}（对照视图，只读）`;
}

/** 开一个 diff 标签（同一个文件已有就复用，换成新内容） */
function openDiffTab(path: string, oldText: string, newText: string, title: string) {
  const list = diffTabs.get(activeId) ?? [];
  let t = list.find((x) => x.path === path);
  if (t) {
    t.oldText = oldText;
    t.newText = newText;
    t.title = title;
  } else {
    t = { id: `d${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`, path, title, oldText, newText };
    list.push(t);
  }
  // 同一个文件第二次提 diff：内容换新了，得让 mountDiff 重新挂模型（不然界面上还是上一版）
  if (diffShownId === t.id) diffShownId = "";
  diffTabs.set(activeId, list);
  diffActive.set(activeId, t.id);
  void mountDiff(t);
  renderTabs();
}

function closeDiffTab(id: string) {
  const list = diffTabs.get(activeId) ?? [];
  const i = list.findIndex((t) => t.id === id);
  if (i < 0) return;
  const wasActive = diffActive.get(activeId) === id;
  list.splice(i, 1);
  if (list.length === 0) diffTabs.delete(activeId);
  if (wasActive) {
    diffActive.set(activeId, null);
    showEditorArea(); // 回到原来那个文件标签
  }
  renderTabs();
}

/** 关掉一个工作区/SSH 标签：它开的预览跟着释放（PDF 的 blob URL、视频流、虚拟滚动…） */
function dropCtxPreviews(id: string) {
  const m = previewMaps.get(id);
  if (m) {
    for (const pv of m.values()) {
      pv.el.remove();
      pv.dispose();
    }
    previewMaps.delete(id);
  }
  activePreviews.delete(id);
}

function renderTabs(activePath?: string) {
  const box = $("#tabs");
  box.innerHTML = "";
  tabEls.clear(); // 标签行重建了，markTabDirty 的缓存跟着换
  // 点了文件标签（或者打开/保存后重画）就把 diff 收起来，别两份"当前"打架
  if (activePath) diffActive.set(activeId, null);
  const dtabs = diffTabs.get(activeId) ?? [];
  const dtId = diffActive.get(activeId) ?? null;
  // 明确要高亮某个文本标签 = 用户/代码要的是那个文件，预览自动让位（不然它会盖在编辑器上面）
  if (activePath && !ctxPreviews().has(activePath)) activePreviews.set(activeId, null);
  // 当前标签：diff > 预览 > 自带 activePath > 编辑器里那个文件
  const pvShown = dtId ? null : activePreviews.get(activeId) ?? null;
  const cur = dtId ? undefined : activePath ?? pvShown ?? editor.current()?.path;
  void revealInTree(cur); // 文件页换文件 → 左侧文件树展开到它
  for (const p of editor.paths()) {
    const el = document.createElement("div");
    el.className = "tab" + (p === cur ? " active" : "");
    el.dataset.path = p;
    const doc = editor.docsFor(p);
    if (doc && editor.isDirty(doc)) el.classList.add("dirty");
    const name = document.createElement("span");
    name.textContent = baseName(p);
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    bindTip(el, name, () => wsRelPath(p), true);
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "✕";
    x.onclick = async (e) => {
      e.stopPropagation();
      await closeTab(p);
    };
    el.append(name, x);
    el.onclick = () => { editor.show(p); activePreviews.set(activeId, null); showEditorArea(); renderTabs(p); };
    tabEls.set(p, el);
    el.oncontextmenu = (ev) => {
      ev.preventDefault();
      showMenu(ev.clientX, ev.clientY, tabMenu(p));
    };
    // 鼠标中键点标签 = 关闭（VS Code 的习惯）
    el.onauxclick = (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        void closeTab(p);
      }
    };
    box.appendChild(el);
  }
  // 预览标签（图片 / Word / PDF / 视频 / 大文件）：排在文本标签后面，图标用文件类型图标
  for (const p of ctxPreviews().keys()) {
    const el = document.createElement("div");
    el.className = "tab preview" + (p === cur ? " active" : "");
    el.dataset.path = p;
    const ico = document.createElement("span");
    ico.className = "pico";
    paintIcon(ico, baseName(p), false, p);
    const name = document.createElement("span");
    name.textContent = baseName(p);
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    bindTip(el, name, () => wsRelPath(p), true);
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "✕";
    x.onclick = async (e) => {
      e.stopPropagation();
      await closeTab(p);
    };
    el.append(ico, name, x);
    el.onclick = () => activateTab(p);
    el.oncontextmenu = (ev) => {
      ev.preventDefault();
      showMenu(ev.clientX, ev.clientY, tabMenu(p));
    };
    el.onauxclick = (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        void closeTab(p);
      }
    };
    box.appendChild(el);
  }
  for (const t of dtabs) {
    const el = document.createElement("div");
    el.className = "tab diff" + (t.id === dtId ? " active" : "");
    el.dataset.diff = t.id;
    const name = document.createElement("span");
    name.className = "dname";
    // 图标自己画：⇄ 这个字符跟标题同字号又大又重，缩小还是丑
    const ico = document.createElement("span");
    ico.className = "dico";
    ico.innerHTML =
      '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M13 5H4"/><path d="M6.5 2.5 4 5l2.5 2.5"/>' +
      '<path d="M3 11h9"/><path d="M9.5 8.5 12 11l-2.5 2.5"/></svg>';
    name.append(ico, document.createTextNode(t.title));
    name.style.overflow = "hidden";
    name.style.textOverflow = "ellipsis";
    bindTip(el, name, () => `${relPath(t.path)}（对照视图）`, true);
    const x = document.createElement("span");
    x.className = "x";
    x.textContent = "✕";
    x.onclick = (e) => {
      e.stopPropagation();
      closeDiffTab(t.id);
    };
    el.append(name, x);
    el.onclick = () => {
      diffActive.set(activeId, t.id);
      void mountDiff(t);
      renderTabs();
    };
    el.onauxclick = (ev) => {
      if (ev.button === 1) {
        ev.preventDefault();
        closeDiffTab(t.id);
      }
    };
    box.appendChild(el);
  }
  // 编辑器位置上铺 diff / 预览 / 正文，由"当前标签是哪个"决定
  if (dtId) {
    const t = dtabs.find((x) => x.id === dtId);
    if (t) void mountDiff(t);
    else showEditorArea();
  } else if (!(pvShown && mountPreview(pvShown))) {
    showEditorArea();
  }

  // 当前标签滚动到可见范围（标签多到装不下时，Ctrl+Tab 切过去也能看见）
  const box2 = $("#tabs");
  const active2 = box2.querySelector<HTMLElement>(".tab.active");
  if (active2) {
    const left = box2.scrollLeft;
    const right = left + box2.clientWidth;
    if (active2.offsetLeft < left) box2.scrollLeft = active2.offsetLeft;
    else if (active2.offsetLeft + active2.offsetWidth > right) {
      box2.scrollLeft = active2.offsetLeft + active2.offsetWidth - box2.clientWidth;
    }
  }
  renderStatusInfo();
  renderWelcome();
}

// ---------- 空状态：一个标签都没开时，居中给点入口和快捷键 ----------
function welcomeHost(): HTMLElement {
  let h = document.getElementById("welcome");
  if (!h) {
    h = document.createElement("div");
    h.id = "welcome";
    h.className = "hidden";
    h.innerHTML = `
      <div class="w-inner">
        <div class="w-mark">
          <svg width="44" height="44" viewBox="0 0 32 32" aria-hidden="true">
            <rect x="4" y="4" width="24" height="24" rx="6" fill="#452760"/>
            <rect x="11" y="9.5" width="4" height="13" rx="1.5" fill="#f0ecf8"/>
          </svg>
        </div>
        <div class="w-name">NifeCode</div>
        <div class="w-sub">选择要编辑的文件，或从下面开始</div>
        <div class="w-keys">
          <div class="w-row"><span>快速打开文件</span><span class="w-k"><kbd>Ctrl</kbd><kbd>P</kbd></span></div>
          <div class="w-row"><span>命令面板</span><span class="w-k"><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>P</kbd></span></div>
          <div class="w-row"><span>打开 / 收起终端</span><span class="w-k"><kbd>Ctrl</kbd><kbd>\`</kbd></span></div>
          <div class="w-row"><span>Markdown 预览</span><span class="w-k"><kbd>Ctrl</kbd><kbd>Shift</kbd><kbd>V</kbd></span></div>
        </div>
        <button class="mini w-open" id="w-open">打开文件夹…</button>
      </div>`;
    (h.querySelector("#w-open") as HTMLButtonElement).onclick = () => void openFolderDialog();
    $<HTMLDivElement>("#main").appendChild(h);
  }
  return h;
}

function renderWelcome() {
  const empty =
    !editor.paths().length && !ctxPreviews().size && !(diffTabs.get(activeId)?.length ?? 0) && !mdPreview;
  welcomeHost().classList.toggle("hidden", !empty);
}

// ---------- 打开 / 保存 ----------
const IMAGE_EXT = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg"];
// docx/pptx/pdf 走预览；doc/ppt 是老二进制格式，只能甩给系统程序
const DOC_EXT = ["docx", "pptx", "doc", "ppt", "pdf"];
const VIDEO_EXT = ["mp4", "m4v", "webm", "ogv", "ogg", "mov", "mkv", "avi"];

// ---------- 预览标签页（图片 / Word / PDF / 视频 / 大文件） ----------
// 预览和文本标签一样占一个标签位：切到别的文件再切回来，PDF 不用重新解析、视频不用重新起流，
// 关标签才真正释放。以前是盖在编辑器上的一层浮层，后面还留着上一个文件的标签、
// 甚至还能拖到它后面的编辑器，看着像"没切过去"。
type PreviewKind = "image" | "doc" | "video" | "text";
interface Preview {
  path: string;
  kind: PreviewKind;
  el: HTMLElement; // 预览主体（铺满编辑区的那一块）
  dispose: () => void; // 关标签时释放：blob URL / docx viewer / 视频断流…
  img?: ImgView; // 图片的缩放状态（窗口大小变了要重算「铺满」）
  pause?: () => void; // 切到别的标签时停一下（视频/逐帧播放器）
  label?: string; // 标签上的名字（浏览器标签是网址，不是文件路径）
  tooltip?: () => string; // 悬停提示（同上）
}
// 预览也按上下文分开：本机标签和 SSH 标签各看各的，切回来还是原来那个
const previewMaps = new Map<string, Map<string, Preview>>();
const activePreviews = new Map<string, string | null>();

function ctxPreviews(): Map<string, Preview> {
  let m = previewMaps.get(activeId);
  if (!m) {
    m = new Map();
    previewMaps.set(activeId, m);
  }
  return m;
}

/** 所有上下文里开着的预览（窗口 resize、全局扫描用） */
function allPreviews(): Preview[] {
  return [...previewMaps.values()].flatMap((m) => [...m.values()]);
}

/** 预览容器：和 diff 一样，是「编辑器位置的另一种内容」 */
function previewHost(): HTMLElement {
  let h = document.getElementById("preview-host");
  if (!h) {
    h = document.createElement("div");
    h.id = "preview-host";
    h.className = "hidden";
    $<HTMLDivElement>("#main").appendChild(h);
  }
  return h;
}

/** 只把编辑区摆成「显示这个预览」，不重画标签栏（renderTabs 内部用，避免递归） */
function mountPreview(path: string): boolean {
  const pv = ctxPreviews().get(path);
  if (!pv) return false;
  const host = previewHost();
  if (!host.contains(pv.el)) host.appendChild(pv.el);
  // 隐藏的是「所有上下文」的预览：别的标签页的 PDF/视频不能在这边跟着显出来
  for (const other of allPreviews()) {
    const show = other === pv;
    other.el.classList.toggle("hidden", !show);
    // 切走的视频/逐帧播放器暂停（声音别在后台接着放，帧也别白取）
    if (!show) {
      other.el.querySelector("video")?.pause();
      other.pause?.();
    }
  }
  $<HTMLElement>("#editor").classList.add("hidden");
  host.classList.remove("hidden");
  activePreviews.set(activeId, path);
  return true;
}

/** 切到某个预览：收掉 diff 和 Markdown 预览，重画标签栏 */
function showPreview(path: string) {
  if (!mountPreview(path)) return;
  diffActive.set(activeId, null);
  diffShownId = "";
  diffHost().classList.add("hidden");
  closeMdPreview();
  renderTabs(path);
}

/** 开一个预览标签（同一个文件已经有预览就切过去，不重复解析） */
function openPreview(pv: Preview) {
  const m = ctxPreviews();
  const old = m.get(pv.path);
  if (old) {
    pv.dispose(); // 新做出来的这份不要了
    showPreview(pv.path);
    return;
  }
  m.set(pv.path, pv);
  diffActive.set(activeId, null);
  showPreview(pv.path);
}

/** 移除一个预览（关标签/文件被删）：先摘掉 DOM，再释放资源 */
function removePreview(path: string) {
  const m = ctxPreviews();
  const pv = m.get(path);
  if (!pv) return;
  m.delete(path);
  if (!m.size) previewMaps.delete(activeId);
  if (activePreviews.get(activeId) === path) activePreviews.set(activeId, null);
  pv.el.remove();
  pv.dispose();
}

/** 当前标签的路径：预览优先，其次是编辑器里那个文档 */
function activeTabPath(): string | undefined {
  return activePreviews.get(activeId) ?? editor.current()?.path;
}

/** 标签栏里所有标签（文本 + 预览），顺序和画出来的一致 */
function allTabPaths(): string[] {
  return [...editor.paths(), ...ctxPreviews().keys()];
}

/** 切到某个标签：预览就摆预览，文本就交回 Monaco */
function activateTab(p: string) {
  if (ctxPreviews().has(p)) {
    showPreview(p);
    return;
  }
  activePreviews.set(activeId, null);
  showEditorArea();
  editor.show(p);
}

async function openFile(path: string, line?: number, focus = true) {
  const c = curCtx();
  path = openAs(path); // 同一个文件换个写法又开一次 → 回到已经开着的那份，不再堆一个新标签
  // 预览已经开着这个文件：切过去就行（PDF/视频重新解析一遍很贵）
  if (ctxPreviews().has(path)) {
    showPreview(path);
    return;
  }
  // 同一台机器上的同一个文件（可能开在别的项目里）：挂到当前项目，不用再读一遍盘。
  // 换成另一台机器上的同名路径就是另一个文件，不能挂上来（否则内容会串台）
  const known = editor.docByResource(path, c.host, c.port);
  if (known) {
    editor.show(known.path, focus);
    const shown = editor.current()?.path === known.path;
    if (line && shown) editor.revealLine(line);
    renderTabs(shown ? known.path : undefined);
    return;
  }
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  if (IMAGE_EXT.includes(ext)) {
    await openImageTab(path, ext); // 图片/文档/视频都是「预览标签」，行为跟文本标签一样
    return;
  }
  if (DOC_EXT.includes(ext)) {
    await openDocTab(path, ext);
    return;
  }
  if (VIDEO_EXT.includes(ext)) {
    await openVideoTab(path);
    return;
  }
  // 已知的二进制后缀：按后缀名直接判掉，不读内容、也不问“大文件要不要传过来以前”那个框
  if (BINARY_EXTS.has(ext)) {
    await refuseBinary(path, ext);
    return;
  }
  try {
    // 先问大小再决定传不传：backend 远端也是一条命令里先 wc -c，
    // 超过 maxBytes 只回字节数、不回内容（不会白传一遍）
    setMsg(`正在打开 ${baseName(path)}`);
    let res = await invoke<ReadFile>("read_file", { host: c.host, port: c.port, path, maxBytes: TEXT_SOFT_MAX });
    if (res.truncated) {
      if (res.size > TEXT_HARD_MAX) {
        setMsg(`打开失败：文件 ${fmtSize(res.size)}，超过 ${fmtSize(TEXT_HARD_MAX)} 上限`);
        return;
      }
      // 8MB 以上的文本进了 Monaco 会把界面卡死，只走自绘的虚拟滚动预览：
      // 但先告诉人要传多少，别让人对着一动不动界面等（远端特别重要）
      const ok = await ask(
        "大文件",
        `「<b>${baseName(path)}</b>」有 ${fmtSize(res.size)}，` +
          `${c.host ? "需要从远端传过来" : "需要整份读进内存"}才能显示。<br>` +
          `将以只读预览方式打开（不进编辑器，Ctrl+F 仍可查找）。`,
        [
          { label: "取消", value: "no" },
          { label: "打开", value: "ok", primary: true },
        ]
      );
      if (ok !== "ok") {
        setMsg(`已取消打开 ${baseName(path)}`);
        return;
      }
      setMsg(`正在载入 ${baseName(path)}（${fmtSize(res.size)}）`);
      res = await invoke<ReadFile>("read_file", { host: c.host, port: c.port, path, maxBytes: TEXT_HARD_MAX });
      if (res.truncated) {
        setMsg(`打开失败：文件 ${fmtSize(res.size)}，超过 ${fmtSize(TEXT_HARD_MAX)} 上限`);
        return;
      }
    }
    if (res.binary && !TEXT_EXTS.has(ext)) {
      // 扩展名能认出来的文本（.py/.md/.log…）不问：后缀比嗅探可靠，
      // 否则一个带 NUL 的日志、一段压缩过的正文就会被当成二进制
      // 跟 VS Code 一样先问一句：直接摊开是一屏乱码，保存还会把原文件写坏
      const yes = await ask(
        "无法以文本方式打开",
        `「<b>${baseName(path)}</b>」是二进制文件或使用了不支持的编码。<br>` +
          `强行打开只会显示乱码，保存还会损坏原文件，因此将以只读方式打开。`,
        [
          { label: "取消", value: "no" },
          { label: "仍然打开", value: "ok", primary: true },
        ]
      );
      if (yes !== "ok") {
        setMsg(`已取消打开 ${baseName(path)}`);
        return;
      }
    }
    // 大文件不进 Monaco：一次性摊 20MB 文本（几十万行）会把界面卡死，
    // 直接上虚拟滚动预览（只读，Ctrl+F 照样能搜）
    if (res.huge) {
      await openTextTab(path, res.content, res.size, line);
      return;
    }
    const d = editor.open(path, res.content, res.mtime, c.host, c.port, res.encoding, !!res.huge || !!res.binary, focus);
    if (res.binary) setMsg(`${baseName(path)} 不是文本文件，已以只读方式打开`);
    else if (d.ansi) setMsg(`已去除 ${baseName(path)} 中的 ANSI 颜色码（保存时一并写回）`);
    // 被动打开时可能没切过去（见 editor.show），那就别抢着滚动/高亮标签
    const shown = editor.current()?.path === path;
    if (line && shown) editor.revealLine(line);
    renderTabs(shown ? path : undefined);
    if (!res.huge && !res.binary) $<HTMLSpanElement>("#st-msg").textContent = path;
    void d;
  } catch (e) {
    lastError = `open ${path}: ${e}`;
    setMsg(`打开失败：${e}`);
  }
}

/**
 * 已知的二进制后缀（zip / exe / mp3 / ttf / db…）：不读内容、不走只读预览，直接说清楚。
 * 以前是先把整个文件传下来 / 读进内存，再靠内容嗅探弹“是二进制文件”，
 * 大文件还要先弹一次“要不要传 50MB 开只读预览”——两道框之后才告诉你它根本不能当文本看。
 */
async function refuseBinary(path: string, ext: string) {
  const local = host === null;
  const go = await ask(
    "无法以文本方式打开",
    `「<b>${baseName(path)}</b>」是 .${ext} 二进制文件，不以文本方式预览。` +
      (local ? "<br/>可用系统默认程序打开。" : "<br/>可先在资源管理器里「下载到本机…」，再用本地程序打开。"),
    local
      ? [
          { label: "取消", value: "cancel" },
          { label: "用系统程序打开", value: "open", primary: true },
        ]
      : [{ label: "确定", value: "cancel", primary: true }]
  );
  if (go === "open") openExternal(path);
  else setMsg(`${baseName(path)} 是二进制文件，未以文本方式打开`);
}

/**
 * 图片预览的缩放状态：scale = 显示宽度 / 原始宽度，fit = 刚好铺满预览区时的 scale。
 * Ctrl+滚轮锚在鼠标下的那一点。每个图片标签一份，切走再切回来不会丢。
 */
interface ImgView {
  img: HTMLImageElement;
  bd: HTMLElement;
  sz: HTMLElement;
  nw: number;
  nh: number;
  fit: number;
  scale: number;
  bytes: number; // 磁盘上的字节数（stat 来的）
}

function imgLabel(v: ImgView) {
  v.sz.textContent = `${v.nw} × ${v.nh} · ${fmtSize(v.bytes)} · ${Math.round(v.scale * 100)}%`;
}

/** 缩放到 scale，并让屏幕点 (ax, ay) 下面的那一像素留在原地（点在图像外就锚图像中心） */
function imgZoom(v: ImgView, scale: number, ax: number, ay: number) {
  const s = Math.min(Math.max(scale, v.fit), Math.max(v.fit * 16, 1));
  const r0 = v.img.getBoundingClientRect();
  if (ax < r0.left || ax > r0.right || ay < r0.top || ay > r0.bottom) {
    ax = r0.left + r0.width / 2;
    ay = r0.top + r0.height / 2;
  }
  const u = r0.width ? (ax - r0.left) / r0.width : 0.5;
  const h = r0.height ? (ay - r0.top) / r0.height : 0.5;
  v.scale = s;
  v.img.style.width = `${v.nw * s}px`;
  v.img.style.height = `${v.nh * s}px`;
  const r1 = v.img.getBoundingClientRect(); // 读一次强制回流，拿到缩放后的真实位置
  v.bd.scrollLeft += r1.left + u * r1.width - ax;
  v.bd.scrollTop += r1.top + h * r1.height - ay;
  imgLabel(v);
}

/** 回到「刚好铺满预览区」，也是缩放下限 */
function imgFit(v: ImgView) {
  const s = Math.min(1, (v.bd.clientWidth - 24) / v.nw, (v.bd.clientHeight - 24) / v.nh);
  v.fit = Math.max(s, 0.01);
  v.scale = v.fit;
  v.img.style.width = `${v.nw * v.fit}px`;
  v.img.style.height = `${v.nh * v.fit}px`;
  v.bd.scrollLeft = v.bd.scrollTop = 0;
  imgLabel(v);
}

/** 图片预览标签：自带尺寸/缩放比和 Ctrl+滚轮缩放 */
async function openImageTab(path: string, ext: string) {
  setMsg(`正在载入图片 ${baseName(path)}`);
  let file: BinaryFile;
  try {
    const c = curCtx();
    file = await invoke<BinaryFile>("read_binary", { host: c.host, port: c.port, path });
  } catch (e) {
    setMsg(`图片加载失败：${e}`);
    return;
  }
  const b64 = file.content;
  const mime = ext === "svg" ? "image/svg+xml" : `image/${ext === "jpg" ? "jpeg" : ext}`;
  const box = document.createElement("div");
  box.className = "pv img-view";
  box.innerHTML = `<div class="hd"><span class="tag">图片</span><span class="spacer"></span><span class="sz"></span></div><div class="bd"><div class="wrap"><img alt="" /></div></div>`;
  const img = box.querySelector("img") as HTMLImageElement;
  const view: ImgView = {
    img,
    bd: box.querySelector(".bd") as HTMLElement,
    sz: box.querySelector(".sz") as HTMLElement,
    nw: 0,
    nh: 0,
    fit: 1,
    scale: 1,
    bytes: file.size, // 磁盘上的大小（stat 来的），不拿 base64 长度反算
  };
  const pv: Preview = {
    path,
    kind: "image",
    el: box,
    img: view,
    dispose: () => img.removeAttribute("src"),
  };
  img.onload = () => {
    view.nw = img.naturalWidth;
    view.nh = img.naturalHeight;
    imgFit(view);
  };
  img.src = `data:${mime};base64,${b64}`;
  // Ctrl+滚轮缩放（不带 Ctrl 时照常滚动画布）；锚点交给 imgZoom 判断
  box.addEventListener(
    "wheel",
    (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      imgZoom(view, view.scale * Math.exp(-e.deltaY / 500), e.clientX, e.clientY);
    },
    { passive: false }
  );
  openPreview(pv);
  setMsg(path);
}

// ---------- 视频预览：走 bridge 的 /media 出口按 Range 流式取，不把整个文件读进内存 ----------
// 远端也不先下载：播放器要哪一段，就 ssh 取哪一段（拖进度条只传那一块）
const BRIDGE = "http://127.0.0.1:7317";

function mediaUrl(path: string): string {
  const c = curCtx();
  const q = new URLSearchParams({ path, port: String(c.port) });
  if (c.host) q.set("host", c.host);
  return `${BRIDGE}/media?${q.toString()}`;
}

function fmtSize(n: number): string {
  if (!n) return "";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(sec: number): string {
  if (!Number.isFinite(sec) || sec <= 0) return "";
  const s = Math.round(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(r).padStart(2, "0")}`;
}

/** 播放器里的时间：0 秒也要显示成 0:00（fmtTime 对 0 返回空串，适合当"没有时长"用） */
function fmtClock(sec: number): string {
  const s = Math.max(0, Math.round(Number.isFinite(sec) ? sec : 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h ? `${h}:${String(m).padStart(2, "0")}` : m}:${String(s % 60).padStart(2, "0")}`;
}

async function openVideoTab(path: string) {
  // AVI 走"逐帧 JPEG"播放器：Chromium 根本不认 AVI 容器，也不认 MJPEG
  if (path.split(".").pop()?.toLowerCase() === "avi") return openAviTab(path);
  const c = curCtx();
  const box = document.createElement("div");
  box.className = "pv video-view";
  box.innerHTML = `<div class="hd"><span class="tag">视频</span><span class="spacer"></span><span class="sz"></span></div><div class="bd"></div>`;
  const sz = box.querySelector(".sz") as HTMLElement;
  const bd = box.querySelector(".bd") as HTMLElement;

  const v = document.createElement("video");
  v.controls = true;
  v.preload = "metadata";
  v.autoplay = false;
  v.src = mediaUrl(path);
  let closed = false;
  let size = 0;
  const label = () => {
    sz.textContent = [fmtTime(v.duration), v.videoWidth ? `${v.videoWidth}×${v.videoHeight}` : "", fmtSize(size)]
      .filter(Boolean)
      .join(" · ");
  };

  // 放不了（编码不支持是 WebView2 的锅）：给一条退路，别只留一块黑屏
  const fail = (why: string) => {
    if (closed) return; // 已经关掉了（清 src 也会触发 error，别在那里捣乱）
    const e = document.createElement("div");
    e.className = "err";
    e.textContent = `${why}\n\n${c.host ? "可先下载到本机，再用系统播放器打开。" : "可用系统播放器打开此文件。"}`;
    const btn = document.createElement("button");
    btn.className = "mini";
    btn.textContent = c.host ? "下载到本机…" : "用系统程序打开";
    btn.onclick = () => (c.host ? void downloadEntries([path]) : openExternal(path));
    v.remove();
    bd.replaceChildren(e, btn);
  };
  v.onerror = () => {
    const code = v.error?.code;
    if (closed) return;
    lastError = `video ${path}: code ${code}`;
    fail(code === 4 ? "当前环境不支持该视频的编码格式（仅支持 H.264、VP8、VP9、AV1）。" : "无法播放此视频。");
  };
  v.onloadedmetadata = label;
  bd.appendChild(v);

  const pv: Preview = {
    path,
    kind: "video",
    el: box,
    pause: () => v.pause(),
    dispose: () => {
      closed = true;
      v.pause();
      v.removeAttribute("src");
      v.load(); // 断掉连接：bridge 那边写失败会把 ssh 收掉
    },
  };
  openPreview(pv);
  setMsg(`${path}${c.host ? "（流式播放，不占用本机磁盘）" : ""}`);
  // 大小要问一下后端（远端多一个往返），不阻断播放
  void invoke<number>("file_size", { host: c.host, port: c.port, path })
    .then((n) => {
      size = n;
      label();
    })
    .catch(() => {});
}

// ---------- MJPEG AVI：逐帧 JPEG 播放 ----------
// Chromium 不认 AVI 容器、也不认 MJPEG，但 MJPEG 的每一帧就是一张完整 JPEG。
// 后端按 idx1 索引把需要的几帧字节取回来，前端用 canvas 按 fps 画：能播、能拖、能逐帧，
// 不依赖 ffmpeg；远端也只传正在看的那一段，不会把整个文件拉下来。
interface AviMeta {
  width: number;
  height: number;
  fps: number;
  frames: number;
  codec: string;
  audio: boolean;
}
interface AviBatch {
  b64: string;
  lens: number[];
}

function b64ToBytes(b64: string): Uint8Array<ArrayBuffer> {
  const bin = atob(b64);
  const u8 = new Uint8Array(new ArrayBuffer(bin.length));
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}

/** 放不了的视频：开一个说明标签，给一条退路 */
function openVideoFailTab(path: string, why: string) {
  const c = curCtx();
  const box = document.createElement("div");
  box.className = "pv video-view";
  box.innerHTML = `<div class="hd"><span class="tag">视频</span><span class="spacer"></span><span class="sz"></span></div><div class="bd"></div>`;
  const bd = box.querySelector(".bd") as HTMLElement;
  const e = document.createElement("div");
  e.className = "err";
  e.textContent = `${why}\n\n${c.host ? "可先下载到本机，再用系统播放器打开。" : "可用系统播放器打开此文件。"}`;
  const btn = document.createElement("button");
  btn.className = "mini";
  btn.textContent = c.host ? "下载到本机…" : "用系统程序打开";
  btn.onclick = () => (c.host ? void downloadEntries([path]) : openExternal(path));
  bd.replaceChildren(e, btn);
  openPreview({ path, kind: "video", el: box, dispose: () => {} });
  setMsg(`${baseName(path)}：${why}`);
}

async function openAviTab(path: string) {
  const c = curCtx();
  setMsg(`正在解析 ${baseName(path)}`);
  let meta: AviMeta;
  try {
    meta = await invoke<AviMeta>("avi_meta", { host: c.host, port: c.port, path });
  } catch (e) {
    openVideoFailTab(path, `打开失败：${e}`);
    return;
  }
  if (!/MJPG|JPEG|LJPG/i.test(meta.codec)) {
    openVideoFailTab(path, `此 AVI 使用 ${meta.codec || "未知"} 编码，暂仅支持 MJPEG 编码的 AVI。`);
    return;
  }
  const fps = meta.fps > 0 ? meta.fps : 25;
  const total = meta.frames;
  if (!total) {
    openVideoFailTab(path, "此 AVI 中不含视频帧。");
    return;
  }
  const batch = Math.max(12, Math.min(200, Math.round(fps * 2)));
  const dur = total / fps;

  const box = document.createElement("div");
  box.className = "pv video-view avi-view";
  box.innerHTML =
    `<div class="hd"><span class="tag">MJPEG</span><span class="spacer"></span><span class="sz"></span></div>` +
    `<div class="bd"><canvas></canvas><div class="hint hidden">正在载入</div></div>` +
    `<div class="ctl"><button class="pp" title="播放 / 暂停">▶</button>` +
    `<input class="seek" type="range" min="0" max="${Math.max(0, total - 1)}" value="0" />` +
    `<span class="time"></span></div>`;
  const sz = box.querySelector(".sz") as HTMLElement;
  const bd = box.querySelector(".bd") as HTMLElement;
  const canvas = box.querySelector("canvas") as HTMLCanvasElement;
  const hint = box.querySelector(".hint") as HTMLElement;
  const pp = box.querySelector(".pp") as HTMLButtonElement;
  const seek = box.querySelector(".seek") as HTMLInputElement;
  const timeEl = box.querySelector(".time") as HTMLElement;
  canvas.width = meta.width;
  canvas.height = meta.height;
  const g2 = canvas.getContext("2d")!;
  sz.textContent = [fmtTime(dur), `${meta.width}×${meta.height}`, `${Math.round(fps)} fps`, `${total} 帧`, meta.audio ? "无声音" : ""]
    .filter(Boolean)
    .join(" · ");
  void bd;

  let t = 0; // 当前帧（浮点，按时间推进）
  let playing = false;
  let raf = 0;
  let lastTs = 0;
  let closed = false;
  let fetching = false;
  let fetchedTo = 0; // 已经取到第几帧（不含）
  const cache = new Map<number, ImageBitmap>();

  const showTime = () => {
    timeEl.textContent = `${fmtClock(t / fps)} / ${fmtClock(dur)}`;
  };

  function draw(i: number) {
    const key = Math.max(0, Math.min(total - 1, Math.floor(i)));
    let bmp = cache.get(key);
    // 这一帧还没到就先顶着最近的一帧，别闪黑
    for (let k = key - 1; k >= Math.max(0, key - 6) && !bmp; k--) bmp = cache.get(k);
    if (bmp) g2.drawImage(bmp, 0, 0, canvas.width, canvas.height);
  }

  async function fetchFrom(start: number) {
    if (fetching || closed) return;
    fetching = true;
    if (!cache.has(Math.floor(t))) hint.classList.remove("hidden");
    try {
      const n = Math.min(batch, total - start);
      const r = await invoke<AviBatch>("avi_frames", { host: c.host, port: c.port, path, from: start, count: n });
      const raw = b64ToBytes(r.b64);
      let off = 0;
      for (let i = 0; i < r.lens.length; i++) {
        const len = r.lens[i];
        const bmp = await createImageBitmap(new Blob([raw.subarray(off, off + len)], { type: "image/jpeg" }));
        off += len;
        if (closed) {
          bmp.close();
          return;
        }
        cache.set(start + i, bmp);
      }
      fetchedTo = Math.max(fetchedTo, start + r.lens.length);
      // 离当前帧太远的帧丢掉，内存不会越堆越多
      const now = Math.floor(t);
      for (const [k, v] of [...cache]) {
        if (k < now - batch * 2 || k > now + batch * 4) {
          v.close();
          cache.delete(k);
        }
      }
      draw(t);
      if (cache.has(Math.floor(t))) hint.classList.add("hidden");
    } catch (e) {
      if (!closed) {
        setMsg(`读取帧失败：${e}`);
        pause();
      }
    } finally {
      fetching = false;
    }
  }

  function pause() {
    playing = false;
    pp.textContent = "▶";
    cancelAnimationFrame(raf);
    raf = 0;
  }

  function tick(now: number) {
    if (!playing || closed) return;
    const dt = Math.min(0.25, (now - lastTs) / 1000);
    lastTs = now;
    t = Math.min(total - 1, t + dt * fps);
    draw(t);
    seek.value = String(Math.round(t));
    showTime();
    // 提前半秒取下一批，别到点了才卡一下
    const ahead = Math.floor(t) + Math.ceil(fps * 0.5);
    if (!fetching && ahead >= fetchedTo && fetchedTo < total) void fetchFrom(fetchedTo);
    if (t >= total - 1) {
      pause();
      return;
    }
    raf = requestAnimationFrame(tick);
  }

  function play() {
    if (playing || closed) return;
    if (t >= total - 1) t = 0; // 播完了再按就从头上开始
    playing = true;
    pp.textContent = "⏸";
    lastTs = performance.now();
    if (!cache.has(Math.floor(t))) void fetchFrom(Math.floor(t));
    raf = requestAnimationFrame(tick);
  }

  pp.onclick = () => (playing ? pause() : play());
  seek.oninput = () => {
    t = Number(seek.value);
    const i = Math.floor(t);
    if (!cache.has(i)) {
      // 跳到没取过的地方：把旧帧全放了，从这个位置重新取一批
      for (const v of cache.values()) v.close();
      cache.clear();
      fetchedTo = i;
      void fetchFrom(i);
    } else if (!fetching && i + Math.ceil(fps * 0.5) >= fetchedTo && fetchedTo < total) {
      void fetchFrom(fetchedTo);
    }
    draw(t);
    showTime();
  };

  openPreview({
    path,
    kind: "video",
    el: box,
    pause,
    dispose: () => {
      closed = true;
      pause();
      for (const v of cache.values()) v.close();
      cache.clear();
    },
  });
  showTime();
  void fetchFrom(0); // 先取第一屏，别让人对着黑屏
  setMsg(`${path}（MJPEG 逐帧播放${meta.audio ? "，无声音" : ""}）`);
}

// ---------- 大文件预览：只画看得见的那几十行，几百万行的日志也不卡 ----------
// Monaco 一次性摊 20MB 文本会卡死（模型、分词、minimap 一起来），所以超过 8MB 的只读文件
// 走这个自绘的虚拟滚动视图：行索引只存起始偏移，DOM 里永远只有一屏。
interface TextView {
  el: HTMLElement;
  sc: HTMLElement;
  rows: HTMLElement;
  gut: HTMLElement;
  text: string;
  starts: Uint32Array;
  cols: number;
  mark: number;
  raf: number;
  find: { bar: HTMLElement; input: HTMLInputElement; info: HTMLElement; hits: number[]; at: number; timer: number } | null;
}
let TV_LH = 18; // 行高，虚拟滚动全靠它（跟 CSS 里的 line-height 对齐）

/** 宽字符（中日韩）算两列，避免右边被截掉；制表符按 4 列估 */
function tvWide(c: number): boolean {
  return (
    (c >= 0x1100 && c <= 0x115f) ||
    (c >= 0x2e80 && c <= 0xa4cf) ||
    (c >= 0xac00 && c <= 0xd7a3) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0xfe30 && c <= 0xfe6f) ||
    (c >= 0xff00 && c <= 0xff60) ||
    (c >= 0xffe0 && c <= 0xffe6)
  );
}

/** 扫一遍全文件：记每行起始偏移 + 最宽一行占多少列（横向滚动条宽度靠它稳定） */
function tvIndex(s: string): { starts: Uint32Array; cols: number } {
  const starts: number[] = [0];
  let cols = 0;
  let max = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 10) {
      if (cols > max) max = cols;
      cols = 0;
      starts.push(i + 1);
      continue;
    }
    cols += c === 9 ? 4 : c < 0x1100 ? 1 : tvWide(c) ? 2 : 1;
  }
  if (cols > max) max = cols;
  return { starts: Uint32Array.from(starts), cols: Math.max(40, Math.min(max + 2, 100000)) };
}

function tvLineOf(v: TextView, idx: number): number {
  let lo = 0;
  let hi = v.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (v.starts[mid] <= idx) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function tvLineText(v: TextView, i: number): string {
  const start = v.starts[i];
  const end = i + 1 < v.starts.length ? v.starts[i + 1] - 1 : v.text.length;
  const s = v.text.slice(start, end);
  return s.endsWith("\r") ? s.slice(0, -1) : s; // CRLF 的 \r 不显示
}

/** 只重画可视区：滚动时 DOM 数量恒定，跟文件多大无关 */
function tvPaint(v: TextView) {
  const top = v.sc.scrollTop;
  const first = Math.max(0, Math.floor(top / TV_LH) - 4);
  const count = Math.ceil(v.sc.clientHeight / TV_LH) + 10;
  const last = Math.min(v.starts.length, first + count);
  const pad = String(v.starts.length).length;
  const rows = document.createDocumentFragment();
  const gut = document.createDocumentFragment();
  for (let i = first; i < last; i++) {
    const r = document.createElement("div");
    r.className = "row" + (i === v.mark ? " hit" : "");
    r.textContent = tvLineText(v, i);
    rows.appendChild(r);
    const g = document.createElement("div");
    g.className = "gl" + (i === v.mark ? " hit" : "");
    g.textContent = String(i + 1).padStart(pad, " ");
    gut.appendChild(g);
  }
  v.rows.replaceChildren(rows);
  v.gut.replaceChildren(gut);
  const dy = `${first * TV_LH}px`;
  v.rows.style.transform = `translateY(${dy})`;
  v.gut.style.transform = `translateY(${dy})`;
}

function tvScrollTo(v: TextView, line: number, center = true) {
  const i = Math.min(Math.max(0, line), v.starts.length - 1);
  v.mark = i;
  v.sc.scrollTop = Math.max(0, i * TV_LH - (center ? v.sc.clientHeight / 2 : 0));
  tvPaint(v);
}

function tvSearch(v: TextView) {
  const f = v.find;
  if (!f) return;
  const q = f.input.value;
  f.hits = [];
  f.at = 0;
  if (q) {
    // 转义后当字面量搜（不区分大小写）；命中太多就只留前 5000 处
    const re = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    for (let m; (m = re.exec(v.text)) && f.hits.length < 5000; ) {
      f.hits.push(tvLineOf(v, m.index));
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  if (f.hits.length) tvScrollTo(v, f.hits[0]);
  f.info.textContent = q ? `${f.hits.length ? 1 : 0} / ${f.hits.length}` : "";
}

function tvFindStep(v: TextView, dir: number) {
  const f = v.find;
  if (!f || !f.hits.length) return;
  f.at = (f.at + dir + f.hits.length) % f.hits.length;
  tvScrollTo(v, f.hits[f.at]);
  f.info.textContent = `${f.at + 1} / ${f.hits.length}`;
}

async function openTextTab(path: string, content: string, size: number, line?: number) {
  const text = languageOf(path) === "plaintext" ? stripAnsi(content) : content;
  setMsg(`正在格式化 ${baseName(path)}`);

  const box = document.createElement("div");
  box.className = "pv text-view";
  box.tabIndex = 0;
  box.innerHTML =
    `<div class="hd"><span class="tag">大文件 · 只读预览</span><span class="spacer"></span><span class="sz"></span></div>` +
    `<div class="find hidden"><input placeholder="在当前文件中查找…" spellcheck="false" /><span class="info"></span></div>` +
    `<div class="bd"><div class="gut"><div class="grows"></div></div><div class="sc"><div class="sizer"></div><div class="rows"></div></div></div>`;
  const sz = box.querySelector(".sz") as HTMLElement;
  const sc = box.querySelector(".sc") as HTMLElement;
  const rows = box.querySelector(".rows") as HTMLElement;
  const gut = box.querySelector(".grows") as HTMLElement;
  const sizer = box.querySelector(".sizer") as HTMLElement;

  const v: TextView = { el: box, sc, rows, gut, text, starts: new Uint32Array(0), cols: 0, mark: -1, raf: 0, find: null };
  // 排版这一步是同步的（20MB 扫一遍 ~30ms），先把标签开出来，用户看到的是"已打开"
  openPreview({
    path,
    kind: "text",
    el: box,
    dispose: () => {
      if (v.raf) cancelAnimationFrame(v.raf);
      clearTimeout(v.find?.timer ?? 0);
    },
  });
  await new Promise((r) => requestAnimationFrame(r));
  const { starts, cols } = tvIndex(text);
  v.starts = starts;
  v.cols = cols;
  sizer.style.height = `${starts.length * TV_LH + TV_LH}px`;
  sizer.style.width = `${cols}ch`;
  sz.textContent = `${starts.length.toLocaleString()} 行 · ${fmtSize(size)}`;
  // 行号列按位数撑开：7 位数的行号在 64px 里会被截掉
  (box.querySelector(".gut") as HTMLElement).style.minWidth = `calc(${String(starts.length).length}ch + 18px)`;

  sc.addEventListener("scroll", () => {
    if (v.raf) return;
    v.raf = requestAnimationFrame(() => {
      v.raf = 0;
      tvPaint(v);
    });
  });

  const bar = box.querySelector(".find") as HTMLElement;
  const input = bar.querySelector("input") as HTMLInputElement;
  const info = bar.querySelector(".info") as HTMLElement;
  v.find = { bar, input, info, hits: [], at: 0, timer: 0 };
  const openFind = () => {
    bar.classList.remove("hidden");
    input.focus();
    input.select();
  };
  input.addEventListener("input", () => {
    clearTimeout(v.find!.timer);
    v.find!.timer = window.setTimeout(() => tvSearch(v), 180);
  });
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      bar.classList.add("hidden");
      box.focus();
      return;
    }
    if (e.key !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    if (!v.find!.hits.length) {
      tvSearch(v); // 第一次回车先把结果算出来（已经跳到第一处了）
      return;
    }
    tvFindStep(v, e.shiftKey ? -1 : 1);
  });
  box.addEventListener("keydown", (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      e.stopPropagation();
      openFind();
      return;
    }
    if (e.key === "Escape") {
      e.stopPropagation(); // 文档的 Esc 留给弹框/菜单，这里自己处理
      if (!bar.classList.contains("hidden")) {
        bar.classList.add("hidden");
        box.focus();
        return;
      }
      void closeTab(path); // 和点标签上的 ✕ 一样：真关掉这个预览标签
    }
  });
  box.addEventListener("mousedown", (e) => {
    if ((e.target as HTMLElement).tagName === "INPUT") return;
    box.focus();
  });

  tvPaint(v);
  if (line && line > 1) tvScrollTo(v, line - 1);
  box.focus();
  setMsg(`${path} · ${starts.length.toLocaleString()} 行 · 只读预览（Ctrl+F 查找）`);
}

function b64ToBuffer(b64: string): ArrayBuffer {
  const bin = atob(b64);
  const u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8.buffer;
}

/**
 * Word / PowerPoint / PDF 预览标签。
 * PDF 交给 WebView2 自带的阅读器（不引 pdf.js）；docx/pptx 两个库都是按需 import。
 * 每个标签自己的 blob URL / 渲染器 / 缩放都包在闭包里，关标签时一次性释放。
 */
async function openDocTab(path: string, ext: string) {
  if (ext === "doc" || ext === "ppt") {
    const go = await ask(
      "此格式暂不支持预览",
      `「<b>${baseName(path)}</b>」为旧版 .${ext} 二进制格式，仅 .docx 与 .pptx 支持预览。<br>` +
        `是否用系统程序打开？`,
      [
        { label: "取消", value: "no" },
        { label: "用系统程序打开", value: "ok", primary: true },
      ]
    );
    if (go === "ok") openExternal(path);
    return;
  }
  const c = curCtx();
  const box = document.createElement("div");
  box.className = `pv doc-view ${ext === "docx" ? "word" : ext === "pptx" ? "ppt" : "pdf"}`;
  box.innerHTML = `<div class="hd"><span class="tag">${ext === "pdf" ? "PDF" : ext === "docx" ? "Word" : "PowerPoint"}</span><span class="spacer"></span><span class="sz"></span></div><div class="bd"></div>`;
  const sz = box.querySelector(".sz") as HTMLElement;
  const bd = box.querySelector(".bd") as HTMLElement;

  let pdfUrl: string | null = null; // PDF 的 blob URL，关标签时要 revoke
  let viewer: { destroy(): void } | null = null; // pptx 的渲染器
  let zoomEl: HTMLElement | null = null; // 页面按真实宽度渲染，中栏往往放不下 → 按比例缩
  let naturalW = 0;
  const fit = () => {
    if (!zoomEl) return;
    const avail = (bd.clientWidth ?? 800) - 24;
    if (avail <= 0 || !naturalW) return;
    zoomEl.style.zoom = String(Math.min(1, avail / naturalW));
  };

  openPreview({
    path,
    kind: "doc",
    el: box,
    dispose: () => {
      window.removeEventListener("resize", fit);
      if (pdfUrl) URL.revokeObjectURL(pdfUrl);
      pdfUrl = null;
      viewer?.destroy(); // canvas / echarts 实例都由库自己收
      viewer = null;
      zoomEl = null;
      naturalW = 0;
    },
  });
  setMsg(`正在解析 ${baseName(path)}`);
  try {
    const file = await invoke<BinaryFile>("read_binary", { host: c.host, port: c.port, path });
    const b64 = file.content;
    const buf = b64ToBuffer(b64);
    if (ext === "pdf") {
      // 不引 pdf.js：WebView2 就是 Chromium，自带 PDF 阅读器（缩放/搜索/页码都有）
      pdfUrl = URL.createObjectURL(new Blob([buf], { type: "application/pdf" }));
      const frame = document.createElement("iframe");
      frame.title = baseName(path);
      frame.src = pdfUrl;
      bd.appendChild(frame);
      sz.textContent = fmtSize(file.size);
      // 阅读器万一不可用（旧 WebView2）时还有条退路
      const extBtn = document.createElement("span");
      extBtn.className = "x";
      extBtn.textContent = "用系统程序打开";
      extBtn.onclick = () => openExternal(path);
      sz.before(extBtn);
      setMsg(path);
      return;
    }
    if (ext === "docx") {
      // 两个库都按需 import：不开 office 文件就一行都不加载
      const { renderAsync } = await import("docx-preview");
      await renderAsync(buf, bd, bd, {
        className: "docx",
        inWrapper: true,
        breakPages: true,
        ignoreLastRenderedPageBreak: true,
        renderHeaders: true,
        renderFooters: true,
        renderFootnotes: true,
        useBase64URL: true, // 图片内联成 base64，不留 blob URL，关掉就真没了
      });
      const pages = bd.querySelectorAll("section.docx").length;
      sz.textContent = pages ? `${pages} 页` : "";
      zoomEl = bd.querySelector(".docx-wrapper") as HTMLElement | null;
    } else {
      const { init } = await import("pptx-preview");
      const pv3 = init(bd, { width: 960, height: 540, mode: "list" });
      viewer = pv3; // 关的时候靠它 destroy
      await pv3.preview(buf);
      sz.textContent = `${pv3.slideCount} 张幻灯片`;
      // 库默认把 wrapper 钉成一张幻灯片高、内部滚动；改成不限高，让所有页顺着往下排
      const wrap = bd.querySelector(".pptx-preview-wrapper") as HTMLElement | null;
      if (wrap) {
        wrap.style.height = "auto";
        wrap.style.overflowY = "visible";
      }
      zoomEl = wrap ?? (bd.firstElementChild as HTMLElement | null);
    }
    if (zoomEl) {
      zoomEl.style.zoom = "1";
      naturalW = (zoomEl.firstElementChild as HTMLElement)?.offsetWidth || zoomEl.offsetWidth;
      fit();
      window.addEventListener("resize", fit);
    }
    setMsg(`${baseName(path)} · ${sz.textContent}`);
  } catch (e) {
    lastError = `office ${path}: ${e}`;
    sz.textContent = "预览失败";
    bd.textContent = `${e}`;
    setMsg(`预览失败：${e}`);
  }
}

/** 甩给系统默认程序（Word / WPS / PowerPoint…），NifeCode 自己不占内存 */
function openExternal(path: string) {
  if (host) {
    setMsg("远端文件无法用本机程序打开，请先下载到本机");
    return;
  }
  void invoke("fs_open", { path }).catch((e) => setMsg(`无法用系统程序打开：${e}`));
}

// ---------- 浏览器标签页（内嵌网页） ----------
// 级别上它和「本机 / SSH」项目标签同级：浏览器占一个上下文（kind "web"），
// 切过去时整个主区换成网页，文件标签栏、文件树、终端列都收起来 —— Web 工具不是"某个文件的预览"。
// 实现上是 iframe：和主界面跨源，所以我们读不到页面内容 —— 地址栏记的是
// 「我们最后一次让它加载的 URL」，页面内部的跳转不会同步回来（标签悬停提示里写明了）。
// 只允许 http / https：file:、javascript:、data: 这些一律拒，免得变成绕过权限的壳。

/** 把用户输入补成完整 URL；不是 http/https 就返回 null */
function normalizeUrl(raw: string): URL | null {
  const s = raw.trim();
  if (!s) return null;
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(s) ? s : `http://${s}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return null;
  }
  return u.protocol === "http:" || u.protocol === "https:" ? u : null;
}

/** 本机地址：只有这种才默认开在编辑器里，其余仍交给系统浏览器 */
function isLocalUrl(u: URL): boolean {
  const h = u.hostname.replace(/^\[|\]$/g, "");
  return h === "localhost" || h === "127.0.0.1" || h === "::1" || h === "0.0.0.0";
}

/** 上下文的标签名：host:port（根路径不写），太长时 CSS 会截 */
function webLabel(u: URL): string {
  const port = u.port ? `:${u.port}` : "";
  const path = u.pathname === "/" ? "" : u.pathname;
  return `${u.hostname}${port}${path}`;
}

/** 一个浏览器上下文的看板：地址栏 + iframe。切走时只隐藏，切回来还是原来那一页 */
interface WebView {
  el: HTMLElement; // .web-view：铺满主区
  url: string;
  loaded: boolean; // 第一次切过去才真正发请求；之后切回来只显示，不重新加载
  load: (next: string) => Promise<void>;
  dispose: () => void;
}
const webViews = new Map<string, WebView>();

/** 网页容器：和 #editor / #preview-host 平级，切到浏览器上下文时显示 */
function webHost(): HTMLElement {
  let h = document.getElementById("web-host");
  if (!h) {
    h = document.createElement("div");
    h.id = "web-host";
    h.className = "hidden";
    $<HTMLDivElement>("#main").appendChild(h);
  }
  return h;
}

/** 浏览器上下文没有文件树、没有终端列：整块主区让给它 */
function setWebChrome(on: boolean) {
  const app = $<HTMLDivElement>("#app");
  app.classList.toggle("web-mode", on);
  // 收起侧栏/终端列的那几条 :has() 规则权重比 .web-mode 高，这里直接写内联样式压过去
  app.style.gridTemplateColumns = on ? "1fr" : "";
  if (!on) {
    webHost().classList.add("hidden");
    return;
  }
  webHost().classList.remove("hidden");
  $<HTMLElement>("#editor").classList.add("hidden");
  previewHost().classList.add("hidden");
  diffHost().classList.add("hidden");
}

/** 同一时间只显示一个浏览器上下文；其它的留在 DOM 里（抽出来再插回去 iframe 会重载） */
function mountWebView(view: WebView) {
  for (const el of webHost().querySelectorAll<HTMLElement>(".web-view")) {
    el.classList.toggle("hidden", el !== view.el);
  }
  webHost().classList.remove("hidden");
}

function createWebView(url: string): WebView {
  const el = document.createElement("div");
  el.className = "web-view";
  el.innerHTML =
    `<div class="hd"><span class="tag">浏览器</span>` +
    `<input class="addr" spellcheck="false" autocomplete="off" />` +
    `<button class="mini ghost" data-a="reload">刷新</button>` +
    `<button class="mini ghost" data-a="ext">在系统浏览器中打开</button></div>` +
    `<div class="bd"></div>`;
  const addr = el.querySelector(".addr") as HTMLInputElement;
  const bd = el.querySelector(".bd") as HTMLElement;
  let closed = false;
  const view: WebView = {
    el,
    url,
    loaded: false,
    load: async (next) => {
      const u = normalizeUrl(next);
      if (!u) {
        setMsg("网址无效：仅支持 http 与 https");
        addr.value = view.url;
        return;
      }
      view.url = u.toString();
      addr.value = view.url;
      // 上下文标签名跟着地址走（点到别的端口时标签上也要能看出来）
      const c = contexts.find((x) => x.webView === view);
      if (c) {
        c.label = webLabel(u);
        renderCtxBar();
      }
      // 本机地址先探一下端口：连不上就直接说是「没在监听」，不让用户看 ERR_CONNECTION_REFUSED
      const port = Number(u.port || (u.protocol === "https:" ? 443 : 80));
      const alive = isLocalUrl(u)
        ? await invoke<boolean>("web_probe", { host: u.hostname.replace(/^\[|\]$/g, ""), port }).catch(() => true)
        : true;
      if (closed) return;
      const target = view.url; // 闭包里用本次的地址，别读外面那个会被下一次导航改掉的变量
      // 端口没在监听就不挂 iframe：Chromium 只会给一张 ERR_CONNECTION_REFUSED 的英文错误页，
      // 不如自己说清楚；服务起来后点「刷新」再加载
      if (!alive) {
        const dead = document.createElement("div");
        dead.className = "dead";
        dead.innerHTML =
          `<p>${u.hostname}:${port} 上没有服务在监听。</p>` +
          `<p class="dim">启动服务后点右上角的「刷新」重新加载。</p>`;
        bd.replaceChildren(dead);
        setMsg(`${webLabel(u)}：没有服务在监听`);
        return;
      }
      // 每次都换一个全新的 iframe：保证是真的重新请求，不是从缓存里拿
      const frame = document.createElement("iframe");
      frame.title = webLabel(u);
      frame.src = target;
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.setAttribute("allow", "clipboard-read; clipboard-write; fullscreen");
      frame.onload = () => {
        if (closed) return;
        setMsg(target);
      };
      bd.replaceChildren(frame);
      setMsg(`正在打开 ${webLabel(u)}`);
    },
    dispose: () => {
      closed = true;
      // 清 src 断开 SSE / WebSocket，否则关掉标签后后台还在跑
      bd.querySelector("iframe")?.setAttribute("src", "about:blank");
      bd.replaceChildren();
      el.remove();
    },
  };
  addr.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation(); // 回车交给地址栏，不要冒泡成「确认弹框」
      void view.load(addr.value);
    } else if (e.key === "Escape") {
      addr.value = view.url;
      addr.blur();
    }
  });
  addr.addEventListener("blur", () => (addr.value = view.url));
  addr.value = url;
  (el.querySelector('[data-a="reload"]') as HTMLButtonElement).onclick = () => void view.load(view.url);
  (el.querySelector('[data-a="ext"]') as HTMLButtonElement).onclick = () => {
    void invoke("open_url", { url: view.url }).catch((e) => setMsg(`无法打开链接：${e}`));
  };
  return view;
}

/** 开一个浏览器上下文（和本机 / SSH 标签同级）；同一个网址已经开着就切过去 */
async function openBrowserContext(rawUrl: string) {
  const u = normalizeUrl(rawUrl);
  if (!u) {
    setMsg("网址无效：仅支持 http 与 https");
    return;
  }
  const dup = contexts.find((c) => c.kind === "web" && c.url === u.toString());
  if (dup) {
    switchContext(dup.id);
    return;
  }
  const id = `web:${Date.now().toString(36)}`;
  const view = createWebView(u.toString());
  webViews.set(id, view);
  webHost().appendChild(view.el);
  const ctx: Ctx = {
    id,
    kind: "web",
    label: webLabel(u),
    url: u.toString(),
    host: null,
    port: 22,
    root: null,
    webView: view,
  };
  contexts.push(ctx);
  switchContext(id);
  if (activeId === id && !view.loaded) {
    view.loaded = true;
    await view.load(ctx.url!);
  }
}

/** 菜单入口：问一个网址再开 */
async function openUrlDialog() {
  const last = ls.get("nc.web.last") ?? "";
  const v = await askText("在浏览器中打开网址", "网址", last, "http://127.0.0.1:8080/");
  if (!v) return;
  const u = normalizeUrl(v);
  if (!u) {
    setMsg("网址无效：仅支持 http 与 https");
    return;
  }
  ls.set("nc.web.last", u.toString());
  await openBrowserContext(u.toString());
}

// ---------- Markdown 实时预览 ----------
// 解析/清洗用 monaco 内部自带的 marked + DOMPurify（不额外装依赖），渲染结果里只剩安全标签
const isMarkdown = (path?: string) => !!path && /\.(md|markdown)$/i.test(path);
let mdPreview: { path: string; el: HTMLElement; timer: number; dispose: () => void } | null = null;

function renderMdPreview() {
  const p = mdPreview;
  const d = editor.current();
  if (!p || !d || d.path !== p.path) return;
  const rendered = renderMarkdown(
    { value: d.model.getValue(), isTrusted: false, supportHtml: false },
    {
      // 链接点一下就走和终端/编辑器 Ctrl+点击 同一个入口
      actionHandler: { callback: (href) => void openLink(href), disposables: { add: (d) => d } },
      fillInIncompleteTokens: true, // 正在输入的 ``` / 表格不至于整块跳走
    }
  );
  const top = p.el.scrollTop; // 重排后保住滚动位置，否则每打一个字都弹回顶部
  p.dispose();
  p.dispose = rendered.dispose;
  p.el.replaceChildren(rendered.element);
  p.el.scrollTop = top;
}
/** 当前文档变了/内容变了：预览只跟着它当初打开的那份走，别的文件直接关掉 */
function syncMdPreview() {
  if (!mdPreview) return;
  if (editor.current()?.path !== mdPreview.path) return closeMdPreview();
  clearTimeout(mdPreview.timer);
  mdPreview.timer = window.setTimeout(renderMdPreview, 200); // 打字时别每个按键都重排一遍
}

function toggleMdPreview() {
  if (activePreviews.get(activeId)) return; // 预览标签（PDF/图片…）上没有 Markdown 预览
  if (mdPreview) return closeMdPreview();
  const d = editor.current();
  if (!d) return;
  if (!isMarkdown(d.path)) {
    setMsg("Markdown 预览仅适用于 .md 文件");
    return;
  }
  const el = document.createElement("div");
  el.id = "md-preview";
  $("#main").appendChild(el);
  $("#main").classList.add("md-split");
  mdPreview = { path: d.path, el, timer: 0, dispose: () => {} };
  renderMdPreview();
  renderStatusInfo();
  setMsg("Markdown 预览（Ctrl+Shift+V 关闭）");
}

function closeMdPreview() {
  if (!mdPreview) return;
  clearTimeout(mdPreview.timer);
  mdPreview.dispose();
  mdPreview.el.remove();
  $("#main").classList.remove("md-split");
  mdPreview = null;
  renderStatusInfo();
}

/** 真正写盘，失败会抛（bridge 的 /save 要知道成功与否） */
async function savePathRaw(path: string) {
  const doc = editor.docsFor(path);
  if (!doc) throw new Error("没有打开的文档");
  return saveDoc(doc);
}

/** 按这份文档自己的主机写回去（不信当前标签连的是谁） */
async function saveDoc(doc: Doc) {
  const mtime = await invoke<number>("write_file", {
    host: doc.host,
    port: doc.port,
    path: doc.path,
    content: doc.model.getValue(),
    encoding: doc.encoding,
  });
  editor.markSavedDoc(doc, mtime);
  renderTabs(editor.current()?.path);
  return mtime;
}

async function savePath(path: string) {
  if (!editor.docsFor(path)) return;
  try {
    await savePathRaw(path);
    setMsg(`已保存 ${baseName(path)}`);
  } catch (e) {
    setMsg(`保存失败：${e}`);
  }
}

async function saveCurrent() {
  // 预览标签（PDF/图片/视频…）没有可保存的东西，Ctrl+S 在这里就当不存在
  if (activePreviews.get(activeId)) return;
  const d = editor.current();
  if (!d) return;
  await savePath(d.path);
  renderTabs(d.path);
}

// ---------- 文件树 ----------
function paintIcon(el: HTMLElement, name: string, isDir: boolean, path: string) {
  el.innerHTML = iconSvg(iconFor(name, isDir, expanded.has(path)));
}


// ---------- 资源管理器：右键菜单 + 自动刷新 ----------
type MenuItem = { label: string; run: () => void } | "sep";

let clip: { paths: string[]; host: string | null; port: number; cut: boolean } | null = null;

// 文件树多选：点一下单选，Ctrl 点切换，Shift 点连选一段
const sel = new Set<string>();
let selAnchor = "";
let treeFocus = false; // 最后一次点击落在文件树上（决定 F2/Delete 归谁）

/** 换工作区/上下文时清掉多选（路径已经不是同一套了） */
function clearSel() {
  sel.clear();
  selAnchor = "";
  lastReveal = ""; // 树被清空/换工作区了，下次得重新展开
}

function paintSel() {
  const activeFile = activeTabPath(); // 预览标签也算"当前文件"，文件树要跟着高亮
  for (const n of treeNodes()) {
    n.classList.toggle("active", sel.has(n.dataset.path!));
    n.classList.toggle("current", n.dataset.path === activeFile);
  }
}

/** 文件树的行（只在本面板里找，别扫整个文档） */
function treeNodes(): NodeListOf<HTMLElement> {
  return $("#tree").querySelectorAll<HTMLElement>(".node");
}

/** 右键/操作要用到的那批路径：点在已选中的行上就整批算，否则只算这一行 */
function picked(path: string): string[] {
  return sel.has(path) && sel.size > 1 ? [...sel] : [path];
}

function showMenu(x: number, y: number, items: MenuItem[]) {
  const m = $("#ctxmenu");
  m.innerHTML = "";
  for (const it of items) {
    if (it === "sep") {
      const d = document.createElement("div");
      d.className = "sep";
      m.appendChild(d);
      continue;
    }
    const el = document.createElement("div");
    el.className = "mi";
    el.textContent = it.label;
    el.onmousedown = (ev) => { ev.preventDefault(); ev.stopPropagation(); hideMenu(); it.run(); };
    m.appendChild(el);
  }
  m.classList.remove("hidden");
  m.style.left = "0px";
  m.style.top = "0px";
  const r = m.getBoundingClientRect();
  m.style.left = `${Math.max(4, Math.min(x, window.innerWidth - r.width - 6))}px`;
  m.style.top = `${Math.max(4, Math.min(y, window.innerHeight - r.height - 6))}px`;
}

function hideMenu() {
  $("#brand").classList.remove("open");
  $("#ctxmenu").classList.add("hidden");
}

function parentOf(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  if (i <= 0) return path;
  return path.slice(0, i);
}

/** 上一级目录：/home → /，D:/a → D:/，到顶返回 null */
function parentDir(path: string): string | null {
  const clean = path.replace(/[\/]+$/, "");
  const i = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (i < 0) return null;
  if (i === 0) return "/";
  if (i === 2 && /^[A-Za-z]:$/.test(clean.slice(0, 2))) return `${clean.slice(0, 2)}/`;
  const up = clean.slice(0, i);
  return up === clean ? null : up;
}

function joinPath(dir: string, name: string): string {
  return `${dir.replace(/[\/]+$/, "")}/${name}`;
}

/**
 * 同一条路径的不同写法（反斜杠、`./..`、重复斜杠、小写盘符）统一成一种。
 * 不做文件系统查询（不 stat、不改大小写）：只是为了比“是不是同一个文件”。
 */
function cleanPath(p: string): string {
  const raw = p.replace(/\\/g, "/");
  // UNC（\\server\share）/ 去掉开头多余斜杠前先认出来，别把它当成普通路径
  const head = raw.startsWith("//") && raw[2] !== "/" ? "//" : raw.startsWith("/") ? "/" : "";
  const out: string[] = [];
  for (const seg of raw.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") {
      // 盘符（"D:"）和根（"/"）的上一级还是自己
      if (out.length && !(out.length === 1 && /^[A-Za-z]:$/.test(out[0]))) out.pop();
      continue;
    }
    out.push(seg);
  }
  return (head + out.join("/")).replace(/^([a-z]):/, (_m, d: string) => `${d.toUpperCase()}:`);
}

/**
 * 这个路径对应的已打开标签（同一个文件用不同写法开过就复用那一份）。
 * 只看当前项目：别的项目里的同名文件不归这里管（两台机器上的 /home/u/a.ts 是两个文件）。
 * 本机（Windows）不区分大小写，远端按原样比 —— 远端 linux 上 `a.ts` 和 `A.ts` 是两个文件。
 */
function openAs(path: string): string {
  const key = (p: string) => (host === null ? cleanPath(p).toLowerCase() : cleanPath(p));
  const k = key(path);
  return editor.paths().find((p) => key(p) === k) ?? cleanPath(path);
}

/**
 * 不限当前项目：按「主机 + 路径」找已经开着的那份文档。
 * agent 的 /save、/diff 给的是磁盘路径，文件可能开在另一个项目标签里。
 */
function docAnywhere(path: string): Doc | undefined {
  const k = resourceKey(path, host);
  return editor.allDocs().find((d) => resourceKey(d.path, d.host) === k);
}

/** 资源身份：同一台机器上的同一个路径 = 同一个文件（本机不区分大小写） */
function resourceKey(p: string, h: string | null): string {
  const s = cleanPath(p);
  return `${h ?? ""}|${h === null ? s.toLowerCase() : s}`;
}

async function askText(title: string, label: string, value = "", placeholder = ""): Promise<string | null> {
  const r = await ask(title, `<label>${label}</label><input id="mt-name" value="${value.replace(/"/g, "&quot;")}" placeholder="${placeholder}" />`, [
    { label: "确定", value: "ok", primary: true },
    { label: "取消", value: "no" },
  ]);
  if (r !== "ok") return null;
  const v = ($<HTMLInputElement>("#mt-name")).value.trim();
  return v || null;
}

function treeMenu(e: Entry, paths: string[]): MenuItem[] {
  const dir = e.is_dir ? e.path : parentOf(e.path);
  const multi = paths.length > 1;
  const items: MenuItem[] = [
    { label: "新建文件", run: () => void newEntry(dir, false) },
    { label: "新建文件夹", run: () => void newEntry(dir, true) },
  ];
  // 「本机总能粘」的判断在 pasteItem 里；这里只拼菜单
  items.push(...pasteItem(dir));
  items.push("sep");
  if (multi) items.push({ label: `${paths.length} 项已选择`, run: () => {} });
  else if (!e.is_dir) items.push({ label: "打开", run: () => void openFile(e.path) });
  else items.push(
    { label: "在此打开工作区", run: () => void (host ? openRoot(e.path) : openLocalEntryTab(e.path)) },
    { label: "在文件夹中搜索…", run: () => searchInFolder(e.path) }
  );
  items.push(
    { label: multi ? `复制 ${paths.length} 个路径` : "复制路径", run: () => copyText(paths.join("\n")) },
    ...(multi ? [] : [{ label: "复制相对路径", run: () => copyText(relPath(e.path)) } as MenuItem]),
    "sep",
    { label: multi ? `复制 ${paths.length} 项` : "复制", run: () => setClip(paths, false) },
    { label: multi ? `剪切 ${paths.length} 项` : "剪切", run: () => setClip(paths, true) },
    ...(multi ? [] : [{ label: "重命名", run: () => void renameEntry(e.path) } as MenuItem]),
    { label: multi ? `删除 ${paths.length} 项` : "删除", run: () => void deleteEntry(paths) },
    "sep",
    { label: "在终端中打开", run: () => { showTerm(true); void terms.newTerminal(undefined, dir); } }
  );
  // 浏览器/资源管理器定位只有本机有
  if (!host) {
    items.push({ label: "在资源管理器中显示", run: () => { void invoke("fs_reveal", { path: e.path }).catch((err) => setMsg(`打开失败：${err}`)); } });
    if (!e.is_dir) items.push({ label: "用系统程序打开", run: () => openExternal(e.path) });
  }
  // 下载：只给文件（文件夹先不做整体打包）；多选时把夹在里面的文件夹跳过
  const files = paths.filter((p) => !isDirPath(p));
  if (files.length) {
    const n = files.length;
    items.push({
      label: host
        ? n > 1 ? `下载 ${n} 个文件到本机…` : "下载到本机…"
        : n > 1 ? `另存 ${n} 个文件到…` : "另存一份到…",
      run: () => void downloadEntries(files),
    });
  }
  return items;
}

/** 复制纯文本到系统剪贴板。走 Tauri 的插件：navigator.clipboard 会弹权限框，execCommand 在 WebView2 里被禁 */
async function copyText(text: string) {
  try {
    await writeText(text);
    setMsg("已复制到剪贴板");
  } catch (e) {
    setMsg(`复制失败：${e}`);
  }
}

/** 相对工作区根目录的路径 */
function relPath(p: string): string {
  const r = rootOf(p) ?? root;
  if (!r) return p;
  const norm = (s: string) => s.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  const b = norm(r);
  const q = norm(p);
  if (q === b) return ".";
  return q.startsWith(`${b}/`) ? q.slice(b.length + 1) : q;
}

function setClip(paths: string[], cut: boolean) {
  clip = { paths, host, port, cut };
  // 系统剪贴板也放一份：一是在资源管理器/其它程序里 Ctrl+V 能直接粘这些文件（真文件，不只是路径），
  // 二是顺手清掉剪贴板里上一次的「文件」——pasteInto 优先看系统剪贴板，不清会粘错东西
  if (host === null) void invoke("clip_set_files", { paths }).catch(() => void writeText(paths.join("\n")).catch(() => {}));
  else void writeText(paths.join("\n")).catch(() => {}); // 远端路径没法放进本机剪贴板，只给份文本
  const nm = paths.length > 1 ? `${paths.length} 项` : baseName(paths[0]);
  setMsg(`${cut ? "已剪切" : "已复制"} ${nm}`);
}

/** 这条路径在文件树里是不是文件夹（右键给不给「下载」靠它判断） */
function isDirPath(path: string): boolean {
  return [...treeNodes()].some((n) => n.dataset.path === path && n.dataset.dir === "1");
}

/** 右键菜单里的「粘贴」：本机总能粘（可能来自系统剪贴板），远端得有内部剪贴板
 *
 * 目标目录：选中的是文件夹就用它，选中的是文件就用它所在的目录，什么都没选就工作区根
 */
function pasteTarget(): string | null {
  const one = sel.size === 1 ? [...sel][0] : null;
  if (!one) return root;
  return isDirPath(one) ? one : parentOf(one);
}

/** 右键菜单里的「粘贴」项 */
function pasteItem(dir: string): MenuItem[] {
  if (!clip && host !== null) return []; // 远端没有系统剪贴板可用
  const nm = clip ? (clip.paths.length > 1 ? `${clip.paths.length} 项` : baseName(clip.paths[0])) : "";
  return [{ label: nm ? `粘贴「${nm}」` : "粘贴", run: () => void pasteInto(dir) }];
}

async function newEntry(dir: string, isDir: boolean) {
  const name = await askText(
    isDir ? "新建文件夹" : "新建文件",
    "名称",
    "",
    isDir ? "文件夹名称（如 assets）" : "文件名（如 main.ts）"
  );
  if (!name) return;
  const path = joinPath(dir, name);
  try {
    await invoke("fs_new", { ...connArg(), path, dir: isDir });
    if (isDir) expanded.add(dir);
    fileCache = null; // 文件集合变了，Ctrl+P 的清单作废
    await refreshTree();
    setMsg(`已创建 ${path}`);
    if (!isDir) void openFile(path);
  } catch (err) {
    setMsg(`新建失败：${err}`);
  }
}

async function renameEntry(path: string) {
  const name = await askText("重命名", "新名称", baseName(path));
  if (!name || name === baseName(path)) return;
  try {
    await invoke("fs_rename", { ...connArg(), from: path, to: joinPath(parentOf(path), name) });
    fileCache = null;
    await refreshTree();
    setMsg(`已重命名 ${baseName(path)} → ${name}`);
  } catch (err) {
    setMsg(`重命名失败：${err}`);
  }
}

async function deleteEntry(paths: string[]) {
  const one = paths.length === 1;
  const r = await ask("删除", `确定删除${one ? `「${baseName(paths[0])}」` : `所选的 ${paths.length} 项`}？<br/><span style="color:var(--warn)">远端目录会递归删除，且无法恢复。</span>`, [
    { label: "删除", value: "ok", primary: true },
    { label: "取消", value: "no" },
  ]);
  if (r !== "ok") return;
  let done = 0;
  const gone: string[] = [];
  for (const p of paths) {
    try {
      await invoke("fs_delete", { ...connArg(), path: p });
      sel.delete(p);
      gone.push(p);
      done += 1;
    } catch (err) {
      setMsg(`删除失败：${baseName(p)}（${err}）`);
    }
  }
  closeGone(gone);
  fileCache = null;
  await refreshTree();
  if (done) setMsg(one ? `已删除 ${paths[0]}` : `已删除 ${done} 项`);
}

// 上次下载到哪儿（弹框默认值），存 localStorage：下回不用重新输一遍
const DL_DIR_KEY = "nc.dl.dir";

function lastDlDir(): string {
  return ls.get(DL_DIR_KEY) || "";
}

/** 右键「下载到本机」：远端文件经 ssh 落到本机，本地文件就是复制一份
 *
 * 选位置用**系统自己的文件管理器**（可以点、也可以直接输路径）：
 * 单个文件 = 另存为对话框（带文件名，同名会问是否覆盖）；多选 = 选文件夹，重名自动补 .cp
 */
async function downloadEntries(paths: string[]) {
  const remote = host !== null;
  const last = lastDlDir() || (await invoke<string | null>("download_dir").catch(() => null)) || "";
  const one = paths.length === 1;
  let to: string | null = null;
  try {
    if (one) {
      to = await saveDialog({
        title: remote ? "下载到本机" : "另存一份",
        defaultPath: last ? joinPath(last, baseName(paths[0])) : baseName(paths[0]),
      });
    } else {
      const dir = await pickDialog({
        title: `把 ${paths.length} 个文件下载到…`,
        directory: true,
        multiple: false,
        defaultPath: last || undefined,
      });
      to = Array.isArray(dir) ? dir[0] : dir;
    }
  } catch (e) {
    setMsg(`无法打开文件选择器：${e}`);
    return;
  }
  if (!to) return;
  // 记住的是文件夹：下次另存时直接落在这里
  if (!one) ls.set(DL_DIR_KEY, to);
  else {
    const parent = parentOf(to.replace(/\\/g, "/"));
    if (parent) ls.set(DL_DIR_KEY, parent);
  }

  setMsg(remote ? `正在下载 ${paths.length} 个文件` : `正在复制 ${paths.length} 个文件`);
  const saved: string[] = [];
  const failed: string[] = [];
  for (const p of paths) {
    // 单个文件 → to 是完整路径（另存为）；多个 → to 是文件夹（重名自动改名）
    try {
      saved.push(await invoke<string>("fs_download", { ...connArg(), path: p, to }));
    } catch (err) {
      failed.push(`${baseName(p)}：${err}`);
    }
  }
  const verb = remote ? "下载" : "复制";
  if (!saved.length) {
    setMsg(`${verb}失败：${failed.join("；")}`);
    return;
  }
  const where = saved.length === 1 ? saved[0] : `${to}（${saved.length} 个）`;
  setMsg(`已${verb}到 ${where}${failed.length ? `；${failed.length} 项失败：${failed.join("；")}` : ""}`);
}

async function pasteInto(dir: string) {
  // Windows 资源管理器里 Ctrl+C 的文件在系统剪贴板里（CF_HDROP），优先用它：
  // 内部复制会把路径写成文本、抹掉旧的 CF_HDROP，两边不会打架
  const ext = await invoke<string[]>("clip_files").catch(() => [] as string[]);
  if (ext.length) {
    if (host !== null) { setMsg("从系统复制的文件仅能粘贴到本机工作区"); return; }
    clip = { paths: ext, host: null, port, cut: false };
  }
  if (!clip) { setMsg("剪贴板中没有文件"); return; }
  // 剪贴板带着来源连接：本地标签里复制的文件不应该被粘到远端目录去
  if (clip.host !== host) { setMsg("剪贴板中的文件来自其他连接，请切回对应标签页后再粘贴"); return; }
  const { cut, host: host_, port: port_ } = clip;
  const cmd = cut ? "fs_rename" : "fs_copy";
  const key = (p: string) => (host_ === null ? cleanPath(p).toLowerCase() : cleanPath(p));
  // 剪切到原目录是空操作；复制到原目录则要换个名字（.env → .env.cp），不能盖掉自己
  const from = clip.paths.filter((p) => !(cut && key(parentOf(p)) === key(dir)));
  if (!from.length) {
    setMsg("目标位置与原位置相同");
    return;
  }

  // 目标名被占了就补 .cp / .cp2 / .cp3 …：同目录复制、或目标目录里已有同名文件都不会再撞，也不覆盖
  const names = from.map(baseName);
  const picked: (string | null)[] = names.map(() => null);
  const free = async (paths: string[]) =>
    (await invoke<number[]>("stat_files", { host: host_, port: port_, paths }).catch(() => paths.map(() => 0))).map((t) => !t);
  for (let round = 1; picked.some((x) => x === null) && round < 100; round++) {
    const cand = picked.map((v, i) => v ?? (round === 1 ? names[i] : `${names[i]}.cp${round > 2 ? round - 1 : ""}`));
    const ok = await free(cand.map((n) => joinPath(dir, n)));
    cand.forEach((n, i) => {
      if (picked[i] === null && ok[i]) picked[i] = n;
    });
  }

  let done = 0;
  const renamed: string[] = [];
  for (let i = 0; i < from.length; i++) {
    const p = from[i];
    const name = picked[i];
    if (!name) continue; // 兜底：连着 99 个重名就放弃这一项
    try {
      await invoke(cmd, { host: host_, port: port_, from: p, to: joinPath(dir, name) });
      done += 1;
      if (name !== baseName(p)) renamed.push(`${baseName(p)} → ${name}`);
    } catch (err) {
      setMsg(`粘贴失败：${baseName(p)}（${err}）`);
    }
  }
  if (!done) return;
  setMsg(`${cut ? "已移动" : "已复制"} ${done} 项到 ${dir}${renamed.length ? `（重名项已改名为：${renamed.join("、")}）` : ""}`);
  if (cut) clip = null;
  fileCache = null;
  await refreshTree();
}

let treeGen = 0;

/**
 * 文件树的目录缓存。
 * 以前：每个展开的目录各一次 `read_dir`，而它们在同一条 ssh 通道上串行排队
 * —— 13 个目录 × 237ms ≈ 3 秒，而且这期间别的操作都得等。
 * 现在：一次 `read_dirs` 把“根目录 + 所有已展开目录”的内容和自己的 mtime 一起拿回来，
 * 渲染是纯函数，不再碰 IO；轮询也按目录比 mtime，只重读真的变了的那个。
 */
let dirCache = new Map<string, DirListing>();
let dirCacheOwner = "";
let treePolling = false; // 上一轮还没回来就跳过这一轮（跟本地 1.5s 不一样，远端别堆

/** 树里要显示的目录：根 + 已展开的（限 80 个，别让“全展开”变成一次巨大请求） */
function treeDirs(): string[] {
  const roots = ctxRoots().map((r) => r.path);
  if (!roots.length) {
    dirCache.clear();
    return [];
  }
  if (dirCacheOwner !== activeId) {
    dirCache.clear();
    dirCacheOwner = activeId;
  }
  const inRoot = (p: string) => roots.some((r) => p === r || p.startsWith(`${r.replace(/[\\/]+$/, "")}/`));
  return [...new Set([...roots, ...[...expanded].filter(inRoot)])].slice(0, 80);
}

/** `force` 是真：全部重读；是路径数组：只重读这些（缺的目录总会补上） */
async function refreshTree(force: string[] | true = true) {
  const dirs = treeDirs();
  if (!dirs.length) return;
  const gen = ++treeGen;
  const need = force === true ? dirs : dirs.filter((d) => force.includes(d) || !dirCache.has(d));
  if (need.length) {
    try {
      const got = await invoke<DirListing[] | DirListing>("read_dirs", { ...connArg(), paths: need });
      for (const d of Array.isArray(got) ? got : [got]) dirCache.set(d.path, d);
    } catch (e) {
      if (!dirCache.size) {
        setMsg(`读取目录失败：${e}`);
        return;
      }
    }
  }
  if (gen !== treeGen) return; // 期间又发起了一次刷新，这次的结果丢掉
  paintTree();
}

/** 从缓存画整棵树（不碰 IO），刷新和轮询共用 */
function paintTree() {
  const roots = ctxRoots();
  if (!roots.length) return;
  // 先画到离线节点上，画完再整体换掉 #tree：两次刷新撞在一起也不会重复显示
  const box = document.createElement("div");
  if (roots.length === 1) {
    // 单根：和以前一样，根下的内容直接铺在顶层（VS Code 也这样）
    renderTree(roots[0].path, box, 0);
  } else {
    // 多根：每个根一行标题（folders[].name 优先），下面缩一级铺它的内容 —— 和 VS Code 一样
    for (const r of roots) {
      const head = document.createElement("div");
      head.className = "node root";
      head.dataset.path = r.path;
      head.dataset.dir = "1";
      head.style.paddingLeft = "0.8em";
      const ico = document.createElement("span");
      ico.className = "ico";
      paintIcon(ico, rootName(r), true, r.path);
      const name = document.createElement("span");
      name.className = "name";
      name.textContent = rootName(r);
      head.append(ico, name);
      bindTip(head, name, () => r.path);
      head.oncontextmenu = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        sel.clear();
        sel.add(r.path);
        selAnchor = r.path;
        paintSel();
        const items: MenuItem[] = roots.length > 1 ? [{ label: "从工作区移除", run: () => void removeRootFromWorkspace(r.path) }, "sep"] : [];
        items.push(...treeMenu({ name: rootName(r), path: r.path, is_dir: true }, picked(r.path)));
        showMenu(ev.clientX, ev.clientY, items);
      };
      head.onclick = async () => {
        treeFocus = true;
        if (expanded.has(r.path)) {
          expanded.delete(r.path);
          paintTree();
        } else {
          expanded.add(r.path);
          await refreshTree([r.path]);
        }
        paintIcon(ico, rootName(r), true, r.path);
      };
      box.appendChild(head);
      if (expanded.has(r.path)) {
        const sub = document.createElement("div");
        box.appendChild(sub);
        renderTree(r.path, sub, 1);
      }
    }
  }
  $("#tree").replaceChildren(...box.children);
  paintSel(); // 重建行以后把多选高亮补回来
  paintGit();
}

/** 轮询：一次 stat_files 拿所有目录的 mtime，按目录比，只重读变了的那些（本地 1.5s / 远端 5s） */
async function pollTree() {
  const dirs = treeDirs();
  if (!dirs.length || treePolling) return;
  treePolling = true;
  try {
    const mtimes = await invoke<number[]>("stat_files", { ...connArg(), paths: dirs });
    const changed = dirs.filter((d, i) => {
      const c = dirCache.get(d);
      return c ? (mtimes[i] ?? 0) !== c.mtime : false;
    });
    if (!changed.length) return;
    const got = await invoke<DirListing[] | DirListing>("read_dirs", { ...connArg(), paths: changed });
    for (const d of Array.isArray(got) ? got : [got]) dirCache.set(d.path, d);
    if (!$("#tree").classList.contains("hidden")) paintTree();
  } catch {
    // 断线 / 目录被删：下一轮再说，不弹框
  } finally {
    treePolling = false;
  }
}

async function revealInTree(path?: string) {
  const b0 = path ? rootOf(path) : null;
  if (!path || !b0 || path === lastReveal) return;
  if ($("#tree").classList.contains("hidden")) return; // 左侧不是资源管理器，别在后台白跑 ssh
  const base = b0.replace(/[\\/]+$/, "");
  const norm = path.replace(/\\/g, "/");
  if (!norm.startsWith(`${base}/`)) return; // 不在当前工作区里（比如从别的工作区恢复的标签）
  lastReveal = path;
  let grew = false;
  let dir = base;
  // 去掉文件名，剩下的每一级都要展开
  for (const d of norm.slice(base.length + 1).split("/").slice(0, -1)) {
    dir = joinPath(dir, d);
    if (!expanded.has(dir)) {
      expanded.add(dir);
      grew = true;
    }
  }
  if (grew) await refreshTree();
  paintSel(); // refreshTree 里已经画过，没重画也要把 .current 补上
  const row = [...treeNodes()].find((n) => n.dataset.path === path);
  row?.scrollIntoView({ block: "nearest" });
}

/**
 * files.exclude：VS Code 那套 glob（`**` 跨目录、`*` 不跨）→ 正则，只看工作区相对路径。
 * 只在文件树里隐藏，git 面板/搜索照旧（VS Code 那边是 search.exclude 管搜索）。
 */
function globToRe(pat: string): RegExp {
  let out = "";
  for (let i = 0; i < pat.length; i++) {
    const ch = pat[i];
    if (ch === "*") {
      if (pat[i + 1] === "*") {
        i++;
        if (pat[i + 1] === "/") {
          i++;
          out += "(?:.*/)?"; // `**/x` 连根上的 x 也算
        } else out += ".*";
      } else out += "[^/]*";
    } else if (ch === "?") out += "[^/]";
    else out += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^/?${out}$`);
}

let excludeCache: { key: string; re: RegExp[] } = { key: "", re: [] };

function excluded(path: string): boolean {
  const pats = curCtx().ws?.filesExclude;
  if (!pats?.length) return false;
  const key = pats.join("\u0000");
  if (excludeCache.key !== key) excludeCache = { key, re: pats.map(globToRe) };
  // 多根工作区：相对路径按它自己那个根算
  const base = rootOf(path) ?? root;
  if (!base) return false;
  const rel = path.startsWith(`${base}/`) ? path.slice(base.length + 1) : path;
  const re = excludeCache.re;
  if (re.some((r) => r.test(rel))) return true;
  // 父目录被排除掉，里面的文件也不该出来（Ctrl+P 的清单是平的，路径上没有“目录行”）
  const parts = rel.split("/");
  for (let i = 1; i < parts.length; i++) if (re.some((r) => r.test(parts.slice(0, i).join("/")))) return true;
  return false;
}

/** 批量版：给 Ctrl+P 的文件清单用 */
function excludedList(paths: string[]): string[] {
  return curCtx().ws?.filesExclude?.length ? paths.filter((p) => !excluded(p)) : paths;
}

/** 从缓存画一层目录（纯渲染，不碰 IO）；已展开的子目录递归画 */
function renderTree(dir: string, container: HTMLElement, depth: number) {
  const entries = dirCache.get(dir)?.entries ?? [];
  const wrap = document.createElement("div");
  const subs: [string, HTMLElement][] = []; // 已展开的子目录，画完本级再递归（全在内存里）
  for (const e of entries) {
    if (excluded(e.path)) continue; // files.exclude
    const row = document.createElement("div");
    row.className = "node";
    row.dataset.path = e.path;
    if (e.is_dir) row.dataset.dir = "1"; // 粘贴要用：判断投中的是文件夹还是文件
    // 用 em：跟着 --ui 缩放（12.5px 时正好 8px + 每层 12px）
    row.style.paddingLeft = `${0.64 + depth * 0.96}em`;
    const ico = document.createElement("span");
    ico.className = "ico";
    paintIcon(ico, e.name, e.is_dir, e.path);
    const name = document.createElement("span");
    name.className = "name";
    name.textContent = e.name;
    row.append(ico, name);
    wrap.appendChild(row);

    bindTip(row, name, () => {
      const label = GIT_LABEL[gitMarks.get(e.path) ?? ""];
      return label ? `${label} · ${e.path}` : e.path;
    });

    const select = (ev: MouseEvent) => {
      treeFocus = true;
      const all = [...treeNodes()];
      if (ev.shiftKey && selAnchor) {
        const a = all.findIndex((r) => r.dataset.path === selAnchor);
        const b = all.indexOf(row);
        sel.clear();
        for (let i = Math.min(a, b), hi = Math.max(a, b); a >= 0 && i <= hi; i++) sel.add(all[i].dataset.path!);
      } else if (ev.ctrlKey || ev.metaKey) {
        if (sel.has(e.path)) sel.delete(e.path);
        else sel.add(e.path);
        selAnchor = e.path;
      } else {
        sel.clear();
        sel.add(e.path);
        selAnchor = e.path;
      }
      paintSel();
    };

    row.oncontextmenu = (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      if (!sel.has(e.path)) {
        sel.clear();
        sel.add(e.path);
        selAnchor = e.path;
        paintSel();
      }
      showMenu(ev.clientX, ev.clientY, treeMenu(e, picked(e.path)));
    };

    if (e.is_dir) {
      row.onclick = async (ev) => {
        select(ev);
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return; // 多选时不展开/打开
        if (expanded.has(e.path)) {
          expanded.delete(e.path);
          paintTree();
        } else {
          expanded.add(e.path);
          await refreshTree([e.path]); // 只读这一层，别的目录用缓存
        }
      };
      // 刷新后恢复展开状态
      if (expanded.has(e.path)) {
        const sub = document.createElement("div");
        row.after(sub);
        subs.push([e.path, sub]);
      }
    } else {
      row.onclick = (ev) => {
        select(ev);
        if (ev.ctrlKey || ev.metaKey || ev.shiftKey) return; // 多选时不打开文件
        void openFile(e.path);
      };
    }
  }
  container.appendChild(wrap);
  // 兄弟目录递归画（纯内存操作，不再一次目录一趟 ssh）
  for (const [p, box] of subs) renderTree(p, box, depth + 1);
}

/** 同一个项目只让一个窗口开：别的窗口已经开着就把它顶到前面，本窗口不重复开 */
async function claimRoot(next?: string): Promise<boolean> {
  const r = next ?? root;
  if (!r) {
    void invoke("window_claim_root", { id: WIN, host, root: "", check: false }).catch(() => {});
    return true;
  }
  const other = await invoke<string | null>("window_claim_root", { id: WIN, host, root: r, check: true }).catch(() => null);
  return !other;
}

// ---------- 本机 / 远端分路：打开文件夹、打开文件都先想清楚这是哪边的东西 ----------
/** 本机连接（host = null）：本机选择器、本机操作都用它，别拿当前 SSH 标签的连接去凑 */
const LOCAL_CONN = { host: null as string | null, port: 22 };

/** 本机选择器的起点：当前标签是 SSH 时不能把远端路径塞进本机选择器 */
function localStart(p?: string | null): string | undefined {
  return curCtx().kind === "local" ? (p ?? root ?? undefined) : undefined;
}

/** 本机路径比较：Windows 不区分大小写，比之前先去掉尾斜杠 */
function sameLocal(a: string, b: string): boolean {
  return cleanPath(a).replace(/\/+$/, "").toLowerCase() === cleanPath(b).replace(/\/+$/, "").toLowerCase();
}

/** 这个标签里有没有这个东西（根目录，或者它是由哪个 .code-workspace 开的） */
function ctxHasPath(c: Ctx, path: string): boolean {
  if (c.ws?.file && sameLocal(c.ws.file, path)) return true;
  return ctxRoots(c).some((r) => sameLocal(r.path, path));
}

/** 本机路径落在哪个本机标签的根里（嵌套根取最长匹配）；一个都不是就 null */
function localCtxOf(path: string): Ctx | null {
  const q = cleanPath(path).toLowerCase();
  let best: Ctx | null = null;
  let len = -1;
  for (const c of contexts) {
    if (c.kind !== "local") continue;
    for (const r of ctxRoots(c)) {
      const b = cleanPath(r.path).replace(/\/+$/, "").toLowerCase();
      if ((q === b || q.startsWith(`${b}/`)) && b.length > len) {
        best = c;
        len = b.length;
      }
    }
  }
  return best;
}

/** 本机操作该站到哪个标签：当前已经是本机就用它，否则找本机标签，一个都没有就开一个 */
function localTargetCtx(): Ctx {
  const cur = curCtx();
  if (cur.kind === "local") return cur;
  const c = contexts.find((x) => x.kind === "local") ?? newLocalContext();
  if (c.id !== activeId) switchContext(c.id);
  return c;
}

/**
 * 打开本机的文件夹 / .code-workspace：已经在某个标签里就切过去；否则当前标签还空着就用它，
 * 当前标签是 SSH、或者已经装着别的文件夹时另开一个标签 —— 绝不把现在这个标签换掉。
 */
async function openLocalEntryTab(path: string) {
  path = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const dup = contexts.find((c) => c.kind === "local" && ctxHasPath(c, path));
  if (dup) {
    if (dup.id !== activeId) switchContext(dup.id);
    setMsg(`「${dup.label}」已打开`);
    return;
  }
  const cur = curCtx();
  if (cur.kind !== "local" || ctxRoots(cur).length) {
    // 别的窗口已经开着这个项目就别再开一个空标签（check 会把那个窗口顶到前面）
    // 本机路径的登记用 host: null，不能拿当前这个 SSH 标签的 host 去凑
    if (!isWsFile(path)) {
      const other = await invoke<string | null>("window_claim_root", { id: WIN, host: null, root: path, check: true }).catch(() => null);
      if (other) {
        setMsg("该工作区已在另一个窗口打开，已切换到该窗口");
        return;
      }
    }
    switchContext(newLocalContext().id);
  }
  await openRoot(path);
}

/** 打开一个本机文件：它属于哪个本机标签就在那儿开（不另开标签），都不属于就沿用当前本机标签 */
async function openLocalFile(path: string, line?: number, focus = true) {
  const c = localCtxOf(path) ?? localTargetCtx();
  if (c.id !== activeId) switchContext(c.id);
  await openFile(path, line, focus);
}

/**
 * 资源管理器右键「用 NifeCode 打开」、命令行带进来的路径：文件夹 → 开成（新的）标签；
 * 文件 → 开在它所属的标签里，哪个标签都不属于就先给它所在目录开一个标签。
 */
async function openFromShell(path: string, opts: { isDir?: boolean; line?: number } = {}) {
  path = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (opts.isDir) {
    await openLocalEntryTab(path);
    return;
  }
  const owner = localCtxOf(path);
  if (owner) {
    if (owner.id !== activeId) switchContext(owner.id);
    await openFile(path, opts.line);
    return;
  }
  await openLocalEntryTab(parentOf(path));
  await openFile(path, opts.line);
}

async function openRoot(path: string, ws?: CtxWs) {
  // 统一成正斜杠：右键菜单/命令行/手输都可能给反斜杠，混着会导致树里路径和标签路径对不上
  path = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (isWsFile(path)) { await openWorkspaceFile(path); return; }
  // 同一个文件夹已经开在本窗口的另一个标签里：切过去，别再开一份
  // （两份缓冲各改各的，保存时互相覆盖，看起来就像“改了又变回去”）
  const self = curCtx();
  const dup = contexts.find((x) => x.id !== self.id && x.host === self.host && ctxRoots(x).some((r) => r.path === path));
  if (dup) {
    switchContext(dup.id);
    if (ws) {
      // 同一个文件夹被工作区文件点到：把工作区配置盖到已经开着的那个标签上
      dup.ws = ws;
      applyCtxSettings(dup);
    }
    setMsg(`此文件夹已在「${dup.label}」标签页中打开`);
    return;
  }
  if (!(await claimRoot(path))) {
    setMsg("该工作区已在另一个窗口打开，已切换到该窗口");
    return;
  }
  const c = curCtx();
  const label = ws?.label ?? (c.kind === "local" ? baseName(path) : c.label);
  await applyRoots(c, [{ path }], label, ws);
}

/**
 * 把一套根目录挂到一个标签上：普通打开文件夹 = 一个根，.code-workspace = 多个根。
 * 多根也是一个标签（和 VS Code 一样：标签就是工作区，根在资源管理器里分节）。
 */
async function applyRoots(c: Ctx, roots: RootEntry[], label: string, ws?: CtxWs, keepTree = false) {
  root = roots[0].path; // 主根：git / 搜索 / 终端 / 快速打开默认用它
  c.roots = roots;
  c.ws = ws;
  if (c.root !== roots[0].path) c.treeOpen = undefined; // 换了工作区，旧的展开记录作废
  c.root = roots[0].path;
  c.gitRel = ""; // 源代码管理回到新工作区的根（旧仓库相对路径已无效）
  if (label && c.label !== label) c.label = label;
  saveCtxs();
  renderCtxBar();
  if (!keepTree) {
    expanded.clear();
    for (const p of c.treeOpen ?? []) expanded.add(p); // 重连回来 / 换文件夹后恢复展开状态
  }
  for (const r of roots) expanded.add(r.path); // 每个根默认展开（VS Code 也是全展开）
  clearSel();
  $("#tree").innerHTML = "";
  await refreshTree();
  // 终端 cwd 跟随工作区（cwd 是回调，不用重建），首次打开顺手起一个；
  // 但终端栏是收着的就别自己弹出来（连 SSH 时也会走到这里）
  if (terms.count() === 0 && !$("#term-col").classList.contains("collapsed")) void terms.newTerminal();
  applyCtxSettings();
  setMsg(roots.length > 1 ? `${label}：${roots.length} 个文件夹` : roots[0].path);
  void loadGit();
}

/** 文件 → 打开本机文件夹…（当前标签已经有工作区就新开一个标签，和 ＋ 一样） */
async function openFolderDialog() {
  const dir = await pickFolder(localStart(), LOCAL_CONN, { title: "打开本机文件夹" });
  if (!dir) return;
  await openLocalEntryTab(dir); // 在面板里点到了 .code-workspace 也走同一条路
}

/** 文件 → 打开本机文件…（VS Code 的 Ctrl+O）；选到 .code-workspace 就当工作区开 */
async function openFileDialog() {
  const p = await pickFolder(localStart(), LOCAL_CONN, { pick: "file", okText: "打开", title: "打开本机文件" });
  if (!p) return;
  if (isWsFile(p)) await openLocalEntryTab(p);
  else await openLocalFile(p);
}

/** 文件 → 打开本机工作区文件… */
async function openWorkspaceDialog() {
  const p = await pickFolder(localStart(), LOCAL_CONN, { pick: "ws", title: "打开本机工作区文件" });
  if (p) await openLocalEntryTab(p);
}

/** 文件 → 打开远端文件夹…（当前这个 SSH 连接上的目录） */
async function openRemoteFolderDialog() {
  const c = curCtx();
  if (c.kind !== "ssh") return void openFolderDialog();
  const dir = await pickFolder(root ?? undefined, { host: c.host, port: c.port }, { title: `打开远端文件夹（${c.label}）` });
  if (!dir) return;
  await openRoot(dir);
}

/** 文件 → 打开远端文件…（当前这个 SSH 连接上的文件） */
async function openRemoteFileDialog() {
  const c = curCtx();
  if (c.kind !== "ssh") return void openFileDialog();
  const p = await pickFolder(root ?? undefined, { host: c.host, port: c.port }, { pick: "file", okText: "打开", title: `打开远端文件（${c.label}）` });
  if (!p) return;
  if (isWsFile(p)) await openRoot(p);
  else await openFile(p);
}

/** 文件 → 将文件夹添加到工作区…（VS Code 的 Add Folder to Workspace） */
async function addFolderToWorkspace() {
  if (!ctxRoots().length) return void openFolderDialog(); // 还没工作区：先当一个普通文件夹打开
  const dir = await pickFolder(root ?? undefined, connArg(), { okText: "添加到工作区", title: "将文件夹添加到工作区" });
  if (!dir) return;
  if (isWsFile(dir)) return void openRoot(dir);
  const c = curCtx();
  if (ctxRoots(c).some((r) => r.path === dir)) {
    setMsg("此文件夹已在当前工作区中");
    return;
  }
  // 普通文件夹加第二个根 = 变成（未命名）工作区，和 VS Code 一样；本来就是工作区的保留原配置
  await applyRoots(c, [...ctxRoots(c), { path: dir }], c.label, c.ws ?? {}, true);
  setMsg(`已添加文件夹：${dir}（此标签页现为工作区）`);
}

/** 一个路径相对另一个目录的写法（写工作区文件时用，跨盘/不在下面就直接给绝对路径） */
function relTo(base: string, p: string): string {
  const norm = (s: string) => s.replace(/[\\/]+/g, "/").replace(/\/$/, "");
  const b = norm(base);
  const q = norm(p);
  if (q === b) return ".";
  return q.startsWith(`${b}/`) ? q.slice(b.length + 1) : q;
}

/**
 * 把当前标签写成 VS Code 的 .code-workspace（name / folders / settings 里我们认识的那几项）。
 * 文件已存在就先读出来合并：不认识的键（extensions、别的 settings）原样留着。
 */
async function saveWorkspace(file?: string) {
  const c = curCtx();
  const roots = ctxRoots(c);
  if (!roots.length) {
    setMsg("当前未打开文件夹");
    return;
  }
  const target = file ?? c.ws?.file;
  if (!target) return saveWorkspaceAs();
  // 先读旧内容（不存在就当空的）
  let obj: Record<string, unknown> = {};
  try {
    const res = await invoke<ReadFile>("read_file", { host: c.host, port: c.port, path: target });
    obj = parseJsonc(res.content) as Record<string, unknown>;
  } catch { /* 新文件 */ }
  const dir = parentOf(target);
  obj.name = c.label;
  obj.folders = roots.map((r) => ({ path: relTo(dir, r.path), ...(r.name ? { name: r.name } : {}) }));
  const ws = c.ws ?? {};
  const set = (obj.settings as Record<string, unknown>) ?? {};
  if (ws.minimap !== undefined) set["editor.minimap.enabled"] = ws.minimap;
  if (ws.wordWrap !== undefined) set["editor.wordWrap"] = ws.wordWrap ? "on" : "off";
  if (ws.unicodeHighlight !== undefined) set["editor.unicodeHighlight.ambiguousCharacters"] = ws.unicodeHighlight;
  if (ws.filesExclude?.length) {
    const ex = { ...((set["files.exclude"] as Record<string, unknown>) ?? {}) };
    for (const p of ws.filesExclude) ex[p] = true;
    set["files.exclude"] = ex;
  }
  if (Object.keys(set).length) obj.settings = set;
  try {
    await invoke("write_file", {
      host: c.host,
      port: c.port,
      path: target,
      content: `${JSON.stringify(obj, null, 2)}\n`,
      encoding: "utf-8",
    });
  } catch (e) {
    setMsg(`保存工作区失败：${String(e).slice(0, 140)}`);
    return;
  }
  c.ws = { ...ws, file: target }; // 从现在起这个标签跟这份文件绑定
  saveCtxs();
  renderCtxBar();
  fileCache = null;
  setMsg(`已保存工作区：${target}`);
}

/** 文件 → 将工作区另存为…（选目录 + 文件名，默认叫 标签名.code-workspace） */
async function saveWorkspaceAs() {
  const c = curCtx();
  if (!ctxRoots(c).length) {
    setMsg("当前未打开文件夹");
    return;
  }
  const dir = await pickFolder(root ?? undefined, connArg(), { okText: "保存到这里", title: "将工作区另存为（选择保存位置）" });
  if (!dir) return;
  const name = await askText("将工作区另存为", "文件名", `${c.label || "workspace"}.code-workspace`);
  if (!name) return;
  const fileName = isWsFile(name) ? name : `${name}.code-workspace`;
  await saveWorkspace(joinPath(dir, fileName));
}

/** 从工作区移除一个文件夹（右键根节点）；只剩一个时退化成普通文件夹 */
async function removeRootFromWorkspace(p: string) {
  const c = curCtx();
  const rest = ctxRoots(c).filter((r) => r.path !== p);
  if (!rest.length) {
    closeFolder();
    return;
  }
  await applyRoots(c, rest, c.label, c.ws ?? {}, true);
  setMsg(`已从工作区移除：${p}`);
}

/** 文件 → 关闭文件夹：清空这个标签的根（窗口和已打开的文件都保留，脏文件不会被丢） */
function closeFolder() {
  const c = curCtx();
  if (!ctxRoots(c).length) {
    setMsg("当前未打开文件夹");
    return;
  }
  root = null;
  c.root = null;
  c.roots = undefined;
  c.ws = undefined;
  c.gitRel = "";
  c.treeOpen = undefined;
  if (c.kind === "local") c.label = "本机";
  expanded.clear();
  clearSel();
  $("#tree").innerHTML = "";
  dirCache.clear();
  saveCtxs();
  renderCtxBar();
  renderGit(null);
  applyCtxSettings();
  setMsg("已关闭文件夹");
}

/**
 * 关掉某个标签里的文件夹（标签本身留着）。最后一个本机标签的 ✕ 走这条：
 * 本机标签不能删，否则窗口就会只剩 SSH / 浏览器，没地方开本地文件。
 */
function closeFolderOf(c: Ctx) {
  if (c.id === activeId) {
    closeFolder();
    return;
  }
  c.root = null;
  c.roots = undefined;
  c.ws = undefined;
  c.gitRel = "";
  c.treeOpen = undefined;
  if (c.kind === "local") c.label = "本机";
  saveCtxs();
  renderCtxBar();
}

async function saveAll() {
  // 一份缓冲可能同时挂在两个项目里，只能存一次（按资源去重）
  const docs = editor.dirtyDocs();
  if (!docs.length) {
    setMsg("没有要保存的文件");
    return;
  }
  let bad = 0;
  for (const d of docs) {
    try {
      await saveDoc(d);
    } catch {
      bad++;
    }
  }
  renderTabs(editor.current()?.path);
  setMsg(bad ? `已保存 ${docs.length - bad} 个文件，${bad} 个失败` : `已保存 ${docs.length} 个文件`);
}

/** VS Code 的工作区文件（.code-workspace） */
function isWsFile(p: string): boolean {
  return /\.code-workspace$/i.test(p);
}

/** 工作区文件是 JSONC（允许注释、尾逗号）：先按原文 parse，不行就剔注释再试 */
function parseJsonc(text: string): Record<string, unknown> {
  const raw = text.replace(/^\uFEFF/, "");
  try {
    return JSON.parse(raw);
  } catch { /* 走下面那趟 */ }
  let out = "";
  let str = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (str) {
      out += ch;
      if (ch === "\\") out += raw[++i] ?? "";
      else if (ch === '"') str = false;
    } else if (ch === '"') {
      str = true;
      out += ch;
    } else if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n";
    } else if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++;
    } else if (ch === "}" || ch === "]") {
      out = out.replace(/,\s*$/, ""); // 尾逗号：只在结构符这里脱（字符串里的 ",}" 不碰）
      out += ch;
    } else {
      out += ch;
    }
  }
  return JSON.parse(out);
}

/**
 * 打开 .code-workspace：folders 有几个就开几个标签（VS Code 是 multi-root 单窗口，
 * 这里一个根一个标签），settings 里只认 minimap / wordWrap / unicodeHighlight / files.exclude。
 */
async function openWorkspaceFile(file: string) {
  const c0 = curCtx();
  let ws: { name?: string; folders?: { path?: string; name?: string }[]; settings?: Record<string, unknown> };
  try {
    const res = await invoke<ReadFile>("read_file", { host: c0.host, port: c0.port, path: file });
    ws = parseJsonc(res.content) as typeof ws;
  } catch (e) {
    setMsg(`工作区文件读取失败：${String(e).slice(0, 120)}`);
    return;
  }
  const dir = parentOf(file);
  const list: { path: string; name?: string }[] = [];
  let skipped = 0;
  for (const f of ws.folders ?? []) {
    // VS Code 本地文件夹写 path；写成 file:// URI 的也能认，其它协议（vscode-remote://）暂不支持，但不默默吞掉
    const uri = (f as { uri?: string } | undefined)?.uri;
    const p = f?.path ?? (typeof uri === "string" && uri.startsWith("file://") ? decodeURIComponent(uri.slice(7)).replace(/^\/([A-Za-z]:)/, "$1") : undefined);
    if (!p) {
      skipped++;
      continue;
    }
    list.push({ path: /^[A-Za-z]:[\\/]|^\//.test(p) ? cleanPath(p) : joinPath(dir, p), name: f.name });
  }
  if (!list.length) {
    setMsg(skipped ? "该工作区文件仅包含 uri 形式的 folders（远端工作区），暂不支持" : "该工作区文件未包含任何 folders");
    return;
  }
  const raw = (ws.settings ?? {}) as Record<string, unknown>;
  const wrap = raw["editor.wordWrap"];
  // files.exclude 是个 { glob: boolean }：true = 隐藏，false = 显式不隐
  const ex = raw["files.exclude"];
  const st: CtxWs = {
    file,
    minimap: typeof raw["editor.minimap.enabled"] === "boolean" ? (raw["editor.minimap.enabled"] as boolean) : undefined,
    wordWrap: typeof wrap === "string" ? wrap !== "off" : undefined,
    unicodeHighlight:
      typeof raw["editor.unicodeHighlight.ambiguousCharacters"] === "boolean"
        ? (raw["editor.unicodeHighlight.ambiguousCharacters"] as boolean)
        : undefined,
    filesExclude:
      ex && typeof ex === "object" ? Object.entries(ex as Record<string, unknown>).filter(([, v]) => v === true).map(([k]) => k) : undefined,
  };
  // 标签就是工作区：多根也是同一个标签（和 VS Code 一样），名字用工作区的 name
  const label = (ws.name ?? "").trim() || baseName(file).replace(/\.code-workspace$/i, "");
  const key = (rs: RootEntry[]) => rs.map((r) => r.path).sort().join("\u0000");
  const same = contexts.find((x) => x.host === c0.host && key(ctxRoots(x)) === key(list));
  if (same) {
    switchContext(same.id);
    same.ws = st;
    same.label = label;
    applyCtxSettings(same);
    renderCtxBar();
    setMsg(`工作区「${label}」已打开`);
    return;
  }
  // 当前标签还是空的就用它；已经在用就用它自己的东西，不抢（否则等于把人家正在改的项目换掉）
  let c = curCtx();
  if (ctxRoots(c).length) {
    c = newLocalContext();
    switchContext(c.id);
  }
  if (!(await claimRoot(list[0].path))) {
    setMsg("该工作区已在另一个窗口打开，已切换到该窗口");
    return;
  }
  await applyRoots(c, list, label, st);
  setMsg(`工作区「${label}」：${list.length} 个文件夹${skipped ? `（已跳过 ${skipped} 个 uri 文件夹）` : ""}`);
}

// ---------- 终端 ----------
// ---------- 终端类型（PowerShell / cmd / WSL / Git Bash）----------
interface ShellInfo { id: string; name: string; exe: string; args: string[] }
const SHELL_KEY = "term-shell";
let preferredShell = ls.get(SHELL_KEY) ?? "";
let shellList: ShellInfo[] = [];

async function loadShells() {
  shellList = await invoke<ShellInfo[]>("shells").catch(() => []);
  return shellList;
}

function currentShellName(): string {
  const s = shellList.find((x) => x.id === preferredShell) ?? shellList[0];
  return s?.name ?? "终端";
}

// 终端跟着上下文走：本机 1、本机 2、每个 SSH 各有一套页和终端，切换标签就换一整套
interface TermSet { host: TerminalHost; wrap: HTMLElement }
const termSets = new Map<string, TermSet>();
let terms!: TerminalHost;

/** 当前上下文的终端组，第一次用到的时候才建 */
function termSet(): TermSet {
  const c = curCtx();
  const got = termSets.get(c.id);
  if (got) return got;
  const wrap = document.createElement("div");
  wrap.className = "term-set";
  wrap.innerHTML = `<div class="term-tabs"></div><div class="terms"></div>`;
  $("#term-host").appendChild(wrap);
  // 回调按"这套终端属于哪个上下文"取信息，切走以后也不会串到别的项目
  const self = () => contexts.find((x) => x.id === c.id) ?? c;
  const host = new TerminalHost(
    wrap.querySelector<HTMLElement>(".terms")!,
    wrap.querySelector<HTMLElement>(".term-tabs")!,
    () => self().root ?? undefined,
    () => (self().host ? { target: self().host!, port: self().port } : null),
    () => {
      const sh = shellList.find((x) => x.id === preferredShell) ?? shellList[0];
      return sh ? { id: sh.id, name: sh.name } : null;
    },
    (text) => void openLink(text),
  );
  const set = { host, wrap };
  // 新开的项目/SSH 标签里的终端也要用当前字号（以前只给声明的那些 termSets 推过字号，
  // 后来新建的这套一直停在构造时的默认 13px）
  host.setFontSize(fontSize);
  termSets.set(c.id, set);
  return set;
}

/** 切上下文时把终端也换过去（隐藏的那几套不销毁，切回来还在） */
function bindTermSet() {
  const id = curCtx().id;
  const set = termSet();
  for (const [k, v] of termSets) v.wrap.style.display = k === id ? "" : "none";
  terms = set.host;
  // 刚显示出来时 xterm 还拿着隐藏时算出的 0 尺寸，重排一次
  requestAnimationFrame(() => { terms.relayoutAll(); terms.fitAll(); });
}

/** 关掉某个上下文：它的终端和 PTY 一起走 */
function dropTermSet(id: string) {
  const set = termSets.get(id);
  if (!set) return;
  set.host.dispose();
  set.wrap.remove();
  termSets.delete(id);
}

function showTerm(on: boolean) {
  $("#term-col").classList.toggle("collapsed", !on);
  // 收起以后只剩状态栏这个入口能点回来，所以它得一直显示并反映当前状态
  $("#st-term").classList.toggle("off", !on);
  if (on) requestAnimationFrame(() => terms.fitAll());
}

function toggleTerm() {
  showTerm($("#term-col").classList.contains("collapsed"));
}

// ---------- SSH ----------
interface SshProfile {
  id: string;
  name: string;
  target: string;
  port: number;
  key?: string;
  pw?: boolean; // 密码存在 Windows 凭据管理器里，这里只记一个标记
}

function sshProfiles(): SshProfile[] {
  try { return JSON.parse(ls.get("ssh-profiles") ?? "[]"); } catch { return []; }
}

function saveProfiles(list: SshProfile[]) {
  ls.set("ssh-profiles", JSON.stringify(list));
}

function renderSsh() {
  const list = $("#ssh-list");
  list.innerHTML = "";
  const profiles = sshProfiles();
  if (profiles.length === 0) {
    list.innerHTML = `<div class="sr-count">暂无保存的连接，点击右上角 ＋ 新建</div>`;
    return;
  }
  for (const p of profiles) {
    const row = document.createElement("div");
    row.className = "ssh-row" + (host === p.target && port === p.port ? " active" : "");
    const nm = document.createElement("span");
    nm.className = "nm";
    nm.textContent = p.name;
    const tg = document.createElement("span");
    tg.className = "tg";
    tg.textContent = `${p.pw ? "🔑 " : ""}${p.target}:${p.port}`;
    tg.title = tg.textContent;
    const ops = document.createElement("span");
    ops.className = "ops";
    const edit = document.createElement("span");
    edit.textContent = "✎";
    edit.title = "编辑";
    edit.onclick = (e) => { e.stopPropagation(); void editProfile(p); };
    const del = document.createElement("span");
    del.textContent = "✕";
    del.title = "删除";
    del.onclick = async (e) => {
      e.stopPropagation();
      const r = await ask("删除连接", `确定删除「${p.name}」？`, [
        { label: "删除", value: "yes", primary: true },
        { label: "取消", value: "no" },
      ]);
      if (r === "yes") {
        await invoke("ssh_forget_password", { target: p.target, port: p.port }).catch(() => {});
        saveProfiles(sshProfiles().filter((x) => x.id !== p.id));
        renderSsh();
      }
    };
    ops.append(edit, del);
    row.append(nm, tg, ops);
    row.onclick = () => void connectProfile(p);
    list.appendChild(row);
  }
}

async function editProfile(existing?: SshProfile) {
  const r = await ask(
    existing ? "编辑连接" : "新建连接",
    `<label>名称</label><input id="pf-name" value="${(existing?.name ?? "").replace(/"/g, "&quot;")}" placeholder="GPU 服务器" />
     <label>主机（user@host 或 ~/.ssh/config 中的别名）</label><input id="pf-target" value="${(existing?.target ?? "").replace(/"/g, "&quot;")}" placeholder="root@10.0.0.5" />
     <label>端口</label><input id="pf-port" value="${existing?.port ?? 22}" />
     <label>私钥路径（可选，留空则使用 ~/.ssh/config 或 ssh-agent）</label><input id="pf-key" value="${(existing?.key ?? "").replace(/"/g, "&quot;")}" placeholder="C:/Users/me/.ssh/id_gpu" />
     <label>密码（${existing?.pw ? "已保存，留空则保持不变" : "可选，保存到 Windows 凭据管理器"}）</label><input id="pf-pass" type="password" value="" placeholder="••••••" />
     <div style="margin-top:12px;font-size:11.5px;line-height:1.6;color:var(--fg-faint)">
       密码保存在 Windows 凭据管理器中（受 DPAPI 保护，仅当前 Windows 用户可读取），不会写入配置文件。
       文件读写、终端与端口转发会通过 askpass 自动填入密码。
     </div>`,
    [{ label: existing ? "保存" : "保存并连接", value: "ok", primary: true }, { label: "取消", value: "cancel" }]
  );
  if (r !== "ok") return;
  const name = $<HTMLInputElement>("#modal #pf-name").value.trim();
  const target = $<HTMLInputElement>("#modal #pf-target").value.trim();
  const portNum = parseInt($<HTMLInputElement>("#modal #pf-port").value || "22", 10);
  const key = $<HTMLInputElement>("#modal #pf-key").value.trim();
  const pass = $<HTMLInputElement>("#modal #pf-pass").value;
  if (!name || !target) { setMsg("名称和主机为必填项"); return; }
  const finalPort = portNum || 22;
  let hasPw = existing?.pw ?? false;
  if (pass) {
    try {
      await invoke("ssh_save_password", { target, port: finalPort, password: pass });
      hasPw = true;
    } catch (e) {
      await ask("保存密码失败", String(e), [{ label: "确定", value: "ok", primary: true }]);
      return;
    }
  }
  const profile: SshProfile = {
    id: existing?.id ?? `p${Date.now()}`,
    name,
    target,
    port: finalPort,
    key: key || undefined,
    pw: hasPw,
  };
  const list = sshProfiles();
  const i = list.findIndex((x) => x.id === profile.id);
  if (i >= 0) list[i] = profile; else list.push(profile);
  saveProfiles(list);
  renderSsh();
  await connectProfile(profile);
}

let connecting = false;

async function connectProfile(p: SshProfile, retried = false) {
  if (connecting) return; // 连按两下不会连两次
  connecting = true;
  try {
    // 先把标签插进去（"连接中…"），别让用户点完看不到任何反应
    const prev = curCtx();
    prev.root = root;
    prev.host = host;
    prev.port = port;

    const cid = `ssh:${p.id}`;
    let c = contexts.find((x) => x.id === cid);
    const wasOffline = c?.online === false; // 从上次会话恢复的标签：连不上要留着
    if (!c) {
      c = { id: cid, kind: "ssh", label: p.name, host: p.target, port: p.port, root: null };
      contexts.push(c);
    } else {
      c.label = p.name;
      c.host = p.target;
      c.port = p.port;
    }
    if (!c.wantRoot && c.root && c.root !== c.wantRoot) c.wantRoot = c.root;
    activeId = cid;
    applyActive();
    bindTermSet(); // 连上就直接用这台机器的终端，不用再手点一下标签
    renderCtxBar();
    setConnLabel("连接中");
    renderSsh();
    $("#tree").innerHTML = "";
    expanded.clear();
    clearSel();
    setMsg(`正在连接 ${p.name}（${p.target}）`);
    try {
      await invoke("ssh_set_identity", { target: p.target, port: p.port, key: p.key ?? null });
      // 前端兜个底：即使后端出意外，20 秒后也不再等
      const home = await Promise.race([
        invoke<string>("ssh_home", { target: p.target, port: p.port }),
        new Promise<string>((_, rej) => setTimeout(() => rej("连接超时（20 秒）"), 20000)),
      ]);
      c.online = true;
      c.root = c.wantRoot || home;
      c.wantRoot = undefined;
      applyActive();
      renderCtxBar();
      setConnLabel();
      renderSsh();
      await openRoot(c.root!);
      // 连上就别把人留在 SSH 菜单页了，直接看文件树
      document.querySelector<HTMLButtonElement>('#activity button[data-act="explorer"]')?.click();
      setMsg(`已连接 ${p.name}（${c.root}）`);
    } catch (e) {
      // 连不上就把这个空标签收回，别再留个死标签（上次会话恢复出来的除外，用户下次还能再点）
      if (wasOffline) c.online = false;
      else contexts.splice(contexts.indexOf(c), 1);
      activeId = prev.id;
      applyActive();
      if (!wasOffline) dropTermSet(c.id);
      bindTermSet();
      renderCtxBar();
      setConnLabel();
      renderSsh();
      if (root) void refreshTree();
      void invoke("ssh_set_identity", { target: p.target, port: p.port, key: null }).catch(() => {});
      setMsg(`连接 ${p.name} 失败`);
      const msg = String(e);
      // 同一个 IP 不同端口 = 可能是另一台机器：known_hosts 里那条记录对不上，ssh 会直接拒连。
      // 让用户一键删掉 host:port 这一条再试，别去手动编辑 known_hosts
      if (!retried && /host key verification failed|IDENTIFICATION HAS CHANGED|Host key for .* has changed/i.test(msg)) {
        const fix = await ask(
          "主机密钥不匹配",
          `本机 known_hosts 中 <b>${p.target}:${p.port}</b> 记录的密钥与当前主机不一致（同一 IP 更换端口或重装系统都会出现）。<br>` +
            `是否删除该记录并重新连接？仅删除这一条，其他主机不受影响。`,
          [
            { label: "取消", value: "no" },
            { label: "删除并重连", value: "ok", primary: true },
          ]
        );
        if (fix === "ok") {
          try {
            await invoke("ssh_forget_host", { target: p.target, port: p.port });
          } catch (err) {
            setMsg(`清理失败：${err}`);
            return; // finally 里会放开 connecting
          }
          connecting = false; // 让下面的重连能进去
          setMsg("已删除旧的主机密钥记录，正在重新连接");
          await connectProfile(p, true);
          return;
        }
      }
      await ask("连接失败", `${p.target}:${p.port}

${msg}`, [{ label: "确定", value: "ok", primary: true }]);
    }
  } finally {
    connecting = false;
  }
}

function disconnect() {
  const c = curCtx();
  if (c.kind === "ssh") {
    void closeContext(c.id);
    return;
  }
  for (const x of [...contexts]) if (x.kind === "ssh") void closeContext(x.id);
}

// ---------- 源代码管理（git） ----------
interface GitFile { path: string; status: string }
interface GitInfo { repo: boolean; branch: string; files: GitFile[] }

function absJoin(rootDir: string, rel: string) {
  return `${rootDir.replace(/[\/]+$/, "")}/${rel.replace(/^[\/]+/, "")}`;
}

let lastGitJson = "";
// 资源管理器给文件名上色用的同一份 git 状态：绝对路径 → 单个状态字母
const gitMarks = new Map<string, string>();

const GIT_LABEL: Record<string, string> = {
  U: "未跟踪",
  A: "新增",
  M: "已修改",
  D: "已删除",
  R: "重命名",
  C: "有冲突",
  T: "类型变更",
};

/** 本机 libgit2 给单个字母，SSH 给 porcelain 的 XY：统一成一个字母，未暂存的改动优先（和 VS Code 一致） */
function gitLetter(status: string): string {
  if (status === "??") return "U";
  if (status.length < 2) return status;
  const [x, y] = [status[0], status[1]];
  // porcelain 里冲突是 DD/AU/UD/UA/DU/AA/UU 这几个组合
  if (x === "U" || y === "U" || (x === "A" && y === "A") || (x === "D" && y === "D")) return "C";
  if (y !== " ") return y;
  return x.trim() ? x : "";
}

/** 把 git 状态刷到文件树的行上（树是整棵重建的，重建后要补一遍） */
function paintGit() {
  for (const n of treeNodes()) {
    const code = gitMarks.get(n.dataset.path ?? "");
    if (code) n.dataset.git = code;
    else delete n.dataset.git;
  }
}

/** 源代码管理当前盯着的仓库目录（工作区根 或 根下面的某个子文件夹） */
function gitCwd(): string | null {
  if (!root) return null;
  const rel = curCtx().gitRel ?? "";
  return rel ? absJoin(root, rel) : root;
}

// 扫描结果缓存：每个「上下文+根目录」只扫一次，别让 4 秒轮询反复扫盘
const repoCache = new Map<string, string[]>();

/** 找出工作区里所有 git 仓库（含根目录本身），返回相对工作区根的路径，"" = 根目录 */
async function findRepos(base: string): Promise<string[]> {
  const key = `${host ?? ""}:${port}:${base}`;
  const hit = repoCache.get(key);
  if (hit) return hit;
  // 以前是前端递归 read_dir：每个目录一次 IPC，远端一次 ssh 往返（300 个目录在 237ms RTT 上要几分钟）。
  // 现在本地在 Rust 里进程内遍历，远端一条 find 就回来了。
  const out = await invoke<string[]>("find_repos", { host, port, root: base, depth: 3 }).catch(() => [] as string[]);
  repoCache.set(key, out);
  return out;
}

/** 把扫描到的仓库填进下拉框；选中的那个存进 ctx，重开还在 */
async function fillRepoPicker(): Promise<string[]> {
  const sel = $<HTMLSelectElement>("#scm-repo");
  const base = root;
  if (!base) { sel.innerHTML = ""; return []; }
  const repos = await findRepos(base);
  const want = curCtx().gitRel ?? "";
  // 之前选的仓库没了（文件夹被删/换了工作区）就退回根目录
  if (want && !repos.includes(want)) {
    curCtx().gitRel = ""; // 之前选的仓库没了，退回根目录，顺便把记录也改掉
    saveCtxs();
  }
  const sig = repos.join("|") + `##${base}`;
  if (sel.dataset.sig === sig) return repos; // 列表没变，不重建（否则轮询会关掉用户展开的下拉）
  sel.dataset.sig = sig;
  sel.innerHTML = "";
  for (const r of repos) {
    const o = document.createElement("option");
    o.value = r;
    o.textContent = r || `（工作区根目录）${base.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? ""}`;
    sel.appendChild(o);
  }
  if (repos.length === 0) {
    const o = document.createElement("option");
    o.value = "";
    o.textContent = "（未找到 Git 仓库）";
    sel.appendChild(o);
  }
  sel.value = repos.includes(want) ? want : repos[0] ?? "";
  if (sel.value !== (curCtx().gitRel ?? "")) curCtx().gitRel = sel.value;
  return repos;
}

function renderGit(info: GitInfo | null) {
  // 签名里带项目 id：两个仓库的 JSON 碰巧一样时（同分支、同相对路径）也不能拿上一个项目的画面充数
  const json = `${activeId}##${JSON.stringify(info)}`;
  if (json === lastGitJson) return; // 数据没变就别重建列表（4s 轮询会打断点击）
  lastGitJson = json;
  // 资源管理器也用这份数据：文件名按状态上色
  gitMarks.clear();
  const cwd = gitCwd();
  if (info?.repo && cwd) for (const f of info.files) gitMarks.set(absJoin(cwd, f.path), gitLetter(f.status));
  paintGit();
  const branch = $<HTMLSpanElement>("#scm-branch");
  const list = $("#scm-list");
  list.innerHTML = "";
  if (!info) { branch.textContent = "—"; return; }
  if (!info.repo) { branch.textContent = "当前文件夹不是 Git 仓库"; return; }
  branch.textContent = `⎇ ${info.branch || "(空仓库)"} · ${info.files.length} 个变更`;
  const base = cwd ?? root!;
  // 和 VS Code 一样分两块：进了暂存区的放上面，还没暂存的（含未跟踪）放下面
  const staged = info.files.filter((f) => f.status[0] !== " " && f.status[0] !== "?");
  const changes = info.files.filter((f) => f.status[1] !== " " || f.status[0] === "?");
  if (staged.length) {
    list.append(
      scmSec("已暂存的更改", staged.length, [
        { label: "↺", title: "全部还原（恢复到上次提交）", fn: () => void revertGit(staged) },
        { label: "−", title: "全部取消暂存", fn: () => void gitOp("git_unstage", staged.map((f) => f.path)) },
      ]),
    );
    for (const f of staged) list.append(scmRow(f, "staged", base));
  }
  if (changes.length) {
    list.append(
      scmSec("更改", changes.length, [
        { label: "↩", title: "全部放弃未暂存的改动", fn: () => void discardGit(changes) },
        { label: "＋", title: "全部暂存", fn: () => void gitOp("git_stage", changes.map((f) => f.path)) },
      ]),
    );
    for (const f of changes) list.append(scmRow(f, "changes", base));
  }
  if (!info.files.length) {
    const empty = document.createElement("div");
    empty.className = "scm-empty";
    empty.textContent = "没有变更";
    list.append(empty);
  }
}

/** 一排小按钮：鼠标移到这一行/这一块才亮 */
function scmAct(label: string, title: string, fn: () => void) {
  const el = document.createElement("span");
  el.className = "act";
  el.textContent = label;
  el.title = title;
  el.onclick = (e) => {
    e.stopPropagation();
    fn();
  };
  return el;
}

/** 一块变更的标题行：标题 + 数量 + 整块操作 */
function scmSec(title: string, count: number, acts: { label: string; title: string; fn: () => void }[]) {
  const head = document.createElement("div");
  head.className = "scm-sec";
  const text = document.createElement("span");
  text.className = "cnt";
  text.textContent = `${title}（${count}）`;
  head.append(text);
  for (const a of acts) head.append(scmAct(a.label, a.title, a.fn));
  return head;
}

/** 一行变更：状态码、文件名、右边淡色的目录；悬停才显出操作按钮 */
function scmRow(f: GitFile, kind: "staged" | "changes", cwd: string) {
  const row = document.createElement("div");
  row.className = "scm-row";
  const code = gitLetter(f.status);
  const st = document.createElement("span");
  st.className = `st ${code}`;
  st.textContent = code;
  st.title = GIT_LABEL[code] ?? f.status;
  const name = document.createElement("span");
  name.className = "name";
  name.textContent = baseName(f.path);
  const dirEl = document.createElement("span");
  dirEl.className = "dir";
  dirEl.textContent = f.path.slice(0, f.path.length - baseName(f.path).length);
  dirEl.title = f.path;
  row.append(st, name, dirEl, scmAct("⇄", "和上次提交对比", () => void openGitDiff(f.path)));
  const open = () => (code === "D" ? void openGitDiff(f.path) : void openFile(absJoin(cwd, f.path)));
  if (kind === "staged") {
    row.append(scmAct("↺", "还原这个文件（退回上次提交）", () => void revertGit([f])));
    row.append(scmAct("−", "取消暂存", () => void gitOp("git_unstage", [f.path])));
  } else {
    row.append(scmAct("＋", "暂存这个文件", () => void gitOp("git_stage", [f.path])));
    // 暂存不影响工作区，两种操作各管一半：放弃只丢还没暂存的那部分
    row.append(scmAct("↩", "放弃未暂存的更改（不可撤销）", () => void discardGit([f])));
  }
  row.onclick = open;
  // 悬停按钮不明显，右键菜单里把同一套操作再摆一遍
  row.oncontextmenu = (ev) => {
    ev.preventDefault();
    showMenu(ev.clientX, ev.clientY, [
      { label: "打开文件", run: open },
      { label: "和上次提交对比", run: () => void openGitDiff(f.path) },
      "sep",
      kind === "staged"
        ? { label: "取消暂存", run: () => void gitOp("git_unstage", [f.path]) }
        : { label: "暂存", run: () => void gitOp("git_stage", [f.path]) },
      kind === "staged"
        ? { label: "还原此文件", run: () => void revertGit([f]) }
        : { label: "放弃未暂存的更改", run: () => void discardGit([f]) },
    ]);
  };
  return row;
}

/** 暂存 / 取消暂存：跑完强制重画列表和文件树上的颜色 */
async function gitOp(cmd: "git_stage" | "git_unstage", paths: string[]) {
  if (!paths.length) return;
  try {
    await invoke(cmd, { ...connArg(), cwd: gitCwd()!, paths });
    lastGitJson = "";
    await loadGit();
  } catch (e) {
    setMsg(`操作失败：${e}`);
  }
}

/** 会改磁盘的 git 操作：跑完刷新列表和文件树（颜色和文件本身可能都变了） */
async function afterGitOp() {
  lastGitJson = "";
  await loadGit();
  await refreshTree();
}

/** 破坏性操作前先问一句，列出要动的文件 */
async function askGit(title: string, files: GitFile[], why: string) {
  const shown = files.slice(0, 10).map((f) => `<li>${f.path.replace(/</g, "&lt;")}</li>`).join("");
  const more = files.length > 10 ? `<p>等 ${files.length} 个文件</p>` : "";
  const r = await ask(title, `<p>${why}</p><ul>${shown}</ul>${more}`, [
    { label: title, value: "ok", primary: true },
    { label: "取消", value: "cancel" },
  ]);
  return r === "ok";
}

/** 放弃：只丢还没暂存过的那部分，暂存区里的不动 */
async function discardGit(files: GitFile[]) {
  if (!(await askGit("放弃更改", files, "以下文件未暂存的更改将被丢弃，且不可撤销："))) return;
  const untracked = files.filter((f) => f.status === "??").map((f) => f.path);
  const tracked = files.filter((f) => f.status !== "??").map((f) => f.path);
  try {
    await invoke("git_discard", { ...connArg(), cwd: gitCwd()!, tracked, untracked });
    await afterGitOp();
  } catch (e) {
    setMsg(`放弃失败：${e}`);
  }
}

/** 还原文件：索引和工作区一起退回 HEAD；HEAD 里没有它（新增/重命名）的只能取消暂存 */
async function revertGit(files: GitFile[]) {
  if (!(await askGit("还原文件", files, "以下文件将恢复到上次提交的版本，暂存区与工作区的更改都会丢失，且不可撤销："))) return;
  const back = files.filter((f) => f.status[0] !== "A" && f.status[0] !== "R").map((f) => f.path);
  const added = files.filter((f) => f.status[0] === "A" || f.status[0] === "R").map((f) => f.path);
  try {
    if (back.length) await invoke("git_revert", { ...connArg(), cwd: gitCwd()!, paths: back });
    if (added.length) await invoke("git_unstage", { ...connArg(), cwd: gitCwd()!, paths: added });
    await afterGitOp();
  } catch (e) {
    setMsg(`还原失败：${e}`);
  }
}

let gitBusy = false;
async function loadGit() {
  if (!root) { renderGit(null); return; }
  // 定时器 8 秒一次，大仓库的 git status 可能比这还慢：上一轮没回来就跳过，
  // 别让请求一条条排起来（远端通道再宽也顶不住堆）
  if (gitBusy) return;
  gitBusy = true;
  const label = $<HTMLSpanElement>("#scm-branch");
  if (label.textContent === "—") label.textContent = "读取中";
  try {
    await fillRepoPicker();
    const cwd = gitCwd()!;
    const info = await invoke<GitInfo>("git_info", { ...connArg(), cwd });
    renderGit(info);
  } catch (e) {
    $<HTMLSpanElement>("#scm-branch").textContent = `Git 出错：${e}`;
  } finally {
    gitBusy = false;
  }
}

async function openGitDiff(rel: string) {
  if (!root) return;
  const cwd = gitCwd() ?? root;
  const abs = absJoin(cwd, rel);
  const oldText = await invoke<string>("git_head_file", { ...connArg(), cwd, path: rel }).catch(() => "");
  const newText = await invoke<ReadFile>("read_file", { ...connArg(), path: abs })
    .then((r) => r.content)
    .catch(() => "");
  openDiffTab(abs, oldText, newText, rel);
}

async function doCommit(push = false) {
  if (!root) return;
  const box = $<HTMLTextAreaElement>("#scm-msg");
  const message = box.value.trim();
  if (!message) { setMsg("请填写提交信息"); return; }
  try {
    const hash = await invoke<string>("git_commit", { ...connArg(), cwd: gitCwd()!, message });
    box.value = "";
    lastGitJson = "";
    await loadGit();
    if (push) await doPush(hash);
    else setMsg(`已提交 ${hash}`);
  } catch (e) {
    setMsg(`提交失败：${e}`);
  }
}

/** 推当前分支；多个 remote 时让人选（和 nife 的 `/commit --push` 一个脾气）。hash 是刚提交的那一下，用来说话 */
async function doPush(hash = "") {
  if (!root) return;
  const lead = hash ? `已提交 ${hash}；` : "";
  const cwd = gitCwd()!;
  try {
    const remotes = await invoke<string[]>("git_remotes", { ...connArg(), cwd });
    if (!remotes.length) { setMsg(`${lead}此仓库未配置 remote，无法推送`); return; }
    let targets = remotes;
    if (remotes.length > 1) {
      const all = `全部（${remotes.join("、")}）`;
      const r = await ask("选择推送目标", `<p>当前仓库配置了 ${remotes.length} 个 remote：</p>`, [
        { label: all, value: all, primary: true },
        ...remotes.map((x) => ({ label: x, value: x })),
        { label: "取消", value: "cancel" },
      ]);
      if (r === "cancel" || !r) return;
      targets = r === all ? remotes : [r];
    }
    const results = await invoke<{ remote: string; ok: boolean; error: string }[]>("git_push", { ...connArg(), cwd, remotes: targets });
    const bad = results.filter((x) => !x.ok);
    if (!bad.length) setMsg(`${lead}已推送到 ${targets.join("、")}`);
    else setMsg(`${lead}推送失败：${bad.map((x) => `${x.remote}（${x.error}）`).join("；")}`);
    lastGitJson = "";
    await loadGit();
  } catch (e) {
    setMsg(`推送失败：${e}`);
  }
}

async function doPull() {
  if (!root) return;
  try {
    const out = await invoke<string>("git_pull", { ...connArg(), cwd: gitCwd()! });
    setMsg(`已拉取：${out.split("\n")[0] || "已是最新"}`);
    await afterGitOp(); // 工作区可能变了好几个文件，树和标签都得跟上
  } catch (e) {
    setMsg(`拉取失败：${e}`);
  }
}

// ---------- 全项目搜索 ----------
interface SearchHit { path: string; line: number; col: number; len: number; text: string }

/** 只在某个文件夹里搜（资源管理器右键 → 在文件夹中搜索）；null = 整个工作区 */
let searchScope: string | null = null;
/** 和 VS Code 一样的开关：Aa 区分大小写 / ab 全字匹配 / .* 正则 / AB 替换时保留大小写 */
const seFlags = { case: false, word: false, regex: false, preserve: false };
/** 上次的搜索结果（折叠展开、逐条替换都要用，别每次重搜） */
let lastHits: SearchHit[] = [];
/** 折叠起来的文件（按显示用的相对路径记） */
const seCollapsed = new Set<string>();

/** 搜索/替换共用的参数（开关 + 包含/排除） */
function seArgs() {
  return {
    caseSensitive: seFlags.case,
    wholeWord: seFlags.word,
    regex: seFlags.regex,
    include: $<HTMLInputElement>("#se-include").value.trim(),
    exclude: $<HTMLInputElement>("#se-exclude").value.trim(),
  };
}

function seReplacing(): boolean {
  return !$("#se-replace").classList.contains("hidden");
}

function renderSearchScope() {
  const box = $("#se-scope");
  box.classList.toggle("hidden", !searchScope);
  $("#se-scope-text").textContent = searchScope ? `范围：${relTo(root ?? "", searchScope)}` : "";
}

/** 在文件夹中搜索：切到搜索面板、聚焦输入框，有词就直接搜 */
function searchInFolder(p: string) {
  searchScope = p;
  renderSearchScope();
  document.querySelector<HTMLButtonElement>('#activity button[data-act="search"]')?.click();
  const i = $<HTMLInputElement>("#search-input");
  i.focus();
  i.select();
  if (i.value.trim()) void runSearch();
}

async function runSearch() {
  const q = $<HTMLInputElement>("#search-input").value.trim();
  const list = $("#search-list");
  if (!root) { list.innerHTML = `<div class="sr-empty">请先打开文件夹</div>`; return; }
  if (!q) { list.innerHTML = `<div class="sr-empty">输入关键词后按回车搜索（当前工作区）</div>`; return; }
  list.innerHTML = `<div class="sr-empty">正在搜索</div>`;
  try {
    // 有范围就只搜那一个文件夹，否则多根工作区的每个根都搜，结果合在一起
    const bases = searchScope ? [searchScope] : ctxRoots().map((r) => r.path);
    const hits: SearchHit[] = [];
    let firstErr = "";
    for (const r of bases) {
      try {
        hits.push(...(await invoke<SearchHit[]>("search", { ...connArg(), cwd: r, query: q, max: 200, ...seArgs() })));
      } catch (e) {
        firstErr ||= String(e); // 正则写错这种要说话，不能静默零结果
      }
    }
    if (!hits.length && firstErr) {
      list.innerHTML = `<div class="sr-empty"></div>`;
      list.firstElementChild!.textContent = firstErr;
      return;
    }
    lastHits = hits;
    renderSearch(q);
  } catch (e) {
    list.innerHTML = "";
    setMsg(`搜索失败：${e}`);
  }
}

/** 画结果列表（折叠状态、替换按钮都在这里；重排时不重搜） */
function renderSearch(q: string) {
  const list = $("#search-list");
  const hits = lastHits;
  list.innerHTML = "";
  if (hits.length === 0) {
    list.innerHTML = `<div class="sr-empty"></div>`;
    list.firstElementChild!.textContent = `未找到与「${q}」匹配的内容`;
    return;
  }
  // 按文件分组：同一个文件的命中收在一个标题下面（VS Code 的样子）
  const groups = new Map<string, SearchHit[]>();
  for (const h of hits) {
    const rel = searchScope ? relTo(searchScope, h.path) : wsRelPath(h.path);
    const g = groups.get(rel);
    if (g) g.push(h);
    else groups.set(rel, [h]);
  }
  const sum = document.createElement("div");
  sum.className = "sr-sum";
  sum.textContent = `${hits.length} 处匹配 · ${groups.size} 个文件${hits.length >= 200 ? "（已达上限，仅显示前 200 处）" : ""}`;
  list.appendChild(sum);

  for (const [rel, items] of groups) {
    const folded = seCollapsed.has(rel);
    const head = document.createElement("div");
    head.className = "sr-head";
    head.title = items[0].path;
    const chev = document.createElement("span");
    chev.className = "sr-chev";
    chev.textContent = folded ? "▸" : "▾";
    const svg = document.createElement("span");
    svg.className = "ico";
    svg.innerHTML = iconSvg(iconFor(baseName(rel), false, false));
    const name = document.createElement("span");
    name.className = "sr-file";
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/") + 1) : "";
    if (dir) {
      const d = document.createElement("span");
      d.className = "sr-dir";
      d.textContent = dir;
      name.appendChild(d);
    }
    const nameEl = document.createElement("span");
    nameEl.textContent = rel.slice(dir.length);
    name.appendChild(nameEl);
    head.append(chev, svg, name);
    // 替换模式下，文件行右侧给一个「整个文件替换」按钮（VS Code 悬停也这样）
    if (seReplacing()) {
      const all = document.createElement("button");
      all.className = "sr-act";
      all.title = "替换此文件中的全部匹配";
      all.textContent = "⇄";
      all.onclick = (ev) => { ev.stopPropagation(); void replaceInFile(items[0].path); };
      head.appendChild(all);
    }
    const num = document.createElement("span");
    num.className = "sr-num";
    num.textContent = String(items.length);
    head.appendChild(num);
    head.onclick = () => {
      if (seCollapsed.has(rel)) seCollapsed.delete(rel);
      else seCollapsed.add(rel);
      renderSearch(q);
    };
    list.appendChild(head);
    if (folded) continue;

    for (const h of items) {
      const row = document.createElement("div");
      row.className = "sr-row";
      row.title = `${h.path}:${h.line}`;
      const text = document.createElement("span");
      text.className = "sr-text";
      const sn = snippet(h.text, h.col);
      markRange(text, sn.text, sn.col, h.len, q);
      row.append(text);
      if (seReplacing() && h.len > 0) {
        const one = document.createElement("button");
        one.className = "sr-act";
        one.title = "仅替换此处";
        one.textContent = "⇄";
        one.onclick = (ev) => { ev.stopPropagation(); void replaceOne(h); };
        row.appendChild(one);
      }
      row.onclick = () => void openFile(h.path, h.line);
      list.appendChild(row);
    }
  }
}

/** 结果行只留一行：去掉缩进；命中太靠右时把片段挪到命中附近，保证高亮不会被截掉 */
function snippet(text: string, col: number): { text: string; col: number } {
  const chars = [...text];
  let lead = 0;
  while (lead < chars.length && (chars[lead] === " " || chars[lead] === "	")) lead++;
  // 命中前面留 8 个字符的上下文就够了：再多命中就会被行尾截掉
  const cut = col - lead > 20;
  const start = cut ? Math.max(lead, col - 8) : lead;
  const shown = chars.slice(start);
  if (cut) shown.unshift("…");
  return { text: shown.join(""), col: col - start + (cut ? 1 : 0) };
}

/** 高亮命中的那一段（后端给了列号/长度就精确标，没给就退回子串查找） */
function markRange(box: HTMLElement, text: string, col: number, len: number, q: string) {
  const chars = [...text];
  if (len > 0 && col + len <= chars.length) {
    box.appendChild(document.createTextNode(chars.slice(0, col).join("")));
    const m = document.createElement("mark");
    m.textContent = chars.slice(col, col + len).join("");
    box.appendChild(m);
    box.appendChild(document.createTextNode(chars.slice(col + len).join("")));
    return;
  }
  markHit(box, text, q);
}

/** 改完盘上的文件：已打开且没改动的文档重新读一遍，树和图标签跟着刷新 */
async function reloadAfterReplace(paths: string[]) {
  // 同一个文件可能同时开在两个项目里：两份缓冲都要重载
  const docs = editor.allDocs().filter((d) => paths.includes(d.path));
  for (const d of docs) {
    if (editor.isDirty(d)) continue;
    const res = await invoke<ReadFile>("read_file", { host: d.host, port: d.port, path: d.path, maxBytes: TEXT_HARD_MAX }).catch(() => null);
    if (res && !res.truncated) editor.reopenDoc(d, res.content, res.mtime, res.encoding);
  }
  fileCache = null;
  renderTabs();
  if (root) void refreshTree();
}

/** 只替换一处（结果行右边那个 ⇄） */
async function replaceOne(h: SearchHit) {
  const to = $<HTMLInputElement>("#replace-input").value;
  const chars = [...h.text];
  const expect = chars.slice(h.col, h.col + h.len).join("");
  if (!expect) { setMsg("无法定位此匹配，请重新搜索后再替换"); return; }
  try {
    await invoke("replace_at", {
      ...connArg(),
      path: h.path,
      line: h.line,
      col: h.col,
      len: h.len,
      expect,
      replacement: to,
      preserveCase: seFlags.preserve,
    });
    await reloadAfterReplace([h.path]);
    setMsg(`已替换 ${baseName(h.path)}:${h.line} 的这一处`);
    await runSearch();
  } catch (e) {
    setMsg(`替换失败：${e}`);
  }
}

/** 把一个文件里的匹配全部替换掉（结果文件行右边那个 ⇄） */
async function replaceInFile(path: string) {
  const q = $<HTMLInputElement>("#search-input").value.trim();
  const to = $<HTMLInputElement>("#replace-input").value;
  if (!q) return;
  const cwd = rootOf(path) ?? searchScope ?? root;
  if (!cwd) return;
  try {
    const changed = await invoke<string[]>("replace_all", {
      ...connArg(),
      cwd,
      query: q,
      replacement: to,
      max: 200,
      ...seArgs(),
      preserveCase: seFlags.preserve,
      only: [relTo(cwd, path)],
    });
    await reloadAfterReplace(changed.map((rel) => absJoin(cwd, rel)));
    setMsg(changed.length ? `已替换 ${baseName(path)} 中的全部匹配` : "此文件中已无匹配内容");
    await runSearch();
  } catch (e) {
    setMsg(`替换失败：${e}`);
  }
}

/** 把一行里命中的片段套上 <mark>；用 textContent 拼，别拼 innerHTML（文件内容是脏的） */
function markHit(box: HTMLElement, text: string, q: string) {
  const low = text.toLowerCase();
  const ql = q.toLowerCase();
  let i = 0;
  for (;;) {
    const at = low.indexOf(ql, i);
    if (at < 0) break;
    if (at > i) box.appendChild(document.createTextNode(text.slice(i, at)));
    const m = document.createElement("mark");
    m.textContent = text.slice(at, at + q.length);
    box.appendChild(m);
    i = at + q.length;
  }
  if (i < text.length) box.appendChild(document.createTextNode(text.slice(i)));
  if (!text) box.textContent = "";
}

/** 全项目替换：直接改磁盘，改完把改过的文件里已打开且不脏的重新读一遍 */
async function runReplace() {
  const q = $<HTMLInputElement>("#search-input").value.trim();
  const to = $<HTMLInputElement>("#replace-input").value;
  if (!root || !q) { setMsg("请先输入搜索内容"); return; }
  const r = await ask("全部替换", `将当前工作区中所有「${q}」替换为「${to}」，将直接写入磁盘且不可撤销。`, [
    { label: "替换", value: "ok", primary: true },
    { label: "取消", value: "no" },
  ]);
  if (r !== "ok") return;
  setMsg("正在替换");
  try {
    const bases = searchScope ? [searchScope] : ctxRoots().map((r) => r.path);
    const touched: string[] = [];
    for (const cwd of bases) {
      const changed = await invoke<string[]>("replace_all", {
        ...connArg(),
        cwd,
        query: q,
        replacement: to,
        max: 200,
        ...seArgs(),
        preserveCase: seFlags.preserve,
      });
      touched.push(...changed.map((rel) => absJoin(cwd, rel)));
    }
    await reloadAfterReplace(touched);
    setMsg(touched.length ? `已替换 ${touched.length} 个文件` : "没有文件被修改");
    await runSearch();
  } catch (e) {
    setMsg(`替换失败：${e}`);
  }
}

// ---------- 端口转发（GPU 服务器上开 Jupyter/TensorBoard 用） ----------
interface Forward { id: number; local: number; remote: string; target: string }

async function renderForwards() {
  const fwds = await invoke<Forward[]>("fwd_list").catch(() => [] as Forward[]);
  const el = $<HTMLSpanElement>("#st-fwd");
  el.textContent = fwds.length ? `转发 ${fwds.map((f) => f.local).join(",")}` : "";
  el.title = fwds.map((f) => `127.0.0.1:${f.local} → ${f.target} 的 ${f.remote}`).join(" | ") || "点击停止全部端口转发";
}

async function addForward() {
  if (!host) {
    await ask("尚未连接 SSH", "请先通过 🔌 连接服务器，再创建端口转发。", [{ label: "确定", value: "ok", primary: true }]);
    return;
  }
  const r = await ask(
    "端口转发",
    `<label>本机端口</label><input id="fwd-local" value="8888" />
     <label>远端主机</label><input id="fwd-rhost" value="127.0.0.1" />
     <label>远端端口</label><input id="fwd-rport" value="8888" />
     <div style="margin-top:12px;font-size:11.5px;line-height:1.6;color:var(--fg-faint)">
       启动后可用浏览器访问 http://127.0.0.1:本机端口 来访问 ${host} 上的服务。
     </div>`,
    [{ label: "启动", value: "ok", primary: true }, { label: "取消", value: "cancel" }]
  );
  if (r !== "ok") return;
  const local = parseInt($<HTMLInputElement>("#modal #fwd-local").value || "0", 10);
  const rhost = $<HTMLInputElement>("#modal #fwd-rhost").value.trim();
  const rport = parseInt($<HTMLInputElement>("#modal #fwd-rport").value || "0", 10);
  if (!local || !rport) { setMsg("端口无效"); return; }
  try {
    const f = await invoke<Forward>("fwd_start", { target: host, port, local, rhost, rport });
    await renderForwards();
    setMsg(`端口转发已启动：http://127.0.0.1:${f.local} → ${f.target}:${f.remote}`);
  } catch (e) {
    await ask("端口转发失败", String(e), [{ label: "确定", value: "ok", primary: true }]);
  }
}

// ---------- 外部改动检测 ----------
const prompted = new Set<string>();
let extPolling = false;
async function pollExternalChanges() {
  const docs = editor.allDocs();
  if (docs.length === 0 || extPolling) return;
  extPolling = true;
  try {
    await pollExternalChanges_(docs);
  } finally {
    extPolling = false;
  }
}

async function pollExternalChanges_(docs: Doc[]) {
  // 按"来自哪台机器"分组，每组一次 stat_files
  const groups = new Map<string, { host: string | null; port: number; docs: Doc[] }>();
  for (const d of docs) {
    const k = `${d.host ?? ""}|${d.port}`;
    if (!groups.has(k)) groups.set(k, { host: d.host, port: d.port, docs: [] });
    groups.get(k)!.docs.push(d);
  }
  for (const g of groups.values()) {
    let mtimes: number[];
    try {
      mtimes = await invoke<number[]>("stat_files", { host: g.host, port: g.port, paths: g.docs.map((d) => d.path) });
    } catch {
      continue;
    }
    for (let i = 0; i < g.docs.length; i++) {
      const doc = g.docs[i];
      const mtime = mtimes[i] ?? 0;
      if (mtime <= doc.mtime) continue;
      const path = doc.path;
      if (!editor.isDirty(doc)) {
        try {
          const res = await invoke<ReadFile>("read_file", { host: doc.host, port: doc.port, path, maxBytes: TEXT_HARD_MAX });
          if (res.truncated) {
            doc.mtime = mtime; // 太大不重载，记住 mtime，下一轮别再问一次
            continue;
          }
          editor.reopenDoc(doc, res.content, res.mtime, res.encoding);
          markTabDirty(path, false);
          setMsg(`已重新加载外部修改：${baseName(path)}`);
        } catch { /* 文件可能被删除 */ }
      } else if (!prompted.has(doc.key)) {
        prompted.add(doc.key);
        const r = await ask("文件已被外部修改", `「${baseName(path)}」在磁盘上已被修改，同时你也有未保存的更改。`, [
          { label: "用磁盘版本", value: "reload", primary: true },
          { label: "保留我的", value: "keep" },
        ]);
        if (r === "reload") {
          const res = await invoke<ReadFile>("read_file", { host: doc.host, port: doc.port, path, maxBytes: TEXT_HARD_MAX });
          if (!res.truncated) editor.reopenDoc(doc, res.content, res.mtime, res.encoding);
          markTabDirty(path, false);
        } else {
          editor.markSavedDoc(doc, -1);
          markTabDirty(path, false);
        }
      }
    }
  }
}

/** 终端里 Ctrl+点击拿到的文字：URL 走系统浏览器，文件路径走编辑器 */
async function openLink(text: string) {
  if (/^https?:\/\//i.test(text)) {
    // 本机地址（nife webui、Jupyter、Vite 预览…）开成编辑器里的浏览器标签；
    // 外网链接照旧交给系统浏览器，标签头里也有「在系统浏览器中打开」兜底
    const u = normalizeUrl(text);
    if (u && isLocalUrl(u)) {
      await openBrowserContext(u.toString());
      return;
    }
    try {
      await invoke("open_url", { url: text });
    } catch (e) {
      setMsg(`无法打开链接：${e}`);
    }
    return;
  }
  const tail = /:(\d+)(?::\d+)?$/.exec(text);
  const lineNo = tail ? Number(tail[1]) : undefined;
  let p = tail ? text.slice(0, text.length - tail[0].length) : text;
  const abs = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("/") || p.startsWith("~");
  if (!abs) {
    if (!root) return;
    p = joinPath(root, p.replace(/^[.][\\/]/, "")); // 相对路径按项目根算
  }
  p = p.replace(/\\/g, "/");
  // shortcut: 远程 ~ 只认 /home/<user>，别的用户目录请用绝对路径
  if (p.startsWith("~")) p = `/home/${p.slice(1).replace(/^[\\/]/, "")}`;
  await openFile(p, lineNo);
}

// ---------- Agent Bridge ----------
async function pushBridgeState() {
  if (!IS_MAIN) return; // 多窗口时只让主窗口对外汇报，否则 /state 会来回跳
  const d = editor.current();
  const sel = (window as any).__sel;
  const cur = (window as any).__cur;
  await invoke("bridge_set_state", {
    state: {
      root,
      host,
      file: d?.path ?? null,
      dirty: editor.dirtyPaths(),
      selection: sel ?? null,
      // 光标位置：人只说"这里"没选中东西时，agent 至少知道往哪一行下手
      cursor: d && cur ? { file: d.path, line: cur.line, column: cur.column } : null,
      lastError,
    },
  }).catch(() => {});
}

// ---------- 启动 ----------
async function boot() {
  setConnLabel();
  renderTabs();

  // 面板头三件事：＋ 新建终端页、˅ 在当前页新建终端（选类型）、✕ 收起；拆分在每个终端自己的头上
  $<HTMLButtonElement>("#btn-new-term").onclick = () => { showTerm(true); void terms.newPage(true); };
  // 界面小按钮统一用自绘 SVG（＋ ✕ ˅），别用字体里那些大小不一的符号
  for (const [id, name] of [
    ["#btn-ssh-new", "plus"],
    ["#btn-new-term", "plus"],
    ["#btn-term-type", "chevron"],
    ["#btn-close-panel", "close"],
  ]) {
    const el = $(id);
    if (el) el.innerHTML = chromeIcon(name);
  }

  $<HTMLButtonElement>("#btn-term-type").onclick = async (ev) => {
    const btn = ev.currentTarget as HTMLButtonElement;
    const r = btn.getBoundingClientRect();
    if (shellList.length === 0) await loadShells();
    const items: MenuItem[] = shellList.map((sh) => ({
      label: `${sh.id === preferredShell ? "● " : "　"}${sh.name}`,
      run: () => {
        preferredShell = sh.id;
        ls.set(SHELL_KEY, sh.id);
        showTerm(true);
        void terms.newTerminal(sh.id); // 选类型也只是在当前页新建，不另开一页
        setMsg(`新终端：${sh.name}`);
      },
    }));
    if (items.length === 0) items.push({ label: "没检测到可用终端", run: () => {} });
    showMenu(r.left, r.bottom + 4, items);
  };
  $<HTMLButtonElement>("#btn-close-panel").onclick = () => showTerm(false);

  // 拖动调整三栏宽度（资源管理器 / 编辑器 / 终端），宽度记到 localStorage
  const dragWidth = (
    el: HTMLElement,
    cssVar: string,
    storeKey: string,
    calc: (clientX: number) => number,
  ) => {
    el.addEventListener("mousedown", (down) => {
      down.preventDefault();
      document.body.style.cursor = "col-resize";
      const move = (e: MouseEvent) =>
        document.documentElement.style.setProperty(cssVar, `${calc(e.clientX)}px`);
      const up = () => {
        window.removeEventListener("mousemove", move);
        window.removeEventListener("mouseup", up);
        document.body.style.cursor = "";
        const v = getComputedStyle(document.documentElement).getPropertyValue(cssVar);
        ls.set(storeKey, String(parseFloat(v)));
        terms.fitAll();
      };
      window.addEventListener("mousemove", move);
      window.addEventListener("mouseup", up);
    });
  };

  const savedSide = parseFloat(ls.get("side-w") ?? "");
  if (savedSide) {
    document.documentElement.style.setProperty("--side-w", `${Math.min(savedSide, window.innerWidth - 800)}px`);
  }
  const savedTerm = parseFloat(ls.get("term-w") ?? "");
  if (savedTerm) {
    // 至少给编辑器留 300px：48(活动栏) + 150(侧栏下限) + 300
    document.documentElement.style.setProperty("--term-w", `${Math.min(savedTerm, window.innerWidth - 498)}px`);
  }
  dragWidth($("#side-splitter"), "--side-w", "side-w", (x) => Math.max(150, Math.min(700, x - 48)));
  dragWidth($("#term-splitter"), "--term-w", "term-w", (x) =>
    Math.max(240, Math.min(window.innerWidth - 420, window.innerWidth - x))
  );

  $("#tree").addEventListener("scroll", hideTip, true);

  // 标签栏：滚轮直接横向滚（滚轮是竖直的，浏览器不会帮你滚一个只能横滚的容器）
  $("#tabs").addEventListener(
    "wheel",
    (e) => {
      const box = $("#tabs");
      if (box.scrollWidth <= box.clientWidth) return; // 放得下就别拦
      if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return; // 横向手势（触摸板）交给浏览器
      e.preventDefault();
      box.scrollLeft += e.deltaY;
    },
    { passive: false }
  );

  // 点树里的空白处 = 取消所有选择
  $("#tree").addEventListener("click", (ev) => {
    if ((ev.target as HTMLElement).closest(".node")) return;
    clearSel();
    paintSel();
  });

  $("#tree").addEventListener("contextmenu", (ev) => {
    const t = ev.target as HTMLElement;
    if (t.closest(".node")) return; // 行上自己有菜单
    if (!root) return;
    ev.preventDefault();
    const items: MenuItem[] = [
      { label: "新建文件", run: () => void newEntry(root!, false) },
      { label: "新建文件夹", run: () => void newEntry(root!, true) },
    ];
    items.push(...pasteItem(root!));
    items.push("sep", { label: "复制工作区路径", run: () => void copyText(root!) });
    showMenu(ev.clientX, ev.clientY, items);
  });

  document.querySelectorAll<HTMLButtonElement>("#activity button").forEach((b) => {
    b.innerHTML = uiIcon(b.dataset.act ?? "");
  });

  // 启动时的标签：默认不恢复上次没关的那些（设置里可以打开）。否则「用 NifeCode 打开」进来的
  // 文件夹/文件会落到上次留下的那个标签上，看起来就像它被换掉了。
  if (settings.restoreTabs) restoreCtxs();
  // 从别的窗口拖出来的：Rust 那边存了一份"该打开什么"，取一次就够
  if (!IS_MAIN) {
    const raw = await invoke<string | null>("window_payload", { id: WIN }).catch(() => null);
    const p = raw ? (JSON.parse(raw) as { kind: "local" | "ssh"; label: string; root: string | null; host: string | null; port: number; ws?: CtxWs; roots?: RootEntry[] }) : null;
    if (p) {
      contexts.length = 0;
      contexts.push({ id: "local:1", kind: p.kind, label: p.label, host: p.host, port: p.port, root: p.root, ws: p.ws, roots: p.roots, online: p.kind === "ssh" ? false : undefined });
      activeId = "local:1";
    }
  }
  applyActive();
  // 同一个项目已经开在别的窗口里了：那个窗口刚被顶到前面，本窗口没必要存在
  // 先判这个再落盘，免得白写一份窗口专属的存储键
  if (!(await claimRoot())) {
    await getCurrentWindow().close().catch(() => {});
    return;
  }
  // 存的时候要用 applyActive 之后的 root（saveCtxs 会把 curCtx().root 覆盖成当前 root）
  if (!IS_MAIN) saveCtxs();
  editor.setCtx(activeId); // 上下文是这会儿才从磁盘读回来的，编辑区要重新绑一次
  bindTermSet();
  renderCtxBar();
  if (root) void refreshTree();
  applyFontSize(fontSize);
  applyEditorSettings();
  void loadShells();
  if (terms.count() === 0) void terms.newPage(true);

  // 资源管理器右键菜单「用 NifeCode 打开」：文件夹开成一个（新的）标签，
  // 文件开在它所属的那个标签里（哪个都不属于就先给它所在目录开一个标签）
  void (async () => {
    const t = await invoke<{ path: string; is_dir: boolean } | null>("startup_target").catch(() => null);
    if (!t) return;
    await openFromShell(t.path, { isDir: t.is_dir });
  })();

  $<HTMLButtonElement>("#btn-ssh-new").onclick = () => void editProfile();
  renderSsh();

  $<HTMLInputElement>("#search-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void runSearch(); }
  });
  $<HTMLInputElement>("#replace-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter") { e.preventDefault(); void runReplace(); }
  });
  $<HTMLButtonElement>("#replace-all").onclick = () => void runReplace();
  // Aa / ab / .* 三个开关：点了立刻按新条件重搜（有词才搜）
  for (const [key, id] of [["case", "#se-case"], ["word", "#se-word"], ["regex", "#se-regex"]] as const) {
    const b = $<HTMLButtonElement>(id);
    b.onclick = () => {
      seFlags[key] = !seFlags[key];
      b.classList.toggle("on", seFlags[key]);
      if ($<HTMLInputElement>("#search-input").value.trim()) void runSearch();
    };
  }
  // AB 保留大小写（替换时才用得上）
  $<HTMLButtonElement>("#se-preserve").onclick = () => {
    seFlags.preserve = !seFlags.preserve;
    $<HTMLButtonElement>("#se-preserve").classList.toggle("on", seFlags.preserve);
  };
  // ⋯ 展开「文件包含 / 排除」；改完回车或失焦重搜
  $<HTMLButtonElement>("#se-more").onclick = () => {
    $("#se-files").classList.toggle("hidden");
  };
  for (const id of ["#se-include", "#se-exclude"]) {
    const el = $<HTMLInputElement>(id);
    el.addEventListener("keydown", (e) => { if (e.key === "Enter" && $<HTMLInputElement>("#search-input").value.trim()) void runSearch(); });
    el.addEventListener("change", () => { if ($<HTMLInputElement>("#search-input").value.trim()) void runSearch(); });
  }
  // 全部折叠 / 全部展开（看当前是哪种状态就切过去）
  $<HTMLButtonElement>("#se-fold").onclick = () => {
    const q = $<HTMLInputElement>("#search-input").value.trim();
    if (!q || !lastHits.length) return;
    const files = new Set(lastHits.map((h) => (searchScope ? relTo(searchScope, h.path) : wsRelPath(h.path))));
    const allFolded = [...files].every((f) => seCollapsed.has(f));
    if (allFolded) seCollapsed.clear();
    else for (const f of files) seCollapsed.add(f);
    $<HTMLButtonElement>("#se-fold").title = allFolded ? "全部折叠" : "全部展开";
    $<HTMLButtonElement>("#se-fold").textContent = allFolded ? "⊟" : "⊞";
    renderSearch(q);
  };
  // 面板头的两个按钮 + 折叠替换框（VS Code 搜索框左边那个小箭头）
  $<HTMLButtonElement>("#se-refresh").onclick = () => { if ($<HTMLInputElement>("#search-input").value.trim()) void runSearch(); };
  $<HTMLButtonElement>("#se-clear").onclick = () => {
    lastHits = [];
    seCollapsed.clear();
    $<HTMLInputElement>("#search-input").value = "";
    $("#search-list").innerHTML = `<div class="sr-empty">输入关键词后按回车搜索（当前工作区）</div>`;
  };
  $<HTMLButtonElement>("#se-repl-toggle").onclick = () => {
    const row = $("#se-replace");
    const open = !row.classList.toggle("hidden");
    $<HTMLButtonElement>("#se-repl-toggle").textContent = open ? "▾" : "▸";
    const q = $<HTMLInputElement>("#search-input").value.trim();
    if (q && lastHits.length) renderSearch(q); // 逐条/逐文件的替换按钮只在替换模式下显示
  };
  $<HTMLButtonElement>("#se-scope-clear").onclick = () => {
    searchScope = null;
    renderSearchScope();
    if ($<HTMLInputElement>("#search-input").value.trim()) void runSearch();
  };
  $<HTMLSpanElement>("#st-term").onclick = () => toggleTerm();
  $<HTMLSpanElement>("#st-fwd").onclick = async () => {
    const fwds = await invoke<Forward[]>("fwd_list").catch(() => []);
    if (!fwds.length) return;
    const r = await ask("端口转发", `当前 ${fwds.length} 条转发：
${fwds.map((f) => `127.0.0.1:${f.local} → ${f.remote}`).join(" | ")}`, [
      { label: "全部停止", value: "stop", primary: true },
      { label: "取消", value: "cancel" },
    ]);
    if (r === "stop") { await invoke("fwd_stop_all").catch(() => {}); await renderForwards(); setMsg("已停止全部端口转发"); }
  };

  $<HTMLSelectElement>("#scm-repo").addEventListener("change", () => {
    curCtx().gitRel = $<HTMLSelectElement>("#scm-repo").value;
    saveCtxs();
    lastGitJson = ""; // 强制重建变更列表
    void loadGit();
  });
  $<HTMLButtonElement>("#scm-refresh").onclick = () => {
    repoCache.delete(`${host ?? ""}:${port}:${root ?? ""}`); // 新加/删掉的仓库靠这个刷新
    lastGitJson = "";
    void loadGit();
  };
  $<HTMLButtonElement>("#scm-do").onclick = () => void doCommit();
  $<HTMLButtonElement>("#scm-push").onclick = () => void doCommit(true);
  $<HTMLButtonElement>("#scm-pull").onclick = () => void doPull();
  $<HTMLTextAreaElement>("#scm-msg").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void doCommit(); }
  });

  document.querySelectorAll<HTMLButtonElement>("#activity button").forEach((b) => {
    b.onclick = () => {
      const act = b.dataset.act;
      // 再点一次当前活动栏按钮 = 收起侧栏（资源管理器收文件树、搜索收结果、SSH 收列表），和 VS Code 一样
      if (b.classList.contains("active") && !$("#sidebar").classList.contains("collapsed")) {
        $("#sidebar").classList.add("collapsed");
        b.classList.remove("active");
        requestAnimationFrame(() => terms.fitAll()); // 编辑器/终端变宽了，xterm 要重排
        return;
      }
      document.querySelectorAll("#activity button").forEach((x) => x.classList.remove("active"));
      b.classList.add("active");
      $("#sidebar").classList.remove("collapsed");
      requestAnimationFrame(() => terms.fitAll());
      sideAct = act ?? "explorer";
      // 这条头只服务于文件树（标题 + 打开文件夹）；搜索/源代码管理/SSH 都各有自己的头
      $("#side-head").classList.toggle("hidden", act !== "explorer");
      $("#tree").classList.toggle("hidden", act !== "explorer");
      $("#search-panel").classList.toggle("active", act === "search");
      $("#scm").classList.toggle("active", act === "scm");
      $("#ssh-panel").classList.toggle("active", act === "ssh");
      if (act === "ssh") renderSsh();
      renderSidebarTitle();
      if (act === "scm" || act === "explorer") void loadGit();
      if (act === "search") $<HTMLInputElement>("#search-input").focus();
      // 点回资源管理器时把文件树对齐到当前文件（可能是之前在搜索面板里打开的文件）
      if (act === "explorer") void revealInTree(editor.current()?.path);
    };
  });

  // 图片预览：Ctrl +/- 以图像中心缩放（滚轮那份在 openImageTab 里）。用捕获阶段，
  // 否则焦点还留在 Monaco 里时 Ctrl+- 会被编辑器的字体缩放吃掉
  window.addEventListener(
    "keydown",
    (e) => {
      if (!e.ctrlKey || e.altKey) return;
      if (e.key !== "-" && e.key !== "_" && e.key !== "+" && e.key !== "=") return;
      const p = activePreviews.get(activeId);
      const view = p ? ctxPreviews().get(p)?.img : undefined;
      if (!view) return;
      // 不 stop 的话，下面那个「界面字号」的捕获监听会接着跑，预览里按 Ctrl+- 会连整个界面一起缩小
      e.preventDefault();
      e.stopPropagation();
      const r = view.img.getBoundingClientRect();
      const step = e.key === "-" || e.key === "_" ? 1 / 1.25 : 1.25;
      imgZoom(view, view.scale * step, r.left + r.width / 2, r.top + r.height / 2);
    },
    true
  );

  // 图片预览还停在「铺满」状态时跟着窗口重算（手动缩放过的保持不动，别把人缩放位置弄丢）
  window.addEventListener("resize", () => {
    for (const pv of allPreviews()) {
      if (pv.img && Math.abs(pv.img.scale - pv.img.fit) < 1e-3) imgFit(pv.img);
    }
  });

  window.addEventListener("keydown", (e) => {
    if (e.ctrlKey && e.key === "`") { e.preventDefault(); toggleTerm(); }
    if (e.ctrlKey && e.shiftKey && (e.key === "P" || e.key === "p")) {
      e.preventDefault();
      void showCommandPalette();
      return;
    }
    if (e.ctrlKey && !e.shiftKey && (e.key === "p" || e.key === "P")) {
      e.preventDefault();
      void quickOpen();
      return;
    }
    if (e.ctrlKey && e.shiftKey && (e.key === "v" || e.key === "V")) {
      const t = e.target as HTMLElement | null;
      if (t && typeof t.closest === "function" && t.closest("#term-col, input, textarea")) return; // 终端/输入框里这个键是粘贴
      e.preventDefault();
      toggleMdPreview();
      return;
    }
    // 标签：Ctrl+W 关、Ctrl+Tab / Ctrl+Shift+Tab 切换、Ctrl+1~9 跳
    if (e.ctrlKey && !e.shiftKey && (e.key === "w" || e.key === "W")) {
      e.preventDefault();
      const cur = activeTabPath();
      if (cur) void closeTab(cur);
      return;
    }
    if (e.ctrlKey && e.key === "Tab") {
      e.preventDefault();
      const paths = allTabPaths();
      const i = paths.indexOf(activeTabPath() ?? "");
      if (paths.length > 1) {
        const next = (i + (e.shiftKey ? paths.length - 1 : 1)) % paths.length;
        activateTab(paths[next]);
        renderTabs(paths[next]);
      }
      return;
    }
    if (e.ctrlKey && !e.shiftKey && !e.altKey && /^[1-9]$/.test(e.key)) {
      const p = allTabPaths()[Number(e.key) - 1];
      if (p) {
        e.preventDefault();
        activateTab(p);
        renderTabs(p);
      }
      return;
    }
    // 焦点不在编辑器里时 Monaco 收不到 Ctrl+S，这里补一下（在编辑器里就让它自己存，别存两次）
    if (e.ctrlKey && !e.shiftKey && (e.key === "s" || e.key === "S")) {
      const t = e.target as HTMLElement | null;
      if (t && typeof t.closest === "function" && t.closest("#editor")) return;
      e.preventDefault();
      void saveCurrent();
    }
  });

  $<HTMLSpanElement>("#st-enc").onclick = () => void pickEncoding();
  $<HTMLSpanElement>("#st-md").onclick = () => toggleMdPreview();
  $<HTMLSpanElement>("#st-ws").onclick = () => {
    const d = editor.current();
    if (d && isWsFile(d.path)) void openRoot(d.path);
  };
  $<HTMLButtonElement>("#tab-md").onclick = () => toggleMdPreview();
  // 自定义标题栏的三个按钮（SVG 自绘，跟其它图标同一套笔画）
  const WIN_ICON = {
    min: '<svg viewBox="0 0 12 12"><path d="M2 6h8"/></svg>',
    max: '<svg viewBox="0 0 12 12"><rect x="2.4" y="2.4" width="7.2" height="7.2" rx="0.8"/></svg>',
    restore: '<svg viewBox="0 0 12 12"><rect x="2" y="4" width="6" height="6" rx="0.8"/><path d="M4 4V2.8h5.2V8H8"/></svg>',
    close: '<svg viewBox="0 0 12 12"><path d="M2.6 2.6l6.8 6.8M9.4 2.6l-6.8 6.8"/></svg>',
  };
  const win = getCurrentWindow();
  const btnMin = $<HTMLButtonElement>("#win-min");
  const btnMax = $<HTMLButtonElement>("#win-max");
  const btnClose = $<HTMLButtonElement>("#win-close");
  btnMin.innerHTML = WIN_ICON.min;
  btnMax.innerHTML = WIN_ICON.max;
  btnClose.innerHTML = WIN_ICON.close;
  btnMin.onclick = () => void win.minimize();
  btnMax.onclick = () => void win.toggleMaximize();
  btnClose.onclick = () => void win.close();
  // 标题栏自己管拖动和双击。不用 data-tauri-drag-region：它一按下就进系统移动循环，
  // 把第二次点击吃掉，双击最大化就永远不触发。改成移动超过 4px 才开始拖。
  const titlebar = $<HTMLDivElement>("#titlebar");
  let pend: { x: number; y: number } | null = null;
  let lastDown = 0;
  titlebar.addEventListener("pointerdown", (e) => {
    const t = e.target as HTMLElement;
    if (e.button !== 0 || t.closest("#brand") || t.closest("#winbtns")) return;
    const now = Date.now();
    if (now - lastDown < 400) {
      lastDown = 0;
      pend = null;
      void win.toggleMaximize();
      return;
    }
    lastDown = now;
    pend = { x: e.clientX, y: e.clientY };
  });
  titlebar.addEventListener("pointermove", (e) => {
    if (!pend) return;
    if (Math.abs(e.clientX - pend.x) + Math.abs(e.clientY - pend.y) < 4) return;
    lastDown = 0;
    pend = null;
    void dragWindow(e);
  });
  const endDrag = () => {
    pend = null;
  };
  // 最大化时拖动：先还原，把窗口摆到鼠标下面再接着拖（Windows / VS Code 就是这样）
  const dragWindow = async (e: PointerEvent) => {
    if (!(await win.isMaximized().catch(() => false))) {
      await win.startDragging();
      return;
    }
    const ratio = e.clientX / window.innerWidth; // 鼠标在标题栏里的横向比例
    const curX = window.screenX + e.clientX;
    const curY = window.screenY + e.clientY;
    const barY = e.clientY; // 鼠标在标题栏中的纵向偏移，还原后保持不变
    await win.unmaximize();
    const sz = await win.innerSize();
    const w = sz.width / window.devicePixelRatio;
    await win.setPosition(new LogicalPosition(Math.round(curX - ratio * w), Math.round(curY - barY)));
    await win.startDragging();
  };
  titlebar.addEventListener("pointerup", endDrag);
  titlebar.addEventListener("pointercancel", endDrag);
  // 最大化时把图标换成"还原"，并去掉圆角留白
  const syncMaxIcon = async () => {
    const maxed = await win.isMaximized().catch(() => false);
    btnMax.innerHTML = maxed ? WIN_ICON.restore : WIN_ICON.max;
    document.body.classList.toggle("maximized", maxed);
  };
  void syncMaxIcon();
  await win.onResized(() => void syncMaxIcon());

  $<HTMLButtonElement>("#brand").onclick = (ev) => {
    ev.stopPropagation();
    if (!$("#ctxmenu").classList.contains("hidden")) {
      hideMenu();
      return;
    }
    const r = $<HTMLButtonElement>("#brand").getBoundingClientRect();
    $("#brand").classList.add("open");
    showMenu(r.left, r.bottom + 2, mainMenu());
  };

  // 关窗前把没保存的改动问一遍，别直接丢
  await getCurrentWindow().onCloseRequested(async (ev) => {
    if (closing) {
      // 已经在走了（连点 ✕ / 保存还在跑）：这一下不算数，别叠第二个弹框
      ev.preventDefault();
      return;
    }
    const dirty = editor.dirtyDocs();
    if (!dirty.length) return;
    ev.preventDefault();
    if (!settings.confirmClose) {
      closing = true;
      await getCurrentWindow().destroy();
      return;
    }
    closing = true;
    try {
      const names = dirty.map((d) => baseName(d.path)).join("、");
      const r = await ask("未保存的更改", `以下文件尚未保存：${names}`, [
        { label: "全部保存并关闭", value: "save", primary: true },
        { label: "不保存", value: "discard" },
        { label: "取消", value: "cancel" },
      ]);
      if (r === "cancel") return;
      if (r === "save") {
        // 逐个存，带进度：远端保存可能要等一整个往返，不能只给一个“卡住了”的感觉
        let lastError = "";
        for (let i = 0; i < dirty.length; i++) {
          const d = dirty[i];
          setMsg(`正在保存 ${i + 1}/${dirty.length}：${baseName(d.path)}`);
          await withTimeout(saveDoc(d), CLOSE_SAVE_TIMEOUT, `保存「${baseName(d.path)}」`).catch((e) => {
            lastError = String(e);
          });
        }
      }
      // 还有脏文件（保存失败 / 超时 / 刚才选了不保存）：问一句，而不是不声不响地关上
      const left = editor.dirtyDocs();
      if (left.length) {
        const go = await ask(
          "仍有未保存的更改",
          `${left.map((d) => `「${baseName(d.path)}」`).join("、")} 未保存。` +
            (lastError ? `<br/><span style="color:var(--fg-faint)">${lastError}</span>` : "") +
            `<br/><br/>仍然关闭会丢弃这些改动（本机文件会保留在崩溃快照里，下次启动可以恢复）。`,
          [
            { label: "取消", value: "cancel", primary: true },
            { label: "仍然关闭", value: "close" },
          ]
        );
        if (go !== "close") return;
      }
      await getCurrentWindow().destroy();
    } finally {
      closing = false;
    }
  });

  // 捕获阶段：Monaco / xterm 会在自己的 mousedown 里 stopPropagation，
  // 挂在冒泡阶段的话，点编辑器或终端里的东西菜单就关不掉（只能按 Esc）
  document.addEventListener(
    "mousedown",
    (e) => {
      const m = $("#ctxmenu");
      if (m.classList.contains("hidden")) return;
      const t = e.target as HTMLElement | null;
      if (!t || typeof t.closest !== "function") return hideMenu();
      if (t.closest("#brand")) return; // 品牌名自己按开关处理，见下面的 onclick
      if (!t.closest("#ctxmenu")) hideMenu();
    },
    true
  );
  // 点别的窗口/Alt+Tab 回来也别留着菜单
  window.addEventListener("blur", () => hideMenu());
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hideMenu();
    if (e.key === "Escape") closeModal();
    // 预览是独立标签了：Esc 就是「关掉当前这个预览标签」，和 ✕ 一样
    if (e.key === "Escape" && activePreviews.get(activeId)) {
      const p = activePreviews.get(activeId)!;
      const pv = ctxPreviews().get(p);
      if (pv && pv.kind !== "text") void closeTab(p);
    }
  });

  // 资源管理器键盘：F2 改名、Delete 删除。
  // 点文件会打开它、焦点跑到 Monaco，所以不能看 activeElement，得看"最后一次点是哪儿"
  document.addEventListener("mousedown", (e) => {
    if (!(e.target as HTMLElement).closest("#tree")) treeFocus = false;
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key !== "F2" && e.key !== "Delete") return;
    if (!treeFocus || sel.size === 0) return;
    const a = document.activeElement as HTMLElement | null;
    const typing = !!a && (a.tagName === "INPUT" || a.tagName === "TEXTAREA" || a.isContentEditable);
    if (e.key === "F2") {
      e.preventDefault();
      e.stopPropagation();
      if (sel.size > 1) { setMsg("重命名仅支持单个文件"); return; }
      void renameEntry([...sel][0]);
    } else {
      if (typing) return; // 在编辑器/终端/输入框里按 Delete 应该删字符
      e.preventDefault();
      e.stopPropagation();
      void deleteEntry([...sel]);
    }
  });

  // 资源管理器键盘：Ctrl+C / Ctrl+X / Ctrl+V。粘贴目标见 pasteTarget()
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    if (!treeFocus || !root) return;
    const k = e.key.toLowerCase();
    if (k === "v") {
      e.preventDefault();
      const dir = pasteTarget();
      if (dir) void pasteInto(dir);
      return;
    }
    if ((k !== "c" && k !== "x") || sel.size === 0) return;
    e.preventDefault();
    setClip([...sel], k === "x");
  });

  // 缩放放在捕获阶段：编辑器聚焦时 Monaco 会先把按键吃掉，捕获能保证我们先处理
  document.addEventListener("keydown", (e) => {
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    if (e.key === "=" || e.key === "+") { e.preventDefault(); e.stopPropagation(); bumpFont(1); }
    else if (e.key === "-" || e.key === "_") { e.preventDefault(); e.stopPropagation(); bumpFont(-1); }
    else if (e.key === "0") { e.preventDefault(); e.stopPropagation(); bumpFont("reset"); }
  }, true);

  // 从资源管理器把文件拖进窗口 → 直接打开（不需要先打开工作区；路径是系统给的绝对路径）
  await getCurrentWebview().onDragDropEvent((e) => {
    if (e.payload.type !== "drop") return;
    // 拖进来的都是本机文件：当前标签连着 SSH 就先切到本机标签（连一个都没有就开一个），
    // 否则本地路径会被送到远端去读
    if (host !== null) localTargetCtx();
    for (const p of e.payload.paths) {
      if (isWsFile(p)) void openLocalEntryTab(p); // 拖进来的 .code-workspace 当工作区开，不是当文本看
      else void openLocalFile(p);
    }
  });

  await listen<{ path: string; line?: number; external?: boolean }>("bridge:open", (e) => {
    // 相对路径按工作区根算，别落到编辑器进程的 cwd 上
    const p = e.payload.path.replace(/\\/g, "/");
    // 资源管理器右键「用 NifeCode 打开」转过来的：按标签的规矩开（该新开就新开，不顶掉现在的标签）
    if (e.payload.external) return void openFromShell(p, { line: e.payload.line });
    // 本机盘符 / UNC 路径远端的机器上不存在：站在 SSH 标签上时先站回它所属的那个本机标签
    if (/^[A-Za-z]:\//.test(p) || p.startsWith("//")) return void openLocalFile(p, e.payload.line, false);
    const abs = p.startsWith("/");
    // focus = false：agent 改完文件调 /open 是"给你看"，不能把焦点从你手上抢走
    void openFile((abs || !root ? p : joinPath(root, p)).replace(/\\/g, "/"), e.payload.line, false);
  });
  // 外面（agent）要保存文件：写完把结果回给 Rust，HTTP 那边才回 200/500
  await listen<{ path?: string }>("bridge:save", async (e) => {
    const want = e.payload?.path;
    // 没给路径：所有项目里的脏文档（一份缓冲只存一次）
    const targets: Doc[] = want ? [] : editor.dirtyDocs();
    if (want) {
      const d = docAnywhere(want) ?? editor.docsFor(openAs(want));
      if (d) targets.push(d);
    }
    const saved: string[] = [];
    const errors: { path: string; error: string }[] = [];
    for (const d of targets) {
      try {
        await saveDoc(d);
        saved.push(d.path);
      } catch (err) {
        errors.push({ path: d.path, error: String(err) });
      }
    }
    if (want && !targets.length) errors.push({ path: want, error: "没有打开这个文件" });
    if (saved.length) setMsg(`已由 Agent 保存 ${saved.length} 个文件`);
    await invoke("bridge_save_result", { res: { ok: errors.length === 0, saved, errors } }).catch(() => {});
  });
  await listen<{ path: string }>("bridge:workspace", (e) => {
    // 切工作区是本机动作：新开（或复用）一个本机标签，不把当前标签换掉；SSH 标签更是碰不得
    void openLocalEntryTab(e.payload.path);
  });
  await listen<{ path: string; oldContent?: string; newContent: string }>("bridge:diff", async (e) => {
    setMsg(`Agent 修改提案：${baseName(e.payload.path)}`);
    const cur = editor.docsFor(e.payload.path) ?? docAnywhere(e.payload.path);
    let old = e.payload.oldContent ?? (cur ? cur.model.getValue() : "");
    if (!e.payload.oldContent && !cur) {
      // 文件没打开时，用磁盘上的当前内容作为对照
      old = await invoke<ReadFile>("read_file", { ...connArg(), path: e.payload.path, maxBytes: TEXT_HARD_MAX })
        .then((r) => r.content)
        .catch(() => "");
    }
    await openDiff(e.payload.path, old, e.payload.newContent);
  });

  // 远端链路贵：降频；窗口不可见时也别查
  setInterval(() => {
    if (document.hidden || offlineCtx()) return;
    void pollExternalChanges();
  }, host ? 10000 : 1200); // 远端一次轮询就是一次完整 ssh 往返，别太勤
  setInterval(() => {
    if (document.hidden || offlineCtx()) return; // 最小化时别一直跑 status
    const explorerOn = !$("#sidebar").classList.contains("collapsed") && !$("#tree").classList.contains("hidden");
    if ($("#scm").classList.contains("active") || explorerOn) void loadGit();
  }, 8000);
  // 文件树自动刷新：只 stat 根目录 + 已展开的目录，变了才重画
  setInterval(() => {
    if (document.hidden || offlineCtx()) return;
    if (!$("#tree").classList.contains("hidden")) void pollTree();
  }, host ? 5000 : 1500);
  setInterval(() => { void pushBridgeState(); }, 2000);
  setInterval(snapshotDirty, 3000);

  if (!root) setMsg("就绪。可从「文件 → 打开文件夹…」打开项目，或点击 🔌 连接 SSH");
  void restoreDirty();
  // 启动后静默查一次：只在主窗口、只在打包版。
  // 多开窗口时每个窗口都查一遍没意义（还会弹好几个框）；开发时每次热重载都查一次，纯属给 GitHub 添堵
  if (IS_MAIN && !import.meta.env.DEV) setTimeout(() => void checkUpdate(false), 6000);
}

// ---------- Diff（agent 提案审阅）----------
async function openDiff(path: string, oldText: string, newText: string, opts: { title?: string; apply?: boolean } = {}) {
  const host_ = document.createElement("div");
  // 放在 #main 里（而不是 body 上按 px 偏移）：只会盖住编辑器，标签栏和终端都还看得见；
  // 拖分隔条、开/关终端列时跟着自适应，不用手动算偏移。
  host_.style.cssText =
    "position:absolute;top:var(--h-tab);left:0;right:0;bottom:0;z-index:5;background:var(--bg);display:flex;flex-direction:column;";
  const bar = document.createElement("div");
  bar.style.cssText = "display:flex;gap:8px;align-items:center;padding:0 12px;min-height:34px;background:var(--bg-head);border-bottom:1px solid var(--line);font-size:12.5px;color:var(--fg-dim);";
  bar.innerHTML = `<span style="flex:1">${opts.title ?? "Agent 修改提案"}：${baseName(path)}</span>`;
  const ok = document.createElement("button");
  ok.textContent = "应用";
  ok.style.cssText = "background:var(--btn);color:#fff;border:0;padding:6px 15px;border-radius:4px;cursor:pointer;font-weight:500;";
  const no = document.createElement("button");
  no.textContent = "取消";
  no.style.cssText = "background:#2f2f2f;color:var(--fg-mid);border:0;padding:6px 15px;border-radius:4px;cursor:pointer;";
  if (opts.apply === false) ok.style.display = "none";
  bar.append(ok, no);
  const wrap = document.createElement("div");
  wrap.style.cssText = "flex:1;min-height:0;";
  host_.append(bar, wrap);
  $<HTMLDivElement>("#main").appendChild(host_);

  const { monaco } = await import("./editor");
  // 编辑器列窄的时候（终端占了右半边）左右对照会挤成一团，Monaco 会自己切成单栏内联模式
  const diff = monaco.editor.createDiffEditor(wrap, {
    theme: "nifecode",
    automaticLayout: true,
    renderSideBySide: true,
    useInlineViewWhenSpaceIsLimited: true,
    renderSideBySideInlineBreakpoint: 720,
    wordWrap: "on", // 窄列里长行不折行就被切掉，看不清改了什么
    unicodeHighlight: { ambiguousCharacters: settings.unicodeHighlight, nonBasicASCII: false },
  });
  // 两个项目里同路径的两个 diff 不能撞同一个模型 URI，带上项目 id
  const tag = `${activeId}/${path}`;
  const m1 = monaco.editor.createModel(oldText, undefined, monaco.Uri.parse(`inmemory://original/${tag}`));
  const m2 = monaco.editor.createModel(newText, undefined, monaco.Uri.parse(`inmemory://proposed/${tag}`));
  diff.setModel({ original: m1, modified: m2 });

  const done = () => { diff.dispose(); m1.dispose(); m2.dispose(); host_.remove(); };
  ok.onclick = async () => {
    // 写回哪台机器、用什么编码，看已经开着的那份文档；没打开就按当前标签 + UTF-8（Agent 给的也是 UTF-8 文本）
    const doc = docAnywhere(path) ?? editor.docsFor(path);
    const conn = doc ? { host: doc.host, port: doc.port } : connArg();
    const enc = doc?.encoding ?? "utf-8";
    await invoke("write_file", { ...conn, path, content: newText, encoding: enc }).catch((e) => setMsg(`写入失败：${e}`));
    await invoke<ReadFile>("read_file", { ...conn, path, maxBytes: TEXT_HARD_MAX }).then((res) => {
      if (doc) editor.reopenDoc(doc, res.content, res.mtime, res.encoding);
      else editor.reopen(path, res.content, res.mtime, res.encoding);
    }).catch(() => {});
    renderTabs(path);
    setMsg(`已应用 Agent 修改：${baseName(path)}`);
    done();
  };
  no.onclick = done;
  no.textContent = opts.apply === false ? "关闭" : "取消";
}

// ---------- 命令面板（最小版）----------
// ---------- Ctrl+P 快速打开 ----------
let fileCache: { key: string; list: string[] } | null = null;

async function listFiles(): Promise<string[]> {
  const c = curCtx();
  const roots = ctxRoots(c);
  const key = `${c.host ?? ""}|${roots.map((r) => r.path).join("|")}`;
  if (fileCache?.key === key) return fileCache.list;
  // 多根工作区：每个根各拉一份，拼成绝对路径（打开时直接能吃）
  const raw: string[] = [];
  for (const r of roots) {
    try {
      const rels = await invoke<string[]>("list_files", { host: c.host, port: c.port, root: r.path, max: 20000 });
      for (const p of rels) raw.push(joinPath(r.path, p.replace(/^\/+/, "")));
    } catch { /* 某个根列不出来不影响其它根 */ }
  }
  // files.exclude 里的东西在 VS Code 的 Ctrl+P 里也不会冒出来，这里一样
  const list = excludedList(raw);
  fileCache = { key, list };
  return list;
}

/** 子序列模糊匹配：先比文件名，再比整条路径 */
function fuzzyScore(path: string, q: string): number {
  const base = baseName(path).toLowerCase();
  const p = path.toLowerCase();
  if (!q) return 1;
  const i = base.indexOf(q);
  if (i === 0) return 100;
  if (i > 0) return 60;
  if (p.includes(q)) return 30;
  let k = 0;
  for (const ch of p) if (ch === q[k]) k++;
  return k === q.length ? 10 : 0;
}

async function quickOpen() {
  if (!root) { setMsg("请先打开文件夹"); return; }
  setMsg("正在收集文件");
  let all: string[];
  try {
    all = await listFiles();
  } catch (e) {
    setMsg(`无法列出文件：${e}`);
    return;
  }
  const m = $("#modal");
  m.querySelector(".title")!.textContent = `快速打开（${all.length} 个文件）`;
  const body = m.querySelector(".body") as HTMLDivElement;
  body.innerHTML = `<div class="pk-path"><input id="qo-input" spellcheck="false" placeholder="输入文件名或路径片段…" /></div><div id="qo-list" class="pk-list"></div>`;
  (m.querySelector(".actions") as HTMLDivElement).innerHTML = "";
  m.classList.remove("hidden");
  dropAskKeys(); // 面板自己管回车（回车 = 打开选中的文件），别接到上一个弹框的按钮
  const input = $<HTMLInputElement>("#qo-input");
  const box = $<HTMLDivElement>("#qo-list");
  input.focus();
  let rows: string[] = [];
  let sel = 0;

  const paint = () => {
    box.innerHTML = "";
    if (!rows.length) {
      box.innerHTML = `<div class="pk-empty">没有匹配的文件</div>`;
      return;
    }
    rows.forEach((p, i) => {
      const row = document.createElement("div");
      row.className = "pk-row" + (i === sel ? " sel" : "");
      row.innerHTML = `<span class="ico">${iconSvg(iconFor(baseName(p), false, false))}</span><span class="name"></span>`;
      row.querySelector(".name")!.textContent = wsRelPath(p);
      row.onmousedown = (ev) => { ev.preventDefault(); sel = i; void pick(); };
      box.appendChild(row);
    });
    (box.children[sel] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
  };
  const refresh = () => {
    const q = input.value.trim().toLowerCase();
    rows = all
      .map((p) => [p, fuzzyScore(wsRelPath(p), q)] as [string, number])
      .filter(([, s]) => s > 0)
      .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length || a[0].localeCompare(b[0]))
      .slice(0, 200)
      .map(([p]) => p);
    sel = 0;
    paint();
  };
  const pick = async () => {
    const p = rows[sel];
    closeModal();
    if (!p) return;
    await openFile(p);
  };
  input.oninput = refresh;
  input.onkeydown = (e) => {
    if (e.key === "Escape") { closeModal(); return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!rows.length) return;
      sel = (sel + (e.key === "ArrowDown" ? 1 : rows.length - 1)) % rows.length;
      paint();
    } else if (e.key === "Enter") {
      e.preventDefault();
      void pick();
    }
  };
  refresh();
}

async function showCommandPalette() {
  // 不能 await：命令面板要靠下面挂的 input.onkeydown 吃回车，await 到这里弹框已经关了
  void ask(
    "命令面板",
    `<input id="pal-input" placeholder="输入命令…" />
     <div id="pal-list" style="margin-top:10px;font-size:12.5px;color:var(--fg-faint);line-height:1.9">
       1. 打开文件夹<br/>2. SSH 连接<br/>3. 断开 SSH<br/>4. 新建终端<br/>5. 保存当前文件<br/>6. 端口转发<br/>7. 设置<br/>8. 关于
     </div>`,
    [{ label: "取消", value: "cancel" }]
  );
  dropAskKeys(); // 回车由下面自己处理（回车 = 跑命令，不是关弹框）
  const input = $("#modal #pal-input") as HTMLInputElement | null;
  input?.addEventListener("keydown", (e) => {
    if (e.key !== "Enter") return;
    const v = input.value.trim().toLowerCase();
    closeModal();
    if (v.includes("ssh") && v.includes("断")) disconnect();
    else if (v.includes("ssh")) document.querySelector<HTMLButtonElement>('#activity button[data-act="ssh"]')?.click();
    else if (v.includes("文件夹") || v.includes("folder")) void openFolderDialog();
    else if (v.includes("终端") || v.includes("term")) { showTerm(true); void terms.newTerminal(); }
    else if (v.includes("保存") || v.includes("save")) void saveCurrent();
    else if (v.includes("转发") || v.includes("forward")) void addForward();
    else if (v.includes("关于") || v.includes("about") || v.includes("版本")) void showAbout();
    else if (v.includes("设置") || v.includes("setting")) void showSettings();
  });
}

void boot();
