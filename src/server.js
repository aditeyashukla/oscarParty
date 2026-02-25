const crypto = require("crypto");
const fs = require("fs");
const http = require("http");
const path = require("path");

const express = require("express");
const { Server } = require("socket.io");

const PORT = Number(process.env.PORT || 3000);
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD || "oscars2026";
const STARTING_CASH = 1000;
const MIN_TRADE_AMOUNT = 5;
const HISTORY_LIMIT = 300;
const MARKET_SYNC_INTERVAL_MS = 20000;
const DEFAULT_ALLOWED_MARKETS_LIMIT = 8;
const DATA_DIR = path.join(__dirname, "..", "data");
const STATE_FILE = path.join(DATA_DIR, "game-state.json");

const fsp = fs.promises;

const OSCAR_KEYWORDS = [
  "oscar",
  "oscars",
  "academy award",
  "academy awards",
  "best picture",
  "best actor",
  "best actress",
  "best director",
  "supporting actor",
  "supporting actress"
];

const FALLBACK_MARKETS = [
  {
    id: "fallback_best_picture",
    title: "Will the frontrunner win Best Picture?",
    outcomes: ["Yes", "No"],
    prices: { Yes: 0.57, No: 0.43 },
    slug: "best-picture-fallback",
    url: "https://polymarket.com"
  },
  {
    id: "fallback_best_actor",
    title: "Will the betting favorite win Best Actor?",
    outcomes: ["Yes", "No"],
    prices: { Yes: 0.52, No: 0.48 },
    slug: "best-actor-fallback",
    url: "https://polymarket.com"
  },
  {
    id: "fallback_best_actress",
    title: "Will the betting favorite win Best Actress?",
    outcomes: ["Yes", "No"],
    prices: { Yes: 0.49, No: 0.51 },
    slug: "best-actress-fallback",
    url: "https://polymarket.com"
  },
  {
    id: "fallback_director",
    title: "Will the betting favorite win Best Director?",
    outcomes: ["Yes", "No"],
    prices: { Yes: 0.46, No: 0.54 },
    slug: "best-director-fallback",
    url: "https://polymarket.com"
  }
];

const gameState = {
  players: new Map(),
  playerTokens: new Map(),
  adminTokens: new Set(),
  markets: new Map(),
  allowedMarketIds: new Set(),
  tradingOpen: true,
  lastSyncAt: null
};

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const publicDir = path.join(__dirname, "..", "public");

app.use(express.json());
app.use(express.static(publicDir));

app.get("/admin", (_req, res) => {
  res.sendFile(path.join(publicDir, "admin.html"));
});

app.get("/", (_req, res) => {
  res.sendFile(path.join(publicDir, "index.html"));
});

function clampPrice(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0.5;
  }
  const normalized = numeric > 1.0001 ? numeric / 100 : numeric;
  return Math.max(0.01, Math.min(0.99, normalized));
}

function nowIso() {
  return new Date().toISOString();
}

function randomToken(size = 24) {
  return crypto.randomBytes(size).toString("hex");
}

