# 书库 · 电子书阅读器

一个纯前端的网页电子书阅读器，支持 **TXT / EPUB / MOBI**，可在浏览器与 iOS「添加到主屏幕」后以独立 App 形式使用。

## 功能

- **书架**：本地导入书籍（存于浏览器 IndexedDB）、封面、阅读进度、书签
- **阅读**：分页 / 滚动、单栏 / 双栏、字号 / 字体 / 行距 / 页边距、多种主题、亮度调节
- **朗读（TTS）**：从当前页首段开始朗读，整段 + 逐字/词高亮，播放/暂停、上一段/下一段、倍速；支持系统语音与云端神经语音（需自建 Edge TTS 代理）
- **点词翻译**：点击单词/选中文字即时翻译，支持全文翻译
- **离线**：Service Worker 缓存应用外壳，书籍数据本地存储

## 本地运行

纯静态站点，无需构建。用任意静态服务器打开即可：

```bash
python3 -m http.server 8137
# 浏览器访问 http://localhost:8137
```

> 需通过 HTTP(S) 访问，`file://` 直接打开会因模块/CORS 限制无法工作。

## GitHub Pages 部署

1. 本仓库即为站点根目录（`index.html` 在根）。
2. 进入仓库 **Settings → Pages**。
3. Source 选择 **Deploy from a branch**，Branch 选 `main`、目录选 `/ (root)`，保存。
4. 等待部署完成后，访问 `https://<用户名>.github.io/<仓库名>/`。

站点所有资源均为相对路径，可直接部署在仓库子路径下，无需修改配置。

## 目录结构

```
index.html          入口页面
css/style.css       样式
js/                 应用逻辑（书架、阅读器、设置、词典、朗读、翻译等）
lib/foliate/        基于 foliate-js 的 EPUB 渲染引擎
data/               离线词典数据
icons/              PWA 图标
manifest.webmanifest  PWA 清单
sw.js               Service Worker（离线缓存 + 版本守卫）
```

## 说明

- 书籍文件仅保存在你自己的浏览器本地（IndexedDB），不会上传到任何服务器。
- 云端神经语音需在设置中填写自建的 Edge TTS 代理地址；未配置时自动使用系统语音。
