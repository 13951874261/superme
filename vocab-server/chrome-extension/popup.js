'use strict';

(function () {
  const DEFAULT_SERVER_BASE = 'https://app.liujingzhuwo.site';

  const els = {
    sessionBadge: document.getElementById('sessionBadge'),
    authSection: document.getElementById('authSection'),
    openLoginBtn: document.getElementById('openLoginBtn'),
    refreshSessionBtn: document.getElementById('refreshSessionBtn'),
    platformTag: document.getElementById('platformTag'),
    durationText: document.getElementById('durationText'),
    videoTitle: document.getElementById('videoTitle'),
    trackWrap: document.getElementById('trackWrap'),
    trackSelect: document.getElementById('trackSelect'),
    hintText: document.getElementById('hintText'),
    primaryActionBtn: document.getElementById('primaryActionBtn'),
    openAppBtn: document.getElementById('openAppBtn'),
    feedback: document.getElementById('feedback'),
  };

  const state = {
    serverBase: DEFAULT_SERVER_BASE,
    authenticated: false,
    tabId: null,
    page: null,
    busy: false,
  };

  function formatDuration(sec) {
    const n = Math.max(0, Math.round(Number(sec) || 0));
    if (!n) return '';
    const m = Math.floor(n / 60);
    const s = n % 60;
    return `${m}:${String(s).padStart(2, '0')}`;
  }

  function sendMessage(msg) {
    return new Promise((resolve) => {
      chrome.runtime.sendMessage(msg, (resp) => {
        if (chrome.runtime.lastError) {
          resolve({ ok: false, error: chrome.runtime.lastError.message || '扩展通信失败' });
          return;
        }
        resolve(resp || { ok: false, error: '未收到响应' });
      });
    });
  }

  function showFeedback(text, kind) {
    els.feedback.textContent = text;
    els.feedback.classList.remove('hidden', 'feedback-ok', 'feedback-err');
    els.feedback.classList.add(kind === 'ok' ? 'feedback-ok' : 'feedback-err');
  }

  function hideFeedback() {
    els.feedback.classList.add('hidden');
  }

  function setPrimaryButton(label, disabled) {
    els.primaryActionBtn.textContent = label;
    els.primaryActionBtn.disabled = Boolean(disabled);
  }

  function updateSessionUI(resp) {
    if (resp && resp.serverBase) state.serverBase = resp.serverBase;
    if (resp && resp.ok && resp.authenticated) {
      state.authenticated = true;
      els.sessionBadge.textContent = resp.userId ? `已登录 · ${resp.userId}` : '已登录';
      els.sessionBadge.className = 'badge badge-ok';
      els.authSection.classList.add('hidden');
    } else {
      state.authenticated = false;
      els.sessionBadge.textContent = '未登录';
      els.sessionBadge.className = 'badge badge-warn';
      els.authSection.classList.remove('hidden');
    }
    syncActionState();
  }

  function syncActionState() {
    if (state.busy) return;
    const page = state.page;
    if (!page) {
      setPrimaryButton('检测中…', true);
      return;
    }

    const tracks = Array.isArray(page.tracks) ? page.tracks : [];
    if (page.platform === 'unsupported') {
      els.platformTag.textContent = '非视频页';
      els.platformTag.className = 'tag';
      els.videoTitle.textContent = '请在 YouTube 或 B 站视频播放页打开本插件';
      els.durationText.textContent = '';
      els.trackWrap.classList.add('hidden');
      els.hintText.textContent = '打开任意 YouTube / B 站视频页后重新点击右上角插件图标即可一键采集。';
      els.hintText.classList.remove('hidden');
      setPrimaryButton('打开 Super-Agent', false);
      return;
    }

    if (page.platform === 'youtube') {
      els.platformTag.textContent = 'YouTube';
      els.platformTag.className = 'tag tag-yt';
    } else {
      els.platformTag.textContent = '哔哩哔哩';
      els.platformTag.className = 'tag tag-bili';
    }

    els.videoTitle.textContent = page.title || '未命名视频';
    els.durationText.textContent = formatDuration(page.durationSec);

    if (tracks.length > 0) {
      els.trackSelect.innerHTML = '';
      tracks.forEach((t, idx) => {
        const opt = document.createElement('option');
        opt.value = String(idx);
        opt.textContent = t.label || t.languageCode || `字幕 ${idx + 1}`;
        els.trackSelect.appendChild(opt);
      });
      els.trackWrap.classList.toggle('hidden', tracks.length <= 1);
      els.hintText.textContent = tracks.length === 1
        ? `已检测到字幕：${tracks[0].label}`
        : `共检测到 ${tracks.length} 条字幕轨道，默认优先英文。`;
      els.hintText.classList.remove('hidden');
      setPrimaryButton('一键采集并提纯', !state.authenticated);
      return;
    }

    els.trackWrap.classList.add('hidden');
    if (page.platform === 'bilibili' && page.canServerAcquire) {
      els.hintText.textContent = '当前 B 站视频未检测到可用字幕，可一键发送给服务端提取音频并入库。';
      els.hintText.classList.remove('hidden');
      setPrimaryButton('一键发送到服务端提取音频', !state.authenticated);
    } else {
      els.hintText.textContent = '当前 YouTube 视频未检测到可用字幕。可在网页端直接拖入本地音频或字幕文件（.mp3 / .m4a / .srt）。';
      els.hintText.classList.remove('hidden');
      setPrimaryButton('打开媒体导入页', false);
    }
  }

  async function inspectActiveTab() {
    const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
    const tab = tabs && tabs[0];
    if (!tab || !tab.id || !/^https?:\/\//i.test(String(tab.url || ''))) {
      state.page = { platform: 'unsupported', tracks: [] };
      syncActionState();
      return;
    }
    state.tabId = tab.id;
    try {
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        files: ['content-extract.js'],
        world: 'MAIN',
      });
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        world: 'MAIN',
        func: () => (window.__SUPER_AGENT_EXT__ ? window.__SUPER_AGENT_EXT__.inspectCurrentPage() : null),
      });
      const page = results && results[0] && results[0].result;
      state.page = page || { platform: 'unsupported', tracks: [] };
    } catch {
      state.page = { platform: 'unsupported', tracks: [] };
      showFeedback('无法读取当前页面内容，请刷新视频页后重试。', 'err');
    }
    syncActionState();
  }

  async function onPrimaryClick() {
    if (state.busy || !state.page) return;
    hideFeedback();

    const page = state.page;
    const tracks = Array.isArray(page.tracks) ? page.tracks : [];
    const needOpenSite = page.platform === 'unsupported'
      || (page.platform === 'youtube' && tracks.length === 0);
    if (needOpenSite) {
      chrome.tabs.create({ url: state.serverBase });
      return;
    }

    if (!state.authenticated) {
      showFeedback('请先点击上方「前往登录」，登录后再采集。', 'err');
      return;
    }

    state.busy = true;
    els.openAppBtn.classList.add('hidden');
    try {
      if (tracks.length > 0) {
        const selectedIdx = Number(els.trackSelect.value || 0);
        const track = tracks[selectedIdx] || tracks[0];
        setPrimaryButton('正在提取字幕…', true);

        const execRes = await chrome.scripting.executeScript({
          target: { tabId: state.tabId },
          world: 'MAIN',
          args: [track],
          func: async (t) => {
            if (!window.__SUPER_AGENT_EXT__) return { ok: false, error: '页面采集脚本未就绪' };
            try {
              const text = await window.__SUPER_AGENT_EXT__.fetchTrackText(t);
              return { ok: true, text };
            } catch (e) {
              return { ok: false, error: (e && e.message) || '读取字幕失败' };
            }
          },
        });
        const extracted = execRes && execRes[0] && execRes[0].result;
        if (!extracted || !extracted.ok || !extracted.text || extracted.text.length < 20) {
          throw new Error((extracted && extracted.error) || '未提取到有效字幕内容，可尝试打开视频右侧「内容转文字」面板后重试。');
        }

        setPrimaryButton('正在入库并启动提纯…', true);
        const resp = await sendMessage({
          type: 'IMPORT_AND_PROCESS',
          payload: {
            title: page.title,
            text: extracted.text,
            sourceUrl: page.sourceUrl,
            durationSec: page.durationSec,
            sourceType: 'chrome_extension',
          },
        });
        if (!resp.ok) {
          if (resp.code === 'AUTH_REQUIRED') {
            updateSessionUI({ ok: true, authenticated: false, serverBase: resp.serverBase });
          }
          throw new Error(resp.error || '提交失败，请稍后重试。');
        }
        const shortTask = resp.taskId ? `（任务 ${resp.taskId.slice(0, 18)}…）` : '';
        showFeedback(`已采集 ${extracted.text.length} 字并开始提纯${shortTask}。`, 'ok');
        els.openAppBtn.classList.remove('hidden');
      } else if (page.platform === 'bilibili' && page.canServerAcquire) {
        setPrimaryButton('正在发送到服务端…', true);
        const resp = await sendMessage({
          type: 'ACQUIRE_SERVER_AUDIO',
          payload: {
            url: page.sourceUrl,
            titleHint: page.title,
          },
        });
        if (!resp.ok) {
          if (resp.code === 'AUTH_REQUIRED') {
            updateSessionUI({ ok: true, authenticated: false, serverBase: resp.serverBase });
          }
          throw new Error(resp.error || '发送失败，请稍后重试。');
        }
        showFeedback('已交由服务端提取 B 站音频（约 3~10 秒就绪），请在网页端查看并点击「转写并提纯」。', 'ok');
        els.openAppBtn.classList.remove('hidden');
      }
    } catch (err) {
      showFeedback(err && err.message ? err.message : '采集失败，请重试。', 'err');
    } finally {
      state.busy = false;
      syncActionState();
    }
  }

  els.openLoginBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: state.serverBase });
  });

  els.openAppBtn.addEventListener('click', () => {
    chrome.tabs.create({ url: state.serverBase });
  });

  els.refreshSessionBtn.addEventListener('click', async () => {
    els.sessionBadge.textContent = '检查中…';
    els.sessionBadge.className = 'badge badge-loading';
    const resp = await sendMessage({ type: 'CHECK_SESSION' });
    updateSessionUI(resp);
  });

  els.primaryActionBtn.addEventListener('click', () => {
    void onPrimaryClick();
  });

  Promise.all([
    sendMessage({ type: 'CHECK_SESSION' }).then(updateSessionUI),
    inspectActiveTab(),
  ]);
})();
