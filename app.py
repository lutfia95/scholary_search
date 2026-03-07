from __future__ import annotations

import argparse
import itertools
import math
import os
import threading
import time
import uuid
from collections import defaultdict
from dataclasses import dataclass
from typing import Any

import diskcache
import requests
from dash import Dash, Input, Output, State, dcc, html
import dash_cytoscape as cyto

SEMANTIC_SCHOLAR_BASE = "https://api.semanticscholar.org/graph/v1"
SEMANTIC_SCHOLAR_API_KEY = os.environ.get("SEMANTIC_SCHOLAR_API_KEY", "").strip()
CACHE_DIR = os.environ.get("PAPERMAP_CACHE", ".papermap_cache")
CACHE_TTL_SECONDS = 60 * 60 * 24

cache = diskcache.Cache(CACHE_DIR)
session = requests.Session()


@dataclass(frozen=True)
class SearchParams:
    query: str
    year_from: int
    year_to: int
    include_preprints: bool
    include_published: bool
    max_results: int
    min_citations: int
    min_similarity: float


DEMO_WORKS: list[dict[str, Any]] = [
    {
        "id": "demo:alphafold2",
        "display_name": "Highly accurate protein structure prediction with AlphaFold",
        "publication_year": 2021,
        "cited_by_count": 24500,
        "type": "article",
        "doi": "https://doi.org/10.1038/s41586-021-03819-2",
        "concepts": [
            {"id": "c:protein", "score": 0.99},
            {"id": "c:structure", "score": 0.98},
            {"id": "c:deep-learning", "score": 0.92},
            {"id": "c:bioinformatics", "score": 0.88},
            {"id": "c:prediction", "score": 0.87},
        ],
    },
    {
        "id": "demo:rosefold",
        "display_name": "Accurate prediction of protein structures and interactions using a three-track neural network",
        "publication_year": 2021,
        "cited_by_count": 8200,
        "type": "article",
        "doi": "https://doi.org/10.1126/science.abj8754",
        "concepts": [
            {"id": "c:protein", "score": 0.98},
            {"id": "c:structure", "score": 0.97},
            {"id": "c:deep-learning", "score": 0.91},
            {"id": "c:interactions", "score": 0.84},
            {"id": "c:prediction", "score": 0.83},
        ],
    },
    {
        "id": "demo:esmfold",
        "display_name": "Language models of protein sequences at the scale of evolution enable accurate structure prediction",
        "publication_year": 2023,
        "cited_by_count": 3400,
        "type": "article",
        "doi": "https://doi.org/10.1126/science.ade2574",
        "concepts": [
            {"id": "c:protein", "score": 0.98},
            {"id": "c:structure", "score": 0.96},
            {"id": "c:language-model", "score": 0.94},
            {"id": "c:deep-learning", "score": 0.89},
            {"id": "c:prediction", "score": 0.82},
        ],
    },
    {
        "id": "demo:mpnn",
        "display_name": "Robust deep learning-based protein sequence design using ProteinMPNN",
        "publication_year": 2022,
        "cited_by_count": 1900,
        "type": "preprint",
        "doi": "https://doi.org/10.1101/2022.06.03.494563",
        "concepts": [
            {"id": "c:protein", "score": 0.97},
            {"id": "c:design", "score": 0.94},
            {"id": "c:deep-learning", "score": 0.9},
            {"id": "c:bioinformatics", "score": 0.81},
            {"id": "c:sequence", "score": 0.85},
        ],
    },
    {
        "id": "demo:gnn-design",
        "display_name": "Geometric deep learning for protein design and engineering",
        "publication_year": 2023,
        "cited_by_count": 900,
        "type": "article",
        "doi": "https://doi.org/10.1016/j.copbio.2023.103006",
        "concepts": [
            {"id": "c:protein", "score": 0.96},
            {"id": "c:design", "score": 0.92},
            {"id": "c:deep-learning", "score": 0.89},
            {"id": "c:engineering", "score": 0.84},
            {"id": "c:structure", "score": 0.8},
        ],
    },
]


