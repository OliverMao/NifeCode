// SPDX-License-Identifier: GPL-3.0-or-later
// Copyright (C) 2026 OliverMao — NifeCode, 见仓库根目录 LICENSE
// 只装用得到的部分：整包 monaco 会带上 80 多种语言的注册代码，冷启动白白多解析几 MB。
// Shortcut: LANG 表里没有的语言（如 purebasic、systemverilog）退化成纯文本，
// 要加语言就在下面补一行 contribution + LANG 表。
import * as monaco from "monaco-editor/esm/vs/editor/editor.api";
import "monaco-editor/esm/vs/editor/edcore.main"; // 编辑器功能：查找 / 折叠 / 补全 / 对照…
import editorWorker from "monaco-editor/esm/vs/editor/editor.worker?worker";
// 走语言服务（各自 worker）的四种
import "monaco-editor/esm/vs/language/json/monaco.contribution";
import "monaco-editor/esm/vs/language/css/monaco.contribution";
import "monaco-editor/esm/vs/language/html/monaco.contribution";
import "monaco-editor/esm/vs/language/typescript/monaco.contribution";
// 只有高亮的语言，和下面 LANG 表一一对应。
// 注意：能用上语言服务的那几个（ts/js/html/css…）也必须在这里注册 id——
// vs/language/* 只装服务，不注册语言名，以前是靠整包导入基本语言表把 id 带进来的
import "monaco-editor/esm/vs/basic-languages/typescript/typescript.contribution";
import "monaco-editor/esm/vs/basic-languages/javascript/javascript.contribution";
import "monaco-editor/esm/vs/basic-languages/html/html.contribution";
import "monaco-editor/esm/vs/basic-languages/css/css.contribution";
import "monaco-editor/esm/vs/basic-languages/scss/scss.contribution";
import "monaco-editor/esm/vs/basic-languages/less/less.contribution";
import "monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution";
import "monaco-editor/esm/vs/basic-languages/python/python.contribution";
import "monaco-editor/esm/vs/basic-languages/rust/rust.contribution";
import "monaco-editor/esm/vs/basic-languages/go/go.contribution";
import "monaco-editor/esm/vs/basic-languages/java/java.contribution";
import "monaco-editor/esm/vs/basic-languages/cpp/cpp.contribution"; // 同时注册 c 和 cpp
import "monaco-editor/esm/vs/basic-languages/csharp/csharp.contribution";
import "monaco-editor/esm/vs/basic-languages/php/php.contribution";
import "monaco-editor/esm/vs/basic-languages/ruby/ruby.contribution";
import "monaco-editor/esm/vs/basic-languages/shell/shell.contribution";
import "monaco-editor/esm/vs/basic-languages/powershell/powershell.contribution";
import "monaco-editor/esm/vs/basic-languages/yaml/yaml.contribution";
import "monaco-editor/esm/vs/basic-languages/ini/ini.contribution";
import "monaco-editor/esm/vs/basic-languages/xml/xml.contribution";
import "monaco-editor/esm/vs/basic-languages/sql/sql.contribution";
import "monaco-editor/esm/vs/basic-languages/kotlin/kotlin.contribution";
import "monaco-editor/esm/vs/basic-languages/swift/swift.contribution";
import "monaco-editor/esm/vs/basic-languages/lua/lua.contribution";
import "monaco-editor/esm/vs/basic-languages/dart/dart.contribution";
import "monaco-editor/esm/vs/basic-languages/dockerfile/dockerfile.contribution";
import jsonWorker from "monaco-editor/esm/vs/language/json/json.worker?worker";
import cssWorker from "monaco-editor/esm/vs/language/css/css.worker?worker";
import htmlWorker from "monaco-editor/esm/vs/language/html/html.worker?worker";
import tsWorker from "monaco-editor/esm/vs/language/typescript/ts.worker?worker";

self.MonacoEnvironment = {
  getWorker(_id: string, label: string) {
    if (label === "json") return new jsonWorker();
    if (label === "css" || label === "scss" || label === "less") return new cssWorker();
    if (label === "html" || label === "handlebars" || label === "razor") return new htmlWorker();
    if (label === "typescript" || label === "javascript") return new tsWorker();
    return new editorWorker();
  },
};

