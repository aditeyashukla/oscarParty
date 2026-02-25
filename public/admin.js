const ADMIN_TOKEN_KEY = "oscarPartyAdminToken";

const adminState = {
  token: localStorage.getItem(ADMIN_TOKEN_KEY) || "",
  tradingOpen: true,
  lastSyncAt: null,
  markets: [],
  leaderboard: [],
  allowedMarketIds: [],
  playerCount: 0
};

let displayedMarkets = [];
let socket = null;

const elements = {
  adminLoginOverlay: document.getElementById("adminLoginOverlay"),
  adminLoginForm: document.getElementById("adminLoginForm"),
  adminPasswordInput: document.getElementById("adminPasswordInput"),
  adminLoginFeedback: document.getElementById("adminLoginFeedback"),
  adminTradeChip: document.getElementById("adminTradeChip"),
  adminSyncStatus: document.getElementById("adminSyncStatus"),
  playerCountText: document.getElementById("playerCountText"),
  toggleTradingBtn: document.getElementById("toggleTradingBtn"),
  refreshMarketsBtn: document.getElementById("refreshMarketsBtn"),
  saveStateBtn: document.getElementById("saveStateBtn"),
  resetGameBtn: document.getElementById("resetGameBtn"),
  settingsFeedback: document.getElementById("settingsFeedback"),
  importForm: document.getElementById("importForm"),
  importInput: document.getElementById("importInput"),
  importFeedback: document.getElementById("importFeedback"),
  allowedMarketList: document.getElementById("allowedMarketList"),
  marketSearchForm: document.getElementById("marketSearchForm"),
  marketSearchInput: document.getElementById("marketSearchInput"),
  adminMarketList: document.getElementById("adminMarketList"),
  adminLeaderboardBody: document.getElementById("adminLeaderboardBody")
};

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

function marketOutcomeSummary(market, limit = 5) {
  const outcomes = marketOutcomesList(market);
  const visible = outcomes.slice(0, limit).map(
    (outcome) => `${outcome}: ${cents(market?.prices?.[outcome])}`
  );
  if (outcomes.length > visible.length) {
    visible.push(`+${outcomes.length - visible.length} more`);
  }
  return visible.join(" | ");
}