def clamp_int(x: int, lo: int, hi: int) -> int:
    return max(lo, min(hi, x))


def clamp_float(x: float, lo: float, hi: float) -> float:
    return max(lo, min(hi, x))


def semantic_scholar_get(
    path: str,
    params: dict[str, Any],
    status_cb: callable | None = None,
) -> dict[str, Any]:
    url = f"{SEMANTIC_SCHOLAR_BASE}{path}"
    key = ("semantic_scholar", url, tuple(sorted(params.items())))
    hit = cache.get(key)
    if hit is not None:
        if status_cb:
            status_cb("loaded cached Semantic Scholar response")
        return hit

    if status_cb:
        status_cb("fetching data from Semantic Scholar API")
    headers = {"x-api-key": SEMANTIC_SCHOLAR_API_KEY} if SEMANTIC_SCHOLAR_API_KEY else None
    resp = session.get(url, params=params, headers=headers, timeout=30)
    resp.raise_for_status()
    data = resp.json()
    cache.set(key, data, expire=CACHE_TTL_SECONDS)
    return data


def semantic_scholar_kind(publication_types: list[str] | None) -> str:
    values = {str(item).strip().lower() for item in (publication_types or []) if str(item).strip()}
    preprint_tokens = {"preprint", "posted-content"}
    return "preprint" if values & preprint_tokens else "published"


def is_preprint_work(work: dict[str, Any]) -> bool:
    wtype = (work.get("type") or "").lower()
    if wtype == "preprint":
        return True

    host = (work.get("host_venue") or {}).get("display_name") or ""
    source = ((work.get("primary_location") or {}).get("source") or {}).get("display_name") or ""
    hay = f"{host} {source}".lower()
    for token in ["arxiv", "biorxiv", "medrxiv", "chemrxiv", "ssrn", "research square", "preprint"]:
        if token in hay:
            return True
    return False


def work_kind(work: dict[str, Any]) -> str:
    return "preprint" if is_preprint_work(work) else "published"


def normalize_title(s: str) -> str:
    return " ".join((s or "").strip().split())


def pick_best_url(work: dict[str, Any]) -> str:
    doi = work.get("doi")
    if isinstance(doi, str) and doi.strip():
        return doi
    url = work.get("url")
    if isinstance(url, str) and url.strip():
        return url
    wid = work.get("id")
    if isinstance(wid, str) and wid.strip():
        return wid
    return ""


def normalize_semantic_scholar_work(work: dict[str, Any]) -> dict[str, Any]:
    paper_id = str(work.get("paperId") or "").strip()
    title = normalize_title(work.get("title") or "Untitled")
    year = work.get("year")
    citation_count = int(work.get("citationCount") or 0)
    publication_types = work.get("publicationTypes") or []
    kind = semantic_scholar_kind(publication_types)
    external_ids = work.get("externalIds") or {}
    doi_value = str(external_ids.get("DOI") or "").strip()
    doi_url = f"https://doi.org/{doi_value}" if doi_value else ""
    raw_fields = work.get("fieldsOfStudy") or []
    concepts = [
        {"id": f"field:{str(field).strip().lower().replace(' ', '-')}", "score": 1.0}
        for field in raw_fields
        if str(field).strip()
    ]
    for pub_type in publication_types:
        pub_type = str(pub_type).strip().lower()
        if pub_type:
            concepts.append({"id": f"type:{pub_type.replace(' ', '-')}", "score": 0.6})

    return {
        "id": f"https://www.semanticscholar.org/paper/{paper_id}" if paper_id else title,
        "display_name": title,
        "publication_year": year,
        "cited_by_count": citation_count,
        "type": kind,
        "doi": doi_url,
        "url": str(work.get("url") or "").strip(),
        "concepts": concepts,
    }


