const PLAYER_TOKEN_KEY = "oscarPartyPlayerToken";
const POLYMARKET_EMBED_CREATOR =
  "0xE9783a44734F00b87C9861372327809eD71b6774-1766470563592";
const LEADERBOARD_WINDOW_MS = 3 * 60 * 1000;
const LEADERBOARD_HISTORY_LIMIT = 220;
const LEADERBOARD_TICK_MS = 1000;
const LEADERBOARD_COLORS = [
  "#4ce0b3",
  "#fcbf49",
  "#ff715b",
  "#93c5fd",
  "#34d399",
  "#f59e0b",
  "#c084fc",
  "#22d3ee",
  "#fb7185",
  "#a3e635"
];

const appState = {
  token: localStorage.getItem(PLAYER_TOKEN_KEY) || "",
  tradingOpen: true,
  lastSyncAt: null,
  markets: [],
  marketSearchQuery: "",
  marketTagFilters: [],
  leaderboard: [],
  leaderboardHistory: [],
  player: null,
  activeTab: "dashboard",
  activeMarketId: null,
  activeMarketDetail: null
};

const elements = {
  loginOverlay: document.getElementById("loginOverlay"),
  loginForm: document.getElementById("loginForm"),
  nameInput: document.getElementById("nameInput"),
  loginFeedback: document.getElementById("loginFeedback"),
  walletStrip: document.getElementById("walletStrip"),
  walletValue: document.getElementById("walletValue"),
  cashValue: document.getElementById("cashValue"),
  holdingsValue: document.getElementById("holdingsValue"),
  tradeCount: document.getElementById("tradeCount"),
  tabBar: document.getElementById("tabBar"),
  tabButtons: Array.from(document.querySelectorAll(".tab-btn")),
  dashboardPanel: document.getElementById("dashboardPanel"),
  leaderboardPanel: document.getElementById("leaderboardPanel"),
  marketSearchInput: document.getElementById("marketSearchInput"),
  marketTagFilters: document.getElementById("marketTagFilters"),
  clearMarketFiltersBtn: document.getElementById("clearMarketFiltersBtn"),
  marketFilterMeta: document.getElementById("marketFilterMeta"),
  marketGrid: document.getElementById("marketGrid"),
  leaderboardBody: document.getElementById("leaderboardBody"),
  leaderboardTrendChart: document.getElementById("leaderboardTrendChart"),
  leaderboardVizMeta: document.getElementById("leaderboardVizMeta"),
  walletBarRace: document.getElementById("walletBarRace"),
  tradeStatusChip: document.getElementById("tradeStatusChip"),
  syncStatus: document.getElementById("syncStatus"),
  marketModal: document.getElementById("marketModal"),
  closeMarketModal: document.getElementById("closeMarketModal"),
  modalMarketTitle: document.getElementById("modalMarketTitle"),
  modalMarketLink: document.getElementById("modalMarketLink"),
  modalHoldings: document.getElementById("modalHoldings"),
  marketEmbedWrap: document.getElementById("marketEmbedWrap"),
  fallbackChartWrap: document.getElementById("fallbackChartWrap"),
  outcomeSelect: document.getElementById("outcomeSelect"),
  sideSelect: document.getElementById("sideSelect"),
  amountInput: document.getElementById("amountInput"),
  tradeForm: document.getElementById("tradeForm"),
  tradeSubmitBtn: document.getElementById("tradeSubmitBtn"),
  tradeFeedback: document.getElementById("tradeFeedback"),
  marketChart: document.getElementById("marketChart")
};

let socket = null;
let marketChart = null;
let leaderboardChart = null;
let leaderboardTickIntervalId = null;
const leaderboardColorByPlayerId = new Map();

function money(value) {
  return `$${Number(value || 0).toFixed(2)}`;
}

