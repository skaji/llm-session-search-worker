import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { build } from "esbuild";
import { Miniflare, convertV4MiniflareOptions } from "miniflare";
let mf, denied, anonymous;
before(async () => {
  const bundle = await build({
    entryPoints: ["src/index.ts"],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    external: ["node:async_hooks"],
    loader: { ".txt": "text" },
  });
  const options = {
    modules: true,
    script: bundle.outputFiles[0].text,
    compatibilityDate: "2026-09-26",
    compatibilityFlags: ["nodejs_als"],
    bindings: { ALLOWED_EMAIL: "you@example.com" },
    d1Databases: ["DB", "MIGRATION_DB"],
  };
  mf = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          ...options,
          name: "app",
          access: { aud: "local", identity: { email: "you@example.com" } },
        },
      ],
    }),
  );
  denied = new Miniflare(
    convertV4MiniflareOptions({
      workers: [
        {
          ...options,
          name: "app",
          access: { aud: "local", identity: { email: "other@example.com" } },
        },
      ],
    }),
  );
  anonymous = new Miniflare(
    convertV4MiniflareOptions({ workers: [{ ...options, name: "app" }] }),
  );
  const db = await mf.getD1Database("DB");
  // D1 exec accepts one statement per line; keep trigger bodies intact.
  for (const file of (await readdir("migrations"))
    .filter((f) => f.endsWith(".sql"))
    .sort()) {
    await applyMigration(db, file);
  }
});
async function applyMigration(db, file) {
  const sql = await readFile(`migrations/${file}`, "utf8");
  const statements = sql.match(
    /CREATE TRIGGER[\s\S]*?END;|(?:CREATE (?:TABLE|INDEX|VIRTUAL TABLE)|ALTER TABLE|UPDATE)[\s\S]*?;/g,
  );
  await db.batch(statements.map((statement) => db.prepare(statement)));
}
after(async () => {
  await Promise.all([mf, denied, anonymous].map((m) => m?.dispose()));
});
const session = {
  device: "macbook",
  source: "codex",
  source_id: "session-a",
  title: "<script>alert(1)</script>",
  cwd: "/projects/demo",
  path: "/fixture/a.jsonl",
  archived: 0,
  updated_at_ms: 1000,
};
async function post(records, s = session) {
  return mf.dispatchFetch("https://example.com/api/v1/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ session: s, records }),
  });
}
async function get(path) {
  const response = await mf.dispatchFetch("https://example.com" + path);
  assert.equal(response.status, 200);
  return response.json();
}
test("Access identity is required; a forged email header is insufficient", async () => {
  for (const instance of [denied, anonymous]) {
    const r = await instance.dispatchFetch("https://example.com/", {
      headers: {
        "Cf-Access-Authenticated-User-Email": "you@example.com",
        Authorization: "Bearer old-probe-secret",
      },
    });
    assert.equal(r.status, 403);
  }
});
test("delta sync, FTS, isolation, pagination, and HTML escaping", async () => {
  const records = [
    {
      line: 1,
      role: "user",
      text: "Hello GitHub Actions 日本語検索 <img src=x>",
    },
    { line: 3, role: "assistant", text: "secondterm 日本語検索" },
  ];
  assert.equal((await post(records)).status, 200);
  assert.equal((await (await post(records)).json()).rows_written, 0);
  let results = await get("/api/v1/search?q=GitHub+secondterm&cwd=%2Fprojects");
  assert.equal(results.results.length, 1);
  assert.equal((await get("/api/v1/search?q=%22Hub+Act%22")).results.length, 1);
  assert.equal((await get("/api/v1/search?q=語検")).results.length, 1);
  assert.equal(
    (await get("/api/v1/search?q=GitHub&cwd=%2Fproject")).results.length,
    0,
  );
  await post(records, { ...session, device: "imac" });
  assert.equal((await get("/api/v1/search?q=GitHub")).results.length, 2);
  assert.equal((await get("/api/v1/search")).total_sessions, 2);
  assert.equal((await get("/api/v1/search?device=unknown")).total_sessions, 0);
  const filtered = await get(
    "/api/v1/search?q=missing-term&cwd=%2Fmissing&device=macbook",
  );
  assert.equal(filtered.results.length, 0);
  assert.equal(filtered.total_sessions, 1);
  const searchHTML = await (
    await mf.dispatchFetch("https://example.com/?q=missing-term&device=macbook")
  ).text();
  assert.ok(searchHTML.includes('placeholder="1 session"'));
  const id = results.results[0].id;
  let detail = await get(`/api/v1/sessions/${id}`);
  assert.equal(detail.records.length, 2);
  const html = await (
    await mf.dispatchFetch(`https://example.com/sessions/${id}`)
  ).text();
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("&lt;img"));
  assert.ok(!html.includes("<script>"));
  await post([{ line: 1, role: "user", text: "replacement" }]);
  assert.equal(
    (await get("/api/v1/search?q=GitHub&device=macbook")).results.length,
    0,
  );
  assert.equal((await get("/api/v1/search?q=replacement")).results.length, 1);
  await post([{ line: 1, role: "user", text: null }]);
  assert.equal((await get("/api/v1/search?q=replacement")).results.length, 0);
  await post(
    Array.from({ length: 40 }, (_, i) => ({
      line: 10 + i,
      role: "user",
      text: "pagination",
    })),
  );
  detail = await get(`/api/v1/sessions/${id}`);
  assert.equal(detail.records.length, 40);
  assert.ok(detail.next_after);
  const next = await get(`/api/v1/sessions/${id}?after=${detail.next_after}`);
  assert.ok(next.records[0].line > detail.records.at(-1).line);
  assert.equal(
    (
      await mf.dispatchFetch("https://example.com/api/v1/devices/imac", {
        method: "DELETE",
      })
    ).status,
    200,
  );
  assert.equal((await get("/api/v1/search?q=GitHub")).results.length, 0);
});
test("session pages and the API paginate 40 messages", async () => {
  const s = { ...session, source_id: "html-pagination" };
  const records = Array.from({ length: 41 }, (_, i) => ({
    line: (i + 1) * 3,
    role: i % 2 ? "assistant" : "user",
    text: "htmlpaginationneedle",
  }));
  assert.equal((await post(records.slice(0, 40), s)).status, 200);
  assert.equal((await post(records.slice(40), s)).status, 200);
  const { results } = await get("/api/v1/search?q=htmlpaginationneedle");
  const id = results[0].id;
  const readPage = async (path) => {
    const response = await mf.dispatchFetch(`https://example.com${path}`);
    assert.equal(response.status, 200);
    const html = await response.text();
    return {
      html,
      lines: [...html.matchAll(/<article id="line-(\d+)"/g)].map((m) =>
        Number(m[1]),
      ),
    };
  };
  const first = await readPage(`/sessions/${id}?markdown=1`);
  assert.deepEqual(
    first.lines,
    records.slice(0, 40).map((r) => r.line),
  );
  const nextHref = first.html
    .match(/<a href="([^"]+)">Next messages →<\/a>/)[1]
    .replaceAll("&amp;", "&");
  const nextURL = new URL(nextHref, "https://example.com");
  assert.equal(nextURL.searchParams.get("after"), "120");
  assert.equal(nextURL.searchParams.get("markdown"), "1");
  const next = await readPage(nextHref);
  assert.deepEqual(next.lines, [123]);
  assert.ok(!next.html.includes("Next messages →"));
  const exact = await readPage(`/sessions/${id}?after=3`);
  assert.deepEqual(
    exact.lines,
    records.slice(1).map((r) => r.line),
  );
  assert.ok(!exact.html.includes("Next messages →"));
  const api = await get(`/api/v1/sessions/${id}`);
  assert.deepEqual(api.records, records.slice(0, 40));
  assert.equal(api.next_after, 120);
  const apiTail = await get(`/api/v1/sessions/${id}?after=${api.next_after}`);
  assert.deepEqual(apiTail.records, records.slice(40));
  assert.equal(apiTail.next_after, null);
});

