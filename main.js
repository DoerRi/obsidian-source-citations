"use strict";
/*
 * Source Citations – IEEE-style citations for Obsidian.
 *
 *   @01-Sources/Papers/2504.07028v1.pdf                 -> 1
 *   @01-Sources/Books/Speech and Language Processing.pdf[p. 15]  -> 2 p 15
 *
 * Numbers are assigned per note in order of first appearance. The same source
 * always keeps the same number. Click = open, hover = preview (Page Preview core
 * plugin). A reference list is rendered at the end of the note.
 */
const obsidian = require("obsidian");
const {
	Plugin, PluginSettingTab, Setting, EditorSuggest, Keymap, MarkdownView, TFile,
	normalizePath, prepareFuzzySearch, editorInfoField, editorLivePreviewField, getLinkpath, debounce,
} = obsidian;
const { StateField, StateEffect, RangeSetBuilder } = require("@codemirror/state");
const { Decoration, EditorView, WidgetType } = require("@codemirror/view");

/* ------------------------------------------------------------------ */
/* Parsing (pure, no Obsidian dependency)                              */
/* ------------------------------------------------------------------ */

const EXTENSIONS = [
	"pdf", "md", "epub", "html?", "docx?", "pptx?", "xlsx?", "txt", "png", "jpe?g",
	"gif", "svg", "webp", "mp4", "mp3", "csv", "json", "ipynb", "tex", "bib",
];
const EXT_SET = new Set(["pdf", "md", "epub", "html", "htm", "doc", "docx", "ppt", "pptx",
	"xls", "xlsx", "txt", "png", "jpg", "jpeg", "gif", "svg", "webp", "mp4", "mp3",
	"csv", "json", "ipynb", "tex", "bib"]);

// @<path>.<ext> with an optional [locator]. The path may contain spaces.
const CITE_SOURCE =
	"(?<![\\w@/\\\\.])@([^\\s@\\[\\]|][^\\n@\\[\\]|]{0,300}?\\.(?:" + EXTENSIONS.join("|") + "))" +
	"(?![A-Za-z0-9_])(?:\\[([^\\[\\]\\n]*)\\])?";

function newCiteRegex() {
	return new RegExp(CITE_SOURCE, "gi");
}

function normKey(raw) {
	return raw.trim().replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\//, "");
}

/** "p. 15" -> "p 15", "15" -> "p 15", "15-17" -> "pp 15-17", "Ch. 3" -> "Ch 3" */
function formatLocator(s) {
	s = s.trim().replace(/\s+/g, " ");
	if (!s) return "";
	if (/^\d+(\s*[-–—,]\s*\d+)*$/.test(s)) return (/[-–—,]/.test(s) ? "pp " : "p ") + s;
	return s.replace(/^([A-Za-z]+)\.\s*/, "$1 ");
}

function locatorPage(s) {
	const m = /\d+/.exec(s);
	return m ? m[0] : "";
}

