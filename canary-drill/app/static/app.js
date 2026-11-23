/* 灰度演练台前端：
 * 1. 1 秒轮询 /api/state，逐笔回填成败
 * 2. 处置记录：断网 localStorage 留存 + 联网自动补传（引擎见 sync.js）
 */
let state = null;
let editingId = null; // 正在改稿的记录 id；null 表示新建

const $ = (id) => document.getElementById(id);

async function api(path, method = "GET", body) {
  const resp = await fetch(path, {
    method,
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || data.ok === false) {
    throw new Error(data.error || `HTTP ${resp.status}`);
  }
  return data;
}

// ---------------------------------------------------------------------------
// 处置记录同步引擎
// ---------------------------------------------------------------------------
const sync = ActionSync.createEngine();

function syncStatusText(s) {
  return {
    pending: "待同步（已存浏览器）",
    syncing: "同步中…",
    acked: "已入账",
    conflict: "冲突：服务器已先入账另一稿",
  }[s] || s;
}

function roundSeq(roundId) {
  if (!state) return `#${roundId}`;
  const r = state.rounds.find((x) => x.id === roundId);
  return r ? `#${r.seq}` : `轮次${roundId}（已不存在）`;
}

function renderRoundSelect() {
  const sel = $("rec-round");
  const prev = Number(sel.value) || null;
  sel.innerHTML = "";
  if (!state || !state.rounds.length) {
    const opt = document.createElement("option");
    opt.textContent = "（暂无轮次，请先开一轮采样）";
    opt.value = "";
    sel.appendChild(opt);
    return;
  }
  state.rounds.forEach((r) => {
    const opt = document.createElement("option");
    opt.value = String(r.id);
    opt.textContent = `#${r.seq}（${statusText(r.status)}，档位 ${r.rollout_pct}%）`;
    sel.appendChild(opt);
  });
  if (prev && state.rounds.some((r) => r.id === prev)) sel.value = String(prev);
}

function renderOutbox() {
  const tbody = $("outbox-tbody");
  tbody.innerHTML = "";
  const items = sync.list();
  if (!items.length) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td colspan="5" class="muted">暂无本地草稿；入账后的记录见下方各轮次清单</td>`;
    tbody.appendChild(tr);
    return;
  }
  items.forEach((rec) => {
    const tr = document.createElement("tr");
    const badges = rec.versions
      .map((v) => {
        const cls = v.status === "acked" ? "ok" : v.status === "conflict" ? "fail" : "pending";
        const extra = v.conflict ? `（已入账：${escapeHtml(v.conflict.note).slice(0, 20)}…）` : "";
        return `<span class="badge ${cls}">v${v.version} ${syncStatusText(v.status)}${extra}</span>`;
      })
      .join("");
    const editable = sync.canEdit(rec.recordId);
    let actions;
    if (editable) {
      actions = `<button class="ok rec-edit" data-id="${rec.recordId}">改稿</button>`;
    } else if (rec.status === "conflict") {
      actions = `<button class="warn rec-clone" data-id="${rec.recordId}">另立为新记录补录</button>`;
    } else {
      actions = `<button class="rec-clear" data-id="${rec.recordId}">本地移除</button>`;
    }
    tr.innerHTML = `
      <td>${roundSeq(rec.roundId)}</td>
      <td>${escapeHtml(rec.actionTime.replace("T", " "))}</td>
      <td class="note-cell">${escapeHtml(rec.note)}</td>
      <td>${badges}</td>
      <td>${actions}</td>`;
    tbody.appendChild(tr);
  });
}

function renderServerRecords() {
  const box = $("records-by-round");
  if (!state) return;
  box.innerHTML = "";
  state.rounds.forEach((r) => {
    const block = document.createElement("div");
    block.className = "round-records";
    const head = `<h3>轮次 #${r.seq} 已入账处置记录（${r.records.length} 条）</h3>`;
    if (!r.records.length) {
      block.innerHTML = `${head}<p class="muted">暂无</p>`;
    } else {
      const rows = r.records
        .map(
          (x) => `<tr><td>${escapeHtml(x.action_time.replace("T", " "))}</td>
                  <td>${escapeHtml(x.note)}</td>
                  <td class="muted">入账 ${x.created_at.replace("T", " ").replace("+00:00", " UTC")}</td></tr>`
        )
        .join("");
      block.innerHTML = `${head}<table><thead><tr><th>操作时间</th><th>处置说明</th><th>服务端入账时间</th></tr></thead><tbody>${rows}</tbody></table>`;
    }
    box.appendChild(block);
  });
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function setFormMode(rec) {
  editingId = rec ? rec.recordId : null;
  $("rec-submit").textContent = rec ? "保存改稿（旧稿未入账前可改）" : "保存处置记录（断网也可存）";
  $("rec-cancel-edit").classList.toggle("hidden", !rec);
  if (rec) {
    $("rec-round").value = String(rec.roundId);
    $("rec-time").value = rec.actionTime;
    $("rec-note").value = rec.note;
  }
}

