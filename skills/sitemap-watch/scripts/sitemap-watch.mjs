#!/usr/bin/env node
// sitemap-watch: snapshot a site's sitemaps and diff the snapshots over time.
//
//   node sitemap-watch.mjs snapshot <site-or-sitemap-url> [more sites] [--dir D]
//   node sitemap-watch.mjs diff <site> [--from F] [--to T] [--fresh] [--json] [--limit N]
//   node sitemap-watch.mjs list <site> [--json]
//
// Node 18+ built-ins only. The tool counts and compares; it does not interpret.

import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { fileURLToPath } from "node:url";
import { checkForUpdate, updateLine } from "./lib/update-check.mjs";
import { dueTip } from "./lib/tips.mjs";

export const VERSION = "1.105";
export const USER_AGENT = `sitemap-watch/${VERSION} (+https://github.com/Olexan-art/sitemap-watch)`;

const DEFAULTS = {
  maxSitemaps: 500,
  maxUrls: 200000,
  timeoutMs: 20000,
  delayMs: 250,
  // Requests open at the same time to one host, and to all hosts together.
  perHost: 4,
  maxOpen: 8,
  // After a 429 or 503: how often one file is asked again, the first pause, the longest pause we accept.
  retries: 3,
  backoffMs: 1000,
  maxBackoffMs: 60000,
  maxBytes: 50 * 1024 * 1024,
  limit: 200,
};

// Sites under Russian country-code domains are refused, as in the other skills of this repository.
const REFUSED_TLDS = [".ru", ".su", ".xn--p1ai"];

// ---------- inputs ----------

