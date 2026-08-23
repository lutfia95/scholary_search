const OPENALEX_URL = "https://api.openalex.org/works";
const DEFAULT_LIMIT = 35;
const OPENALEX_PAGE_SIZE = 200;
const CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_NETWORK_EDGES = 900;
const MAX_NODE_DEGREE = 14;
const PREPRINT_TOKENS = [
  "arxiv",
  "biorxiv",
  "medrxiv",
  "chemrxiv",
  "ssrn",
  "research square",
  "preprint",
];

const STOPWORDS = new Set([
  "about",
  "after",
  "also",
  "among",
  "analysis",
  "based",
  "before",
  "between",
  "could",
  "early",
  "find",
  "from",
  "have",
  "help",
  "into",
  "like",
  "make",
  "many",
  "more",
  "need",
  "paper",
  "papers",
  "possible",
  "problem",
  "research",
  "search",
  "should",
  "show",
  "some",
  "study",
  "than",
  "that",
  "their",
  "them",
  "these",
  "those",
  "through",
  "understand",
  "using",
  "want",
  "were",
  "what",
  "when",
  "which",
  "with",
  "would",
]);

const MONTH_OPTIONS = [
  { value: "01", label: "Jan" },
  { value: "02", label: "Feb" },
  { value: "03", label: "Mar" },
  { value: "04", label: "Apr" },
  { value: "05", label: "May" },
  { value: "06", label: "Jun" },
  { value: "07", label: "Jul" },
  { value: "08", label: "Aug" },
  { value: "09", label: "Sep" },
  { value: "10", label: "Oct" },
  { value: "11", label: "Nov" },
  { value: "12", label: "Dec" },
];

const CURRENT_YEAR = new Date().getFullYear();

const queryInput = document.getElementById("queryInput");
const viewSelect = document.getElementById("viewSelect");
const modeSelect = document.getElementById("modeSelect");
const sortSelect = document.getElementById("sortSelect");
const limitSelect = document.getElementById("limitSelect");
const fromMonthSelect = document.getElementById("fromMonthSelect");
const fromYearSelect = document.getElementById("fromYearSelect");
const toMonthSelect = document.getElementById("toMonthSelect");
const toYearSelect = document.getElementById("toYearSelect");
const searchButton = document.getElementById("searchButton");
const statusText = document.getElementById("statusText");
const summaryText = document.getElementById("summaryText");
const resultsList = document.getElementById("resultsList");
const emptyState = document.getElementById("emptyState");
const resultCount = document.getElementById("resultCount");
const preprintCount = document.getElementById("preprintCount");
const openAccessCount = document.getElementById("openAccessCount");
const citationCount = document.getElementById("citationCount");
const clearButton = document.getElementById("clearButton");
const papersPanel = document.getElementById("papersPanel");
const networkSummary = document.getElementById("networkSummary");
const networkPanel = document.getElementById("networkPanel");
const networkCanvas = document.getElementById("networkCanvas");
const tabButtons = [...document.querySelectorAll("[data-tab]")];

let activeResults = [];
let activeSearchTerms = [];
let activeTab = "all";
let currentAbortController = null;
let networkState = null;
let resizeTimer = null;

function setStatus(message) {
  statusText.textContent = message;
}

function setSummary(message) {
  summaryText.textContent = message;
}