/** Ranges of text that must not be scanned: frontmatter, code fences, inline code. */
function findExcluded(text) {
	const ranges = [];
	if (text.startsWith("---")) {
		const fm = /^---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
		if (fm) ranges.push([0, fm[0].length]);
	}
	let off = 0;
	let fence = null;
	for (const line of text.split("\n")) {
		const m = /^[ \t>]*(`{3,}|~{3,})(.*)$/.exec(line);
		if (!fence) {
			if (m && !(m[1][0] === "`" && m[2].includes("`"))) fence = { ch: m[1][0], len: m[1].length, start: off };
		} else if (m && m[1][0] === fence.ch && m[1].length >= fence.len && m[2].trim() === "") {
			ranges.push([fence.start, off + line.length]);
			fence = null;
		}
		off += line.length + 1;
	}
	if (fence) ranges.push([fence.start, text.length]);
	const inline = /(?<!`)(`+)(?!`)([^\n]*?)(?<!`)\1(?!`)/g;
	let m;
	while ((m = inline.exec(text))) ranges.push([m.index, m.index + m[0].length]);
	return ranges;
}

/**
 * Finds all citations in a note.
 * Returns { cites, sources, byKey } where sources are numbered in order of first use.
 */
function parseCitations(text) {
	const excluded = findExcluded(text);
	const cites = [];
	const sources = [];
	const byKey = new Map();
	const re = newCiteRegex();
	let m;
	while ((m = re.exec(text))) {
		const at = m.index;
		if (excluded.some(([a, b]) => at >= a && at < b)) continue;
		const key = normKey(m[1]);
		let src = byKey.get(key);
		if (!src) {
			src = { key, num: sources.length + 1, pages: [] };
			byKey.set(key, src);
			sources.push(src);
		}
		const locator = m[2] !== undefined ? formatLocator(m[2]) : "";
		const page = locator ? locatorPage(locator) : "";
		if (locator && !src.pages.some((p) => p.label === locator)) src.pages.push({ label: locator, page });
		cites.push({ start: at, end: at + m[0].length, key, num: src.num, locator, page });
	}
	return { cites, sources, byKey };
}

/* ------------------------------------------------------------------ */
/* Citation styles (pure, no Obsidian dependency)                      */
/* ------------------------------------------------------------------ */

const STYLES = {
	numbered:  { name: "Numbered (simple)", kind: "numeric",    heading: "References" },
	ieee:      { name: "IEEE",              kind: "numeric",    heading: "References" },
	vancouver: { name: "Vancouver",         kind: "numeric",    heading: "References" },
	apa:       { name: "APA 7",             kind: "authordate", heading: "References" },
	harvard:   { name: "Harvard",           kind: "authordate", heading: "Reference list" },
	chicago:   { name: "Chicago (author-date)", kind: "authordate", heading: "References" },
	mla:       { name: "MLA 9",             kind: "authordate", heading: "Works Cited" },
};

const clean = (s) => String(s == null ? "" : s).replace(/\[\[(?:[^\]|]*\|)?([^\]]*)\]\]/g, "$1").replace(/\*/g, "").trim();
const dash = (s) => String(s).replace(/\s*[-–—]+\s*/g, "–");
const isRange = (s) => /[-–—]/.test(s);
const endp = (s) => (!s || /[.?!”’'"]$/.test(s) ? s : s + ".");
const doiOf = (m) => (m.doi ? "https://doi.org/" + String(m.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, "") : m.url || "");

function parseName(s) {
	s = clean(s);
	if (!s) return null;
	if (s.includes(",")) {
		const [f, ...g] = s.split(",");
		return { family: f.trim(), given: g.join(",").trim() };
	}
	const parts = s.split(/\s+/);
	if (parts.length === 1) return { family: parts[0], given: "" };
	return { family: parts.pop(), given: parts.join(" ") };
}

/** "A, B and C", ["Last, First", ...], "Liu et al." -> { authors: [{family, given}], etal } */
function parseAuthors(v) {
	if (v == null || v === "") return { authors: [], etal: false };
	let etal = false;
	let list;
	if (Array.isArray(v)) list = v.map(String);
	else {
		let s = String(v);
		if (/\bet\.? al\.?/i.test(s)) { etal = true; s = s.replace(/,?\s*\bet\.? al\.?/i, ""); }
		list = s.split(/\s+and\s+|;|&/);
		if (list.length === 1 && (s.match(/,/g) || []).length >= 2) list = s.split(",");
	}
	return { authors: list.map(parseName).filter(Boolean), etal };
}

const initials = (given) => given.split(/[\s.\-]+/).filter(Boolean).map((w) => w[0].toUpperCase());
const fam = (a) => a.family;
const dotInit = (a) => (a.given ? initials(a.given).map((i) => i + ".").join(" ") + " " : "") + a.family;      // J. K. Smith
const famInit = (a) => (a.given ? a.family + ", " + initials(a.given).map((i) => i + ".").join(" ") : a.family); // Smith, J. K.
const famFull = (a) => (a.given ? a.family + ", " + a.given : a.family);                                         // Smith, John
const givFam = (a) => (a.given ? a.given + " " + a.family : a.family);                                           // John Smith

function refIEEE(m) {
	const a = m.authors.map(dotInit);
	let au = "";
	if (m.etal || a.length > 6) au = (a[0] || "") + " et al.";
	else if (a.length === 2) au = a.join(" and ");
	else if (a.length > 2) au = a.slice(0, -1).join(", ") + ", and " + a[a.length - 1];
	else au = a[0] || "";
	const rest = [];
	if (m.container) rest.push("*" + m.container + "*");
	if (m.edition) rest.push(m.edition + " ed.");
	if (m.volume) rest.push("vol. " + m.volume);
	if (m.issue) rest.push("no. " + m.issue);
	if (m.pages) rest.push((isRange(m.pages) ? "pp. " : "p. ") + dash(m.pages));
	if (m.publisher && !m.container) rest.push(m.publisher);
	if (m.year) rest.push(m.year);
	if (m.doi) rest.push("doi: " + String(m.doi).replace(/^https?:\/\/(dx\.)?doi\.org\//i, ""));
	else if (m.url) rest.push(m.url);
	const t = rest.length ? "“" + m.title + ",” " : "“" + endp(m.title) + "”";
	return (au ? au + ", " : "") + t + (rest.length ? rest.join(", ") + "." : "");
}

function refVancouver(m) {
	const a = m.authors.map((x) => x.family + (x.given ? " " + initials(x.given).join("") : ""));
	let au = a.slice(0, 6).join(", ");
	if (m.etal || a.length > 6) au += ", et al";
	const ym = (m.year || "") + (m.volume ? ";" + m.volume : "") + (m.issue ? "(" + m.issue + ")" : "") + (m.pages ? ":" + dash(m.pages) : "");
	return [au && endp(au), endp(m.title), m.container && endp(m.container), m.publisher && !m.container && endp(m.publisher), ym && endp(ym)]
		.filter(Boolean).join(" ");
}

function refAPA(m) {
	const a = m.authors.map(famInit);
	let au = "";
	if (m.etal) au = (a[0] || "") + " et al.";
	else if (a.length === 1) au = a[0];
	else if (a.length > 1) au = a.slice(0, -1).join(", ") + ", & " + a[a.length - 1];
	const year = "(" + (m.year || "n.d.") + ").";
	const title = m.container ? endp(m.title) : "*" + endp(m.title) + "*";
	let cont = "";
	if (m.container) {
		cont = "*" + m.container + "*" + (m.volume ? ", *" + m.volume + "*" : "") + (m.issue ? "(" + m.issue + ")" : "") + (m.pages ? ", " + dash(m.pages) : "") + ".";
	} else if (m.publisher) cont = endp(m.publisher);
	const link = doiOf(m);
	return (au ? [endp(au), year, title, cont, link] : [title, year, cont, link]).filter(Boolean).join(" ");
}

function refHarvard(m) {
	const a = m.authors.map(famInit);
	let au = a.length > 1 && !m.etal ? a.slice(0, -1).join(", ") + " and " + a[a.length - 1] : a[0] || "";
	if (m.etal) au = (a[0] || "") + " et al.";
	let s = (au ? au + " " : "") + "(" + (m.year || "n.d.") + ") ";
	if (m.container) {
		const bits = ["*" + m.container + "*"];
		if (m.volume) bits.push(m.volume + (m.issue ? "(" + m.issue + ")" : ""));
		if (m.pages) bits.push((isRange(m.pages) ? "pp. " : "p. ") + dash(m.pages));
		s += "‘" + m.title + "’, " + bits.join(", ") + ".";
	} else {
		s += "*" + endp(m.title) + "*";
		if (m.edition) s += " " + m.edition + " edn.";
		if (m.publisher) s += " " + endp(m.publisher);
	}
	const link = doiOf(m);
	return s + (link ? " Available at: " + link : "");
}

function refChicago(m) {
	const a = m.authors.map((x, i) => (i === 0 ? famFull(x) : givFam(x)));
	let au = "";
	if (m.etal || a.length > 10) au = (a[0] || "") + " et al.";
	else if (a.length === 2) au = a[0] + ", and " + a[1];
	else if (a.length > 2) au = a.slice(0, -1).join(", ") + ", and " + a[a.length - 1];
	else au = a[0] || "";
	const year = m.year || "n.d.";
	let body;
	if (m.container) {
		body = "“" + endp(m.title) + "” *" + m.container + "*" + (m.volume ? " " + m.volume : "") + (m.issue ? " (" + m.issue + ")" : "") + (m.pages ? ": " + dash(m.pages) : "") + ".";
	} else {
		body = "*" + endp(m.title) + "*" + (m.publisher ? " " + endp(m.publisher) : "");
	}
	const link = doiOf(m);
	return [au && endp(au), endp(year), body, link && endp(link)].filter(Boolean).join(" ");
}

function refMLA(m) {
	const a = m.authors;
	let au = "";
	if (m.etal || a.length > 2) au = (a[0] ? famFull(a[0]) : "") + ", et al.";
	else if (a.length === 2) au = famFull(a[0]) + ", and " + givFam(a[1]);
	else if (a.length === 1) au = famFull(a[0]);
	let body;
	if (m.container) {
		const bits = ["*" + m.container + "*"];
		if (m.volume) bits.push("vol. " + m.volume);
		if (m.issue) bits.push("no. " + m.issue);
		if (m.year) bits.push(m.year);
		if (m.pages) bits.push((isRange(m.pages) ? "pp. " : "p. ") + dash(m.pages));
		body = "“" + endp(m.title) + "” " + bits.join(", ") + ".";
	} else {
		body = "*" + endp(m.title) + "* " + [m.publisher, m.year].filter(Boolean).join(", ");
		body = endp(body.trim());
	}
	const link = doiOf(m);
	return [au && endp(au), body, link && endp(link)].filter(Boolean).join(" ");
}

/** Full reference-list entry; "*...*" marks italics. */
function formatReference(style, m) {
	switch (style) {
		case "ieee": return refIEEE(m);
		case "vancouver": return refVancouver(m);
		case "apa": return refAPA(m);
		case "harvard": return refHarvard(m);
		case "chicago": return refChicago(m);
		case "mla": return refMLA(m);
		default: return m.title;
	}
}

function shortTitle(t) {
	const w = t.split(/\s+/);
	return w.slice(0, 4).join(" ") + (w.length > 4 ? "…" : "");
}

function authorsShort(m, style) {
	const a = m.authors.map(fam);
	if (!a.length) return shortTitle(m.title);
	if (a.length === 1) return a[0] + (m.etal ? " et al." : "");
	const and = style === "apa" ? "&" : "and";
	if (m.etal) return a[0] + " et al.";
	if (a.length === 2) return a[0] + " " + and + " " + a[1];
	if (style === "chicago" && a.length < 4) return a.slice(0, -1).join(", ") + ", and " + a[a.length - 1];
	return a[0] + " et al.";
}

/** "p 15" -> "p. 15", "pp 20-22" -> "pp. 20–22", "Ch 3" -> "Ch. 3" */
function dotted(loc) {
	return loc.replace(/^([A-Za-z]+)\s+/, "$1. ").replace(/(\d)\s*-\s*(\d)/g, "$1–$2");
}

/** In-text label for a citation in the given style. */
function inTextLabel(style, m, num, locator) {
	const loc = locator ? dotted(locator) : "";
	const bare = locator && /^pp?\s/.test(locator) ? dotted(locator).replace(/^pp?\.\s*/, "") : loc;
	const who = authorsShort(m, style);
	const year = m.year || "n.d.";
	switch (style) {
		case "ieee": return "[" + num + (loc ? ", " + loc : "") + "]";
		case "vancouver": return "(" + num + (loc ? ", " + loc : "") + ")";
		case "apa": return "(" + who + ", " + year + (loc ? ", " + loc : "") + ")";
		case "harvard": return "(" + who + " " + year + (loc ? ", " + loc : "") + ")";
		case "chicago": return "(" + who + " " + year + (bare ? ", " + bare : "") + ")";
		case "mla": return "(" + who + (bare ? " " + bare : "") + ")";
		default: return String(num);
	}
}

function sortKey(m) {
	return ((m.authors[0] ? m.authors[0].family : m.title) + " " + (m.year || "") + " " + m.title).toLowerCase();
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

const DEFAULT_SETTINGS = {
	style: "numbered",
	litFolder: "02-Literature",
	showFooter: true,
	brackets: false,
	superscript: true,
	sourceFolder: "01-Sources",
};

const refreshEffect = StateEffect.define();

class SourceCitationsPlugin extends Plugin {
	async onload() {
		this.settings = Object.assign({}, DEFAULT_SETTINGS, await this.loadData());
		if (!STYLES[this.settings.style]) this.settings.style = "numbered";
		this.parseCache = new Map();
		this.metaCache = new Map();
		this.metaIndex = null;
		this.metaVersion = 0;
		this.watchMetadata();

		this.addSettingTab(new CitationSettingTab(this.app, this));
		this.registerEditorSuggest(new CitationSuggest(this));
		this.registerEditorExtension(this.makeEditorExtension());
		this.registerMarkdownPostProcessor((el, ctx) => this.processReading(el, ctx));
	}

	async saveSettings() {
		await this.saveData(this.settings);
		this.refreshViews();
	}

	refreshViews() {
		this.app.workspace.iterateAllLeaves((leaf) => {
			const view = leaf.view;
			if (!(view instanceof MarkdownView)) return;
			const cm = view.editor && view.editor.cm;
			if (cm) cm.dispatch({ effects: refreshEffect.of(null) });
			if (view.previewMode) view.previewMode.rerender(true);
		});
	}

	/** Re-render when a note's bibliographic data (frontmatter, H1, links) changes. */
	watchMetadata() {
		const mc = this.app.metadataCache;
		const sigs = new Map();
		const refresh = debounce(() => { if (this.settings.style !== "numbered") this.refreshViews(); }, 1000, true);
		const sigOf = (file, cache) => {
			if (!cache) return "";
			const h1 = (cache.headings || []).find((h) => h.level === 1);
			return JSON.stringify([cache.frontmatter || null, cache.frontmatterLinks || [], h1 && h1.heading,
				Object.keys(mc.resolvedLinks[file.path] || {})]);
		};
		this.registerEvent(mc.on("changed", (file, _data, cache) => {
			const sig = sigOf(file, cache);
			if (sigs.get(file.path) === sig) return;
			sigs.set(file.path, sig);
			this.invalidateMeta();
			refresh();
		}));
		this.app.workspace.onLayoutReady(() => {
			for (const f of this.app.vault.getMarkdownFiles()) sigs.set(f.path, sigOf(f, mc.getFileCache(f)));
		});
		this.registerEvent(mc.on("deleted", () => this.invalidateMeta()));
		this.registerEvent(this.app.vault.on("rename", () => this.invalidateMeta()));
		let once = false;
		this.registerEvent(mc.on("resolved", () => {
			if (once) return;
			once = true;
			this.invalidateMeta();
			refresh();
		}));
	}

	/* ---------- helpers ---------- */

	cfgKey() {
		const s = this.settings;
		return [s.style, s.brackets ? "b" : "n", s.superscript ? "s" : "i", this.metaVersion].join("|");
	}

	getParsed(path, text) {
		const hit = this.parseCache.get(path);
		if (hit && hit.text === text) return hit.parsed;
		const parsed = parseCitations(text);
		this.parseCache.set(path, { text, parsed });
		return parsed;
	}

	resolveFile(key, sourcePath) {
		let f = this.app.vault.getAbstractFileByPath(normalizePath(key));
		if (f instanceof TFile) return f;
		f = this.app.metadataCache.getFirstLinkpathDest(key, sourcePath);
		return f instanceof TFile ? f : null;
	}

	linktext(file, page) {
		const anchor = page && file.extension.toLowerCase() === "pdf" ? "#page=" + page : "";
		return file.path + anchor;
	}

	/** Click = open (Ctrl/Cmd = new tab), middle click = new tab, hover = preview. */
	bindOpen(el, file, page, sourcePath) {
		const linktext = this.linktext(file, page);
		const hoverParent = { hoverPopover: null };
		// Keep the editor from moving the cursor onto the citation on mouse-down;
		// that would swap the number for the raw @text before the click fires.
		el.addEventListener("mousedown", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
		});
		el.addEventListener("click", (ev) => {
			ev.preventDefault();
			ev.stopPropagation();
			this.app.workspace.openLinkText(linktext, sourcePath, Keymap.isModEvent(ev));
		});
		el.addEventListener("auxclick", (ev) => {
			if (ev.button !== 1) return;
			ev.preventDefault();
			ev.stopPropagation();
			this.app.workspace.openLinkText(linktext, sourcePath, "tab");
		});
		el.addEventListener("mouseover", (ev) => {
			this.app.workspace.trigger("hover-link", {
				event: ev,
				source: "preview",
				hoverParent,
				targetEl: el,
				linktext,
				sourcePath,
			});
		});
	}

	/* ---------- Metadata (author, year, title, ...) ---------- */

	invalidateMeta() {
		this.metaIndex = null;
		this.metaCache.clear();
		this.metaVersion++;
	}

	buildMetaIndex() {
		const mc = this.app.metadataCache;
		const idx = new Map(); // target path -> [{ note, prio }]
		const lit = this.settings.litFolder.trim().replace(/\/+$/, "");
		const add = (target, note, prio) => {
			if (target === note.path) return;
			let l = idx.get(target);
			if (!l) idx.set(target, (l = []));
			if (!l.some((e) => e.note === note)) l.push({ note, prio });
		};
		for (const note of this.app.vault.getMarkdownFiles()) {
			const cache = mc.getFileCache(note);
			if (!cache) continue;
			for (const fl of cache.frontmatterLinks || []) {
				if (!/^(source|sources|file|files|pdf|attachment|attachments|document|path)(\.|$)/i.test(fl.key)) continue;
				const dest = mc.getFirstLinkpathDest(getLinkpath(fl.link), note.path);
				if (dest) add(dest.path, note, 2);
			}
			if (lit && note.path.startsWith(lit + "/")) {
				for (const target of Object.keys(mc.resolvedLinks[note.path] || {})) add(target, note, 1);
			}
		}
		return idx;
	}

	/** Reads bibliographic data from a note's frontmatter, falling back to "Title (Author 2025)" names and the H1. */
	extractMeta(note, fallbackTitle) {
		const cache = this.app.metadataCache.getFileCache(note) || {};
		const f = {};
		for (const [k, v] of Object.entries(cache.frontmatter || {})) f[k.toLowerCase()] = v;
		const pick = (...keys) => {
			for (const k of keys) {
				const v = f[k];
				if (v != null && v !== "" && !(Array.isArray(v) && !v.length)) return v;
			}
			return null;
		};
		const str = (...keys) => {
			const v = pick(...keys);
			return v == null ? "" : clean(Array.isArray(v) ? v.join(", ") : v);
		};

		const fn = /^(.*?)\s*\(([^()]*?)\s+((?:19|20)\d\d)[a-z]?\)\s*$/.exec(note.basename);
		const h1 = (cache.headings || []).find((h) => h.level === 1);
		let { authors, etal } = parseAuthors(pick("author", "authors", "creator", "creators"));
		if (!authors.length && fn) ({ authors, etal } = parseAuthors(fn[2]));
		const yearSrc = str("year", "published", "issued", "publication-year", "publication_date", "pubdate");
		const year = (/\d{4}/.exec(yearSrc) || [fn ? fn[3] : ""])[0];
		return {
			authors, etal, year,
			title: str("title") || (h1 && clean(h1.heading)) || (fn && fn[1]) || fallbackTitle || note.basename,
			container: str("journal", "container", "container-title", "booktitle", "journal-title", "publication", "venue"),
			publisher: str("publisher"),
			volume: str("volume"),
			issue: str("issue", "number"),
			pages: str("pages", "page"),
			doi: str("doi"),
			url: str("url"),
			edition: str("edition"),
		};
	}

	getMeta(file, key) {
		const fallbackTitle = (file ? file.basename : key.split("/").pop().replace(/\.[^.]+$/, ""));
		if (!file) return { authors: [], etal: false, year: "", title: fallbackTitle };
		let meta = this.metaCache.get(file.path);
		if (meta) return meta;
		if (!this.metaIndex) this.metaIndex = this.buildMetaIndex();
		const cands = [];
		if (file.extension.toLowerCase() === "md") cands.push({ note: file, prio: 3 });
		cands.push(...(this.metaIndex.get(file.path) || []));
		let best = -1;
		meta = { authors: [], etal: false, year: "", title: fallbackTitle };
		for (const c of cands) {
			const m = this.extractMeta(c.note, fallbackTitle);
			const score = c.prio * 10 + (m.authors.length ? 4 : 0) + (m.year ? 2 : 0) + (m.container ? 1 : 0);
			if (score > best) { best = score; meta = m; }
		}
		// when the source is a PDF without any note, still try its own file name
		if (!cands.length) {
			const fn = /^(.*?)\s*\(([^()]*?)\s+((?:19|20)\d\d)[a-z]?\)\s*$/.exec(file.basename);
			if (fn) { const pa = parseAuthors(fn[2]); meta = { ...meta, ...pa, year: fn[3], title: fn[1] }; }
		}
		this.metaCache.set(file.path, meta);
		return meta;
	}

	/* ---------- DOM builders (shared by reading mode and live preview) ---------- */

	buildCiteEl(doc, cite, sourcePath) {
		const file = this.resolveFile(cite.key, sourcePath);
		const style = this.settings.style;
		const el = doc.createElement("span");
		let text;
		let cls = "citation-ref";
		if (style === "numbered") {
			const body = cite.locator
				? cite.num + (this.settings.brackets ? ", " : " ") + cite.locator
				: String(cite.num);
			text = this.settings.brackets ? "[" + body + "]" : body;
			if (this.settings.superscript) cls += " is-sup";
		} else {
			text = inTextLabel(style, this.getMeta(file, cite.key), cite.num, cite.locator);
			if (STYLES[style].kind === "authordate") cls += " is-text";
		}
		el.className = cls + (file ? "" : " is-unresolved");
		el.setAttribute("data-citation", String(cite.num));
		el.textContent = text;
		if (file) this.bindOpen(el, file, cite.page, sourcePath);
		else el.setAttribute("aria-label", "Source not found: " + cite.key);
		return el;
	}

	appendRich(doc, parent, text) {
		text.split("*").forEach((part, i) => {
			if (!part) return;
			if (i % 2) {
				const it = doc.createElement("i");
				it.textContent = part;
				parent.appendChild(it);
			} else parent.appendChild(doc.createTextNode(part));
		});
	}

	buildFooterEl(doc, parsed, sourcePath) {
		const style = this.settings.style;
		const def = STYLES[style];
		const wrap = doc.createElement("div");
		wrap.className = "citations-footer";
		const title = doc.createElement("div");
		title.className = "citations-footer-title";
		title.textContent = def.heading;
		wrap.appendChild(title);

		let entries = parsed.sources.map((src) => {
			const file = this.resolveFile(src.key, sourcePath);
			const meta = this.getMeta(file, src.key);
			return { src, file, meta };
		});
		if (def.kind === "authordate") entries.sort((a, b) => (sortKey(a.meta) < sortKey(b.meta) ? -1 : 1));

		for (const { src, file, meta } of entries) {
			const row = doc.createElement("div");
			row.className = "citations-footer-item" + (def.kind === "authordate" ? " is-hanging" : "");

			if (def.kind === "numeric") {
				const num = doc.createElement("span");
				num.className = "citations-footer-num";
				num.textContent = style === "vancouver" ? src.num + "." : "[" + src.num + "]";
				row.appendChild(num);
			}

			const body = doc.createElement("span");
			const link = doc.createElement("span");
			link.className = "citations-footer-link" + (file ? "" : " is-unresolved");
			if (!file) link.textContent = src.key;
			else if (style === "numbered") link.textContent = file.basename;
			else this.appendRich(doc, link, formatReference(style, meta));
			if (file) this.bindOpen(link, file, "", sourcePath);
			else link.setAttribute("aria-label", "Source not found");
			body.appendChild(link);

			if (file && src.pages.length) {
				const pages = doc.createElement("span");
				pages.className = "citations-footer-pages";
				pages.appendChild(doc.createTextNode(style === "numbered" ? ", " : " — "));
				src.pages.forEach((p, i) => {
					if (i) pages.appendChild(doc.createTextNode(", "));
					const a = doc.createElement("span");
					a.className = "citations-footer-link";
					a.textContent = style === "numbered" ? p.label : dotted(p.label);
					this.bindOpen(a, file, p.page, sourcePath);
					pages.appendChild(a);
				});
				body.appendChild(pages);
			}
			row.appendChild(body);
			wrap.appendChild(row);
		}
		return wrap;
	}

	/* ---------- Reading mode ---------- */

	async processReading(el, ctx) {
		if (!ctx.sourcePath) return;
		const file = this.app.vault.getAbstractFileByPath(ctx.sourcePath);
		if (!(file instanceof TFile)) return;
		const text = await this.app.vault.cachedRead(file);
		if (!text.includes("@")) return;
		const parsed = this.getParsed(file.path, text);
		if (!parsed.cites.length) return;

		this.replaceTextNodes(el, parsed, ctx.sourcePath);

		if (this.settings.showFooter && !el.querySelector(":scope > .citations-footer")) {
			const info = ctx.getSectionInfo(el);
			if (info) {
				const lines = text.split("\n");
				let last = lines.length - 1;
				while (last > 0 && lines[last].trim() === "") last--;
				if (info.lineEnd >= last) el.appendChild(this.buildFooterEl(el.ownerDocument, parsed, ctx.sourcePath));
			}
		}
	}

	replaceTextNodes(el, parsed, sourcePath) {
		const doc = el.ownerDocument;
		const walker = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT, {
			acceptNode(node) {
				if (!node.nodeValue.includes("@")) return NodeFilter.FILTER_REJECT;
				const p = node.parentElement;
				if (p && p.closest("code, pre, a, .math, .citation-ref, .citations-footer, .frontmatter")) {
					return NodeFilter.FILTER_REJECT;
				}
				return NodeFilter.FILTER_ACCEPT;
			},
		});
		const nodes = [];
		while (walker.nextNode()) nodes.push(walker.currentNode);

		for (const node of nodes) {
			const s = node.nodeValue;
			const re = newCiteRegex();
			let last = 0;
			let frag = null;
			let m;
			while ((m = re.exec(s))) {
				const key = normKey(m[1]);
				const src = parsed.byKey.get(key);
				if (!src) continue;
				const locator = m[2] !== undefined ? formatLocator(m[2]) : "";
				const cite = { key, num: src.num, locator, page: locator ? locatorPage(locator) : "" };
				if (!frag) frag = doc.createDocumentFragment();
				frag.append(s.slice(last, m.index), this.buildCiteEl(doc, cite, sourcePath));
				last = m.index + m[0].length;
			}
			if (frag) {
				frag.append(s.slice(last));
				node.replaceWith(frag);
			}
		}
	}

	/* ---------- Live Preview (CodeMirror 6) ---------- */

	makeEditorExtension() {
		const plugin = this;

		const build = (state, parsed) => {
			if (!parsed) parsed = parseCitations(state.doc.toString());
			if (state.field(editorLivePreviewField, false) === false) return { parsed, decos: Decoration.none };

			const cfg = plugin.cfgKey();
			const ranges = state.selection.ranges;
			const builder = new RangeSetBuilder();
			for (const c of parsed.cites) {
				// show the raw text while the cursor is in/next to the citation, so it stays editable
				if (ranges.some((r) => r.from <= c.end && r.to >= c.start)) continue;
				builder.add(c.start, c.end, Decoration.replace({ widget: new CiteWidget(plugin, c, cfg) }));
			}
			if (plugin.settings.showFooter && parsed.sources.length) {
				const end = state.doc.length;
				builder.add(end, end, Decoration.widget({ widget: new FooterWidget(plugin, parsed, cfg), block: true, side: 1 }));
			}
			return { parsed, decos: builder.finish() };
		};

		return StateField.define({
			create: (state) => build(state, null),
			update: (value, tr) => build(tr.state, tr.docChanged ? null : value.parsed),
			provide: (f) => EditorView.decorations.from(f, (v) => v.decos),
		});
	}
}

function sourcePathOf(plugin, view) {
	const info = view.state.field(editorInfoField, false);
	return (info && info.file && info.file.path) || (plugin.app.workspace.getActiveFile() || {}).path || "";
}

class CiteWidget extends WidgetType {
	constructor(plugin, cite, cfg) {
		super();
		this.plugin = plugin;
		this.cite = cite;
		this.cfg = cfg;
	}
	eq(o) {
		return o.cfg === this.cfg && o.cite.key === this.cite.key && o.cite.num === this.cite.num &&
			o.cite.locator === this.cite.locator;
	}
	toDOM(view) {
		return this.plugin.buildCiteEl(view.dom.ownerDocument, this.cite, sourcePathOf(this.plugin, view));
	}
	ignoreEvent() {
		return true;
	}
}

class FooterWidget extends WidgetType {
	constructor(plugin, parsed, cfg) {
		super();
		this.plugin = plugin;
		this.parsed = parsed;
		this.cfg = cfg;
		this.sig = JSON.stringify(parsed.sources);
	}
	eq(o) {
		return o.cfg === this.cfg && o.sig === this.sig;
	}
	toDOM(view) {
		return this.plugin.buildFooterEl(view.dom.ownerDocument, this.parsed, sourcePathOf(this.plugin, view));
	}
	ignoreEvent() {
		return true;
	}
}

/* ------------------------------------------------------------------ */
/* "@" file suggester                                                  */
/* ------------------------------------------------------------------ */

class CitationSuggest extends EditorSuggest {
	constructor(plugin) {
		super(plugin.app);
		this.plugin = plugin;
	}

	onTrigger(cursor, editor) {
		const before = editor.getLine(cursor.line).slice(0, cursor.ch);
		const m = /(?:^|[\s(])@((?:[^\s@\[\]|][^\n@\[\]|]*)?)$/.exec(before);
		if (!m || m[1].length > 120) return null;
		const query = m[1];
		if (query && this.app.vault.getAbstractFileByPath(normalizePath(query))) return null; // already complete
		return { start: { line: cursor.line, ch: cursor.ch - query.length - 1 }, end: cursor, query };
	}

	getSuggestions(ctx) {
		const folder = this.plugin.settings.sourceFolder.trim().replace(/\/+$/, "");
		const files = this.app.vault.getFiles().filter((f) =>
			EXT_SET.has(f.extension.toLowerCase()) && (!folder || f.path.startsWith(folder + "/")));
		const q = ctx.query.trim();
		if (!q) return files.sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, 30);
		const fuzzy = prepareFuzzySearch(q);
		const hits = [];
		for (const f of files) {
			const r = fuzzy(f.path);
			if (r) hits.push({ f, score: r.score });
		}
		return hits.sort((a, b) => b.score - a.score).slice(0, 30).map((h) => h.f);
	}

	renderSuggestion(file, el) {
		el.createDiv({ text: file.basename, cls: "suggestion-title" });
		el.createDiv({ text: file.path, cls: "suggestion-note" });
	}

	selectSuggestion(file) {
		const ctx = this.context;
		if (!ctx) return;
		const insert = "@" + file.path;
		ctx.editor.replaceRange(insert, ctx.start, ctx.end);
		ctx.editor.setCursor({ line: ctx.start.line, ch: ctx.start.ch + insert.length });
	}
}

/* ------------------------------------------------------------------ */
/* Settings                                                            */
/* ------------------------------------------------------------------ */

class CitationSettingTab extends PluginSettingTab {
	constructor(app, plugin) {
		super(app, plugin);
		this.plugin = plugin;
	}

	display() {
		const { containerEl } = this;
		containerEl.empty();
		const s = this.plugin.settings;
		const p = this.plugin;

		new Setting(containerEl)
			.setName("Citation style")
			.setDesc("Numbered styles (Numbered, IEEE, Vancouver) number sources in order of first use. Author-date styles (APA, Harvard, Chicago, MLA) show (Author, Year) and sort the reference list alphabetically. Author, year, title etc. are read from the frontmatter of the note that links the source (source: \"[[...pdf]]\"); otherwise from a note name like \"Title (Author 2025)\".")
			.addDropdown((d) => {
				for (const [id, def] of Object.entries(STYLES)) d.addOption(id, def.name);
				d.setValue(s.style).onChange(async (v) => { s.style = v; await p.saveSettings(); this.display(); });
			});

		new Setting(containerEl)
			.setName("Reference list at end of note")
			.setDesc("Show the list of sources below the note (reading mode and live preview).")
			.addToggle((t) => t.setValue(s.showFooter).onChange(async (v) => { s.showFooter = v; await p.saveSettings(); }));

		if (s.style === "numbered") {
			new Setting(containerEl)
				.setName("Brackets")
				.setDesc("Show [1] and [1, p 15] instead of 1 and 1 p 15.")
				.addToggle((t) => t.setValue(s.brackets).onChange(async (v) => { s.brackets = v; await p.saveSettings(); }));

			new Setting(containerEl)
				.setName("Superscript")
				.setDesc("Raise the citation number above the line.")
				.addToggle((t) => t.setValue(s.superscript).onChange(async (v) => { s.superscript = v; await p.saveSettings(); }));
		}

		new Setting(containerEl)
			.setName("Literature notes folder")
			.setDesc("Notes in this folder that link to a source file (anywhere in the note) are used as its metadata. Notes linking it from a frontmatter property named source/file/pdf/attachment are used from any folder.")
			.addText((t) => t.setValue(s.litFolder).onChange(async (v) => { s.litFolder = v; p.invalidateMeta(); await p.saveSettings(); }));

		new Setting(containerEl)
			.setName("Suggest files from folder")
			.setDesc("Typing @ suggests files from this folder. Leave empty to suggest from the whole vault.")
			.addText((t) => t.setValue(s.sourceFolder).onChange(async (v) => { s.sourceFolder = v; await p.saveSettings(); }));
	}
}

module.exports = SourceCitationsPlugin;
module.exports.parseCitations = parseCitations; // exposed for tests
module.exports.formatReference = formatReference;
module.exports.inTextLabel = inTextLabel;