export function normaliseInput(input) {
  let text = String(input || "").trim();
  if (!text) throw new Error("no site given");
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`not a web address: ${input}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error(`only http and https are supported: ${input}`);
  const host = url.hostname.toLowerCase();
  if (REFUSED_TLDS.some((tld) => host === tld.slice(1) || host.endsWith(tld))) {
    throw new Error(`refused: ${host} is under a Russian country-code domain`);
  }
  return url;
}

// The folder a site's snapshots live in: the host without "www.", with the port if there is one.
export function siteKey(url) {
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  return (url.port ? `${host}_${url.port}` : host).replace(/[^a-z0-9._-]/g, "_");
}

export function looksLikeSitemap(url) {
  const path = url.pathname.toLowerCase();
  return /\.xml(\.gz)?$/.test(path) || /\.gz$/.test(path) || /sitemap/.test(path);
}

export function stateRoot(opts = {}) {
  return resolve(opts.dir || process.env.SITEMAP_WATCH_DIR || join(homedir(), ".sitemap-watch"));
}

// Paths are printed with "~" for the home folder: the output is often pasted into a report, and the
// home folder carries the user's name.
export function displayPath(text, home = homedir()) {
  if (!home || home.length < 2) return String(text);
  return String(text).split(home).join("~");
}

// ---------- fetching ----------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchBody(url, opts) {
  const res = await fetch(url, {
    headers: { "user-agent": USER_AGENT, accept: "application/xml,text/xml,text/plain,*/*;q=0.5" },
    redirect: "follow",
    signal: AbortSignal.timeout(opts.timeoutMs),
  });
  if (!res.ok) {
    const err = new Error(`HTTP ${res.status}`);
    err.status = res.status;
    err.retryAfterMs = retryAfterMs(res.headers.get("retry-after"));
    await res.body?.cancel().catch(() => {});
    throw err;
  }
  const length = Number(res.headers.get("content-length") || 0);
  if (length > opts.maxBytes) throw new Error(`body is ${length} bytes; the limit is ${opts.maxBytes}`);
  let buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > opts.maxBytes) throw new Error(`body is ${buf.length} bytes; the limit is ${opts.maxBytes}`);
  if (buf[0] === 0x1f && buf[1] === 0x8b) {
    buf = gunzipSync(buf, { maxOutputLength: opts.maxBytes });
  }
  return { text: buf.toString("utf8"), finalUrl: res.url || String(url), status: res.status };
}

// Retry-After is a number of seconds or a date. Null when absent or unreadable.
export function retryAfterMs(value, now = Date.now()) {
  if (!value) return null;
  if (/^\s*\d+\s*$/.test(value)) return Number(value) * 1000;
  const at = Date.parse(value);
  return Number.isNaN(at) ? null : Math.max(0, at - now);
}

// Reads files a few at a time per host. A slot rests delayMs after each request. When a host answers
// 429 or 503, everything to that host pauses (Retry-After, or 1, 2, 4 s) and it is read one request
// at a time from then on. When it refuses again after every pause, it gets no further retries.
function politeReader(opts) {
  const hosts = new Map();
  const waiting = [];
  const maxOpen = Math.max(1, opts.maxOpen);
  let open = 0;
  const hostOf = (url) => {
    const key = new URL(url).host;
    if (!hosts.has(key)) hosts.set(key, { open: 0, limit: Math.max(1, opts.perHost), pausedUntil: 0, pauses: 0, refusedInARow: 0, exhausted: false });
    return hosts.get(key);
  };
  const pump = () => {
    for (let i = 0; i < waiting.length && open < maxOpen; ) {
      const { host, go } = waiting[i];
      if (host.open >= host.limit) {
        i++;
        continue;
      }
      waiting.splice(i, 1);
      host.open++;
      open++;
      go();
    }
  };
  const acquire = (host, again) =>
    new Promise((go) => {
      if (again) waiting.unshift({ host, go });
      else waiting.push({ host, go });
      pump();
    });
  const release = (host) => {
    host.open--;
    open--;
    pump();
  };

  async function read(url) {
    const host = hostOf(url);
    for (let attempt = 0; ; attempt++) {
      await acquire(host, attempt > 0);
      let pausesBefore;
      try {
        while (host.pausedUntil > Date.now()) await sleep(host.pausedUntil - Date.now());
        pausesBefore = host.pauses;
        const body = await fetchBody(url, opts);
        host.refusedInARow = 0;
        return body;
      } catch (e) {
        if (e.status !== 429 && e.status !== 503) throw e;
        host.limit = 1;
        // Requests that were open together are refused together: that is one refusal, one pause.
        if (host.pauses === pausesBefore) {
          host.pauses++;
          host.refusedInARow++;
        }
        const wait = e.retryAfterMs ?? opts.backoffMs * 2 ** (host.refusedInARow - 1);
        if (host.refusedInARow > opts.retries || wait > opts.maxBackoffMs) host.exhausted = true;
        if (host.exhausted || attempt >= opts.retries) throw e;
        host.pausedUntil = Math.max(host.pausedUntil, Date.now() + wait);
      } finally {
        if (opts.delayMs > 0) setTimeout(release, opts.delayMs, host);
        else release(host);
      }
    }
  }
  return { read, oneByOne: (url) => (hostOf(url).limit = 1) };
}

// ---------- parsing ----------

function decodeXml(s) {
  return s
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&")
    .trim();
}

// The first <loc> of a block that is not an image, video or news extension's.
const LOC_RE = /<(?:(?!image:|video:|news:|xhtml:)[\w-]+:)?loc\s*>([\s\S]*?)<\/(?:[\w-]+:)?loc\s*>/i;
const LASTMOD_RE = /<(?:[\w-]+:)?lastmod\s*>([\s\S]*?)<\/(?:[\w-]+:)?lastmod\s*>/i;

export function parseSitemap(xml) {
  const text = xml.replace(/<!--[\s\S]*?-->/g, "");
  const isIndex = /<(?:[\w-]+:)?sitemapindex\b/i.test(text);
  const blockRe = isIndex
    ? /<(?:[\w-]+:)?sitemap\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?sitemap\s*>/gi
    : /<(?:[\w-]+:)?url\b[^>]*>([\s\S]*?)<\/(?:[\w-]+:)?url\s*>/gi;
  const entries = [];
  for (const m of text.matchAll(blockRe)) {
    const loc = LOC_RE.exec(m[1]);
    if (!loc) continue;
    const lastmod = LASTMOD_RE.exec(m[1]);
    entries.push({ loc: decodeXml(loc[1]), lastmod: lastmod ? decodeXml(lastmod[1]) || null : null });
  }
  const isUrlset = /<(?:[\w-]+:)?urlset\b/i.test(text);
  return { kind: isIndex ? "index" : isUrlset ? "urlset" : "unknown", entries };
}

export function parseRobotsSitemaps(text) {
  const out = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*sitemap\s*:\s*(\S+)/i.exec(line);
    if (m) out.push(m[1]);
  }
  return out;
}

// ---------- snapshot ----------

export async function takeSnapshot(input, options = {}) {
  const opts = { ...DEFAULTS, ...options };
  const url = normaliseInput(input);
  const log = opts.log || (() => {});
  const errors = [];
  const sitemaps = [];
  const reader = politeReader(opts);

  // 1. Where the sitemaps are.
  let roots = [];
  let discovery;
  if (looksLikeSitemap(url)) {
    roots = [url.href];
    discovery = "given";
  } else {
    const robotsUrl = new URL("/robots.txt", url.origin).href;
    try {
      const { text } = await reader.read(robotsUrl);
      // A site that names a Crawl-delay is asked one request at a time.
      if (/^\s*crawl-delay\s*:\s*[\d.]*[1-9]/im.test(text)) reader.oneByOne(robotsUrl);
      roots = parseRobotsSitemaps(text)
        .map((s) => {
          try {
            return new URL(s, url.origin).href;
          } catch {
            errors.push({ url: s, error: "robots.txt names a sitemap that is not a valid URL" });
            return null;
          }
        })
        .filter(Boolean);
      discovery = roots.length ? "robots.txt" : null;
    } catch (e) {
      errors.push({ url: robotsUrl, error: `robots.txt: ${e.message}` });
    }
    if (!roots.length) {
      roots = [new URL("/sitemap.xml", url.origin).href];
      discovery = "/sitemap.xml (robots.txt names no sitemap)";
    }
  }
  roots = [...new Set(roots)];

  // 2. Read them, following indexes, breadth first. Several are read at the same time, but they are
  // claimed, and their results used, strictly in queue order: the snapshot is the same as when they
  // are read one by one.
  const queue = [...roots];
  const seen = new Set();
  const urls = new Map();
  let urlsDropped = 0;
  const sitemapsSkipped = [];
  const inOrder = []; // claimed, result not used yet
  const windowSize = Math.max(1, opts.maxOpen) * 2;

  const claim = () => {
    while (queue.length && inOrder.length < windowSize) {
      const next = queue.shift();
      if (seen.has(next)) continue;
      seen.add(next);
      if (sitemaps.length >= opts.maxSitemaps) {
        sitemapsSkipped.push(next);
        continue;
      }
      const record = { url: next, kind: null, entries: 0 };
      sitemaps.push(record);
      const result = reader.read(next).then(
        ({ text }) => ({ parsed: parseSitemap(text) }),
        (error) => ({ error }),
      ).catch((error) => ({ error }));
      inOrder.push({ next, record, result });
    }
  };

  for (claim(); inOrder.length; claim()) {
    const { next, record, result } = inOrder.shift();
    const { parsed, error } = await result;
    if (error) {
      record.error = error.name === "TimeoutError" ? `timed out after ${opts.timeoutMs} ms` : error.message;
      errors.push({ url: next, error: record.error });
      log(`  error ${next}  ${record.error}`);
      continue;
    }
    record.kind = parsed.kind;
    record.entries = parsed.entries.length;
    if (parsed.kind === "unknown") {
      record.error = "not a sitemap (no <urlset> or <sitemapindex>)";
      errors.push({ url: next, error: record.error });
    } else if (parsed.kind === "index") {
      for (const e of parsed.entries) {
        try {
          const child = new URL(e.loc, next).href;
          if (!seen.has(child)) queue.push(child);
        } catch {
          errors.push({ url: next, error: `index names an invalid sitemap URL: ${e.loc}` });
        }
      }
    } else {
      for (const e of parsed.entries) {
        if (urls.has(e.loc)) continue;
        if (urls.size >= opts.maxUrls) {
          urlsDropped++;
          continue;
        }
        urls.set(e.loc, e.lastmod);
      }
    }
    log(`  read  ${next}  (${record.kind}, ${record.entries} entries)`);
  }

  const list = [...urls.entries()].map(([loc, lastmod]) => ({ loc, lastmod })).sort((a, b) => (a.loc < b.loc ? -1 : a.loc > b.loc ? 1 : 0));
  return {
    tool: "sitemap-watch",
    version: VERSION,
    site: siteKey(url),
    input: String(input),
    fetchedAt: new Date().toISOString(),
    discovery,
    sitemaps,
    sitemapsRead: sitemaps.filter((s) => !s.error).length,
    sitemapsFailed: sitemaps.filter((s) => s.error).length,
    partial: errors.some((e) => sitemaps.some((s) => s.url === e.url)),
    capped: {
      maxSitemaps: opts.maxSitemaps,
      sitemapsSkipped: sitemapsSkipped.length,
      sitemapsSkippedSample: sitemapsSkipped.slice(0, 20),
      maxUrls: opts.maxUrls,
      urlsDropped,
    },
    errors,
    urlCount: list.length,
    urls: list,
  };
}

function fileStamp(iso) {
  return iso.replace(/:/g, "-");
}

const isSnapshotFile = (name) => name.endsWith(".json") || name.endsWith(".json.gz");

// A snapshot file: gzipped (from 1.105) or plain JSON (up to 1.104). The content decides, not the name.
export function readSnapshot(path) {
  let buf = readFileSync(path);
  if (buf[0] === 0x1f && buf[1] === 0x8b) buf = gunzipSync(buf);
  return JSON.parse(buf.toString("utf8"));
}

// Written whole under a temporary name first, then given its final name: a crash or a full disk
// leaves no half snapshot, and an existing snapshot is never replaced.
export function saveSnapshot(snapshot, opts = {}) {
  const dir = join(stateRoot(opts), snapshot.site);
  mkdirSync(dir, { recursive: true });
  const stamp = fileStamp(snapshot.fetchedAt);
  const temporary = join(dir, `.${stamp}-${randomUUID()}.tmp`);
  try {
    const fd = openSync(temporary, "wx");
    try {
      writeFileSync(fd, gzipSync(JSON.stringify(snapshot)));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    for (let n = 1; ; n++) {
      const name = n === 1 ? stamp : `${stamp}-${n}`;
      const path = join(dir, `${name}.json.gz`);
      if (existsSync(path) || existsSync(join(dir, `${name}.json`))) continue;
      try {
        linkSync(temporary, path); // refuses when another run took the name in the meantime
      } catch (e) {
        if (e.code === "EEXIST") continue;
        renameSync(temporary, path); // a file system without hard links
      }
      return path;
    }
  } finally {
    try {
      unlinkSync(temporary);
    } catch {}
  }
}

export function listSnapshots(site, opts = {}) {
  const key = siteKey(normaliseInput(site));
  const dir = join(stateRoot(opts), key);
  if (!existsSync(dir)) return { site: key, dir, snapshots: [], unreadable: [] };
  const all = readdirSync(dir)
    .filter(isSnapshotFile)
    .map((f) => {
      const path = join(dir, f);
      try {
        const s = readSnapshot(path);
        return { path, file: f, fetchedAt: s.fetchedAt, urlCount: s.urlCount, sitemapsRead: s.sitemapsRead, sitemapsFailed: s.sitemapsFailed, partial: !!s.partial };
      } catch (e) {
        return { path, file: f, error: `unreadable: ${e.message}` };
      }
    });
  const snapshots = all
    .filter((s) => !s.error)
    .sort((a, b) => (a.fetchedAt < b.fetchedAt ? -1 : a.fetchedAt > b.fetchedAt ? 1 : 0));
  return { site: key, dir, snapshots, unreadable: all.filter((s) => s.error).map(({ file, error }) => ({ file, error })) };
}

// ---------- diff ----------

function pathSegments(loc) {
  try {
    const u = new URL(loc);
    return { host: u.host, segments: u.pathname.split("/").filter(Boolean) };
  } catch {
    return { host: "", segments: [] };
  }
}

function prefixes(loc, withHost) {
  const { host, segments } = pathSegments(loc);
  const head = withHost ? host : "";
  // The last segment is the page itself; a prefix is a folder that holds it.
  const folders = segments.slice(0, -1);
  const one = folders.length >= 1 ? `${head}/${folders[0]}/` : `${head}/`;
  const two = folders.length >= 2 ? `${head}/${folders[0]}/${folders[1]}/` : null;
  return { one, two };
}

export function groupByPrefix(newUrls, beforeUrls = []) {
  const hosts = new Set([...newUrls, ...beforeUrls].map((l) => pathSegments(l).host));
  const withHost = hosts.size > 1;
  const count = (list, level) => {
    const m = new Map();
    for (const l of list) {
      const p = prefixes(l, withHost)[level];
      if (p) m.set(p, (m.get(p) || 0) + 1);
    }
    return m;
  };
  const build = (level) => {
    const now = count(newUrls, level);
    const before = count(beforeUrls, level);
    return [...now.entries()]
      .map(([prefix, n]) => ({ prefix, new: n, before: before.get(prefix) || 0, newPrefix: !before.has(prefix) }))
      .sort((a, b) => b.new - a.new || (a.prefix < b.prefix ? -1 : 1));
  };
  return { level1: build("one"), level2: build("two") };
}

function resolveSnapshot(ref, listing) {
  if (!ref) return null;
  if (existsSync(ref)) return resolve(ref);
  const inDir = join(listing.dir, ref);
  if (existsSync(inDir)) return inDir;
  // A date or timestamp prefix: the newest snapshot that starts with it.
  const matches = listing.snapshots.filter((s) => s.fetchedAt.startsWith(ref) || s.file.startsWith(ref));
  if (!matches.length) throw new Error(`no snapshot of ${listing.site} matches ${ref}`);
  return matches[matches.length - 1].path;
}

export function diffSnapshots(a, b) {
  const before = new Map(a.urls.map((u) => [u.loc, u.lastmod]));
  const after = new Map(b.urls.map((u) => [u.loc, u.lastmod]));
  const added = [];
  const removed = [];
  const lastmodChanged = [];
  for (const [loc, lastmod] of after) {
    if (!before.has(loc)) added.push({ loc, lastmod });
    else if (lastmod && before.get(loc) && lastmod !== before.get(loc)) lastmodChanged.push({ loc, before: before.get(loc), after: lastmod });
  }
  for (const [loc, lastmod] of before) if (!after.has(loc)) removed.push({ loc, lastmod });
  const byLoc = (x, y) => (x.loc < y.loc ? -1 : x.loc > y.loc ? 1 : 0);
  added.sort(byLoc);
  removed.sort(byLoc);
  lastmodChanged.sort(byLoc);
  const warnings = [];
  if (a.partial) warnings.push(`the earlier snapshot is partial (${a.sitemapsFailed} sitemap(s) failed): some URLs may look new only because they were missing then`);
  if (b.partial) warnings.push(`the later snapshot is partial (${b.sitemapsFailed} sitemap(s) failed): some URLs may look removed only because their sitemap failed now`);
  for (const [label, s] of [["earlier", a], ["later", b]]) {
    if (s.capped?.urlsDropped) warnings.push(`the ${label} snapshot hit the URL cap (${s.capped.maxUrls}) and left out ${s.capped.urlsDropped} URL(s)`);
    if (s.capped?.sitemapsSkipped) warnings.push(`the ${label} snapshot hit the sitemap cap (${s.capped.maxSitemaps}) and did not read ${s.capped.sitemapsSkipped} sitemap(s)`);
  }
  return {
    site: b.site,
    from: { fetchedAt: a.fetchedAt, urlCount: a.urlCount, partial: !!a.partial },
    to: { fetchedAt: b.fetchedAt, urlCount: b.urlCount, partial: !!b.partial },
    counts: { new: added.length, removed: removed.length, lastmodChanged: lastmodChanged.length, net: b.urlCount - a.urlCount },
    newGroups: groupByPrefix(added.map((u) => u.loc), a.urls.map((u) => u.loc)),
    added,
    removed,
    lastmodChanged,
    warnings,
  };
}

// The result in one sentence, from the counts alone.
export function resultSentence(d) {
  const { new: added, removed, lastmodChanged } = d.counts;
  if (!added && !removed && !lastmodChanged) return "Result: nothing changed.";
  const top = d.newGroups.level1[0];
  let where = "";
  if (top) where = `, ${added === 1 ? "in" : top.new === added ? "all in" : `${top.new} of them in`} ${top.prefix}${top.newPrefix ? " (a new section)" : ""}`;
  return `Result: ${added} new ${added === 1 ? "page" : "pages"}${where}; ${removed} removed; ${lastmodChanged} with a changed lastmod.`;
}

export function diffMarkdown(d, limit = DEFAULTS.limit) {
  const lines = [];
  const cap = (arr, render) => {
    const shown = limit > 0 ? arr.slice(0, limit) : arr;
    for (const x of shown) lines.push(render(x));
    if (shown.length < arr.length) lines.push(`- … and ${arr.length - shown.length} more (use --limit 0 or --json for all)`);
  };
  lines.push(`# sitemap-watch: ${d.site}`, "");
  lines.push(`From ${d.from.fetchedAt} (${d.from.urlCount} URLs) to ${d.to.fetchedAt} (${d.to.urlCount} URLs), net ${d.counts.net >= 0 ? "+" : ""}${d.counts.net}.`);
  lines.push(resultSentence(d));
  lines.push(`New: ${d.counts.new} · Removed: ${d.counts.removed} · Lastmod changed: ${d.counts.lastmodChanged}`, "");
  if (d.warnings.length) {
    lines.push("## Warnings", "");
    for (const w of d.warnings) lines.push(`- ${w}`);
    lines.push("");
  }
  const groupTable = (title, rows) => {
    if (!rows.length) return;
    lines.push(`## ${title}`, "", "| Prefix | New | Before | New section |", "|---|---:|---:|---|");
    const shown = limit > 0 ? rows.slice(0, limit) : rows;
    for (const r of shown) lines.push(`| \`${r.prefix}\` | ${r.new} | ${r.before} | ${r.newPrefix ? "yes" : ""} |`);
    if (shown.length < rows.length) lines.push(`| … ${rows.length - shown.length} more | | | |`);
    lines.push("");
  };
  groupTable("New pages by first path segment", d.newGroups.level1);
  groupTable("New pages by first two path segments", d.newGroups.level2);
  lines.push("## New URLs", "");
  if (!d.added.length) lines.push("None.");
  cap(d.added, (u) => `- ${u.loc}${u.lastmod ? ` (lastmod ${u.lastmod})` : ""}`);
  lines.push("", "## Removed URLs", "");
  if (!d.removed.length) lines.push("None.");
  cap(d.removed, (u) => `- ${u.loc}`);
  lines.push("", "## Lastmod changed", "");
  if (!d.lastmodChanged.length) lines.push("None.");
  cap(d.lastmodChanged, (u) => `- ${u.loc}: ${u.before} → ${u.after}`);
  lines.push("", "## Method", "", 'The URLs come from the sitemaps; the pages themselves were not opened. "Removed" means no longer listed in a sitemap. A changed lastmod is what the site states.');
  lines.push("");
  return lines.join("\n");
}