function escapeHtml(value) {
  return String(value || "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function fillSelect(select, options, selectedValue) {
  select.innerHTML = options
    .map((option) => `<option value="${option.value}"${option.value === selectedValue ? " selected" : ""}>${option.label}</option>`)
    .join("");
}

function populateDateFilters() {
  const yearOptions = [{ value: "", label: "Any" }];
  for (let year = CURRENT_YEAR; year >= 1990; year -= 1) {
    yearOptions.push({ value: String(year), label: String(year) });
  }

  fillSelect(fromMonthSelect, MONTH_OPTIONS, "01");
  fillSelect(toMonthSelect, MONTH_OPTIONS, String(new Date().getMonth() + 1).padStart(2, "0"));
  fillSelect(fromYearSelect, yearOptions, String(Math.max(1990, CURRENT_YEAR - 5)));
  fillSelect(toYearSelect, yearOptions, String(CURRENT_YEAR));
}

function selectedDate(monthSelect, yearSelect, boundary) {
  if (!yearSelect.value) {
    return null;
  }
  const day =
    boundary === "start"
      ? "01"
      : String(new Date(Number(yearSelect.value), Number(monthSelect.value), 0).getDate()).padStart(2, "0");
  return `${yearSelect.value}-${monthSelect.value}-${day}`;
}

function readDateRange() {
  const fromDate = selectedDate(fromMonthSelect, fromYearSelect, "start");
  const toDate = selectedDate(toMonthSelect, toYearSelect, "end");
  if (fromDate && toDate && fromDate > toDate) {
    return { error: "The start date must be before the end date." };
  }
  return { fromDate, toDate, error: null };
}

function tokenize(text) {
  return (text || "")
    .toLowerCase()
    .match(/[a-z0-9]+/g)
    ?.filter((token) => token.length > 2 && !STOPWORDS.has(token)) || [];
}

function normalizeKeywordText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function parseSearchTerms(query) {
  return query
    .split(";")
    .map(normalizeKeywordText)
    .filter(Boolean);
}

function searchTextFromTerms(terms, fallback) {
  return terms.length ? terms.join(" ") : fallback.trim();
}

function isPreprint(raw) {
  const type = String(raw.type || "").toLowerCase();
  const sourceName = String(raw.primary_location?.source?.display_name || "").toLowerCase();
  return type === "preprint" || PREPRINT_TOKENS.some((token) => sourceName.includes(token));
}

function abstractFromInvertedIndex(index) {
  if (!index || typeof index !== "object") {
    return "";
  }

  const words = [];
  for (const [word, positions] of Object.entries(index)) {
    if (!Array.isArray(positions)) {
      continue;
    }
    for (const position of positions) {
      words[position] = word;
    }
  }

  return words.filter(Boolean).join(" ");
}

function workUrl(raw) {
  return raw.primary_location?.landing_page_url || raw.ids?.doi || raw.doi || raw.id || "";
}

function normalizeResult(raw) {
  const abstract = abstractFromInvertedIndex(raw.abstract_inverted_index);
  const publicationDate = raw.publication_date || (raw.publication_year ? `${raw.publication_year}` : "");
  const venue = raw.primary_location?.source?.display_name || raw.host_venue?.display_name || "Unknown venue";

  return {
    id: raw.id,
    title: raw.display_name || "Untitled",
    year: raw.publication_year || null,
    date: publicationDate,
    citations: Number(raw.cited_by_count || 0),
    kind: isPreprint(raw) ? "preprint" : "published",
    type: raw.type || "work",
    venue,
    authors: Array.isArray(raw.authorships)
      ? raw.authorships
          .slice(0, 7)
          .map((item) => item.author?.display_name)
          .filter(Boolean)
          .join(", ")
      : "",
    abstract,
    doi: raw.doi || raw.ids?.doi || "",
    url: workUrl(raw),
    openAccess: Boolean(raw.open_access?.is_oa),
  };
}

function searchCacheKey(query, dateRange) {
  return JSON.stringify({
    q: query.toLowerCase(),
    sort: sortSelect.value,
    limit: limitSelect.value,
    from: dateRange.fromDate,
    to: dateRange.toDate,
  });
}

function getCachedResults(key) {
  try {
    const cached = JSON.parse(localStorage.getItem(`scientific-check:${key}`) || "null");
    if (!cached || Date.now() - cached.savedAt > CACHE_TTL_MS) {
      return null;
    }
    return cached.results;
  } catch {
    return null;
  }
}

function setCachedResults(key, results) {
  try {
    localStorage.setItem(`scientific-check:${key}`, JSON.stringify({ savedAt: Date.now(), results }));
  } catch {
    // Browsers can reject localStorage in privacy modes. Search should still work.
  }
}

function storeCurrentSearch() {
  try {
    localStorage.setItem(
      "scientific-check:lastSearch",
      JSON.stringify({
        query: queryInput.value.trim(),
        terms: activeSearchTerms,
        view: viewSelect.value,
        mode: modeSelect.value,
        sort: sortSelect.value,
        limit: limitSelect.value,
        savedAt: Date.now(),
        results: activeResults,
      })
    );
  } catch {
    // Search remains usable when browser storage is unavailable.
  }
}

function requestLimit() {
  return limitSelect.value === "all" ? null : Number(limitSelect.value || DEFAULT_LIMIT);
}

function sortParam() {
  if (sortSelect.value === "newest") {
    return "publication_date:desc";
  }
  if (sortSelect.value === "cited") {
    return "cited_by_count:desc";
  }
  return "relevance_score:desc";
}

async function fetchResults(query, dateRange) {
  const searchText = searchTextFromTerms(activeSearchTerms, query);
  const filters = ["is_paratext:false"];
  if (dateRange.fromDate) {
    filters.push(`from_publication_date:${dateRange.fromDate}`);
  }
  if (dateRange.toDate) {
    filters.push(`to_publication_date:${dateRange.toDate}`);
  }

  const results = [];
  const selectedLimit = requestLimit();
  const pageSize = selectedLimit ? Math.min(selectedLimit, OPENALEX_PAGE_SIZE) : OPENALEX_PAGE_SIZE;
  let cursor = "*";

  while (true) {
    const params = new URLSearchParams({
      search: searchText,
      "per-page": String(pageSize),
      sort: sortParam(),
      filter: filters.join(","),
      mailto: "scholary-search@example.com",
    });

    params.set("cursor", cursor);
    const target = selectedLimit ? selectedLimit.toLocaleString() : "all";
    setStatus(`Searching results... ${results.length.toLocaleString()} / ${target} loaded`);

    const response = await fetch(`${OPENALEX_URL}?${params.toString()}`, {
      signal: currentAbortController.signal,
    });

    if (!response.ok) {
      throw new Error(`OpenAlex returned HTTP ${response.status}.`);
    }

    const payload = await response.json();
    const pageResults = Array.isArray(payload.results) ? payload.results : [];
    results.push(...pageResults.map(normalizeResult));

    if ((selectedLimit && results.length >= selectedLimit) || pageResults.length < pageSize) {
      break;
    }

    cursor = payload.meta?.next_cursor;
    if (!cursor) {
      break;
    }
  }

  return selectedLimit ? results.slice(0, selectedLimit) : results;
}

function filterResults(results) {
  const mode = modeSelect.value;
  let filtered = results;

  if (mode === "preprints") {
    filtered = filtered.filter((paper) => paper.kind === "preprint");
  } else if (mode === "published") {
    filtered = filtered.filter((paper) => paper.kind !== "preprint");
  } else if (mode === "open") {
    filtered = filtered.filter((paper) => paper.openAccess);
  }

  if (activeTab === "preprints") {
    filtered = filtered.filter((paper) => paper.kind === "preprint");
  } else if (activeTab === "published") {
    filtered = filtered.filter((paper) => paper.kind !== "preprint");
  } else if (activeTab === "open") {
    filtered = filtered.filter((paper) => paper.openAccess);
  }

  return filtered;
}

function updateMetrics(results) {
  const preprints = results.filter((paper) => paper.kind === "preprint").length;
  const openAccess = results.filter((paper) => paper.openAccess).length;
  const citations = results.reduce((sum, paper) => sum + paper.citations, 0);

  resultCount.textContent = String(results.length);
  preprintCount.textContent = String(preprints);
  openAccessCount.textContent = String(openAccess);
  citationCount.textContent = citations.toLocaleString();
}

function paperMeta(paper) {
  return [
    paper.date || paper.year || "No date",
    paper.venue,
    paper.authors || "Unknown authors",
  ]
    .filter(Boolean)
    .join(" · ");
}

function paperDomId(paper) {
  return `paper-${String(paper.id).replace(/[^a-z0-9]+/gi, "-")}`;
}

function matchedKeywordCount(paper) {
  if (!activeSearchTerms.length) {
    return 0;
  }
  const searchable = ` ${normalizeKeywordText(`${paper.title} ${paper.abstract} ${paper.venue} ${paper.authors}`)} `;
  return activeSearchTerms.filter((term) => searchable.includes(` ${term} `)).length;
}

function renderPaperCard(paper) {
  const abstract = paper.abstract
    ? `${escapeHtml(paper.abstract.slice(0, 520))}${paper.abstract.length > 520 ? "..." : ""}`
    : "No abstract is available from OpenAlex for this result.";
  const doiLink = paper.doi
    ? `<a class="icon-link" href="${escapeHtml(paper.doi)}" target="_blank" rel="noreferrer">DOI</a>`
    : "";
  const matchCount = matchedKeywordCount(paper);
  const keywordBadge = activeSearchTerms.length
    ? `<span class="paper-keywords">${matchCount}/${activeSearchTerms.length} keywords</span>`
    : "";

  return `
    <article id="${escapeHtml(paperDomId(paper))}" class="paper-card">
      <div class="paper-topline">
        <span class="badge ${paper.kind === "preprint" ? "badge-preprint" : "badge-published"}">${paper.kind === "preprint" ? "Preprint" : "Published"}</span>
        ${paper.openAccess ? `<span class="badge badge-open">Open access</span>` : ""}
        <span class="paper-type">${escapeHtml(paper.type)}</span>
        <span class="paper-citations">${paper.citations.toLocaleString()} cites</span>
        ${keywordBadge}
      </div>
      <h2>${escapeHtml(paper.title)}</h2>
      <p class="paper-meta">${escapeHtml(paperMeta(paper))}</p>
      <p class="paper-abstract">${abstract}</p>
      <div class="paper-actions">
        ${paper.url ? `<a class="primary-link" href="${escapeHtml(paper.url)}" target="_blank" rel="noreferrer">Open source</a>` : ""}
        ${doiLink}
        <a class="icon-link" href="${escapeHtml(paper.id)}" target="_blank" rel="noreferrer">OpenAlex</a>
      </div>
    </article>
  `;
}

function renderResults() {
  const visibleResults = filterResults(activeResults);
  updateMetrics(activeResults);
  resultsList.innerHTML = visibleResults.map(renderPaperCard).join("");
  emptyState.hidden = visibleResults.length > 0;
  if (activeResults.length) {
    storeCurrentSearch();
  }

  tabButtons.forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === activeTab);
  });
}

