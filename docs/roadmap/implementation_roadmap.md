# QuoteBook 2.0 改造路线图（修订版 v2）

> 基于仓库 `EricZzzz-sleep/QuoteBook`（HEAD `26e774b`）的代码审查与基线运行结果修订。配套文档：`verification_harness.md`（v2）。
> 与 v1 的差异见文末「附录：相对 v1 的修订」。

## 审查结论（一句话版）

v1 的方向和大部分缺陷判断是对的：CORS `*`、桌面端随机端口、`runserver` + `DEBUG=True`、孤儿 PDF、SW 缓存错误响应、`getSavedBooks` 隐藏本地书、书架搜索每次按键都请求接口，这些都已在代码中逐项确认。但 v1 存在 6 处会导致返工或埋雷的问题：

1. **安全修复方案不完整**：只收紧 CORS 头挡不住跨站的简单请求（已实测：恶意页面用 `text/plain` POST 可成功写入）。
2. **漏掉一个现存数据丢失 Bug**：摘录以 JSON 数组形式存放在 `Book.notes` 中，并发读-改-写时会丢失更新。
3. **跨文本数据地基选错**：所有 2.0 功能都以“摘录”为中心，但 v1 仍把它们留在 JSON 列里；同时把本应计算得出的反向链接做成持久化表 `CitationRef`，需要双端同步。
4. **阶段依赖倒置**：Phase 2 的 Source Peek 要求“高亮到那一段”，但锚点要到 Phase 4 才实现。
5. **遗漏项**：Tesseract OCR（以及运行时下载的语言包）也依赖 CDN；APA/MLA/Chicago 需要年份和出版社，而数据模型中只有书名和作者。
6. **现有 E2E 测试存在启动竞态**：在无外网环境下 15 个中 10 个失败。Phase 1 去除 CDN 后，这个问题会在所有环境中暴露。

## 0. 工作区与 Git 协作

- 分支：`feat/quotebook-2`，每个 Phase 一个 PR，PR 内部按子项原子提交。
- **兼容承诺**（每个 Phase 都必须由测试证明）：SQLite 数据、IndexedDB `reading-tracker` 库（目前为 v2：`books`/`documents`/`manualQuotes`/`writingMeta`）、`quotebook-assignment-projects-v1` 迁移路径、备份 v1 格式均可继续读取。
- `editor.bundle.js` 和 vendor 资源继续提交到仓库，因为 `run.py` 用户不需要 Node。由 Harness 的“可复现性检查”保证产物与源码一致。

---

## Phase 0：门禁、稳定性与安全（不新增功能）

**目标**：让测试可信，补上安全与数据完整性漏洞，删除死代码。

### 0.1 Harness 与 CI
- 新建 `scripts/harness.py`（支持 `--fast`/`--all`/`--phase`）、新建 `.github/workflows/ci.yml`，并在 `Makefile` 中添加 `make harness`。
- `release-desktop.yml` 目前每次 push 到 main 都会发布安装包且不跑测试 → 立即添加 `needs: harness`。

### 0.2 修复启动竞态（先于其他改动）
- `init()` 完成后设置 `<html data-ready="true">`；在此之前把 `[data-new-document]` 等控件置为禁用，或者把 `workspace.js` 的委托点击监听改为在模块加载时同步绑定。
- 测试统一改用 `gotoReady()`；新增 `no-external` Playwright project 并要求全绿。

### 0.3 仓库卫生
- `git rm --cached` 删除 `backend/uploads/pdfs/` 下的两份 PDF（来自盗版站点的版权书籍，仓库为公开仓库）。
- **待你决定**：只从当前树删除，还是用 `git filter-repo` 清理历史并 force-push？**建议清理历史**：它们仍可从历史 commit 中下载。这一步应由你本人在合并后单独执行，不由 Agent 自动 force-push。

### 0.4 后端安全
- 新增中间件 `books/middleware.py`：对 POST/PATCH/DELETE，若 `Origin` 存在且不是同源 localhost，或 `Sec-Fetch-Site` 为 `cross-site`，返回 403；没有 `Origin` 的请求放行（本机工具与测试）。删除 `add_cors_headers()` 中的 `*`。前端与 API 同源，不需要 CORS。
  - 影响：`app.js` 中 `file:` 协议回退到 `http://localhost:8000` 的路径将失效。建议正式放弃 `file://` 打开方式（README 已改为 `make run`）。
