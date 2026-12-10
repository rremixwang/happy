const state = {
  mode: "avatar", // avatar | t2v
  cfgTab: "avatar",
  // T2V state (LTX-2.3 Distilled 24fps)
  width: 832,
  height: 480,
  numFrames: 121,
  steps: 8,
  guidanceScale: 1.0,
  history: [],
  selectedId: null,
  activeJobs: [],
  // Avatar state
  avatarConnected: false,
  t2vConnected: false,
  chatHistory: [], // { role: 'user'|'assistant', content: string }
  clipQueue: [],   // { url, text, total_ms }
  isPlayingClip: false,
  activeSlot: "a",
  abortController: null,
  speechRec: null,
  listening: false,
};

const $ = (id) => document.getElementById(id);
let toastTimer = null;

function showToast(msg) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("is-hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("is-hidden"), 2800);
}

function escapeHtml(str) {
  return String(str)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function formatDuration(sec) {
  const s = Math.max(0, Math.floor(sec));
  return `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
}

function formatTime(ts) {
  const d = new Date(ts * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function updateTopStatus() {
  const dot = $("status-dot");
  const label = $("status-label");
  dot.classList.remove("is-online", "is-offline", "is-error");
  if (state.mode === "avatar") {
    if (state.avatarConnected) {
      dot.classList.add("is-online");
      label.textContent = "数字人 GPU 已连接";
    } else {
      dot.classList.add("is-offline");
      label.textContent = "配置数字人连接";
    }
  } else {
    if (state.t2vConnected) {
      dot.classList.add("is-online");
      label.textContent = "LTX-2 GPU 已连接";
    } else {
      dot.classList.add("is-offline");
      label.textContent = "配置 LTX-2 连接";
    }
  }
}

function switchMode(mode) {
  state.mode = mode;
  $("tab-avatar").classList.toggle("is-active", mode === "avatar");
  $("tab-t2v").classList.toggle("is-active", mode === "t2v");
  $("view-avatar").classList.toggle("is-hidden", mode !== "avatar");
  $("view-t2v").classList.toggle("is-hidden", mode !== "t2v");
  updateTopStatus();
  fetchHardwareInfo(true);
}

function switchConfigTab(tab) {
  state.cfgTab = tab;
  document.querySelectorAll(".modal-tab").forEach((b) => {
    b.classList.toggle("is-active", b.dataset.cfgTab === tab);
  });
  $("cfg-pane-avatar").classList.toggle("is-hidden", tab !== "avatar");
  $("cfg-pane-t2v").classList.toggle("is-hidden", tab !== "t2v");
  $("config-feedback").classList.add("is-hidden");
}

function openConfigModal(tab) {
  switchConfigTab(tab || state.mode);
  $("config-modal").classList.remove("is-hidden");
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

function syncLlmProviderFields() {
  const provider = $("select-llm-provider").value;
  $("field-llm-base").classList.toggle("is-hidden", provider !== "openai");
  const modelInput = $("input-llm-model");
  if (provider === "gemini" && (!modelInput.value || modelInput.value === "deepseek-chat")) {
    modelInput.value = "gemini-2.5-flash";
  } else if (provider === "openai" && (!modelInput.value || modelInput.value.startsWith("gemini"))) {
    modelInput.value = "deepseek-chat";
  }
}

async function loadConfigAndTest() {
  try {
    const res = await fetch("/api/config");
    const cfg = await res.json();

    $("input-server-url").value = cfg.server_url || "";
    $("input-api-key").value = cfg.api_key || "";
    $("input-avatar-url").value = cfg.avatar_server_url || "";
    $("input-avatar-key").value = cfg.avatar_api_key || "";
    $("select-llm-provider").value = cfg.llm_provider || "gemini";
    $("input-llm-model").value = cfg.llm_model || "gemini-2.5-flash";
    $("input-llm-base").value = cfg.llm_base_url || "https://api.deepseek.com/v1";
    $("input-llm-key").value = cfg.llm_api_key || "";
    $("select-tts-voice").value = cfg.tts_voice || "zh-CN-XiaoxiaoNeural";
    $("input-persona").value = cfg.teacher_persona || "";
    syncLlmProviderFields();

    if (cfg.avatar_server_url && cfg.avatar_api_key) {
      const r = await fetch("/api/avatar/test");
      const d = await r.json();
      state.avatarConnected = Boolean(r.ok && d.ok);
      if (state.avatarConnected) {
        loadIdleTeacherVideo();
      }
    }
    if (cfg.server_url && cfg.api_key) {
      const r = await fetch("/api/test-connection");
      const d = await r.json();
      state.t2vConnected = Boolean(r.ok && d.ok);
    }
    updateTopStatus();
  } catch (err) {
    console.error(err);
  }
}

function loadIdleTeacherVideo() {
  const idle = $("avatar-idle");
  idle.src = `/api/avatar/idle?t=${Date.now()}`;
  idle.onloadeddata = () => {
    $("avatar-placeholder").classList.add("is-hidden");
    idle.classList.add("is-visible");
    idle.play().catch(() => {});
  };
}

async function saveAndTestConfig(closeOnSuccess) {
  const payload = {
    server_url: $("input-server-url").value.trim().replace(/^SERVER_URL\s*=\s*["']?|["']$/g, ""),
    api_key: $("input-api-key").value.trim().replace(/^API_KEY\s*=\s*["']?|["']$/g, ""),
    avatar_server_url: $("input-avatar-url").value.trim().replace(/^AVATAR_SERVER_URL\s*=\s*["']?|["']$/g, ""),
    avatar_api_key: $("input-avatar-key").value.trim().replace(/^AVATAR_API_KEY\s*=\s*["']?|["']$/g, ""),
    llm_provider: $("select-llm-provider").value,
    llm_model: $("input-llm-model").value.trim(),
    llm_base_url: $("input-llm-base").value.trim(),
    llm_api_key: $("input-llm-key").value.trim(),
    tts_voice: $("select-tts-voice").value,
    teacher_persona: $("input-persona").value.trim(),
  };

  await fetch("/api/config", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });

  const testUrl = state.cfgTab === "avatar" ? "/api/avatar/test" : "/api/test-connection";
  setConfigFeedback(true, "正在检测云端 GPU 服务连接…");
  try {
    const res = await fetch(testUrl);
    const data = await res.json();
    if (res.ok && data.ok) {
      if (state.cfgTab === "avatar") {
        state.avatarConnected = true;
        loadIdleTeacherVideo();
      } else {
        state.t2vConnected = true;
      }
      updateTopStatus();
      fetchHardwareInfo(true);
      setConfigFeedback(true, data.message || "连接成功！");
      if (closeOnSuccess) {
        setTimeout(() => {
          closeConfigModal();
          showToast("配置已保存并连接成功");
        }, 500);
      }
    } else {
      if (state.cfgTab === "avatar") state.avatarConnected = false;
      else state.t2vConnected = false;
      updateTopStatus();
      setConfigFeedback(false, data.message || "连接失败，请确认 Colab 服务端正在运行");
    }
  } catch (err) {
    setConfigFeedback(false, `网络错误：${err.message}`);
  }
}

/* ==================== 数字人老师：双缓冲无缝连播引擎 ==================== */
function setAvatarBadge(text, cls) {
  const el = $("avatar-state-badge");
  el.textContent = text;
  el.classList.remove("is-speaking", "is-thinking");
  if (cls) el.classList.add(cls);
}

function playNextClip() {
  if (state.isPlayingClip) return;
  const next = state.clipQueue.shift();
  if (!next) {
    // 队列播完，平滑切回待机循环
    $("avatar-slot-a").classList.remove("is-visible");
    $("avatar-slot-b").classList.remove("is-visible");
    $("avatar-idle").classList.add("is-visible");
    $("avatar-subtitle").classList.add("is-hidden");
    setAvatarBadge("待机中", "");
    $("chat-queue-meta").textContent = "空闲";
    $("btn-avatar-stop").disabled = true;
    return;
  }

  state.isPlayingClip = true;
  $("btn-avatar-stop").disabled = false;
  $("avatar-placeholder").classList.add("is-hidden");

  const slotId = state.activeSlot === "a" ? "avatar-slot-a" : "avatar-slot-b";
  const otherId = state.activeSlot === "a" ? "avatar-slot-b" : "avatar-slot-a";
  const player = $(slotId);
  const other = $(otherId);
  state.activeSlot = state.activeSlot === "a" ? "b" : "a";

  player.src = next.url;
  player.currentTime = 0;

  // 预加载下一段到备用槽位
  if (state.clipQueue.length > 0) {
    other.src = state.clipQueue[0].url;
    other.preload = "auto";
    other.load();
  }

  setAvatarBadge("讲解中", "is-speaking");
  $("chat-queue-meta").textContent = `待播片段 ${state.clipQueue.length}`;
  $("avatar-subtitle").textContent = next.text;
  $("avatar-subtitle").classList.remove("is-hidden");

  player.onended = () => {
    state.isPlayingClip = false;
    playNextClip();
  };

  player.onerror = () => {
    state.isPlayingClip = false;
    playNextClip();
  };

  player.onplaying = () => {
    player.classList.add("is-visible");
    other.classList.remove("is-visible");
    $("avatar-idle").classList.remove("is-visible");
  };

  player.play().catch((err) => {
    console.warn("Autoplay blocked:", err);
    showToast("浏览器限制了自动播放，请点击一下页面");
    state.isPlayingClip = false;
  });
}

async function interruptAvatar() {
  if (state.abortController) {
    state.abortController.abort();
    state.abortController = null;
  }
  state.clipQueue = [];
  state.isPlayingClip = false;

  ["avatar-slot-a", "avatar-slot-b"].forEach((id) => {
    const v = $(id);
    v.pause();
    v.removeAttribute("src");
    v.classList.remove("is-visible");
  });
  $("avatar-idle").classList.add("is-visible");
  $("avatar-subtitle").classList.add("is-hidden");
  setAvatarBadge("待机中", "");
  $("chat-queue-meta").textContent = "已打断";
  $("btn-avatar-stop").disabled = true;

  try {
    await fetch("/api/avatar/cancel", { method: "POST" });
  } catch {}
}

function appendChatBubble(role, text) {
  const box = $("chat-messages");
  const welcome = box.querySelector(".chat-welcome");
  if (welcome) welcome.remove();

  const div = document.createElement("div");
  div.className = `msg-bubble ${role === "user" ? "is-user" : "is-assistant"}`;
  div.textContent = text;
  box.appendChild(div);
  box.scrollTop = box.scrollHeight;
  return div;
}

async function askDigitalTeacher(rawQuestion) {
  const question = (rawQuestion ?? $("avatar-question-input").value).trim();
  if (!question) return;

  await interruptAvatar();
  $("avatar-question-input").value = "";
  appendChatBubble("user", question);
  const assistantBubble = appendChatBubble("assistant", "思考中…");
  let assistantText = "";
  let firstClipLogged = false;

  setAvatarBadge("思考并合成首句…", "is-thinking");
  $("chat-queue-meta").textContent = "生成中…";
  $("btn-avatar-stop").disabled = false;
  $("avatar-latency-badge").classList.add("is-hidden");

  const controller = new AbortController();
  state.abortController = controller;

  try {
    const res = await fetch("/api/avatar/ask", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        question,
        history: state.chatHistory.slice(-8),
      }),
      signal: controller.signal,
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `HTTP ${res.status}`);
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const parts = buffer.split("\n\n");
      buffer = parts.pop() || "";

      for (const block of parts) {
        let evName = "message";
        let dataLine = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("event:")) evName = line.slice(6).trim();
          else if (line.startsWith("data:")) dataLine += line.slice(5).trim();
        }
        if (!dataLine) continue;
        const payload = JSON.parse(dataLine);

        if (evName === "token") {
          assistantText += payload.text || "";
          assistantBubble.textContent = assistantText;
          $("chat-messages").scrollTop = $("chat-messages").scrollHeight;
        } else if (evName === "clip_ready") {
          if (!firstClipLogged) {
            firstClipLogged = true;
            const sec = (payload.total_ms / 1000).toFixed(1);
            $("avatar-latency-badge").textContent = `首句延迟 ${sec}s`;
            $("avatar-latency-badge").classList.remove("is-hidden");
          }
          state.clipQueue.push(payload);
          playNextClip();
        } else if (evName === "error") {
          showToast(payload.message || "生成异常");
          if (!assistantText) assistantBubble.textContent = payload.message || "生成失败";
          if (String(payload.message || "").includes("API Key") || String(payload.message || "").includes("SERVER_URL")) {
            openConfigModal("avatar");
          }
        } else if (evName === "llm_done") {
          if (payload.full_text) {
            state.chatHistory.push({ role: "user", content: question });
            state.chatHistory.push({ role: "assistant", content: payload.full_text });
          }
        }
      }
    }
  } catch (err) {
    if (err.name !== "AbortError") {
      assistantBubble.textContent = `提问失败：${err.message}`;
      setAvatarBadge("待机中", "");
      showToast(err.message);
    }
  }
}

function toggleMicrophone() {
  const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRec) {
    showToast("当前浏览器不支持语音识别，建议使用 Chrome");
    return;
  }
  if (state.listening && state.speechRec) {
    state.speechRec.stop();
    return;
  }

  const rec = new SpeechRec();
  rec.lang = "zh-CN";
  rec.interimResults = true;
  rec.continuous = false;
  state.speechRec = rec;
  state.listening = true;
  $("btn-mic").classList.add("is-listening");
  showToast("请开始说话提问…");

  let finalTranscript = "";
  rec.onresult = (e) => {
    let interim = "";
    for (let i = e.resultIndex; i < e.results.length; i++) {
      if (e.results[i].isFinal) finalTranscript += e.results[i][0].transcript;
      else interim += e.results[i][0].transcript;
    }
    $("avatar-question-input").value = finalTranscript || interim;
  };
  rec.onend = () => {
    state.listening = false;
    $("btn-mic").classList.remove("is-listening");
    const q = $("avatar-question-input").value.trim();
    if (q) askDigitalTeacher(q);
  };
  rec.onerror = () => {
    state.listening = false;
    $("btn-mic").classList.remove("is-listening");
  };
  rec.start();
}

async function uploadTeacherVideo(file) {
  if (!file) return;
  $("upload-teacher-label").textContent = "正在上传并烘培形象…";
  showToast("正在上传老师视频并提取面部特征（约 20~40 秒）…");
  try {
    const res = await fetch("/api/avatar/upload", {
      method: "POST",
      headers: { "Content-Type": file.type || "video/mp4" },
      body: file,
    });
    const data = await res.json();
    if (res.ok && data.ok) {
      loadIdleTeacherVideo();
      showToast(`老师形象已更新（引擎：${data.engine || "MuseTalk"}）`);
    } else {
      showToast(data.error || "上传失败");
    }
  } catch (err) {
    showToast(`上传失败：${err.message}`);
  } finally {
    $("upload-teacher-label").textContent = "更换老师形象 (.mp4)";
    $("input-teacher-file").value = "";
  }
}

/* ==================== 文生视频（Wan2.1） ==================== */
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
  } catch {}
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
    $("loading-status-text").textContent =
      activeJob.status === "queued" ? "任务排队中，等待云端 GPU 空闲…" : "Google Colab GPU 正在渲染视频…";
    $("loading-prompt").textContent = activeJob.prompt;
    $("loading-timer").textContent = formatDuration((Date.now() - activeJob.startedAt) / 1000);
    return;
  }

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
      return `<li class="queue-item"><span class="queue-item-prompt">${escapeHtml(job.prompt)}</span><span class="queue-item-state">${job.status === "queued" ? "排队" : "渲染"} · ${elapsed}</span></li>`;
    })
    .join("");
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
      const secs = Math.round((item.num_frames || 121) / 24);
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
        </article>`;
    })
    .join("");

  grid.querySelectorAll(".lib-card").forEach((card) => {
    card.addEventListener("click", () => {
      state.selectedId = card.dataset.id;
      renderStage();
      renderLibrary();
    });
  });
}

