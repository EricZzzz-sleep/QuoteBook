# QuoteBook 2.0 验证 Harness 规范（修订版 v2）

> 本版基于对仓库 `EricZzzz-sleep/QuoteBook`（HEAD `26e774b`）的实际代码审查与基线运行结果修订。
> 与 v1 的差异见文末「附录 A：相对 v1 的修订」。

## 0. 原则

1. **先门禁、后改动**：每个 Phase 开始时先把该 Phase 的测试写好（预期为红），再实现，直到全绿。
2. **按阶段启用**：尚未开发的功能不应出现在门禁里。Harness 用 `--phase N` 只启用 ≤ N 阶段的检查，避免 Phase 0 因为 `test_synthesis.py` 不存在而失败。
3. **零 flaky 容忍**：CI 中 `retries: 0`。偶发失败视为 Bug（见 §2 基线中的启动竞态）。
4. **永不触碰用户数据**：所有测试使用临时 `QUOTEBOOK_DATA_DIR`；测试 PDF 一律由代码生成（沿用 `tests/writing.spec.cjs` 中的 `pdfBuffer()`），**不得提交任何受版权保护的 PDF**。

## 1. 入口与输出

```bash
python3 scripts/harness.py --fast            # L1 + L2，开发中随时运行（目标 < 30s）
python3 scripts/harness.py --all --phase 0   # L1–L4，阶段验收
python3 scripts/harness.py --all --phase 2   # 启用 Phase 0–2 的全部门禁
```

- 输出：终端摘要 + `.harness-report.json`（每项：layer、name、phase、status、duration_ms、details）。`.harness-report.json` 加入 `.gitignore`。
- 退出码：全部通过为 0，否则为 1。
- 依赖自检：缺少 `node_modules` / Playwright 浏览器 / Python 依赖时给出明确提示，而不是在中途报错。
- Python 解释器：优先 `.venv`，否则当前解释器；**不再要求**存在 `.venv` 软链（当前 `playwright.config.cjs` 依赖它）。
- 新建（不是“更新”——仓库目前**没有** `ci.yml`）`.github/workflows/ci.yml`：push / PR 时运行 `--all --phase <当前阶段>`。
- `release-desktop.yml` 当前在**每次 push 到 main** 时构建并发布安装包且无任何测试。Phase 0 起即添加 `needs: harness`。

## 2. 基线（2026-12-14 实测）

| 项目 | 结果 |
|---|---|
| 后端 `manage.py test books` | 29 个测试全部通过 |
| `npm run check:frontend` | 通过 |
| 编辑器打包可复现性 | `node scripts/build_editor.js` 重建后 `git status` 无差异 → 漂移检查可行 |
| Playwright `writing.spec.cjs`（外网请求快速失败的环境） | **15 个中 10 个失败**，全部为超时 |
| `manage.py check --deploy` | 6 项警告（DEBUG=True、弱 SECRET_KEY 等） |

**E2E 失败的根因（已复现）**：页面 `load` 后，`[data-new-document]` 等按钮已可点击，但点击处理器要等 `initializeWorkspace()` 完成后才绑定。测试在 `goto()` 之后立刻点击，点击被静默丢弃。原作者环境里 Google Fonts 加载较慢，`load` 事件被推迟，掩盖了这个竞态；一旦外网不可用或去除 CDN（正是 Phase 1 的目标），测试就会大面积失败，真实用户也会遇到“点了没反应”。
→ Phase 0 必须先修复（见 L3「就绪信号」）。

## 3. 四层门禁

### Layer 1：仓库卫生与静态完整性（< 10s，每次提交）

| 检查 | 实现 | 启用阶段 |
|---|---|---|
| 不追踪用户文件 | `git ls-files backend/uploads/` 只允许两个 `.gitkeep`；全仓库禁止 `*.pdf`（`tests/fixtures/` 也不允许，fixture 用代码生成） | 0 |
| 前端语法 | `node --check` 覆盖 `frontend/*.js`、`desktop/*.js`、`scripts/*.js` | 0 |
| 编辑器打包无漂移 | 重新运行 `build:editor` 后比较 `frontend/assets/editor.bundle.js` 的哈希（esbuild 已精确锁定 0.28.2） | 0 |
| 后端语法 | `python -m py_compile` 扫描 `backend/`、`desktop/`、`scripts/` | 0 |
| 迁移完整 | `manage.py makemigrations --check --dry-run` | 0 |
| 死代码回流 | `scripts/check_reachability.mjs`：从 `init()`、HTML 引用、跨模块 import 出发计算 `app.js` 顶层函数可达性，不可达函数数必须为 0；另外断言不再出现 `data-project-workspace`、`data-global-quotes`、`renderStudy`、`renderDashboard` 等已删除的入口 | 0 |
| 离线自包含 | 扫描 `frontend/**/*.{html,js,css}`：禁止 `https?://` 资源 URL（白名单：`w3.org` 命名空间、用户输入占位符）。当前违规项：6 个 HTML 中的 Google Fonts、`app.js` 第 7–10 行的 4 个 CDN | 1 |
| Vendor 资源可复现 + 体积预算 | `npm run build:vendor` 重建后哈希一致；`frontend/assets/vendor/` 总大小 ≤ 预算（建议 15 MB，含 OCR 英文语言包） | 1 |
| Service Worker 预缓存清单完整 | 解析 `service-worker.js` 的 `APP_SHELL`，断言每个路径都存在于 `frontend/`，并包含所有 HTML 与 vendor 核心文件 | 1 |

