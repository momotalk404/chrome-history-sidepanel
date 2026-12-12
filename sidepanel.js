'use strict';

const PAGE_SIZE = 80;
const SEARCH_DEBOUNCE_MS = 160;
const OPEN_MODE_KEY = 'timeline_history_open_mode';
const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

const searchInput = document.getElementById('searchInput');
const clearSearchBtn = document.getElementById('clearSearchBtn');
const openModeBtn = document.getElementById('openModeBtn');
const openModeLabel = document.getElementById('openModeLabel');
const timelineContainer = document.getElementById('timelineContainer');
const timelineList = document.getElementById('timelineList');
const emptyState = document.getElementById('emptyState');
const emptyText = document.getElementById('emptyText');
const statusBar = document.getElementById('statusBar');
const statusText = document.getElementById('statusText');
const scrollSentinel = document.getElementById('scrollSentinel');

const state = {
  query: '',
  openMode: loadOpenMode(), // 'current' | 'new'
  cursorEndTime: undefined,
  isLoading: false,
  hasMore: true,
  requestId: 0,
  renderedItems: new Map(), // url -> HTMLElement
  dateGroups: new Map(), // dateKey -> { section, itemsContainer }
};

let searchTimer = null;
let sentinelObserver = null;

function loadOpenMode() {
  try {
    const saved = localStorage.getItem(OPEN_MODE_KEY);
    return saved === 'new' ? 'new' : 'current';
  } catch {
    return 'current';
  }
}

function saveOpenMode(mode) {
  try {
    localStorage.setItem(OPEN_MODE_KEY, mode);
  } catch {
    // 忽略存储不可用错误
  }
}

function pad2(num) {
  return String(num).padStart(2, '0');
}

function getDateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function formatDateHeading(timestamp) {
  const target = new Date(timestamp);
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const targetStart = new Date(target.getFullYear(), target.getMonth(), target.getDate());
  const diffDays = Math.round((todayStart - targetStart) / 86400000);

  if (diffDays === 0) return '今天';
  if (diffDays === 1) return '昨天';

  const month = target.getMonth() + 1;
  const day = target.getDate();
  const weekday = WEEKDAYS[target.getDay()];

  if (target.getFullYear() === now.getFullYear()) {
    return `${month}月${day}日 ${weekday}`;
  }
  return `${target.getFullYear()}年${month}月${day}日 ${weekday}`;
}

function formatTime(timestamp) {
  const date = new Date(timestamp);
  return `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatDomain(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.host;
    }
    if (parsed.protocol === 'file:') {
      const decoded = decodeURIComponent(parsed.pathname);
      const fileName = decoded.split('/').filter(Boolean).pop();
      return fileName ? `本地文件 · ${fileName}` : '本地文件';
    }
    return parsed.hostname ? `${parsed.protocol}//${parsed.hostname}` : url;
  } catch {
    return url;
  }
}

function getFaviconUrl(pageUrl) {
  const url = new URL(chrome.runtime.getURL('/_favicon/'));
  url.searchParams.set('pageUrl', pageUrl);
  url.searchParams.set('size', '32');
  return url.toString();
}

function createSvgIcon(type) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('aria-hidden', 'true');

  if (type === 'globe') {
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.classList.add('favicon-fallback');
    const circle = document.createElementNS(ns, 'circle');
    circle.setAttribute('cx', '8');
    circle.setAttribute('cy', '8');
    circle.setAttribute('r', '5.75');
    circle.setAttribute('stroke', 'currentColor');
    circle.setAttribute('stroke-width', '1.25');

    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M2.5 8h11M8 2.25c1.6 1.55 2.4 3.47 2.4 5.75S9.6 12.2 8 13.75C6.4 12.2 5.6 10.28 5.6 8S6.4 3.8 8 2.25Z');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '1.2');
    svg.append(circle, path);
    return svg;
  }

  svg.setAttribute('viewBox', '0 0 16 16');
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.45');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');

  if (type === 'new-tab') {
    path.setAttribute('d', 'M9.5 2.5h4v4M13.2 2.8L7.5 8.5M12 9v3.2a1.3 1.3 0 0 1-1.3 1.3H3.8A1.3 1.3 0 0 1 2.5 12.2V5.3A1.3 1.3 0 0 1 3.8 4H7');
  } else if (type === 'current-tab') {
    path.setAttribute('d', 'M3 8h9.5M9 4.5L12.5 8 9 11.5');
  } else if (type === 'delete') {
    path.setAttribute('d', 'M4.5 4.5l7 7M11.5 4.5l-7 7');
  }

  svg.append(path);
  return svg;
}