$("rec-cancel-edit").onclick = () => {
  setFormMode(null);
  $("rec-note").value = "";
};

function flashRec(msg, ok) {
  const el = $("rec-msg");
  el.className = `msg ${ok ? "ok" : "err"}`;
  el.textContent = msg;
  setTimeout(() => (el.textContent = ""), 5000);
}

$("rec-submit").onclick = async () => {
  const roundId = Number($("rec-round").value);
  const input = {
    roundId,
    actionTime: $("rec-time").value,
    note: $("rec-note").value,
  };
  try {
    if (editingId) {
      sync.editRecord(editingId, input);
      flashRec("改稿已存浏览器，将自动补传", true);
    } else {
      sync.createRecord(input);
      flashRec("已存浏览器，联网后自动补传", true);
    }
    setFormMode(null);
    $("rec-note").value = "";
    sync.syncNow().catch(() => {});
  } catch (e) {
    flashRec(e.message, false);
  }
};

$("rec-sync-now").onclick = async () => {
  const r = await sync.syncNow();
  if (r.skipped) return;
  flashRec(`补传完成：发送 ${r.sent} 条，入账 ${r.acked} 条，冲突 ${r.conflict} 条，网络失败 ${r.network} 条`,
    r.conflict === 0);
};

$("outbox-tbody").addEventListener("click", (ev) => {
  const editBtn = ev.target.closest(".rec-edit");
  const cloneBtn = ev.target.closest(".rec-clone");
  const clearBtn = ev.target.closest(".rec-clear");
  if (editBtn) {
    const rec = sync.get(editBtn.dataset.id);
    setFormMode(rec);
    window.scrollTo({ top: $("rec-round").offsetTop - 20, behavior: "smooth" });
  } else if (cloneBtn) {
    const fresh = sync.cloneAsNew(cloneBtn.dataset.id);
    flashRec(`已另立新记录（${roundSeq(fresh.roundId)}），正在补传`, true);
    sync.syncNow().catch(() => {});
  } else if (clearBtn) {
    try {
      sync.removeRecord(clearBtn.dataset.id);
    } catch (e) {
      flashRec(e.message, false);
    }
  }
});

sync.onChange(() => renderOutbox());

// ---------------------------------------------------------------------------
// 原有演练台逻辑
// ---------------------------------------------------------------------------
function pctText(rate) {
  return rate === null ? "–" : `${(rate * 100).toFixed(0)}%`;
}

function statusText(s) {
  return {
    open: "进行中",
    confirmed: "已确认放量",
    rejected: "超标留在原档",
    expired: "超时留在原档",
  }[s] || s;
}

function renderStat(el, stat, label) {
  el.innerHTML = `
    <div class="stat-line">回收 <b>${stat.received}/${stat.total}</b>，待回 ${stat.pending}</div>
    <div class="stat-line">成功 ${stat.success}，失败 ${stat.fail}，失败率 <b>${pctText(stat.fail_rate)}</b></div>
    ${stat.late ? `<div class="late">轮次关闭后晚到回执 ${stat.late} 笔（仅留档，不参与判定）</div>` : ""}
  `;
}

