#!/usr/bin/env node
/*
 * 页面级集成测试（jsdom，无需浏览器）：
 *   1. 断网下通过真实表单录入处置记录 -> outbox 出现"待同步"徽标，localStorage 落盘
 *   2. 模拟重开浏览器（新建 window 并搬移 localStorage）-> 草稿还原、仍待同步
 *   3. 联网后点"立即补传" -> 入账徽标；/api/state 回显后按轮次渲染已入账记录
 *   4. 改稿：未入账记录点"改稿"后提交，出现 v1/v2 两个版本徽标
 *
 * 运行：NODE_PATH=/tmp/jsdom-test/node_modules node tests/dom_integration_test.js
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const { JSDOM } = require("jsdom");

const ROOT = path.join(__dirname, "..");
const syncJs = fs.readFileSync(path.join(ROOT, "app", "static", "sync.js"), "utf8");
const appJs = fs.readFileSync(path.join(ROOT, "app", "static", "app.js"), "utf8");
const htmlTpl = fs.readFileSync(path.join(ROOT, "app", "templates", "index.html"), "utf8")
  .replace(/{{ window_seconds }}/g, "30")
  .replace(/<script src="[^"]+"><\/script>/g, "");

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name} ${detail || ""}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeServer() {
  // 模拟服务端：rounds/records 状态 + 可切换的网络开关
  const server = {
    online: false,
    records: [], // {client_record_id, round_id, action_time, note}
    nextRoundId: 1,
    state() {
      return {
        server_time: new Date().toISOString(),
        window_seconds: 30,
        rollout_pct: 10,
        finished: false,
        current: null,
        rounds: [
          {
            id: 1, seq: 1, rollout_pct: 10, new_n: 1, old_n: 9, status: "expired",
            opened_at: "2026-11-23T09:00:00+00:00", deadline_at: "2026-11-23T09:00:30+00:00",
            closed_at: "2026-11-23T09:00:30+00:00", decision_note: "测试轮",
            seconds_left: 0, all_received: false,
            progress: { new: {}, old: {} }, requests: [],
            records: server.records
              .filter((x) => x.round_id === 1)
              .map((x) => ({
                client_record_id: x.client_record_id,
                action_time: x.action_time,
                note: x.note,
                created_at: "2026-11-23T09:05:00+00:00",
              })),
          },
        ],
      };
    },
    fetchImpl: async (url, opts) => {
      if (!server.online) throw new TypeError("network offline");
      if (url.endsWith("/api/state") && (!opts || !opts.method || opts.method === "GET")) {
        return { ok: true, status: 200, json: async () => server.state() };
      }
      const m = url.match(/\/api\/rounds\/(\d+)\/records$/);
      if (m && opts.method === "POST") {
        const body = JSON.parse(opts.body);
        const existed = server.records.find((x) => x.client_record_id === body.client_record_id);
        if (existed) {
          if (existed.action_time === body.action_time && existed.note === body.note) {
            return { ok: true, status: 200, json: async () => ({ ok: true, inserted: false, ...body, state: server.state() }) };
          }
          return {
            ok: false, status: 409,
            json: async () => ({ ok: false, error: "迟到的旧稿不能覆盖", conflict: { note: existed.note } }),
          };
        }
        server.records.push({
          client_record_id: body.client_record_id,
          round_id: Number(m[1]),
          action_time: body.action_time,
          note: body.note,
        });
        return { ok: true, status: 200, json: async () => ({ ok: true, inserted: true, ...body, state: server.state() }) };
      }
      throw new Error("unexpected request " + url);
    },
  };
  return server;
}

function newWindow(server, seedStorage) {
  const dom = new JSDOM(htmlTpl, {
    runScripts: "dangerously",
    url: "http://localhost:8000/",
    pretendToBeVisual: true,
  });
  const { window } = dom;
  window.scrollTo = () => {};
  if (seedStorage) {
    Object.entries(seedStorage).forEach(([k, v]) => window.localStorage.setItem(k, v));
  }
  window.fetch = (url, opts) => server.fetchImpl(String(url), opts || {});
  window.eval(syncJs);
  window.eval(appJs);
  return dom;
}

async function main() {
  const server = makeServer();

  /* ---- 窗口 A：断网录入 ---- */
  console.log("场景1 断网表单录入并持久化");
  let dom = newWindow(server, null);
  let doc = dom.window.document;
  await sleep(50); // 等首轮 /api/state（离线失败也无妨，表单轮次选项在联网后才有）
  server.online = true;
  await sleep(30); // 等 1s 轮询太慢，手动触发一次 state 刷新
  dom.window.fetch = (url, opts) => server.fetchImpl(String(url), opts || {});
  // 主动触发一次刷新（app.js 的 refresh 是全局函数）
  await dom.window.eval("refresh()");
  await sleep(20);
  check("轮次下拉已渲染", doc.getElementById("rec-round").options.length === 1);
  check("操作时间已自动填充", !!doc.getElementById("rec-time").value);

  // 断网，填表提交
  server.online = false;
  doc.getElementById("rec-time").value = "2026-11-23T10:00:00";
  doc.getElementById("rec-note").value = "断网期间切回旧版";
  doc.getElementById("rec-submit").click();
  await sleep(30);
  let row = doc.getElementById("outbox-tbody").querySelector("tr");
  check("断网提交后 outbox 出现一行", !!row && row.textContent.includes("断网期间切回旧版"));
  check("显示待同步徽标", row.textContent.includes("待同步"));
  check("提示已存浏览器", doc.getElementById("rec-msg").textContent.includes("已存浏览器"));
  const stored = dom.window.localStorage.getItem("canary.actionOutbox.v1");
  check("localStorage 已落盘", !!stored && stored.includes("断网期间切回旧版"));

  // 改稿：未入账可改，提交后出现 v1/v2 两个版本
  doc.querySelector(".rec-edit").click();
  check("改稿按钮把内容带回表单", doc.getElementById("rec-note").value === "断网期间切回旧版");
  doc.getElementById("rec-note").value = "断网期间切回旧版（已电话通知负责人）";
  doc.getElementById("rec-submit").click();
  await sleep(30);
  row = doc.getElementById("outbox-tbody").querySelector("tr");
  check("改稿后同一条记录展示 v1/v2 两个版本徽标",
    row.textContent.includes("v1") && row.textContent.includes("v2"));
  check("最新稿内容为改稿后文本", row.textContent.includes("已电话通知负责人"));
  check("两个版本均待同步", (row.textContent.match(/待同步/g) || []).length === 2);

  /* ---- 窗口 B：重开浏览器，localStorage 搬迁后草稿还原 ---- */
  console.log("场景2 重开浏览器后续传");
  const snapshot = {};
  for (let i = 0; i < dom.window.localStorage.length; i++) {
    const k = dom.window.localStorage.key(i);
    snapshot[k] = dom.window.localStorage.getItem(k);
  }
  dom.window.close();
  dom = newWindow(server, snapshot);
  doc = dom.window.document;
  await sleep(30);
  row = doc.getElementById("outbox-tbody").querySelector("tr");
  check("重开后草稿从 localStorage 还原", !!row && row.textContent.includes("已电话通知负责人"));
  check("重开后两个版本仍待同步（syncing 已复位）",
    (row.textContent.match(/待同步/g) || []).length === 2);
  check("仍是同一个 recordId（不会产生第二条）",
    JSON.parse(snapshot["canary.actionOutbox.v1"]).records &&
    Object.keys(JSON.parse(dom.window.localStorage.getItem("canary.actionOutbox.v1")).records).length === 1);

  /* ---- 联网补传：最新稿优先，旧稿迟到冲突 ---- */
  server.online = true;
  doc.getElementById("rec-sync-now").click();
  await sleep(80);
  row = doc.getElementById("outbox-tbody").querySelector("tr");
  check("最新稿 v2 已入账", !!row.querySelector(".badge.ok") &&
    row.textContent.includes("v2") && row.textContent.includes("已入账"));
  check("迟到旧稿 v1 显示冲突徽标", row.textContent.includes("v1") &&
    row.textContent.includes("冲突"));
  check("服务端只入账一条（同 recordId 幂等去重）", server.records.length === 1);
  check("服务端内容为最新稿（旧稿未覆盖）",
    server.records[0].note === "断网期间切回旧版（已电话通知负责人）");

  // 等下一轮 state 轮询渲染服务端视图（手动 refresh 加速）
  await dom.window.eval("refresh()");
  await sleep(30);
  const roundBlock = doc.getElementById("records-by-round").textContent;
  check("按轮次渲染已入账记录（接班人视角）",
    roundBlock.includes("轮次 #1 已入账处置记录（1 条）") &&
    roundBlock.includes("断网期间切回旧版（已电话通知负责人）"));
  check("历史轮次表显示 1 条已入账徽标",
    doc.getElementById("history-tbody").textContent.includes("1 条已入账"));
  check("已入账记录出现本地移除按钮", !!doc.querySelector(".rec-clear"));
  doc.querySelector(".rec-clear").click();
  await sleep(20);
  check("本地移除后 outbox 清空", doc.getElementById("outbox-tbody").textContent.includes("暂无本地草稿"));
  check("移除本地条目不影响服务端", server.records.length === 1);

  dom.window.close();
  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