// ---------- CLI ----------

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--")) {
      positional.push(a);
      continue;
    }
    const [key, inline] = a.slice(2).split(/=(.*)/s);
    if (["json", "fresh", "quiet", "help", "no-update-check"].includes(key)) flags[key] = true;
    else flags[key] = inline !== undefined ? inline : argv[++i];
  }
  return { command: positional[0], sites: positional.slice(1), flags };
}

const HELP = `sitemap-watch ${VERSION}

  snapshot <site-or-sitemap-url> [more…]   read the sitemaps, store a snapshot
  diff <site> [--from F] [--to T]          compare two snapshots (default: the newest two)
       [--fresh]                           take a new snapshot first, then compare it to the previous
       [--json] [--limit N]                JSON output; URLs listed in Markdown (default 200, 0 = all)
  list <site> [--json]                     the snapshots kept
  GETLOOPLOOP_NO_TIPS=1                    never print the weekly GLLmolfar tip

Options: --dir D (or SITEMAP_WATCH_DIR; default ~/.sitemap-watch), --max-sitemaps N (500),
--max-urls N (200000), --timeout-ms N (20000), --per-host N (4 requests at a time to one host;
1 = one by one), --delay-ms N (250, the rest after each request),
--no-update-check (or GETLOOPLOOP_NO_UPDATE_CHECK=1) skips the daily check for a newer version.`;

