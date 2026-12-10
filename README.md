# Happy Video Studio

一款**零第三方依赖**的本地文生视频 Web 工作台：前端与作品管理全部运行在你自己的电脑上，底层视频渲染调用 **Google AI 套餐自带的 Colab 云端 GPU（L4 / A100）**，生成完成后自动下载保存为本地 `.mp4` 文件。

## 核心特性

- **零安装直接跑**：仅依赖系统自带的 Python 3，无需 `pip install` 或 `npm install`。
- **本地工作台 + 云端显卡**：在本地浏览器中调画幅、时长、步数与提示词，算力完全走 Google Colab GPU。
- **自动回传与本地作品库**：生成的视频自动保存到 `./videos/` 并记录历史，支持页面直接播放、下载、复用参数与删除。
- **一键粘贴配置**：支持直接把 Colab 打印的两行 `SERVER_URL` 与 `API_KEY` 整段粘贴进配置框自动识别。

## 快速开始

### 1. 下载项目并启动本地页面

```bash
git clone https://github.com/rremixwang/happy.git
cd happy
python3 app.py
```

启动后会自动在浏览器打开 `http://127.0.0.1:8765`。
- **macOS**：也可以直接双击 `start.command` 启动。
- **Windows**：也可以直接双击 `start.bat` 启动。

### 2. 启动 Google Colab 云端显卡服务

1. 打开 [Google Colab](https://colab.research.google.com/)，上传本仓库中的 `colab/colab_gpu_server.ipynb`（如果你已经在 Colab 启动了第 3 格服务，直接复用即可）。
2. 顶部菜单：**代码执行程序 → 更改运行时类型 → 硬件加速器选 `L4 GPU`**。
3. 点击 **▷ 全部运行**，等待输出 `SERVER_URL` 和 `API_KEY`。

### 3. 连接并生成视频

1. 在本地打开的 **Happy Video Studio** 页面，点击右上角 **「未配置 Colab」**。
2. 粘贴 `SERVER_URL` 和 `API_KEY`，点击 **「保存并连接」**。
3. 输入中文或英文提示词，点击 **「生成视频」**（快捷键 `⌘ / Ctrl + Enter`），等待云端渲染完成即可在页面播放并自动保存到本地 `./videos/`。

> **省算力提示**：全部视频生成完毕后，请到 Colab 点击 **代码执行程序 → 断开连接并删除运行时**，避免空闲消耗计算单元。

## 项目结构

```text
happy/
├── app.py                        # Python 3 零依赖本地服务（网页托管 + Colab 代理 + 本地视频库）
├── start.command                 # macOS 双击启动脚本
├── start.bat                     # Windows 双击启动脚本
├── colab/
│   └── colab_gpu_server.ipynb    # Google Colab 云端 GPU 服务端笔记本
└── web/
    ├── index.html                # 工作台页面结构
    ├── styles.css                # 暗色电影工作室界面样式
    └── app.js                    # 前端交互、任务队列轮询与本地作品库
```