function cents(value) {
  return `${(Number(value || 0) * 100).toFixed(1)}¢`;
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function normalizeTag(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeTagKey(value) {
  return normalizeTag(value).toLowerCase();
}

function marketTagsList(market) {
  if (!Array.isArray(market?.tags)) {
    return [];
  }
  const seen = new Set();
  const tags = [];
  market.tags.forEach((tag) => {
    const clean = normalizeTag(tag);
    if (!clean) {
      return;
    }
    const key = clean.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    tags.push(clean);
  });
  return tags;
}

function marketOutcomesList(market) {
  const seen = new Set();
  const normalized = [];
  const rawOutcomes = Array.isArray(market?.outcomes) ? market.outcomes : [];
  rawOutcomes.forEach((outcome) => {
    const label = String(outcome ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!label) {
      return;
    }
    const key = label.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    normalized.push(label);
  });

  if (normalized.length) {
    return normalized;
  }
  if (market?.prices && typeof market.prices === "object") {
    return Object.keys(market.prices);
  }
  return ["Yes", "No"];
}

function outcomePillsHtml(market, limit = 4) {
  const outcomes = marketOutcomesList(market);
  const visible = outcomes.slice(0, limit);
  const pills = visible.map(
    (outcome) => `
      <span class="price-pill">
        <span class="outcome-label">${escapeHtml(outcome)}</span>
        <strong>${cents(market?.prices?.[outcome])}</strong>
      </span>
    `
  );

  if (outcomes.length > visible.length) {
    pills.push(
      `<span class="price-pill price-pill-muted">+${outcomes.length - visible.length} more</span>`
    );
  }

  return pills.join("");
}

function dashboardTagOptions(markets) {
  const seen = new Set();
  const tags = [];
  markets.forEach((market) => {
    marketTagsList(market).forEach((tag) => {
      const key = tag.toLowerCase();
      if (seen.has(key)) {
        return;
      }
      seen.add(key);
      tags.push(tag);
    });
  });

  return tags.sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
}

function filteredMarkets() {
  const search = String(appState.marketSearchQuery || "").trim().toLowerCase();
  const selectedTagKeys = new Set(
    Array.isArray(appState.marketTagFilters)
      ? appState.marketTagFilters.map(normalizeTagKey).filter(Boolean)
      : []
  );

  return appState.markets.filter((market) => {
    const tags = marketTagsList(market);
    const tagsLower = tags.map((tag) => normalizeTagKey(tag));
    const outcomeText = marketOutcomesList(market).join(" ");
    const searchable = `${market.title || ""} ${market.description || ""} ${outcomeText} ${tags.join(" ")}`.toLowerCase();

    const matchesSearch = !search || searchable.includes(search);
    const matchesTag =
      !selectedTagKeys.size || tagsLower.some((tag) => selectedTagKeys.has(tag));
    return matchesSearch && matchesTag;
  });
}

function renderMarketFilters() {
  const tags = dashboardTagOptions(appState.markets);
  const availableTagKeys = new Set(tags.map((tag) => normalizeTagKey(tag)));
  const selectedTagKeys = new Set(
    Array.isArray(appState.marketTagFilters)
      ? appState.marketTagFilters.map(normalizeTagKey).filter(Boolean)
      : []
  );
  appState.marketTagFilters = Array.from(selectedTagKeys).filter((tagKey) =>
    availableTagKeys.has(tagKey)
  );

  elements.marketSearchInput.value = appState.marketSearchQuery;

  if (!tags.length) {
    elements.marketTagFilters.innerHTML = '<span class="tag-filter-empty">No tags available.</span>';
  } else {
    const activeKeys = new Set(appState.marketTagFilters.map(normalizeTagKey));
    elements.marketTagFilters.innerHTML = tags
      .map((tag) => {
        const tagKey = normalizeTagKey(tag);
        const activeClass = activeKeys.has(tagKey) ? " is-active" : "";
        return `<button type="button" class="tag-filter-chip${activeClass}" data-tag-key="${escapeHtml(
          tagKey
        )}">${escapeHtml(tag)}</button>`;
      })
      .join("");
  }

  const visibleCount = filteredMarkets().length;
  const totalCount = appState.markets.length;
  const selectedCount = appState.marketTagFilters.length;
  const selectedText =
    selectedCount > 0 ? ` (${selectedCount} tag${selectedCount === 1 ? "" : "s"} selected)` : "";
  elements.marketFilterMeta.textContent = `Showing ${visibleCount} of ${totalCount} markets${selectedText}`;
  elements.clearMarketFiltersBtn.disabled =
    !appState.marketSearchQuery && !appState.marketTagFilters.length;
}

function syncText(isoTime) {
  if (!isoTime) {
    return "Waiting for first market sync...";
  }
  const date = new Date(isoTime);
  if (Number.isNaN(date.getTime())) {
    return "Sync time unavailable";
  }
  return `Last sync ${date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit"
  })}`;
}

async function apiFetch(url, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {})
  };
  if (appState.token) {
    headers.authorization = `Bearer ${appState.token}`;
  }
  const response = await fetch(url, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "Request failed");
  }
  return payload;
}

