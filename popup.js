const Core = globalThis.PaperDockCore;
const FolderStore = globalThis.PaperDockFolderStore;
const MAX_ITEMS = 5;
const activeStatuses = new Set(["resolving", "checking", "downloading"]);
let currentTab = null;
let latestState = null;
let latestHistory = [];
let latestPrefs = {
  saveAs: false,
  closeSourceTabs: true,
  filenameTemplate: "title",
  storageMode: "browser",
  folderName: ""
};
let selectedFolderHandle = null;
let latestFolderStatus = { exists: false, name: "", permission: "missing" };
let activeView = "download";

const elements = {
  input: document.querySelector("#paper-input"),
  itemCount: document.querySelector("#item-count"),
  inputHelp: document.querySelector("#input-help"),
  saveAs: document.querySelector("#save-as"),
  closeTabs: document.querySelector("#close-tabs"),
  filenameTemplate: document.querySelector("#filename-template"),
  saveAsRow: document.querySelector("#save-as-row"),
  storageRow: document.querySelector("#storage-row"),
  storageModeBadge: document.querySelector("#storage-mode-badge"),
  folderName: document.querySelector("#folder-name"),
  folderDetail: document.querySelector("#folder-detail"),
  chooseFolderButton: document.querySelector("#choose-folder-button"),
  browserFolderButton: document.querySelector("#browser-folder-button"),
  startButton: document.querySelector("#start-button"),
  stopButton: document.querySelector("#stop-button"),
  currentPageButton: document.querySelector("#current-page-button"),
  currentPageLabel: document.querySelector("#current-page-label"),
  formError: document.querySelector("#form-error"),
  queueList: document.querySelector("#queue-list"),
  emptyState: document.querySelector("#empty-state"),
  batchSummary: document.querySelector("#batch-summary"),
  retryGuide: document.querySelector("#retry-guide"),
  retryAllButton: document.querySelector("#retry-all-button"),
  retryAllCount: document.querySelector("#retry-all-count"),
  batchStats: document.querySelector("#batch-stats"),
  networkStamp: document.querySelector("#network-stamp"),
  accessTitle: document.querySelector("#access-title"),
  accessDetail: document.querySelector("#access-detail"),
  historyPanel: document.querySelector("#history-panel"),
  historyCount: document.querySelector("#history-count"),
  historyList: document.querySelector("#history-list"),
  historyEmpty: document.querySelector("#history-empty"),
  clearHistoryButton: document.querySelector("#clear-history-button")
};
elements.viewTabs = Array.from(document.querySelectorAll("[data-view]"));
elements.viewPanels = Array.from(document.querySelectorAll("[data-view-panel]"));
elements.queueNavCount = document.querySelector("#queue-nav-count");
elements.historyNavCount = document.querySelector("#history-nav-count");

initialize();

async function initialize() {
  bindEvents();
  const stored = await chrome.storage.local.get([
    "paperDockPrefs",
    "paperDockDraft",
    "paperDockActiveView"
  ]);
  const prefs = stored.paperDockPrefs || {};
  latestPrefs = { ...latestPrefs, ...prefs };
  elements.saveAs.checked = Boolean(prefs.saveAs);
  elements.closeTabs.checked = prefs.closeSourceTabs !== false;
  elements.filenameTemplate.value = prefs.filenameTemplate || "title";
  elements.input.value = stored.paperDockDraft || "";
  updateCounter();

  const response = await sendMessage({ type: "GET_STATE" });
  if (response?.prefs) {
    latestPrefs = { ...latestPrefs, ...response.prefs };
    elements.saveAs.checked = Boolean(response.prefs.saveAs);
    elements.closeTabs.checked = response.prefs.closeSourceTabs !== false;
    elements.filenameTemplate.value = response.prefs.filenameTemplate || "title";
  }
  selectedFolderHandle = await FolderStore.getDirectoryHandle().catch(() => null);
  latestFolderStatus = response?.folder || {
    exists: Boolean(selectedFolderHandle),
    name: selectedFolderHandle?.name || "",
    permission: "unknown"
  };
  renderFolder(latestFolderStatus, latestPrefs);
  if (response?.access) renderAccess(response.access);
  if (response?.history) renderHistory(response.history);
  if (response?.state) renderState(response.state);
  switchView(response?.state?.running ? "queue" : stored.paperDockActiveView || "download", false);
  await detectCurrentPage();
}