function parseMaybeJson(value) {
  if (Array.isArray(value)) {
    return value;
  }
  if (typeof value !== "string") {
    return [];
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_error) {
    const flattened = trimmed.replace(/^\[/, "").replace(/\]$/, "");
    if (!flattened) {
      return [];
    }
    return flattened
      .split(",")
      .map((entry) => entry.trim().replace(/^['"]|['"]$/g, ""))
      .filter(Boolean);
  }
}

function normalizeOutcomeLabel(value) {
  return String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
}

function uniqueOutcomeLabels(values) {
  const seen = new Set();
  const cleaned = [];
  values.forEach((value) => {
    const label = normalizeOutcomeLabel(value);
    if (!label) {
      return;
    }
    const key = label.toLowerCase();
    if (seen.has(key)) {
      return;
    }
    seen.add(key);
    cleaned.push(label);
  });
  return cleaned;
}

function isGenericYesNoOutcomes(outcomes) {
  if (!Array.isArray(outcomes) || outcomes.length !== 2) {
    return false;
  }
  const normalized = new Set(
    outcomes.map((outcome) => normalizeOutcomeLabel(outcome).toLowerCase())
  );
  return normalized.has("yes") && normalized.has("no");
}

function tokenOutcomeLabel(token) {
  const outcome = normalizeOutcomeLabel(token?.outcome);
  const name = normalizeOutcomeLabel(token?.name || token?.title || token?.tokenName);
  const group = normalizeOutcomeLabel(
    token?.groupItemTitle || token?.groupItem || token?.group || token?.selection
  );

  if (
    group &&
    outcome &&
    (!name ||
      name.toLowerCase() === outcome.toLowerCase() ||
      /^(yes|no)$/i.test(name))
  ) {
    return `${group} ${outcome}`;
  }

  return name || outcome || group;
}

function parseTokenRows(rawMarket) {
  if (!Array.isArray(rawMarket.tokens)) {
    return [];
  }
  return rawMarket.tokens
    .map((token) => ({
      label: tokenOutcomeLabel(token),
      price: token?.price
    }))
    .filter((entry) => Boolean(entry.label));
}

function parseOutcomes(rawMarket) {
  const fromOutcomes = uniqueOutcomeLabels(parseMaybeJson(rawMarket.outcomes));
  if (fromOutcomes.length) {
    return fromOutcomes;
  }
  const fromOutcomeNames = uniqueOutcomeLabels(parseMaybeJson(rawMarket.outcomeNames));
  if (fromOutcomeNames.length) {
    return fromOutcomeNames;
  }
  return [];
}

function isOscarMarketTitle(title, tags = []) {
  const haystack = `${title || ""} ${(tags || []).join(" ")}`.toLowerCase();
  return OSCAR_KEYWORDS.some((keyword) => haystack.includes(keyword));
}

function marketSort(a, b) {
  return (a.title || "").localeCompare(b.title || "");
}

function defaultAllowedMarketIds(marketsMap = gameState.markets) {
  const sortedIds = Array.from(marketsMap.values())
    .sort(marketSort)
    .map((market) => market.id);
  const limited = sortedIds.slice(
    0,
    Math.min(sortedIds.length, DEFAULT_ALLOWED_MARKETS_LIMIT)
  );
  return new Set(limited);
}

function withTimeout(ms) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    done: () => clearTimeout(timer)
  };
}

function normalizeGammaMarket(rawMarket, existing) {
  const id =
    rawMarket.id ||
    rawMarket.market_id ||
    rawMarket.conditionId ||
    rawMarket.clobTokenId ||
    rawMarket.slug;

  if (!id) {
    return null;
  }

  const tags = Array.isArray(rawMarket.tags)
    ? rawMarket.tags
        .map((tag) => {
          if (typeof tag === "string") {
            return tag;
          }
          return tag?.label || tag?.name || "";
        })
        .filter(Boolean)
    : [];

  let outcomes = parseOutcomes(rawMarket);
  let prices = parseMaybeJson(rawMarket.outcomePrices);
  if (!prices.length && rawMarket.prices) {
    prices = parseMaybeJson(rawMarket.prices);
  }
  const tokenRows = parseTokenRows(rawMarket);
  const tokenOutcomes = uniqueOutcomeLabels(tokenRows.map((entry) => entry.label));
  const tokenPriceByOutcome = {};
  tokenRows.forEach((entry) => {
    if (entry.label && !(entry.label in tokenPriceByOutcome)) {
      tokenPriceByOutcome[entry.label] = entry.price;
    }
  });

  const shouldPreferTokenOutcomes =
    tokenOutcomes.length > outcomes.length ||
    (!outcomes.length && tokenOutcomes.length) ||
    (isGenericYesNoOutcomes(outcomes) && tokenOutcomes.length > 2);

  if (shouldPreferTokenOutcomes) {
    outcomes = tokenOutcomes;
    prices = outcomes.map((outcome) => tokenPriceByOutcome[outcome]);
  } else if (!prices.length && tokenOutcomes.length) {
    prices = outcomes.map((outcome) => tokenPriceByOutcome[outcome]);
  }

  if (!outcomes.length) {
    outcomes = ["Yes", "No"];
  }

  if (!prices.length) {
    prices = outcomes.map((_value, index) =>
      outcomes.length === 2 && index === 1 ? 0.5 : 1 / outcomes.length
    );
  }

  if (outcomes.length === 2 && prices.length === 1) {
    const only = clampPrice(prices[0]);
    prices = [only, clampPrice(1 - only)];
  }

  const pricesByOutcome = {};
  outcomes.forEach((outcome, index) => {
    const fallback = 1 / Math.max(1, outcomes.length);
    const raw = prices[index] ?? tokenPriceByOutcome[outcome] ?? fallback;
    pricesByOutcome[outcome] = clampPrice(raw);
  });

  return {
    id: String(id),
    title:
      rawMarket.question ||
      rawMarket.title ||
      rawMarket.name ||
      `Market ${String(id).slice(0, 6)}`,
    description: rawMarket.description || "",
    slug: rawMarket.slug || String(id),
    url: rawMarket.url || (rawMarket.slug ? `https://polymarket.com/event/${rawMarket.slug}` : "https://polymarket.com"),
    image: rawMarket.image || rawMarket.icon || null,
    outcomes,
    prices: pricesByOutcome,
    liquidity: Number(rawMarket.liquidity ?? 0),
    source: "polymarket",
    tags,
    history: existing?.history || [],
    updatedAt: Date.now()
  };
}

function ensureHistorySnapshot(market) {
  if (!market) {
    return;
  }
  const historyEntry = {
    ts: Date.now(),
    prices: { ...market.prices }
  };
  if (!Array.isArray(market.history)) {
    market.history = [];
  }
  const previous = market.history[market.history.length - 1];
  if (previous && Math.abs(previous.ts - historyEntry.ts) < 3000) {
    market.history[market.history.length - 1] = historyEntry;
  } else {
    market.history.push(historyEntry);
  }
  if (market.history.length > HISTORY_LIMIT) {
    market.history.splice(0, market.history.length - HISTORY_LIMIT);
  }
}

function buildFallbackMarket(rawMarket, existing) {
  return {
    id: rawMarket.id,
    title: rawMarket.title,
    description: "",
    slug: rawMarket.slug,
    url: rawMarket.url,
    image: null,
    outcomes: rawMarket.outcomes,
    prices: { ...rawMarket.prices },
    liquidity: 0,
    source: "fallback",
    tags: ["oscars"],
    history: existing?.history || [],
    updatedAt: Date.now()
  };
}

function resetFallbackMarkets() {
  const nextMarkets = new Map();
  FALLBACK_MARKETS.forEach((fallbackMarket) => {
    const existing = gameState.markets.get(fallbackMarket.id);
    const market = buildFallbackMarket(fallbackMarket, existing);
    ensureHistorySnapshot(market);
    nextMarkets.set(market.id, market);
  });
  gameState.markets = nextMarkets;
  if (!gameState.allowedMarketIds.size) {
    gameState.allowedMarketIds = defaultAllowedMarketIds(nextMarkets);
  } else {
    gameState.allowedMarketIds = new Set(
      Array.from(gameState.allowedMarketIds).filter((id) => nextMarkets.has(id))
    );
    if (!gameState.allowedMarketIds.size) {
      gameState.allowedMarketIds = defaultAllowedMarketIds(nextMarkets);
    }
  }
}

function sanitizePersistedPlayer(rawPlayer) {
  if (!rawPlayer || typeof rawPlayer !== "object") {
    return null;
  }

  const id = String(rawPlayer.id || "").trim();
  const name = String(rawPlayer.name || "").trim();
  if (!id || !name) {
    return null;
  }

  const positions = {};
  if (rawPlayer.positions && typeof rawPlayer.positions === "object") {
    Object.entries(rawPlayer.positions).forEach(([marketId, bucket]) => {
      if (!bucket || typeof bucket !== "object") {
        return;
      }
      const cleanBucket = {};
      Object.entries(bucket).forEach(([outcome, shares]) => {
        const shareCount = roundMoney(Number(shares));
        if (Number.isFinite(shareCount) && shareCount > 0) {
          cleanBucket[String(outcome)] = shareCount;
        }
      });
      if (Object.keys(cleanBucket).length) {
        positions[String(marketId)] = cleanBucket;
      }
    });
  }

  const trades = Array.isArray(rawPlayer.trades)
    ? rawPlayer.trades.slice(0, 200)
    : [];

  const cash = roundMoney(Number(rawPlayer.cash));
  return {
    id,
    name,
    cash: Number.isFinite(cash) ? cash : STARTING_CASH,
    positions,
    tradeCount: Number(rawPlayer.tradeCount) || trades.length,
    trades,
    createdAt:
      typeof rawPlayer.createdAt === "string" && rawPlayer.createdAt
        ? rawPlayer.createdAt
        : nowIso()
  };
}

function sanitizePersistedMarket(rawMarket) {
  if (!rawMarket || typeof rawMarket !== "object") {
    return null;
  }

  const id = String(rawMarket.id || "").trim();
  if (!id) {
    return null;
  }

  const outcomes = Array.isArray(rawMarket.outcomes)
    ? rawMarket.outcomes.map(String).filter(Boolean)
    : [];
  const cleanOutcomes = outcomes.length ? outcomes : ["Yes", "No"];

  const prices = {};
  cleanOutcomes.forEach((outcome) => {
    const rawPrice =
      rawMarket.prices && typeof rawMarket.prices === "object"
        ? rawMarket.prices[outcome]
        : null;
    prices[outcome] = clampPrice(
      rawPrice ?? 1 / Math.max(1, cleanOutcomes.length)
    );
  });

  const history = Array.isArray(rawMarket.history)
    ? rawMarket.history
        .slice(-HISTORY_LIMIT)
        .map((entry) => {
          const ts = Number(entry?.ts);
          const historyPrices = {};
          cleanOutcomes.forEach((outcome) => {
            const price = entry?.prices?.[outcome];
            historyPrices[outcome] = clampPrice(price ?? prices[outcome]);
          });
          return {
            ts: Number.isFinite(ts) ? ts : Date.now(),
            prices: historyPrices
          };
        })
    : [];

  return {
    id,
    title: String(rawMarket.title || `Market ${id.slice(0, 6)}`),
    description: String(rawMarket.description || ""),
    slug: String(rawMarket.slug || id),
    url: String(rawMarket.url || "https://polymarket.com"),
    image: rawMarket.image || null,
    outcomes: cleanOutcomes,
    prices,
    liquidity: Number(rawMarket.liquidity ?? 0),
    source: String(rawMarket.source || "polymarket"),
    tags: Array.isArray(rawMarket.tags) ? rawMarket.tags.map(String) : [],
    history,
    updatedAt: Number(rawMarket.updatedAt || Date.now())
  };
}

function serializePlayer(player) {
  return {
    id: player.id,
    name: player.name,
    cash: roundMoney(player.cash),
    positions: player.positions || {},
    tradeCount: Number(player.tradeCount || 0),
    trades: Array.isArray(player.trades) ? player.trades.slice(0, 200) : [],
    createdAt: player.createdAt || nowIso()
  };
}

function serializeMarket(market) {
  return {
    id: market.id,
    title: market.title,
    description: market.description,
    slug: market.slug,
    url: market.url,
    image: market.image || null,
    outcomes: Array.isArray(market.outcomes) ? market.outcomes : [],
    prices: market.prices || {},
    liquidity: Number(market.liquidity || 0),
    source: market.source || "polymarket",
    tags: Array.isArray(market.tags) ? market.tags : [],
    history: Array.isArray(market.history)
      ? market.history.slice(-HISTORY_LIMIT)
      : [],
    updatedAt: Number(market.updatedAt || Date.now())
  };
}

function serializeGameState() {
  return {
    version: 1,
    savedAt: nowIso(),
    tradingOpen: gameState.tradingOpen,
    lastSyncAt: gameState.lastSyncAt,
    players: Array.from(gameState.players.values()).map(serializePlayer),
    markets: Array.from(gameState.markets.values()).map(serializeMarket),
    allowedMarketIds: Array.from(gameState.allowedMarketIds)
  };
}

function applyPersistedState(payload) {
  if (!payload || typeof payload !== "object") {
    return false;
  }

  const nextPlayers = new Map();
  if (Array.isArray(payload.players)) {
    payload.players.forEach((rawPlayer) => {
      const player = sanitizePersistedPlayer(rawPlayer);
      if (player) {
        nextPlayers.set(player.id, player);
      }
    });
  }

  const nextMarkets = new Map();
  if (Array.isArray(payload.markets)) {
    payload.markets.forEach((rawMarket) => {
      const market = sanitizePersistedMarket(rawMarket);
      if (market) {
        if (!market.history.length) {
          ensureHistorySnapshot(market);
        }
        nextMarkets.set(market.id, market);
      }
    });
  }

  const allowedIds = Array.isArray(payload.allowedMarketIds)
    ? payload.allowedMarketIds.map((id) => String(id))
    : [];
  let nextAllowed = new Set(allowedIds.filter((id) => nextMarkets.has(id)));
  if (!nextAllowed.size && nextMarkets.size) {
    nextAllowed = defaultAllowedMarketIds(nextMarkets);
  }

  gameState.players = nextPlayers;
  gameState.playerTokens = new Map();
  gameState.markets = nextMarkets;
  gameState.allowedMarketIds = nextAllowed;
  gameState.tradingOpen =
    typeof payload.tradingOpen === "boolean" ? payload.tradingOpen : true;
  gameState.lastSyncAt =
    typeof payload.lastSyncAt === "string" ? payload.lastSyncAt : null;
  return true;
}

function loadPersistedState() {
  try {
    if (!fs.existsSync(STATE_FILE)) {
      return false;
    }
    const raw = fs.readFileSync(STATE_FILE, "utf8");
    if (!raw.trim()) {
      return false;
    }
    const parsed = JSON.parse(raw);
    const loaded = applyPersistedState(parsed);
    if (loaded) {
      // eslint-disable-next-line no-console
      console.log(`Loaded persisted game state from ${STATE_FILE}`);
    }
    return loaded;
  } catch (error) {
    // eslint-disable-next-line no-console
    console.warn(`Unable to load persisted game state: ${error.message}`);
    return false;
  }
}

async function writeStateToDisk() {
  await fsp.mkdir(DATA_DIR, { recursive: true });
  const payload = JSON.stringify(serializeGameState(), null, 2);
  const tempFile = `${STATE_FILE}.tmp`;
  await fsp.writeFile(tempFile, payload, "utf8");
  await fsp.rename(tempFile, STATE_FILE);
}

async function persistStateNow() {
  await writeStateToDisk();
}

function driftFallbackPrices() {
  gameState.markets.forEach((market) => {
    if (market.outcomes.length !== 2) {
      ensureHistorySnapshot(market);
      return;
    }
    const [firstOutcome, secondOutcome] = market.outcomes;
    const current = clampPrice(market.prices[firstOutcome] ?? 0.5);
    const nudged = clampPrice(current + (Math.random() - 0.5) * 0.06);
    market.prices[firstOutcome] = nudged;
    market.prices[secondOutcome] = clampPrice(1 - nudged);
    market.updatedAt = Date.now();
    ensureHistorySnapshot(market);
  });
}

async function fetchJsonFromEndpoint(url) {
  const timeout = withTimeout(12000);
  try {
    const response = await fetch(url, { signal: timeout.signal });
    if (!response.ok) {
      return null;
    }
    return await response.json();
  } catch (_error) {
    return null;
  } finally {
    timeout.done();
  }
}

async function fetchMarketsFromEndpoint(url) {
  const payload = await fetchJsonFromEndpoint(url);
  if (!payload) {
    return [];
  }
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload.markets)) {
    return payload.markets;
  }
  if (payload && typeof payload === "object") {
    return [payload];
  }
  return [];
}

