// Runs against a local fixture server only; no test touches a third-party site.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { gunzipSync, gzipSync } from "node:zlib";
import { mkdirSync, mkdtempSync, rmSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
  parseSitemap,
  parseRobotsSitemaps,
  takeSnapshot,
  saveSnapshot,
  readSnapshot,
  listSnapshots,
  retryAfterMs,
  displayPath,
  resultSentence,
  diffSnapshots,
  diffMarkdown,
  groupByPrefix,
  normaliseInput,
  siteKey,
  main,
  USER_AGENT,
} from "../scripts/sitemap-watch.mjs";

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "sitemap-watch.mjs");
const run = promisify(execFile);

let server;
let base;
let routes = {};
const seenAgents = new Set();

const urlset = (items) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n${items
    .map(([loc, lastmod]) => `  <url><loc>${loc}</loc>${lastmod ? `<lastmod>${lastmod}</lastmod>` : ""}<image:image><image:loc>${loc}/img.png</image:loc></image:image></url>`)
    .join("\n")}\n</urlset>`;
const index = (locs) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${locs.map((l) => `  <sitemap><loc>${l}</loc></sitemap>`).join("\n")}\n</sitemapindex>`;

function stateOne() {
  return {
    "/robots.txt": `User-agent: *\nDisallow:\n\nSitemap: ${base}/sitemap_index.xml\n`,
    "/sitemap_index.xml": index([`${base}/pages.xml`, `${base}/blog.xml.gz`]),
    "/pages.xml": urlset([
      [`${base}/`, "2026-10-01"],
      [`${base}/pricing`, "2026-10-01"],
      [`${base}/features/export`, "2026-10-01"],
    ]),
    "/blog.xml.gz": gzipSync(
      urlset([
        [`${base}/blog/2026/first-post`, "2026-10-02"],
        [`${base}/blog/2026/second-post`, "2026-10-03"],
      ]),
    ),
  };
}

function stateTwo() {
  const s = stateOne();
  s["/sitemap_index.xml"] = index([`${base}/pages.xml`, `${base}/blog.xml.gz`, `${base}/integrations.xml`]);
  s["/pages.xml"] = urlset([
    [`${base}/`, "2026-10-01"],
    [`${base}/pricing`, "2026-10-20"],
    [`${base}/features/export`, "2026-10-01"],
    [`${base}/features/sign`, "2026-10-21"],
  ]);
  s["/blog.xml.gz"] = gzipSync(
    urlset([
      [`${base}/blog/2026/first-post`, "2026-10-02"],
      [`${base}/blog/2026/third-post`, "2026-10-22"],
    ]),
  );
  s["/integrations.xml"] = urlset([
    [`${base}/integrations/slack/setup`, null],
    [`${base}/integrations/slack/faq`, null],
    [`${base}/integrations/drive/setup`, null],
  ]);
  return s;
}