def search_semantic_scholar(
    params: SearchParams,
    status_cb: callable | None = None,
) -> list[dict[str, Any]]:
    year_from = clamp_int(params.year_from, 1800, 2100)
    year_to = clamp_int(params.year_to, 1800, 2100)
    if year_from > year_to:
        year_from, year_to = year_to, year_from

    per_page = clamp_int(params.max_results, 10, 200)
    if status_cb:
        status_cb("preparing Semantic Scholar query")
    data = semantic_scholar_get(
        "/paper/search/bulk",
        {
            "query": params.query,
            "year": f"{year_from}-{year_to}",
            "minCitationCount": max(0, int(params.min_citations)),
            "sort": "citationCount:desc",
            "limit": per_page,
            "fields": "paperId,title,year,citationCount,publicationTypes,fieldsOfStudy,externalIds,url",
        },
        status_cb=status_cb,
    )

    works = data.get("data") or []
    if status_cb:
        status_cb(f"filtering {len(works)} records")
    out: list[dict[str, Any]] = []
    for w in works:
        normalized = normalize_semantic_scholar_work(w)
        kind = work_kind(normalized)
        if kind == "preprint" and not params.include_preprints:
            continue
        if kind == "published" and not params.include_published:
            continue
        out.append(normalized)
    return out


def search_demo_works(params: SearchParams) -> list[dict[str, Any]]:
    query_terms = {term for term in normalize_title(params.query).lower().split() if term}
    out: list[dict[str, Any]] = []
    for work in DEMO_WORKS:
        cited_by = int(work.get("cited_by_count") or 0)
        year = int(work.get("publication_year") or 0)
        kind = work_kind(work)
        title = (work.get("display_name") or "").lower()
        title_tokens = set(title.split())

        if query_terms and not (query_terms & title_tokens):
            continue
        if year < params.year_from or year > params.year_to:
            continue
        if cited_by < params.min_citations:
            continue
        if kind == "preprint" and not params.include_preprints:
            continue
        if kind == "published" and not params.include_published:
            continue

        out.append(work)

    out.sort(key=lambda work: int(work.get("cited_by_count") or 0), reverse=True)
    return out[: clamp_int(params.max_results, 1, len(DEMO_WORKS))]


def concepts_signature(work: dict[str, Any], top_k: int = 6) -> set[str]:
    concepts = work.get("concepts") or []
    concepts = sorted(concepts, key=lambda c: c.get("score", 0.0), reverse=True)[:top_k]
    return {c.get("id") for c in concepts if c.get("id")}


def build_graph(
    works: list[dict[str, Any]],
    min_similarity: float,
    progress_cb: callable | None = None,
    status_cb: callable | None = None,
) -> dict[str, Any]:
    nodes: list[dict[str, Any]] = []
    edges: list[dict[str, Any]] = []

    sigs: dict[str, set[str]] = {}
    concept_index: dict[str, list[str]] = defaultdict(list)

    for i, w in enumerate(works):
        if status_cb and i == 0:
            status_cb(f"building nodes for {len(works)} papers")
        wid = w.get("id") or f"work:{i}"
        sig = concepts_signature(w)
        sigs[wid] = sig
        for concept_id in sig:
            concept_index[concept_id].append(wid)

        title = normalize_title(w.get("display_name") or "Untitled")
        year = w.get("publication_year")
        cited_by = int(w.get("cited_by_count") or 0)
        kind = work_kind(w)
        url = pick_best_url(w)

        nodes.append(
            {
                "data": {
                    "id": wid,
                    "label": title[:140],
                    "title": title,
                    "year": year,
                    "cited_by": cited_by,
                    "kind": kind,
                    "url": url,
                }
            }
        )
        if progress_cb:
            progress_cb(0.2 * (i + 1) / max(1, len(works)))

    min_sim = clamp_float(min_similarity, 0.0, 1.0)
    pair_counts: dict[tuple[str, str], int] = defaultdict(int)
    total_buckets = max(1, len(concept_index))

    for index, bucket in enumerate(concept_index.values()):
        if status_cb and index == 0:
            status_cb(f"indexing shared concepts across {len(works)} papers")
        if len(bucket) > 1:
            for a, b in itertools.combinations(bucket, 2):
                pair_counts[(a, b)] += 1
        if progress_cb:
            progress_cb(0.2 + 0.35 * (index + 1) / total_buckets)

    candidate_pairs = list(pair_counts.items())
    total_pairs = max(1, len(candidate_pairs))
    for index, ((a, b), overlap) in enumerate(candidate_pairs):
        if status_cb and index == 0:
            status_cb(f"scoring {len(candidate_pairs)} candidate similarities")
        denom = len(sigs[a]) + len(sigs[b]) - overlap
        sim = overlap / denom if denom else 0.0
        if sim >= min_sim:
            edges.append(
                {
                    "data": {
                        "id": f"e:{a}:{b}",
                        "source": a,
                        "target": b,
                        "weight": sim,
                        "label": f"{sim:.2f}",
                    }
                }
            )
        if progress_cb:
            progress_cb(0.55 + 0.45 * (index + 1) / total_pairs)

    return {"elements": nodes + edges, "n_nodes": len(nodes), "n_edges": len(edges)}