function clearNetwork() {
  if (networkState?.destroy) {
    networkState.destroy();
  }
  networkState = null;
  networkCanvas.innerHTML = "";
}

function renderNetworkEmpty(message) {
  clearNetwork();
  networkCanvas.innerHTML = `<div class="network-empty">${escapeHtml(message)}</div>`;
}

function renderActiveView() {
  const showNetwork = viewSelect.value === "network";
  document.body.classList.toggle("network-view", showNetwork);
  papersPanel.hidden = showNetwork;
  networkPanel.hidden = !showNetwork;

  if (showNetwork) {
    buildNetworkFromCurrentResults();
  } else {
    clearNetwork();
  }
}

function topTermCounts(text) {
  const counts = new Map();
  for (const token of tokenize(text)) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 90);
}

function vectorizePapers(papers) {
  const docs = papers
    .map((paper, index) => ({
      index,
      paper,
      terms: topTermCounts(`${paper.title} ${paper.abstract}`),
    }))
    .filter((doc) => doc.terms.length >= 6);

  const docFrequency = new Map();
  for (const doc of docs) {
    for (const [term] of doc.terms) {
      docFrequency.set(term, (docFrequency.get(term) || 0) + 1);
    }
  }

  const totalDocs = docs.length || 1;
  return docs.map((doc) => {
    const vector = new Map();
    let magnitude = 0;
    for (const [term, count] of doc.terms) {
      const idf = Math.log((1 + totalDocs) / (1 + (docFrequency.get(term) || 0))) + 1;
      const weight = (1 + Math.log(count)) * idf;
      vector.set(term, weight);
      magnitude += weight * weight;
    }
    return { ...doc, vector, magnitude: Math.sqrt(magnitude) };
  });
}