test("invalid input, large bodies, and cross-origin writes are rejected", async () => {
  assert.equal(
    (
      await post([
        { line: 1, role: "user", text: "x" },
        { line: 1, role: "user", text: "y" },
      ])
    ).status,
    400,
  );
  assert.equal(
    (
      await post(
        Array.from({ length: 41 }, (_, i) => ({
          line: i + 1,
          role: "user",
          text: "x",
        })),
      )
    ).status,
    400,
  );
  assert.equal(
    (await post([{ line: 1, role: "user", text: "x".repeat(128 * 1024) }]))
      .status,
    413,
  );
  assert.equal(
    (
      await mf.dispatchFetch("https://example.com/api/v1/devices/macbook", {
        method: "DELETE",
        headers: { Origin: "https://evil.example" },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await mf.dispatchFetch(
        "https://example.com/api/v1/search?q=" +
          encodeURIComponent("a b c d e f"),
      )
    ).status,
    400,
  );
  assert.equal(
    (await mf.dispatchFetch("https://example.com/api/v1/search?offset=-1"))
      .status,
    400,
  );
});

test("Go CLI sync works against the Worker", async () => {
  const { mkdtemp, writeFile, mkdir, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFile, spawn } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const exec = promisify(execFile);
  const dir = await mkdtemp(join(tmpdir(), "session-sync-test-"));
  const binary = join(dir, "sync");
  const home = join(dir, "codex");
  const configDir = join(dir, "config");
  await mkdir(join(home, "sessions"), { recursive: true });
  await mkdir(configDir);
  const url = (await mf.ready).origin;
  await writeFile(
    join(configDir, "config.json"),
    JSON.stringify({ url, device: "cli-test", token: "" }),
    { mode: 0o600 },
  );
  const source = join(
    home,
    "sessions",
    "019e992e-38ca-7a92-8dc6-45f54a2bad8d.jsonl",
  );
  const row = (text) =>
    JSON.stringify({
      type: "response_item",
      payload: { role: "user", content: [{ type: "input_text", text }] },
    }) + "\n";
  await writeFile(source, row("cliunique alpha"));
  await exec("go", [
    "build",
    "-o",
    binary,
    "./cmd/llm-session-search-worker-sync",
  ]);
  const options = [
    "-data-dir",
    configDir,
    "-codex-home",
    home,
    "-claude-home",
    "",
  ];
  const run = (...args) => exec(binary, args, { timeout: 15000 });
  let foreground;
  try {
    let output = await run("-once", ...options);
    assert.equal(JSON.parse(output.stdout).Changed, 1);
    output = await run("-once", ...options);
    assert.equal(JSON.parse(output.stdout).Requests, 0);
    await writeFile(source, row("cliunique alpha") + row("cliunique beta"));
    output = await run("-once", ...options);
    assert.equal(JSON.parse(output.stdout).Records, 1);
    output = await run("search", "-data-dir", configDir, "cliunique");
    assert.equal(JSON.parse(output.stdout).results.length, 1);
    await writeFile(source, row("cliunique replacement"));
    await run("-once", ...options);
    assert.equal(
      (await get("/api/v1/search?q=beta&device=cli-test")).results.length,
      0,
    );
    foreground = spawn(binary, ["-interval", "100ms", ...options]);
    await writeFile(source, row("foregroundfirst"));
    for (let attempt = 0; attempt < 30; attempt++) {
      if ((await get("/api/v1/search?q=foregroundfirst")).results.length === 1)
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      (await get("/api/v1/search?q=foregroundfirst")).results.length,
      1,
    );
    await writeFile(source, row("foregroundunique"));
    for (let attempt = 0; attempt < 30; attempt++) {
      if ((await get("/api/v1/search?q=foregroundunique")).results.length === 1)
        break;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.equal(
      (await get("/api/v1/search?q=foregroundunique")).results.length,
      1,
    );
    const exited = new Promise((resolve) => foreground.once("exit", resolve));
    foreground.kill("SIGTERM");
    await exited;
    foreground = undefined;
    await rm(source);
    output = await run("-once", "-prune", ...options);
    assert.equal(JSON.parse(output.stdout).Deleted, 1);
    assert.equal(
      (await get("/api/v1/search?q=foregroundunique")).results.length,
      0,
    );
  } finally {
    if (foreground) foreground.kill("SIGTERM");
    await rm(dir, { recursive: true, force: true });
  }
});

test("search history is bounded, deduplicated, user-scoped, and explicitly submitted", async () => {
  const db = await mf.getD1Database("DB");
  const submit = (q, extra = {}) =>
    mf.dispatchFetch("https://example.com/search", {
      method: "POST",
      body: new URLSearchParams({ q, ...extra }),
      redirect: "manual",
    });
  const history = async () =>
    (
      await db
        .prepare(
          "SELECT query FROM search_history WHERE email=? ORDER BY id DESC",
        )
        .bind("you@example.com")
        .all()
    ).results.map((r) => r.query);
  await db
    .prepare("INSERT INTO search_history(email, query) VALUES (?, ?)")
    .bind("other@example.com", "private-other-query")
    .run();
  for (let i = 0; i < 22; i++)
    assert.equal((await submit(`query${i}`)).status, 303);
  assert.equal((await history()).length, 20);
  assert.equal((await history()).at(-1), "query2");
  const response = await submit(" query2 ", {
    cwd: "/projects",
    device: "imac2024",
    email: "other@example.com",
  });
  assert.equal(
    response.headers.get("Location"),
    "/?q=query2&cwd=%2Fprojects&device=imac2024",
  );
  assert.equal((await history())[0], "query2");
  assert.equal((await history()).length, 20);
  const snapshot = await history();
  await submit("  ");
  await submit('""');
  assert.equal((await submit("a b c d e f")).status, 400);
  await mf.dispatchFetch("https://example.com/?q=query10&offset=20");
  await mf.dispatchFetch("https://example.com/?q=query11");
  await get("/api/v1/search?q=api-query");
  assert.deepEqual(await history(), snapshot);
  await submit("<script>alert(1)</script>");
  const html = await (await mf.dispatchFetch("https://example.com/")).text();
  assert.ok(html.includes('aria-label="Recent searches"'));
  assert.ok(html.includes("&lt;script&gt;alert(1)&lt;/script&gt;"));
  assert.ok(!html.includes("<script>"));
  assert.ok(!html.includes("private-other-query"));
  for (const path of ["/search", "/history/clear"]) {
    assert.equal(
      (
        await mf.dispatchFetch(`https://example.com${path}`, {
          method: "POST",
          headers: { Origin: "https://evil.example" },
          body: "q=evil",
        })
      ).status,
      403,
    );
    assert.equal(
      (
        await anonymous.dispatchFetch(`https://example.com${path}`, {
          method: "POST",
          body: "q=evil",
        })
      ).status,
      403,
    );
  }
  const clear = await mf.dispatchFetch("https://example.com/history/clear", {
    method: "POST",
    redirect: "manual",
  });
  assert.equal(clear.status, 303);
  assert.deepEqual(await history(), []);
  assert.equal(
    (
      await db
        .prepare("SELECT COUNT(*) AS n FROM search_history WHERE email=?")
        .bind("other@example.com")
        .first()
    ).n,
    1,
  );
});

test("form submissions preserve Origin and still reject opaque or foreign origins", async () => {
  const page = await mf.dispatchFetch("https://example.com/");
  assert.equal(page.headers.get("Referrer-Policy"), "strict-origin");
  for (const [origin, status] of [
    ["https://example.com", 303],
    ["null", 403],
    ["https://evil.example", 403],
  ]) {
    const response = await mf.dispatchFetch("https://example.com/search", {
      method: "POST",
      headers: {
        Origin: origin,
        "Content-Type": "application/x-www-form-urlencoded",
        "Sec-Fetch-Site": "same-origin",
      },
      body: "q=",
      redirect: "manual",
    });
    assert.equal(response.status, status);
  }
});

test("Markdown assets require Access and session pages opt in to the browser renderer", async () => {
  for (const instance of [denied, anonymous]) {
    assert.equal(
      (await instance.dispatchFetch("https://example.com/assets/markdown.js"))
        .status,
      403,
    );
  }
  const asset = await mf.dispatchFetch(
    "https://example.com/assets/markdown.js",
  );
  assert.equal(asset.status, 200);
  assert.match(asset.headers.get("Content-Type"), /text\/javascript/);
  assert.ok((await asset.text()).length > 0);
  await post([{ line: 1, role: "user", text: "**Hello**" }], {
    ...session,
    source_id: "markdown-test",
  });
  const { results } = await get("/api/v1/search?q=Hello");
  const id = results.find((s) => s.source_id === "markdown-test").id;
  const response = await mf.dispatchFetch(
    `https://example.com/sessions/${id}?markdown=1`,
  );
  assert.match(
    response.headers.get("Content-Security-Policy"),
    /script-src 'self'/,
  );
  const html = await response.text();
  assert.ok(html.includes('<script src="/assets/markdown.js" defer></script>'));
  assert.ok(html.includes('<pre class="message-source">**Hello**</pre>'));
  assert.ok(!html.includes("<strong>Hello</strong>"));
});

test("message counts track inserts and deletes, survive retries, and ignore client counts", async () => {
  const s = { ...session, source_id: "message-count", message_count: 999 };
  assert.equal((await post([], s)).status, 200);
  const find = async () =>
    (await get("/api/v1/search")).results.find(
      (r) => r.source_id === s.source_id,
    );
  const id = (await find()).id;
  const count = async () =>
    (await get(`/api/v1/sessions/${id}`)).session.message_count;
  assert.equal(await count(), 0);
  const records = Array.from({ length: 25 }, (_, i) => ({
    line: i + 1,
    role: i % 2 ? "assistant" : "user",
    text: "countneedle",
  }));
  assert.equal((await post(records, s)).status, 200);
  assert.equal(await count(), 25);
  assert.equal((await (await post(records, s)).json()).rows_written, 0);
  assert.equal(await count(), 25);
  assert.equal((await find()).message_count, 25);
  assert.equal(
    (await get("/api/v1/search?q=countneedle")).results[0].message_count,
    25,
  );
  const detail = await get(`/api/v1/sessions/${id}?after=10`);
  assert.equal(detail.records.length, 15);
  assert.equal(detail.session.message_count, 25);
  for (const path of ["/?q=countneedle", `/sessions/${id}?after=10`]) {
    const html = await (
      await mf.dispatchFetch("https://example.com" + path)
    ).text();
    assert.ok(html.includes("25 messages"));
  }
  assert.equal(
    (await post([{ line: 1, role: "assistant", text: "edited" }], s)).status,
    200,
  );
  assert.equal(await count(), 25);
  const deletion = [
    { line: 1, role: "user", text: null },
    { line: 100, role: "user", text: null },
  ];
  assert.equal((await post(deletion, s)).status, 200);
  assert.equal(await count(), 24);
  assert.equal((await (await post(deletion, s)).json()).rows_written, 0);
  assert.equal(await count(), 24);
  const db = await mf.getD1Database("DB");
  await assert.rejects(
    db.batch([
      db
        .prepare(
          "INSERT INTO records(session_id,line,role,text) VALUES(?,100,'user','rollback')",
        )
        .bind(id),
      db
        .prepare(
          "INSERT INTO records(session_id,line,role,text) VALUES(?,100,'user','duplicate')",
        )
        .bind(id),
    ]),
  );
  assert.equal(await count(), 24);
  const response = await mf.dispatchFetch(
    `https://example.com/api/v1/sessions/${s.device}/${s.source}/${s.source_id}`,
    { method: "DELETE" },
  );
  assert.equal(response.status, 200);
  assert.equal(
    (
      await db
        .prepare("SELECT count(*) AS n FROM records WHERE session_id=?")
        .bind(id)
        .first()
    ).n,
    0,
  );
  assert.equal((await post([], s)).status, 200);
  assert.equal((await find()).message_count, 0);
});

test("message count migration backfills existing sessions without resyncing", async () => {
  const db = await mf.getD1Database("MIGRATION_DB");
  await applyMigration(db, "0001_initial.sql");
  await applyMigration(db, "0002_search_history.sql");
  for (const id of [1, 2]) {
    await db
      .prepare(
        "INSERT INTO sessions(id,device,source,source_id,title,cwd,path,archived,updated_at_ms) VALUES(?,'test','codex',?,'title','','',0,0)",
      )
      .bind(id, String(id))
      .run();
  }
  await db
    .prepare(
      "INSERT INTO records(session_id,line,role,text) VALUES(1,1,'user','backfillneedle'),(1,3,'assistant','reply')",
    )
    .run();
  await applyMigration(db, "0003_message_count.sql");
  assert.deepEqual(
    (await db.prepare("SELECT message_count FROM sessions ORDER BY id").all())
      .results,
    [{ message_count: 2 }, { message_count: 0 }],
  );
  assert.equal(
    (
      await db
        .prepare(
          "SELECT count(*) AS n FROM records_fts WHERE records_fts MATCH 'backfillneedle'",
        )
        .first()
    ).n,
    1,
  );
  await db.prepare("DELETE FROM records WHERE session_id=1 AND line=1").run();
  await db
    .prepare(
      "INSERT INTO records(session_id,line,role,text) VALUES(2,1,'user','new')",
    )
    .run();
  assert.deepEqual(
    (await db.prepare("SELECT message_count FROM sessions ORDER BY id").all())
      .results,
    [{ message_count: 1 }, { message_count: 1 }],
  );
});

async function mcp(method, params = {}, instance = mf, headers = {}) {
  return instance.dispatchFetch("http://127.0.0.1/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-03-26",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
}
async function rpc(method, params = {}) {
  const response = await mcp(method, params);
  assert.equal(response.status, 200, await response.clone().text());
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const text = await response.text();
  const body = response.headers
    .get("Content-Type")
    .includes("text/event-stream")
    ? JSON.parse(
        text
          .split("\n")
          .find((line) => line.startsWith("data: "))
          .slice(6),
      )
    : JSON.parse(text);
  assert.equal(body.error, undefined, JSON.stringify(body));
  return body.result;
}
test("MCP requires Access and rejects cross-origin calls", async () => {
  for (const instance of [denied, anonymous]) {
    const response = await mcp("tools/list", {}, instance, {
      "Cf-Access-Authenticated-User-Email": "you@example.com",
    });
    assert.equal(response.status, 403);
  }
  assert.equal(
    (await mcp("tools/list", {}, mf, { Origin: "https://foreign.example" }))
      .status,
    403,
  );
});
test("MCP initializes and exposes only the two read-only session tools", async () => {
  const init = await rpc("initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "test", version: "1.0.0" },
  });
  assert.equal(init.serverInfo.name, "llm-session-search");
  const { tools } = await rpc("tools/list");
  assert.deepEqual(tools.map((tool) => tool.name).sort(), [
    "get_session",
    "search_sessions",
  ]);
  assert.ok(tools.every((tool) => tool.annotations.readOnlyHint));
});
test("MCP searches and reads sessions with filters and pagination", async () => {
  const fixture = {
    ...session,
    device: "mcp-test",
    source_id: "mcp-session",
    title: "MCP fixture",
    cwd: "/mcp/demo",
  };
  for (let i = 0; i < 21; i++) {
    await post(
      Array.from({ length: 21 }, (_, j) => ({
        line: j + 1,
        role: "user",
        text: "mcpneedle quoted phrase",
      })),
      { ...fixture, source_id: `mcp-session-${i}`, updated_at_ms: 2000 + i },
    );
  }
  const call = (name, args) => rpc("tools/call", { name, arguments: args });
  const args = {
    query: 'mcpneedle "quoted phrase"',
    device: "mcp-test",
    cwd: "/mcp",
  };
  const first = await call("search_sessions", args);
  assert.equal(first.isError, undefined);
  assert.deepEqual(JSON.parse(first.content[0].text), first.structuredContent);
  assert.equal(first.structuredContent.results.length, 20);
  assert.equal(first.structuredContent.next_offset, 20);
  const next = await call("search_sessions", { ...args, offset: 20 });
  assert.equal(next.structuredContent.results.length, 1);
  assert.equal(next.structuredContent.next_offset, null);
  const empty = await call("search_sessions", { ...args, cwd: "/mc" });
  assert.equal(empty.structuredContent.results.length, 0);
  const recent = await call("search_sessions", { device: "mcp-test" });
  assert.equal(recent.structuredContent.results.length, 20);
  const id = first.structuredContent.results[0].id;
  assert.equal(
    (
      await post(
        Array.from({ length: 20 }, (_, i) => ({
          line: 22 + i,
          role: "assistant",
          text: "mcpneedle continued",
        })),
        { ...fixture, source_id: "mcp-session-20", updated_at_ms: 2020 },
      )
    ).status,
    200,
  );
  const detail = await call("get_session", { id });
  assert.equal(detail.structuredContent.session.id, id);
  assert.equal(detail.structuredContent.records.length, 40);
  assert.equal(detail.structuredContent.next_after, 40);
  const tail = await call("get_session", { id, after: 40 });
  assert.equal(tail.structuredContent.records.length, 1);
  assert.equal(tail.structuredContent.records[0].line, 41);
  assert.equal(tail.structuredContent.next_after, null);
  for (const [name, args] of [
    ["get_session", { id: Number.MAX_SAFE_INTEGER }],
    ["get_session", { id: -1 }],
    ["search_sessions", { query: "a b c d e f" }],
    ["search_sessions", { offset: -1 }],
  ]) {
    assert.equal((await call(name, args)).isError, true);
  }
  await mf.dispatchFetch("https://example.com/api/v1/devices/mcp-test", {
    method: "DELETE",
  });
});

test("dropping sync expiry preserves the last report time", async () => {
  const db = await mf.getD1Database("MIGRATION_DB");
  await applyMigration(db, "0004_sync_status.sql");
  await db
    .prepare("INSERT INTO sync_status VALUES ('mac', 1000, 123456)")
    .run();
  await applyMigration(db, "0005_drop_sync_status_expiry.sql");
  assert.deepEqual(await db.prepare("SELECT * FROM sync_status").first(), {
    device: "mac",
    reported_at_ms: 123456,
  });
});

test("sync status is recorded and displayed for reported and existing devices", async () => {
  await post([], {
    ...session,
    device: "status-unknown",
    source_id: "status-test",
  });
  const report = (body) =>
    mf.dispatchFetch("https://example.com/api/v1/sync-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await report({ device: "status-known" })).status, 200);
  assert.equal((await report({ device: "bad/name" })).status, 400);
  assert.equal((await report({})).status, 400);
  let html = await (await mf.dispatchFetch("https://example.com/")).text();
  assert.match(html, /status-known: Last reported <time/);
  assert.match(html, /status-unknown: Last reported unknown/);
  assert.doesNotMatch(html, /Token expires|\(expired\)/);
  const db = await mf.getD1Database("DB");
  const lastReport = () =>
    db
      .prepare("SELECT reported_at_ms FROM sync_status WHERE device=?")
      .bind("status-known")
      .first("reported_at_ms");
  const first = await lastReport();
  assert.ok(first > 0 && first <= Date.now());
  // Older clients still send an expiry. Ignore it and update the timestamp.
  await db
    .prepare(
      "UPDATE sync_status SET reported_at_ms=1 WHERE device='status-known'",
    )
    .run();
  assert.equal(
    (await report({ device: "status-known", expires_at: null })).status,
    200,
  );
  assert.ok((await lastReport()) >= first);
  html = await (await mf.dispatchFetch("https://example.com/")).text();
  assert.match(html, /status-known: Last reported <time/);
  assert.doesNotMatch(html, /Token expires/);
});
