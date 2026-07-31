importScripts("lib/core.js", "lib/folder-store.js");

const Core = self.PaperDockCore;
const FolderStore = self.PaperDockFolderStore;
const STORAGE_KEY = "paperDockState";
const PREFS_KEY = "paperDockPrefs";
const HISTORY_KEY = "paperDockHistory";
const ACCESS_KEY = "paperDockAccess";
const MAX_ITEMS = 5;
const MAX_HISTORY = 200;
const PAGE_TIMEOUT_MS = 35000;
const DOWNLOAD_TIMEOUT_MS = 120000;

let cancelRequested = false;
let activeTabId = null;
let activeAbortController = null;
let activeDownloadId = null;
let runningPromise = null;
let startingBatch = false;

chrome.runtime.onInstalled.addListener(async () => {
  const stored = await chrome.storage.local.get([
    STORAGE_KEY,
    PREFS_KEY,
    HISTORY_KEY,
    ACCESS_KEY
  ]);
  if (!stored[STORAGE_KEY]) {
    await chrome.storage.local.set({ [STORAGE_KEY]: emptyState() });
  }
  await chrome.storage.local.set({
    [PREFS_KEY]: {
      saveAs: false,
      closeSourceTabs: true,
      filenameTemplate: "title",
      storageMode: "browser",
      folderName: "",
      ...(stored[PREFS_KEY] || {})
    },
    [HISTORY_KEY]: stored[HISTORY_KEY] || [],
    [ACCESS_KEY]: stored[ACCESS_KEY] || emptyAccessState()
  });
});

chrome.runtime.onStartup.addListener(recoverInterruptedBatch);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "GET_STATE") {
    getDashboard().then((dashboard) => sendResponse({ ok: true, ...dashboard }));
    return true;
  }

  if (message?.type === "START_BATCH") {
    return launchExclusive(
      () => startBatch(message.items, message.options),
      sendResponse,
      "已有批次正在处理。"
    );
  }

  if (message?.type === "RETRY_ITEM") {
    return launchExclusive(
      () => retryItems([message.itemId], false),
      sendResponse,
      "已有任务正在处理，请稍后再试。"
    );
  }

  if (message?.type === "RETRY_FAILED") {
    return launchExclusive(
      () => retryItems(null, false),
      sendResponse,
      "已有任务正在处理，请稍后再试。"
    );
  }

  if (message?.type === "REDOWNLOAD_ITEM") {
    return launchExclusive(
      () => retryItems([message.itemId], true),
      sendResponse,
      "已有任务正在处理，请稍后再试。"
    );
  }

  if (message?.type === "DOWNLOAD_CURRENT") {
    return launchExclusive(
      () => downloadCurrentPage(message.tabId),
      sendResponse,
      "已有任务正在处理，请稍后再试。"
    );
  }

  if (message?.type === "STOP_BATCH") {
    cancelRequested = true;
    activeAbortController?.abort();
    if (activeTabId !== null) {
      chrome.tabs.remove(activeTabId).catch(() => {});
    }
    if (activeDownloadId !== null) {
      chrome.downloads.cancel(activeDownloadId).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "OPEN_SOURCE" && isWebUrl(message.url)) {
    chrome.tabs.create({ url: message.url, active: true });
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "OPEN_DOWNLOAD" && Number.isInteger(message.downloadId)) {
    chrome.downloads.open(message.downloadId).catch(() => {});
    sendResponse({ ok: true });
    return false;
  }

  if (message?.type === "CLEAR_HISTORY") {
    chrome.storage.local.set({ [HISTORY_KEY]: [] }).then(() => {
      chrome.runtime.sendMessage({ type: "HISTORY_UPDATED", history: [] }).catch(() => {});
      sendResponse({ ok: true });
    });
    return true;
  }

  return false;
});

async function recoverInterruptedBatch() {
  const state = await getState();
  if (!state.running) return;

  state.running = false;
  state.finishedAt = Date.now();
  state.summary = "浏览器曾中断任务，请重新开始未完成的项目。";
  state.items = state.items.map((item) => {
    if (["queued", "resolving", "checking", "downloading"].includes(item.status)) {
      return {
        ...item,
        status: "failed",
        stage: "已中断",
        message: "浏览器重启或扩展休眠导致任务中断。"
      };
    }
    return item;
  });
  await setState(state);
}