- JSON 端点要求 `Content-Type: application/json`，否则返回 415（`WritingStore.request` 已发送该头，无需修改前端）。
- 上传：校验 `%PDF-` 魔数，设置大小上限（`QUOTEBOOK_MAX_UPLOAD_MB`，默认 300），清理文件名。
- `coverImage`：限定为 `data:image/(jpeg|png|webp);base64,` 且 ≤ 512 KB（前端生成的是 0.82 质量的 JPEG）。
- 删除 Book 时用 `transaction.on_commit` 删除磁盘文件。
- `settings.py`：`SECRET_KEY` 读取环境变量，否则在 `DATA_DIR/secret_key` 生成并持久化；`DEBUG` 读取环境变量，默认 False（`make run` 显式开启）；`TIME_ZONE` 改为系统本地时区（目前写死为 `America/Vancouver`，导致每日阅读记录按太平洋时间切日）；非 DEBUG 时不挂载 `/admin/`。

### 0.5 数据完整性（v1 遗漏）
- `book_captures`、`book_capture_detail`、`book_detail`、`book_activity` 改为 `select_for_update()` + `save(update_fields=[...])`。这是 Phase 1 引入 `Capture` 表之前的止血措施，由 `test_concurrency.py` 证明有效。

### 0.6 桌面端
- **稳定 Origin**：首次启动选定端口并写入 `userData/backend-port.json`，以后一直复用。首选端口不要用 8000，以免与 `make run` 冲突（例如 47821）。端口被占用时弹窗说明，而不是静默换端口（换端口等于换 origin，IndexedDB 中未同步的草稿会“消失”）。
- 增加 `app.requestSingleInstanceLock()`（当前缺失，两个实例会抢同一个 SQLite 和端口）。
- `setWindowOpenHandler` 使用 `policy.isAllowedExternalUrl`；新增 `will-navigate` 拦截，禁止跳出应用 origin。
- `backend_launcher.py` 改用 waitress（同步更新 `requirements-desktop.txt` 和 `quotebook-backend.spec` 的 hiddenimports），设置 `DEBUG=False`。前端由 `django.views.static.serve` 直接提供，不依赖 DEBUG，关闭 DEBUG 不影响页面加载。

### 0.7 前端清债与小 Bug
- 删除不可达代码：可达性分析显示 29 个顶层函数（约 480 行）不可达（Study / 旧 Dashboard 等）。另有一批渲染逻辑依赖的 DOM 节点已不存在于任何 HTML 中（`data-project-workspace`、`data-global-quotes`、`data-keyword-brief`），也属于死代码。v1 估计的“约 1,000 行”以实际测量为准。
  - **保留**：`writing-store.js` 的 `migrateProjects()`，以及备份导出中的 `projects` 字段（改为直接读取 localStorage 原始值），保证旧数据可迁移。
  - `study.html` 保留重定向（现有测试会断言该重定向）。
- `getSavedBooks()`：合并后端书与浏览器本地书（按 id 去重），不再在后端非空时隐藏本地书。
- 书架搜索：加 200ms 防抖，并在内存中过滤已加载的书。当前每次按键都请求 `GET /api/books/`，该接口返回全部书的 base64 封面和全部摘录。
- `service-worker.js`：只缓存 `response.ok && response.type === 'basic'` 的响应，并更新缓存版本号。
- 抽出共享工具模块 `frontend/lib/util.js`（HTML 转义、文件名清理）。`app.js` 和 `workspace.js` 目前各有一份实现。

**验收**：`harness.py --all --phase 0` 全绿；两种网络模式下 `writing.spec.cjs` 都通过。

---

## Phase 1：数据地基、真正离线与备份恢复

**原则**：每个 Phase 只引入本阶段会用到的 schema。`SynthesisCluster` 移到 Phase 3。