function syncText(isoTime) {
  if (!isoTime) {
    return "Waiting for market sync...";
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

function setFeedback(node, message, kind = "") {
  node.textContent = message || "";
  node.classList.remove("error", "success");
  if (kind) {
    node.classList.add(kind);
  }
}

async function apiFetch(url, options = {}) {
  const headers = {
    "Content-Type": "application/json",
    ...(options.headers || {})
  };
  if (adminState.token) {
    headers["x-admin-token"] = adminState.token;
    headers.authorization = `Bearer ${adminState.token}`;
  }
  const response = await fetch(url, { ...options, headers });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(payload.error || "Request failed");
  }
  return payload;
}

function applyAdminPayload(payload) {
  adminState.tradingOpen = payload.tradingOpen;
  adminState.lastSyncAt = payload.lastSyncAt;
  adminState.markets = Array.isArray(payload.markets) ? payload.markets : [];
  adminState.allowedMarketIds = Array.isArray(payload.allowedMarketIds)
    ? payload.allowedMarketIds
    : [];
  adminState.leaderboard = Array.isArray(payload.leaderboard)
    ? payload.leaderboard
    : [];
  adminState.playerCount = Number(payload.playerCount || 0);

  if (!displayedMarkets.length) {
    displayedMarkets = adminState.markets;
  } else {
    const keepSearchTerm = elements.marketSearchInput.value.trim();
    if (!keepSearchTerm) {
      displayedMarkets = adminState.markets;
    } else {
      const marketMap = new Map(adminState.markets.map((market) => [market.id, market]));
      displayedMarkets = displayedMarkets.map((market) => marketMap.get(market.id) || market);
    }
  }
}

function renderStatus() {
  elements.adminTradeChip.textContent = adminState.tradingOpen
    ? "Trading Open"
    : "Trading Closed";
  elements.adminTradeChip.classList.toggle("closed", !adminState.tradingOpen);
  elements.adminSyncStatus.textContent = syncText(adminState.lastSyncAt);
  elements.playerCountText.textContent = `Players: ${adminState.playerCount}`;
  elements.toggleTradingBtn.textContent = adminState.tradingOpen
    ? "Close Trading"
    : "Open Trading";
}

function renderLeaderboard() {
  if (!adminState.leaderboard.length) {
    elements.adminLeaderboardBody.innerHTML =
      '<tr><td colspan="5">No players have joined yet.</td></tr>';
    return;
  }
  elements.adminLeaderboardBody.innerHTML = adminState.leaderboard
    .map(
      (entry) => `
      <tr>
        <td>${entry.rank}</td>
        <td>${entry.name}</td>
        <td>${money(entry.wallet)}</td>
        <td>${money(entry.cash)}</td>
        <td>${entry.tradeCount}</td>
      </tr>
    `
    )
    .join("");
}

function renderMarketList() {
  if (!displayedMarkets.length) {
    elements.adminMarketList.innerHTML =
      '<div class="admin-market-row"><strong>No markets found.</strong></div>';
    return;
  }

  elements.adminMarketList.innerHTML = displayedMarkets
    .map((market) => {
      const marketId = escapeHtml(market.id);
      const marketTitle = escapeHtml(market.title);
      const outcomeSummary = escapeHtml(marketOutcomeSummary(market));
      const source = escapeHtml(market.source);
      const marketUrl = escapeHtml(market.url || "https://polymarket.com");
      return `
        <article class="admin-market-row" data-market-id="${marketId}">
          <div class="admin-market-meta">
            <strong>${marketTitle}</strong>
            <label>
              <input type="checkbox" data-role="allow-toggle" ${
                market.allowed ? "checked" : ""
              } />
              Allow
            </label>
          </div>
          <small>
            ${outcomeSummary} | source: ${source}
          </small>
          <small><a href="${marketUrl}" target="_blank" rel="noreferrer">Open market</a></small>
        </article>
      `;
    })
    .join("");

  Array.from(elements.adminMarketList.querySelectorAll("[data-role='allow-toggle']")).forEach(
    (input) => {
      input.addEventListener("change", async (event) => {
        const row = event.target.closest(".admin-market-row");
        const marketId = row?.dataset?.marketId;
        if (!marketId) {
          return;
        }
        try {
          const payload = await apiFetch("/api/admin/allow-market", {
            method: "POST",
            body: JSON.stringify({
              marketId,
              allowed: event.target.checked
            })
          });
          applyAdminPayload(payload);
          renderAll();
          setFeedback(elements.settingsFeedback, "Updated tradable markets.", "success");
        } catch (error) {
          event.target.checked = !event.target.checked;
          setFeedback(elements.settingsFeedback, error.message, "error");
        }
      });
    }
  );
}

function getAllowedMarkets() {
  const allowedIdSet = new Set(adminState.allowedMarketIds);
  return adminState.markets.filter((market) => market.allowed || allowedIdSet.has(market.id));
}

function renderAllowedMarketList() {
  const allowedMarkets = getAllowedMarkets();
  if (!allowedMarkets.length) {
    elements.allowedMarketList.innerHTML =
      '<div class="admin-market-row"><strong>No allowed markets yet.</strong></div>';
    return;
  }

  elements.allowedMarketList.innerHTML = allowedMarkets
    .map((market) => {
      const marketId = escapeHtml(market.id);
      const marketTitle = escapeHtml(market.title);
      const outcomeSummary = escapeHtml(marketOutcomeSummary(market));
      const source = escapeHtml(market.source);
      const marketUrl = escapeHtml(market.url || "https://polymarket.com");
      return `
        <article class="admin-market-row" data-allowed-market-id="${marketId}">
          <div class="admin-market-meta">
            <strong>${marketTitle}</strong>
            <button type="button" class="remove-market-btn" data-role="remove-allowed">Remove</button>
          </div>
          <small>
            ${outcomeSummary} | source: ${source}
          </small>
          <small><a href="${marketUrl}" target="_blank" rel="noreferrer">Open market</a></small>
        </article>
      `;
    })
    .join("");

  Array.from(
    elements.allowedMarketList.querySelectorAll("[data-role='remove-allowed']")
  ).forEach((button) => {
    button.addEventListener("click", async (event) => {
      const row = event.target.closest("[data-allowed-market-id]");
      const marketId = row?.dataset?.allowedMarketId;
      if (!marketId) {
        return;
      }
      button.disabled = true;
      try {
        const payload = await apiFetch("/api/admin/allow-market", {
          method: "POST",
          body: JSON.stringify({
            marketId,
            allowed: false
          })
        });
        applyAdminPayload(payload);
        renderAll();
        setFeedback(elements.settingsFeedback, "Removed market from allowed list.", "success");
      } catch (error) {
        setFeedback(elements.settingsFeedback, error.message, "error");
      } finally {
        button.disabled = false;
      }
    });
  });
}

function renderAll() {
  renderStatus();
  renderLeaderboard();
  renderAllowedMarketList();
  renderMarketList();
}

function hideLogin() {
  elements.adminLoginOverlay.classList.add("hidden");
}

function showLogin() {
  elements.adminLoginOverlay.classList.remove("hidden");
}

function resetAuth() {
  adminState.token = "";
  localStorage.removeItem(ADMIN_TOKEN_KEY);
  if (socket) {
    socket.disconnect();
    socket = null;
  }
  showLogin();
}

function startSocket() {
  if (!adminState.token || socket) {
    return;
  }
  socket = io();
  socket.on("connect", () => {
    socket.emit("admin:join", { token: adminState.token });
  });
  socket.on("admin:update", (payload) => {
    applyAdminPayload(payload);
    renderAll();
  });
  socket.on("auth:error", () => {
    resetAuth();
  });
}

async function adminLogin(event) {
  event.preventDefault();
  const password = elements.adminPasswordInput.value;
  setFeedback(elements.adminLoginFeedback, "");
  try {
    const payload = await apiFetch("/api/admin/login", {
      method: "POST",
      body: JSON.stringify({ password })
    });
    adminState.token = payload.token;
    localStorage.setItem(ADMIN_TOKEN_KEY, payload.token);
    applyAdminPayload(payload.state);
    hideLogin();
    renderAll();
    startSocket();
  } catch (error) {
    setFeedback(elements.adminLoginFeedback, error.message, "error");
  }
}

elements.adminLoginForm.addEventListener("submit", adminLogin);

elements.toggleTradingBtn.addEventListener("click", async () => {
  try {
    const payload = await apiFetch("/api/admin/settings", {
      method: "POST",
      body: JSON.stringify({ tradingOpen: !adminState.tradingOpen })
    });
    applyAdminPayload(payload);
    renderAll();
    setFeedback(
      elements.settingsFeedback,
      adminState.tradingOpen ? "Trading opened." : "Trading closed.",
      "success"
    );
  } catch (error) {
    setFeedback(elements.settingsFeedback, error.message, "error");
  }
});

elements.refreshMarketsBtn.addEventListener("click", async () => {
  elements.refreshMarketsBtn.disabled = true;
  try {
    const payload = await apiFetch("/api/admin/refresh-markets", { method: "POST" });
    applyAdminPayload(payload);
    renderAll();
    setFeedback(elements.settingsFeedback, "Markets refreshed.", "success");
  } catch (error) {
    setFeedback(elements.settingsFeedback, error.message, "error");
  } finally {
    elements.refreshMarketsBtn.disabled = false;
  }
});

elements.saveStateBtn.addEventListener("click", async () => {
  elements.saveStateBtn.disabled = true;
  try {
    const payload = await apiFetch("/api/admin/save-state", { method: "POST" });
    if (payload.state) {
      applyAdminPayload(payload.state);
      renderAll();
    }
    const savedAt = payload.savedAt
      ? new Date(payload.savedAt).toLocaleTimeString([], {
          hour: "numeric",
          minute: "2-digit",
          second: "2-digit"
        })
      : "now";
    setFeedback(elements.settingsFeedback, `State saved at ${savedAt}.`, "success");
  } catch (error) {
    setFeedback(elements.settingsFeedback, error.message, "error");
  } finally {
    elements.saveStateBtn.disabled = false;
  }
});

elements.resetGameBtn.addEventListener("click", async () => {
  const confirmed = window.confirm(
    "Reset game now? This removes all players, wallets, and trade history."
  );
  if (!confirmed) {
    return;
  }
  elements.resetGameBtn.disabled = true;
  try {
    const payload = await apiFetch("/api/admin/reset-game", {
      method: "POST"
    });
    applyAdminPayload(payload);
    displayedMarkets = adminState.markets;
    renderAll();
    setFeedback(elements.settingsFeedback, "Game reset complete.", "success");
  } catch (error) {
    setFeedback(elements.settingsFeedback, error.message, "error");
  } finally {
    elements.resetGameBtn.disabled = false;
  }
});

elements.importForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const identifier = elements.importInput.value.trim();
  if (!identifier) {
    return;
  }
  try {
    const payload = await apiFetch("/api/admin/import-market", {
      method: "POST",
      body: JSON.stringify({ identifier, allow: true })
    });
    applyAdminPayload(payload.state);
    displayedMarkets = adminState.markets;
    renderAll();
    const importedCount = Number(payload.importedCount || payload.markets?.length || 0);
    const skippedResolvedCount = Number(payload.skippedResolvedCount || 0);
    let message = "";
    if (importedCount > 1) {
      const eventName = payload.eventTitle ? ` from ${payload.eventTitle}` : " from event";
      message = `Imported ${importedCount} markets${eventName}.`;
    } else {
      const importedTitle = payload.market?.title || payload.markets?.[0]?.title || "market";
      message = `Imported: ${importedTitle}`;
    }
    if (skippedResolvedCount > 0) {
      message += ` Skipped ${skippedResolvedCount} resolved/closed market${
        skippedResolvedCount === 1 ? "" : "s"
      }.`;
    }
    setFeedback(elements.importFeedback, message, "success");
    elements.importInput.value = "";
  } catch (error) {
    setFeedback(elements.importFeedback, error.message, "error");
  }
});

elements.marketSearchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const query = elements.marketSearchInput.value.trim();
  if (!query) {
    displayedMarkets = adminState.markets;
    renderMarketList();
    return;
  }
  try {
    const payload = await apiFetch(
      `/api/admin/search-markets?q=${encodeURIComponent(query)}`
    );
    displayedMarkets = payload.markets || [];
    renderMarketList();
  } catch (error) {
    setFeedback(elements.settingsFeedback, error.message, "error");
  }
});

async function bootstrap() {
  if (!adminState.token) {
    showLogin();
    return;
  }
  try {
    const payload = await apiFetch("/api/admin/state");
    applyAdminPayload(payload);
    hideLogin();
    renderAll();
    startSocket();
  } catch (_error) {
    resetAuth();
  }
}

bootstrap();