// 没有项目上下文时 TS 语义校验会满天红，先关掉；语法错误仍然提示
monaco.languages.typescript.typescriptDefaults.setDiagnosticsOptions({
  noSemanticValidation: true,
  noSyntaxValidation: false,
});
monaco.languages.typescript.javascriptDefaults.setDiagnosticsOptions({
  noSemanticValidation: true,
  noSyntaxValidation: false,
});

const LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  json: "json", jsonc: "json", html: "html", htm: "html", css: "css", scss: "scss", less: "less",
  md: "markdown", markdown: "markdown", py: "python", rs: "rust", go: "go", java: "java",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", hpp: "cpp", cs: "csharp", php: "php", rb: "ruby",
  sh: "shell", bash: "shell", zsh: "shell", ps1: "powershell", psm1: "powershell",
  yml: "yaml", yaml: "yaml", toml: "ini", ini: "ini", conf: "ini", xml: "xml", svg: "xml",
  sql: "sql", kt: "kotlin", swift: "swift", lua: "lua", dart: "dart", vue: "html",
  dockerfile: "dockerfile", txt: "plaintext", log: "plaintext",
  // 这些配置文件的注释就是 `#`，挂到 ini 上就能用 Ctrl+/ 注释了（落到 plaintext 时 Monaco 没有注释符，按了没反应）
  env: "ini", gitignore: "ini", dockerignore: "ini", npmrc: "ini", editorconfig: "ini", properties: "ini",
};

export function languageOf(path: string): string {
  const base = path.split(/[\\/]/).pop()!.toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  const ext = base.includes(".") ? base.split(".").pop()! : "";
  return LANG[ext] ?? "plaintext";
}

/**
 * 能当文本打开的扩展名。**按后缀名判定，不看内容**：
 * 8MB 以上的文件走只读预览时，不能先把二进制整份传下来再靠嗅探悔悟。
 * LANG 表里的全算文本，再加上常见纯文本 / 配置 / 日志 / 补丁类扩展名；
 * 没有点的文件名（Dockerfile、Makefile、LICENSE…）走到的“ext”就是整个文件名。
 */
export const TEXT_EXTS = new Set<string>([
  ...Object.keys(LANG),
  // 纯文本 / 数据
  "text", "csv", "tsv", "srt", "vtt", "ass", "ssa", "diff", "patch", "tex", "bib", "rst", "adoc", "org",
  // 脚本 / 配置（很多没有语法高亮，但绝对是文本）
  "cmd", "bat", "fish", "zshrc", "bashrc", "profile", "htaccess", "lock", "cfg", "conf", "config", "toml",
  "gradle", "cmake", "mk", "mak", "in", "tpl", "hbs", "ejs", "j2", "jinja", "nginx", "service", "rules",
  // 各种“其实都是文本”的源码/配置格式
  "mdx", "svelte", "astro", "graphql", "gql", "proto", "tf", "tfvars", "hcl", "nix", "http", "rest", "sol",
  "zig", "nim", "asm", "s", "ipynb", "gitattributes", "gitmodules", "npmignore", "vscodeignore",
  "spec", "desktop", "csproj", "fsproj", "sln", "props", "targets", "plist", "xaml", "resx", "map",
  // 常见无扩展名文件
  "makefile", "license", "readme", "changelog", "authors", "notice", "copying", "procfile", "gemfile",
]);

/**
 * 明确不当文本打开的扩展名：压缩包 / 可执行体 / 音频 / 字体 / 数据库 / 磁盘镜像…
 * 图片、Office、PDF、视频有专门的预览标签，在 `openFile` 里比这里先匹配，不重复列。
 */