async function fetchEventsFromEndpoint(url) {
  const payload = await fetchJsonFromEndpoint(url);
  if (!payload) {
    return [];
  }
  if (Array.isArray(payload)) {
    return payload;
  }
  if (Array.isArray(payload.events)) {
    return payload.events;
  }
  if (payload && typeof payload === "object") {
    return [payload];
  }
  return [];
}

async function syncPolymarketMarkets() {
  const endpoints = [
    "https://gamma-api.polymarket.com/markets?active=true&closed=false&limit=300",
    "https://gamma-api.polymarket.com/markets?closed=false&limit=300"
  ];

  for (const endpoint of endpoints) {
    const rawMarkets = await fetchMarketsFromEndpoint(endpoint);
    if (!rawMarkets.length) {
      continue;
    }

    const normalized = rawMarkets
      .map((raw) => normalizeGammaMarket(raw, gameState.markets.get(String(raw.id || raw.market_id || raw.conditionId || raw.slug))))
      .filter(Boolean);

    if (!normalized.length) {
      continue;
    }

    const oscarMarkets = normalized.filter((market) =>
      isOscarMarketTitle(market.title, market.tags)
    );

    const selectedMarkets = oscarMarkets.length
      ? oscarMarkets.sort(marketSort)
      : normalized.sort(marketSort).slice(0, 50);

    if (!selectedMarkets.length) {
      continue;
    }

    const nextMarkets = new Map();
    selectedMarkets.forEach((market) => {
      const existing = gameState.markets.get(market.id);
      if (existing?.history?.length) {
        market.history = existing.history;
      }
      ensureHistorySnapshot(market);
      nextMarkets.set(market.id, market);
    });

    Array.from(gameState.allowedMarketIds).forEach((id) => {
      if (!nextMarkets.has(id) && gameState.markets.has(id)) {
        const existing = gameState.markets.get(id);
        ensureHistorySnapshot(existing);
        nextMarkets.set(id, existing);
      }
    });

    gameState.markets = nextMarkets;
    if (!gameState.allowedMarketIds.size) {
      gameState.allowedMarketIds = new Set(
        Array.from(nextMarkets.keys()).slice(
          0,
          Math.min(nextMarkets.size, DEFAULT_ALLOWED_MARKETS_LIMIT)
        )
      );
    } else {
      gameState.allowedMarketIds = new Set(
        Array.from(gameState.allowedMarketIds).filter((id) => nextMarkets.has(id))
      );
      if (!gameState.allowedMarketIds.size) {
        gameState.allowedMarketIds = new Set(
          Array.from(nextMarkets.keys()).slice(
            0,
            Math.min(nextMarkets.size, DEFAULT_ALLOWED_MARKETS_LIMIT)
          )
        );
      }
    }
    return true;
  }
  return false;
}