### 1.1 摘录升格为一等数据表（v1 遗漏，是 2.0 所有功能的前提）
- 新模型 `Capture`：`id`（沿用 JSON 中的原 id）、`book` FK、`quote`、`note`、`tags`、`page`、`status`/`review_count`/`last_reviewed_at`/`mastered_at`、`anchor`（JSON，可空，Phase 4 使用）、时间戳。
- 数据迁移：从 `Book.notes` 迁入，保留顺序。`serialize_book()` 继续输出 `notes` 数组，前端零改动。`Book.notes` 列保留一个版本后再删除。
- 浏览器模式（IndexedDB `books` store）继续把 notes 嵌在 book 中：单用户单设备不存在并发问题，`normalizeQuotes()` 已屏蔽两种存储方式的差异。

### 1.2 来源与书目元数据（v1 遗漏，Phase 2 的引用格式和 Phase 3 的矩阵列都依赖它）
- 新模型 `Source`：手动摘录目前只按 `source_title` 字符串分组，改名或拼写不同就会拆成多列。迁移时按 `(source_title, author)` 归并，`ManualQuote.source` 改为 FK。
- Book 与 Source 共享可选书目字段：`year`、`publisher`、`place`、`edition`、`translator`、`container_title`、`url`、`doi`。书架和来源编辑弹窗中增加“书目信息”折叠区。
- **专属色**：直接复用已有的 `Book.color` 字段（当前已有 `cover-teal`/`cover-gold` 等值），把调色板扩展为 5 色设计 token；Source 也增加 `color` 字段。v1 写成“新增”，实际只需扩展。

### 1.3 真正离线（v1 漏掉了 OCR）
- 通过 npm 锁定 `pdfjs-dist@4.10.38`（与当前 CDN 版本一致）、`jspdf@2.5.1`、`tesseract.js@5`（含 worker、core wasm，以及**本地** `eng.traineddata`；当前不仅脚本走 CDN，语言包也在运行时从 jsdelivr 下载）。由 `scripts/build_vendor.js` 复制到 `frontend/assets/vendor/`。
- 字体：用 `@fontsource/literata` 和 `@fontsource/dm-sans`（OFL 许可）本地打包 woff2，保留纸墨视觉风格。v1 的“系统回退”会丢失这种气质。
- Service Worker：预缓存 HTML、核心 JS、pdf.js、字体。OCR 资源较大，首次使用时运行时缓存；桌面端安装包直接包含这些资源。
- **待你决定**：离线 OCR 只带英文，还是同时带简体中文 `chi_sim`？中文语言包会让体积增加较多。
- OCR 缓存从 localStorage 迁移到 IndexedDB `ocrCache` store（带 LRU）。IndexedDB 升级到 v3，需要测试 v2 → v3 升级。注意 `writing-store.js` 同时被打包进 `editor.bundle.js`，修改 `VERSION`/`STORES` 后必须重建 bundle（Harness 漂移检查会兜底）。

### 1.4 备份 v3 与恢复
- 两种格式：
  - `quotebook-backup.json`：v3，包含书本元数据、captures、documents、manual quotes、sources、OCR 文本（可选）。
  - `quotebook-full-backup.zip`：JSON 加上全部 PDF。
- 恢复入口：Writing Desk 的“恢复备份”弹窗，先校验 → 预览（新增 / 相同 / 冲突）→ 合并导入。后端模式调用 `POST /api/backup/restore/`，浏览器模式直接写入 IndexedDB。
- 没有 PDF 的书以“缺少文件”状态恢复：`Book.pdf` 改为可空，阅读室提示“重新关联 PDF”，摘录照常可引用。
- 冲突策略：同一 id 且内容不同 → 保留两份并标注“恢复副本”，不静默覆盖。
- 兼容 v1/v2 备份（包括其中的 `projects`）。

**验收**：`--phase 1` 全绿；`no-external` 模式下零外网请求；`offline.spec.cjs` 全绿。

---

## Phase 2：行内多源引用、反向链接与原文速览

### 2.1 前置重构
- 把 `app.js` 中的 PDF 渲染部分（约 400 行，与阅读室页面逻辑耦合在一起）抽成可复用模块 `frontend/pdf-view.js`：输入书和页码，输出 canvas 与文本层。Source Peek 和后续的对照分屏都依赖这个模块。

