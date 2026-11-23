# 灰度放量演练台（Flask + SQLite + Docker Compose）

值班员灰度演练页：每轮按当前新版流量比例把 10 笔样例请求分给新/旧版，网页逐笔回填
成败；30 秒窗口内收齐且新版失败率不高于旧版，才可确认放量 +10 个百分点，到 100% 停止；
超时或超标留在原档、可重开采样。

**处置记录（离线补传）**：值班员选定轮次后可填写操作时间与处置说明；断网时先存浏览器
（localStorage），联网后自动补传，重开浏览器也能续传；记录按 `client_record_id` 幂等
入账，丢回包重传只产生同一条；未确认入账前可改稿，迟到的旧稿不能覆盖已入账的新稿；
接班人可在对应轮次查看全部已入账记录（轮次结束后补录也照常入账）。

## 一、启动方式

```bash
docker compose up --build
# 浏览器打开 http://localhost:8000
```

- 数据存于命名卷 `canary-data` 内的 SQLite 库 `/data/canary.db`（WAL 模式），容器重建不丢数据。
- 容器以 gunicorn 2 worker × 4 线程运行，专门用于验证并发场景。
- 窗口时长由环境变量 `CANARY_WINDOW_SECONDS` 控制，默认 30；演练晚到场景时可临时调小。
- 本地无 Docker 时的等价启动：`pip install -r requirements.txt && gunicorn --bind 0.0.0.0:8000 wsgi:app`
  （需设置 `CANARY_DB` 为可写路径）。

## 二、实现说明

### 数据模型（`app/db.py`）

| 表 | 作用 |
|---|---|
| `meta` | 单行：当前档位 `rollout_pct`（10 起）、`finished`（到 100% 置位） |
| `rounds` | 每轮采样：序号、发出档位、新/旧笔数、状态机 `open/confirmed/rejected/expired`、发出/截止/关闭时间、判定依据 |
| `requests` | 每轮 10 笔不可变样例，带轮次与版本（new/old） |
| `receipts` | 回执；`request_id UNIQUE` 数据库级保证每笔只留首个回执；`late=1` 表示轮次关闭后晚到，仅留档 |
| `action_records` | 处置记录；`client_record_id UNIQUE` 保证丢回包重传只入账同一条；不校验轮次状态，结束轮照常入账 |

关键约束与事务：

- **回执归轮次/版本**：回执插入时从不可变的 `requests` 行复制 `round_id、version`，
  换轮后的旧回执物理上不可能计入新轮判定。
- **首个回执为准**：`receipts.request_id` 唯一约束兜底，并发回填只有一笔成功，其余 409。
- **并发确认只推进一次**：确认接口使用 `BEGIN IMMEDIATE` 抢写锁 + 轮次状态机
  （仅 `open` 可确认），10 个并发请求只有 1 个能改 `meta`；旧轮次的重复确认一律 409。
- SQLite 开启 WAL + `busy_timeout=10s`，配合 gunicorn 多 worker 短事务，读写不互斥阻塞。

### 业务规则（`app/app.py`）

1. **拆样例**：`new_n = floor(当前比例 × 10)`，其余给旧版。10%→1 新 9 旧 …… 90%→9 新 1 旧。
2. **30 秒窗口**：开轮时写入 `deadline_at`；任何请求进来先 `sweep_expired()` 把过点仍
   `open` 的轮次自动置 `expired`（无需后台线程）。
3. **晚到回执**：轮次非 `open` 时收到的回执标 `late=1`，页面与统计均排除，只留档展示。
4. **确认条件**（全部满足才 +10%）：
   - 当前时间未过截止；
   - 窗口内有效回执收齐 10 笔；
   - 新版失败率 ≤ 旧版失败率。
   - 不满足分别落 `expired` / `rejected`，`meta` 档位不变，可重新开轮。
5. **停止**：推进到 100% 后 `finished=1`，禁止再开轮。
6. 每次确认都把人可读的判定依据（收齐数、两版失败率、档位变化）写入 `rounds.decision_note`，
   页面历史表可查。

### 页面（`app/templates/index.html` + `static/`）

- 顶部显示当前档位、服务器时间；
- 当前轮分「新版 / 旧版」两栏展示回收数、待回数、成败数、失败率与晚到数；
- 逐笔表格提供「回填成功 / 回填失败」按钮，已回填笔显示首个回执已锁定；
- 「放量依据」清单实时显示收齐进度、失败率对比、确认后档位与超时/超标处置；
- 历史轮次表展示每轮档位、拆分、状态、判定记录与处置记录条数；前端每秒轮询 `/api/state` 自动刷新。