function roundMoney(value) {
  return Math.round(value * 100) / 100;
}

function extractPlayerToken(req) {
  const header = req.headers.authorization;
  if (typeof header === "string" && header.startsWith("Bearer ")) {
    return header.slice("Bearer ".length).trim();
  }
  if (typeof req.query.token === "string") {
    return req.query.token;
  }
  if (typeof req.body?.token === "string") {
    return req.body.token;
  }
  return null;
}

function extractAdminToken(req) {
  const adminHeader = req.headers["x-admin-token"];
  if (typeof adminHeader === "string" && adminHeader) {
    return adminHeader;
  }
  const token = extractPlayerToken(req);
  return token;
}

function playerFromToken(token) {
  if (!token || !gameState.playerTokens.has(token)) {
    return null;
  }
  const playerId = gameState.playerTokens.get(token);
  return gameState.players.get(playerId) || null;
}

function getAllowedMarkets() {
  return Array.from(gameState.allowedMarketIds)
    .map((id) => gameState.markets.get(id))
    .filter(Boolean)
    .sort(marketSort);
}

function computePlayerSnapshot(player) {
  const positions = [];
  let holdingsValue = 0;
  Object.entries(player.positions).forEach(([marketId, outcomes]) => {
    const market = gameState.markets.get(marketId);
    if (!market) {
      return;
    }
    const cleanOutcomes = {};
    let marketValue = 0;
    Object.entries(outcomes).forEach(([outcome, shares]) => {
      const shareCount = Number(shares);
      if (!Number.isFinite(shareCount) || shareCount <= 0) {
        return;
      }
      const price = clampPrice(market.prices[outcome] ?? 0);
      const value = shareCount * price;
      marketValue += value;
      cleanOutcomes[outcome] = {
        shares: roundMoney(shareCount),
        price: roundMoney(price),
        value: roundMoney(value)
      };
    });
    if (!Object.keys(cleanOutcomes).length) {
      return;
    }
    holdingsValue += marketValue;
    positions.push({
      marketId,
      marketTitle: market.title,
      outcomes: cleanOutcomes,
      totalValue: roundMoney(marketValue)
    });
  });

  const cash = roundMoney(player.cash);
  const wallet = roundMoney(cash + holdingsValue);

  return {
    id: player.id,
    name: player.name,
    cash,
    holdingsValue: roundMoney(holdingsValue),
    wallet,
    tradeCount: player.tradeCount,
    positions,
    trades: player.trades.slice(0, 40)
  };
}

function buildLeaderboard() {
  const leaderboard = Array.from(gameState.players.values()).map((player) => {
    const snapshot = computePlayerSnapshot(player);
    return {
      id: snapshot.id,
      name: snapshot.name,
      wallet: snapshot.wallet,
      cash: snapshot.cash,
      holdingsValue: snapshot.holdingsValue,
      tradeCount: snapshot.tradeCount
    };
  });

  leaderboard.sort((a, b) => b.wallet - a.wallet || a.name.localeCompare(b.name));
  return leaderboard.map((entry, index) => ({
    ...entry,
    rank: index + 1
  }));
}

function marketSummary(market, player) {
  const myHoldings = {};
  let myValue = 0;
  if (player?.positions?.[market.id]) {
    Object.entries(player.positions[market.id]).forEach(([outcome, shares]) => {
      const shareCount = Number(shares);
      if (!Number.isFinite(shareCount) || shareCount <= 0) {
        return;
      }
      const price = clampPrice(market.prices[outcome] ?? 0);
      const value = roundMoney(shareCount * price);
      myHoldings[outcome] = {
        shares: roundMoney(shareCount),
        value
      };
      myValue += value;
    });
  }

  return {
    id: market.id,
    title: market.title,
    description: market.description,
    outcomes: market.outcomes,
    prices: market.prices,
    tags: Array.isArray(market.tags) ? market.tags : [],
    image: market.image,
    slug: market.slug,
    url: market.url,
    source: market.source,
    updatedAt: market.updatedAt,
    myValue: roundMoney(myValue),
    myHoldings
  };
}

function buildGameStatePayload(player) {
  const markets = getAllowedMarkets().map((market) => marketSummary(market, player));
  return {
    tradingOpen: gameState.tradingOpen,
    lastSyncAt: gameState.lastSyncAt,
    markets,
    leaderboard: buildLeaderboard(),
    player: player ? computePlayerSnapshot(player) : null
  };
}

function broadcastUpdates() {
  const globalPayload = {
    tradingOpen: gameState.tradingOpen,
    lastSyncAt: gameState.lastSyncAt,
    markets: getAllowedMarkets().map((market) => marketSummary(market, null)),
    leaderboard: buildLeaderboard()
  };

  io.emit("game:update", globalPayload);

  gameState.players.forEach((player) => {
    io.to(`player:${player.id}`).emit("player:update", {
      player: computePlayerSnapshot(player)
    });
  });

  io.to("admins").emit("admin:update", buildAdminStatePayload());
}

function authPlayer(req, res, next) {
  const token = extractPlayerToken(req);
  const player = playerFromToken(token);
  if (!player) {
    res.status(401).json({ error: "Invalid player token" });
    return;
  }
  req.player = player;
  req.playerToken = token;
  next();
}

function authAdmin(req, res, next) {
  const token = extractAdminToken(req);
  if (!token || !gameState.adminTokens.has(token)) {
    res.status(401).json({ error: "Invalid admin token" });
    return;
  }
  req.adminToken = token;
  next();
}