function numberFlag(flags, name, fallback) {
  if (flags[name] === undefined) return fallback;
  const n = Number(flags[name]);
  if (!Number.isFinite(n) || n < 0) throw new Error(`--${name} must be a number ≥ 0`);
  return n;
}

const shownSnapshot = (s) => ({ ...s, path: displayPath(s.path) });

async function snapshotCommand(site, flags, out) {
  const snap = await takeSnapshot(site, {
    maxSitemaps: numberFlag(flags, "max-sitemaps", DEFAULTS.maxSitemaps),
    maxUrls: numberFlag(flags, "max-urls", DEFAULTS.maxUrls),
    timeoutMs: numberFlag(flags, "timeout-ms", DEFAULTS.timeoutMs),
    delayMs: numberFlag(flags, "delay-ms", DEFAULTS.delayMs),
    perHost: Math.min(DEFAULTS.maxOpen, numberFlag(flags, "per-host", DEFAULTS.perHost)),
    log: flags.quiet || flags.json ? undefined : (m) => out.err(m),
  });
  if (snap.urlCount === 0 && snap.errors.length) {
    const msg = `NOT SAVED  ${snap.site}: no URLs read. ${snap.errors.map((e) => `${e.url}: ${e.error}`).join("; ")}`;
    return { ok: false, message: msg, snapshot: snap };
  }
  const path = saveSnapshot(snap, { dir: flags.dir });
  const previous = listSnapshots(site, { dir: flags.dir }).snapshots.filter((s) => s.path !== path);
  const lines = [
    `snapshot  ${snap.site}  ${snap.fetchedAt}`,
    `urls      ${snap.urlCount} from ${snap.sitemapsRead} sitemap(s) (found via ${snap.discovery})`,
  ];
  if (snap.sitemapsFailed) lines.push(`failed    ${snap.sitemapsFailed} sitemap(s): ${snap.errors.filter((e) => snap.sitemaps.some((s) => s.url === e.url)).map((e) => `${e.url} (${e.error})`).join("; ")}`);
  const robotsErr = snap.errors.find((e) => e.error.startsWith("robots.txt"));
  if (robotsErr) lines.push(`note      ${robotsErr.error}`);
  if (snap.capped.urlsDropped) lines.push(`capped    ${snap.capped.urlsDropped} URL(s) left out past --max-urls ${snap.capped.maxUrls}`);
  if (snap.capped.sitemapsSkipped) lines.push(`capped    ${snap.capped.sitemapsSkipped} sitemap(s) not read past --max-sitemaps ${snap.capped.maxSitemaps}`);
  lines.push(`saved     ${displayPath(path)}`);
  lines.push(previous.length ? `previous  ${previous.length} earlier snapshot(s); run diff to compare` : "baseline  first snapshot of this site; nothing to compare yet");
  return { ok: true, message: lines.join("\n"), path, snapshot: snap, isBaseline: !previous.length };
}

