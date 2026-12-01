#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Baidu SERP helper: print title | url for each organic result."""
import sys, re, urllib.parse
sys.path.insert(0, "scripts")
from fetch import fetch

def baidu(q, pn=0, site=None):
    query = (f"site:{site} " if site else "") + q
    url = ("https://www.baidu.com/s?wd=" + urllib.parse.quote(query)
           + "&rn=30&pn=" + str(pn))
    h = fetch(url)
    out = []
    for m in re.finditer(r'<h3[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>(.*?)</a>', h, re.S):
        title = re.sub(r"<[^>]+>", "", m.group(2))
        title = title.replace("&nbsp;", " ").strip()
        out.append((title, m.group(1)))
    return out

if __name__ == "__main__":
    q = sys.argv[1]
    site = sys.argv[2] if len(sys.argv) > 2 else None
    for t, u in baidu(q, site=site):
        print(f"{t}\t{u}")