jobs: dict[str, dict[str, Any]] = {}


def new_job() -> str:
    jid = uuid.uuid4().hex
    now = time.time()
    jobs[jid] = {
        "progress": 0.0,
        "status": "queued",
        "detail": "Waiting to start.",
        "result": None,
        "error": None,
        "started_at": now,
        "updated_at": now,
    }
    return jid


def set_job(jid: str, **kwargs: Any) -> None:
    if jid in jobs:
        kwargs["updated_at"] = time.time()
        jobs[jid].update(kwargs)


def run_job(jid: str, params: SearchParams) -> None:
    try:
        set_job(jid, status="searching", detail="Preparing search.", progress=0.03)
        try:
            works = search_semantic_scholar(
                params,
                status_cb=lambda detail: set_job(jid, status="searching", detail=detail, progress=0.08),
            )
            source = "semantic_scholar"
        except requests.RequestException:
            set_job(
                jid,
                status="searching",
                detail="Semantic Scholar unavailable, falling back to demo dataset.",
                progress=0.1,
            )
            works = search_demo_works(params)
            source = "demo"

        set_job(
            jid,
            status="building graph",
            detail=f"Preparing similarity graph for {len(works)} papers.",
            progress=0.12,
        )

        def progress_cb(p: float) -> None:
            set_job(jid, progress=clamp_float(float(p), 0.0, 1.0))

        def status_cb(detail: str) -> None:
            set_job(jid, status="building graph", detail=detail)

        graph = build_graph(
            works,
            min_similarity=params.min_similarity,
            progress_cb=progress_cb,
            status_cb=status_cb,
        )
        graph["source"] = source
        set_job(jid, status="done", detail="Graph ready.", progress=1.0, result=graph)
    except Exception as e:
        set_job(jid, status="error", detail="Job failed.", error=str(e), progress=1.0)


app = Dash(__name__)
server = app.server

COL_BG = "#0b1220"
COL_PANEL = "#111a2e"
COL_TEXT = "#e7eefc"
COL_MUTED = "#a8b3cf"
COL_ACCENT = "#5eead4"


def card(children: list[Any]) -> html.Div:
    return html.Div(
        children=children,
        style={
            "background": COL_PANEL,
            "border": "1px solid rgba(255,255,255,0.08)",
            "borderRadius": "12px",
            "padding": "12px 14px",
            "boxShadow": "0 8px 24px rgba(0,0,0,0.35)",
        },
    )