function sanitizeName(name) {
  const safe = String(name || "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 24);
  return safe;
}

function ensurePlayer(name) {
  const existing = Array.from(gameState.players.values()).find(
    (player) => player.name.toLowerCase() === name.toLowerCase()
  );
  if (existing) {
    return existing;
  }
  const id = randomToken(12);
  const player = {
    id,
    name,
    cash: STARTING_CASH,
    positions: {},
    tradeCount: 0,
    trades: [],
    createdAt: nowIso()
  };
  gameState.players.set(id, player);
  return player;
}

function ensurePositionBucket(player, marketId) {
  if (!player.positions[marketId]) {
    player.positions[marketId] = {};
  }
  return player.positions[marketId];
}

function prunePositionBucket(player, marketId) {
  const bucket = player.positions[marketId];
  if (!bucket) {
    return;
  }
  const hasShares = Object.values(bucket).some((value) => Number(value) > 0);
  if (!hasShares) {
    delete player.positions[marketId];
  }
}

function recordTrade(player, trade) {
  player.trades.unshift(trade);
  player.tradeCount += 1;
  if (player.trades.length > 200) {
    player.trades.splice(200);
  }
}

function resetGameState() {
  gameState.players = new Map();
  gameState.playerTokens = new Map();
  gameState.tradingOpen = true;
  gameState.lastSyncAt = nowIso();

  if (!gameState.markets.size) {
    resetFallbackMarkets();
    return;
  }

  gameState.markets.forEach((market) => {
    market.history = [];
    ensureHistorySnapshot(market);
  });
  gameState.allowedMarketIds = defaultAllowedMarketIds(gameState.markets);
}

function buildAdminStatePayload() {
  const markets = Array.from(gameState.markets.values())
    .sort(marketSort)
    .map((market) => ({
      id: market.id,
      title: market.title,
      outcomes: market.outcomes,
      prices: market.prices,
      source: market.source,
      allowed: gameState.allowedMarketIds.has(market.id),
      updatedAt: market.updatedAt,
      url: market.url
    }));

  return {
    tradingOpen: gameState.tradingOpen,
    lastSyncAt: gameState.lastSyncAt,
    allowedMarketIds: Array.from(gameState.allowedMarketIds),
    markets,
    leaderboard: buildLeaderboard(),
    playerCount: gameState.players.size
  };
}

function parseMarketIdentifier(identifier) {
  const trimmed = String(identifier || "").trim();
  if (!trimmed) {
    return {
      trimmed: "",
      slug: "",
      normalizedSlug: "",
      normalizedIdentifier: "",
      isUrl: false
    };
  }

  const isUrl = /^https?:\/\//i.test(trimmed);
  let slug = trimmed;

  if (isUrl) {
    try {
      const parsedUrl = new URL(trimmed);
      const pathSegments = parsedUrl.pathname.split("/").filter(Boolean);
      if (pathSegments.length) {
        const eventIndex = pathSegments.findIndex(
          (segment) => segment.toLowerCase() === "event"
        );
        if (eventIndex >= 0 && pathSegments[eventIndex + 1]) {
          slug = pathSegments[eventIndex + 1];
        } else {
          slug = pathSegments[pathSegments.length - 1];
        }
      } else {
        slug = "";
      }
    } catch (_error) {
      slug = trimmed;
    }
  } else if (trimmed.includes("/")) {
    slug = trimmed.split("/").filter(Boolean).pop() || trimmed;
  }

  slug = String(slug).split("?")[0].split("#")[0].trim();
  try {
    slug = decodeURIComponent(slug);
  } catch (_error) {
    // Keep raw slug if decoding fails.
  }

  const identifierWithoutQuery = trimmed.split("?")[0].split("#")[0].trim();

  return {
    trimmed,
    slug,
    normalizedSlug: slug.toLowerCase(),
    normalizedIdentifier: identifierWithoutQuery.toLowerCase(),
    isUrl
  };
}

function isLikelyMarketId(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) {
    return false;
  }
  return (
    /^\d+$/.test(trimmed) ||
    /^0x[a-f0-9]{16,}$/i.test(trimmed) ||
    /^[a-f0-9-]{20,}$/i.test(trimmed)
  );
}

function marketIdentifierMatch(entry, normalizedIdentifier) {
  const entrySlug = String(entry?.slug || "").trim().toLowerCase();
  const entryId = String(
    entry?.id || entry?.market_id || entry?.conditionId || ""
  )
    .trim()
    .toLowerCase();

  if (!entrySlug && !entryId) {
    return false;
  }

  return (
    (normalizedIdentifier.normalizedSlug &&
      (entrySlug === normalizedIdentifier.normalizedSlug ||
        entryId === normalizedIdentifier.normalizedSlug)) ||
    (normalizedIdentifier.normalizedIdentifier &&
      (entrySlug === normalizedIdentifier.normalizedIdentifier ||
        entryId === normalizedIdentifier.normalizedIdentifier))
  );
}

function pickMarketImportCandidate(rawMarkets, normalizedIdentifier) {
  if (!Array.isArray(rawMarkets) || !rawMarkets.length) {
    return null;
  }

  const exactMatch = rawMarkets.find((entry) =>
    marketIdentifierMatch(entry, normalizedIdentifier)
  );
  if (exactMatch) {
    return exactMatch;
  }

  if (normalizedIdentifier.normalizedSlug) {
    const fuzzyMatches = rawMarkets.filter((entry) => {
      const entrySlug = String(entry?.slug || "").trim().toLowerCase();
      if (!entrySlug) {
        return false;
      }
      return (
        entrySlug.includes(normalizedIdentifier.normalizedSlug) ||
        normalizedIdentifier.normalizedSlug.includes(entrySlug)
      );
    });
    if (fuzzyMatches.length === 1) {
      return fuzzyMatches[0];
    }
  }

  return null;
}

function eventIdentifierMatch(entry, normalizedIdentifier) {
  const entrySlug = String(entry?.slug || entry?.titleSlug || "")
    .trim()
    .toLowerCase();
  const entryId = String(entry?.id || entry?.event_id || "")
    .trim()
    .toLowerCase();

  if (!entrySlug && !entryId) {
    return false;
  }

  return (
    (normalizedIdentifier.normalizedSlug &&
      (entrySlug === normalizedIdentifier.normalizedSlug ||
        entryId === normalizedIdentifier.normalizedSlug)) ||
    (normalizedIdentifier.normalizedIdentifier &&
      (entrySlug === normalizedIdentifier.normalizedIdentifier ||
        entryId === normalizedIdentifier.normalizedIdentifier))
  );
}

function pickEventImportCandidate(rawEvents, normalizedIdentifier) {
  if (!Array.isArray(rawEvents) || !rawEvents.length) {
    return null;
  }

  const exactMatch = rawEvents.find((entry) =>
    eventIdentifierMatch(entry, normalizedIdentifier)
  );
  if (exactMatch) {
    return exactMatch;
  }

  if (normalizedIdentifier.normalizedSlug) {
    const fuzzyMatches = rawEvents.filter((entry) => {
      const entrySlug = String(entry?.slug || entry?.titleSlug || "")
        .trim()
        .toLowerCase();
      if (!entrySlug) {
        return false;
      }
      return (
        entrySlug.includes(normalizedIdentifier.normalizedSlug) ||
        normalizedIdentifier.normalizedSlug.includes(entrySlug)
      );
    });
    if (fuzzyMatches.length === 1) {
      return fuzzyMatches[0];
    }
  }

  return null;
}

