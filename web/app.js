const state = {
  width: 832,
  height: 480,
  numFrames: 81,
  steps: 30,
  guidanceScale: 5.0,
  history: [],
  selectedId: null,
  activeJobs: [], // { jobId, prompt, status, startedAt }
  connected: false,
};

const $ = (id) => document.getElementById(id);

let toastTimer = null;
let uiTicker = null;

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("is-hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("is-hidden"), 2800);
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(s / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function formatTime(ts) {
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function setConnectionStatus(mode, text) {
  const dot = $("status-dot");
  const label = $("status-label");
  dot.classList.remove("is-online", "is-offline", "is-error");
  dot.classList.add(mode === "online" ? "is-online" : mode === "error" ? "is-error" : "is-offline");
  label.textContent = text;
  state.connected = mode === "online";
}

function openConfigModal() {
  $("config-feedback").classList.add("is-hidden");
  $("config-modal").classList.remove("is-hidden");
  $("input-server-url").focus();
}

function closeConfigModal() {
  $("config-modal").classList.add("is-hidden");
}

function setConfigFeedback(ok, msg) {
  const fb = $("config-feedback");
  fb.textContent = msg;
  fb.classList.remove("is-hidden", "is-ok", "is-err");
  fb.classList.add(ok ? "is-ok" : "is-err");
}

// 支持直接粘贴 Colab 打印的两行文本，自动拆出 SERVER_URL 与 API_KEY
function tryAutoParsePaste(rawText) {
  const urlMatch = rawText.match(/https:\/\/[a-zA-Z0-9.-]+\.trycloudflare\.com/);
  const keyMatch = rawText.match(/API_KEY\s*=\s*["']([^"']+)["']/);
  if (urlMatch) $("input-server-url").value = urlMatch[0];
  if (keyMatch) $("input-api-key").value = keyMatch[1];
  return Boolean(urlMatch || keyMatch);
}

async function fetchConfigAndTest() {
  try {
    const res = await fetch("/api/config");
    const cfg = await res.json();
    $("input-server-url").value = cfg.server_url || "";
    $("input-api-key").value = cfg.api_key || "";
    if (!cfg.server_url || !cfg.api_key) {
      setConnectionStatus("offline", "未配置 Colab");
      return;
    }
    setConnectionStatus("offline", "正在检测连接…");
    const testRes = await fetch("/api/test-connection");
    const testData = await testRes.json();
    if (testRes.ok && testData.ok) {
      setConnectionStatus("online", "Colab GPU 已连接");
    } else {
      setConnectionStatus("error", "Colab 未响应");
    }
  } catch {
    setConnectionStatus("error", "连接检测失败");
  }
}

async function saveConfig(closeOnSuccess) {
  const server_url = $("input-server-url").value.trim().replace(/^SERVER_URL\s*=\s*["']?|["']$/g, "");
  const api_key = $("input-api-key").value.trim().replace(/^API_KEY\s*=\s*["']?|["']$/g, "");

  if (!server_url || !api_key) {
    setConfigFeedback(false, "请同时填写 SERVER_URL 和 API_KEY");
    return;
  }

  $("input-server-url").value = server_url;
  $("input-api-key").value = api_key;

  await fetch("/api/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ server_url, api_key }),
  });

  setConfigFeedback(true, "正在测试与 Google Colab 的连接…");
  try {
    const res = await fetch("/api/test-connection");
    const data = await res.json();
    if (res.ok && data.ok) {
      setConnectionStatus("online", "Colab GPU 已连接");
      setConfigFeedback(true, data.message || "连接成功！");
      if (closeOnSuccess) {
        setTimeout(() => {
          closeConfigModal();
          showToast("已连接到 Google Colab GPU");
        }, 550);
      }
    } else {
      setConnectionStatus("error", "Colab 连接异常");
      setConfigFeedback(false, data.message || "连接失败，请确认 Colab 第 3 格仍在运行");
    }
  } catch (err) {
    setConnectionStatus("error", "连接失败");
    setConfigFeedback(false, `网络错误：${err.message}`);
  }
}

async function loadHistory() {
  try {
    const res = await fetch("/api/history");
    const data = await res.json();
    state.history = data.items || [];
    if (!state.selectedId && state.history.length > 0 && state.activeJobs.length === 0) {
      state.selectedId = state.history[0].id;
    }
    renderLibrary();
    renderStage();
  } catch (err) {
    console.error("Failed to load history:", err);
  }
}

function renderStage() {
  const emptyEl = $("stage-empty");
  const loadingEl = $("stage-loading");
  const videoEl = $("stage-video");
  const barEl = $("stage-bar");

  const activeJob = state.activeJobs[0];
  const selected = state.history.find((x) => x.id === state.selectedId);

  if (selected && !activeJob) {
    emptyEl.classList.add("is-hidden");
    loadingEl.classList.add("is-hidden");
    videoEl.classList.remove("is-hidden");
    barEl.classList.remove("is-hidden");

    if (videoEl.getAttribute("data-src") !== selected.url) {
      videoEl.src = selected.url;
      videoEl.setAttribute("data-src", selected.url);
    }
    $("stage-prompt").textContent = selected.prompt || "(无提示词)";
    $("stage-specs").textContent =
      `${selected.width}×${selected.height} · ${selected.num_frames} 帧 · ${selected.num_inference_steps} 步` +
      (selected.elapsed ? ` · 耗时 ${selected.elapsed}s` : "");
    $("btn-download").href = `${selected.url}?download=1`;
    $("btn-download").setAttribute("download", selected.filename);
    return;
  }

  if (activeJob) {
    emptyEl.classList.add("is-hidden");
    videoEl.classList.add("is-hidden");
    barEl.classList.add("is-hidden");
    loadingEl.classList.remove("is-hidden");

    const statusMap = {
      queued: "任务排队中，等待云端 GPU 空闲…",
      running: "Google Colab GPU 正在渲染视频…",
      downloading: "渲染完成，正在下载到本地硬盘…",
    };
    $("loading-status-text").textContent = statusMap[activeJob.status] || "云端处理中…";
    $("loading-prompt").textContent = activeJob.prompt;
    $("loading-timer").textContent = formatDuration((Date.now() - activeJob.startedAt) / 1000);
    return;
  }

  // 空状态
  videoEl.classList.add("is-hidden");
  loadingEl.classList.add("is-hidden");
  barEl.classList.add("is-hidden");
  emptyEl.classList.remove("is-hidden");
}

function renderQueue() {
  const panel = $("queue-panel");
  const list = $("queue-list");
  $("queue-count").textContent = String(state.activeJobs.length);

  if (state.activeJobs.length === 0) {
    panel.classList.add("is-hidden");
    list.innerHTML = "";
    return;
  }

  panel.classList.remove("is-hidden");
  list.innerHTML = state.activeJobs
    .map((job) => {
      const elapsed = formatDuration((Date.now() - job.startedAt) / 1000);
      const label = job.status === "queued" ? "排队中" : "渲染中";
      return `
        <li class="queue-item">
          <span class="queue-item-prompt" title="${escapeHtml(job.prompt)}">${escapeHtml(job.prompt)}</span>
          <span class="queue-item-state">${label} · ${elapsed}</span>
        </li>
      `;
    })
    .join("");
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function renderLibrary() {
  const grid = $("library-grid");
  const empty = $("library-empty");
  $("library-count").textContent = `${state.history.length} 条视频`;

  if (state.history.length === 0) {
    grid.innerHTML = "";
    empty.classList.remove("is-hidden");
    return;
  }

  empty.classList.add("is-hidden");
  grid.innerHTML = state.history
    .map((item) => {
      const isSelected = item.id === state.selectedId && state.activeJobs.length === 0;
      const secs = Math.round((item.num_frames || 81) / 16);
      return `
        <article class="lib-card ${isSelected ? "is-selected" : ""}" data-id="${escapeHtml(item.id)}">
          <div class="lib-thumb">
            <video src="${escapeHtml(item.url)}#t=0.1" muted preload="metadata"></video>
            <span class="lib-badge">${secs}s · ${item.width}×${item.height}</span>
          </div>
          <div class="lib-body">
            <p class="lib-prompt">${escapeHtml(item.prompt || "未命名视频")}</p>
            <span class="lib-time">${formatTime(item.created_at)}</span>
          </div>
        </article>
      `;
    })
    .join("");

  grid.querySelectorAll(".lib-card").forEach((card) => {
    card.addEventListener("click", () => {
      state.selectedId = card.dataset.id;
      if (state.activeJobs.length > 0) {
        // 如果正在渲染，允许用户点击查看历史视频
        const selected = state.history.find((x) => x.id === state.selectedId);
        if (selected) {
          $("stage-empty").classList.add("is-hidden");
          $("stage-loading").classList.add("is-hidden");
          $("stage-video").classList.remove("is-hidden");
          $("stage-bar").classList.remove("is-hidden");
          $("stage-video").src = selected.url;
          $("stage-video").setAttribute("data-src", selected.url);
          $("stage-prompt").textContent = selected.prompt;
          $("stage-specs").textContent = `${selected.width}×${selected.height} · ${selected.num_frames} 帧 · ${selected.num_inference_steps} 步`;
          $("btn-download").href = `${selected.url}?download=1`;
          $("btn-download").setAttribute("download", selected.filename);
        }
      } else {
        renderStage();
      }
      renderLibrary();
    });
  });
}

async function submitGeneration() {
  const prompt = $("prompt-input").value.trim();
  if (!prompt) {
    showToast("请先输入视频提示词");
    $("prompt-input").focus();
    return;
  }

  const btn = $("btn-generate");
  btn.disabled = true;
  $("btn-generate-text").textContent = "正在提交…";

  try {
    const res = await fetch("/api/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        prompt,
        negative_prompt: $("negative-input").value.trim(),
        width: state.width,
        height: state.height,
        num_frames: state.numFrames,
        num_inference_steps: state.steps,
        guidance_scale: state.guidanceScale,
      }),
    });

    const data = await res.json();
    if (!res.ok) {
      if (res.status === 400 && String(data.error || "").includes("SERVER_URL")) {
        openConfigModal();
      }
      showToast(data.error || "提交失败");
      return;
    }

    const job = {
      jobId: data.job_id,
      prompt,
      status: "queued",
      startedAt: Date.now(),
    };
    state.activeJobs.push(job);
    setConnectionStatus("online", "Colab GPU 已连接");
    renderQueue();
    renderStage();
    startPolling(job);
    showToast("已发送到 Google Colab 云端 GPU");
  } catch (err) {
    showToast(`提交失败：${err.message}`);
  } finally {
    btn.disabled = false;
    $("btn-generate-text").textContent = "生成视频";
  }
}

function startPolling(job) {
  const poll = async () => {
    try {
      const res = await fetch(`/api/status/${encodeURIComponent(job.jobId)}`);
      const data = await res.json();

      if (data.status === "done" && data.item) {
        state.activeJobs = state.activeJobs.filter((j) => j.jobId !== job.jobId);
        state.history = [data.item, ...state.history.filter((x) => x.id !== data.item.id)];
        state.selectedId = data.item.id;
        renderQueue();
        renderLibrary();
        renderStage();
        showToast("视频已生成并保存到本地 ./videos/");
        return;
      }

      if (data.status === "error") {
        state.activeJobs = state.activeJobs.filter((j) => j.jobId !== job.jobId);
        renderQueue();
        renderStage();
        showToast(`生成失败：${data.error || "请查看 Colab 日志"}`);
        return;
      }

      job.status = data.status || "running";
      renderQueue();
      renderStage();
      setTimeout(poll, 4000);
    } catch {
      setTimeout(poll, 5000);
    }
  };
  setTimeout(poll, 3500);
}

function bindEvents() {
  const promptInput = $("prompt-input");
  promptInput.addEventListener("input", () => {
    $("prompt-count").textContent = `${promptInput.value.trim().length} 字`;
  });

  promptInput.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      submitGeneration();
    }
  });

  document.querySelectorAll(".preset-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      promptInput.value = chip.dataset.prompt;
      $("prompt-count").textContent = `${promptInput.value.length} 字`;
      promptInput.focus();
    });
  });

  $("aspect-group").querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("aspect-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.width = Number(btn.dataset.width);
      state.height = Number(btn.dataset.height);
    });
  });

  $("frames-group").querySelectorAll(".seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      $("frames-group").querySelectorAll(".seg-btn").forEach((b) => b.classList.remove("is-active"));
      btn.classList.add("is-active");
      state.numFrames = Number(btn.dataset.frames);
    });
  });

  $("steps-range").addEventListener("input", (e) => {
    state.steps = Number(e.target.value);
    $("steps-val").textContent = String(state.steps);
  });

  $("cfg-range").addEventListener("input", (e) => {
    state.guidanceScale = Number(e.target.value);
    $("cfg-val").textContent = state.guidanceScale.toFixed(1);
  });

  $("btn-generate").addEventListener("click", submitGeneration);
  $("btn-open-config").addEventListener("click", openConfigModal);
  $("btn-empty-config").addEventListener("click", openConfigModal);
  $("btn-close-modal").addEventListener("click", closeConfigModal);

  $("config-modal").addEventListener("click", (e) => {
    if (e.target === $("config-modal")) closeConfigModal();
  });

  $("input-server-url").addEventListener("paste", (e) => {
    const text = e.clipboardData?.getData("text") || "";
    if (text.includes("API_KEY")) {
      e.preventDefault();
      tryAutoParsePaste(text);
    }
  });

  $("btn-test-conn").addEventListener("click", () => saveConfig(false));
  $("btn-save-config").addEventListener("click", () => saveConfig(true));

  $("btn-copy-prompt").addEventListener("click", async () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item) return;
    try {
      await navigator.clipboard.writeText(item.prompt);
      showToast("提示词已复制");
    } catch {
      showToast("复制失败，请手动选中复制");
    }
  });

  $("btn-reuse").addEventListener("click", () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item) return;
    $("prompt-input").value = item.prompt || "";
    $("prompt-count").textContent = `${$("prompt-input").value.length} 字`;
    if (item.negative_prompt) $("negative-input").value = item.negative_prompt;
    state.steps = item.num_inference_steps || 30;
    $("steps-range").value = String(state.steps);
    $("steps-val").textContent = String(state.steps);
    state.guidanceScale = item.guidance_scale || 5.0;
    $("cfg-range").value = String(state.guidanceScale);
    $("cfg-val").textContent = state.guidanceScale.toFixed(1);
    showToast("已将参数回填到左侧面板");
  });

  $("btn-delete").addEventListener("click", async () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item) return;
    if (!confirm("确定要删除这条本地视频文件吗？")) return;
    const res = await fetch(`/api/history/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    if (res.ok) {
      state.history = state.history.filter((x) => x.id !== item.id);
      state.selectedId = state.history[0]?.id || null;
      renderLibrary();
      renderStage();
      showToast("已删除本地视频");
    }
  });

  // 每秒刷新计时器
  uiTicker = setInterval(() => {
    if (state.activeJobs.length > 0) {
      renderQueue();
      const active = state.activeJobs[0];
      if (active && !$("stage-loading").classList.contains("is-hidden")) {
        $("loading-timer").textContent = formatDuration((Date.now() - active.startedAt) / 1000);
      }
    }
  }, 1000);
}

window.addEventListener("DOMContentLoaded", () => {
  bindEvents();
  fetchConfigAndTest();
  loadHistory();
});