app.layout = html.Div(
    style={
        "background": COL_BG,
        "minHeight": "100vh",
        "color": COL_TEXT,
        "fontFamily": "ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, Arial",
        "padding": "18px",
    },
    children=[
        html.Div(
            style={"maxWidth": "1300px", "margin": "0 auto"},
            children=[
                html.Div(
                    style={"display": "flex", "alignItems": "baseline", "justifyContent": "space-between", "gap": "12px"},
                    children=[
                        html.Div(
                            children=[
                                html.Div("PaperMap", style={"fontSize": "26px", "fontWeight": "800", "letterSpacing": "0.2px"}),
                                html.Div(
                                    "Connected-Papers-style explorer (keyword → filter → similarity graph)",
                                    style={"color": COL_MUTED, "marginTop": "4px"},
                                ),
                            ]
                        ),
                        html.Div(id="status", style={"color": COL_MUTED}),
                    ],
                ),
                html.Div(style={"height": "12px"}),

                card(
                    [
                        html.Div(
                            style={"display": "grid", "gridTemplateColumns": "2fr 1fr 1fr 1fr 1fr 1fr", "gap": "10px"},
                            children=[
                                dcc.Input(
                                    id="q",
                                    type="text",
                                    value="protein structure prediction",
                                    placeholder="keywords…",
                                    style={
                                        "width": "100%",
                                        "padding": "10px",
                                        "borderRadius": "10px",
                                        "border": "1px solid rgba(255,255,255,0.12)",
                                        "background": "rgba(255,255,255,0.04)",
                                        "color": COL_TEXT,
                                    },
                                ),
                                dcc.Input(id="y_from", type="number", value=2020, min=1800, max=2100),
                                dcc.Input(id="y_to", type="number", value=2025, min=1800, max=2100),
                                dcc.Input(id="min_cites", type="number", value=50, min=0, max=1000000),
                                dcc.Input(id="max_results", type="number", value=40, min=10, max=200),
                                html.Button(
                                    "Search",
                                    id="go",
                                    n_clicks=0,
                                    style={
                                        "borderRadius": "10px",
                                        "border": "1px solid rgba(255,255,255,0.18)",
                                        "background": "rgba(94,234,212,0.15)",
                                        "color": COL_TEXT,
                                        "fontWeight": "700",
                                        "cursor": "pointer",
                                    },
                                ),
                            ],
                        ),
                        html.Div(style={"height": "10px"}),
                        html.Div(
                            style={"display": "grid", "gridTemplateColumns": "1fr 1fr 1fr", "gap": "10px"},
                            children=[
                                html.Div(
                                    children=[
                                        html.Div("Include", style={"color": COL_MUTED, "marginBottom": "6px"}),
                                        dcc.Checklist(
                                            id="kind",
                                            options=[
                                                {"label": "Preprints", "value": "preprint"},
                                                {"label": "Published", "value": "published"},
                                            ],
                                            value=["preprint", "published"],
                                            inline=True,
                                            style={"color": COL_TEXT},
                                        ),
                                    ]
                                ),
                                html.Div(
                                    children=[
                                        html.Div("Min similarity (edge)", style={"color": COL_MUTED, "marginBottom": "6px"}),
                                        dcc.Slider(
                                            id="min_sim",
                                            min=0.1,
                                            max=0.8,
                                            step=0.05,
                                            value=0.35,
                                            marks={0.1: "0.10", 0.35: "0.35", 0.5: "0.50", 0.8: "0.80"},
                                            tooltip={"placement": "bottom", "always_visible": False},
                                        ),
                                    ]
                                ),
                                html.Div(
                                    children=[
                                        html.Div("Legend", style={"color": COL_MUTED, "marginBottom": "6px"}),
                                        html.Div(
                                            [
                                                html.Span("■", style={"marginRight": "6px"}),
                                                html.Span("preprint", style={"marginRight": "12px", "color": COL_MUTED}),
                                                html.Span("●", style={"marginRight": "6px"}),
                                                html.Span("published", style={"color": COL_MUTED}),
                                            ]
                                        ),
                                    ]
                                ),
                            ],
                        ),
                    ]
                ),

                dcc.Store(id="job_id"),
                dcc.Interval(id="poll", interval=600, n_intervals=0, disabled=True),

                html.Div(style={"height": "12px"}),

                card(
                        [
                        html.Div("Search to build a graph. If Semantic Scholar is unavailable, a built-in demo dataset will be used.", id="progress_text", style={"color": COL_MUTED, "marginBottom": "8px"}),
                        html.Progress(id="progress_bar", value=0, max=1, style={"width": "100%"}),
                        html.Div("No results yet.", id="summary", style={"color": COL_MUTED, "marginTop": "8px"}),
                    ]
                ),

                html.Div(style={"height": "12px"}),

                html.Div(
                    style={"display": "grid", "gridTemplateColumns": "2fr 1fr", "gap": "12px"},
                    children=[
                        card(
                            [
                                html.Div(
                                    "No graph yet. Run a search to populate this view.",
                                    id="graph_empty_state",
                                    style={
                                        "color": COL_MUTED,
                                        "fontSize": "13px",
                                        "marginBottom": "10px",
                                    },
                                ),
                                cyto.Cytoscape(
                                    id="graph",
                                    elements=[],
                                    style={"width": "100%", "height": "760px"},
                                    layout={"name": "concentric", "animate": False, "fit": True, "padding": 24},
                                    stylesheet=[
                                        {
                                            "selector": "node",
                                            "style": {
                                                "label": "data(label)",
                                                "font-size": "10px",
                                                "color": COL_TEXT,
                                                "background-opacity": 0.95,
                                                "border-width": 1,
                                                "border-color": "rgba(255,255,255,0.18)",
                                                "width": "mapData(cited_by, 0, 2000, 22, 60)",
                                                "height": "mapData(cited_by, 0, 2000, 22, 60)",
                                                "text-wrap": "wrap",
                                                "text-max-width": "120px",
                                            },
                                        },
                                        {"selector": "node[kind = 'preprint']", "style": {"shape": "round-rectangle"}},
                                        {"selector": "node[kind = 'published']", "style": {"shape": "ellipse"}},
                                        {
                                            "selector": "edge",
                                            "style": {
                                                "width": "mapData(weight, 0.10, 1.0, 0.6, 7)",
                                                "opacity": "mapData(weight, 0.10, 1.0, 0.15, 0.75)",
                                                "curve-style": "bezier",
                                            },
                                        },
                                        {"selector": "node:selected", "style": {"border-width": 3, "border-color": COL_ACCENT}},
                                        {"selector": "edge:selected", "style": {"opacity": 0.95}},
                                        {"selector": "node:hover", "style": {"border-width": 3}},
                                    ],
                                )
                            ]
                        ),
                        card(
                            [
                                html.Div("Paper details", style={"fontWeight": "800", "marginBottom": "8px"}),
                                html.Div(
                                    "Click a node to see details and open the paper link.",
                                    style={"color": COL_MUTED, "marginBottom": "10px"},
                                ),
                                html.Div(id="node_details"),
                            ]
                        ),
                    ],
                ),
            ],
        )
    ],
)


