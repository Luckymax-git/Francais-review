#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Lesson 7 vocabulary transcribed from the textbook page (p.84) -> Anki CSV."""
import csv

ROWS = [
    ("vie", "n.f.", "生活；生命"),
    ("perpétuel, le", "adj.", "永远的；终身的；不断的"),
    ("ici et là", "loc.adv.", "这里和那里，处处"),
    ("dialogue", "n.m.", "对话，会话"),
    ("Allô !", "interj.", "喂！（电话用语）"),
    ("Maxime", "n.m.", "马克西姆（人名）"),
    ("Sandra", "n.f.", "桑德拉（人名）"),
    ("deviner", "v.t.", "猜"),
    ("Il est quelle heure ?", "", "几点了？"),
    ("demi, e", "adj.", "一半的"),
    ("oh", "interj.", "哦！（表惊奇、感叹）"),
    ("pardon", "n.m.", "原谅，抱歉"),
    ("Je te réveille ?", "", "我吵醒你了吗？"),
    ("chéri, e", "n.", "亲爱的人"),
    ("désolé, e", "adj.", "抱歉的"),
    ("ému, e", "adj.", "激动的"),
    ("la Grande Muraille", "", "长城"),
    ("Chine", "n.f.", "中国"),
    ("magnifique", "adj.", "宏伟的，壮丽的"),
    ("en plus", "loc.adv.", "而且，再者"),
    ("immense", "adj.", "巨大的；辽阔的"),
    ("ville", "n.f.", "城市"),
    ("million", "n.m.", "百万"),
    ("habitant, e", "n.", "居民"),
    ("ici", "adv.", "这里"),
    ("encore", "adv.", "还，尚，仍；又，再"),
    ("nuit", "n.f.", "夜，夜晚，夜间"),
    ("tout le monde", "", "所有人，大家"),
    ("ne... plus", "", "不再"),
    ("si", "adv.", "不，不是（对否定问句的肯定回答）"),
    ("matin", "n.m.", "早晨"),
    ("chez", "prép.", "在……家"),
    ("Montauban", "", "蒙托邦（法国城市）"),
    ("France", "n.f.", "法国"),
    ("carte postale", "", "明信片"),
    ("cher, ère", "adj.", "亲爱的；贵的"),
    ("papa", "n.m.", "爸爸"),
    ("maman", "n.f.", "妈妈"),
    ("écrire", "v.t.", "写，书写"),
    ("café", "n.m.", "咖啡馆"),
    ("Aix-en-Provence", "", "普罗旺斯地区艾克斯（法国城市）"),
    ("mignon, ne", "adj.", "漂亮的，可爱的"),
    ("être situé, e", "", "位于"),
    ("près de", "loc.prép.", "靠近，邻近"),
    ("il y a", "", "有（无人称句）"),
    ("beaucoup de", "", "很多"),
    ("plein de", "", "很多，许多"),
    ("soleil", "n.m.", "阳光；太阳"),
    ("Le soleil brille.", "", "阳光灿烂。"),
    ("toujours", "adv.", "永远，总是"),
    ("même si", "loc.conj.", "即使"),
    ("Il pleut.", "", "下雨。（无人称句）"),
    ("tout, e", "adj.", "整个的，全部的"),
    ("gros, se", "adj.", "热烈的；粗大的；胖的"),
    ("bisou", "n.m.", "（在脸颊上的）亲吻"),
]

OUT = "新经典法语1_第7课_词库_Anki导入.csv"

with open(OUT, "w", encoding="utf-8-sig", newline="") as f:
    wr = csv.writer(f)
    wr.writerow(["课次", "课内序号", "法语", "词性", "中文"])
    for i, (fr, pos, zh) in enumerate(ROWS, 1):
        wr.writerow([7, i, fr, pos, zh])

print("rows:", len(ROWS))