function setFeedback(node, message, kind = "") {
  node.textContent = message || "";
  node.classList.remove("error", "success");
  if (kind) {
    node.classList.add(kind);
  }
}

function pickLeaderboardColor(playerId) {
  if (leaderboardColorByPlayerId.has(playerId)) {
    return leaderboardColorByPlayerId.get(playerId);
  }
  const color = LEADERBOARD_COLORS[
    leaderboardColorByPlayerId.size % LEADERBOARD_COLORS.length
  ];
  leaderboardColorByPlayerId.set(playerId, color);
  return color;
}

function formatTimeLabel(timestamp) {
  return new Date(timestamp).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit"
  });
}

function snapshotLeaderboard(leaderboard) {
  if (!Array.isArray(leaderboard)) {
    return;
  }
  const entries = leaderboard.map((entry) => ({
    id: String(entry.id),
    name: entry.name,
    wallet: Number(entry.wallet || 0)
  }));

  entries.forEach((entry) => pickLeaderboardColor(entry.id));

  const snapshot = {
    ts: Date.now(),
    entries
  };

  const history = appState.leaderboardHistory;
  const previous = history[history.length - 1];
  if (previous && snapshot.ts - previous.ts < 400) {
    history[history.length - 1] = snapshot;
  } else {
    history.push(snapshot);
    if (history.length > LEADERBOARD_HISTORY_LIMIT) {
      history.splice(0, history.length - LEADERBOARD_HISTORY_LIMIT);
    }
  }
}

function applyState(payload) {
  appState.tradingOpen = payload.tradingOpen;
  appState.lastSyncAt = payload.lastSyncAt;
  appState.markets = Array.isArray(payload.markets) ? payload.markets : [];
  if (Array.isArray(payload.leaderboard)) {
    appState.leaderboard = payload.leaderboard;
    snapshotLeaderboard(payload.leaderboard);
  } else {
    appState.leaderboard = [];
  }
  appState.player = payload.player || appState.player;
}

function renderStatus() {
  elements.tradeStatusChip.textContent = appState.tradingOpen
    ? "Trading Open"
    : "Trading Closed";
  elements.tradeStatusChip.classList.toggle("closed", !appState.tradingOpen);
  elements.syncStatus.textContent = syncText(appState.lastSyncAt);
}

function renderWallet() {
  if (!appState.player) {
    return;
  }
  elements.walletValue.textContent = money(appState.player.wallet);
  elements.cashValue.textContent = money(appState.player.cash);
  elements.holdingsValue.textContent = money(appState.player.holdingsValue);
  elements.tradeCount.textContent = String(appState.player.tradeCount || 0);
}

function renderLeaderboard() {
  if (!appState.leaderboard.length) {
    elements.leaderboardBody.innerHTML =
      '<tr><td colspan="5">No players yet. Ask guests to join.</td></tr>';
    renderLeaderboardVisuals();
    return;
  }
  elements.leaderboardBody.innerHTML = appState.leaderboard
    .map((entry) => {
      const isMe = appState.player && entry.id === appState.player.id;
      return `
        <tr class="${isMe ? "me" : ""}">
          <td>${entry.rank}</td>
          <td>${entry.name}${isMe ? " (You)" : ""}</td>
          <td>${money(entry.wallet)}</td>
          <td>${money(entry.cash)}</td>
          <td>${entry.tradeCount}</td>
        </tr>
      `;
    })
    .join("");
  renderLeaderboardVisuals();
}

function getLeaderboardDeltaText(playerId) {
  const history = appState.leaderboardHistory;
  if (history.length < 2) {
    return { text: "Waiting for another tick...", trend: "" };
  }
  const currentSnapshot = history[history.length - 1];
  const previousSnapshot = history[history.length - 2];
  const current = currentSnapshot.entries.find((entry) => entry.id === playerId);
  const previous = previousSnapshot.entries.find((entry) => entry.id === playerId);
  if (!current || !previous) {
    return { text: "New on the board", trend: "" };
  }
  const delta = Number(current.wallet) - Number(previous.wallet);
  if (Math.abs(delta) < 0.01) {
    return { text: "Flat since last update", trend: "" };
  }
  const trend = delta > 0 ? "up" : "down";
  return {
    text: `${delta > 0 ? "+" : "-"}${money(Math.abs(delta))} since last update`,
    trend
  };
}

