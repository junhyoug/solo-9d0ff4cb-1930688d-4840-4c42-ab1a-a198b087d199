/*
 * 处置记录离线同步引擎（Outbox 模式）。
 *
 * 持久化：localStorage，键 STORE_KEY；浏览器重开后草稿与同步状态都在，自动续传。
 *
 * 关键模型：
 * - 每条记录有浏览器生成的稳定 recordId（UUID），服务端按它幂等去重。
 * - 未确认入账前可反复改稿；每次改稿追加一个不可变 version（自增），
 *   同步状态按版本分别记录，互不覆盖。
 * - 回包按版本号归位：迟到的旧稿回包只会改旧版本状态，
 *   新版本仍保持 pending（待同步），满足"收到旧稿回包时，尚未入账的新稿仍显示待同步"。
 * - 请求中途退出/重开浏览器：启动时把 syncing 复位为 pending 后重发，
 *   同稿重传由服务端 UNIQUE 约束兜底，只入账一条。
 */
(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
  if (typeof root !== "undefined") {
    root.ActionSync = api;
  }
})(typeof window !== "undefined" ? window : globalThis, function () {
  const STORE_KEY = "canary.actionOutbox.v1";
  const SYNC_INTERVAL_MS = 5000;

  function uuid() {
    if (typeof crypto !== "undefined" && crypto.randomUUID) return crypto.randomUUID();
    // 兜底（旧浏览器/测试环境）
    return "rid-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12) +
      Math.random().toString(36).slice(2, 8);
  }

  function defaultStore() {
    return { records: {} };
  }

  function latestVersion(rec) {
    return rec.versions[rec.versions.length - 1];
  }

  // 记录级汇总状态：以最新版本为准，同时保留各版本自己的状态
  function recordView(rec) {
    const latest = latestVersion(rec);
    let status = latest.status;
    if (latest.status === "acked") status = "acked";
    else if (rec.versions.some((v) => v.status === "conflict")) status = latest.status === "pending" ? "pending" : "conflict";
    return {
      recordId: rec.recordId,
      roundId: rec.roundId,
      ackedVersion: rec.ackedVersion,
      latestVersion: latest.version,
      status,
      versions: rec.versions,
      actionTime: latest.actionTime,
      note: latest.note,
      savedAt: latest.savedAt,
    };
  }

  function createEngine(options) {
    options = options || {};
    const storage = options.storage || (typeof localStorage !== "undefined" ? localStorage : null);
    if (!storage) throw new Error("localStorage 不可用");
    // 允许测试注入自定义 localStorage / fetch
    const ls = storage;
    const doFetch = options.fetch || (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);

    let store = loadFrom(ls);
    let syncing = false;
    const listeners = [];

    function loadFrom(s) {
      const raw = s.getItem(STORE_KEY);
      if (!raw) return defaultStore();
      try {
        const data = JSON.parse(raw);
        if (!data || typeof data !== "object" || !data.records) return defaultStore();
        Object.values(data.records).forEach((rec) => {
          rec.versions.forEach((v) => {
            if (v.status === "syncing") v.status = "pending";
          });
        });
        return data;
      } catch (e) {
        return defaultStore();
      }
    }

    function persist() {
      saveTo(ls, store);
      const snapshot = list();
      listeners.forEach((fn) => fn(snapshot));
    }

    function saveTo(s, data) {
      s.setItem(STORE_KEY, JSON.stringify(data));
    }

    function list() {
      return Object.values(store.records)
        .map(recordView)
        .sort((a, b) => b.savedAt.localeCompare(a.savedAt));
    }

    function get(recordId) {
      const rec = store.records[recordId];
      return rec ? recordView(rec) : null;
    }

    function canEdit(recordId) {
      const rec = store.records[recordId];
      if (!rec) return false;
      const latest = latestVersion(rec);
      // 已有版本入账或最新稿冲突（同 id 已被占用）时不能再往同一记录上改稿
      return rec.ackedVersion == null && latest.status !== "conflict";
    }

    function createRecord(input) {
      const actionTime = (input.actionTime || "").trim();
      const note = (input.note || "").trim();
      const roundId = Number(input.roundId);
      if (!Number.isInteger(roundId) || roundId <= 0) throw new Error("请先选择轮次");
      if (!actionTime) throw new Error("请填写操作时间");
      if (!note) throw new Error("请填写处置说明");
      const recordId = uuid();
      const now = new Date().toISOString();
      store.records[recordId] = {
        recordId,
        roundId,
        ackedVersion: null,
        versions: [
          {
            version: 1,
            actionTime,
            note,
            savedAt: now,
            status: "pending",
            attempts: 0,
            lastError: "",
            conflict: null,
          },
        ],
      };
      persist();
      return get(recordId);
    }

    function editRecord(recordId, input) {
      const rec = store.records[recordId];
      if (!rec) throw new Error("记录不存在");
      if (!canEdit(recordId)) throw new Error("该记录已入账或冲突，不能改稿");
      const actionTime = (input.actionTime || "").trim();
      const note = (input.note || "").trim();
      if (!actionTime) throw new Error("请填写操作时间");
      if (!note) throw new Error("请填写处置说明");
      const prev = latestVersion(rec);
      if (prev.actionTime === actionTime && prev.note === note) return get(recordId);
      rec.versions.push({
        version: prev.version + 1,
        actionTime,
        note,
        savedAt: new Date().toISOString(),
        status: "pending",
        attempts: 0,
        lastError: "",
        conflict: null,
      });
      persist();
      return get(recordId);
    }

    // 冲突后另立一条新记录（新 recordId），内容可正常入账
    function cloneAsNew(recordId) {
      const view = get(recordId);
      if (!view) throw new Error("记录不存在");
      return createRecord({ roundId: view.roundId, actionTime: view.actionTime, note: view.note });
    }

    function removeRecord(recordId) {
      // 仅允许删除已入账的本地条目（清理展示用）；未入账记录不能删，避免误丢离线稿
      const rec = store.records[recordId];
      if (!rec) return;
      if (rec.ackedVersion == null || latestVersion(rec).status !== "acked") {
        throw new Error("仅已入账的记录可以从本地待办移除");
      }
      delete store.records[recordId];
      persist();
    }

    function pendingPayloads() {
      const out = [];
      Object.values(store.records).forEach((rec) => {
        rec.versions.forEach((v) => {
          if (v.status === "pending") {
            out.push({ rec, v });
          }
        });
      });
      // 关键顺序：同一记录的最新稿先发、旧稿后发。
      // 这样常态下先到服务端的是最新稿（先到先入账），迟到的旧稿只会撞 409，
      // 满足"迟到的旧稿不能覆盖已入账的新稿"。
      // 跨记录按保存时间排队，避免后来的记录饿死。
      out.sort((a, b) => {
        if (a.rec.recordId === b.rec.recordId) return b.v.version - a.v.version;
        return a.v.savedAt.localeCompare(b.v.savedAt);
      });
      return out;
    }

    async function postOne(rec, v) {
      // 测试可注入发送前延迟（模拟请求尚未发出的窗口），用于稳定制造多版本交错时序
      if (options.beforeSend) await options.beforeSend(rec, v);
      v.status = "syncing";
      v.attempts += 1;
      persist();
      let resp;
      try {
        resp = await doFetch(`/api/rounds/${rec.roundId}/records`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            client_record_id: rec.recordId,
            client_version: v.version,
            action_time: v.actionTime,
            note: v.note,
          }),
        });
      } catch (networkErr) {
        // 断网：留在浏览器，等联网后续传
        v.status = "pending";
        v.lastError = networkErr.message || "网络错误";
        persist();
        return { ok: false, network: true };
      }

      let data = {};
      try {
        data = await resp.json();
      } catch (e) {
        data = {};
      }

      if (resp.ok && data.ok) {
        // 只更新该版本自己的状态；迟到的旧稿回包不会动到新版本
        v.status = "acked";
        v.lastError = "";
        v.conflict = null;
        if (rec.ackedVersion == null || data.client_version >= rec.ackedVersion) {
          rec.ackedVersion = data.client_version || v.version;
        }
        persist();
        return { ok: true, inserted: data.inserted };
      }

      // 409：同 id 已有不同内容入账，本版本判冲突，已入账内容不受影响
      if (resp.status === 409) {
        v.status = "conflict";
        v.lastError = data.error || "旧稿不能覆盖已入账的新稿";
        v.conflict = data.conflict || null;
        persist();
        return { ok: false, conflict: true, data };
      }

      // 5xx/网关类错误：服务端临时故障，保留待同步，定时器/在线事件会继续重试
      if (resp.status >= 500) {
        v.status = "pending";
        v.lastError = data.error || `服务端临时错误 HTTP ${resp.status}`;
        persist();
        return { ok: false, http: resp.status, retryable: true, data };
      }

      // 其余 4xx 入参类错误：重试也不会成功，标记终态并保留信息，避免无限重试
      v.status = "conflict";
      v.lastError = data.error || `HTTP ${resp.status}`;
      persist();
      return { ok: false, http: resp.status, data };
    }

    async function syncNow() {
      if (syncing) return { skipped: true };
      if (!doFetch) return { skipped: true };
      syncing = true;
      const summary = { sent: 0, acked: 0, conflict: 0, network: 0 };
      try {
        // 每轮重新枚举：同步过程中可能有新改稿
        let items = pendingPayloads();
        while (items.length) {
          for (const { rec, v } of items) {
            const r = await postOne(rec, v);
            summary.sent += 1;
            if (r.ok) summary.acked += 1;
            else if (r.conflict) summary.conflict += 1;
            else if (r.network) {
              summary.network += 1;
              // 网络仍断：后续条目也发不出去，本轮结束，等在线事件/定时器续传
              return summary;
            }
            else if (r.retryable) {
              // 服务端临时故障：该条目保持 pending，本轮结束，稍后自动重试
              summary.retryable = (summary.retryable || 0) + 1;
              return summary;
            }
          }
          items = pendingPayloads();
        }
      } finally {
        syncing = false;
      }
      return summary;
    }

    function onChange(fn) {
      listeners.push(fn);
    }

    let timer = null;
    function startAutoSync() {
      if (typeof setInterval !== "undefined" && timer == null) {
        timer = setInterval(() => {
          if (pendingPayloads().length) syncNow().catch(() => {});
        }, SYNC_INTERVAL_MS);
      }
      if (typeof addEventListener !== "undefined") {
        addEventListener("online", () => syncNow().catch(() => {}));
        addEventListener("visibilitychange", () => {
          if (document.visibilityState === "visible" && pendingPayloads().length) {
            syncNow().catch(() => {});
          }
        });
      }
    }

    return {
      STORE_KEY,
      list,
      get,
      canEdit,
      createRecord,
      editRecord,
      cloneAsNew,
      removeRecord,
      syncNow,
      startAutoSync,
      onChange,
      _resetForTest() {
        store = defaultStore();
        ls.removeItem(STORE_KEY);
      },
    };
  }

  return { createEngine, STORE_KEY, uuid };
});
