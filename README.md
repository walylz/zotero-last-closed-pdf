# Last Closed PDF

一个轻量的 Zotero 插件：双击或回车打开文献条目时，自动打开这篇文献**上次关闭的 PDF 附件**，而不是 Zotero 默认按最早添加时间选中的第一个 PDF。

主要解决的问题：装了 PDF 翻译插件后，一篇论文下面通常会有原文和译文两个 PDF，Zotero 默认每次双击都会打开最早导入的原文，得手动展开条目去点译文。装上这个插件后，关掉的是译文，下次双击就会直接打开译文。

## 功能说明

- 只记录常规文献条目下的 PDF 附件，网页快照、EPUB、外链和独立 PDF 不会受影响。
- 只在关闭 PDF 时更新记录，单纯打开或切换标签页不会改写已有的记录。
- 如果 Zotero 异常崩溃导致没来得及触发关闭事件，下次启动时会根据运行期缓存的活跃标签记录补做恢复。
- 如果记录的 PDF 之后被删了或移走了，下次打开会自动回退到 Zotero 默认行为。
- 只在打开条目时代理 `ZoteroPane.viewItems`，不改动 `getBestAttachment()`，也不写条目元数据或修改 `dateAdded`，不会影响 Ethereal Style 阅读进度条或其他插件。
- 支持 Zotero 7 – 11。

## 安装

1. 在 [Releases](https://github.com/walylz/zotero-last-closed-pdf/releases/latest) 下载 `zotero-last-closed-pdf.xpi`。
2. 在 Zotero 中打开 **工具 -> 插件**，点击右上角齿轮选择 **Install Plugin From File...**（或直接拖进去）。
3. 装完即生效，不用重启。

## 数据位置

记录文件保存在当前 Zotero 配置目录（`Zotero.Profile.dir`）下的 `last-closed-pdf.json`，不往 Zotero 数据库里写东西。禁用或卸载插件会自动恢复原方法并清理监听器。

## 本地构建与测试

需要 Node.js 18+，无第三方依赖：

```bash
npm test
npm run build
```

## License

[MIT](LICENSE)