### Layer 2：后端契约、安全与数据测试（Django，< 20s）

保留 `tests.py`、`test_writing.py`，按阶段新增：

**`test_security.py`（Phase 0）**

跨站写入必须被拒绝。只去掉 `Access-Control-Allow-Origin: *` **不够**：实测从 `Origin: https://evil.example` 用 `Content-Type: text/plain` 发 POST（一个无需预检的“简单请求”）当前返回 **201** 并成功创建记录，因为 `parse_json_body()` 不检查 Content-Type，且所有视图都 `@csrf_exempt`。必须覆盖：

- 跨站 `text/plain` POST 到 `/api/manual-quotes/`、`/api/documents/`、`/api/books/<id>/captures/` → 403，且数据库无新增记录。
- 跨站 `multipart/form-data` POST 到 `/api/books/` → 403（也是简单请求）。
- `Sec-Fetch-Site: cross-site` 的 PATCH/DELETE → 403。
- 无 `Origin` 头的请求（Playwright `request`、curl、桌面端后端自检）→ 正常放行；同源 `Origin` → 放行。
- 任何响应都不出现 `Access-Control-Allow-Origin: *`。
- 非 `localhost`/`127.0.0.1` 的 `Host` 头 → 400（防 DNS rebinding，回归保护 `ALLOWED_HOSTS`）。
- JSON 端点收到非 `application/json` 的请求体 → 415。
- 上传：缺少 `%PDF-` 魔数 → 400（实测当前返回 201）；超过上限（建议默认 300 MB，可配置）→ 413；文件名中的路径穿越字符被清理。
- `coverImage`：只接受 `data:image/(jpeg|png|webp);base64,` 且 ≤ 512 KB；`https://…`、`javascript:` 等 → 400。
- 删除 Book 后磁盘文件被清除（实测当前文件仍残留），且清除在事务提交之后执行（`transaction.on_commit`）。
- `DEBUG=False` 时 404 页面不含 Django 调试信息；未设置环境变量时 `SECRET_KEY` 自动生成并持久化在 `DATA_DIR`，重启后保持不变。

**`test_concurrency.py`（Phase 0）**

`book_captures` 和 `book_detail` 都是“读取整行 → 改 JSON → `save()` 整行”，没有加锁。翻页（PATCH `currentPage`）与保存摘录同时发生时，后写入者会覆盖 `notes`，导致摘录丢失。
- 用 `TransactionTestCase` + 线程 + 文件型 SQLite 测试库，并发执行 20 次“保存摘录”和 20 次“翻页”，断言 20 条摘录全部保留。
- Phase 1 迁移到独立 `Capture` 表之后，此测试继续保留作为回归保护。

**`test_captures_migration.py`（Phase 1）**

- 数据迁移：`Book.notes` JSON → `Capture` 表，保留原 `id`、`createdAt`、`status`、`reviewCount`、`tags` 和顺序；迁移可重复执行（幂等）；反向迁移可用。
- API 形状不变：`serialize_book()` 仍输出 `notes: [...]`，现有前端与 `writing.spec.cjs` 零修改即可通过。
- `Source` 规范化：同一 `(source_title, author)` 的手动摘录被归入同一个 Source；书目字段（year、publisher 等）可选。

**`test_backup.py`（Phase 1）**

- 导出 v3 → 清空 → 导入，三方对比一致（documents、manual quotes、sources、captures、书本元数据）；重复导入是幂等的。
- 导入 v1 / v2 备份（含 `projects` 字段）可用，旧 `projects` 被转换为文档。
- 冲突策略：同一 id 且内容不同的文档 → 保留两份（与现有 409 “保留本地副本”的理念一致），不得静默覆盖。
- 没有 PDF 文件的书本能以“缺少文件”状态恢复（摘录可见、可引用，阅读室提示重新关联文件）。
- 拒绝格式错误或超大（例如 > 50 MB JSON）的备份。