function cosineSimilarity(left, right) {
  if (!left.magnitude || !right.magnitude) {
    return 0;
  }

  let dot = 0;
  const [small, large] = left.vector.size < right.vector.size ? [left.vector, right.vector] : [right.vector, left.vector];
  for (const [term, weight] of small) {
    dot += weight * (large.get(term) || 0);
  }
  return dot / (left.magnitude * right.magnitude);
}

function buildSimilarityEdges(docs) {
  const candidates = [];
  for (let i = 0; i < docs.length; i += 1) {
    for (let j = i + 1; j < docs.length; j += 1) {
      const similarity = cosineSimilarity(docs[i], docs[j]);
      if (similarity >= 0.055) {
        candidates.push({ source: i, target: j, similarity });
      }
    }
  }

  candidates.sort((a, b) => b.similarity - a.similarity);
  const degree = new Map();
  const edges = [];

  for (const edge of candidates) {
    const sourceDegree = degree.get(edge.source) || 0;
    const targetDegree = degree.get(edge.target) || 0;
    if (sourceDegree >= MAX_NODE_DEGREE || targetDegree >= MAX_NODE_DEGREE) {
      continue;
    }
    edges.push(edge);
    degree.set(edge.source, sourceDegree + 1);
    degree.set(edge.target, targetDegree + 1);
    if (edges.length >= MAX_NETWORK_EDGES) {
      break;
    }
  }

  return edges;
}