function renderWalletBarRace() {
  if (!appState.leaderboard.length) {
    elements.walletBarRace.innerHTML =
      '<p class="viz-meta">Wallet bars appear once players join.</p>';
    return;
  }

  const maxWallet = Math.max(
    1,
    ...appState.leaderboard.map((entry) => Number(entry.wallet || 0))
  );

  elements.walletBarRace.innerHTML = appState.leaderboard
    .map((entry) => {
      const isMe = appState.player && entry.id === appState.player.id;
      const share = Math.max(4, (Number(entry.wallet || 0) / maxWallet) * 100);
      const delta = getLeaderboardDeltaText(entry.id);
      return `
        <div class="wallet-race-row">
          <div class="wallet-race-head">
            <span class="wallet-race-name">${entry.rank}. ${entry.name}${
        isMe ? " (You)" : ""
      }</span>
            <span class="wallet-race-value">${money(entry.wallet)}</span>
          </div>
          <div class="wallet-race-track">
            <div class="wallet-race-fill ${isMe ? "me" : ""}" style="width: ${share}%;"></div>
          </div>
          <div class="wallet-race-delta ${delta.trend}">${delta.text}</div>
        </div>
      `;
    })
    .join("");
}

function buildLeaderboardTrendDatasets() {
  if (!appState.leaderboardHistory.length) {
    return { labels: [], datasets: [] };
  }

  const latestTs = appState.leaderboardHistory[appState.leaderboardHistory.length - 1].ts;
  const cutoffTs = latestTs - LEADERBOARD_WINDOW_MS;
  const visibleHistory = appState.leaderboardHistory.filter(
    (snapshot) => snapshot.ts >= cutoffTs
  );
  const chartHistory = visibleHistory.length
    ? visibleHistory
    : [appState.leaderboardHistory[appState.leaderboardHistory.length - 1]];

  const currentTop = appState.leaderboard.slice(0, 8).map((entry) => String(entry.id));
  if (appState.player && !currentTop.includes(appState.player.id)) {
    currentTop.push(appState.player.id);
  }

  const labels = chartHistory.map((snapshot) => formatTimeLabel(snapshot.ts));

  const datasets = currentTop.map((playerId) => {
    const playerName =
      appState.leaderboard.find((entry) => String(entry.id) === playerId)?.name ||
      appState.leaderboardHistory
        .slice()
        .reverse()
        .map((snapshot) =>
          snapshot.entries.find((entry) => entry.id === playerId)?.name
        )
        .find(Boolean) ||
      "Player";

    const color = pickLeaderboardColor(playerId);
    const data = chartHistory.map((snapshot) => {
      const entry = snapshot.entries.find((item) => item.id === playerId);
      return entry ? Number(entry.wallet.toFixed(2)) : null;
    });

    return {
      label: playerName,
      data,
      borderColor: color,
      backgroundColor: color,
      borderWidth: 2,
      pointRadius: 0,
      tension: 0.3,
      spanGaps: true
    };
  });

  return { labels, datasets };
}

function renderLeaderboardTrendChart() {
  const historyCount = appState.leaderboardHistory.length;
  elements.leaderboardVizMeta.textContent =
    historyCount > 1
      ? `Last 3 min (${historyCount} total ticks captured)`
      : "Collecting live points...";

  if (typeof Chart === "undefined" || !elements.leaderboardTrendChart) {
    elements.leaderboardVizMeta.textContent = "Chart unavailable on this device.";
    return;
  }

  const { labels, datasets } = buildLeaderboardTrendDatasets();

  if (!leaderboardChart) {
    leaderboardChart = new Chart(elements.leaderboardTrendChart, {
      type: "line",
      data: { labels, datasets },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: {
          mode: "nearest",
          intersect: false
        },
        plugins: {
          legend: {
            labels: {
              color: "#f8f7f1",
              boxWidth: 10,
              boxHeight: 10
            }
          }
        },
        scales: {
          y: {
            ticks: {
              color: "#c6d0dc",
              callback: (value) => `$${Number(value).toFixed(0)}`
            },
            grid: {
              color: "rgba(255,255,255,0.08)"
            }
          },
          x: {
            ticks: {
              color: "#c6d0dc",
              maxTicksLimit: 6
            },
            grid: {
              color: "rgba(255,255,255,0.06)"
            }
          }
        }
      }
    });
    return;
  }

  leaderboardChart.data.labels = labels;
  leaderboardChart.data.datasets = datasets;
  leaderboardChart.update("none");
}