**`test_inline_citations.py`（Phase 2）**

- `valid_content()` 接受 `paragraph`/`heading` 中的 `inlineCitation`：`items` 为 1–8 项，每项字符串字段有长度上限，`page` 为正整数或 null。拒绝出现在块级位置、缺少 items、未知字段类型、超长内容的节点。
- `schemaVersion` 接受 {1, 2}；包含 `inlineCitation` 的文档必须为 2。
- 反向链接计算函数（Python 版，与 JS 版行为一致）：给定一组文档，正确返回每个 `quoteKey` 对应的 `citedIn`，block 与 inline 两种类型都要统计。

**`test_synthesis.py`（Phase 3）**

- `SynthesisCluster` CRUD、乐观锁（revision 冲突返回 409）、`relation ∈ {supports, contrasts, nuances, theme}`、每张卡 2–5 条摘录。
- 原摘录被删除后，卡片中的快照保持完整，并标记 `missing: true`。
- 备份 v3 包含 clusters，可以往返。

### Layer 3：Playwright E2E 与无障碍

**基础设施（Phase 0）**

- **就绪信号**：`init()` 完成后设置 `document.documentElement.dataset.ready = "true"`；在此之前交互控件为 `disabled` 或 `inert`（或者把委托事件监听移到模块顶层同步绑定）。测试中统一使用 `gotoReady(page, path)` 辅助函数，禁止“`goto` 之后立即点击”。
- **两种网络模式**（Playwright projects）：
  - `local`：当前行为。
  - `no-external`：浏览器代理指向黑洞（`proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1,localhost' }`），任何外网请求都会立即失败。Phase 0 起这个 project 必须全绿（证明不存在启动竞态）；Phase 1 起再加断言“零外网请求”（监听 `requestfailed`，失败数必须为 0）。
- **Service Worker 离线测试**必须新建 `serviceWorkers: 'allow'` 的 context，再调用 `setOffline(true)`（沿用现有 `cached editor … fully offline` 测试的写法）；默认配置 `serviceWorkers: 'block'` 下无法测试离线 PWA。
- CI 安装：`npx playwright install --with-deps chromium`。
- 运行时长只记录不设门槛（v1 的 “< 60s” 对 15+ 个含真实保存/重载的用例不现实）；但单个用例超过 20s 时报告警告。

**测试套件**

| 文件 | 阶段 | 核心不变量 |
|---|---|---|
| `tests/writing.spec.cjs`（现有 15 个） | 0 | 在两种网络模式下全部通过 |
| `tests/security.spec.cjs` | 0 | 从第二个 origin（另起 `127.0.0.1:8772` 静态页）用 `fetch(no-cors)` 和表单提交攻击 API → 数据库无变化 |
| `tests/library.spec.cjs` | 0 | 后端有书时仍显示仅存在于浏览器中的本地书（`getSavedBooks` 合并）；书架搜索连续输入 10 个字符，`GET /api/books/` 请求不超过 1 次；SW 不缓存 4xx/5xx 响应 |
| `tests/offline.spec.cjs` | 1 | `no-external` + SW 离线：打开 PDF、翻页、OCR 一页（eng）、导出 PDF；字体为本地 Literata / DM Sans（`document.fonts.check`）；备份导出 → 清空 IndexedDB 和服务端 → 恢复 → 数据一致；从 IndexedDB v2 升级到 v3 无数据丢失 |
| `tests/citations.spec.cjs` | 2 | 输入 `@` 唤出选择器，可多选不同来源 → 生成胶囊 `[Author, p. 42; Author, p. 118]`；键盘可聚焦胶囊，聚焦/悬停时显示预览，Esc 关闭；点击后侧栏 Source Peek 显示对应页并高亮匹配文本，光标与滚动位置保留；摘录库、书架上的 “Cited in” 正确；Markdown 导出包含去重后的 References；APA/MLA 在书目字段缺失时降级显示并提示 |
| `tests/synthesis.spec.cjs` | 3 | 矩阵视图支持多标签 AND/OR 筛选，空单元格可识别；创建跨书卡片并标注 Contrasts；送入草稿；**≤ 767px 时切换为按主题分组的列表视图**（否则无法通过 320px 宽度检查） |
| `tests/reader.spec.cjs` | 4 | 拖选保存摘录 → 刷新后高亮仍在原位（缩放 0.85× / 1.5× 下矩形偏差 ≤ 2px）；点击高亮聚焦对应卡片；Compare 分屏；Cmd/Ctrl+K 跳转；书内搜索 |