async function openInCurrentTab(url) {
  try {
    const [activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (activeTab && typeof activeTab.id === 'number') {
      await chrome.tabs.update(activeTab.id, { url });
      return;
    }
  } catch (error) {
    console.warn('当前标签页打开失败，已回退到新标签页:', error);
  }
  await openInNewTab(url, true);
}

async function openInNewTab(url, active = true) {
  try {
    await chrome.tabs.create({ url, active });
  } catch (error) {
    console.error('打开链接失败:', error);
  }
}

function updateOpenModeUI() {
  const isNew = state.openMode === 'new';
  openModeBtn.dataset.mode = state.openMode;
  openModeLabel.textContent = isNew ? '新标签' : '当前页';
  openModeBtn.title = isNew
    ? '点击链接默认在新标签页打开（点击切换为当前标签页）'
    : '点击链接默认在当前标签页打开（点击切换为新标签页）';

  document.querySelectorAll('.alt-open-btn').forEach((btn) => {
    configureAltOpenButton(btn);
  });
}

function configureAltOpenButton(btn) {
  const altToCurrent = state.openMode === 'new';
  const label = altToCurrent ? '在当前标签页打开' : '在新标签页打开';
  btn.title = label;
  btn.setAttribute('aria-label', label);
  btn.replaceChildren(createSvgIcon(altToCurrent ? 'current-tab' : 'new-tab'));
}

function getOrCreateDateGroup(timestamp, prepend = false) {
  const date = new Date(timestamp);
  const dateKey = getDateKey(date);
  const existing = state.dateGroups.get(dateKey);
  if (existing) {
    return existing;
  }

  const section = document.createElement('section');
  section.className = 'date-group';
  section.dataset.dateKey = dateKey;

  const heading = document.createElement('div');
  heading.className = 'date-header';
  heading.textContent = formatDateHeading(timestamp);

  const itemsContainer = document.createElement('div');
  itemsContainer.className = 'date-items';

  section.append(heading, itemsContainer);

  if (prepend && timelineList.firstChild) {
    timelineList.insertBefore(section, timelineList.firstChild);
  } else {
    timelineList.append(section);
  }

  const group = { section, itemsContainer };
  state.dateGroups.set(dateKey, group);
  return group;
}

function createHistoryElement(item) {
  const url = item.url || '';
  const visitTime = item.lastVisitTime || Date.now();
  const titleText = (item.title || '').trim() || formatDomain(url) || url;
  const domainText = formatDomain(url);
  const timeText = formatTime(visitTime);

  const row = document.createElement('div');
  row.className = 'history-item';
  row.dataset.url = url;

  const link = document.createElement('a');
  link.className = 'history-link';
  link.href = url;
  link.title = `${titleText}\n${url}`;

  // 图标容器（优先使用 Chrome favicon API，加载失败回退至内置 SVG）
  const faviconWrap = document.createElement('span');
  faviconWrap.className = 'favicon-wrap';

  const fallbackIcon = createSvgIcon('globe');
  fallbackIcon.hidden = true;

  const faviconImg = document.createElement('img');
  faviconImg.className = 'favicon-img';
  faviconImg.alt = '';
  faviconImg.loading = 'lazy';
  faviconImg.decoding = 'async';
  faviconImg.src = getFaviconUrl(url);
  faviconImg.addEventListener('error', () => {
    faviconImg.hidden = true;
    fallbackIcon.hidden = false;
  });

  faviconWrap.append(faviconImg, fallbackIcon);

  // 标题与域名
  const body = document.createElement('span');
  body.className = 'item-body';

  const titleEl = document.createElement('span');
  titleEl.className = 'item-title';
  titleEl.textContent = titleText;

  const domainEl = document.createElement('span');
  domainEl.className = 'item-domain';
  domainEl.textContent = domainText;

  body.append(titleEl, domainEl);

  // 具体访问时间（HH:mm）
  const timeEl = document.createElement('time');
  timeEl.className = 'item-time';
  timeEl.textContent = timeText;
  timeEl.dateTime = new Date(visitTime).toISOString();

  link.append(faviconWrap, body, timeEl);

  link.addEventListener('click', (event) => {
    event.preventDefault();
    const forceNewTab = event.ctrlKey || event.metaKey || event.shiftKey;
    if (forceNewTab) {
      openInNewTab(url, event.shiftKey);
      return;
    }
    if (state.openMode === 'new') {
      openInNewTab(url, true);
    } else {
      openInCurrentTab(url);
    }
  });

  link.addEventListener('auxclick', (event) => {
    if (event.button === 1) {
      event.preventDefault();
      openInNewTab(url, false);
    }
  });

  // 悬停操作区：另一种方式打开 + 删除
  const actions = document.createElement('div');
  actions.className = 'item-actions';

  const altOpenBtn = document.createElement('button');
  altOpenBtn.className = 'action-btn alt-open-btn';
  altOpenBtn.type = 'button';
  configureAltOpenButton(altOpenBtn);
  altOpenBtn.addEventListener('click', (event) => {
    event.stopPropagation();
    if (state.openMode === 'new') {
      openInCurrentTab(url);
    } else {
      openInNewTab(url, true);
    }
  });

  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'action-btn delete-btn';
  deleteBtn.type = 'button';
  deleteBtn.title = '删除此条记录';
  deleteBtn.setAttribute('aria-label', '删除此条记录');
  deleteBtn.append(createSvgIcon('delete'));
  deleteBtn.addEventListener('click', async (event) => {
    event.stopPropagation();
    deleteBtn.disabled = true;
    try {
      await chrome.history.deleteUrl({ url });
      removeItemFromDom(url, true);
    } catch (error) {
      deleteBtn.disabled = false;
      console.error('删除历史记录失败:', error);
    }
  });

  actions.append(altOpenBtn, deleteBtn);
  row.append(link, actions);
  return row;
}

function removeItemFromDom(url, animate = false) {
  const row = state.renderedItems.get(url);
  if (!row) return;

  state.renderedItems.delete(url);

  const finalize = () => {
    const groupSection = row.closest('.date-group');
    row.remove();
    if (groupSection) {
      const itemsContainer = groupSection.querySelector('.date-items');
      if (itemsContainer && itemsContainer.childElementCount === 0) {
        state.dateGroups.delete(groupSection.dataset.dateKey);
        groupSection.remove();
      }
    }
    syncEmptyAndStatusUI();
  };

  if (animate) {
    row.classList.add('removing');
    window.setTimeout(finalize, 130);
  } else {
    finalize();
  }
}

function syncEmptyAndStatusUI() {
  const count = state.renderedItems.size;

  if (state.isLoading && count === 0) {
    emptyState.hidden = true;
    statusBar.hidden = false;
    statusText.textContent = '正在加载…';
    return;
  }

  if (count === 0) {
    emptyState.hidden = false;
    emptyText.textContent = state.query ? '未找到匹配的历史记录' : '暂无浏览历史';
    statusBar.hidden = true;
    return;
  }

  emptyState.hidden = true;
  if (state.isLoading) {
    statusBar.hidden = false;
    statusText.textContent = '正在加载更多…';
  } else if (!state.hasMore) {
    statusBar.hidden = false;
    statusText.textContent = '已显示全部记录';
  } else {
    statusBar.hidden = true;
  }
}

function resetAndLoad() {
  state.requestId += 1;
  state.cursorEndTime = undefined;
  state.hasMore = true;
  state.isLoading = false;
  state.renderedItems.clear();
  state.dateGroups.clear();
  timelineList.replaceChildren();
  timelineContainer.scrollTop = 0;
  loadMore();
}

async function loadMore() {
  if (state.isLoading || !state.hasMore) return;

  const currentRequestId = state.requestId;
  state.isLoading = true;
  syncEmptyAndStatusUI();

  try {
    let appended = 0;
    let attempts = 0;

    while (appended === 0 && state.hasMore && attempts < 5) {
      attempts += 1;
      const searchOptions = {
        text: state.query,
        startTime: 0,
        maxResults: PAGE_SIZE,
      };
      if (typeof state.cursorEndTime === 'number') {
        searchOptions.endTime = state.cursorEndTime;
      }

      const items = await chrome.history.search(searchOptions);
      if (currentRequestId !== state.requestId) return;

      if (!items || items.length === 0) {
        state.hasMore = false;
        break;
      }

      let minVisitTime = Infinity;
      for (const item of items) {
        const visitTime = typeof item.lastVisitTime === 'number' ? item.lastVisitTime : 0;
        if (visitTime < minVisitTime) {
          minVisitTime = visitTime;
        }
        if (!item.url || state.renderedItems.has(item.url)) {
          continue;
        }
        const group = getOrCreateDateGroup(visitTime);
        const element = createHistoryElement(item);
        group.itemsContainer.append(element);
        state.renderedItems.set(item.url, element);
        appended += 1;
      }

      if (items.length < PAGE_SIZE || !Number.isFinite(minVisitTime) || minVisitTime <= 0) {
        state.hasMore = false;
        break;
      }

      if (appended === 0) {
        // 避免同时间戳边界卡死，手动回退 1ms 继续向更早历史分页
        state.cursorEndTime = Math.floor(minVisitTime) - 1;
        if (state.cursorEndTime <= 0) {
          state.hasMore = false;
          break;
        }
      } else {
        state.cursorEndTime = minVisitTime;
      }
    }
  } catch (error) {
    console.error('加载历史记录失败:', error);
    state.hasMore = false;
  } finally {
    if (currentRequestId === state.requestId) {
      state.isLoading = false;
      syncEmptyAndStatusUI();
      maybeFillViewport();
    }
  }
}

function maybeFillViewport() {
  if (!state.hasMore || state.isLoading) return;
  const sentinelRect = scrollSentinel.getBoundingClientRect();
  const containerRect = timelineContainer.getBoundingClientRect();
  if (sentinelRect.top <= containerRect.bottom + 180) {
    loadMore();
  }
}

function setupScrollObserver() {
  sentinelObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          loadMore();
        }
      }
    },
    {
      root: timelineContainer,
      rootMargin: '200px 0px',
    }
  );
  sentinelObserver.observe(scrollSentinel);
}