### 处置记录：离线录入与幂等补传（`static/sync.js` + `app/app.py`）

**数据链路（Outbox 模式）**

1. 录入时浏览器生成稳定 `client_record_id`（UUID），记录立即写入 `localStorage`
   （键 `canary.actionOutbox.v1`），断网也不丢；状态先置「待同步」。
2. 同步引擎在提交后、`online` 事件、页面重新可见、每 5 秒定时器四个时机自动补传；
   重开浏览器时把残留的 `syncing` 复位为 `pending` 后重发。
3. 服务端 `action_records.client_record_id` 有 UNIQUE 约束：已写库但回包丢失时，
   重传同稿命中同一行，返回 `inserted:false`，物理上不可能出现第二条。
4. 未确认入账前可反复改稿：每次改稿在同一 `recordId` 下追加不可变版本（v1、v2…），
   各版本同步状态分别记录；回包按版本号归位，迟到的旧稿回包不会改动新版本状态。
5. **发送顺序：同一记录最新稿先发、旧稿后发**。先到服务端的是最新稿（先到先入账），
   迟到的旧稿同 id 异稿被 409 拒绝并回显已入账内容，旧稿永远不能覆盖新稿。
6. 冲突后页面提供「另立为新记录补录」：生成新 `recordId` 携带最新稿正常入账；
   5xx 与断网视为可重试失败（保持待同步），4xx 参数错误才置永久失败，避免无限重试。
7. 入账接口不校验轮次状态：轮次 `confirmed/rejected/expired` 后补录照常写入并归入该轮；
   写事务用 `BEGIN IMMEDIATE` 串行化，多 worker 并发同 id 提交也只入账一条。
8. `/api/state` 的每个轮次对象带 `records` 列表，接班人在对应轮次即可查看全部已入账记录。

### HTTP 接口

| 方法路径 | 说明 |
|---|---|
| `GET /api/state` | 全量状态（含自动超时扫描后的结果，每轮含已入账处置记录 `records`） |
| `POST /api/rounds/open` | 开一轮采样（有 open 轮或已 finished 时 409） |
| `POST /api/requests/<id>/receipt` | 回填 `{"success": true/false}`；重复 409；晚到返回 `late:true` |
| `POST /api/rounds/<id>/confirm` | 确认放量；未收齐/超时/超标/重复确认均 409 并附原因 |
| `POST /api/rounds/<id>/expire` | 演练辅助：立即把当前轮置超时（生产可移除） |
| `POST /api/rounds/<id>/records` | 处置记录入账；body 含 `client_record_id/client_version/action_time/note`；同稿重传幂等 200、异稿 409、轮次不存在 404、参数非法 400 |

## 三、实测结果

测试均针对**真实 gunicorn 双 worker 进程**（非单进程模拟），SQLite 落真实文件。

### 1. 端到端套件 `tests/e2e_test.py`（窗口加速为 3 秒）

```
结果：38 通过 / 0 失败
```

覆盖：

- 10% 档拆 1 新 9 旧、全成功收齐 → 放量 10%→20%；
- 二次确认被 409 拒绝，档位不变（旧确认不能再次推进）；
- 同一笔顺序重复回填、8 线程并发回填，均只有首个回执生效；
- 窗口超时自动 `expired`、档位不动；**晚到失败回执标 late 且失败统计保持 0**；
- 重开轮的回执从零开始，旧轮回执不影响新轮；
- **10 线程并发确认同一轮：仅 1 次成功，档位只推进一格（40%→50%）**；
- 新版失败率 40% vs 旧版 0% → `rejected` 留 50%；连续超标均留档；新版 0% ≤ 旧版 20% 时通过；
- 连续放量 60%→70%→…→100%，各档拆分正确，100% 后 `finished` 且禁止再开轮。

### 2. 处置记录服务端套件 `tests/records_e2e_test.py`（真实 gunicorn 2 worker × 4 线程）

```
结果：30 通过 / 0 失败
```

覆盖：