function bindEvents() {
  elements.input.addEventListener("input", () => {
    updateCounter();
    chrome.storage.local.set({ paperDockDraft: elements.input.value });
  });
  elements.startButton.addEventListener("click", startBatch);
  elements.stopButton.addEventListener("click", stopBatch);
  elements.currentPageButton.addEventListener("click", downloadCurrentPage);
  elements.retryAllButton.addEventListener("click", retryAllFailed);
  elements.clearHistoryButton.addEventListener("click", clearHistory);
  elements.saveAs.addEventListener("change", savePrefs);
  elements.closeTabs.addEventListener("change", savePrefs);
  elements.filenameTemplate.addEventListener("change", savePrefs);
  elements.chooseFolderButton.addEventListener("click", chooseFolder);
  elements.browserFolderButton.addEventListener("click", useBrowserFolder);
  elements.viewTabs.forEach((tab) => {
    tab.addEventListener("click", () => switchView(tab.dataset.view));
  });
  chrome.runtime.onMessage.addListener((message) => {
    if (message?.type === "STATE_UPDATED") renderState(message.state);
    if (message?.type === "HISTORY_UPDATED") renderHistory(message.history);
    if (message?.type === "ACCESS_UPDATED") renderAccess(message.access);
  });
}

function updateCounter() {
  const parsed = Core.parseInputs(elements.input.value, MAX_ITEMS);
  elements.itemCount.textContent = `${Math.min(parsed.total, MAX_ITEMS)} / ${MAX_ITEMS}`;
  elements.itemCount.classList.toggle("over", parsed.overflow > 0);
  elements.inputHelp.textContent = parsed.overflow
    ? `当前有 ${parsed.total} 个不同项目，请删去 ${parsed.overflow} 个后再开始。`
    : "优先使用 DOI。题名会通过 Crossref 匹配；重复项目会自动合并。";
}

async function startBatch() {
  hideError();
  const parsed = Core.parseInputs(elements.input.value, MAX_ITEMS);
  if (!parsed.total) {
    showError("请至少输入一个 DOI、论文链接或完整题名。");
    elements.input.focus();
    return;
  }
  if (parsed.overflow) {
    showError(`每批最多 5 篇；当前有 ${parsed.total} 个不同项目。`);
    return;
  }

  setControlsRunning(true);
  switchView("queue");
  const response = await sendMessage({
    type: "START_BATCH",
    items: parsed.items,
    options: {
      saveAs: elements.saveAs.checked,
      closeSourceTabs: elements.closeTabs.checked,
      filenameTemplate: elements.filenameTemplate.value,
      storageMode: latestPrefs.storageMode,
      folderName: latestPrefs.folderName
    }
  });
  if (!response?.ok) {
    setControlsRunning(false);
    switchView("download");
    showError(response?.error || "无法启动下载批次。");
  }
}

async function stopBatch() {
  elements.stopButton.disabled = true;
  await sendMessage({ type: "STOP_BATCH" });
}

async function detectCurrentPage() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs[0] || null;
  const available = Boolean(currentTab?.id && /^https?:/i.test(currentTab.url || ""));
  const folderBlocked = latestPrefs.storageMode === "folder"
    && latestFolderStatus.permission !== "granted";
  elements.currentPageButton.disabled = !available || folderBlocked || Boolean(latestState?.running);
  elements.currentPageLabel.textContent = available
    ? compactPageLabel(currentTab)
    : "当前标签页不是期刊网页";
}

async function downloadCurrentPage() {
  if (!currentTab?.id) return;
  hideError();
  elements.currentPageButton.disabled = true;
  elements.currentPageLabel.textContent = "正在读取论文元数据…";
  switchView("queue");
  const response = await sendMessage({ type: "DOWNLOAD_CURRENT", tabId: currentTab.id });
  if (!response?.ok) {
    showError(response?.error || "无法下载当前标签页。");
    await detectCurrentPage();
  }
}

async function retryAllFailed() {
  hideError();
  elements.retryAllButton.disabled = true;
  const response = await sendMessage({ type: "RETRY_FAILED" });
  if (!response?.ok) {
    elements.retryAllButton.disabled = false;
    showError(response?.error || "无法批量重试失败文献。");
  }
}

async function clearHistory() {
  if (!latestHistory.length) return;
  const confirmed = window.confirm("仅清空 PaperDock 的下载历史记录，不会删除已经下载的 PDF。是否继续？");
  if (!confirmed) return;
  const response = await sendMessage({ type: "CLEAR_HISTORY" });
  if (!response?.ok) showError(response?.error || "无法清空下载历史。");
}

async function savePrefs() {
  latestPrefs = {
    ...latestPrefs,
    saveAs: elements.saveAs.checked,
    closeSourceTabs: elements.closeTabs.checked,
    filenameTemplate: elements.filenameTemplate.value
  };
  await chrome.storage.local.set({ paperDockPrefs: latestPrefs });
}

