# Last Closed PDF for Zotero

打开（双击或回车）Zotero 文献条目时，自动打开该条目**上次关闭的 PDF 附件**，而非 Zotero 默认按最早添加时间选中的第一个 PDF。

专为安装全文翻译插件（如 PDFMathTranslate / 双语对照译文 PDF）后，同一文献下存在“原文 PDF + 译文 PDF”且希望下次双击直接续读译文 PDF 的场景设计。

> Automatically reopens the **last closed PDF attachment** when activating a regular Zotero item (double-click / Enter), instead of Zotero's default oldest-added PDF. Includes crash recovery and zero metadata mutation.

## 核心特性 / Features

- **零副作用（不覆写 `getBestAttachment()`）**：仅轻度代理主窗口的 `ZoteroPane.viewItems`，不修改 Zotero 条目元数据或 `dateAdded`。
  - 与 **Ethereal Style (Zotero Style)** 的标题高能阅读进度条和阅读时间列完全兼容。
  - 不影响翻译插件定位原文 PDF、Better Notes、标签页标题判定以及“在文件管理器中显示”。
- **仅记录 PDF 附件**：自动忽略网页快照（Snapshot）、EPUB、外链 URL 及无父条目的独立 PDF。
- **仅在关闭时记录**：打开或切换标签页不会改写已保存的“上次关闭 PDF”记录，仅在关闭 PDF 时提交；若该译文 PDF 后续被删除或移入回收站，下次打开时自动清理失效记录并平滑回退到 Zotero 原生行为。
- **崩溃恢复（Crash Recovery）**：运行期间将当前活跃阅读的 PDF 单独原子落盘至 `openSession` 会话日志并记录 `cleanShutdown` 状态；若 Zotero 意外崩溃退出，下次启动时会自动恢复崩溃前正在阅读的 PDF 记录。
- **广泛兼容 Zotero 7 – 11**：声明兼容 `7.0` – `11.*`，全程仅使用现代 API（`IOUtils` / `PathUtils` / `Zotero.Notifier`），单文件自包含 `bootstrap.js`，无 `OS.File` 或 `loadSubScript` 兼容问题。

## 安装方式 / Installation

1. 前往 [Releases](https://github.com/walylz/zotero-last-closed-pdf/releases/latest) 下载最新的 `zotero-last-closed-pdf.xpi`。
2. 打开 Zotero → **工具 (Tools) → 插件 (Plugins)**。
3. 点击右上角齿轮图标 → **Install Plugin From File...**（或直接把 `.xpi` 拖入插件窗口）。
4. 支持热安装，无需重启即可生效。

## 数据存储与卸载 / Storage & Uninstall

- 记录文件独立保存在 Zotero 配置目录（`Zotero.Profile.dir`）下的 `last-closed-pdf.json`，采用临时文件原子写入，不向 Zotero 文库数据库写入任何多余数据。
- 禁用或卸载插件后自动还原 `ZoteroPane.viewItems` 并注销所有监听器，零残留。

## 开发与测试 / Development

零外部依赖（Node.js 18+）：

```bash
npm test   # 构建 XPI 并运行全部单元与沙盒集成测试
npm run build  # 生成 dist/unpacked/ 与 dist/zotero-last-closed-pdf.xpi
```

## 开源协议 / License

[MIT License](LICENSE) — 所有功能完全免费、开源。
