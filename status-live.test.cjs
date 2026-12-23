const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const { test } = require("node:test");

const script = fs.readFileSync("index.html", "utf8").split("<script>")[1].split("</script>")[0];
const logic = script.split("// 初始化皮肤、主题、语言与事件绑定")[0];

test("live refresh ignores manual runs, preserves scheduled reruns and legacy snapshot migration", async () => {
  const manual = { id: 3, event: "workflow_dispatch", run_attempt: 2, name: "[moegirl] watch", status: "completed", conclusion: "failure" };
  const scheduled = { id: 2, event: "schedule", run_attempt: 2, name: "[moegirl:daily] 00:50 watch", status: "completed", conclusion: "success", updated_at: "2026-12-22T17:01:00Z" };
  const cache = new Map();
  const element = {};
  const requested = [];
  const snapshot = { generatedAt: "2026-12-23T00:00:00Z", sites: { moegirl: { tasks: { watch: { runId: 3, status: "failure", timestamp: "2026-12-23T00:00:00Z" } } } } };
  let directRun = manual;
  const context = vm.createContext({
    console, URLSearchParams, manual, scheduled,
    window: { matchMedia: () => ({}), location: { hash: "", search: "" } },
    navigator: { languages: ["en"] },
    document: { getElementById: () => element },
    localStorage: { getItem: (key) => cache.get(key), setItem: (key, value) => cache.set(key, value) },
    fetch: async (url) => {
      requested.push(url);
      const response = (data) => ({ ok: true, headers: { get: () => null }, json: async () => data });
      if (url.startsWith("./status.json")) return response(snapshot);
      if (url.includes("raw.githubusercontent.com")) return { ok: true, text: async () => "## Daily Schedule\n| Time | Tasks |\n| --- | --- |\n| 00:50 | [watch](watch.ts) |\n" };
      if (url.includes("/actions/workflows/")) return response({ workflow_runs: [manual, scheduled] });
      if (url.endsWith("/actions/runs/3")) return response(directRun);
      throw new Error("Unexpected request: " + url);
    },
  });
  const run = (expression) => vm.runInContext(expression, context);
  run(logic);
  run("render = () => {}; updateRateUI = () => {}; state.jobPrecision = false;");
  await run("loadAll()");
  assert.equal(requested.filter((url) => url.includes("/actions/workflows/")).length, 4);
  assert.ok(requested.filter((url) => url.includes("/actions/workflows/")).every((url) => new URL(url).searchParams.get("event") === "schedule"));
  assert.equal(run("state.runsByWorkflow['moegirl-daily.yaml'].length"), 1);
  assert.equal(run("resolveTaskStatus('moegirl', {id:'watch'}, state.runsByWorkflow['moegirl-daily.yaml'], {}, {}).run.id"), 2);
  assert.equal(run("resolveTaskStatus('moegirl', {id:'watch'}, [], {}, {}).status"), "unknown");
  // A migrated scheduled snapshot is still usable, including unfinished runs
  // outside the incremental window, but direct lookups must respect event.
  run("state.snapshot.scheduledOnly = true; state.snapshot.sites.moegirl.tasks.watch.status = 'in_progress';");
  await run("refreshUnfinishedRuns({})");
  assert.equal(run("state.unfinishedRuns.has(3)"), false);
  directRun = { ...scheduled, id: 3 };
  cache.clear();
  await run("refreshUnfinishedRuns({})");
  assert.equal(run("latestTaskRun([], 'watch', snapshotTaskEntry('moegirl', 'watch')).id"), 3);
  run("state.snapshot.sites.moegirl.tasks.watch.status = 'success';");
  assert.equal(run("resolveTaskStatus('moegirl', {id:'watch'}, [], {}, {}).fromSnapshot"), true);
});