async function startBatch(rawItems, rawOptions) {
  const parsed = Array.isArray(rawItems)
    ? rawItems.map((item) => Core.classifyInput(item?.value || item)).filter((item) => item.value)
    : [];

  if (!parsed.length) throw new Error("请至少输入一篇论文。");
  if (parsed.length > MAX_ITEMS) throw new Error("每批最多处理 5 篇论文。");

  const options = {
    saveAs: Boolean(rawOptions?.saveAs),
    closeSourceTabs: rawOptions?.closeSourceTabs !== false,
    filenameTemplate: rawOptions?.filenameTemplate || "title",
    storageMode: rawOptions?.storageMode === "folder" ? "folder" : "browser",
    folderName: rawOptions?.folderName || ""
  };
  await chrome.storage.local.set({ [PREFS_KEY]: options });

  cancelRequested = false;
  const state = {
    batchId: crypto.randomUUID(),
    running: true,
    startedAt: Date.now(),
    finishedAt: null,
    summary: "准备访问出版商页面…",
    items: parsed.map((item, index) => ({
      id: `${Date.now()}-${index}`,
      input: item.value,
      kind: item.kind,
      targetUrl: item.targetUrl,
      sourceUrl: item.targetUrl,
      title: item.kind === "title" ? item.value : "",
      doi: item.kind === "doi" ? item.value : "",
      status: "queued",
      stage: "等待中",
      message: "尚未开始",
      pdfUrl: "",
      downloadId: null,
      attempts: 0,
      author: "",
      journal: "",
      year: "",
      forceDownload: false
    }))
  };
  await setState(state);

  runningPromise = processBatch(state, options);
  try {
    await runningPromise;
  } finally {
    runningPromise = null;
    activeAbortController = null;
    activeTabId = null;
    activeDownloadId = null;
  }
}

async function processBatch(state, options) {
  for (let index = 0; index < state.items.length; index += 1) {
    if (cancelRequested) {
      markRemainingCancelled(state, index);
      break;
    }

    try {
      await processItem(state, index, options);
    } catch (error) {
      const current = state.items[index];
      if (cancelRequested || error?.name === "AbortError") {
        updateItem(state, index, {
          status: "cancelled",
          stage: "已停止",
          message: "任务已由用户停止。"
        });
      } else {
        updateItem(state, index, {
          status: "failed",
          stage: "未完成",
          message: readableError(error)
        });
      }
      await setState(state);
    }
  }

  await finalizeState(state);
}

async function retryItems(itemIds, forceDownload) {
  const stored = await chrome.storage.local.get([STORAGE_KEY, PREFS_KEY]);
  const state = stored[STORAGE_KEY] || emptyState();
  const options = {
    saveAs: false,
    closeSourceTabs: true,
    filenameTemplate: "title",
    storageMode: "browser",
    folderName: "",
    ...(stored[PREFS_KEY] || {})
  };
  const wantedIds = Array.isArray(itemIds) ? new Set(itemIds) : null;
  const eligibleStatuses = forceDownload
    ? new Set(["duplicate", "completed"])
    : new Set(["failed", "cancelled"]);
  const indices = state.items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => (!wantedIds || wantedIds.has(item.id)) && eligibleStatuses.has(item.status))
    .map(({ index }) => index);

  if (!indices.length) {
    throw new Error(forceDownload ? "没有找到可重新下载的文献。" : "当前没有可以重试的失败文献。");
  }

  cancelRequested = false;
  for (const index of indices) {
    const previous = state.items[index];
    updateItem(state, index, {
      status: "queued",
      stage: forceDownload ? "准备重新下载" : "准备重试",
      message: forceDownload
        ? "将忽略历史记录并重新下载此文献…"
        : "将使用你刚完成的机构授权重新申请 PDF…",
      targetUrl: previous.sourceUrl || previous.targetUrl,
      downloadId: null,
      attempts: Number(previous.attempts || 0) + 1,
      forceDownload: Boolean(forceDownload)
    });
  }
  state.running = true;
  state.finishedAt = null;
  state.summary = forceDownload
    ? `正在重新下载 ${indices.length} 篇文献…`
    : `正在重试 ${indices.length} 篇失败文献…`;
  await setState(state);

  runningPromise = (async () => {
    for (const index of indices) {
      if (cancelRequested) {
        updateItem(state, index, {
          status: "cancelled",
          stage: "已停止",
          message: "重试任务已停止。"
        });
        continue;
      }
      try {
        await processItem(state, index, options);
      } catch (error) {
        updateItem(state, index, {
          status: cancelRequested || error?.name === "AbortError" ? "cancelled" : "failed",
          stage: cancelRequested || error?.name === "AbortError" ? "已停止" : "重试失败",
          message: cancelRequested || error?.name === "AbortError"
            ? "重试任务已停止。"
            : readableError(error)
        });
        await setState(state);
      }
    }
    await finalizeState(state, true);
  })();

  try {
    await runningPromise;
  } finally {
    runningPromise = null;
    activeAbortController = null;
    activeTabId = null;
    activeDownloadId = null;
  }
}