async function submitGeneration() {
  const prompt = $("prompt-input").value.trim();
  if (!prompt) {
    showToast("请先输入视频提示词");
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
      if (res.status === 400) openConfigModal("t2v");
      showToast(data.error || "提交失败");
      return;
    }
    const job = { jobId: data.job_id, prompt, status: "queued", startedAt: Date.now() };
    state.activeJobs.push(job);
    state.t2vConnected = true;
    updateTopStatus();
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

/* ==================== 事件绑定 ==================== */
function bindEvents() {
  $("tab-avatar").addEventListener("click", () => switchMode("avatar"));
  $("tab-t2v").addEventListener("click", () => switchMode("t2v"));

  $("btn-open-config").addEventListener("click", () => openConfigModal(state.mode));
  $("btn-avatar-setup").addEventListener("click", () => openConfigModal("avatar"));
  $("btn-empty-config").addEventListener("click", () => openConfigModal("t2v"));
  $("btn-close-modal").addEventListener("click", closeConfigModal);
  $("config-modal").addEventListener("click", (e) => {
    if (e.target === $("config-modal")) closeConfigModal();
  });

  document.querySelectorAll(".modal-tab").forEach((b) => {
    b.addEventListener("click", () => switchConfigTab(b.dataset.cfgTab));
  });
  $("select-llm-provider").addEventListener("change", syncLlmProviderFields);

  // 自动识别粘贴的两行 Colab 输出
  const attachAutoParse = (urlId, keyId) => {
    $(urlId).addEventListener("paste", (e) => {
      const text = e.clipboardData?.getData("text") || "";
      if (text.includes("API_KEY")) {
        e.preventDefault();
        const um = text.match(/https:\/\/[a-zA-Z0-9.-]+\.trycloudflare\.com/);
        const km = text.match(/API_KEY\s*=\s*["']([^"']+)["']/);
        if (um) $(urlId).value = um[0];
        if (km) $(keyId).value = km[1];
      }
    });
  };
  attachAutoParse("input-avatar-url", "input-avatar-key");
  attachAutoParse("input-server-url", "input-api-key");

  $("btn-test-conn").addEventListener("click", () => saveAndTestConfig(false));
  $("btn-save-config").addEventListener("click", () => saveAndTestConfig(true));

  // 数字人事件
  $("btn-avatar-send").addEventListener("click", () => askDigitalTeacher());
  $("avatar-question-input").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      askDigitalTeacher();
    }
  });
  document.querySelectorAll(".avatar-quick").forEach((chip) => {
    chip.addEventListener("click", () => askDigitalTeacher(chip.dataset.q));
  });
  $("btn-mic").addEventListener("click", toggleMicrophone);
  $("btn-avatar-stop").addEventListener("click", interruptAvatar);
  $("btn-avatar-clear").addEventListener("click", () => {
    interruptAvatar();
    state.chatHistory = [];
    $("chat-messages").innerHTML =
      '<div class="chat-welcome"><p>对话已清空，随时向数字人老师提出新问题。</p></div>';
  });
  $("input-teacher-file").addEventListener("change", (e) => {
    uploadTeacherVideo(e.target.files?.[0]);
  });

  // T2V 事件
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
  document.querySelectorAll(".t2v-preset").forEach((chip) => {
    chip.addEventListener("click", () => {
      promptInput.value = chip.dataset.prompt;
      $("prompt-count").textContent = `${promptInput.value.length} 字`;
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
  $("btn-copy-prompt").addEventListener("click", async () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item) return;
    await navigator.clipboard.writeText(item.prompt).catch(() => {});
    showToast("提示词已复制");
  });
  $("btn-reuse").addEventListener("click", () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item) return;
    $("prompt-input").value = item.prompt || "";
    $("prompt-count").textContent = `${$("prompt-input").value.length} 字`;
    showToast("已回填参数");
  });
  $("btn-delete").addEventListener("click", async () => {
    const item = state.history.find((x) => x.id === state.selectedId);
    if (!item || !confirm("确定要删除这条本地视频文件吗？")) return;
    const res = await fetch(`/api/history/${encodeURIComponent(item.id)}`, { method: "DELETE" });
    if (res.ok) {
      state.history = state.history.filter((x) => x.id !== item.id);
      state.selectedId = state.history[0]?.id || null;
      renderLibrary();
      renderStage();
      showToast("已删除本地视频");
    }
  });

  // 同步本地与云端视频
  $("btn-sync-colab").addEventListener("click", async () => {
    const btn = $("btn-sync-colab");
    btn.disabled = true;
    btn.textContent = "同步中…";
    try {
      const res = await fetch("/api/sync-colab", { method: "POST" });
      const data = await res.json();
      await loadHistory();
      if (res.ok && data.ok) {
        showToast(data.synced > 0 ? `已从云端同步 ${data.synced} 条视频` : "已是最新，已扫描本地目录");
      } else {
        showToast(data.error || "已重新扫描本地 ./videos/ 目录");
      }
    } catch {
      await loadHistory();
      showToast("已重新扫描本地 ./videos/ 目录");
    } finally {
      btn.disabled = false;
      btn.textContent = "同步视频";
    }
  });

  // 云端硬件详情弹窗
  $("btn-open-hw").addEventListener("click", openHardwareModal);
  $("btn-close-hw").addEventListener("click", closeHardwareModal);
  $("btn-hw-done").addEventListener("click", closeHardwareModal);
  $("btn-hw-refresh").addEventListener("click", () => fetchHardwareInfo(false));
  $("hw-modal").addEventListener("click", (e) => {
    if (e.target === $("hw-modal")) closeHardwareModal();
  });

  setInterval(() => {
    if (state.activeJobs.length > 0) {
      renderQueue();
      if (!$("stage-loading").classList.contains("is-hidden")) {
        $("loading-timer").textContent = formatDuration((Date.now() - state.activeJobs[0].startedAt) / 1000);
      }
    }
  }, 1000);
}