async function chooseFolder() {
  hideError();
  if (!("showDirectoryPicker" in window)) {
    showError("当前浏览器不支持自定义文件夹，请使用最新版 Chrome 或 Edge。");
    return;
  }

  try {
    if (selectedFolderHandle && latestFolderStatus.permission !== "granted") {
      const permission = await selectedFolderHandle.requestPermission({ mode: "readwrite" });
      latestFolderStatus = {
        exists: true,
        name: selectedFolderHandle.name,
        permission
      };
      if (permission !== "granted") {
        renderFolder(latestFolderStatus, latestPrefs);
        showError("没有获得该文件夹的写入权限。");
        return;
      }
    } else {
      selectedFolderHandle = await window.showDirectoryPicker({
        id: "paper-dock-downloads",
        mode: "readwrite",
        startIn: selectedFolderHandle || "downloads"
      });
      await FolderStore.setDirectoryHandle(selectedFolderHandle);
      latestFolderStatus = {
        exists: true,
        name: selectedFolderHandle.name,
        permission: "granted"
      };
    }

    latestPrefs = {
      ...latestPrefs,
      storageMode: "folder",
      folderName: selectedFolderHandle.name,
      saveAs: false
    };
    elements.saveAs.checked = false;
    await chrome.storage.local.set({ paperDockPrefs: latestPrefs });
    renderFolder(latestFolderStatus, latestPrefs);
  } catch (error) {
    if (error?.name !== "AbortError") {
      showError(error?.message || "无法选择保存文件夹。");
    }
  }
}

async function useBrowserFolder() {
  await FolderStore.clearDirectoryHandle().catch(() => {});
  selectedFolderHandle = null;
  latestFolderStatus = { exists: false, name: "", permission: "missing" };
  latestPrefs = {
    ...latestPrefs,
    storageMode: "browser",
    folderName: ""
  };
  await chrome.storage.local.set({ paperDockPrefs: latestPrefs });
  renderFolder(latestFolderStatus, latestPrefs);
}

function renderFolder(folder, prefs) {
  const today = Core.formatDateFolder();
  const custom = prefs.storageMode === "folder";
  const granted = custom && folder.exists && folder.permission === "granted";
  elements.storageRow.dataset.mode = custom ? (granted ? "folder" : "attention") : "browser";
  elements.browserFolderButton.hidden = !custom;

  if (custom) {
    const name = folder.name || prefs.folderName || "已选文件夹";
    elements.storageModeBadge.textContent = granted ? "自定义目录" : "需要授权";
    elements.folderName.textContent = name;
    elements.folderDetail.textContent = granted
      ? `今日文件夹：${name}/${today}`
      : "下载前需要重新授予写入权限";
    elements.chooseFolderButton.textContent = granted ? "更换文件夹" : "重新授权";
  } else {
    elements.storageModeBadge.textContent = "浏览器目录";
    elements.folderName.textContent = "Downloads / PaperDock";
    elements.folderDetail.textContent = `今日文件夹：PaperDock/${today}`;
    elements.chooseFolderButton.textContent = "选择文件夹";
  }

  elements.saveAsRow.classList.toggle("is-disabled", custom);
  elements.saveAs.disabled = custom || Boolean(latestState?.running);
  setControlsRunning(Boolean(latestState?.running));
}