async function downloadCurrentPage(tabId) {
  if (!Number.isInteger(tabId)) throw new Error("无法识别当前标签页。");
  const tab = await chrome.tabs.get(tabId);
  if (!isWebUrl(tab.url)) throw new Error("当前页面不是可下载的期刊网页。");

  const stored = await chrome.storage.local.get(PREFS_KEY);
  const options = {
    saveAs: false,
    closeSourceTabs: true,
    filenameTemplate: "title",
    storageMode: "browser",
    folderName: "",
    ...(stored[PREFS_KEY] || {})
  };
  cancelRequested = false;
  const classified = Core.classifyInput(tab.url);
  const state = {
    batchId: crypto.randomUUID(),
    running: true,
    startedAt: Date.now(),
    finishedAt: null,
    summary: "正在识别当前标签页…",
    items: [{
      id: `${Date.now()}-current`,
      input: tab.url,
      kind: classified.kind,
      targetUrl: tab.url,
      sourceUrl: tab.url,
      title: "",
      doi: Core.extractDoi(tab.url),
      status: "queued",
      stage: "读取当前页",
      message: "正在识别当前页面中的论文信息…",
      pdfUrl: "",
      downloadId: null,
      attempts: 0,
      author: "",
      journal: "",
      year: "",
      forceDownload: false
    }]
  };
  await setState(state);

  runningPromise = (async () => {
    try {
      await processItem(state, 0, options, { existingTabId: tabId });
    } catch (error) {
      updateItem(state, 0, {
        status: cancelRequested || error?.name === "AbortError" ? "cancelled" : "failed",
        stage: cancelRequested || error?.name === "AbortError" ? "已停止" : "未完成",
        message: cancelRequested || error?.name === "AbortError"
          ? "当前页下载已停止。"
          : readableError(error)
      });
      await setState(state);
    }
    await finalizeState(state);
  })();

  try {
    await runningPromise;
  } finally {
    runningPromise = null;
    activeAbortController = null;
    activeTabId = null;
    activeDownloadId = null;
  }
}

