# Read your data from Python and R

Everything the app shows is also an HTTP API. A personal token lets a script read it in your name.

## Create a token

*Settings → Account → API tokens*. It is shown once. By default it only reads and lasts 90 days.

- It sees the projects you see, and nothing an administrator would: an administrator's token has no
  administrator powers.
- Put it in an environment variable, not in the script you share.
- Use it over HTTPS. On plain HTTP anyone on the network can copy it.
- *Revoke* stops it at once.

On an instance without accounts (`TABULARIUM_AUTH=off`) no token is needed.

## Python

Copy [`tabularium_client.py`](https://github.com/nbadino/tabularium/blob/main/clients/python/tabularium_client.py)
next to your script. It is one file and needs only Python.

```python
from tabularium_client import Tabularium

tab = Tabularium("https://tabularium.example.org")  # token in TABULARIUM_TOKEN

for project in tab.projects():
    print(project["id"], project["name"])

table = tab.tables(3)[0]           # tables with the same columns, put together
rows = tab.rows(3, table["id"])    # a list of dicts, ready for pandas.DataFrame(rows)

tab.download_table(3, table["id"], "ships.parquet")   # or .xlsx, .csv
tab.download_deposit(3, "ships.zip")
```

For the other routes, `tab.get("/api/...")`.

## R

```r
library(httr2)

tabularium <- function(path, ...) {
  request("https://tabularium.example.org") |>
    req_url_path(path) |>
    req_url_query(...) |>
    req_auth_bearer_token(Sys.getenv("TABULARIUM_TOKEN")) |>
    req_perform()
}

tables <- resp_body_json(tabularium("/api/projects/3/table-series"))$items
export <- paste0("/api/projects/3/table-series/", tables[[1]]$id, "/export")
ships <- read.csv(text = resp_body_string(tabularium(export, format = "csv")),
                  colClasses = "character", check.names = FALSE)
```

## What you get

The cells are text, as transcribed: `1,200`, `12½` and `do.` are not converted. `verified` says
whether a person confirmed the table; `verified_only=true` asks for those alone.

`table_id` + `table_row` identify a row, and `link` opens it in the Studio. The identifier of an
assembled table comes from its columns: it changes if you correct them, so list the tables again
rather than keeping it.

Every route is described in `/openapi.json` on your instance. Routes may change between
versions; the [changelog](https://github.com/nbadino/tabularium/blob/main/CHANGELOG.md) says so.
