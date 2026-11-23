#!/usr/bin/env node
/*
 * 处置记录离线同步引擎单测（不依赖浏览器/DOM）：
 *   1. 断网录入 -> localStorage 留存，联网自动补传
 *   2. 丢回包重传：同稿重试只发同一 payload，服务端幂等口径一致
 *   3. 未确认入账可改稿；迟到的旧稿 200 回包不覆盖新稿的"待同步"
 *   4. 旧稿冲突 409：已入账新稿保留，新稿仍显示待同步/冲突按版本区分
 *   5. 重开引擎（模拟重开浏览器）：syncing 复位 pending 并续传
 *   6. 冲突后另立新记录可正常入账
 *
 * 运行：node tests/sync_engine_test.js
 */
const assert = require("assert");
const path = require("path");
const { createEngine, STORE_KEY } = require(path.join(__dirname, "..", "app", "static", "sync.js"));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log(`  [PASS] ${name}`); }
  else { fail++; console.log(`  [FAIL] ${name} ${detail || ""}`); }
}

function makeLocalStorage() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    _dump: () => (m.has(STORE_KEY) ? JSON.parse(m.get(STORE_KEY)) : null),
  };
}

function makeFetch(routes) {
  // routes: async (body) => {status, json} 或抛错模拟网络故障
  const calls = [];
  const fetchImpl = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, body });
    const route = routes[url] || (async () => ({ status: 404, json: { ok: false, error: "no route" } }));
    return route(body);
  };
  return { fetchImpl, calls };
}

function resp(status, json) {
  return { status, ok: status >= 200 && status < 300, json: async () => json };
}