async function processItem(state, index, options, context = {}) {
  let item = state.items[index];
  state.summary = `正在处理 ${index + 1} / ${state.items.length}`;
  updateItem(state, index, {
    status: "resolving",
    stage: item.attempts ? `第 ${item.attempts + 1} 次尝试` : "解析文献",
    message: item.attempts
      ? "正在使用更新后的机构授权重新访问文献…"
      : item.kind === "title"
        ? "正在通过 Crossref 匹配 DOI…"
        : "正在规范化 DOI 或链接…"
  });
  await setState(state);

  if (item.kind === "title" && !item.doi) {
    const work = await resolveTitle(item.input);
    updateItem(state, index, {
      doi: work.doi,
      title: work.title,
      author: work.author,
      journal: work.journal,
      year: work.year,
      targetUrl: `https://doi.org/${work.doi}`,
      sourceUrl: `https://doi.org/${work.doi}`,
      message: `已匹配 DOI：${work.doi}`
    });
  }

  item = state.items[index];
  if (!item.forceDownload && await markDuplicateIfKnown(state, index)) return;

  updateItem(state, index, {
    status: "checking",
    stage: item.attempts ? "重新检查授权" : "检查授权",
    message: item.attempts
      ? "正在确认手动授权后的 PDF 访问状态…"
      : "正在通过当前校园网络访问出版商页面…"
  });
  await setState(state);

  const usingExistingTab = Number.isInteger(context.existingTabId);
  const tab = usingExistingTab
    ? await chrome.tabs.get(context.existingTabId)
    : await chrome.tabs.create({ url: item.targetUrl, active: false });
  if (!usingExistingTab) activeTabId = tab.id;
  let inspected;
  try {
    const loadedTab = await waitForTab(tab.id, PAGE_TIMEOUT_MS);
    if (cancelRequested) throw abortError();
    await delay(900);
    inspected = await inspectTab(loadedTab.id, loadedTab.url || item.targetUrl);
  } finally {
    if (!usingExistingTab && options.closeSourceTabs && activeTabId !== null) {
      await chrome.tabs.remove(activeTabId).catch(() => {});
    }
    activeTabId = null;
  }

  updateItem(state, index, {
    title: item.title || inspected.title || item.doi || "paper",
    sourceUrl: inspected.pageUrl || item.sourceUrl,
    doi: item.doi || inspected.doi || "",
    author: item.author || inspected.author || "",
    journal: item.journal || inspected.journal || "",
    year: item.year || inspected.year || ""
  });
  await setState(state);
  item = state.items[index];

  if (!item.forceDownload && await markDuplicateIfKnown(state, index)) return;

  if (inspected.challenge) {
    await setAccessObservation("challenge", inspected.pageUrl, "出版商要求完成人机验证。");
    throw new Error("页面出现验证码或访问校验，请先在浏览器中手动完成验证。");
  }
  if (!inspected.bestCandidate) {
    if (inspected.accessRestricted) {
      await setAccessObservation("needs_auth", inspected.pageUrl, "需要机构登录或订阅授权。");
      throw new Error("出版商页面显示需要登录、订阅或机构授权；请确认已连接校园网/VPN。");
    }
    await setAccessObservation("unknown", inspected.pageUrl, "页面已访问，但未识别到 PDF 入口。");
    throw new Error("已打开论文页面，但没有识别到 PDF 入口；可点击“手动打开”继续。");
  }

  const candidate = inspected.bestCandidate;
  updateItem(state, index, {
    title: item.title || inspected.title || item.doi || "paper",
    sourceUrl: inspected.pageUrl || item.sourceUrl,
    pdfUrl: candidate.href,
    message: "已找到 PDF，正在确认授权响应…"
  });
  await setState(state);

  const verified = await verifyPdf(candidate.href, candidate.score);
  if (!verified.ok) {
    const accessStatus = /登录|订阅|授权|机构/i.test(verified.reason) ? "needs_auth" : "unknown";
    await setAccessObservation(accessStatus, inspected.pageUrl, verified.reason);
    throw new Error(verified.reason);
  }
  await setAccessObservation("verified", inspected.pageUrl, "已确认该出版商返回有效 PDF。");

  item = state.items[index];
  updateItem(state, index, {
    status: "downloading",
    stage: "下载 PDF",
    pdfUrl: verified.finalUrl || candidate.href,
    message: "授权有效，正在写入浏览器下载目录…"
  });
  await setState(state);

  const baseFilename = `${Core.formatFilename(item, options.filenameTemplate)}.pdf`;
  const dateFolder = Core.formatDateFolder();
  let download;
  let storagePath;

  if (options.storageMode === "folder") {
    const saved = await savePdfToSelectedFolder(
      verified.finalUrl || candidate.href,
      baseFilename,
      dateFolder
    );
    storagePath = saved.path;
    download = {
      state: "complete",
      mime: saved.mime,
      filename: saved.path,
      id: null
    };
    updateItem(state, index, { downloadId: null, storageMode: "folder", storagePath });
  } else {
    const filename = `PaperDock/${dateFolder}/${baseFilename}`;
    const downloadId = await chrome.downloads.download({
      url: verified.finalUrl || candidate.href,
      filename,
      conflictAction: "uniquify",
      saveAs: options.saveAs
    });
    activeDownloadId = downloadId;
    updateItem(state, index, { downloadId, storageMode: "browser" });
    await setState(state);

    try {
      download = await waitForDownload(downloadId, DOWNLOAD_TIMEOUT_MS);
    } finally {
      activeDownloadId = null;
    }
    if (download.state !== "complete") {
      throw new Error(download.error ? `浏览器下载中断：${download.error}` : "浏览器未能完成下载。");
    }
    if (download.mime && !/pdf/i.test(download.mime)) {
      throw new Error(`服务器返回的文件类型不是 PDF（${download.mime}）。`);
    }
    storagePath = `Downloads/PaperDock/${dateFolder}/${baseFilename}`;
    updateItem(state, index, { storagePath });
  }

  updateItem(state, index, {
    status: "completed",
    stage: "已下载",
    message: `PDF 已保存到 ${storagePath}。`,
    forceDownload: false
  });
  await setState(state);
  await addHistory(state.items[index], download);
}

async function finalizeState(state, retried) {
  const completed = state.items.filter((item) => item.status === "completed").length;
  const failed = state.items.filter((item) => item.status === "failed").length;
  const cancelled = state.items.filter((item) => item.status === "cancelled").length;
  const duplicates = state.items.filter((item) => item.status === "duplicate").length;
  state.running = false;
  state.finishedAt = Date.now();
  const prefix = retried ? "重试完成：" : "";
  state.summary = `${prefix}已下载 ${completed} 篇${duplicates ? `，历史已有 ${duplicates} 篇` : ""}${failed ? `，待处理 ${failed} 篇` : ""}${cancelled ? `，停止 ${cancelled} 篇` : ""}。`;
  await setState(state);
}

