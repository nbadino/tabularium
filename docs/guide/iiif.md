# Import from a library (IIIF)

Many libraries publish their digitised volumes with a IIIF *manifest*: an address that lists the
pages and where to download each one.

1. On the library's site, open the volume and copy the manifest link, often next to the IIIF logo.
   The link of a viewer that contains `manifest=` works too.
2. In the project, *Add pages → From a library (IIIF)*, paste it and choose *Read the manifest*.
3. Check the title and the **rights**, choose the pages and the collection, and import.

The pages arrive in the background. If the import stops, import the same manifest again: only the
missing pages are downloaded.

## What is kept

For every page: the manifest, its canvas, the address of the image, the rights and the attribution.
They end up in the [deposit](deposit.md). When the library states no rights, Tabularium says so;
checking them is up to you.

## Limits

- Images are downloaded one at a time, to respect the library's server. A volume of 500 pages takes
  minutes, sometimes longer.
- The largest image the server offers is requested. If a smaller one arrives, the summary counts it:
  small print may then be unreadable.
- Manifests or images behind a login are not supported, nor are IIIF *collections* (lists of
  manifests): import their volumes one by one.
- The Tabularium server must be able to reach the library. Addresses on a private network are refused.
