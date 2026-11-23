#!/usr/bin/env python3 -I
"""处置记录服务端端到端测试：启动真实 gunicorn（2 worker）+ 真实 SQLite 文件。

运行：
  PYTHONPATH=/tmp/pylibs CANARY_PYLIBS=/tmp/pylibs python3 -I tests/records_e2e_test.py

覆盖需求：
  1. 选定轮次录入操作时间+说明，进入 /api/state 对应轮次
  2. 轮次已结束（expired/confirmed）后记录照常入账
  3. 丢回包重传：同 client_record_id 同稿重传只入账一条（UNIQUE 幂等）
  4. 多线程并发同稿提交：数据库只留一条
  5. 迟到的旧稿（同 id 异稿）被 409 拒绝，已入账新稿原样保留
  6. 参数校验与 404
  7. 直接打开 SQLite 文件核对行数（不信任接口自报）
"""
from __future__ import annotations

import json
import os
import signal
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from concurrent.futures import ThreadPoolExecutor

PORT = int(os.environ.get("CANARY_TEST_PORT", "18081"))
BASE = f"http://127.0.0.1:{PORT}"
PYLIBS = os.environ.get("CANARY_PYLIBS", "/tmp/pylibs")
PASS, FAIL = 0, 0


def call(method: str, path: str, body=None, expect_error=False):
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(BASE + path, data=data, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as resp:
            payload = json.loads(resp.read())
            if expect_error:
                raise AssertionError(f"{path} 应失败却成功: {payload}")
            return payload
    except urllib.error.HTTPError as e:
        payload = json.loads(e.read())
        if not expect_error:
            raise AssertionError(f"{path} 意外失败: {e.code} {payload}")
        return e.code, payload


def wait_port(timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", PORT), 0.5):
                return
        except OSError:
            time.sleep(0.2)
    raise RuntimeError("gunicorn 未在预期时间内启动")


def check(name: str, cond: bool, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print(f"  [PASS] {name}")
    else:
        FAIL += 1
        print(f"  [FAIL] {name} {detail}")


def state():
    return call("GET", "/api/state")


def open_round():
    return call("POST", "/api/rounds/open")["state"]["current"]


def fill_all(cur):
    for q in cur["requests"]:
        call("POST", f"/api/requests/{q['request_id']}/receipt", {"success": True})


def rec_payload(rid: str, when: str, note: str, ver: int = 1):
    return {"client_record_id": rid, "client_version": ver,
            "action_time": when, "note": note}


def db_count(db_path: str, rid: str) -> int:
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute(
            "SELECT COUNT(*) FROM action_records WHERE client_record_id = ?", (rid,)
        ).fetchone()[0]
    finally:
        conn.close()


def db_row(db_path: str, rid: str):
    conn = sqlite3.connect(db_path)
    conn.row_factory = sqlite3.Row
    try:
        return conn.execute(
            "SELECT * FROM action_records WHERE client_record_id = ?", (rid,)
        ).fetchone()
    finally:
        conn.close()


def main():
    tmp = tempfile.mkdtemp(prefix="canary-rec-")
    db = os.path.join(tmp, "test.db")
    env = dict(os.environ, CANARY_DB=db, CANARY_WINDOW_SECONDS="3",
               PYTHONPATH=PYLIBS)
    project = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    proc = subprocess.Popen(
        [sys.executable, "-m", "gunicorn",
         "--bind", f"127.0.0.1:{PORT}", "--workers", "2", "--threads", "4",
         "wsgi:app"],
        cwd=project, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
        text=True,
    )
    try:
        wait_port()
        print(f"gunicorn 已启动（db={db}）")

        # --- 场景 1：基本录入 + state 归轮次展示 ----------------------------
        print("场景1 录入处置记录并在对应轮次展示")
        cur = open_round()
        rid1 = "rec-1111-2222-3333-4444-5555"
        d = call("POST", f"/api/rounds/{cur['id']}/records",
                 rec_payload(rid1, "2026-11-23T09:00:00", "发现新版延迟升高，通知负责人"))
        check("首次入账 inserted=true", d["inserted"] is True)
        st = state()
        rnd = next(r for r in st["rounds"] if r["id"] == cur["id"])
        check("state 对应轮次带 1 条记录", len(rnd["records"]) == 1)
        check("记录内容与录入一致",
              rnd["records"][0]["client_record_id"] == rid1 and
              rnd["records"][0]["action_time"] == "2026-11-23T09:00:00" and
              rnd["records"][0]["note"] == "发现新版延迟升高，通知负责人")
        check("SQLite 文件实际只有 1 行", db_count(db, rid1) == 1)

        # --- 场景 2：丢回包重传（同稿幂等） --------------------------------
        print("场景2 丢回包重传：同稿只入账同一条")
        d2 = call("POST", f"/api/rounds/{cur['id']}/records",
                  rec_payload(rid1, "2026-11-23T09:00:00", "发现新版延迟升高，通知负责人"))
        check("同稿重传 inserted=false（幂等）", d2["inserted"] is False)
        check("重传后数据库仍只有 1 行", db_count(db, rid1) == 1)
        # 再重传一次，模拟多次重试
        call("POST", f"/api/rounds/{cur['id']}/records",
             rec_payload(rid1, "2026-11-23T09:00:00", "发现新版延迟升高，通知负责人"))
        check("第三次重传仍是 1 行", db_count(db, rid1) == 1)

        # --- 场景 3：并发同稿提交（双 worker 真实进程） ---------------------
        print("场景3 8 线程并发同稿：UNIQUE 约束兜底只入账一条")
        rid2 = "rec-concurrent-aaaa-bbbb-cccc-dddd"
        outcomes = []

        def post_same():
            try:
                call("POST", f"/api/rounds/{cur['id']}/records",
                     rec_payload(rid2, "2026-11-23T09:10:00", "并发同稿处置"))
                outcomes.append("ok")
            except AssertionError:
                outcomes.append("err")
        with ThreadPoolExecutor(8) as ex:
            list(ex.map(lambda _: post_same(), range(8)))
        check("8 并发全部得到 2xx（含幂等重传）", outcomes.count("ok") == 8)
        check("数据库只入账 1 条", db_count(db, rid2) == 1)

        # --- 场景 4：迟到的旧稿不能覆盖已入账的新稿 -------------------------
        print("场景4 同 id 异稿：旧稿 409，已入账内容保留")
        code, payload = call(
            "POST", f"/api/rounds/{cur['id']}/records",
            rec_payload(rid1, "2026-11-23T08:55:00", "迟到的旧稿说明", ver=2),
            expect_error=True)
        check("异稿返回 409", code == 409)
        check("409 回带已入账内容", payload.get("conflict", {}).get("note") == "发现新版延迟升高，通知负责人")
        row = db_row(db, rid1)
        check("数据库内容仍是先入账的新稿",
              row["note"] == "发现新版延迟升高，通知负责人" and
              row["action_time"] == "2026-11-23T09:00:00")
        check("异稿没有新增行", db_count(db, rid1) == 1)

        # --- 场景 4b：丢回包 + 新旧稿交错 + 另立新记录的完整链路 ------------
        print("场景4b 丢回包重传后改稿：旧稿已入账 -> 新稿 409 -> 另立记录补录")
        rid_x = "rec-lost-ack-aaaa-1111-2222-3333"
        # 第一次提交（服务端入账），客户端当作回包丢失
        call("POST", f"/api/rounds/{cur['id']}/records",
             rec_payload(rid_x, "2026-11-23T10:00:00", "旧稿 A"))
        # 同稿重传：幂等
        dx = call("POST", f"/api/rounds/{cur['id']}/records",
                  rec_payload(rid_x, "2026-11-23T10:00:00", "旧稿 A"))
        check("丢回包后同稿重传幂等", dx["inserted"] is False and db_count(db, rid_x) == 1)
        # 值班员在未确认入账期间改出新稿 B：同 id 提交被 409（先入账的是 A）
        code, payload = call("POST", f"/api/rounds/{cur['id']}/records",
                             rec_payload(rid_x, "2026-11-23T10:05:00", "新稿 B", ver=2),
                             expect_error=True)
        check("新稿 B 撞 409 且回显已入账旧稿 A",
              code == 409 and payload["conflict"]["note"] == "旧稿 A")
        # 前端"另立为新记录"路径：新 recordId 携带 B 正常入账
        rid_y = "rec-cloned-new-bbbb-4444-5555-6666"
        dy = call("POST", f"/api/rounds/{cur['id']}/records",
                  rec_payload(rid_y, "2026-11-23T10:05:00", "新稿 B"))
        check("另立的新记录入账成功", dy["inserted"] is True)
        check("两条记录各 1 行、内容分别为 A/B",
              db_count(db, rid_x) == 1 and db_count(db, rid_y) == 1 and
              db_row(db, rid_x)["note"] == "旧稿 A" and
              db_row(db, rid_y)["note"] == "新稿 B")

        # --- 场景 5：轮次结束后照常入账 ------------------------------------
        print("场景5 轮次已结束（expired / confirmed）仍可入账")
        # 当前轮等 3s 窗口超时
        deadline = time.time() + 8
        expired_id = cur["id"]
        while time.time() < deadline:
            r = next(x for x in state()["rounds"] if x["id"] == expired_id)
            if r["status"] == "expired":
                break
            time.sleep(0.3)
        r = next(x for x in state()["rounds"] if x["id"] == expired_id)
        check("轮次已 expired", r["status"] == "expired")
        rid3 = "rec-closed-round-eeee-ffff-0000-1111"
        d3 = call("POST", f"/api/rounds/{expired_id}/records",
                  rec_payload(rid3, "2026-11-23T09:20:00", "轮次结束后补录的处置"))
        check("结束轮记录照常入账", d3["inserted"] is True)
        r = next(x for x in state()["rounds"] if x["id"] == expired_id)
        # 该轮此前已有 rid1/rid2/rid_x/rid_y 四条，加上本次 rid3 共 5 条
        check("结束轮的 state 中可见补录", len(r["records"]) == 5 and
              any(x["client_record_id"] == rid3 for x in r["records"]))

        # 再开一轮收齐确认后，对 confirmed 轮补录
        cur2 = open_round()
        fill_all(cur2)
        call("POST", f"/api/rounds/{cur2['id']}/confirm")
        r2 = next(x for x in state()["rounds"] if x["id"] == cur2["id"])
        check("新一轮已 confirmed", r2["status"] == "confirmed")
        rid4 = "rec-confirmed-round-2222-3333-4444-5555"
        d4 = call("POST", f"/api/rounds/{cur2['id']}/records",
                  rec_payload(rid4, "2026-11-23T09:30:00", "确认放量后的值班交接备注"))
        check("confirmed 轮记录照常入账", d4["inserted"] is True)
        check("记录归入录入时选定的轮次（不串轮）",
              db_row(db, rid4)["round_id"] == cur2["id"] and
              db_row(db, rid3)["round_id"] == expired_id)

        # --- 场景 6：参数校验 ----------------------------------------------
        print("场景6 入参校验")
        code, _ = call("POST", f"/api/rounds/{cur2['id']}/records",
                       rec_payload("bad id!", "2026-11-23T09:30:00", "x"), expect_error=True)
        check("非法 record_id 返回 400", code == 400)
        code, _ = call("POST", f"/api/rounds/{cur2['id']}/records",
                       rec_payload("rec-valid-id-1234567890", "not-a-time", "x"), expect_error=True)
        check("非法操作时间返回 400", code == 400)
        code, _ = call("POST", f"/api/rounds/{cur2['id']}/records",
                       rec_payload("rec-valid-id-1234567890", "2026-11-23T09:30:00", "   "), expect_error=True)
        check("空说明返回 400", code == 400)
        code, _ = call("POST", f"/api/rounds/{cur2['id']}/records",
                       rec_payload("rec-valid-id-1234567890", "2026-11-23T09:30:00", "x" * 2001),
                       expect_error=True)
        check("超长说明返回 400", code == 400)
        code, _ = call("POST", "/api/rounds/999999/records",
                       rec_payload("rec-valid-id-1234567890", "2026-11-23T09:30:00", "x"),
                       expect_error=True)
        check("不存在轮次返回 404", code == 404)

        # --- 场景 7：接班人视角：全量 state 各轮记录完整 ---------------------
        print("场景7 接班人查看各轮已入账记录")
        st = state()
        total = sum(len(r["records"]) for r in st["rounds"])
        check("全量 state 记录总数与数据库一致",
              total == 6 and db_count_like(db) == 6)
        first = next(r for r in st["rounds"] if r["id"] == expired_id)
        check("接班人在对应轮次能看到全部 5 条入账记录",
              sorted(x["client_record_id"] for x in first["records"]) ==
              sorted([rid1, rid2, rid3, rid_x, rid_y]))

    finally:
        proc.send_signal(signal.SIGTERM)
        try:
            out = proc.communicate(timeout=10)[0]
        except subprocess.TimeoutExpired:
            proc.kill()
            out = proc.communicate()[0]
        if FAIL:
            print("\n--- gunicorn 输出 ---")
            print(out)

    print(f"\n结果：{PASS} 通过 / {FAIL} 失败")
    sys.exit(1 if FAIL else 0)


def db_count_like(db_path: str) -> int:
    conn = sqlite3.connect(db_path)
    try:
        return conn.execute("SELECT COUNT(*) FROM action_records").fetchone()[0]
    finally:
        conn.close()


if __name__ == "__main__":
    main()