function tooltipText(paper) {
  return `
    <div class="vis-tooltip-title">${escapeHtml(paper.title)}</div>
    <div>${escapeHtml(paper.venue)}</div>
    <div>${escapeHtml(`${paper.date || paper.year || "No date"} · ${paper.kind} · ${paper.citations.toLocaleString()} citations`)}</div>
  `;
}

function selectedPaperSummary(paper) {
  return `${paper.title} · ${paper.venue} · ${paper.citations.toLocaleString()} citations`;
}

function paperAbstractSnippet(paper) {
  if (!paper.abstract) {
    return "No abstract is available from OpenAlex for this result.";
  }
  return `${paper.abstract.slice(0, 900)}${paper.abstract.length > 900 ? "..." : ""}`;
}

function actionLink(label, url, primary = false) {
  if (!url) {
    return `<span class="node-menu-link disabled">${label}</span>`;
  }
  return `<a class="node-menu-link${primary ? " primary" : ""}" href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${label}</a>`;
}

function hideNodeMenu() {
  networkCanvas.querySelector(".node-action-menu")?.remove();
}

function showNodeMenu(paper, point) {
  hideNodeMenu();

  const menu = document.createElement("div");
  menu.className = "node-action-menu";
  menu.innerHTML = `
    <div class="node-menu-title">${escapeHtml(paper.title)}</div>
    <div class="node-menu-meta">${escapeHtml(`${paper.date || paper.year || "No date"} · ${paper.venue}`)}</div>
    <div class="node-menu-actions">
      <button type="button" class="node-menu-link" data-action="abstract">Abstract</button>
      ${actionLink("Open source", paper.url, true)}
      ${actionLink("DOI", paper.doi)}
      ${actionLink("OpenAlex", paper.id)}
    </div>
    <div class="node-menu-abstract" hidden>${escapeHtml(paperAbstractSnippet(paper))}</div>
  `;

  networkCanvas.appendChild(menu);
  const bounds = networkCanvas.getBoundingClientRect();
  const menuBounds = menu.getBoundingClientRect();
  const x = Math.max(10, Math.min(bounds.width - menuBounds.width - 10, point.x + 14));
  const y = Math.max(10, Math.min(bounds.height - menuBounds.height - 10, point.y + 14));
  menu.style.transform = `translate(${x}px, ${y}px)`;

  menu.querySelector('[data-action="abstract"]')?.addEventListener("click", () => {
    const abstract = menu.querySelector(".node-menu-abstract");
    abstract.hidden = !abstract.hidden;
  });
}

