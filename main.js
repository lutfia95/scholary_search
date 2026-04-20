const OPENALEX_URL = "https://api.openalex.org/works";
const DEFAULT_LIMIT = 80;
const GRAPH_EDGE_LIMIT = 260;
const MAX_NEIGHBORS = 7;
const PREPRINT_TOKENS = [
  "arxiv",
  "biorxiv",
  "medrxiv",
  "chemrxiv",
  "ssrn",
  "research square",
  "preprint",
];
const STOPWORDS = new Set(["the", "and", "for", "with", "from", "that", "into", "using", "via"]);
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
const kindSelect = document.getElementById("kindSelect");
const fromMonthSelect = document.getElementById("fromMonthSelect");
const fromYearSelect = document.getElementById("fromYearSelect");
const toMonthSelect = document.getElementById("toMonthSelect");
const toYearSelect = document.getElementById("toYearSelect");
const searchButton = document.getElementById("searchButton");
const statusText = document.getElementById("statusText");
const summaryText = document.getElementById("summaryText");
const detailsCard = document.getElementById("detailsCard");
const networkContainer = document.getElementById("network");

let network = null;
let currentAbortController = null;
let papersById = new Map();

function setStatus(message) {
  statusText.textContent = message;
}

function setSummary(message) {
  summaryText.textContent = message;
}

function fillSelect(select, options, selectedValue) {
  select.innerHTML = options
    .map((option) => `<option value="${option.value}"${option.value === selectedValue ? " selected" : ""}>${option.label}</option>`)
    .join("");
}

function populateDateFilters() {
  const yearOptions = [];
  for (let year = CURRENT_YEAR; year >= 1990; year -= 1) {
    yearOptions.push({ value: String(year), label: String(year) });
  }

  fillSelect(fromMonthSelect, MONTH_OPTIONS, "01");
  fillSelect(toMonthSelect, MONTH_OPTIONS, String(new Date().getMonth() + 1).padStart(2, "0"));
  fillSelect(fromYearSelect, yearOptions, String(Math.max(1990, CURRENT_YEAR - 5)));
  fillSelect(toYearSelect, yearOptions, String(CURRENT_YEAR));
}

