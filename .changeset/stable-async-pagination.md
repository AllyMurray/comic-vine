---
'comic-vine-sdk': patch
---

Keep the original list query when callers reuse their options. Async iteration now rejects overlapping pages with `ComicVineGenericRequestError` before yielding duplicate results.