function renderState(state) {
  latestState = state;
  elements.queueNavCount.textContent = String(state.items?.length || 0);
  setControlsRunning(Boolean(state.running));
  elements.batchSummary.textContent = state.summary || "等待新批次";
  elements.emptyState.hidden = Boolean(state.items?.length);
  const failedCount = (state.items || []).filter((item) => item.status === "failed").length;
  elements.retryGuide.hidden = failedCount === 0 || state.running;
  elements.retryAllButton.hidden = failedCount < 2 || state.running;
  elements.retryAllCount.textContent = `${failedCount} 篇`;
  renderStats(state);
  elements.queueList.replaceChildren();

  for (const [index, item] of (state.items || []).entries()) {
    const row = document.createElement("li");
    row.className = "queue-item";
    row.dataset.status = item.status;
    row.dataset.active = activeStatuses.has(item.status) ? "true" : "false";
    row.style.animationDelay = `${index * 55}ms`;

    const head = document.createElement("div");
    head.className = "queue-item-head";
    const title = document.createElement("p");
    title.className = "queue-title";
    title.title = item.title || item.input;
    title.textContent = item.title || item.doi || item.input;
    const badge = document.createElement("span");
    badge.className = "status-badge";
    badge.textContent = item.stage || statusLabel(item.status);
    head.append(title, badge);

    const meta = document.createElement("div");
    meta.className = "queue-meta";
    const message = document.createElement("p");
    message.className = "queue-message";
    message.title = item.message || "";
    message.textContent = item.message || "";
    meta.append(message);

    const itemActions = document.createElement("div");
    itemActions.className = "item-actions";

    if (item.sourceUrl && item.status === "failed") {
      const manualButton = document.createElement("button");
      manualButton.type = "button";
      manualButton.className = "item-button open-button";
      manualButton.textContent = "① 打开授权页";
      manualButton.addEventListener("click", () => {
        sendMessage({ type: "OPEN_SOURCE", url: item.sourceUrl });
      });
      itemActions.append(manualButton);

      const retryButton = document.createElement("button");
      retryButton.type = "button";
      retryButton.className = "item-button retry-button";
      retryButton.disabled = Boolean(state.running);
      retryButton.textContent = item.attempts ? "② 再次重试" : "② 授权后重试";
      retryButton.addEventListener("click", async () => {
        hideError();
        retryButton.disabled = true;
        retryButton.textContent = "正在重新申请…";
        const response = await sendMessage({ type: "RETRY_ITEM", itemId: item.id });
        if (!response?.ok) {
          retryButton.disabled = false;
          retryButton.textContent = "② 授权后重试";
          showError(response?.error || "无法重试该文献。");
        }
      });
      itemActions.append(retryButton);
    } else if (item.status === "duplicate") {
      const redownloadButton = document.createElement("button");
      redownloadButton.type = "button";
      redownloadButton.className = "item-button retry-button";
      redownloadButton.disabled = Boolean(state.running);
      redownloadButton.textContent = "仍要下载一份";
      redownloadButton.addEventListener("click", async () => {
        redownloadButton.disabled = true;
        const response = await sendMessage({ type: "REDOWNLOAD_ITEM", itemId: item.id });
        if (!response?.ok) {
          redownloadButton.disabled = false;
          showError(response?.error || "无法重新下载该文献。");
        }
      });
      itemActions.append(redownloadButton);

      if (item.sourceUrl) {
        const duplicateSourceButton = document.createElement("button");
        duplicateSourceButton.type = "button";
        duplicateSourceButton.className = "item-button open-button";
        duplicateSourceButton.textContent = "查看来源";
        duplicateSourceButton.addEventListener("click", () => {
          sendMessage({ type: "OPEN_SOURCE", url: item.sourceUrl });
        });
        itemActions.prepend(duplicateSourceButton);
      }
    } else if (item.sourceUrl && item.status === "completed") {
      const sourceButton = document.createElement("button");
      sourceButton.type = "button";
      sourceButton.className = "item-button source-button";
      sourceButton.textContent = "查看来源";
      sourceButton.addEventListener("click", () => {
        sendMessage({ type: "OPEN_SOURCE", url: item.sourceUrl });
      });
      itemActions.append(sourceButton);
    }

    const progressTrack = document.createElement("div");
    progressTrack.className = "progress-track";
    progressTrack.setAttribute("aria-hidden", "true");
    const progressBar = document.createElement("div");
    progressBar.className = "progress-bar";
    progressTrack.append(progressBar);

    row.append(head, meta);
    if (itemActions.childElementCount) row.append(itemActions);
    row.append(progressTrack);
    elements.queueList.append(row);
  }
}

function renderStats(state) {
  const items = state.items || [];
  elements.batchStats.hidden = items.length === 0;
  elements.batchStats.replaceChildren();
  if (!items.length) return;

  const stats = [
    ["总计", items.length, "neutral"],
    ["已下载", items.filter((item) => item.status === "completed").length, "success"],
    [
      "待处理",
      items.filter((item) => ["failed", "cancelled", "duplicate"].includes(item.status)).length,
      "warning"
    ]
  ];
  for (const [label, value, tone] of stats) {
    const chip = document.createElement("span");
    chip.className = `stat-chip ${tone}`;
    chip.innerHTML = `<b>${value}</b><small>${label}</small>`;
    elements.batchStats.append(chip);
  }
}

function renderAccess(access) {
  const status = access?.status || "unknown";
  elements.networkStamp.dataset.status = status;
  const labels = {
    verified: "机构访问已验证",
    needs_auth: "需要机构授权",
    challenge: "需要人工验证",
    unknown: "授权状态待验证"
  };
  elements.accessTitle.textContent = labels[status] || labels.unknown;
  elements.accessDetail.textContent = access?.domain
    ? `${access.domain} · ${relativeTime(access.checkedAt)}`
    : "使用当前浏览器网络";
  elements.networkStamp.title = access?.message || "状态来自最近一次实际 PDF 请求";
}

