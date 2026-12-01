#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Tiny fetch helper with browser-like headers."""
import sys, gzip, io, urllib.request, urllib.parse, ssl, re

UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
      "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36")

def fetch(url, extra=None, timeout=25, raw=False):
    req = urllib.request.Request(url)
    req.add_header("User-Agent", UA)
    req.add_header("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
    req.add_header("Accept-Language", "zh-CN,zh;q=0.9,fr;q=0.8,en;q=0.7")
    req.add_header("Accept-Encoding", "gzip, deflate")
    if extra:
        for k, v in extra.items():
            req.add_header(k, v)
    ctx = ssl.create_default_context()
    ctx.check_hostname = False
    ctx.verify_mode = ssl.CERT_NONE
    with urllib.request.urlopen(req, timeout=timeout, context=ctx) as r:
        data = r.read()
        if r.headers.get("Content-Encoding") == "gzip":
            try:
                data = gzip.decompress(data)
            except Exception:
                pass
        if raw:
            return data
        enc = None
        m = re.search(rb'charset=["\']?([\w-]+)', data[:4000])
        if m:
            enc = m.group(1).decode("ascii", "ignore")
        for e in [enc, "utf-8", "gb18030"]:
            if not e:
                continue
            try:
                return data.decode(e)
            except Exception:
                continue
        return data.decode("utf-8", "ignore")

def text(html):
    html = re.sub(r"(?is)<(script|style)[^>]*>.*?</\1>", " ", html)
    html = re.sub(r"(?is)<br\s*/?>", "\n", html)
    html = re.sub(r"(?is)</(p|div|li|tr|h\d)>", "\n", html)
    html = re.sub(r"(?s)<[^>]+>", " ", html)
    html = html.replace("&nbsp;", " ").replace("&amp;", "&").replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", '"')
    html = re.sub(r"[ \t\r\f\v]+", " ", html)
    html = re.sub(r"\n\s*\n+", "\n", html)
    return html.strip()

if __name__ == "__main__":
    url = sys.argv[1]
    mode = sys.argv[2] if len(sys.argv) > 2 else "text"
    h = fetch(url)
    print(text(h) if mode == "text" else h)