function renderNetwork(docs, edges, skipped = 0) {
  if (!window.vis?.Network) {
    renderNetworkEmpty("The network library did not load. Check the browser connection and refresh.");
    return;
  }

  clearNetwork();
  networkCanvas.innerHTML = "";
  const defaultSummary = `Network built from ${docs.length} loaded result${docs.length === 1 ? "" : "s"} using title and abstract similarity. ${edges.length} link${edges.length === 1 ? "" : "s"} shown${skipped ? `; ${skipped} skipped for sparse text` : ""}.`;

  const nodes = docs.map((doc, index) => {
    const paper = doc.paper;
    const isPreprintNode = paper.kind === "preprint";
    const size = Math.max(7, Math.min(34, 7 + Math.log1p(paper.citations) * 2.7));
    const color = isPreprintNode
      ? { background: "#8e5b2a", border: "#523112", highlight: { background: "#c48a52", border: "#241306" } }
      : { background: "#4f8bad", border: "#1c4962", highlight: { background: "#9fc7da", border: "#163346" } };

    return {
      id: index,
      label: "",
      title: tooltipText(paper),
      shape: "dot",
      size,
      color,
      borderWidth: Math.max(1, Math.min(4, Math.log1p(paper.citations) * 0.35)),
      shadow: { enabled: true, color: "rgba(31, 47, 60, 0.24)", size: 8, x: 0, y: 3 },
    };
  });

  const networkEdges = edges.map((edge, index) => ({
    id: index,
    from: edge.source,
    to: edge.target,
    value: edge.similarity,
    width: Math.max(0.45, Math.min(3.6, edge.similarity * 10)),
    color: {
      color: `rgba(60, 124, 152, ${Math.max(0.08, Math.min(0.42, edge.similarity * 1.9)).toFixed(2)})`,
      highlight: "rgba(18, 57, 76, 0.64)",
      hover: "rgba(18, 57, 76, 0.54)",
    },
    smooth: { enabled: true, type: "continuous", roundness: 0.12 },
  }));
  const papersByNodeId = new Map(docs.map((doc, index) => [index, doc.paper]));

  networkState = new vis.Network(
    networkCanvas,
    {
      nodes: new vis.DataSet(nodes),
      edges: new vis.DataSet(networkEdges),
    },
    {
      autoResize: true,
      layout: { improvedLayout: true },
      interaction: {
        dragNodes: true,
        dragView: true,
        hover: true,
        multiselect: false,
        navigationButtons: true,
        selectable: true,
        tooltipDelay: 70,
        zoomView: true,
      },
      physics: {
        enabled: true,
        solver: "forceAtlas2Based",
        stabilization: { enabled: true, iterations: 240, fit: true },
        forceAtlas2Based: {
          gravitationalConstant: -88,
          centralGravity: 0.012,
          springLength: 92,
          springConstant: 0.06,
          damping: 0.42,
          avoidOverlap: 0.35,
        },
        maxVelocity: 42,
        minVelocity: 0.8,
      },
      nodes: {
        font: { size: 0 },
        scaling: { min: 6, max: 36 },
      },
      edges: {
        selectionWidth: 1.6,
        hoverWidth: 1.4,
      },
    }
  );

  networkState.once("stabilizationIterationsDone", () => {
    networkState.setOptions({ physics: { enabled: false } });
    networkState.fit({ animation: { duration: 450, easingFunction: "easeInOutQuad" } });
  });

  networkState.on("selectNode", (params) => {
    const paper = papersByNodeId.get(params.nodes[0]);
    if (paper) {
      networkSummary.textContent = selectedPaperSummary(paper);
    }
  });

  networkState.on("deselectNode", () => {
    hideNodeMenu();
    networkSummary.textContent = defaultSummary;
  });

  networkState.on("click", (params) => {
    if (!params.nodes.length) {
      hideNodeMenu();
      return;
    }
    const paper = papersByNodeId.get(params.nodes[0]);
    if (paper) {
      networkSummary.textContent = selectedPaperSummary(paper);
      showNodeMenu(paper, params.pointer.DOM);
    }
  });

  networkState.on("doubleClick", (params) => {
    if (!params.nodes.length) {
      return;
    }
    const paper = papersByNodeId.get(params.nodes[0]);
    const url = paper?.url || paper?.doi || paper?.id;
    if (url) {
      window.open(url, "_blank", "noopener,noreferrer");
    }
  });
}

function buildNetworkFromCurrentResults() {
  const visibleResults = filterResults(activeResults);
  const docs = vectorizePapers(visibleResults);
  const skipped = visibleResults.length - docs.length;

  if (docs.length < 2) {
    networkPanel.hidden = false;
    renderNetworkEmpty("Need at least two visible results with enough title or abstract text to build a network.");
    networkSummary.textContent = "Need at least two results with enough title or abstract text to build a network.";
    return;
  }

  const edges = buildSimilarityEdges(docs);
  if (!edges.length) {
    networkPanel.hidden = false;
    renderNetworkEmpty(`No strong abstract-similarity links found across ${docs.length} visible results.`);
    networkSummary.textContent = `No strong abstract-similarity links found across ${docs.length} result${docs.length === 1 ? "" : "s"}.`;
    return;
  }

  renderNetwork(docs, edges, skipped);
  networkPanel.hidden = false;
  networkSummary.textContent = `Network built from ${docs.length} loaded result${docs.length === 1 ? "" : "s"} using title and abstract similarity. ${edges.length} link${edges.length === 1 ? "" : "s"} shown${skipped ? `; ${skipped} skipped for sparse text` : ""}.`;
}