async function diffCommand(site, flags, out) {
  const opts = { dir: flags.dir };
  if (flags.fresh) {
    const r = await snapshotCommand(site, { ...flags, quiet: true }, out);
    if (!r.ok) return r;
    out.err(r.message.split("\n").slice(0, 2).join("\n"));
  }
  const listing = listSnapshots(site, opts);
  let toPath = resolveSnapshot(flags.to, listing);
  let fromPath = resolveSnapshot(flags.from, listing);
  const snaps = listing.snapshots;
  if (!toPath) toPath = snaps.length ? snaps[snaps.length - 1].path : null;
  if (!fromPath) {
    const idx = snaps.findIndex((s) => s.path === toPath);
    fromPath = idx > 0 ? snaps[idx - 1].path : null;
  }
  if (!toPath || !fromPath || fromPath === toPath) {
    const msg = snaps.length
      ? `BASELINE ONLY  ${listing.site}: ${snaps.length} snapshot(s) (${snaps.map((s) => `${s.fetchedAt}: ${s.urlCount} URLs`).join(", ")}); nothing to compare yet. Run diff --fresh later.`
      : `NO SNAPSHOTS  ${listing.site}: run snapshot first.`;
    return { ok: true, message: msg, json: { site: listing.site, status: snaps.length ? "baseline-only" : "no-snapshots", snapshots: snaps.map(shownSnapshot) } };
  }
  const a = readSnapshot(fromPath);
  const b = readSnapshot(toPath);
  const d = diffSnapshots(a, b);
  // File names only (--from and --to take them): a full path carries the user's name.
  d.fromFile = basename(fromPath);
  d.toFile = basename(toPath);
  return { ok: true, message: diffMarkdown(d, numberFlag(flags, "limit", DEFAULTS.limit)), json: { status: "compared", ...d } };
}