function selectedDate(selectMonth, selectYear, boundary) {
  const month = selectMonth.value;
  const year = selectYear.value;
  if (!month || !year) {
    return null;
  }
  const day = boundary === "start" ? "01" : String(new Date(Number(year), Number(month), 0).getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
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
    .match(/[a-z0-9]+/g)?.filter((token) => token.length > 2 && !STOPWORDS.has(token)) || [];
}

function isPreprint(result) {
  const type = String(result.type || "").toLowerCase();
  if (type === "preprint") {
    return true;
  }

  const sourceName = String(result.primary_location?.source?.display_name || "").toLowerCase();
  return PREPRINT_TOKENS.some((token) => sourceName.includes(token));
}

function matchesKind(result, kind) {
  if (kind === "all") {
    return true;
  }
  const preprint = isPreprint(result);
  return kind === "preprints" ? preprint : !preprint;
}

function workUrl(result) {
  return (
    result.primary_location?.landing_page_url ||
    result.ids?.doi ||
    result.doi ||
    result.id ||
    ""
  );
}

function buildSignature(result) {
  const signature = new Set();
  const titleTokens = tokenize(result.display_name).slice(0, 8);
  for (const token of titleTokens) {
    signature.add(`t:${token}`);
  }

  const concepts = Array.isArray(result.concepts) ? result.concepts : [];
  for (const concept of concepts.slice(0, 8)) {
    if (concept?.display_name) {
      signature.add(`c:${String(concept.display_name).toLowerCase()}`);
    }
  }

  return signature;
}

function similarity(a, b) {
  const overlap = [...a].filter((value) => b.has(value)).length;
  const denom = a.size + b.size - overlap;
  return denom > 0 ? overlap / denom : 0;
}

function scoreResult(result, queryTokens) {
  const titleTokens = new Set(tokenize(result.display_name));
  let overlap = 0;
  for (const token of queryTokens) {
    if (titleTokens.has(token)) {
      overlap += 1;
    }
  }

  const citations = Math.log1p(Number(result.cited_by_count || 0));
  const year = Number(result.publication_year || 0);
  const recency = year > 2000 ? (year - 2000) * 0.03 : 0;
  return overlap * 3 + citations + recency;
}

function normalizeResult(result) {
  return {
    id: result.id,
    title: result.display_name || "Untitled",
    year: result.publication_year || null,
    citations: Number(result.cited_by_count || 0),
    kind: isPreprint(result) ? "preprint" : "paper",
    url: workUrl(result),
    venue: result.primary_location?.source?.display_name || "Unknown venue",
    authors: Array.isArray(result.authorships)
      ? result.authorships
          .slice(0, 6)
          .map((item) => item.author?.display_name)
          .filter(Boolean)
          .join(", ")
      : "",
    signature: buildSignature(result),
  };
}

async function fetchResults(query, dateRange) {
  const params = new URLSearchParams({
    search: query,
    "per-page": String(DEFAULT_LIMIT),
    sort: "cited_by_count:desc",
    mailto: "scholary-search@example.com",
  });

  const filters = [];
  if (dateRange.fromDate) {
    filters.push(`from_publication_date:${dateRange.fromDate}`);
  }
  if (dateRange.toDate) {
    filters.push(`to_publication_date:${dateRange.toDate}`);
  }
  if (filters.length) {
    params.set("filter", filters.join(","));
  }

  const response = await fetch(`${OPENALEX_URL}?${params.toString()}`, {
    signal: currentAbortController.signal,
  });

  if (!response.ok) {
    throw new Error(`Search failed with status ${response.status}`);
  }

  const payload = await response.json();
  return Array.isArray(payload.results) ? payload.results : [];
}

function buildGraph(results, queryTokens) {
  const normalized = results
    .map(normalizeResult)
    .sort((a, b) => scoreResult(b, queryTokens) - scoreResult(a, queryTokens))
    .slice(0, DEFAULT_LIMIT);

  papersById = new Map(normalized.map((paper) => [paper.id, paper]));

  const nodes = normalized.map((paper) => ({
    id: paper.id,
    label: paper.title.length > 84 ? `${paper.title.slice(0, 81)}...` : paper.title,
    title: `${paper.title}\n${paper.venue}`,
    shape: paper.kind === "preprint" ? "box" : "dot",
    color: paper.kind === "preprint" ? "#ffb562" : "#74b9ff",
    font: { color: "#eaf1ff", face: "Segoe UI", size: 15 },
    borderWidth: 1.5,
    value: Math.max(10, Math.min(58, 14 + Math.log1p(paper.citations) * 6)),
  }));

  const candidateEdges = [];
  const neighborCounts = new Map();

  for (let i = 0; i < normalized.length; i += 1) {
    for (let j = i + 1; j < normalized.length; j += 1) {
      const left = normalized[i];
      const right = normalized[j];
      const sim = similarity(left.signature, right.signature);
      if (sim >= 0.18) {
        candidateEdges.push({
          from: left.id,
          to: right.id,
          value: sim,
          width: 1 + sim * 7,
          color: { color: "rgba(151, 169, 198, 0.30)" },
          smooth: false,
        });
      }
    }
  }

  candidateEdges.sort((a, b) => b.value - a.value);

  const edges = [];
  for (const edge of candidateEdges) {
    const leftCount = neighborCounts.get(edge.from) || 0;
    const rightCount = neighborCounts.get(edge.to) || 0;
    if (leftCount >= MAX_NEIGHBORS || rightCount >= MAX_NEIGHBORS) {
      continue;
    }
    edges.push(edge);
    neighborCounts.set(edge.from, leftCount + 1);
    neighborCounts.set(edge.to, rightCount + 1);
    if (edges.length >= GRAPH_EDGE_LIMIT) {
      break;
    }
  }

  return { nodes, edges, normalized };
}

function renderDetails(paper) {
  if (!paper) {
    detailsCard.textContent = "Click a node to inspect the paper and open the source link.";
    return;
  }

  const authors = paper.authors || "Unknown authors";
  const url = paper.url
    ? `<div class="row"><span class="label">Link</span><a href="${paper.url}" target="_blank" rel="noreferrer">Open source</a></div>`
    : `<div class="row"><span class="label">Link</span>Unavailable</div>`;

  detailsCard.innerHTML = `
    <div class="title">${paper.title}</div>
    <div class="row"><span class="label">Type</span>${paper.kind}</div>
    <div class="row"><span class="label">Year</span>${paper.year || "Unknown"}</div>
    <div class="row"><span class="label">Cites</span>${paper.citations}</div>
    <div class="row"><span class="label">Venue</span>${paper.venue}</div>
    <div class="row"><span class="label">Authors</span>${authors}</div>
    ${url}
  `;
}

function renderNetwork(graph) {
  if (network) {
    network.destroy();
  }

  network = new vis.Network(
    networkContainer,
    {
      nodes: new vis.DataSet(graph.nodes),
      edges: new vis.DataSet(graph.edges),
    },
    {
      autoResize: true,
      physics: {
        stabilization: { iterations: 180, fit: true },
        barnesHut: {
          gravitationalConstant: -12000,
          centralGravity: 0.2,
          springLength: 160,
          springConstant: 0.02,
          damping: 0.16,
          avoidOverlap: 0.5,
        },
      },
      interaction: {
        hover: true,
        tooltipDelay: 80,
        navigationButtons: true,
        keyboard: true,
      },
      nodes: {
        scaling: { min: 12, max: 55 },
      },
      edges: {
        selectionWidth: 2,
      },
    }
  );

  network.on("selectNode", (params) => {
    const paper = papersById.get(params.nodes[0]);
    renderDetails(paper);
  });

  network.on("deselectNode", () => {
    renderDetails(null);
  });
}

async function runSearch() {
  const query = queryInput.value.trim();
  const kind = kindSelect.value;
  const dateRange = readDateRange();

  if (!query) {
    setStatus("Enter keywords first.");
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

  currentAbortController = new AbortController();
  searchButton.disabled = true;
  renderDetails(null);
  setStatus("Searching OpenAlex...");
  setSummary(`Fetching papers from ${dateRange.fromDate || "any date"} to ${dateRange.toDate || "today"} and building the graph.`);

  try {
    const queryTokens = new Set(tokenize(query));
    const rawResults = await fetchResults(query, dateRange);
    const filteredResults = rawResults.filter((result) => matchesKind(result, kind));
    const graph = buildGraph(filteredResults, queryTokens);

    renderNetwork(graph);
    setStatus(`Done. ${graph.normalized.length} nodes, ${graph.edges.length} links.`);
    setSummary(`Showing ${kind === "all" ? "all result types" : kind} from ${dateRange.fromDate || "any start"} to ${dateRange.toDate || "today"}.`);

    if (graph.normalized.length === 0) {
      renderDetails(null);
      detailsCard.textContent = "No matching papers were found for this query, date range, and result type.";
    }
  } catch (error) {
    if (error.name === "AbortError") {
      return;
    }
    setStatus("Search failed.");
    setSummary(error.message || "Unexpected error.");
    detailsCard.textContent = "The live search failed. Check the browser console and network access.";
  } finally {
    searchButton.disabled = false;
  }
}

searchButton.addEventListener("click", runSearch);
queryInput.addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    runSearch();
  }
});

window.addEventListener("load", () => {
  populateDateFilters();
  renderDetails(null);
  runSearch();
});