async function main() {
  /* ---- 场景 1：断网录入 + 联网自动补传 + 重开浏览器续传 ---- */
  console.log("场景1 断网留存 / 联网补传 / 重开续传");
  const ls = makeLocalStorage();
  let netDown = true;
  const { fetchImpl, calls } = makeFetch({
    "/api/rounds/3/records": async (body) => {
      if (netDown) throw new Error("network down");
      return resp(200, { ok: true, inserted: true, client_record_id: body.client_record_id, client_version: body.client_version });
    },
  });
  let engine = createEngine({ storage: ls, fetch: fetchImpl });
  const rec = engine.createRecord({ roundId: 3, actionTime: "2026-11-23T10:00", note: "切回旧版" });
  check("断网保存后状态为 pending", engine.get(rec.recordId).status === "pending");
  let r = await engine.syncNow();
  check("断网同步返回 network 计数", r.network === 1 && r.acked === 0);
  check("失败后仍为 pending（留在浏览器）", engine.get(rec.recordId).status === "pending");
  check("localStorage 已持久化", ls._dump().records[rec.recordId].versions[0].status === "pending");

  // 模拟请求发出后浏览器崩溃：状态停在 syncing，重开后必须复位续传
  const raw = ls._dump();
  raw.records[rec.recordId].versions[0].status = "syncing";
  ls.setItem(STORE_KEY, JSON.stringify(raw));
  engine = createEngine({ storage: ls, fetch: fetchImpl }); // 重新加载 = 重开浏览器
  check("重开后 syncing 复位为 pending", engine.get(rec.recordId).versions[0].status === "pending");
  netDown = false;
  r = await engine.syncNow();
  check("联网后自动补传成功", r.acked === 1 && engine.get(rec.recordId).status === "acked");
  check("已入账记录禁止改稿", engine.canEdit(rec.recordId) === false);
  check("服务端收到的 recordId 与本地稳定 id 一致", calls[0].body.client_record_id === rec.recordId);

  /* ---- 场景 2：丢回包重传（同稿、同 recordId，服务端幂等只入账一条） ---- */
  console.log("场景2 丢回包重传同稿幂等");
  const ls2 = makeLocalStorage();
  const seen = new Map();
  const f2 = makeFetch({
    "/api/rounds/1/records": async (body) => {
      const key = body.client_record_id;
      if (!seen.has(key)) {
        seen.set(key, body);
        throw new Error("response lost"); // 服务端已写库但回包丢失
      }
      const first = seen.get(key);
      if (first.action_time === body.action_time && first.note === body.note) {
        return resp(200, { ok: true, inserted: false, client_record_id: key, client_version: body.client_version });
      }
      return resp(409, { ok: false, error: "冲突", conflict: { action_time: first.action_time, note: first.note } });
    },
  });
  const e2 = createEngine({ storage: ls2, fetch: f2.fetchImpl });
  const r2 = e2.createRecord({ roundId: 1, actionTime: "2026-11-23T11:00", note: "限流 50%" });
  let s = await e2.syncNow();
  check("首次请求网络错误保持 pending", s.network === 1 && e2.get(r2.recordId).status === "pending");
  s = await e2.syncNow();
  check("同稿重传成功（inserted=false 幂等）", s.acked === 1 && e2.get(r2.recordId).status === "acked");
  check("两次 payload 完全一致（同 recordId/时间/说明）",
    f2.calls[0].body.client_record_id === f2.calls[1].body.client_record_id &&
    f2.calls[0].body.action_time === f2.calls[1].body.action_time &&
    f2.calls[0].body.note === f2.calls[1].body.note);
  check("服务端只入账一条（模拟 UNIQUE 去重）", seen.size === 1);

  /* ---- 场景 3：未入账可改稿；旧稿迟到回包不改变新稿的待同步 ---- */
  console.log("场景3 改稿与乱序回包（旧稿回包晚到）");
  const ls3 = makeLocalStorage();
  // 路由按版本挂起：v1 与 v2 都由测试手动放行，精确观察交错时刻
  const waiters = { 1: [], 2: [] };
  const f3 = makeFetch({
    "/api/rounds/2/records": async (body) => {
      return await new Promise((resolve) =>
        waiters[body.client_version].push(() =>
          resolve(resp(200, { ok: true, inserted: true, client_record_id: body.client_record_id, client_version: body.client_version }))));
    },
  });
  const e3 = createEngine({
    storage: ls3,
    fetch: f3.fetchImpl,
    // v2 发送前留出观测窗口：v1 回包到达时，v2 必然还没发出去
    beforeSend: (rec, v) => (v.version === 2 ? new Promise((res) => setTimeout(res, 60)) : Promise.resolve()),
  });
  const r3 = e3.createRecord({ roundId: 2, actionTime: "2026-11-23T12:00", note: "旧稿" });
  const p1 = e3.syncNow(); // v1 发出，挂起
  await new Promise((res) => setImmediate(res));
  check("v1 同步中允许改稿（未确认入账）", e3.canEdit(r3.recordId) === true);
  e3.editRecord(r3.recordId, { roundId: 2, actionTime: "2026-11-23T12:05", note: "新稿" });
  check("改稿后最新版本为 v2 且 pending",
    e3.get(r3.recordId).latestVersion === 2 && e3.get(r3.recordId).status === "pending");
  check("single-flight：同步进行中再次 syncNow 被跳过", (await e3.syncNow()).skipped === true);

  // 旧稿（v1）回包先到达：此时新稿 v2 尚未入账（v2 还没被循环拾取）
  waiters[1].forEach((fn) => fn());
  await new Promise((res) => setImmediate(res));
  let view3 = e3.get(r3.recordId);
  check("收到旧稿回包时 v1 入账、v2 仍未入账（保持待同步）",
    view3.versions[0].status === "acked" && view3.versions[1].status === "pending");
  check("记录级状态以最新稿为准：仍待同步", view3.status === "pending");

  // 引擎循环自动拾取 v2 并发出去
  await new Promise((res) => {
    const t = setInterval(() => {
      if (e3.get(r3.recordId).versions[1].status === "syncing") { clearInterval(t); res(); }
    }, 10);
    setTimeout(res, 1000);
  });
  check("v2 进入同步中（与 v1 状态独立）", e3.get(r3.recordId).versions[1].status === "syncing");
  waiters[2].forEach((fn) => fn());
  await p1;
  view3 = e3.get(r3.recordId);
  check("v2 回包到达后两版本各自 acked，旧稿回包未覆盖新稿",
    view3.versions[0].status === "acked" && view3.versions[1].status === "acked");
  check("recordId 始终不变", f3.calls.every((c) => c.body.client_record_id === r3.recordId));
  check("两个版本 payload 内容不同（新稿/旧稿）",
    f3.calls[0].body.note === "旧稿" && f3.calls.some((c) => c.body.note === "新稿"));

  /* ---- 场景 4：旧稿 409 冲突：已入账新稿保留，版本状态分别显示 ---- */
  console.log("场景4 新旧稿交错：旧稿被 409 拒绝");
  const ls4 = makeLocalStorage();
  const f4 = makeFetch({
    "/api/rounds/1/records": async (body) => {
      // 服务端先到先得：v2 先入账，v1 迟到 -> 409
      if (body.client_version === 2) {
        return resp(200, { ok: true, inserted: true, client_record_id: body.client_record_id, client_version: 2 });
      }
      return resp(409, { ok: false, error: "该记录已有不同内容入账，迟到的旧稿不能覆盖已入账的新稿",
        conflict: { action_time: "2026-11-23T13:10", note: "新稿内容" } });
    },
  });
  const e4 = createEngine({ storage: ls4, fetch: f4.fetchImpl });
  const r4 = e4.createRecord({ roundId: 1, actionTime: "2026-11-23T13:00", note: "旧稿内容" });
  e4.editRecord(r4.recordId, { roundId: 1, actionTime: "2026-11-23T13:10", note: "新稿内容" });
  // 打乱发送顺序：先手动只发 v2（通过临时过滤 pending 实现：先让 v1 网络失败）
  // 直接调用内部流程不可见，改为全量同步但路由保证 v2 成功 v1 冲突
  const s4 = await e4.syncNow();
  const v4 = e4.get(r4.recordId);
  check("同步结果：1 入账 1 冲突", s4.acked === 1 && s4.conflict === 1);
  check("v1（旧稿）标记 conflict，v2（新稿）保持 acked",
    v4.versions[0].status === "conflict" && v4.versions[1].status === "acked");
  check("冲突版本带服务端已入账内容回显", !!v4.versions[0].conflict && v4.versions[0].conflict.note === "新稿内容");
  check("冲突记录不可再改稿", e4.canEdit(r4.recordId) === false);

  /* ---- 场景 5：冲突后另立新记录，新 recordId 正常入账 ---- */
  console.log("场景5 冲突后另立为新记录补录");
  const oldId = r4.recordId;
  const fresh = e4.cloneAsNew(oldId);
  check("新记录获得不同 recordId", fresh.recordId !== oldId);
  check("新记录继承轮次与最新稿内容", fresh.roundId === 1 && fresh.note === "新稿内容");
  // 用同一 localStorage 重建引擎（等同重开浏览器）：旧 id 的 v1 仍按迟到旧稿 409，新 id 正常入账
  const e5 = createEngine({
    storage: ls4,
    fetch: async (url, opts) => {
      const body = JSON.parse(opts.body);
      f4.calls.push({ url, body });
      if (body.client_record_id === oldId && body.client_version === 1) {
        return resp(409, { ok: false, error: "迟到的旧稿不能覆盖",
          conflict: { action_time: "2026-11-23T13:10", note: "新稿内容" } });
      }
      return resp(200, { ok: true, inserted: true,
        client_record_id: body.client_record_id, client_version: body.client_version });
    },
  });
  check("重开后旧记录状态从 localStorage 还原（v1 conflict / v2 acked）",
    e5.get(oldId).versions[0].status === "conflict" && e5.get(oldId).versions[1].status === "acked");
  const s5 = await e5.syncNow();
  check("新记录入账成功", s5.acked === 1 && e5.get(fresh.recordId).status === "acked");
  check("新 recordId 与旧 id 不同且服务端按新 id 插入",
    f4.calls.some((c) => c.body.client_record_id === fresh.recordId));

  /* ---- 场景 6：输入校验与临时错误重试 ---- */
  console.log("场景6 本地输入校验 / 5xx 可重试");
  const e6 = createEngine({ storage: makeLocalStorage(), fetch: makeFetch({}).fetchImpl });
  let threw = false;
  try { e6.createRecord({ roundId: 1, actionTime: "", note: "x" }); } catch (e) { threw = true; }
  check("缺操作时间报错", threw);
  threw = false;
  try { e6.createRecord({ roundId: 1, actionTime: "2026-11-23T10:00", note: "" }); } catch (e) { threw = true; }
  check("缺说明报错", threw);
  threw = false;
  try { e6.createRecord({ roundId: null, actionTime: "2026-11-23T10:00", note: "x" }); } catch (e) { threw = true; }
  check("缺轮次报错", threw);

  const ls6b = makeLocalStorage();
  let server5xx = true;
  const f6 = makeFetch({
    "/api/rounds/1/records": async (body) => {
      if (server5xx) return resp(503, { ok: false, error: "服务端临时不可用" });
      return resp(200, { ok: true, inserted: true,
        client_record_id: body.client_record_id, client_version: body.client_version });
    },
  });
  const e6b = createEngine({ storage: ls6b, fetch: f6.fetchImpl });
  const r6 = e6b.createRecord({ roundId: 1, actionTime: "2026-11-23T15:00", note: "临时故障重试" });
  let s6 = await e6b.syncNow();
  check("5xx 后仍为 pending 而非永久冲突",
    e6b.get(r6.recordId).status === "pending" && s6.conflict === 0);
  server5xx = false;
  s6 = await e6b.syncNow();
  check("服务端恢复后重试入账", s6.acked === 1 && e6b.get(r6.recordId).status === "acked");

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