function normalizeAndStoreImportedMarket(rawMarket) {
  const marketRef = String(
    rawMarket?.id || rawMarket?.market_id || rawMarket?.conditionId || rawMarket?.slug || ""
  );
  const normalized = normalizeGammaMarket(rawMarket, gameState.markets.get(marketRef));
  if (!normalized) {
    return null;
  }
  ensureHistorySnapshot(normalized);
  gameState.markets.set(normalized.id, normalized);
  return normalized;
}

function rawMarketHasOutcomeData(rawMarket) {
  if (!rawMarket || typeof rawMarket !== "object") {
    return false;
  }
  if (Array.isArray(rawMarket.tokens) && rawMarket.tokens.length) {
    return true;
  }
  if (Array.isArray(rawMarket.outcomes) && rawMarket.outcomes.length) {
    return true;
  }
  if (Array.isArray(rawMarket.outcomeNames) && rawMarket.outcomeNames.length) {
    return true;
  }
  if (Array.isArray(rawMarket.outcomePrices) && rawMarket.outcomePrices.length) {
    return true;
  }
  if (Array.isArray(rawMarket.prices) && rawMarket.prices.length) {
    return true;
  }
  if (
    rawMarket.prices &&
    typeof rawMarket.prices === "object" &&
    Object.keys(rawMarket.prices).length
  ) {
    return true;
  }
  if (typeof rawMarket.outcomes === "string" && rawMarket.outcomes.trim()) {
    return true;
  }
  if (typeof rawMarket.outcomeNames === "string" && rawMarket.outcomeNames.trim()) {
    return true;
  }
  if (
    typeof rawMarket.outcomePrices === "string" &&
    rawMarket.outcomePrices.trim()
  ) {
    return true;
  }
  if (typeof rawMarket.prices === "string" && rawMarket.prices.trim()) {
    return true;
  }
  return false;
}

function eventMarketEntries(rawEvent) {
  if (!rawEvent || typeof rawEvent !== "object") {
    return [];
  }
  if (Array.isArray(rawEvent.markets)) {
    return rawEvent.markets;
  }
  if (Array.isArray(rawEvent.marketData)) {
    return rawEvent.marketData;
  }
  if (Array.isArray(rawEvent.market_data)) {
    return rawEvent.market_data;
  }
  return [];
}

function extractMarketRef(rawMarket) {
  const ref = rawMarket?.id || rawMarket?.market_id || rawMarket?.conditionId || rawMarket?.slug;
  return String(ref || "").trim();
}

function hasResolutionFieldValue(value) {
  if (value == null) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value);
  }
  const text = String(value).trim().toLowerCase();
  if (!text) {
    return false;
  }
  return !["false", "null", "none", "unknown", "pending", "unresolved"].includes(text);
}

function isMarketResolvedOrClosed(rawMarket) {
  if (!rawMarket || typeof rawMarket !== "object") {
    return false;
  }

  if (
    rawMarket.resolved === true ||
    rawMarket.isResolved === true ||
    rawMarket.finalized === true ||
    rawMarket.settled === true
  ) {
    return true;
  }

  if (rawMarket.closed === true) {
    return true;
  }

  const statusText = String(
    rawMarket.status ||
      rawMarket.marketStatus ||
      rawMarket.state ||
      rawMarket.resolutionStatus ||
      ""
  )
    .trim()
    .toLowerCase();
  if (
    statusText &&
    ["resolved", "settled", "finalized", "closed", "complete", "completed"].some(
      (keyword) => statusText.includes(keyword)
    )
  ) {
    return true;
  }

  return [
    rawMarket.winningOutcome,
    rawMarket.winner,
    rawMarket.resolution,
    rawMarket.resolvedAt,
    rawMarket.finalOutcome,
    rawMarket.result
  ].some(hasResolutionFieldValue);
}

async function importSingleMarket(identifier, providedIdentifier = null, options = {}) {
  const normalizedIdentifier = providedIdentifier || parseMarketIdentifier(identifier);
  if (!normalizedIdentifier.trimmed) {
    return null;
  }

  const slug = normalizedIdentifier.slug || normalizedIdentifier.trimmed;

  const endpoints = [];
  if (!normalizedIdentifier.isUrl && isLikelyMarketId(normalizedIdentifier.trimmed)) {
    endpoints.push({
      url: `https://gamma-api.polymarket.com/markets/${encodeURIComponent(
        normalizedIdentifier.trimmed
      )}`
    });
  }
  endpoints.push({
    url: `https://gamma-api.polymarket.com/markets/slug/${encodeURIComponent(slug)}`
  });
  endpoints.push({
    url: `https://gamma-api.polymarket.com/markets?slug=${encodeURIComponent(slug)}`
  });
  endpoints.push({
    url: `https://gamma-api.polymarket.com/markets?search=${encodeURIComponent(
      slug
    )}&limit=25`
  });

  for (const endpoint of endpoints) {
    const raw = await fetchMarketsFromEndpoint(endpoint.url);
    if (Array.isArray(raw) && raw.length > 0) {
      const picked = pickMarketImportCandidate(raw, normalizedIdentifier);
      if (!picked) {
        continue;
      }
      if (options.skipResolved && isMarketResolvedOrClosed(picked)) {
        continue;
      }
      const normalized = normalizeAndStoreImportedMarket(picked);
      if (normalized) {
        return normalized;
      }
      continue;
    }

  }

  return null;
}