### 2.2 `inlineCitation` 节点
- 新增依赖 `@tiptap/suggestion`（StarterKit 不包含）。行内原子节点 `attrs.items = [snapshot, ...]`（1–8 项，复用 `sourceSnapshot()`）。
- `@` 或工具栏的 Cite 按钮唤出选择器，可跨来源多选，选择器复用现有的 `quoteMatches()` 筛选。
- 胶囊必须可以用键盘聚焦，`aria-label` 包含完整引用信息；聚焦或悬停时显示预览，Esc 关闭。
- 后端 `valid_content()`：允许 `paragraph`/`heading` 的子节点为 `inlineCitation`，并对字段与长度做校验。含行内引用的文档 `schemaVersion = 2`，服务端接受 {1, 2}。
- `documentText()`、`documentMarkdown()` 支持新节点。

### 2.3 Source Peek（与锚点解耦）
- 点击胶囊或 `sourcedQuote` 的“查看原文”时，编辑器右侧栏打开 Peek：用 `pdf-view.js` 渲染对应页。
- **高亮策略分两级**：有 `anchor`（Phase 4 之后保存的摘录）时，按矩形绘制高亮；没有时，在 pdf.js 文本层中按摘录文本做模糊匹配并高亮。这样 Phase 2 不必等待 Phase 4，所有存量摘录也能获得高亮。
- 保留“在完整阅读室打开 ↗”。写作光标、选区和滚动位置不丢失（复用编辑器现有的 `savedSelection` 机制）。

### 2.4 反向链接：计算，而非存储（取代 v1 的 `CitationRef` 表）
- `writing-store.js` 新增纯函数 `buildCitationIndex(documents) → Map<quoteKey, [{documentId, title, type}]>`。个人库通常只有几十到几百篇文档，全量扫描只需几毫秒，没有同步问题，也不需要原子维护。浏览器模式和后端模式都可直接使用。
- 摘录库、阅读室摘录卡片和书架书卡显示 “Cited in”；写作台增加 “Used here”，展示本文引用的来源分布，起到证据覆盖清单的作用。
- 文档数量将来超过约 2,000 篇时，再考虑引入持久化索引。

### 2.5 参考文献与导出
- Markdown 导出：行内胶囊转为 `(Author Year, p. 42; …)` 或脚注形式，文末附加去重后的 References。
- 引用样式：Markdown 默认、APA 7、MLA 9、Chicago 作者-日期、BibTeX。依赖 1.2 的书目字段；字段缺失时降级显示，并在导出前列出“缺少年份的来源”。
- DOCX/HTML 导出不在本阶段（v1 在愿景中提到但路线图未安排），列入 Phase 4 之后的待办。

**验收**：`--phase 2` 全绿（`citations.spec.cjs`、`test_inline_citations.py`）。

---

## Phase 3：综合工作台（The Synthesis Table）

### 3.1 数据
- 新增 `SynthesisCluster` 模型与 IndexedDB `synthesisClusters` store（升级到 v4）。字段：`id`、`title`、`claim_note`（Bridge Note）、`tags`、`items: [{quoteKey, snapshot, relation}]`、`revision`。提供乐观锁，并具备与文档相同的离线暂存 + flush 机制（复用 `WritingStore` 的 `stage`/`flush` 模式）。
- 备份 v3 增加 `synthesisClusters`；读取旧备份时视为空。

### 3.2 `frontend/synthesis.html`
- **矩阵视图**：行 = 标签（主题），列 = Book 与 Source（显示色条），单元格 = 摘录数量，可展开。支持多标签 AND/OR 筛选和主题排序。空单元格用虚线显示，直观暴露“论据缺口”。矩阵放在内部横向滚动容器中，页面本身不溢出。
- **移动端（≤ 767px）**：切换为按主题分组的折叠列表（每个主题下按来源分组）。v1 没有定义移动端，矩阵在 320px 下无法通过响应式门禁。
- 整行“送入草稿”；勾选 2–5 条摘录 → 创建综合卡片，并标注 Supports / Contrasts / Nuances / Theme 关系。
- 主导航加入 Synthesis（所有页面的侧栏都要同步修改；建议在 0.7 中把侧栏抽为共享片段）。

### 3.3 写作台集成
- At hand 侧栏增加 Synthesis 标签页；插入综合卡片时，生成 Bridge Note 段落，加上各摘录的 `sourcedQuote` 快照或一个 `inlineCitation`（由用户选择）。

**验收**：`--phase 3` 全绿（含 `/synthesis.html` 的 5 宽度响应式与 axe 检查）。

---

## Phase 4：阅读室深度分析与发布闭环