async function markDuplicateIfKnown(state, index) {
  const item = state.items[index];
  const key = Core.canonicalHistoryKey(item);
  if (!key) return false;
  const stored = await chrome.storage.local.get(HISTORY_KEY);
  const duplicate = (stored[HISTORY_KEY] || []).find((entry) => entry.key === key);
  if (!duplicate) return false;

  const date = duplicate.downloadedAt
    ? new Date(duplicate.downloadedAt).toLocaleDateString("zh-CN")
    : "此前";
  updateItem(state, index, {
    status: "duplicate",
    stage: "已下载过",
    message: `${date} 已下载过该文献；如需副本，可选择“仍要下载”。`,
    historyId: duplicate.id
  });
  await setState(state);
  return true;
}

async function addHistory(item, download) {
  const key = Core.canonicalHistoryKey(item);
  if (!key) return;
  const stored = await chrome.storage.local.get(HISTORY_KEY);
  const history = stored[HISTORY_KEY] || [];
  const entry = {
    id: crypto.randomUUID(),
    key,
    title: item.title || item.doi || "paper",
    doi: item.doi || "",
    author: item.author || "",
    journal: item.journal || "",
    year: item.year || "",
    sourceUrl: item.sourceUrl || item.targetUrl || "",
    pdfUrl: item.pdfUrl || "",
    downloadId: item.downloadId,
    filename: download?.filename || "",
    storageMode: item.storageMode || "browser",
    storagePath: item.storagePath || download?.filename || "",
    downloadedAt: Date.now()
  };
  const next = [entry, ...history.filter((existing) => existing.key !== key)].slice(0, MAX_HISTORY);
  await chrome.storage.local.set({ [HISTORY_KEY]: next });
  chrome.runtime.sendMessage({ type: "HISTORY_UPDATED", history: next }).catch(() => {});
}

async function setAccessObservation(status, url, message) {
  let domain = "";
  try {
    domain = new URL(url).hostname.replace(/^www\./, "");
  } catch (_error) {
    // Keep an empty domain for non-standard publisher URLs.
  }
  const access = {
    status,
    domain,
    message,
    checkedAt: Date.now()
  };
  await chrome.storage.local.set({ [ACCESS_KEY]: access });
  chrome.runtime.sendMessage({ type: "ACCESS_UPDATED", access }).catch(() => {});
}

async function resolveTitle(title) {
  activeAbortController = new AbortController();
  const endpoint = new URL("https://api.crossref.org/works");
  endpoint.searchParams.set("query.title", title);
  endpoint.searchParams.set("rows", "3");
  endpoint.searchParams.set("select", "DOI,title,URL,score,author,container-title,published");

  const response = await fetch(endpoint, {
    headers: { Accept: "application/json" },
    signal: activeAbortController.signal
  });
  if (!response.ok) throw new Error(`题名检索失败（HTTP ${response.status}）。`);

  const data = await response.json();
  const works = data?.message?.items || [];
  if (!works.length || !works[0].DOI) {
    throw new Error("没有通过题名匹配到 DOI；建议直接粘贴 DOI 或论文链接。");
  }

  const ranked = works
    .map((candidate) => {
      const candidateTitle = Array.isArray(candidate.title) ? candidate.title[0] : "";
      return {
        candidate,
        candidateTitle,
        similarity: Core.titleSimilarity(title, candidateTitle)
      };
    })
    .sort((left, right) => right.similarity - left.similarity);
  const best = ranked[0];
  if (!best || best.similarity < 0.56) {
    throw new Error("题名检索结果不够可靠；为避免下载错文，请改用 DOI 或论文链接。");
  }

  const work = best.candidate;
  const firstAuthor = Array.isArray(work.author) ? work.author[0] : null;
  const dateParts = work.published?.["date-parts"]?.[0] || [];
  return {
    doi: work.DOI,
    title: best.candidateTitle || title,
    author: firstAuthor
      ? [firstAuthor.family, firstAuthor.given].filter(Boolean).join(", ")
      : "",
    journal: Array.isArray(work["container-title"]) ? work["container-title"][0] || "" : "",
    year: dateParts[0] ? String(dateParts[0]) : ""
  };
}

async function waitForTab(tabId, timeoutMs) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    if (cancelRequested) throw abortError();
    const tab = await chrome.tabs.get(tabId);
    if (tab.status === "complete" && tab.url && !tab.url.startsWith("about:blank")) {
      return tab;
    }
    await delay(350);
  }
  throw new Error("出版商页面加载超时；请检查网络或稍后重试。");
}

