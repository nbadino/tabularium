# Prepare a deposit

*Tables → Prepare a deposit* makes a ZIP to publish on Zenodo, Dataverse or your university's
repository. Give a title and at least one author; the rest is optional and is kept for the next
version. Tabularium does not upload anything: you do, where you choose.

| File | Content |
|---|---|
| `tables/*.csv`, `*.parquet` | the assembled tables, one row per printed row, with the page and table each comes from |
| `pages.csv` | the source pages: file, page, date, checksum, and the library's address and rights when imported by [IIIF](iiif.md) |
| `datapackage.json` | what every column means, its unit, licence, authors, models used ([Frictionless Data Package](https://datapackage.org)) |
| `README.md`, `CITATION.cff` | the same for people, and how to cite it |
| `SHA256SUMS` | checksums of every file |

## What it says about quality

- How many tables a person confirmed against the scan. By default only those are included.
- How many printed sums add up.
- That **the error rate is not known**: a confirmed table can still hold errors, and Tabularium does
  not yet measure them on a random sample.

## What it leaves out

The scans, whose rights belong to whoever holds them; the names of the users of the instance; the
addresses and folders of your server. Cells stay as transcribed: no number is converted.

Read the README of the package before publishing it, and check the licence against the rights of
your sources: the choice is yours, Tabularium does not verify it.