function render() {
  if (!state) return;
  $("rollout-pct").textContent = `${state.rollout_pct}%${state.finished ? "（已到 100%，停止）" : ""}`;
  $("server-time").textContent = `服务器时间 ${state.server_time.replace("T", " ").replace("+00:00", " UTC")}`;

  const cur = state.current;
  $("btn-open").disabled = !!cur || state.finished;
  $("btn-confirm").disabled = !cur;
  $("btn-expire").disabled = !cur;

  const panel = $("current-panel");
  if (!cur) {
    panel.classList.add("hidden");
  } else {
    panel.classList.remove("hidden");
    $("round-title").textContent =
      `#${cur.seq}（发出档位 ${cur.rollout_pct}%，新版 ${cur.new_n} 笔 / 旧版 ${cur.old_n} 笔）`;

    const banner =
      cur.status === "open"
        ? `进行中，剩余 ${cur.seconds_left} 秒（${state.window_seconds}s 窗口）`
        : `已结束：${statusText(cur.status)}`;
    $("round-banner").className = `banner ${cur.status}`;
    $("round-banner").textContent = banner;

    renderStat($("new-stat"), cur.progress.new);
    renderStat($("old-stat"), cur.progress.old);

    const tbody = $("req-tbody");
    tbody.innerHTML = "";
    cur.requests.forEach((q) => {
      const tr = document.createElement("tr");
      let statusCell, actionCell;
      if (!q.receipt) {
        statusCell = `<span class="pending">待回执</span>`;
        actionCell = cur.status === "open"
          ? `<button data-id="${q.request_id}" data-success="1" class="ok">回填成功</button>
             <button data-id="${q.request_id}" data-success="0" class="fail">回填失败</button>`
          : `<span class="muted">轮次已关闭</span>`;
      } else {
        const kind = q.receipt.success ? "ok" : "fail";
        const tag = q.receipt.success ? "成功" : "失败";
        statusCell = `<span class="${kind}">${tag}${q.receipt.late ? "（晚到，仅留档）" : ""}</span>`;
        actionCell = `<span class="muted">首个回执已锁定</span>`;
      }
      tr.innerHTML = `<td>${q.idx + 1}</td><td>${q.label}</td><td>${q.version === "new" ? "新版" : "旧版"}</td><td>${statusCell}</td><td>${actionCell}</td>`;
      tbody.appendChild(tr);
    });

    const basis = $("basis");
    const n = cur.progress.new, o = cur.progress.old;
    basis.innerHTML = `
      <li>窗口 ${state.window_seconds} 秒内回执：${n.received + o.received}/10（新版 ${n.received}/${n.total}，旧版 ${o.received}/${o.total}）${cur.all_received ? "，<b>已收齐</b>" : "，未收齐"}</li>
      <li>新版失败率 ${pctText(n.fail_rate)}，旧版失败率 ${pctText(o.fail_rate)}；要求新版 ≤ 旧版</li>
      <li>满足条件确认后：${state.rollout_pct}% → ${Math.min(100, state.rollout_pct + 10)}%${Math.min(100, state.rollout_pct + 10) === 100 ? "（到 100% 停止）" : ""}</li>
      <li>超时或超标：留在 ${state.rollout_pct}% 原档，可重新开采样；晚到/历史回执不参与本轮判定</li>
      ${cur.decision_note ? `<li><b>判定记录：</b>${cur.decision_note}</li>` : ""}
    `;
  }

  const hist = $("history-tbody");
  hist.innerHTML = "";
  state.rounds.forEach((r) => {
    if (state.current && r.id === state.current.id) return;
    const tr = document.createElement("tr");
    const recCell = r.records.length
      ? `<span class="badge ok">${r.records.length} 条已入账</span>`
      : `<span class="muted">无</span>`;
    tr.innerHTML = `<td>#${r.seq}</td><td>${r.rollout_pct}%</td><td>${r.new_n} / ${r.old_n}</td>
      <td>${statusText(r.status)}</td><td>${r.decision_note || "–"}</td><td>${recCell}</td>`;
    hist.appendChild(tr);
  });

  renderRoundSelect();
  renderOutbox();
  renderServerRecords();
}

async function refresh() {
  try {
    state = await api("/api/state");
    render();
  } catch (e) {
    $("global-msg").className = "msg err";
    $("global-msg").textContent = `离线/错误：${e.message}（处置记录仍可离线录入）`;
  }
}

function flash(msg, ok) {
  const el = $("global-msg");
  el.className = `msg ${ok ? "ok" : "err"}`;
  el.textContent = msg;
  setTimeout(() => (el.textContent = ""), 4000);
}

$("btn-open").onclick = async () => {
  try { await api("/api/rounds/open", "POST"); flash("已开新一轮采样", true); }
  catch (e) { flash(e.message, false); }
  refresh();
};

$("btn-confirm").onclick = async () => {
  try {
    const d = await api(`/api/rounds/${state.current.id}/confirm`, "POST");
    flash(`确认成功，新档 ${d.next_pct}%`, true);
  } catch (e) { flash(e.message, false); }
  refresh();
};

$("btn-expire").onclick = async () => {
  try { await api(`/api/rounds/${state.current.id}/expire`, "POST"); flash("轮次已置超时", true); }
  catch (e) { flash(e.message, false); }
  refresh();
};

$("req-tbody").addEventListener("click", async (ev) => {
  const btn = ev.target.closest("button[data-id]");
  if (!btn) return;
  try {
    const d = await api(`/api/requests/${btn.dataset.id}/receipt`, "POST", {
      success: btn.dataset.success === "1",
    });
    if (d.late) flash("该回执晚到：已留档但不参与本轮判定", false);
  } catch (e) { flash(e.message, false); }
  refresh();
});

// 默认操作时间取当前本地时间（datetime-local 格式）
(function fillDefaultTime() {
  const d = new Date();
  d.setSeconds(d.getSeconds());
  const pad = (x) => String(x).padStart(2, "0");
  $("rec-time").value =
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
})();

sync.startAutoSync();
renderOutbox(); // 离线首屏也能立即看到本地草稿（不依赖 /api/state）
refresh();
setInterval(refresh, 1000);