- 录入后 `/api/state` 对应轮次回显，直接打开 SQLite 文件核对行数（不信接口自报）；
- **丢回包重传**：同 `client_record_id` 同稿连续 3 次提交，数据库始终 1 行，第 2 次起 `inserted:false`；
- **8 线程并发同稿**：全部 2xx（首个插入 + 其余幂等），UNIQUE 约束兜底只入账 1 条；
- **新旧稿交错**：同 id 异稿 409 并回显已入账内容，库内先入账稿原样保留、不新增行；
- **丢回包 + 改稿完整链路**：旧稿 A 入账（回包丢失）→ 同稿重传幂等 → 新稿 B 被 409 →
  「另立为新记录」用新 id 提交 B 成功，A/B 各 1 行；
- 轮次 `expired` 与 `confirmed` 后补录均照常入账，且严格归入选定轮次不串轮；
- 参数校验：非法 record_id/时间/空说明/超长说明 400、不存在轮次 404；
- 接班人视角：全量 state 记录总数与 SQLite 实际行数一致，按轮次可查。

### 3. 同步引擎单测 `tests/sync_engine_test.js`（Node，注入 localStorage/fetch）

```
结果：35 通过 / 0 失败
```

覆盖：断网留存与联网自动补传；重开浏览器（重建引擎）`syncing` 复位续传；
丢回包后同稿 payload 逐字节一致的重传；未入账改稿产生 v1/v2；
**乱序回包：旧稿回包到达时新稿仍显示「待同步」**；旧稿 409 与新稿状态按版本分别展示；
冲突后另立新记录；5xx 保持待同步并在服务端恢复后重试成功；本地输入校验。

### 4. 页面集成测试 `tests/dom_integration_test.js`（jsdom 跑真实 sync.js + app.js + 页面 DOM）

```
结果：22 通过 / 0 失败
```

覆盖：断网下真实表单提交 → outbox 待同步徽标 + localStorage 落盘；改稿出现 v1/v2 双徽标；
模拟重开浏览器搬迁 localStorage 后草稿还原；联网点「立即补传」后最新稿入账、
迟到旧稿显示冲突且服务端只留新稿；按轮次渲染已入账清单与历史表徽标；本地移除不影响服务端。

### 5. 真实 HTTP 烟测与升级验证

- gunicorn 双 worker 起服务：首页与 sync.js/app.js/style.css 均 200；开轮 → 入账 →
  `/api/state` 回显链路正常；`PRAGMA table_info` 确认 `action_records` 表与唯一索引落库。
- 老库升级：用只含旧四表的 SQLite 文件启动，`CREATE TABLE IF NOT EXISTS` 自动补建
  `action_records`，`meta`/`rounds` 老数据完整保留（compose 命名卷可直接升级）。
- `docker-compose.yml` YAML 校验通过；Dockerfile 按目录 COPY，新增 `sync.js` 自动入镜像，无需改动。

### 6. 补充检查（历史项，仍有效）

首页与 CSS/JS 静态资源均 200；非法回执体 400、不存在请求 404、不存在轮次 404、
未收齐点确认 409（提示"值班员需等本档结果齐全再放量"）。

## 四、未完成项 / 环境限制

1. **本机未安装 Docker/Podman，未实际执行 `docker compose build/up`**；Dockerfile 与
   compose 配置按标准 python:3.11-slim + gunicorn 编写并通过 YAML 校验，全部功能已在
   同版本 gunicorn 27.0.1 / Flask 3.1.3 / Python 3.11 真实进程（2 worker × 4 线程）下实测，
   建议有 Docker 的环境再跑一次 `docker compose up --build` 做最终确认。
2. 无登录鉴权与操作审计（演练工具定位；如需多人值班可再加登录与操作日志表）。
   处置记录的"先到先入账"以服务端收稿顺序为准，不做值班员身份区分。
3. 样例请求为演练用的模拟数据（编号 `R轮次-序号-版本`），未对接真实业务流量；
   接入时把开轮逻辑替换为真实请求下发即可，回执回填接口可直接复用。
4. 超时判定采用"请求驱动"扫描（每次 API 调用先 sweep），无后台定时器；页面每秒轮询
   可保证及时触发，若未来无人访问又需要精确超时回调，可再加一个调度线程。
5. `POST /api/rounds/<id>/expire` 是为演练加速准备的辅助接口，生产部署建议删除或加权限。
6. 离线草稿只存当前浏览器的 localStorage：清除站点数据或换设备会丢未同步草稿；
   已入账记录在服务端 SQLite，不受影响。多标签页同时改同一草稿的场景未做跨标签锁
   （storage 事件可作为后续增强）。
7. 处置记录的操作时间为值班员手工填写的本地时间（`datetime-local`），服务端原样存；
   入账时间 `created_at` 取服务端 UTC，可用于事后核对时钟偏差。