- **持久化锚点**：保存摘录时同时记录：
  - 每页归一化矩形 `rects: [{page, x, y, w, h}]`（取值 0–1）；
  - `textQuote: {exact, prefix, suffix}`（W3C Web Annotation TextQuoteSelector）。
  - 当矩形因 PDF 重新 OCR 等原因失效时，用文本选择器重新定位。
  - 高亮层使用来源色，点击高亮聚焦对应摘录卡片。
- **对照分屏**：复用 `pdf-view.js`。左右两栏各自独立翻页；右栏也可以显示摘录或综合卡片。窄屏下改为标签切换。
- **Cmd/Ctrl+K 命令面板**：可搜索文档、摘录、综合卡片、书。面板具有对话框语义，并有焦点陷阱。
- **全文搜索**：pdf.js `getTextContent` 结果和 OCR 文本存入 IndexedDB 作为页文本缓存，支持书内搜索与全库搜索。
- 发布：`release-desktop.yml` 已在 Phase 0 接入门禁；本阶段补充 `_electron` 冒烟测试，并更新 README（离线说明、备份/恢复、隐私说明）。

**验收**：`--all --phase 4` 全绿；在 macOS 与 Windows 上实际安装验证：重启后数据仍在，断网时 PDF / OCR / 导出可用。

---

## 待你确认的决定

1. **两份 PDF 是否清理 Git 历史**：建议清理（需要 force-push，由你本人执行）。
2. **离线 OCR 语言**：只带英文，还是加上简体中文？
3. **推进节奏**：建议 Phase 0 完成后停下来让你试用一次，因为它改变了端口、安全策略并删除了代码；之后 Phase 1 → 3 连续推进，每个 Phase 绿灯后汇报；Phase 4 前再停一次。
4. **Git 推送**：建议 Agent 只推送到功能分支并开 PR，由你合并到 main（main 会触发发布）。

---

## 附录：相对 v1 的修订

| # | v1 | 修订 | 依据 |
|---|---|---|---|
| 1 | 收紧 CORS 即可 | 增加 Origin / Sec-Fetch-Site 中间件和 Content-Type 校验 | 实测跨站 `text/plain` POST 返回 201 |
| 2 | — | 新增 0.5 并发止血 + `test_concurrency.py` | `notes` JSON 的读-改-写没有加锁 |
| 3 | — | 新增 0.2 启动竞态修复 | 实测无外网时 10/15 个 E2E 失败 |
| 4 | 摘录留在 `Book.notes` JSON 中 | 1.1 引入 `Capture` 表（API 形状不变） | 锚点、反向链接、矩阵都以摘录为中心 |
| 5 | `CitationRef` 持久化表，双端维护 | 2.4 改为纯函数计算 | 派生数据，持久化只会带来一致性问题 |
| 6 | `SynthesisCluster` 在 Phase 1 引入 | 移到 Phase 3 | 每个阶段只引入本阶段用到的 schema |
| 7 | Peek 依赖 Phase 4 的锚点 | 2.3 增加文本匹配高亮作为回退 | 阶段依赖倒置 |
| 8 | 离线只处理 pdf.js 和 jspdf | 加入 Tesseract、语言包和本地字体 | `app.js` 第 9 行，以及运行时的语言包下载 |
| 9 | 引用样式只有书名和作者可用 | 1.2 增加书目字段与 `Source` 模型 | APA/MLA 需要年份和出版社 |
| 10 | “新增书本专属色” | 复用现有 `Book.color` | 该字段已存在 |
| 11 | 备份只说明了“导入恢复” | 明确无 PDF 的书、冲突策略和 zip 全量备份 | `Book.pdf` 目前为必填 |
| 12 | 发布门禁在 Phase 4 | 提前到 Phase 0 | 当前每次 push 到 main 都会直接发布安装包 |
| 13 | 固定端口（未指定） | 持久化端口 + 避开 8000 + 单实例锁 + 占用时提示 | 避免与 `make run` 冲突和静默换 origin |
| 14 | 删除约 1,000 行死代码 | 以可达性测量为准，并保留旧数据迁移路径 | 实测约 480 行不可达函数，另有 DOM 已不存在的渲染分支 |
| 15 | 矩阵视图没有移动端方案 | 移动端改为分组列表 | 否则必然无法通过 320px 门禁 |