let hwPollTimer = null;

function formatUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h > 0 ? `${h}小时 ${m}分 ${r}秒` : `${m}分 ${r}秒`;
}

async function fetchHardwareInfo(silent = false) {
  const target = state.mode;
  const errEl = $("hw-error");
  const contentEl = $("hw-content");
  try {
    const res = await fetch(`/api/system-info?target=${encodeURIComponent(target)}`);
    const data = await res.json();
    if (!res.ok || !data.ok) {
      if (!silent) {
        errEl.textContent = data.error || "无法获取云端硬件信息";
        errEl.classList.remove("is-hidden");
        contentEl.classList.add("is-hidden");
      }
      $("hw-btn-label").textContent = "云端硬件";
      return;
    }

    const info = data.info;
    const gpu = info.gpu || {};
    const ram = info.ram || {};
    const disk = info.disk || {};
    const cpu = info.cpu || {};
    const rt = info.runtime || {};

    // 更新顶栏简明胶囊（例如 NVIDIA L4 · 6.2/22.5G）
    const shortGpu = (gpu.name || "GPU").replace(/^NVIDIA\s+/i, "").replace(/\s+PCIE$/i, "");
    $("hw-btn-label").textContent = gpu.available
      ? `${shortGpu} · ${gpu.vram_used_gb}/${gpu.vram_total_gb}G`
      : "CPU 运行时";

    errEl.classList.add("is-hidden");
    contentEl.classList.remove("is-hidden");

    $("hw-gpu-name").textContent = gpu.name || "未检测到 GPU";
    $("hw-gpu-temp").textContent = `温度 ${gpu.temp_c ?? "-"}°C`;
    $("hw-gpu-util").textContent = `利用率 ${gpu.util_pct ?? "-"}%`;
    $("hw-ping").textContent = `延迟 ${info.ping_ms ?? "-"}ms`;

    const pct = (u, t) => (t > 0 ? Math.min(100, Math.round((u / t) * 100)) : 0);

    const vramPct = pct(gpu.vram_used_gb, gpu.vram_total_gb);
    $("hw-vram-text").textContent = `${gpu.vram_used_gb} / ${gpu.vram_total_gb} GB (${vramPct}%)`;
    $("hw-vram-bar").style.width = `${vramPct}%`;

    const ramPct = pct(ram.used_gb, ram.total_gb);
    $("hw-ram-text").textContent = `${ram.used_gb} / ${ram.total_gb} GB (${ramPct}%)`;
    $("hw-ram-bar").style.width = `${ramPct}%`;

    const diskPct = pct(disk.used_gb, disk.total_gb);
    $("hw-disk-text").textContent = `${disk.used_gb} / ${disk.total_gb} GB (${diskPct}%)`;
    $("hw-disk-bar").style.width = `${diskPct}%`;

    $("hw-cpu").textContent = `${cpu.model || "-"} (${cpu.cores || "-"} 核)`;
    $("hw-model").textContent = rt.model || "-";
    $("hw-cuda").textContent = `CUDA ${gpu.cuda || "-"} · Driver ${gpu.driver || "-"}`;
    $("hw-py").textContent = `Python ${rt.python || "-"} · PyTorch ${rt.torch || "-"}`;
    $("hw-os").textContent = `${rt.os || "-"} (${rt.hostname || "-"})`;
    $("hw-uptime").textContent = formatUptime(rt.uptime_sec);
  } catch (err) {
    if (!silent) {
      errEl.textContent = `获取失败：${err.message}`;
      errEl.classList.remove("is-hidden");
      contentEl.classList.add("is-hidden");
    }
  }
}

function openHardwareModal() {
  $("hw-modal").classList.remove("is-hidden");
  fetchHardwareInfo(false);
  clearInterval(hwPollTimer);
  hwPollTimer = setInterval(() => fetchHardwareInfo(false), 5000);
}

function closeHardwareModal() {
  $("hw-modal").classList.add("is-hidden");
  clearInterval(hwPollTimer);
  hwPollTimer = null;
}

window.addEventListener("DOMContentLoaded", () => {
  bindEvents();
  loadConfigAndTest().then(() => fetchHardwareInfo(true));
  loadHistory();
});