function renderLeaderboardVisuals() {
  renderWalletBarRace();
  renderLeaderboardTrendChart();
}

function startLeaderboardTicker() {
  if (leaderboardTickIntervalId) {
    return;
  }
  leaderboardTickIntervalId = setInterval(() => {
    if (!appState.player || !appState.leaderboard.length) {
      return;
    }
    snapshotLeaderboard(appState.leaderboard);
    if (appState.activeTab === "leaderboard") {
      renderLeaderboardVisuals();
    }
  }, LEADERBOARD_TICK_MS);
}

function stopLeaderboardTicker() {
  if (!leaderboardTickIntervalId) {
    return;
  }
  clearInterval(leaderboardTickIntervalId);
  leaderboardTickIntervalId = null;
}

function renderMarkets() {
  renderMarketFilters();

  if (!appState.markets.length) {
    elements.marketGrid.innerHTML =
      '<article class="card"><h3>No tradable markets enabled yet.</h3><p>The admin can add markets in the admin panel.</p></article>';
    return;
  }

  const visibleMarkets = filteredMarkets();
  if (!visibleMarkets.length) {
    elements.marketGrid.innerHTML =
      '<article class="card"><h3>No markets match your filters.</h3><p>Try a different search term or clear the tag filter.</p></article>';
    return;
  }

  elements.marketGrid.innerHTML = visibleMarkets
    .map((market) => {
      const marketId = escapeHtml(market.id);
      const marketTitle = escapeHtml(market.title);
      return `
        <article class="market-card" data-market-id="${marketId}">
          <h3 class="market-title">${marketTitle}</h3>
          <div class="price-pills">
            ${outcomePillsHtml(market)}
          </div>
          <p class="my-holding">Your value: ${money(market.myValue || 0)}</p>
        </article>
      `;
    })
    .join("");

  Array.from(elements.marketGrid.querySelectorAll(".market-card")).forEach((card) => {
    card.addEventListener("click", () => openMarket(card.dataset.marketId));
  });
}

function renderTabState() {
  elements.dashboardPanel.classList.toggle(
    "hidden",
    appState.activeTab !== "dashboard"
  );
  elements.leaderboardPanel.classList.toggle(
    "hidden",
    appState.activeTab !== "leaderboard"
  );
  elements.tabButtons.forEach((button) => {
    button.classList.toggle("is-active", button.dataset.tab === appState.activeTab);
  });
}

function renderApp() {
  renderStatus();
  renderWallet();
  renderLeaderboard();
  renderMarkets();
  renderTabState();
}

function hideLogin() {
  elements.loginOverlay.classList.add("hidden");
  elements.walletStrip.classList.remove("hidden");
  elements.tabBar.classList.remove("hidden");
}

function showLogin() {
  elements.loginOverlay.classList.remove("hidden");
  elements.walletStrip.classList.add("hidden");
  elements.tabBar.classList.add("hidden");
}

function closeMarketModal() {
  appState.activeMarketId = null;
  appState.activeMarketDetail = null;
  elements.marketModal.classList.add("hidden");
  elements.marketEmbedWrap.innerHTML = "";
  elements.fallbackChartWrap.classList.add("hidden");
  if (marketChart) {
    marketChart.destroy();
    marketChart = null;
  }
}