before(async () => {
  server = createServer((req, res) => {
    seenAgents.add(req.headers["user-agent"]);
    const body = routes[req.url.split("?")[0]];
    if (body === undefined) {
      res.writeHead(404, { "content-type": "text/plain" });
      return res.end("not found");
    }
    if (body === "TIMEOUT") return; // never answers
    res.writeHead(200, { "content-type": Buffer.isBuffer(body) ? "application/gzip" : "application/xml" });
    res.end(body);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.closeAllConnections?.();
  server.close();
});

const fast = { delayMs: 0, timeoutMs: 3000 };

test("parseSitemap reads urlsets, indexes, lastmod, entities and skips image:loc", () => {
  const u = parseSitemap(urlset([["https://a.test/x?a=1&amp;b=2", "2026-01-01"], ["https://a.test/y", null]]));
  assert.equal(u.kind, "urlset");
  assert.deepEqual(u.entries, [
    { loc: "https://a.test/x?a=1&b=2", lastmod: "2026-01-01" },
    { loc: "https://a.test/y", lastmod: null },
  ]);
  const i = parseSitemap(index(["https://a.test/s1.xml", "https://a.test/s2.xml"]));
  assert.equal(i.kind, "index");
  assert.equal(i.entries.length, 2);
  assert.equal(parseSitemap("<html><body>hi</body></html>").kind, "unknown");
  assert.equal(parseSitemap("<urlset><url><loc><![CDATA[https://a.test/c]]></loc></url></urlset>").entries[0].loc, "https://a.test/c");
});

test("parseRobotsSitemaps takes every Sitemap line, any case", () => {
  assert.deepEqual(parseRobotsSitemaps("User-agent: *\nsitemap: https://a.test/one.xml\r\nSITEMAP:https://a.test/two.xml\n# Sitemap: no"), [
    "https://a.test/one.xml",
    "https://a.test/two.xml",
  ]);
});

test("inputs: bare hosts get https, www is folded into one site key, Russian domains are refused", () => {
  assert.equal(normaliseInput("example.com").href, "https://example.com/");
  assert.equal(siteKey(normaliseInput("www.example.com")), "example.com");
  assert.equal(siteKey(normaliseInput("http://127.0.0.1:8080/")), "127.0.0.1_8080");
  assert.throws(() => normaliseInput("ftp://example.com"), /http/);
  assert.throws(() => normaliseInput("shop.example.ru"), /refused/);
});

test("snapshot follows robots.txt, the index and a gzipped child", async () => {
  routes = stateOne();
  const s = await takeSnapshot(base, fast);
  assert.equal(s.discovery, "robots.txt");
  assert.equal(s.urlCount, 5);
  assert.equal(s.sitemapsRead, 3);
  assert.equal(s.partial, false);
  assert.deepEqual(s.errors, []);
  assert.ok(s.urls.some((u) => u.loc.endsWith("/blog/2026/second-post") && u.lastmod === "2026-10-03"));
  assert.ok(seenAgents.has(USER_AGENT));
});

test("snapshot falls back to /sitemap.xml when robots.txt names none", async () => {
  routes = { "/robots.txt": "User-agent: *\nDisallow:\n", "/sitemap.xml": urlset([[`${base}/a`, null]]) };
  const s = await takeSnapshot(base, fast);
  assert.match(s.discovery, /sitemap\.xml/);
  assert.equal(s.urlCount, 1);
});

test("a failing child sitemap is reported, not fatal, and marks the snapshot partial", async () => {
  routes = stateOne();
  routes["/sitemap_index.xml"] = index([`${base}/pages.xml`, `${base}/missing.xml`]);
  const s = await takeSnapshot(base, fast);
  assert.equal(s.urlCount, 3);
  assert.equal(s.partial, true);
  assert.equal(s.sitemapsFailed, 1);
  assert.match(s.errors[0].error, /404/);
});

test("a timeout is reported per sitemap", async () => {
  routes = { "/slow-sitemap.xml": "TIMEOUT" };
  const s = await takeSnapshot(`${base}/slow-sitemap.xml`, { delayMs: 0, timeoutMs: 300 });
  assert.equal(s.urlCount, 0);
  assert.match(s.errors[0].error, /timed out/);
});

test("caps are reported, never silent", async () => {
  routes = stateOne();
  const urlCapped = await takeSnapshot(base, { ...fast, maxUrls: 2 });
  assert.equal(urlCapped.urlCount, 2);
  assert.equal(urlCapped.capped.urlsDropped, 3);
  const mapCapped = await takeSnapshot(base, { ...fast, maxSitemaps: 2 });
  assert.equal(mapCapped.capped.sitemapsSkipped, 1);
  assert.equal(mapCapped.capped.sitemapsSkippedSample.length, 1);
});

test("an index that points at itself does not loop", async () => {
  routes = { "/sitemap.xml": index([`${base}/sitemap.xml`, `${base}/a.xml`]), "/a.xml": urlset([[`${base}/a`, null]]) };
  const s = await takeSnapshot(`${base}/sitemap.xml`, fast);
  assert.equal(s.sitemaps.length, 2);
  assert.equal(s.urlCount, 1);
});

test("diff finds new, removed and lastmod-changed URLs and groups the new ones", async () => {
  routes = stateOne();
  const a = await takeSnapshot(base, fast);
  routes = stateTwo();
  const b = await takeSnapshot(base, fast);
  const d = diffSnapshots(a, b);
  assert.deepEqual(d.counts, { new: 5, removed: 1, lastmodChanged: 1, net: 4 });
  assert.ok(d.removed[0].loc.endsWith("/blog/2026/second-post"));
  assert.ok(d.lastmodChanged[0].loc.endsWith("/pricing"));
  assert.deepEqual(d.newGroups.level1[0], { prefix: "/integrations/", new: 3, before: 0, newPrefix: true });
  const features = d.newGroups.level1.find((g) => g.prefix === "/features/");
  assert.deepEqual(features, { prefix: "/features/", new: 1, before: 1, newPrefix: false });
  assert.deepEqual(d.newGroups.level2[0], { prefix: "/integrations/slack/", new: 2, before: 0, newPrefix: true });
  assert.deepEqual(d.warnings, []);
});

test("groupByPrefix puts root pages under / and adds the host when hosts differ", () => {
  const g = groupByPrefix(["https://a.test/x", "https://a.test/docs/y"]);
  assert.deepEqual(g.level1.map((r) => r.prefix).sort(), ["/", "/docs/"]);
  const h = groupByPrefix(["https://a.test/docs/y", "https://b.test/docs/z"]);
  assert.deepEqual(h.level1.map((r) => r.prefix).sort(), ["a.test/docs/", "b.test/docs/"]);
});

test("diff warns when a snapshot was partial", async () => {
  routes = stateOne();
  const a = await takeSnapshot(base, fast);
  routes = stateOne();
  routes["/sitemap_index.xml"] = index([`${base}/pages.xml`, `${base}/gone.xml`]);
  const b = await takeSnapshot(base, fast);
  const d = diffSnapshots(a, b);
  assert.equal(d.counts.removed, 2);
  assert.match(d.warnings.join(" "), /later snapshot is partial/);
});

test("CLI: snapshot, baseline message, diff, --fresh, list and --json, in a temp state dir", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sitemap-watch-"));
  try {
    const env = { ...process.env, SITEMAP_WATCH_DIR: dir };
    const cli = (...args) => run(process.execPath, [SCRIPT, ...args, "--delay-ms", "0"], { env });
    routes = stateOne();
    const first = await cli("snapshot", base);
    assert.match(first.stdout, /urls\s+5 from 3 sitemap/);
    assert.match(first.stdout, /baseline/);

    const early = await cli("diff", base);
    assert.match(early.stdout, /BASELINE ONLY/);

    routes = stateTwo();
    const fresh = await cli("diff", base, "--fresh");
    assert.match(fresh.stdout, /New: 5 · Removed: 1 · Lastmod changed: 1/);
    assert.match(fresh.stdout, /\| `\/integrations\/` \| 3 \| 0 \| yes \|/);

    const json = JSON.parse((await cli("diff", base, "--json")).stdout);
    assert.equal(json.status, "compared");
    assert.equal(json.counts.new, 5);

    const limited = await cli("diff", base, "--limit", "2");
    assert.match(limited.stdout, /and 3 more/);

    const list = await cli("list", base);
    assert.equal((list.stdout.match(/URLs/g) || []).length, 2);
    const key = readdirSync(dir)[0];
    assert.equal(key, siteKey(new URL(base)));
    const saved = readdirSync(join(dir, key)).sort((x, y) => (readSnapshot(join(dir, key, x)).fetchedAt < readSnapshot(join(dir, key, y)).fetchedAt ? -1 : 1));
    assert.equal(saved.length, 2);
    assert.equal(readSnapshot(join(dir, key, saved[0])).urlCount, 5);

    const byDate = JSON.parse((await cli("diff", base, "--from", saved[0], "--to", saved[1], "--json")).stdout);
    assert.equal(byDate.counts.net, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("CLI: a site with no readable sitemap saves nothing and exits 2", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sitemap-watch-"));
  try {
    routes = { "/robots.txt": "User-agent: *\n" };
    const lines = [];
    const code = await main(["snapshot", base, "--dir", dir, "--delay-ms", "0"], { log: (m) => lines.push(m), err: (m) => lines.push(m) });
    assert.equal(code, 2);
    assert.match(lines.join("\n"), /NOT SAVED.*404/s);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("saveSnapshot never overwrites a snapshot taken in the same second", () => {
  const dir = mkdtempSync(join(tmpdir(), "sitemap-watch-"));
  try {
    const snap = { site: "a.test", fetchedAt: "2026-11-01T10:00:00.000Z", urls: [], urlCount: 0 };
    const p1 = saveSnapshot(snap, { dir });
    const p2 = saveSnapshot(snap, { dir });
    assert.notEqual(p1, p2);
    assert.ok(!basename(p1).includes(":"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- reading several at a time ----------

// Its own server: counts what is open at once and can refuse.
async function withServer(handler, fn) {
  const stats = { open: 0, most: 0, hits: {} };
  const s = createServer(async (req, res) => {
    stats.open++;
    stats.most = Math.max(stats.most, stats.open);
    stats.hits[req.url] = (stats.hits[req.url] || 0) + 1;
    const { status = 200, body = "", headers = {}, wait = 0 } = handler(req.url, stats, `http://${req.headers.host}`);
    await new Promise((r) => setTimeout(r, wait));
    stats.open--;
    res.writeHead(status, headers);
    res.end(body);
  });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${s.address().port}`, stats);
  } finally {
    s.closeAllConnections?.();
    s.close();
  }
}

// 41 sitemaps; later ones answer sooner, every one also lists a shared URL with its own lastmod.
const many = (robots = "") => (url, stats, origin) => {
  if (url === "/robots.txt") return { body: `${robots}Sitemap: ${origin}/index.xml\n` };
  if (url === "/index.xml") return { body: index(Array.from({ length: 40 }, (_, i) => `${origin}/s${i}.xml`)) };
  const n = Number(/s(\d+)/.exec(url)[1]);
  if (n === 7) return { status: 404, wait: 60 };
  return { wait: 45 - n, body: urlset([[`${origin}/shared`, `2026-01-${String((n % 28) + 1).padStart(2, "0")}`], [`${origin}/p${n}`, null]]) };
};

test("several sitemaps are read at once, never more than the limit, with the result of one-by-one reading", async () => {
  await withServer(many(), async (origin, stats) => {
    const strip = ({ fetchedAt, ...rest }) => rest;
    const one = strip(await takeSnapshot(origin, { ...fast, perHost: 1 }));
    assert.equal(stats.most, 1);
    const four = strip(await takeSnapshot(origin, fast));
    assert.equal(stats.most, 4);
    assert.deepEqual(four, one);
    assert.equal(four.urls.find((u) => u.loc.endsWith("/shared")).lastmod, "2026-01-01");
    assert.equal(four.sitemapsFailed, 1);
    const capped = { ...fast, maxSitemaps: 9, maxUrls: 5 };
    assert.deepEqual(strip(await takeSnapshot(origin, capped)), strip(await takeSnapshot(origin, { ...capped, perHost: 1 })));
  });
});

test("a Crawl-delay in robots.txt keeps the reading one by one", async () => {
  await withServer(many("User-agent: *\nCrawl-delay: 1\n"), async (origin, stats) => {
    await takeSnapshot(origin, fast);
    assert.equal(stats.most, 1);
  });
});

test("a 429 or 503 is waited out, and the host is then read one at a time", async () => {
  const base = many();
  let after = 0;
  let mostAfter = 0;
  await withServer(
    (url, stats, origin) => {
      if (/s[35]\.xml/.test(url) && stats.hits[url] === 1) return { status: url.includes("s3") ? 429 : 503, headers: url.includes("s3") ? { "retry-after": "0" } : {} };
      if (stats.hits["/s5.xml"] > 1 && after++ > 4) mostAfter = Math.max(mostAfter, stats.open);
      return base(url, stats, origin);
    },
    async (origin, stats) => {
      const s = await takeSnapshot(origin, { ...fast, backoffMs: 30 });
      assert.equal(s.sitemapsFailed, 1); // only the 404
      assert.equal(stats.hits["/s3.xml"], 2);
      assert.equal(stats.hits["/s5.xml"], 2);
      assert.equal(mostAfter, 1);
    },
  );
});

test("a host that keeps refusing is not asked again and again", async () => {
  await withServer(
    (url, stats, origin) => (/s\d/.test(url) ? { status: 429 } : many()(url, stats, origin)),
    async (origin, stats) => {
      const s = await takeSnapshot(origin, { ...fast, backoffMs: 5 });
      assert.equal(s.sitemapsFailed, 40);
      assert.match(s.errors[0].error, /HTTP 429/);
      const requests = Object.values(stats.hits).reduce((a, b) => a + b, 0);
      assert.ok(requests <= 2 + 40 + 12, `${requests} requests`);
    },
  );
});

test("a Retry-After longer than we wait fails at once; seconds and dates are read", async () => {
  await withServer(
    () => ({ status: 503, headers: { "retry-after": "3600" } }),
    async (origin, stats) => {
      const s = await takeSnapshot(`${origin}/sitemap.xml`, fast);
      assert.match(s.errors[0].error, /HTTP 503/);
      assert.equal(stats.hits["/sitemap.xml"], 1);
    },
  );
  assert.equal(retryAfterMs("12"), 12000);
  assert.equal(retryAfterMs("Sat, 26 Dec 2026 10:00:05 GMT", Date.parse("2026-12-26T10:00:00Z")), 5000);
  assert.equal(retryAfterMs("soon"), null);
  assert.equal(retryAfterMs(null), null);
});

// ---------- stored snapshots ----------

test("snapshots are stored gzipped and whole; plain ones from 1.104 are still listed and compared", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sitemap-watch-"));
  try {
    const urls = Array.from({ length: 5000 }, (_, i) => ({ loc: `https://a.test/blog/post-${i}`, lastmod: "2026-01-01" }));
    const old = { site: "a.test", fetchedAt: "2026-11-01T10:00:00.000Z", sitemapsRead: 1, sitemapsFailed: 0, urls, urlCount: urls.length };
    mkdirSync(join(dir, "a.test"));
    const oldPath = join(dir, "a.test", "2026-11-01T10-00-00.000Z.json");
    writeFileSync(oldPath, JSON.stringify(old, null, 1));
    const oldBytes = readFileSync(oldPath);

    // The same second as the old one: neither is replaced.
    const path = saveSnapshot({ ...old, urls: urls.slice(1), urlCount: urls.length - 1 }, { dir });
    assert.ok(path.endsWith("-2.json.gz"));
    assert.deepEqual(readFileSync(oldPath), oldBytes);
    assert.ok(statSync(path).size * 10 < oldBytes.length);
    assert.equal(JSON.parse(gunzipSync(readFileSync(path))).urlCount, 4999);
    assert.equal(readdirSync(join(dir, "a.test")).length, 2, "no temporary file is left");

    const later = saveSnapshot({ ...old, fetchedAt: "2026-11-09T10:00:00.000Z", urls: urls.slice(2), urlCount: urls.length - 2 }, { dir });
    const lines = [];
    const out = { log: (m) => lines.push(m), err: (m) => lines.push(m) };
    assert.equal(await main(["diff", "a.test", "--dir", dir, "--from", basename(oldPath), "--json"], out), 0);
    const d = JSON.parse(lines.join("\n"));
    assert.equal(d.counts.removed, 2);
    assert.equal(d.toFile, basename(later));

    // A damaged file is named, not silently dropped, and does not stop the others.
    writeFileSync(join(dir, "a.test", "2026-11-10T10-00-00.000Z.json.gz"), readFileSync(later).subarray(0, 200));
    const l = listSnapshots("a.test", { dir });
    assert.equal(l.snapshots.length, 3);
    assert.equal(l.unreadable.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the output never carries the home folder", async () => {
  assert.equal(displayPath(join(homedir(), ".sitemap-watch", "a.test")), join("~", ".sitemap-watch", "a.test"));
  // A state folder under a stand-in home folder, read by a real run.
  const home = mkdtempSync(join(tmpdir(), "home-of-somebody-"));
  try {
    const env = { ...process.env, HOME: home, USERPROFILE: home, SITEMAP_WATCH_DIR: "" };
    const cli = async (...args) => {
      const r = await run(process.execPath, [SCRIPT, ...args, "--delay-ms", "0"], { env });
      return r.stdout + r.stderr;
    };
    routes = stateOne();
    let all = await cli("snapshot", base);
    all += await cli("diff", base, "--json");
    routes = stateTwo();
    all += await cli("snapshot", base, "--json");
    all += await cli("diff", base);
    all += await cli("diff", base, "--json");
    all += await cli("list", base);
    all += await cli("list", base, "--json");
    assert.ok(!all.includes("home-of-somebody"), all);
    assert.match(all, /~/);
    const dir = join(home, ".sitemap-watch");
    for (const f of readdirSync(join(dir, siteKey(new URL(base))))) assert.ok(!JSON.stringify(readSnapshot(join(dir, siteKey(new URL(base)), f))).includes("home-of-somebody"));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the diff opens with the result and ends with the method", () => {
  const snap = (at, ...paths) => ({ site: "a.test", fetchedAt: at, urlCount: paths.length, urls: paths.map((p) => ({ loc: `https://a.test${p}`, lastmod: null })) });
  const d = diffSnapshots(snap("2026-11-01", "/a"), snap("2026-11-08", "/a", "/docs/x", "/docs/y", "/b"));
  assert.equal(resultSentence(d), "Result: 3 new pages, 2 of them in /docs/ (a new section); 0 removed; 0 with a changed lastmod.");
  const md = diffMarkdown(d);
  assert.ok(md.indexOf("Result:") < md.indexOf("## "));
  assert.ok(md.lastIndexOf("## ") === md.indexOf("## Method"));
  assert.equal(resultSentence(diffSnapshots(snap("1", "/a"), snap("2", "/a"))), "Result: nothing changed.");
});