function bindEvents() {
  searchInput.addEventListener('input', () => {
    const value = searchInput.value.trim();
    clearSearchBtn.hidden = searchInput.value.length === 0;

    if (searchTimer) {
      window.clearTimeout(searchTimer);
    }
    searchTimer = window.setTimeout(() => {
      if (value !== state.query) {
        state.query = value;
        resetAndLoad();
      }
    }, SEARCH_DEBOUNCE_MS);
  });

  clearSearchBtn.addEventListener('click', () => {
    searchInput.value = '';
    clearSearchBtn.hidden = true;
    searchInput.focus();
    if (state.query !== '') {
      state.query = '';
      resetAndLoad();
    }
  });

  openModeBtn.addEventListener('click', () => {
    state.openMode = state.openMode === 'current' ? 'new' : 'current';
    saveOpenMode(state.openMode);
    updateOpenModeUI();
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === '/' && document.activeElement !== searchInput) {
      event.preventDefault();
      searchInput.focus();
      searchInput.select();
    } else if (event.key === 'Escape' && searchInput.value.length > 0) {
      event.preventDefault();
      clearSearchBtn.click();
    }
  });

  // 实时同步新增访问记录（仅在未处于搜索过滤时无感置顶）
  chrome.history.onVisited.addListener((historyItem) => {
    if (state.query !== '' || !historyItem || !historyItem.url) return;

    removeItemFromDom(historyItem.url, false);

    const visitTime = historyItem.lastVisitTime || Date.now();
    const group = getOrCreateDateGroup(visitTime, true);
    const element = createHistoryElement(historyItem);
    group.itemsContainer.prepend(element);
    state.renderedItems.set(historyItem.url, element);
    syncEmptyAndStatusUI();
  });

  // 实时同步外部删除历史记录
  chrome.history.onVisitRemoved.addListener((removed) => {
    if (removed.allHistory) {
      resetAndLoad();
      return;
    }
    if (Array.isArray(removed.urls)) {
      for (const url of removed.urls) {
        removeItemFromDom(url, false);
      }
    }
  });
}

function init() {
  updateOpenModeUI();
  bindEvents();
  setupScrollObserver();
  resetAndLoad();
}

init();