function renderHistory(history) {
  latestHistory = history || [];
  elements.historyCount.textContent = String(latestHistory.length);
  elements.historyNavCount.textContent = String(latestHistory.length);
  elements.historyEmpty.hidden = latestHistory.length > 0;
  elements.clearHistoryButton.disabled = latestHistory.length === 0;
  elements.historyList.replaceChildren();

  for (const entry of latestHistory.slice(0, 20)) {
    const row = document.createElement("li");
    row.className = "history-item";

    const copy = document.createElement("div");
    copy.className = "history-copy";
    const title = document.createElement("strong");
    title.title = entry.title || "";
    title.textContent = entry.title || entry.doi || "未命名论文";
    const meta = document.createElement("small");
    meta.textContent = [
      entry.author,
      entry.year,
      entry.journal,
      formatDate(entry.downloadedAt),
      entry.storagePath
    ].filter(Boolean).join(" · ");
    meta.title = entry.storagePath || "";
    copy.append(title, meta);

    const actions = document.createElement("div");
    actions.className = "history-actions";
    if (Number.isInteger(entry.downloadId)) {
      const openFile = document.createElement("button");
      openFile.type = "button";
      openFile.textContent = "打开 PDF";
      openFile.addEventListener("click", () => {
        sendMessage({ type: "OPEN_DOWNLOAD", downloadId: entry.downloadId });
      });
      actions.append(openFile);
    }
    if (entry.sourceUrl) {
      const openSource = document.createElement("button");
      openSource.type = "button";
      openSource.textContent = "来源";
      openSource.addEventListener("click", () => {
        sendMessage({ type: "OPEN_SOURCE", url: entry.sourceUrl });
      });
      actions.append(openSource);
    }

    row.append(copy, actions);
    elements.historyList.append(row);
  }
}

function switchView(view, persist = true) {
  const valid = new Set(["download", "queue", "history", "settings"]);
  activeView = valid.has(view) ? view : "download";
  for (const tab of elements.viewTabs) {
    const selected = tab.dataset.view === activeView;
    tab.classList.toggle("is-active", selected);
    tab.setAttribute("aria-selected", selected ? "true" : "false");
  }
  for (const panel of elements.viewPanels) {
    const selected = panel.dataset.viewPanel === activeView;
    panel.hidden = !selected;
    panel.classList.toggle("is-active", selected);
  }
  if (persist) chrome.storage.local.set({ paperDockActiveView: activeView });
}

function setControlsRunning(running) {
  const folderBlocked = latestPrefs.storageMode === "folder"
    && latestFolderStatus.permission !== "granted";
  elements.startButton.disabled = running || folderBlocked;
  elements.input.disabled = running;
  elements.saveAs.disabled = running || latestPrefs.storageMode === "folder";
  elements.closeTabs.disabled = running;
  elements.filenameTemplate.disabled = running;
  elements.chooseFolderButton.disabled = running;
  elements.browserFolderButton.disabled = running;
  elements.currentPageButton.disabled = running
    || folderBlocked
    || !currentTab?.id
    || !/^https?:/i.test(currentTab?.url || "");
  elements.retryAllButton.disabled = running;
  elements.stopButton.hidden = !running;
  elements.stopButton.disabled = false;
}

function showError(message) {
  elements.formError.textContent = message;
  elements.formError.hidden = false;
}

function hideError() {
  elements.formError.hidden = true;
  elements.formError.textContent = "";
}

function statusLabel(status) {
  const labels = {
    queued: "等待中",
    resolving: "解析文献",
    checking: "检查授权",
    downloading: "下载 PDF",
    completed: "已下载",
    failed: "未完成",
    cancelled: "已停止",
    duplicate: "已下载过"
  };
  return labels[status] || "等待中";
}

function compactPageLabel(tab) {
  try {
    const domain = new URL(tab.url).hostname.replace(/^www\./, "");
    const title = String(tab.title || "").replace(/\s+/g, " ").trim();
    return title ? `${domain} · ${title.slice(0, 42)}` : domain;
  } catch (_error) {
    return "当前标签页";
  }
}

function formatDate(value) {
  if (!value) return "";
  return new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date(value));
}

function relativeTime(value) {
  if (!value) return "尚未验证";
  const minutes = Math.max(0, Math.round((Date.now() - value) / 60000));
  if (minutes < 1) return "刚刚";
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  return formatDate(value);
}

function sendMessage(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (response) => {
      if (chrome.runtime.lastError) {
        resolve({ ok: false, error: chrome.runtime.lastError.message });
        return;
      }
      resolve(response);
    });
  });
}