async function runSearch() {
  const query = queryInput.value.trim();
  activeSearchTerms = parseSearchTerms(query);
  const dateRange = readDateRange();

  if (!activeSearchTerms.length) {
    setStatus("Enter keywords first.");
    setSummary("Separate keyword phrases with semicolons, for example: gene analysis; genome; RNA sequencing.");
    return;
  }

  if (dateRange.error) {
    setStatus("Invalid date range.");
    setSummary(dateRange.error);
    return;
  }

  if (currentAbortController) {
    currentAbortController.abort();
  }

  const cacheKey = searchCacheKey(query, dateRange);
  const cachedResults = getCachedResults(cacheKey);
  if (cachedResults) {
    activeResults = cachedResults;
    renderResults();
    renderActiveView();
    setStatus("Loaded from cache.");
    networkSummary.textContent = viewSelect.value === "network"
      ? networkSummary.textContent
      : "Switch to Network to connect the cached results by abstract similarity.";
    setSummary(`Showing cached results for "${query}". Search again later for fresh OpenAlex data.`);
    return;
  }

  currentAbortController = new AbortController();
  searchButton.disabled = true;
  clearNetwork();
  networkSummary.textContent = "Search results are stored in the browser for network building.";
  setStatus("Searching papers...");
  setSummary(`Looking for ${activeSearchTerms.length} keyword phrase${activeSearchTerms.length === 1 ? "" : "s"} from ${dateRange.fromDate || "any date"} to ${dateRange.toDate || "today"}.`);
  emptyState.hidden = true;
  resultsList.innerHTML = `<div class="loading-row">Searching OpenAlex and preparing paper cards...</div>`;

  try {
    activeResults = await fetchResults(query, dateRange);
    setCachedResults(cacheKey, activeResults);
    storeCurrentSearch();
    renderResults();
    renderActiveView();
    const visibleCount = filterResults(activeResults).length;
    setStatus(`Found ${visibleCount} matching result${visibleCount === 1 ? "" : "s"}.`);
    if (viewSelect.value !== "network") {
      networkSummary.textContent = visibleCount > 1 ? "Switch to Network to connect these results by abstract similarity." : "Need at least two results to build a network.";
    }
    setSummary(`Preprints, published papers, citations, abstracts, and source links are shown in one list.`);
  } catch (error) {
    if (error.name === "AbortError") {
      return;
    }
    activeResults = [];
    clearNetwork();
    renderResults();
    renderActiveView();
    setStatus("Search failed.");
    setSummary(error.message || "Unexpected search error.");
  } finally {
    searchButton.disabled = false;
  }
}

clearButton.addEventListener("click", () => {
  queryInput.value = "";
  activeResults = [];
  activeSearchTerms = [];
  viewSelect.value = "papers";
  clearNetwork();
  renderResults();
  renderActiveView();
  setStatus("Ready.");
  networkSummary.textContent = "Switch to Network after search to connect papers by abstract similarity.";
  setSummary("Search papers and preprints, then switch views to inspect results or an abstract network.");
});

tabButtons.forEach((button) => {
  button.addEventListener("click", () => {
    activeTab = button.dataset.tab;
    renderResults();
    renderActiveView();
    if (viewSelect.value !== "network") {
      networkSummary.textContent = "Switch to Network to connect the visible results by abstract similarity.";
    }
  });
});

queryInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    runSearch();
  }
});

modeSelect.addEventListener("change", () => {
  renderResults();
  renderActiveView();
  if (viewSelect.value !== "network") {
    networkSummary.textContent = "Switch to Network to connect the visible results by abstract similarity.";
  }
});
viewSelect.addEventListener("change", renderActiveView);
window.addEventListener("resize", () => {
  if (viewSelect.value !== "network") {
    return;
  }
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(renderActiveView, 120);
});
sortSelect.addEventListener("change", runSearch);
limitSelect.addEventListener("change", runSearch);
fromMonthSelect.addEventListener("change", runSearch);
fromYearSelect.addEventListener("change", runSearch);
toMonthSelect.addEventListener("change", runSearch);
toYearSelect.addEventListener("change", runSearch);
searchButton.addEventListener("click", runSearch);

window.addEventListener("load", () => {
  populateDateFilters();
  renderResults();
  renderActiveView();
  runSearch();
});