export const BINARY_EXTS = new Set<string>([
  // 压缩包 / 安装包
  "zip", "7z", "rar", "tar", "gz", "tgz", "bz2", "tbz", "xz", "txz", "zst", "lz", "lz4", "cab", "iso", "dmg", "pkg", "deb", "rpm", "snap", "appx", "msix", "apk", "ipa", "jar", "war", "ear",
  // 可执行 / 库 / 中间产物
  "exe", "dll", "so", "dylib", "a", "lib", "o", "obj", "bin", "dat", "class", "pyc", "pyo", "pdb", "sys", "com", "msi", "scr", "efi", "wasm", "node", "ko", "rlib", "rmeta", "nupkg",
  // 图片里没做预览的那些
  "tif", "tiff", "heic", "heif", "avif", "jxl", "psd", "xcf", "raw", "cr2", "nef", "arw", "dng", "cur",
  // 音频
  "mp3", "wav", "flac", "aac", "m4a", "opus", "wma", "aiff", "aif", "mid", "midi", "amr", "ape",
  // 视频里没做预览的那些
  "mpeg", "mpg", "wmv", "flv", "f4v", "3gp", "3g2", "m2ts", "vob", "asf", "rmvb", "divx",
  // 字体 / 数据库 / 镜像 / 其它
  "ttf", "otf", "woff", "woff2", "eot", "db", "sqlite", "sqlite3", "mdb", "accdb", "idx", "ldb", "sst", "vmdk", "vhd", "vhdx", "qcow2", "ova", "ovf", "mem", "pt", "pth", "onnx", "safetensors", "ckpt", "h5", "pkl", "npz", "npy",
  // 表格 / 演示 / 文档类（docx/pptx 有专门预览，这几个没有）：都是 zip 容器
  "xlsx", "xls", "xlsm", "xlsb", "odt", "ods", "odp", "pages", "numbers", "key",
]);

// 日志里重定向出来的终端颜色码（ESC[0;36m 之类）在 Monaco 里只是一串奇怪符号，看着没法读。
// 打开纯文本时去掉（设置里可以关掉）；去掉之后文件已不是原样，保存会把这些颜色码从磁盘上一并写掉。
// shortcut: 只认 ANSI 转义序列，CR 覆盖/退格那种进度条残留不管，真遇到再说。
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]|\x1b/g;

export function stripAnsi(text: string): string {
  return text.includes("\x1b") ? text.replace(ANSI_RE, "") : text;
}

