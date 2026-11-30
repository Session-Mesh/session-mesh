---
kind: fixed
---
- **Fonts and scripts under `/static` carry the same type on every Python version.** The web server
  now sends `font/woff2`, `font/ttf`, `text/javascript` and `text/markdown` where Python 3.13 and
  earlier sent `application/octet-stream` or `application/javascript`.