async function importEventMarkets(identifier, providedIdentifier = null) {
  const normalizedIdentifier = providedIdentifier || parseMarketIdentifier(identifier);
  if (!normalizedIdentifier.trimmed) {
    return { markets: [], event: null, skippedResolvedCount: 0 };
  }

  const slug = normalizedIdentifier.slug || normalizedIdentifier.trimmed;
  const endpoints = [
    `https://gamma-api.polymarket.com/events/slug/${encodeURIComponent(slug)}`,
    `https://gamma-api.polymarket.com/events?slug=${encodeURIComponent(slug)}`,
    `https://gamma-api.polymarket.com/events?search=${encodeURIComponent(slug)}&limit=25`
  ];
  let matchedEvent = null;
  let matchedEventSkippedResolvedCount = 0;

  for (const endpoint of endpoints) {
    const rawEvents = await fetchEventsFromEndpoint(endpoint);
    if (!rawEvents.length) {
      continue;
    }

    const pickedEvent = pickEventImportCandidate(rawEvents, normalizedIdentifier);
    if (!pickedEvent) {
      continue;
    }
    matchedEvent = pickedEvent;

    const imported = [];
    const seen = new Set();
    const markets = eventMarketEntries(pickedEvent);
    let skippedResolvedCount = 0;

    for (const rawEntry of markets) {
      const rawMarket =
        rawEntry && typeof rawEntry === "object" && rawEntry.market
          ? rawEntry.market
          : rawEntry;

      if (typeof rawMarket === "string" || typeof rawMarket === "number") {
        const marketRef = String(rawMarket).trim();
        if (!marketRef) {
          continue;
        }
        const dedupeKey = marketRef.toLowerCase();
        if (seen.has(dedupeKey)) {
          continue;
        }
        seen.add(dedupeKey);
        const normalized = await importSingleMarket(
          marketRef,
          parseMarketIdentifier(marketRef),
          { skipResolved: true }
        );
        if (normalized) {
          imported.push(normalized);
        }
        continue;
      }

      if (!rawMarket || typeof rawMarket !== "object") {
        continue;
      }

      if (isMarketResolvedOrClosed(rawEntry) || isMarketResolvedOrClosed(rawMarket)) {
        skippedResolvedCount += 1;
        continue;
      }

      const marketRef = extractMarketRef(rawMarket);
      const dedupeKey = marketRef.toLowerCase();
      if (dedupeKey && seen.has(dedupeKey)) {
        continue;
      }
      if (dedupeKey) {
        seen.add(dedupeKey);
      }

      let normalized = null;
      if (rawMarketHasOutcomeData(rawMarket)) {
        normalized = normalizeAndStoreImportedMarket(rawMarket);
      }

      if (!normalized && marketRef) {
        normalized = await importSingleMarket(
          marketRef,
          parseMarketIdentifier(marketRef),
          { skipResolved: true }
        );
      }

      if (normalized) {
        imported.push(normalized);
      }
    }

    if (imported.length) {
      return { markets: imported, event: pickedEvent, skippedResolvedCount };
    }
    matchedEventSkippedResolvedCount = Math.max(
      matchedEventSkippedResolvedCount,
      skippedResolvedCount
    );
  }

  return {
    markets: [],
    event: matchedEvent,
    skippedResolvedCount: matchedEvent ? matchedEventSkippedResolvedCount : 0
  };
}

async function importMarkets(identifier) {
  const normalizedIdentifier = parseMarketIdentifier(identifier);
  if (!normalizedIdentifier.trimmed) {
    return {
      markets: [],
      importType: "market",
      eventTitle: "",
      skippedResolvedCount: 0
    };
  }

  const single = await importSingleMarket(identifier, normalizedIdentifier);
  if (single) {
    return {
      markets: [single],
      importType: "market",
      eventTitle: "",
      skippedResolvedCount: 0
    };
  }

  const eventImport = await importEventMarkets(identifier, normalizedIdentifier);
  if (eventImport.markets.length) {
    return {
      markets: eventImport.markets,
      importType: "event",
      eventTitle: String(
        eventImport.event?.title || eventImport.event?.name || normalizedIdentifier.slug
      ),
      skippedResolvedCount: Number(eventImport.skippedResolvedCount || 0)
    };
  }

  if (eventImport.event) {
    return {
      markets: [],
      importType: "event",
      eventTitle: String(
        eventImport.event?.title || eventImport.event?.name || normalizedIdentifier.slug
      ),
      skippedResolvedCount: Number(eventImport.skippedResolvedCount || 0)
    };
  }

  return {
    markets: [],
    importType: "market",
    eventTitle: "",
    skippedResolvedCount: 0
  };
}

async function searchMarkets(query) {
  const trimmed = String(query || "").trim().toLowerCase();
  if (!trimmed) {
    return [];
  }

  const localMatches = Array.from(gameState.markets.values()).filter((market) => {
    const text = `${market.title} ${market.description} ${market.tags.join(" ")}`.toLowerCase();
    return text.includes(trimmed);
  });

  if (localMatches.length >= 20) {
    return localMatches.sort(marketSort).slice(0, 20);
  }

  const endpoints = [
    `https://gamma-api.polymarket.com/markets?search=${encodeURIComponent(trimmed)}&limit=40`,
    `https://gamma-api.polymarket.com/markets?q=${encodeURIComponent(trimmed)}&limit=40`
  ];

  const combined = new Map();
  localMatches.forEach((market) => combined.set(market.id, market));

  for (const endpoint of endpoints) {
    const rawMarkets = await fetchMarketsFromEndpoint(endpoint);
    if (!rawMarkets.length) {
      continue;
    }
    rawMarkets.forEach((raw) => {
      const normalized = normalizeGammaMarket(
        raw,
        gameState.markets.get(String(raw.id || raw.market_id || raw.conditionId || raw.slug))
      );
      if (normalized) {
        ensureHistorySnapshot(normalized);
        gameState.markets.set(normalized.id, normalized);
        combined.set(normalized.id, normalized);
      }
    });
    if (combined.size >= 20) {
      break;
    }
  }

  return Array.from(combined.values()).sort(marketSort).slice(0, 20);
}

async function marketTick() {
  const synced = await syncPolymarketMarkets();
  if (!synced) {
    if (!gameState.markets.size) {
      resetFallbackMarkets();
    } else {
      driftFallbackPrices();
    }
  }

  if (synced) {
    gameState.markets.forEach((market) => {
      ensureHistorySnapshot(market);
    });
  }

  gameState.lastSyncAt = nowIso();
  broadcastUpdates();
}

app.post("/api/login", (req, res) => {
  const safeName = sanitizeName(req.body?.name);
  if (!safeName) {
    res.status(400).json({ error: "Please enter a name." });
    return;
  }

  const player = ensurePlayer(safeName);
  const token = randomToken(18);
  gameState.playerTokens.set(token, player.id);

  res.json({
    token,
    state: buildGameStatePayload(player)
  });
});

app.get("/api/state", (req, res) => {
  const token = extractPlayerToken(req);
  const player = playerFromToken(token);
  res.json(buildGameStatePayload(player));
});

app.get("/api/markets/:marketId", (req, res) => {
  const marketId = String(req.params.marketId || "");
  const market = gameState.markets.get(marketId);
  if (!market || !gameState.allowedMarketIds.has(marketId)) {
    res.status(404).json({ error: "Market not found." });
    return;
  }

  const token = extractPlayerToken(req);
  const player = playerFromToken(token);
  const position = player?.positions?.[marketId] || {};

  res.json({
    ...marketSummary(market, player || null),
    history: market.history,
    playerPosition: position
  });
});