async function inspectTab(tabId, fallbackUrl) {
  const injected = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: collectPaperInfo
  }).catch((error) => {
    throw new Error(`无法读取出版商页面：${readableError(error)}`);
  });

  const frames = injected.map((entry) => entry.result).filter(Boolean);
  const main = frames[0] || {};
  const candidates = frames.flatMap((frame) => frame.candidates || []);
  if (/\.pdf(?:$|[?#])/i.test(fallbackUrl)) {
    candidates.push({
      href: fallbackUrl,
      label: "PDF document",
      source: "direct",
      score: 100
    });
  }

  return {
    title: main.title || "",
    pageUrl: main.pageUrl || fallbackUrl,
    doi: main.doi || "",
    author: main.author || "",
    journal: main.journal || "",
    year: main.year || "",
    accessRestricted: frames.some((frame) => frame.accessRestricted),
    challenge: frames.some((frame) => frame.challenge),
    bestCandidate: Core.chooseBestCandidate(candidates)
  };
}

function collectPaperInfo() {
  const candidates = [];
  const seen = new Set();
  const add = (rawHref, label, source, score) => {
    if (!rawHref) return;
    try {
      const href = new URL(rawHref, document.baseURI).href;
      if (!/^https?:/i.test(href) || seen.has(href)) return;
      seen.add(href);
      candidates.push({ href, label: label || "", source, score: score || 0 });
    } catch (_error) {
      // Ignore malformed publisher URLs.
    }
  };

  const metaNames = [
    "citation_pdf_url",
    "eprints.document_url",
    "wkhealth_pdf_url",
    "pdf_url",
    "dc.identifier"
  ];
  for (const name of metaNames) {
    document
      .querySelectorAll(`meta[name="${name}" i], meta[property="${name}" i]`)
      .forEach((meta) => {
        const content = meta.getAttribute("content") || "";
        if (name !== "dc.identifier" || /\.pdf(?:$|[?#])/i.test(content)) {
          add(content, name, name === "citation_pdf_url" ? "citation_pdf_url" : "meta", 0);
        }
      });
  }

  document.querySelectorAll("a[href], area[href]").forEach((link) => {
    const label = [
      link.textContent,
      link.getAttribute("aria-label"),
      link.getAttribute("title"),
      link.getAttribute("data-track-action")
    ].filter(Boolean).join(" ");
    const href = link.getAttribute("href") || "";
    if (/pdf|download|full.?text/i.test(`${href} ${label}`)) {
      add(href, label, "link", 0);
    }
  });

  document.querySelectorAll("embed[src], iframe[src], object[data]").forEach((node) => {
    const href = node.getAttribute("src") || node.getAttribute("data") || "";
    if (/pdf|download/i.test(href) || node.getAttribute("type") === "application/pdf") {
      add(href, "embedded PDF", "embed", 0);
    }
  });

  document.querySelectorAll("link[rel]").forEach((link) => {
    const type = link.getAttribute("type") || "";
    const href = link.getAttribute("href") || "";
    if (/pdf/i.test(type) || /\.pdf(?:$|[?#])/i.test(href)) {
      add(href, "linked PDF", "meta", 0);
    }
  });

  const bodyText = (document.body?.innerText || "").slice(0, 50000).toLowerCase();
  const accessRestricted = /(purchase (?:this )?article|buy this article|institutional access|access through your institution|sign in to access|log in to access|subscription required|subscribe to read|购买本文|机构访问|登录后访问|暂无权限)/i.test(bodyText);
  const challenge = /(verify you are human|unusual traffic|checking your browser|captcha|安全验证|人机验证|访问过于频繁)/i.test(bodyText);
  const citationTitle = document.querySelector('meta[name="citation_title" i]')?.content;
  const ogTitle = document.querySelector('meta[property="og:title" i]')?.content;
  const citationDoi = document.querySelector('meta[name="citation_doi" i]')?.content || "";
  const dcIdentifier = document.querySelector('meta[name="dc.identifier" i]')?.content || "";
  const doiMatch = `${citationDoi} ${dcIdentifier} ${location.href}`.match(/10\.\d{4,9}\/[-._;()/:a-z0-9]+/i);
  const authors = Array.from(document.querySelectorAll('meta[name="citation_author" i]'))
    .map((meta) => meta.content)
    .filter(Boolean);
  const journal = document.querySelector('meta[name="citation_journal_title" i]')?.content
    || document.querySelector('meta[name="prism.publicationName" i]')?.content
    || "";
  const publicationDate = document.querySelector('meta[name="citation_publication_date" i]')?.content
    || document.querySelector('meta[name="citation_date" i]')?.content
    || document.querySelector('meta[name="dc.date" i]')?.content
    || "";
  const yearMatch = publicationDate.match(/\b(?:19|20)\d{2}\b/);

  return {
    title: citationTitle || ogTitle || document.title || "",
    pageUrl: location.href,
    doi: doiMatch ? doiMatch[0].replace(/[)\].,;]+$/, "") : "",
    author: authors[0] || "",
    journal,
    year: yearMatch ? yearMatch[0] : "",
    candidates,
    accessRestricted,
    challenge
  };
}

async function verifyPdf(url, candidateScore) {
  activeAbortController = new AbortController();
  const timeout = setTimeout(() => activeAbortController?.abort(), 18000);

  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      headers: { Range: "bytes=0-2047", Accept: "application/pdf,*/*;q=0.8" },
      signal: activeAbortController.signal
    });
    const type = response.headers.get("content-type") || "";
    const disposition = response.headers.get("content-disposition") || "";
    const finalUrl = response.url || url;
    await response.body?.cancel().catch(() => {});

    if (!response.ok && response.status !== 206) {
      return { ok: false, reason: `PDF 请求被服务器拒绝（HTTP ${response.status}）。` };
    }
    if (/application\/pdf/i.test(type) || /\.pdf(?:$|[?#])/i.test(finalUrl) || /\.pdf\b/i.test(disposition)) {
      return { ok: true, finalUrl };
    }
    if (/text\/html|application\/xhtml/i.test(type)) {
      return {
        ok: false,
        reason: "PDF 链接返回了登录或订阅页面；请确认校园网/VPN 与机构授权状态。"
      };
    }
    if (candidateScore >= 100) {
      return { ok: true, finalUrl };
    }
    return { ok: false, reason: `服务器返回了无法确认的文件类型（${type || "未知"}）。` };
  } catch (error) {
    if (cancelRequested) throw abortError();
    if (candidateScore >= 100 && isWebUrl(url)) {
      return { ok: true, finalUrl: url };
    }
    return { ok: false, reason: `无法验证 PDF 响应：${readableError(error)}` };
  } finally {
    clearTimeout(timeout);
    activeAbortController = null;
  }
}

async function savePdfToSelectedFolder(url, baseFilename, dateFolder) {
  const rootHandle = await FolderStore.getDirectoryHandle();
  if (!rootHandle) {
    throw new Error("尚未选择保存文件夹，请在 PaperDock 的“保存位置”中选择文件夹。");
  }
  const permission = await FolderStore.permissionState(rootHandle);
  if (permission !== "granted") {
    throw new Error("保存文件夹的写入权限需要重新授权，请回到 PaperDock 点击“重新授权”。");
  }

  activeAbortController = new AbortController();
  let writable = null;
  let createdDirectory = null;
  let createdFilename = "";
  try {
    const response = await fetch(url, {
      method: "GET",
      credentials: "include",
      redirect: "follow",
      headers: { Accept: "application/pdf,*/*;q=0.8" },
      signal: activeAbortController.signal
    });
    const type = response.headers.get("content-type") || "";
    const disposition = response.headers.get("content-disposition") || "";
    const looksLikePdf = /application\/pdf/i.test(type)
      || /\.pdf(?:$|[?#])/i.test(response.url || url)
      || /\.pdf\b/i.test(disposition);
    if (!response.ok) {
      throw new Error(`保存 PDF 时服务器返回 HTTP ${response.status}。`);
    }
    if (!looksLikePdf || /text\/html|application\/xhtml/i.test(type)) {
      throw new Error("保存时服务器没有返回 PDF，机构登录可能已经失效。");
    }

    const dayHandle = await rootHandle.getDirectoryHandle(dateFolder, { create: true });
    const target = await createUniqueFileHandle(dayHandle, baseFilename);
    createdDirectory = dayHandle;
    createdFilename = target.filename;
    writable = await target.handle.createWritable({ keepExistingData: false });

    if (response.body) {
      const reader = response.body.getReader();
      while (true) {
        if (cancelRequested) throw abortError();
        const chunk = await reader.read();
        if (chunk.done) break;
        await writable.write(chunk.value);
      }
    } else {
      await writable.write(await response.blob());
    }
    await writable.close();
    writable = null;

    return {
      path: `${rootHandle.name}/${dateFolder}/${target.filename}`,
      filename: target.filename,
      mime: type || "application/pdf"
    };
  } catch (error) {
    if (writable) await writable.abort().catch(() => {});
    if (createdDirectory && createdFilename) {
      await createdDirectory.removeEntry(createdFilename).catch(() => {});
    }
    throw error;
  } finally {
    activeAbortController = null;
  }
}

async function createUniqueFileHandle(directoryHandle, requestedFilename) {
  const extensionIndex = requestedFilename.toLowerCase().lastIndexOf(".pdf");
  const stem = extensionIndex >= 0 ? requestedFilename.slice(0, extensionIndex) : requestedFilename;
  const extension = extensionIndex >= 0 ? requestedFilename.slice(extensionIndex) : ".pdf";

  for (let counter = 1; counter <= 999; counter += 1) {
    const filename = counter === 1 ? `${stem}${extension}` : `${stem} (${counter})${extension}`;
    try {
      await directoryHandle.getFileHandle(filename);
    } catch (error) {
      if (error?.name !== "NotFoundError") throw error;
      return {
        filename,
        handle: await directoryHandle.getFileHandle(filename, { create: true })
      };
    }
  }
  throw new Error("同名文件过多，无法生成新的 PDF 文件名。");
}

async function waitForDownload(downloadId, timeoutMs) {
  const existing = await chrome.downloads.search({ id: downloadId });
  if (existing[0]?.state === "complete" || existing[0]?.state === "interrupted") {
    return existing[0];
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(async () => {
      chrome.downloads.onChanged.removeListener(listener);
      const latest = await chrome.downloads.search({ id: downloadId });
      if (latest[0]) resolve(latest[0]);
      else reject(new Error("等待下载完成时超时。"));
    }, timeoutMs);

    const listener = async (delta) => {
      if (delta.id !== downloadId || !delta.state?.current) return;
      if (!["complete", "interrupted"].includes(delta.state.current)) return;
      clearTimeout(timeout);
      chrome.downloads.onChanged.removeListener(listener);
      const latest = await chrome.downloads.search({ id: downloadId });
      resolve(latest[0] || { id: downloadId, state: delta.state.current });
    };
    chrome.downloads.onChanged.addListener(listener);
  });
}

function markRemainingCancelled(state, fromIndex) {
  for (let index = fromIndex; index < state.items.length; index += 1) {
    if (state.items[index].status === "queued") {
      updateItem(state, index, {
        status: "cancelled",
        stage: "已停止",
        message: "任务已由用户停止。"
      });
    }
  }
}

function updateItem(state, index, patch) {
  state.items[index] = { ...state.items[index], ...patch };
}

async function getState() {
  const stored = await chrome.storage.local.get(STORAGE_KEY);
  return stored[STORAGE_KEY] || emptyState();
}

async function getDashboard() {
  const state = await getStateForPopup();
  const stored = await chrome.storage.local.get([PREFS_KEY, HISTORY_KEY, ACCESS_KEY]);
  let folder = { exists: false, name: "", permission: "missing" };
  try {
    folder = await FolderStore.getDirectoryStatus();
  } catch (_error) {
    // The browser-download fallback remains available if IndexedDB is unavailable.
  }
  return {
    state,
    prefs: {
      saveAs: false,
      closeSourceTabs: true,
      filenameTemplate: "title",
      storageMode: "browser",
      folderName: "",
      ...(stored[PREFS_KEY] || {})
    },
    history: stored[HISTORY_KEY] || [],
    access: stored[ACCESS_KEY] || emptyAccessState(),
    folder
  };
}

async function getStateForPopup() {
  const state = await getState();
  if (!state.running || runningPromise || startingBatch) return state;

  state.running = false;
  state.finishedAt = Date.now();
  state.summary = "上一次任务已中断，请重新开始未完成的项目。";
  state.items = state.items.map((item) => {
    if (!["queued", "resolving", "checking", "downloading"].includes(item.status)) return item;
    return {
      ...item,
      status: "failed",
      stage: "已中断",
      message: "扩展后台任务已中断；请重新开始该项目。"
    };
  });
  await setState(state);
  return state;
}

async function setState(state) {
  await chrome.storage.local.set({ [STORAGE_KEY]: state });
  chrome.runtime.sendMessage({ type: "STATE_UPDATED", state }).catch(() => {});
}

function emptyState() {
  return {
    batchId: null,
    running: false,
    startedAt: null,
    finishedAt: null,
    summary: "等待新批次",
    items: []
  };
}

function emptyAccessState() {
  return {
    status: "unknown",
    domain: "",
    message: "尚未通过实际 PDF 请求验证机构访问。",
    checkedAt: null
  };
}

function launchExclusive(task, sendResponse, busyMessage) {
  if (runningPromise || startingBatch) {
    sendResponse({ ok: false, error: busyMessage });
    return false;
  }

  startingBatch = true;
  Promise.resolve()
    .then(task)
    .then(() => sendResponse({ ok: true }))
    .catch((error) => sendResponse({ ok: false, error: readableError(error) }))
    .finally(() => {
      startingBatch = false;
    });
  return true;
}

function readableError(error) {
  if (!error) return "发生未知错误。";
  if (typeof error === "string") return error;
  return error.message || String(error);
}

function isWebUrl(value) {
  try {
    return ["https:", "http:"].includes(new URL(value).protocol);
  } catch (_error) {
    return false;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function abortError() {
  return new DOMException("任务已停止。", "AbortError");
}