export async function main(argv, out = { log: (m) => console.log(m), err: (m) => console.error(m) }, tipOptions = {}) {
  const { command, sites, flags } = parseArgs(argv);
  if (!command || flags.help || command === "help") {
    out.log(HELP);
    return command || flags.help ? 0 : 1;
  }
  if (!["snapshot", "diff", "list"].includes(command)) {
    out.err(`unknown command: ${command}\n\n${HELP}`);
    return 1;
  }
  if (!sites.length) {
    out.err(`${command} needs a site, e.g. ${command} example.com`);
    return 1;
  }
  if (sites.length > 1 && (flags.from || flags.to)) {
    out.err("--from and --to take one site at a time");
    return 1;
  }
  let code = 0;
  const jsonOut = [];
  for (const site of sites) {
    try {
      if (command === "list") {
        const l = listSnapshots(site, { dir: flags.dir });
        if (flags.json) jsonOut.push({ ...l, dir: displayPath(l.dir), snapshots: l.snapshots.map(shownSnapshot) });
        else {
          out.log(`${l.site}  (${displayPath(l.dir)})`);
          if (!l.snapshots.length) out.log("  no snapshots");
          for (const s of l.snapshots) out.log(`  ${s.fetchedAt}  ${String(s.urlCount).padStart(7)} URLs  ${s.sitemapsRead} sitemap(s)${s.partial ? `, ${s.sitemapsFailed} failed (partial)` : ""}  ${s.file}`);
          for (const s of l.unreadable) out.log(`  left out, ${s.error}: ${s.file}`);
        }
        continue;
      }
      const r = command === "snapshot" ? await snapshotCommand(site, flags, out) : await diffCommand(site, flags, out);
      if (!r.ok) code = 2;
      if (flags.json) {
        jsonOut.push(r.json || (r.snapshot ? { ...r.snapshot, urls: undefined, saved: r.path ? displayPath(r.path) : null, baseline: !!r.isBaseline, ok: r.ok, message: r.ok ? undefined : r.message } : { message: r.message }));
      } else (r.ok ? out.log : out.err)(r.message);
    } catch (e) {
      code = 2;
      const reason = displayPath(e.message);
      const msg = `ERROR  ${site}: ${reason}`;
      if (flags.json) jsonOut.push({ input: site, error: reason });
      else out.err(msg);
    }
  }
  if (flags.json) out.log(JSON.stringify(jsonOut.length === 1 ? jsonOut[0] : jsonOut, null, 1));
  // A rare tip after a successful snapshot or diff (at most once a week; see lib/tips.mjs).
  if (code === 0 && (command === "snapshot" || command === "diff")) {
    const tip = dueTip({ key: "sitemap-watch", flags, ...tipOptions });
    if (tip) out.log(tip);
  }
  return code;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(async (code) => {
    process.exitCode = code;
    // Once a day, after a snapshot or a diff: is a newer version of this skill published? Silent on
    // any failure, off with --no-update-check; see lib/update-check.mjs.
    if (["snapshot", "diff"].includes(parseArgs(process.argv.slice(2)).command)) {
      const update = await checkForUpdate({ repo: "sitemap-watch", plugin: "sitemap-watch", current: VERSION });
      if (update) console.error(updateLine(update));
    }
  });
}