// 文本里的超链接：Ctrl+点击能点（URL 最后交回宿主，和终端 Ctrl+点击同一个入口）
const URL_RE = /https?:\/\/[^\s"'`<>()\[\]]+/g;

monaco.languages.registerLinkProvider("*", {
  provideLinks(model) {
    // 链接计算会扫全文，而 monaco 每次 Ctrl+悬停都会调一次：内容没改就直接复用上次的结果
    const cached = linkCache.get(model);
    if (cached && cached.version === model.getVersionId()) return { links: cached.links };
    const links: monaco.languages.ILink[] = [];
    const lines = model.getLinesContent();
    for (let i = 0; i < lines.length; i++) {
      URL_RE.lastIndex = 0;
      for (let m; (m = URL_RE.exec(lines[i])); ) {
        const url = m[0].replace(/[.,;:!?]+$/, ""); // 句末标点不算链接
        links.push({
          range: { startLineNumber: i + 1, startColumn: m.index + 1, endLineNumber: i + 1, endColumn: m.index + url.length + 1 },
          url,
          tooltip: "Ctrl+点击打开链接",
        });
      }
    }
    linkCache.set(model, { version: model.getVersionId(), links });
    return { links };
  },
});

const linkCache = new WeakMap<monaco.editor.ITextModel, { version: number; links: monaco.languages.ILink[] }>();

export interface Doc {
  key: string; // 资源身份：主机|端口|路径。同一台机器上的同一个路径只有一份缓冲
  path: string;
  model: monaco.editor.ITextModel;
  mtime: number;
  savedVersion: number;
  readOnly: boolean;
  host: string | null; // 打开它时连的是哪台机器（切上下文也不会写错地方）
  port: number;
  encoding: string; // 打开时的编码（utf-8 / gbk / utf-16le…），保存时按它写回
  ansi: boolean; // 打开时内容里的 ANSI 转义序列被去掉了（保存会把它们写掉）
  ctxs: Set<string>; // 这一份缓冲挂在哪几个项目标签里（关掉一边，另一边还开着）
}

/**
 * 文档的身份是「资源」（主机 + 端口 + 路径），不是裸路径：
 * 两台 SSH 机器上的 /home/u/a.ts 是两个文件，必须各开一份，否则内容会串台。
 * 同一台机器上的同一个文件被两个项目打开时共用一份缓冲（各在一份标签里），
 * 免得两个缓冲区互相覆盖。项目（上下文）只决定「标签栏里看得到哪些」。
 */
export class EditorHost {
  private ed: monaco.editor.IStandaloneCodeEditor;
  // 每个上下文（本机项目标签 / 每个 SSH 连接）各一份标签表，切换标签不会串台
  private ctx = "";
  private maps = new Map<string, Map<string, Doc>>();
  // model -> Doc：current() 每次击键都会调，别再展平所有上下文的数组去找
  private byModel = new Map<monaco.editor.ITextModel, Doc>();
  // 资源身份 -> Doc：同一个文件在两个项目里开着时，只有一份模型/缓冲
  private byKey = new Map<string, Doc>();
  private minimapPref = true;
  private ansiPref = true; // 打开纯文本时去掉 ANSI 颜色码（设置里可关）
  private actives = new Map<string, string>(); // 每个上下文最后看的是哪个文件
  private views = new Map<string, monaco.editor.ICodeEditorViewState | null>(); // 光标/滚动位置

  /** 当前上下文的文档表（标签栏只看这个） */
  private get docs(): Map<string, Doc> {
    return this.docsIn(this.ctx);
  }

  private docsIn(id: string): Map<string, Doc> {
    let m = this.maps.get(id);
    if (!m) {
      m = new Map();
      this.maps.set(id, m);
    }
    return m;
  }

  /** 资源身份：本机不区分大小写（Windows），远端按原样比（linux 上 a.ts 和 A.ts 是两个文件） */
  private static keyOf(host: string | null, port: number, path: string): string {
    const p = host === null ? path.toLowerCase() : path;
    return `${host ?? ""}|${port}|${p}`;
  }

  /** 把一份缓冲挂到某个项目下（同一个文件可以被两个项目挂着） */
  private link(d: Doc, id = this.ctx) {
    this.docsIn(id).set(d.path, d);
    d.ctxs.add(id);
  }

  private unlink(d: Doc, id = this.ctx) {
    const m = this.maps.get(id);
    if (m?.get(d.path) === d) m.delete(d.path);
    d.ctxs.delete(id);
  }

  /** 所有上下文里开着的文档（一份缓冲只出现一次，即使两个项目都开着它） */
  allDocs(): Doc[] {
    return [...this.byKey.values()];
  }

  /** 切到某个上下文：记住这边的光标位置，换成那边的文件（那边没开文件就空着） */
  setCtx(id: string) {
    if (id === this.ctx) return;
    const cur = this.current();
    if (cur) this.actives.set(this.ctx, cur.path);
    this.views.set(this.ctx, this.ed.saveViewState());
    this.ctx = id;
    const p = this.actives.get(id);
    const d = p ? this.docs.get(p) : undefined;
    this.ed.setModel(d ? d.model : null);
    if (d) {
      this.ed.updateOptions({ readOnly: d.readOnly });
      const v = this.views.get(id);
      if (v) this.ed.restoreViewState(v);
    }
  }

  /** 上下文被关掉：把它的模型全释放，别留着占内存（还被别的项目挂着的只摘标签） */
  dropCtx(id: string) {
    const m = this.maps.get(id);
    if (!m) return;
    if (this.ctx === id) {
      this.ed.setModel(null);
      this.ctx = "";
      this.maps.set("", new Map());
      this.actives.delete("");
    }
    for (const d of m.values()) {
      d.ctxs.delete(id);
      if (d.ctxs.size) continue; // 别的项目还开着它，缓冲不能丢
      if (this.ed.getModel() === d.model) this.ed.setModel(null);
      this.release(d);
    }
    this.maps.delete(id);
    this.actives.delete(id);
  }

  /** 没人用了：模型和身份一起放掉 */
  private release(d: Doc) {
    this.byModel.delete(d.model);
    this.byKey.delete(d.key);
    d.model.dispose();
  }
  constructor(
    el: HTMLElement,
    onDirty: (path: string, dirty: boolean) => void,
    onCursor: (line: number, col: number) => void,
    onSave: () => void,
    onLink: (text: string) => void,
  ) {
    // 链接的 Ctrl+点击最终走到这里；只认 http(s)，别的返回 false 交回 monaco 默认处理
    monaco.editor.registerLinkOpener({
      open: (res) => {
        const text = res.toString(true);
        if (!/^https?:\/\//i.test(text)) return false;
        onLink(text);
        return true;
      },
    });
    // 接入 App 的配色（见 style.css 的 :root）：编辑器底色不再是 Monaco 的 #1e1e1e，
    // 否则会和侧栏 / 标签栏差一档，看着像两块拼在一起
    monaco.editor.defineTheme("nifecode", {
      base: "vs-dark",
      inherit: true,
      rules: [
        { token: "comment", foreground: "6f7379", fontStyle: "italic" },
        { token: "string", foreground: "b5cea8" },
        { token: "keyword", foreground: "c586c0" },
        { token: "number", foreground: "d7ba7d" },
        { token: "type", foreground: "4ec9b0" },
        { token: "function", foreground: "dcdcaa" },
        { token: "variable", foreground: "d7d9dd" },
      ],
      colors: {
        "editor.background": "#1a1a1a",
        "editor.foreground": "#d7d9dd",
        "editorLineNumber.foreground": "#5a5f66",
        "editorLineNumber.activeForeground": "#b9bcc2",
        "editor.lineHighlightBackground": "#ffffff0a",
        "editor.selectionBackground": "#6b8fe847",
        "editor.inactiveSelectionBackground": "#6b8fe826",
        "editorCursor.foreground": "#8fb0f5",
        "editorIndentGuide.background1": "#2a2a2a",
        "editorIndentGuide.activeBackground1": "#3a3a3a",
        "editorWhitespace.foreground": "#3a3a3a",
        "editorGutter.background": "#1a1a1a",
        "minimap.background": "#1a1a1a",
        "editorWidget.background": "#2b2b2b",
        "editorWidget.border": "#3a3a3a",
        "editorSuggestWidget.background": "#2b2b2b",
        "editorSuggestWidget.border": "#3a3a3a",
        "editorSuggestWidget.selectedBackground": "#363636",
        "editorHoverWidget.background": "#2b2b2b",
        "editorHoverWidget.border": "#3a3a3a",
        "input.background": "#232324",
        "input.border": "#3a3a3a",
        "focusBorder": "#6b8fe8",
        "scrollbarSlider.background": "#ffffff1f",
        "scrollbarSlider.hoverBackground": "#ffffff33",
        "scrollbarSlider.activeBackground": "#ffffff40",
        "editorOverviewRuler.border": "#00000000",
      },
    });
    this.ed = monaco.editor.create(el, {
      theme: "nifecode",
      automaticLayout: true,
      fontSize: 13,
      fontFamily: 'Consolas, "Cascadia Mono", "Microsoft YaHei Mono", monospace',
      minimap: { enabled: true, renderCharacters: false, maxColumn: 90 },
      scrollBeyondLastLine: false,
      renderWhitespace: "selection",
      // 中文标点（， ： ； ！ ？ （ ））在 Unicode 的"易混淆字符"表里，默认会被框一个黄框
      unicodeHighlight: { ambiguousCharacters: false, nonBasicASCII: false },
      tabSize: 4,
    } as monaco.editor.IStandaloneEditorConstructionOptions);

    this.ed.onDidChangeModelContent(() => {
      const d = this.current();
      if (d) onDirty(d.path, this.isDirty(d));
    });
    this.ed.onDidChangeCursorPosition((e) => onCursor(e.position.lineNumber, e.position.column));
    // 选中的内容给 agent bridge 用（/state 里的 selection）
    this.ed.onDidChangeCursorSelection(() => {
      const d = this.current();
      const sel = this.ed.getSelection();
      if (!d || !sel || sel.isEmpty()) {
        (window as any).__sel = null;
        return;
      }
      const text = d.model.getValueInRange(sel);
      (window as any).__sel = {
        file: d.path,
        startLine: sel.startLineNumber,
        endLine: sel.endLineNumber,
        text: text.length > 4000 ? `${text.slice(0, 4000)}…` : text,
      };
    });
    this.ed.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, onSave);
  }

  current(): Doc | undefined {
    const model = this.ed.getModel();
    return model ? this.byModel.get(model) : undefined;
  }

  /** 预览面板等要跟着「当前文档变了 / 内容变了」动一下：两件事都通知 */
  onDocChange(cb: () => void) {
    this.ed.onDidChangeModel(() => cb());
    this.ed.onDidChangeModelContent(() => cb());
  }

  /** 这个文件当前开在哪些项目里（崩溃恢复按第一个还原） */
  ctxsOf(d: Doc): string[] {
    return [...d.ctxs];
  }

  /**
   * 同一台机器上的同一个文件，不管开在哪个项目里，都应该是同一份缓冲。
   * 找到就把标签挂到当前项目下（不搬走：另一个项目里还开着它）。
   * 换成别的机器就是另一个文件，不能挂（远端 `/home/u/a.ts` 在两个服务器上是两个文件）。
   */
  docByResource(path: string, host: string | null, port: number): Doc | undefined {
    const d = this.byKey.get(EditorHost.keyOf(host, port, path));
    if (d) this.link(d);
    return d;
  }

  isDirty(d: Doc): boolean {
    return d.model.getAlternativeVersionId() !== d.savedVersion;
  }

  has(path: string): boolean {
    return this.docs.has(path);
  }

  /** 当前项目里开着的这份文档（别的项目里的同名文件不会冒充它） */
  docsFor(path: string): Doc | undefined {
    return this.docs.get(path);
  }

  /** 某个项目里开着的所有文档 */
  docsOf(id: string): Doc[] {
    return [...(this.maps.get(id)?.values() ?? [])];
  }

  markSavedDoc(d: Doc, mtime: number) {
    d.mtime = mtime;
    d.savedVersion = d.model.getAlternativeVersionId();
  }

  reopen(path: string, content: string, mtime: number, encoding?: string) {
    const d = this.docs.get(path);
    if (d) this.reopenDoc(d, content, mtime, encoding);
  }

  /** 外部改动重载：保留滚动位置和光标，否则会像"整个编辑器被重置" */
  reopenDoc(d: Doc, content: string, mtime: number, encoding?: string) {
    const isActive = this.ed.getModel() === d.model;
    const view = isActive ? this.ed.saveViewState() : null;
    d.model.setValue(d.ansi ? stripAnsi(content) : content);
    if (isActive && view) this.ed.restoreViewState(view);
    d.mtime = mtime;
    d.savedVersion = d.model.getAlternativeVersionId();
    if (encoding) d.encoding = encoding;
  }

  setMinimap(on: boolean) {
    this.minimapPref = on;
    this.applyViewOptions();
  }

  /** 只读的大文件不画 minimap：8MB 的文本画小地图只会拖慢滚动 */
  private applyViewOptions() {
    this.ed.updateOptions({ minimap: { enabled: this.minimapPref && !this.current()?.readOnly } });
  }

  setWordWrap(on: boolean) {
    this.ed.updateOptions({ wordWrap: on ? "on" : "off" });
  }

  setFontSize(px: number) {
    this.ed.updateOptions({ fontSize: px, lineHeight: Math.round(px * 1.5) });
  }

  /** 高亮易混淆 Unicode 字符（中文标点会被框出来，所以默认关） */
  setUnicodeHighlight(on: boolean) {
    this.ed.updateOptions({ unicodeHighlight: { ambiguousCharacters: on, nonBasicASCII: false } });
  }

  setStripAnsi(on: boolean) {
    this.ansiPref = on;
  }

  fontSize(): number {
    return this.ed.getOption(monaco.editor.EditorOption.fontSize);
  }

  open(
    path: string,
    content: string,
    mtime: number,
    host: string | null = null,
    port = 22,
    encoding = "utf-8",
    readOnly = false,
    focus = true
  ): Doc {
    const key = EditorHost.keyOf(host, port, path);
    let d = this.byKey.get(key);
    if (!d) {
      let ansi = false;
      if (this.ansiPref && languageOf(path) === "plaintext" && content.includes("\x1b")) {
        const clean = stripAnsi(content);
        if (clean !== content) {
          content = clean;
          ansi = true;
        }
      }
      // 远端文件的 URI 带上主机：两台服务器上的同名路径是两个文件，
      // 不区分的话 Monaco 会拒绝第二个同 URI 的模型（内容就会串到另一台上）
      const base = monaco.Uri.file(path);
      const uri = host === null ? base : base.with({ query: `${host}:${port}` });
      const model = monaco.editor.createModel(content, languageOf(path), uri);
      // 默认 LF：文本里没出现过 CR 就不跟随 Windows 的 CRLF，新建文件/新行都是 LF
      if (!content.includes("\r")) model.setEOL(monaco.editor.EndOfLineSequence.LF);
      d = { key, path, model, mtime, savedVersion: model.getAlternativeVersionId(), readOnly, host, port, encoding, ansi, ctxs: new Set() };
      this.byKey.set(key, d);
      this.byModel.set(model, d);
    }
    this.link(d);
    this.show(d.path, focus);
    return d;
  }

  /** 崩溃恢复用：内容来自缓存，直接当脏文档打开 */
  openDirty(path: string, content: string, mtime: number, host: string | null, port: number, encoding: string) {
    const d = this.open(path, content, mtime, host, port, encoding);    d.savedVersion = -1; // 跟任何版本都不相等 -> 一直显示脏
    return d;
  }

  setEncoding(path: string, encoding: string) {
    const d = this.docs.get(path);
    if (d) d.encoding = encoding;
  }

  /** 当前文档的换行符：LF / CRLF */
  eolOf(path?: string): string {
    const d = path ? this.docs.get(path) : this.current();
    return d && d.model.getEOL() === "\r\n" ? "CRLF" : "LF";
  }

  show(path: string, focus = true) {
    const d = this.docs.get(path);
    if (!d) return;
    // 被动打开（focus=false，比如 agent 通过 /open 让你看文件）不抢键盘焦点；
    // 编辑器里正在打字时索性不切过去，否则接着敲的字会写进被打开的那个文件
    if (!focus && this.ed.hasTextFocus()) return;
    this.actives.set(this.ctx, d.path);
    if (this.ed.getModel() !== d.model) this.ed.setModel(d.model);
    this.ed.updateOptions({ readOnly: d.readOnly }); // 超大文件只读
    this.applyViewOptions();
    if (focus) this.ed.focus();
  }

  revealLine(line: number) {
    this.ed.revealLineInCenter(line);
    this.ed.setPosition({ lineNumber: line, column: 1 });
  }

  /**
   * 关掉当前项目里的这个标签。同一份缓冲还被别的项目挂着时不释放模型
   * （在那边的标签栏里继续存在，也还接着脏）。
   */
  close(path: string) {
    const d = this.docs.get(path);
    if (!d) return;
    const shown = this.ed.getModel() === d.model;
    this.unlink(d);
    if (shown) this.ed.setModel(null);
    if (this.actives.get(this.ctx) === d.path) this.actives.delete(this.ctx);
    if (d.ctxs.size) return;
    this.release(d);
  }

  /** 当前项目打开的标签（标签栏只用这个） */
  paths(): string[] {
    return [...this.docs.keys()];
  }

  /** 所有项目里的脏文档（保存、bridge /state、退出确认都要全查；一份缓冲只算一次） */
  dirtyDocs(): Doc[] {
    return this.allDocs().filter((d) => this.isDirty(d));
  }

  dirtyPaths(): string[] {
    return this.dirtyDocs().map((d) => d.path);
  }
}

export { monaco };

// git 面板测试

// 触发变更
