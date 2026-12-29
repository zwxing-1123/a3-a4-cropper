# A3/A4 试卷裁切工具

浏览器本地运行的试卷拆分工具：把 A3 试卷（PDF 或图片）按裁切线 / A4 遮罩拆成标准 A4 PDF。所有处理都在本地完成，文件不上传服务器；依赖已全部内嵌，可离线使用，并适配微信浏览器。

## 在线使用

GitHub Pages 地址见仓库 About（或本 README 顶部链接）；也可以直接用浏览器打开 `index.html`。

## 功能

- **一键 A3→2×A4**：根据页面方向自动添加竖线/横线中线，快速拆成两张 A4
- **自由裁切线**：红色竖线左右分栏、橙色横线上下分栏，可叠加成网格；拖动时自动吸附 25% / 33% / 50% / 67% / 75%，双击或长按删除
- **A4 遮罩**：可拖动、缩放（锁定 A4 比例），支持「＋A4 遮罩」和「＋双 A4 遮罩」
- **多文件混排**：PDF 可多次导入，图片可多次追加，单页可删除，支持撤销
- **导出范围**：全部页面 / 仅当前选中页 / 自定义页码范围（如 `1-3,5,8-10`）
- **导出画质**：原始高清（PDF 原生矢量裁切，文字不失真）/ 高清平衡 / 省空间
- **输出旋转**：0° / 顺时针 90° / 逆时针 90° / 180°
- **自定义文件名**、实时预计输出页数、示例试卷（无需上传即可体验）

## 开发与构建

```bash
node build.js          # 由 src/ + vendor/ 生成单文件 index.html
```

源码结构：
- `src/template.html` / `src/styles.css` / `src/app.js` — 应用源码
- `vendor/` — 内嵌的 pdf.js、pdf.worker、pdf-lib（Apache-2.0 / MIT）
- `test/cdp-test.mjs` — 基于 Chrome DevTools Protocol 的端到端测试

运行测试（需本机 Chrome 已开启 `--remote-debugging-port=9222` 并加载了 `index.html`）：

```bash
node test/cdp-test.mjs
```

## 许可

MIT