function marketSlugFromDetail(detail) {
  const slug = String(detail?.slug || "").trim();
  if (slug && !slug.startsWith("fallback_")) {
    return slug;
  }
  const url = String(detail?.url || "");
  const match = url.match(/\/event\/([^/?#]+)/i);
  if (match?.[1]) {
    return match[1];
  }
  return "";
}

function renderPolymarketEmbed(detail) {
  elements.marketEmbedWrap.innerHTML = "";
  const slug = marketSlugFromDetail(detail);
  if (!slug) {
    return false;
  }

  const embed = document.createElement("polymarket-market-embed");
  embed.setAttribute("market", slug);
  embed.setAttribute("volume", "true");
  embed.setAttribute("chart", "true");
  embed.setAttribute("theme", "dark");
  if (POLYMARKET_EMBED_CREATOR) {
    embed.setAttribute("creator", POLYMARKET_EMBED_CREATOR);
  }

  elements.marketEmbedWrap.appendChild(embed);
  return true;
}

function renderMarketDetail() {
  const detail = appState.activeMarketDetail;
  if (!detail) {
    return;
  }

  elements.modalMarketTitle.textContent = detail.title;
  elements.modalMarketLink.href = detail.url || "https://polymarket.com";
  elements.modalHoldings.textContent = `Your Holdings: ${money(detail.myValue || 0)}`;
  elements.tradeSubmitBtn.disabled = !appState.tradingOpen;
  elements.tradeSubmitBtn.textContent = appState.tradingOpen
    ? "Place Trade"
    : "Trading Closed";

  const selectedOutcome = elements.outcomeSelect.value;
  const outcomes = marketOutcomesList(detail);
  elements.outcomeSelect.innerHTML = outcomes
    .map(
      (outcome) =>
        `<option value="${escapeHtml(outcome)}">${escapeHtml(outcome)}</option>`
    )
    .join("");
  if (selectedOutcome && outcomes.includes(selectedOutcome)) {
    elements.outcomeSelect.value = selectedOutcome;
  }

  const hasEmbed = renderPolymarketEmbed(detail);
  elements.marketEmbedWrap.classList.toggle("hidden", !hasEmbed);
  elements.fallbackChartWrap.classList.toggle("hidden", hasEmbed);
  if (hasEmbed) {
    if (marketChart) {
      marketChart.destroy();
      marketChart = null;
    }
    return;
  }

  const history = Array.isArray(detail.history) ? detail.history : [];
  const labels = history.map((entry) =>
    new Date(entry.ts).toLocaleTimeString([], {
      hour: "numeric",
      minute: "2-digit"
    })
  );

  const colorScale = [
    "#4ce0b3",
    "#fcbf49",
    "#ff715b",
    "#93c5fd",
    "#34d399",
    "#f59e0b"
  ];

  const datasets = outcomes.map((outcome, index) => ({
    label: outcome,
    data: history.map((entry) => Number((entry.prices?.[outcome] || 0) * 100)),
    borderColor: colorScale[index % colorScale.length],
    backgroundColor: colorScale[index % colorScale.length],
    borderWidth: 2,
    pointRadius: 0,
    tension: 0.3
  }));

  if (typeof Chart === "undefined") {
    setFeedback(
      elements.tradeFeedback,
      "Chart library unavailable, but trading still works.",
      "error"
    );
    return;
  }

  if (marketChart) {
    marketChart.destroy();
  }
  marketChart = new Chart(elements.marketChart, {
    type: "line",
    data: { labels, datasets },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: {
          labels: { color: "#f8f7f1" }
        }
      },
      scales: {
        y: {
          min: 0,
          max: 100,
          ticks: {
            callback: (value) => `${value}¢`,
            color: "#c6d0dc"
          },
          grid: { color: "rgba(255,255,255,0.08)" }
        },
        x: {
          ticks: { color: "#c6d0dc", maxTicksLimit: 6 },
          grid: { color: "rgba(255,255,255,0.06)" }
        }
      }
    }
  });
}

async function refreshMarketDetail() {
  if (!appState.activeMarketId) {
    return;
  }
  const detail = await apiFetch(`/api/markets/${encodeURIComponent(appState.activeMarketId)}`);
  appState.activeMarketDetail = detail;
  renderMarketDetail();
}

async function openMarket(marketId) {
  appState.activeMarketId = marketId;
  setFeedback(elements.tradeFeedback, "");
  elements.marketModal.classList.remove("hidden");
  try {
    await refreshMarketDetail();
  } catch (error) {
    setFeedback(elements.tradeFeedback, error.message, "error");
  }
}

async function handleLogin(event) {
  event.preventDefault();
  const name = elements.nameInput.value.trim();
  if (!name) {
    return;
  }
  setFeedback(elements.loginFeedback, "");
  try {
    const response = await apiFetch("/api/login", {
      method: "POST",
      body: JSON.stringify({ name })
    });
    appState.token = response.token;
    localStorage.setItem(PLAYER_TOKEN_KEY, response.token);
    applyState(response.state);
    hideLogin();
    startLeaderboardTicker();
    renderApp();
    startSocket();
  } catch (error) {
    setFeedback(elements.loginFeedback, error.message, "error");
  }
}

function resetAuth() {
  appState.token = "";
  appState.player = null;
  appState.markets = [];
  appState.marketSearchQuery = "";
  appState.marketTagFilters = [];
  appState.leaderboard = [];
  appState.lastSyncAt = null;
  appState.activeMarketId = null;
  appState.activeMarketDetail = null;
  appState.leaderboardHistory = [];
  leaderboardColorByPlayerId.clear();
  stopLeaderboardTicker();
  localStorage.removeItem(PLAYER_TOKEN_KEY);
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  if (leaderboardChart) {
    leaderboardChart.destroy();
    leaderboardChart = null;
  }
}

function startSocket() {
  if (socket || !appState.token) {
    return;
  }
  socket = io();

  socket.on("connect", () => {
    socket.emit("player:join", { token: appState.token });
  });

  socket.on("game:update", (payload) => {
    applyState({
      ...payload,
      player: appState.player
    });
    renderApp();
    if (appState.activeMarketId) {
      refreshMarketDetail().catch(() => {});
    }
  });

  socket.on("player:update", ({ player } = {}) => {
    if (player) {
      appState.player = player;
      renderWallet();
      renderLeaderboard();
      renderMarkets();
      if (appState.activeMarketDetail) {
        const matchingMarket = appState.markets.find(
          (market) => market.id === appState.activeMarketDetail.id
        );
        if (matchingMarket) {
          appState.activeMarketDetail.myValue = matchingMarket.myValue;
          elements.modalHoldings.textContent = `Your Holdings: ${money(
            matchingMarket.myValue || 0
          )}`;
        }
      }
    }
  });

  socket.on("auth:error", () => {
    resetAuth();
    showLogin();
  });

  socket.on("game:reset", () => {
    closeMarketModal();
    resetAuth();
    showLogin();
    renderApp();
    setFeedback(
      elements.loginFeedback,
      "Admin reset the game. Rejoin with your name to start again.",
      "success"
    );
  });
}

async function bootstrap() {
  try {
    const state = await apiFetch("/api/state");
    applyState(state);
    if (appState.token && state.player) {
      hideLogin();
      startLeaderboardTicker();
      startSocket();
    } else {
      showLogin();
    }
    renderApp();
  } catch (_error) {
    resetAuth();
    showLogin();
  }
}

elements.loginForm.addEventListener("submit", handleLogin);

elements.tabButtons.forEach((button) => {
  button.addEventListener("click", () => {
    appState.activeTab = button.dataset.tab;
    renderTabState();
  });
});

elements.marketSearchInput.addEventListener("input", (event) => {
  appState.marketSearchQuery = String(event.target.value || "");
  renderMarkets();
});

elements.marketTagFilters.addEventListener("click", (event) => {
  const button = event.target.closest("[data-tag-key]");
  if (!button) {
    return;
  }
  const tagKey = normalizeTagKey(button.dataset.tagKey || "");
  if (!tagKey) {
    return;
  }
  const selected = new Set(
    Array.isArray(appState.marketTagFilters)
      ? appState.marketTagFilters.map(normalizeTagKey).filter(Boolean)
      : []
  );
  if (selected.has(tagKey)) {
    selected.delete(tagKey);
  } else {
    selected.add(tagKey);
  }
  appState.marketTagFilters = Array.from(selected);
  renderMarkets();
});

elements.clearMarketFiltersBtn.addEventListener("click", () => {
  appState.marketSearchQuery = "";
  appState.marketTagFilters = [];
  renderMarkets();
});

elements.closeMarketModal.addEventListener("click", closeMarketModal);
elements.marketModal.addEventListener("click", (event) => {
  if (event.target === elements.marketModal) {
    closeMarketModal();
  }
});

elements.tradeForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!appState.activeMarketDetail) {
    return;
  }
  const payload = {
    marketId: appState.activeMarketDetail.id,
    outcome: elements.outcomeSelect.value,
    side: elements.sideSelect.value,
    amount: Number(elements.amountInput.value)
  };
  try {
    const response = await apiFetch("/api/trade", {
      method: "POST",
      body: JSON.stringify(payload)
    });
    applyState(response.state);
    renderApp();
    setFeedback(
      elements.tradeFeedback,
      `${response.trade.side.toUpperCase()} ${response.trade.outcome} for ${money(
        response.trade.amount
      )} @ ${cents(response.trade.price)}`,
      "success"
    );
    await refreshMarketDetail();
  } catch (error) {
    setFeedback(elements.tradeFeedback, error.message, "error");
  }
});

bootstrap();