app.post("/api/trade", authPlayer, (req, res) => {
  if (!gameState.tradingOpen) {
    res.status(403).json({ error: "Trading is currently closed." });
    return;
  }

  const marketId = String(req.body?.marketId || "");
  const side = String(req.body?.side || "").toLowerCase();
  const outcome = String(req.body?.outcome || "");
  const requestedAmount = Number(req.body?.amount);

  if (!marketId || !outcome || !["buy", "sell"].includes(side)) {
    res.status(400).json({ error: "Invalid trade payload." });
    return;
  }

  if (!Number.isFinite(requestedAmount) || requestedAmount < MIN_TRADE_AMOUNT) {
    res
      .status(400)
      .json({ error: `Amount must be at least $${MIN_TRADE_AMOUNT}.` });
    return;
  }

  const market = gameState.markets.get(marketId);
  if (!market || !gameState.allowedMarketIds.has(marketId)) {
    res.status(404).json({ error: "Market is not tradable." });
    return;
  }

  if (!market.outcomes.includes(outcome)) {
    res.status(400).json({ error: "Invalid outcome selection." });
    return;
  }

  const player = req.player;
  const positionBucket = ensurePositionBucket(player, marketId);
  const price = clampPrice(market.prices[outcome]);

  let amount = roundMoney(requestedAmount);
  let shares = roundMoney(amount / price);

  if (side === "buy") {
    if (amount > player.cash) {
      res.status(400).json({ error: "Not enough cash to place this buy order." });
      return;
    }
    player.cash = roundMoney(player.cash - amount);
    positionBucket[outcome] = roundMoney((positionBucket[outcome] || 0) + shares);
  } else {
    const currentShares = Number(positionBucket[outcome] || 0);
    if (currentShares <= 0) {
      res.status(400).json({ error: "No shares available to sell for this outcome." });
      return;
    }
    const maxSellValue = roundMoney(currentShares * price);
    if (amount > maxSellValue) {
      amount = maxSellValue;
      shares = roundMoney(amount / price);
    }
    if (shares > currentShares) {
      shares = currentShares;
      amount = roundMoney(shares * price);
    }
    positionBucket[outcome] = roundMoney(currentShares - shares);
    if (positionBucket[outcome] <= 0) {
      delete positionBucket[outcome];
    }
    player.cash = roundMoney(player.cash + amount);
    prunePositionBucket(player, marketId);
  }

  const trade = {
    id: randomToken(8),
    at: nowIso(),
    marketId,
    marketTitle: market.title,
    side,
    outcome,
    amount,
    shares,
    price: roundMoney(price)
  };

  recordTrade(player, trade);
  broadcastUpdates();

  res.json({
    trade,
    state: buildGameStatePayload(player)
  });
});

app.post("/api/admin/login", (req, res) => {
  const password = String(req.body?.password || "");
  if (!password || password !== ADMIN_PASSWORD) {
    res.status(401).json({ error: "Invalid password." });
    return;
  }
  const token = randomToken(18);
  gameState.adminTokens.add(token);
  res.json({ token, state: buildAdminStatePayload() });
});

app.get("/api/admin/state", authAdmin, (_req, res) => {
  res.json(buildAdminStatePayload());
});

app.post("/api/admin/settings", authAdmin, (req, res) => {
  if (typeof req.body?.tradingOpen === "boolean") {
    gameState.tradingOpen = req.body.tradingOpen;
  }
  broadcastUpdates();
  res.json(buildAdminStatePayload());
});

app.post("/api/admin/save-state", authAdmin, async (_req, res) => {
  try {
    await persistStateNow();
    res.json({
      ok: true,
      savedAt: nowIso(),
      state: buildAdminStatePayload()
    });
  } catch (error) {
    res.status(500).json({ error: `Unable to save state: ${error.message}` });
  }
});

app.post("/api/admin/reset-game", authAdmin, (_req, res) => {
  resetGameState();
  io.emit("game:reset", { at: nowIso() });
  broadcastUpdates();
  res.json(buildAdminStatePayload());
});

app.post("/api/admin/allow-market", authAdmin, (req, res) => {
  const marketId = String(req.body?.marketId || "");
  const allowed = Boolean(req.body?.allowed);
  if (!gameState.markets.has(marketId)) {
    res.status(404).json({ error: "Market not found." });
    return;
  }

  if (allowed) {
    gameState.allowedMarketIds.add(marketId);
  } else {
    gameState.allowedMarketIds.delete(marketId);
  }

  broadcastUpdates();
  res.json(buildAdminStatePayload());
});

app.post("/api/admin/allowed-markets", authAdmin, (req, res) => {
  const marketIds = Array.isArray(req.body?.marketIds)
    ? req.body.marketIds.map((id) => String(id))
    : [];
  const validIds = marketIds.filter((id) => gameState.markets.has(id));
  gameState.allowedMarketIds = new Set(validIds);
  broadcastUpdates();
  res.json(buildAdminStatePayload());
});

app.get("/api/admin/search-markets", authAdmin, async (req, res) => {
  const q = String(req.query?.q || "").trim();
  if (!q) {
    res.json({ markets: [] });
    return;
  }
  const markets = await searchMarkets(q);
  res.json({
    markets: markets.map((market) => ({
      id: market.id,
      title: market.title,
      outcomes: market.outcomes,
      prices: market.prices,
      url: market.url,
      source: market.source,
      allowed: gameState.allowedMarketIds.has(market.id)
    }))
  });
});

app.post("/api/admin/import-market", authAdmin, async (req, res) => {
  const identifier = String(req.body?.identifier || "");
  const allow = req.body?.allow !== false;
  const result = await importMarkets(identifier);
  if (!result.markets.length) {
    if (result.importType === "event" && result.skippedResolvedCount > 0) {
      const eventLabel = result.eventTitle || "event";
      res.status(409).json({
        error: `No markets imported from "${eventLabel}" because they are resolved/closed.`
      });
      return;
    }
    res.status(404).json({ error: "Unable to import market." });
    return;
  }

  if (allow) {
    result.markets.forEach((market) => {
      gameState.allowedMarketIds.add(market.id);
    });
  }

  const importedMarkets = result.markets.map((market) => ({
    id: market.id,
    title: market.title,
    outcomes: market.outcomes,
    prices: market.prices,
    allowed: gameState.allowedMarketIds.has(market.id),
    url: market.url
  }));

  broadcastUpdates();
  res.json({
    market: importedMarkets[0],
    markets: importedMarkets,
    importedCount: importedMarkets.length,
    importedType: result.importType,
    eventTitle: result.eventTitle,
    skippedResolvedCount: Number(result.skippedResolvedCount || 0),
    state: buildAdminStatePayload()
  });
});

app.post("/api/admin/refresh-markets", authAdmin, async (_req, res) => {
  await marketTick();
  res.json(buildAdminStatePayload());
});

io.on("connection", (socket) => {
  socket.on("player:join", ({ token } = {}) => {
    const player = playerFromToken(token);
    if (!player) {
      socket.emit("auth:error", { message: "Invalid player token." });
      return;
    }
    socket.join(`player:${player.id}`);
    socket.emit("player:update", { player: computePlayerSnapshot(player) });
  });

  socket.on("admin:join", ({ token } = {}) => {
    if (!token || !gameState.adminTokens.has(token)) {
      socket.emit("auth:error", { message: "Invalid admin token." });
      return;
    }
    socket.join("admins");
    socket.emit("admin:update", buildAdminStatePayload());
  });
});

const loadedPersistedState = loadPersistedState();
if (!loadedPersistedState || !gameState.markets.size) {
  resetFallbackMarkets();
}
marketTick().catch(() => {
  gameState.lastSyncAt = nowIso();
});
setInterval(() => {
  marketTick().catch(() => {
    gameState.lastSyncAt = nowIso();
  });
}, MARKET_SYNC_INTERVAL_MS);

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(
    `Oscar party app running on http://localhost:${PORT} (admin password: ${ADMIN_PASSWORD})`
  );
});