**响应式与无障碍门禁**（扩展现有用例）：页面覆盖 `/`、`/notes.html`、`/shelf.html`、`/editor.html`、`/quotes.html`，加上 `/reader.html`（Phase 0，使用生成的 PDF）、`/synthesis.html`（Phase 3）；宽度 `[1440, 1024, 768, 375, 320]` 下 `scrollWidth <= innerWidth`；axe-core WCAG 2.1 AA 违规数为 0。弹出层（胶囊预览、命令面板、Source Peek）需在打开状态下再跑一次 axe。

### Layer 4：桌面端

v1 用正则静态扫描 `main.js` 的做法过于脆弱，改为：

1. **纯函数单元测试（`node --test`）**：把策略抽到 `desktop/policy.js`：
   - `isAllowedExternalUrl(url)`：只允许 `https:`、`http:`、`mailto:`；拒绝 `file:`、`javascript:`、自定义协议、畸形 URL。
   - `resolvePort({ saved, preferred, isFree })`：优先使用保存的端口 → 其次首选端口 → 端口被占用时的行为（返回需要提示用户，而不是静默换端口）。
   - `isAppOrigin(url, port)`：用于 `will-navigate` 拦截。
2. **后端启动器冒烟（Python，在 Linux CI 运行）**：以临时数据目录启动 `desktop/backend_launcher.py`，断言：由 waitress 提供服务（进程中不存在 `runserver`）；`/api/books/` 返回 200；`/no-such-path` 的 404 不含 “URLconf”；`DEBUG` 为 False；`SECRET_KEY` 文件已生成；两次启动使用同一端口。
3. **PyInstaller 构建检查**（只在 `release-desktop.yml` 中运行）：`quotebook-backend.spec` 的 hiddenimports 包含 waitress；构建产物启动后通过第 2 项的同样检查。
4. 可选：在 release 工作流的 macOS 与 Windows runner 上，用 Playwright `_electron` 启动应用，验证窗口加载、关闭后再开端口不变、`window.open('file:///etc/passwd')` 被拒绝。

## 4. 准出规则

- 每个 Phase 合入条件：`python3 scripts/harness.py --all --phase N` 退出码为 0，且 `ci.yml` 为绿色。
- `release-desktop.yml` 的所有构建 job `needs: harness`（Phase 0 起）。
- 每个 Phase 结束时把 `.harness-report.json` 的摘要写入 PR 描述。

---

## 附录 A：相对 v1 的修订

| v1 内容 | 问题 | 修订 |
|---|---|---|
| 未做基线 | 实测 15 个 E2E 中 10 个在无外网时失败（启动竞态） | 增加 §2 基线；Phase 0 修复竞态并增加 `no-external` 模式 |
| “不得返回 ACAO * 或被放行修改数据” | 只收紧 CORS 头无法阻止 `text/plain` 和 multipart 简单请求（已实测 201） | 明确要求 Origin / Sec-Fetch-Site 校验 + Content-Type 校验，并逐项列出测试 |
| 未覆盖并发 | `notes` 的 JSON 读-改-写存在丢失更新 | 新增 `test_concurrency.py` |
| `test_synthesis.py` 中测试 `CitationRef` 原子同步 | 反向链接属于派生数据，持久化会带来双端同步问题（见路线图 Phase 2） | 改为测试纯函数计算，不再测试索引表 |
| 备份往返测试 | 未说明没有 PDF 的书如何恢复（当前 `Book.pdf` 为必填） | 明确“缺少文件”状态与冲突策略 |
| 所有门禁一次性列出 | Phase 0 会因为后续阶段的测试不存在而无法通过 | 增加 `--phase` 分阶段启用 |
| “更新 ci.yml” | 该文件不存在 | 改为新建 |
| 离线 E2E | 默认 `serviceWorkers: 'block'`，无法测试 PWA 离线 | 规定离线测试使用 SW-allow context |
| L3 “< 60s” | 不现实 | 改为记录时长并对慢用例告警 |
| L4 正则静态检查 | 容易误报和漏报 | 改为纯函数单元测试 + 启动器冒烟 |
| 5 断点 + 矩阵视图 | 矩阵在 320px 下必然溢出 | 规定移动端改用列表视图 |
| 死代码“符号计数” | 不精确 | 改为可达性分析（实测 29 个顶层函数、约 480 行不可达） |
