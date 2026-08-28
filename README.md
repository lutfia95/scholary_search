# Scientific Check

Scientific Check is a lightweight academic search interface for finding papers and preprints by keyword. It queries OpenAlex from the browser, shows publication metadata, and includes a network view that connects papers by abstract similarity.

![Scientific Check example](imgs/example_joss.png)

## Features

- Search scholarly works with one or more keyword groups separated by semicolons.
- Filter results by preprints, published papers, and open access status.
- Sort by relevance, newest publication date, or citation count.
- Limit result counts from 25 results up to all available fetched results.
- Explore a paper similarity network built from abstract terms.

## Installation

Use Python 3.10 or newer.

```bash
git clone <repository-url>
cd scholary_search
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
```

The current app is served by Python's built-in static file server helper in `app.py`. The extra dependencies in `requirements.txt` are kept for related development work.

## Usage

Start the local server:

```bash
python app.py
```

Then open:

```text
http://127.0.0.1:8050
```

To use a different host or port:

```bash
python app.py --host 0.0.0.0 --port 8051
```

## Notes

- Search results are loaded from the public OpenAlex API, so the app needs internet access.
- The network view uses `vis-network` from the unpkg CDN.
- Browser-side results are cached briefly to make repeated searches faster.

## Project Files

- `index.html` - app markup
- `styles.css` - app styling
- `main.js` - search, filtering, rendering, and network logic
- `app.py` - local static server
- `imgs/example_joss.png` - README example image