@app.callback(
    Output("job_id", "data"),
    Output("poll", "disabled"),
    Output("status", "children"),
    Input("go", "n_clicks"),
    State("q", "value"),
    State("y_from", "value"),
    State("y_to", "value"),
    State("max_results", "value"),
    State("min_cites", "value"),
    State("min_sim", "value"),
    State("kind", "value"),
    prevent_initial_call=True,
)
def start_search(
    _n_clicks: int,
    q: str,
    y_from: int,
    y_to: int,
    max_results: int,
    min_cites: int,
    min_sim: float,
    kind: list[str],
) -> tuple[str, bool, str]:
    include_preprints = "preprint" in (kind or [])
    include_published = "published" in (kind or [])

    params = SearchParams(
        query=(q or "").strip(),
        year_from=int(y_from or 2020),
        year_to=int(y_to or 2025),
        include_preprints=include_preprints,
        include_published=include_published,
        max_results=int(max_results or 40),
        min_citations=int(min_cites or 0),
        min_similarity=float(min_sim or 0.35),
    )

    jid = new_job()
    t = threading.Thread(target=run_job, args=(jid, params), daemon=True)
    t.start()
    return jid, False, f"Started job {jid[:8]}…"


@app.callback(
    Output("poll", "disabled"),
    Output("progress_bar", "value"),
    Output("progress_text", "children"),
    Output("graph", "elements"),
    Output("summary", "children"),
    Output("status", "children"),
    Output("graph_empty_state", "children"),
    Input("poll", "n_intervals"),
    State("job_id", "data"),
)
def poll_job(_n: int, jid: str | None) -> tuple[bool, float, str, list[dict[str, Any]], str, str, str]:
    if not jid or jid not in jobs:
        return True, 0.0, "Search to build a graph. If Semantic Scholar is unavailable, a built-in demo dataset will be used.", [], "No results yet.", "", "No graph yet. Run a search to populate this view."

    st = jobs[jid]
    p = float(st.get("progress", 0.0))
    status = st.get("status", "")
    detail = st.get("detail", "")
    err = st.get("error")
    started_at = float(st.get("started_at") or time.time())
    updated_at = float(st.get("updated_at") or started_at)
    elapsed = max(0.0, time.time() - started_at)
    idle_for = max(0.0, time.time() - updated_at)
    if err:
        msg = f"Error after {elapsed:.1f}s: {err}"
        return True, 1.0, msg, [], "Search failed before any graph data was built.", "error", "No graph available because the search failed."

    res = st.get("result")
    if res is None:
        status_line = detail or status or "Working"
        if status == "searching" and idle_for >= 3.0:
            status_line = f"{status_line} Waiting on API response..."
        progress_text = f"{status_line} ({math.floor(p * 100)}%, {elapsed:.1f}s)"
        summary = f"Current step: {status_line}"
        return False, p, progress_text, [], summary, status, "Graph is being built."

    elements = res.get("elements", [])
    source = res.get("source", "semantic_scholar")
    source_label = "Live Semantic Scholar data" if source == "semantic_scholar" else "Built-in demo data"
    summ = f"Nodes: {res.get('n_nodes')} | Edges (similarities): {res.get('n_edges')} | Source: {source_label}"
    empty_state = "" if elements else "No graph nodes matched these filters."
    return True, 1.0, f"Done in {elapsed:.1f}s.", elements, summ, "done", empty_state


