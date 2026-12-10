# Happy Video Studio

一款**零第三方依赖**的本地 AI 视频与数字人 Web 工作台：前端页面与作品管理运行在你自己的电脑上，底层视频渲染调用 **Google AI 套餐自带的 Colab 云端 GPU（L4 / A100）**。

## 双模式能力

1. **数字人老师（准实时对话）**
   - 提问后由 **Gemini / DeepSeek 等大模型流式回答**，后台自动按句切分并并行发送至 Google Colab（**Edge-TTS + MuseTalk 1.5**）实时合成口型视频。
   - 前端采用 **三层视频双缓冲（Idle 循环 + A/B 预加载槽位）**，实现 **2~4 秒开口、句间零黑屏无缝连播**，支持**实时字幕、语音麦克风提问、随时打断讲话、自定义上传老师视频形象**。
2. **文生视频（Wan2.1）**
   - 浏览器中自由调节画幅、时长、推理步数与提示词，生成完成后自动下载 `.mp4` 到本地 `./videos/` 并入库播放。

## 快速开始

### 1. 下载项目并启动本地页面（零依赖）

```bash
git clone https://github.com/rremixwang/happy.git
cd happy
python3 app.py
```

启动后会自动打开 `http://127.0.0.1:8765`（macOS 可双击 `start.command`，Windows 可双击 `start.bat`）。

### 2. 启动 Google Colab 云端 GPU 服务端

- **数字人老师模式**：将 `colab/colab_avatar_server.ipynb` 上传到 [Google Colab](https://colab.research.google.com/) → 切换运行时为 **`L4 GPU`** → 点击 **▷ 全部运行** → 复制输出的 `AVATAR_SERVER_URL` 和 `AVATAR_API_KEY`。
- **文生视频模式**：将 `colab/colab_gpu_server.ipynb` 上传到 Google Colab → 切换 **`L4 GPU`** → 点击 **▷ 全部运行** → 复制输出的 `SERVER_URL` 和 `API_KEY`。

### 3. 在本地网页填入配置即可使用

1. 点击右上角 **「配置连接」**。
2. 在「数字人老师」标签填入 `AVATAR_SERVER_URL`、`AVATAR_API_KEY` 以及你的大模型 API Key（推荐 [Google AI Studio](https://aistudio.google.com/) 的 Gemini Key，或 DeepSeek / OpenAI 兼容 Key）。
3. 点击 **「保存并连接」**，即可开始与数字人老师准实时对话！

> **省算力提示**：使用完毕后，请到 Colab 点击 **代码执行程序 → 断开连接并删除运行时**，停止消耗计算单元。

## 项目结构

```text
happy/
├── app.py                          # Python 3 零依赖本地服务（网页托管 + SSE 流式切句 + Colab 代理）
├── start.command                   # macOS 一键启动脚本
├── start.bat                       # Windows 一键启动脚本
├── colab/
│   ├── colab_avatar_server.ipynb   # 数字人老师云端 GPU 服务端（Edge-TTS + MuseTalk 1.5）
│   └── colab_gpu_server.ipynb      # 文生视频云端 GPU 服务端（Wan2.1）
└── web/
    ├── index.html                  # 双模式工作台页面
    ├── styles.css                  # 暗色电影工作室界面样式
    └── app.js                      # 双缓冲无缝连播引擎、语音提问与本地作品库
```
