// End-to-end tests for quote-cache.html.
// Drives a real headless Chrome over the DevTools Protocol, using only Node built-ins
// (node:test, child_process, global WebSocket). Run with: node --test tests/*.test.mjs
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const PAGE_URL = pathToFileURL(resolve(import.meta.dirname, "..", "quote-cache.html")).href;

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium-browser",
    "/usr/bin/chromium",
  ].filter(Boolean);
  const found = candidates.find(p => existsSync(p));
  if (!found) throw new Error("Chrome not found; set CHROME_PATH");
  return found;
}

let chrome, ws, sessionId, profileDir, msgId = 0;
const pending = new Map();

function send(method, params = {}, sid) {
  const id = ++msgId;
  ws.send(JSON.stringify({ id, method, params, ...(sid ? { sessionId: sid } : {}) }));
  return new Promise((res, rej) => pending.set(id, { res, rej }));
}

// Evaluate an async function in the page and return its result.
async function page(fn, ...args) {
  const expression = `(${fn})(...${JSON.stringify(args)})`;
  const r = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error("Page error: " + JSON.stringify(r.exceptionDetails));
  return r.result.value;
}

// Click a quote button, capture the status shown right away, wait for any slow load, then read state.
function request(id) {
  return page(async (id) => {
    const t0 = performance.now();
    document.querySelector(`button[data-id="${id}"]`).click();
    const badge = document.querySelector("#result .status");
    const immediate = { text: badge.textContent.trim(), color: getComputedStyle(badge).backgroundColor };
    await new Promise(r => {
      const tick = () => document.querySelector("#buttons button").disabled ? setTimeout(tick, 20) : r();
      tick();
    });
    const elapsed = performance.now() - t0;
    return { immediate, elapsed, ...window.__readState() };
  }, id);
}

before(async () => {
  profileDir = mkdtempSync(join(tmpdir(), "quote-cache-chrome-"));
  const args = ["--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
    "--remote-debugging-port=0", `--user-data-dir=${profileDir}`, "about:blank"];
  if (process.env.CI) args.push("--no-sandbox", "--disable-dev-shm-usage");
  chrome = spawn(findChrome(), args, { stdio: ["ignore", "ignore", "pipe"] });

  const wsUrl = await new Promise((res, rej) => {
    let buf = "";
    const fail = why => rej(new Error(`Chrome did not start (${why}). stderr:\n${buf.slice(-2000)}`));
    const timer = setTimeout(() => fail("timed out"), 30000);
    chrome.on("error", e => { clearTimeout(timer); fail(e.message); });
    chrome.on("exit", (code, sig) => { clearTimeout(timer); fail(`exited code=${code} signal=${sig}`); });
    chrome.stderr.on("data", d => {
      buf += d;
      const m = buf.match(/DevTools listening on (ws:\/\/\S+)/);
      if (m) { clearTimeout(timer); res(m[1]); }
    });
  });

  ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = e => {
    const msg = JSON.parse(e.data);
    if (msg.id && pending.has(msg.id)) {
      const { res, rej } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? rej(new Error(msg.error.message)) : res(msg.result);
    }
  };

  const { targetId } = await send("Target.createTarget", { url: PAGE_URL });
  ({ sessionId } = await send("Target.attachToTarget", { targetId, flatten: true }));
  await page(async () => {
    while (document.readyState !== "complete") await new Promise(r => setTimeout(r, 20));
  });

  // Install a state reader and a watcher that records the most cache slots ever filled at once.
  await page(() => {
    window.__maxCached = 0;
    const count = () => document.querySelectorAll("#cache .slot.filled").length;
    new MutationObserver(() => { window.__maxCached = Math.max(window.__maxCached, count()); })
      .observe(document.getElementById("cache"), { childList: true, subtree: true });
    window.__readState = () => ({
      cache: [...document.querySelectorAll("#cache .slot.filled .tag")].map(t => t.textContent.trim()),
      filled: count(),
      maxCached: window.__maxCached,
      hits: +document.getElementById("hits").textContent,
      misses: +document.getElementById("misses").textContent,
      evictions: +document.getElementById("evicts").textContent,
      evictionLog: [...document.querySelectorAll("#eviction-log li:not(.empty-log)")].map(li => li.textContent.trim()),
      quote: document.querySelector("#result blockquote")?.textContent.trim() ?? "",
    });
  });
});

after(async () => {
  try { ws?.close(); } catch {}
  if (chrome && chrome.exitCode === null) {
    const exited = new Promise(r => chrome.once("exit", r));
    chrome.kill();
    await Promise.race([exited, new Promise(r => setTimeout(r, 5000))]);
  }
  try { rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
});

const GREEN = "rgb(18, 161, 80)";  // --hit
const RED = "rgb(230, 57, 70)";    // --miss

test("page has 10 quotes with authors and a rights disclaimer", async () => {
  const info = await page(() => ({
    quotes: document.querySelectorAll("#storage li").length,
    authors: [...document.querySelectorAll("#storage li .author")].filter(a => a.textContent.trim().length > 2).length,
    disclaimer: document.querySelector(".disclaimer")?.textContent ?? "",
  }));
  assert.equal(info.quotes, 10);
  assert.equal(info.authors, 10);
  assert.match(info.disclaimer, /does not own the rights/i);
});

test("requesting A, B, C, D gives 4 misses and evicts A (least recently used)", async () => {
  let s;
  for (const id of ["A", "B", "C", "D"]) {
    s = await request(id);
    assert.equal(s.immediate.text, "MISS", `${id} should be a MISS`);
    assert.equal(s.immediate.color, RED, "MISS badge should be red");
    assert.ok(s.elapsed >= 950, `${id} miss should take ~1s (took ${Math.round(s.elapsed)}ms)`);
    assert.ok(s.filled <= 3);
  }
  assert.equal(s.misses, 4);
  assert.equal(s.hits, 0);
  assert.equal(s.evictions, 1);
  assert.deepEqual(s.cache, ["B", "C", "D"]);
  assert.equal(s.evictionLog.length, 1);
  assert.match(s.evictionLog[0], /evicted A .*make room for D/);
});

test("requesting B next is an instant green HIT", async () => {
  const s = await request("B");
  assert.equal(s.immediate.text, "HIT");
  assert.equal(s.immediate.color, GREEN, "HIT badge should be green");
  assert.ok(s.elapsed < 300, `hit should be instant (took ${Math.round(s.elapsed)}ms)`);
  assert.match(s.quote, /No one is useless in this world/);
  assert.equal(s.hits, 1);
  assert.equal(s.misses, 4);
  assert.deepEqual(s.cache, ["C", "D", "B"], "B becomes most recently used");
});

test("LRU order is respected: after hitting B, C is evicted next", async () => {
  const s = await request("E");
  assert.deepEqual(s.cache, ["D", "B", "E"]);
  assert.match(s.evictionLog[0], /evicted C .*make room for E/);
});

test("cache never displays more than 3 quotes", async () => {
  for (const id of ["F", "B", "G", "H", "B", "I"]) {
    const s = await request(id);
    assert.ok(s.filled <= 3, `cache showed ${s.filled} quotes after ${id}`);
  }
  const { maxCached } = await page(() => window.__readState());
  assert.ok(maxCached <= 3, `cache displayed ${maxCached} quotes at some point`);
  assert.equal(maxCached, 3);
});