@app.callback(
    Output("node_details", "children"),
    Input("graph", "tapNodeData"),
)
def show_node_details(data: dict[str, Any] | None) -> Any:
    if not data:
        return html.Div(
            "No node selected.",
            style={"color": COL_MUTED},
        )

    title = data.get("title") or data.get("label") or "Untitled"
    year = data.get("year")
    cited_by = data.get("cited_by", 0)
    kind = data.get("kind", "unknown")
    url = data.get("url") or ""

    row_style = {"marginBottom": "8px"}
    label_style = {"color": COL_MUTED, "marginRight": "8px"}

    return html.Div(
        children=[
            html.Div(title, style={"fontWeight": "800", "marginBottom": "10px", "lineHeight": "1.2"}),
            html.Div([html.Span("Type:", style=label_style), html.Span(kind)], style=row_style),
            html.Div([html.Span("Year:", style=label_style), html.Span(str(year) if year else "—")], style=row_style),
            html.Div([html.Span("Citations:", style=label_style), html.Span(str(cited_by))], style=row_style),
            html.Div(
                children=[
                    html.A(
                        "Open paper ↗",
                        href=url if url else None,
                        target="_blank",
                        style={
                            "display": "inline-block",
                            "padding": "10px 12px",
                            "borderRadius": "10px",
                            "textDecoration": "none",
                            "border": "1px solid rgba(255,255,255,0.18)",
                            "background": "rgba(94,234,212,0.15)",
                            "color": COL_TEXT,
                            "fontWeight": "800",
                        },
                    )
                ]
            ),
            html.Div(
                f"Link: {url}" if url else "No link available for this record.",
                style={"color": COL_MUTED, "marginTop": "10px", "fontSize": "12px", "wordBreak": "break-word"},
            ),
        ]
    )


def main() -> None:
    parser = argparse.ArgumentParser(description="PaperMap Dash app")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8050)
    parser.add_argument("--debug", action="store_true")
    args = parser.parse_args()
    app.run_server(host=args.host, port=args.port, debug=args.debug)


if __name__ == "__main__":
    main()
