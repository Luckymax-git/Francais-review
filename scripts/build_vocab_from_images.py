#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Rebuild the lesson vocabulary workbook by transcribing the textbook
'Vocabulaire 词汇' pages supplied in word_bank/ (lessons 1-6; page for
lesson 7 was not among the photos)."""
import csv, os

OUT_XLSX = "新经典法语1_第1-6课_词库_教材词汇页版.xlsx"
OUT_CSV = "新经典法语1_第1-6课_词库_Anki导入.csv"

# (lesson, 法语, 词性, 中文释义)
D = []
def a(L, fr, pos, zh):
    D.append((L, fr, pos, zh))

# ================= Séquence 1（图 1） =================
a(1, "premier", "adj.", "第一的")
a(1, "jour", "n.m.", "日；白天")
a(1, "en", "prép.", "在……（表示地点）")
a(1, "classe", "n.f.", "班级；课")
a(1, "de", "prép.", "……的")
a(1, "français", "n.m.", "法语")
a(1, "bonjour", "n.m.", "你好，您好")
a(1, "comment", "adv.interr.", "怎么样")
a(1, "aller", "v.i.", "表示身体状况；去")
a(1, "vous", "pron.pers.", "您；你们（主语人称代词/重读人称代词）")
a(1, "bien", "adv.", "好")
a(1, "merci", "interj.", "感谢")
a(1, "et", "conj.", "那么；和")
a(1, "très", "adv.", "很，非常")
a(1, "salut", "n.m.", "你好；再见")
a(1, "Ça va ?", "", "怎么样？好吗？")
a(1, "oui", "adv.", "是的")
a(1, "toi", "pron.pers.", "你（重读人称代词）")
a(1, "je", "pron.pers.", "我（主语人称代词）")
a(1, "s'appeler", "v.pr.", "（名字）叫")
a(1, "Pascal", "n.m.", "帕斯卡，帕斯卡尔（人名）")
a(1, "moi", "pron.pers.", "我（重读人称代词）")
a(1, "c'est", "", "这是/我是……")
a(1, "Alice", "n.f.", "艾丽斯（人名）")
a(1, "Bonne journée !", "", "日安！")
a(1, "ciao [tʃao]", "interj.", "再见（意大利语）")
a(1, "À demain.", "", "明天见。")
a(1, "pour", "prép.", "对于；为了")
a(1, "la", "art.déf.", "定冠词，用在阴性单数名词前")
a(1, "Je ne comprends pas.", "", "我没懂。")
a(1, "plus fort", "", "大点儿声")
a(1, "s'il vous plaît", "", "请……")
a(1, "Répétez.", "", "请重复。")

# ================= Séquence 2（图 2） =================
a(2, "Je suis...", "", "我是……")
a(2, "être", "v.i.", "是")
a(2, "dans", "prép.", "在……内")
a(2, "le", "art.déf.", "定冠词，用在阳性单数名词前")
a(2, "département", "n.m.", "（大学的）系；（行政）部门")
a(2, "Julie", "n.f.", "朱莉（人名）")
a(2, "français, e", "adj.", "法国的")
a(2, "votre", "adj.poss.", "你们的；您的")
a(2, "Thomas", "n.m.", "托马斯（人名）")
a(2, "Lucas", "n.", "卢卡斯（姓氏）")
a(2, "journaliste", "n.", "记者")
a(2, "américain, e", "adj.", "美国的；美洲的")
a(2, "adorer", "v.t.", "酷爱")
a(2, "culture", "n.f.", "文化")
a(2, "japonais, e", "adj.", "日本的")
a(2, "étudiant, e", "n.", "大学生")
a(2, "Yoko", "n.f.", "洋子（人名）")
a(2, "aussi", "adv.", "也，同样")
a(2, "aimer", "v.t.", "喜欢，爱")
a(2, "mais", "conj.", "但是")
a(2, "difficile", "adj.", "困难的")
a(2, "mon", "adj.poss.", "我的")
a(2, "prénom", "n.m.", "名字")
a(2, "nom de famille", "", "（家族）姓氏")
a(2, "chinois, e", "adj.", "中国的")
a(2, "avocat", "n.m.", "律师")
a(2, "parler", "v.i.", "说（某种语言）")
a(2, "anglais", "n.m.", "英语")
a(2, "Qui est-ce ?", "", "这是谁？")
a(2, "elle", "pron.pers.", "她（重读人称代词）")
a(2, "là-bas", "adv.", "那里")
a(2, "lui", "pron.pers.", "他（重读人称代词）")
a(2, "qui", "pron.interr.", "谁")
a(2, "Claude", "n.m.", "克洛德（人名）")
a(2, "canadien, ne", "adj.", "加拿大的")
a(2, "Vous pouvez répéter ?", "", "您能重复一下吗？")
a(2, "Comment ça s'écrit ?", "", "这怎么写？")
a(2, "Travaillez en groupe.", "", "（请大家）分组练习。")
a(2, "Lisez.", "", "读一读。")
a(2, "Écoutez.", "", "听一听。")
a(2, "Écrivez.", "", "写一写。")

# ================= Séquence 3（图 3） =================
a(3, "entrer en", "", "开始进入（某种状态）")
a(3, "contact", "n.m.", "来往；接触")
a(3, "On se tutoie ?", "", "我们以“你”相称吧？")
a(3, "Si tu veux.", "", "如果你愿意的话。")
a(3, "être en retard", "", "迟到")
a(3, "Rémi Falami", "", "雷米·法拉米（姓名）")
a(3, "habiter", "v.i.", "居住")
a(3, "où", "adv.interr.", "哪里")
a(3, "rue", "n.f.", "街，马路")
a(3, "Italie", "", "意大利（此处为街道名）")
a(3, "à", "prép.", "在")
a(3, "Nice", "", "尼斯（法国城市）")
a(3, "que", "pron.interr.", "什么")
a(3, "faire", "v.t.", "做")
a(3, "comme", "conj.", "作为；和……一样")
a(3, "travail", "n.m.", "工作")
a(3, "Tu vas bien ?", "", "你怎么样？")
a(3, "monsieur (pl. messieurs)", "n.m.", "先生")
a(3, "Berger", "n.", "贝尔热（姓氏）")
a(3, "rencontrer", "v.t.", "遇到，碰见")
a(3, "sa voisine", "", "她（他）的女邻居")
a(3, "voisin, e", "n.", "邻居；同桌")
a(3, "madame (pl. mesdames)", "n.f.", "夫人；女士（呼语）")
a(3, "Dumas", "n.", "迪马（姓氏）")
a(3, "Je vous présente...", "", "我向您介绍……")
a(3, "Mélissa", "n.f.", "梅丽萨（人名）")
a(3, "petite-fille", "n.f.", "（外）孙女")
a(3, "joli, e", "adj.", "漂亮的")
a(3, "Qu'elle est jolie !", "", "她真漂亮！")
a(3, "Ça te plaît ?", "", "你喜欢吗？")
a(3, "Marseille", "", "马赛（法国城市）")
a(3, "ne... pas", "", "不（否定副词）")
a(3, "pas encore", "", "尚未")
a(3, "avoir", "v.t.", "有")
a(3, "an", "n.m.", "岁；年")
a(3, "adorable", "adj.", "讨人喜欢的")
a(3, "beaucoup", "adv.", "非常")
a(3, "parc", "n.m.", "公园")
a(3, "fleur", "n.f.", "花朵")
a(3, "Il fait beau.", "", "天气很好。")
a(3, "alors", "adv.", "那么")
a(3, "on", "pron.indéf.", "我们")
a(3, "aller au parc", "", "去公园")
a(3, "bon, ne", "adj.", "令人愉快的，好的")
a(3, "promenade", "n.f.", "散步")
a(3, "Au revoir.", "", "再见。")

# ================= Séquence 4（图 4） =================
a(4, "présenter", "v.t.", "介绍")
a(4, "se présenter", "v.pr.", "自我介绍")
a(4, "Contacte-moi !", "", "联系我！")
a(4, "architecte", "n.", "建筑师")
a(4, "âge", "n.m.", "年龄")
a(4, "état civil", "", "婚姻状况；户籍")
a(4, "divorcé, e", "adj.&n.", "离婚的（人）")
a(4, "langue", "n.f.", "语言")
a(4, "italien, ne", "n.m.&adj.", "意大利语&意大利的")
a(4, "mes goûts", "", "我的兴趣爱好")
a(4, "musique", "n.f.", "音乐")
a(4, "mannequin", "n.m.", "模特")
a(4, "Paris", "", "巴黎（法国首都）")
a(4, "célibataire", "adj.&n.", "未婚的&独身者")
a(4, "espagnol, e", "n.m.&adj.", "西班牙语&西班牙的")
a(4, "allemand", "n.m.", "德语")
a(4, "cinéma", "n.m.", "电影")
a(4, "voyage", "n.m.", "旅行")
a(4, "Sofia", "n.f.", "索菲娅（人名）")
a(4, "voyager", "v.i.", "旅行")
a(4, "vouloir", "v.t.", "想要，愿意")
a(4, "connaître (il connaît)", "v.t.", "知道，认识")
a(4, "Picasso", "n.", "毕加索（姓氏）")
a(4, "peintre", "n.m.", "画家")
a(4, "célèbre", "adj.", "著名的")
a(4, "couscous", "n.m.", "古斯古斯（北非菜品，用貌似小米的麦粉颗粒加配菜制成）")
a(4, "quoi", "pron.interr.", "什么")
a(4, "spécialité", "n.f.", "特色菜；特产")
a(4, "marocain, e", "adj.", "摩洛哥的")
a(4, "chercher", "v.t.", "寻找")
a(4, "cadeau", "n.m.", "礼物")
a(4, "ami, e", "n.", "朋友")
a(4, "apprendre", "v.t.", "学习")
a(4, "Le Petit Prince", "", "《小王子》")
a(4, "Tintin", "", "《丁丁历险记》")
a(4, "Excellente idée !", "", "好主意！")

# ================= Séquence 5（图 5 + 图 6） =================
a(5, "question", "n.f.", "问题")
a(5, "enquête", "n.f.", "调查")
a(5, "génération", "n.f.", "一代人")
a(5, "sur", "prép.", "关于；在……上")
a(5, "loisirs", "n.m.pl.", "消遣，休闲活动")
a(5, "pratiquer", "v.t.", "从事，进行（有长期性）")
a(5, "activité", "n.f.", "活动")
a(5, "sportif, ve", "adj.", "体育的")
a(5, "ou", "conj.", "或，或者")
a(5, "artistique", "adj.", "艺术的")
a(5, "université", "n.f.", "大学")
a(5, "sport", "n.m.", "体育")
a(5, "jogging", "n.m.", "跑步，慢跑")
a(5, "badminton", "n.m.", "羽毛球")
a(5, "vélo", "n.m.", "自行车")
a(5, "foot (football)", "n.m.", "足球")
a(5, "peinture", "n.f.", "绘画艺术，绘画；油漆，颜料")
a(5, "théâtre", "n.m.", "戏剧；剧场，剧院")
a(5, "photographie", "n.f.", "摄影艺术，摄影")
a(5, "dortoir", "n.m.", "宿舍")
a(5, "lire", "v.t.", "阅读，阅览，看（书等）")
a(5, "faire le ménage", "", "打扫，做家务")
a(5, "jouer", "v.i.", "游戏，玩耍")
a(5, "jeu", "n.m.", "游戏，玩耍，娱乐")
a(5, "jeu vidéo (pl. jeux vidéo)", "", "电子游戏")
a(5, "dormir", "v.i.", "睡觉")
a(5, "souvent", "adv.", "经常")
a(5, "médiathèque", "n.f.", "多媒体图书馆")
a(5, "jamais", "adv.", "从未，从来没有")
a(5, "rarement", "adv.", "很少地")
a(5, "fois", "n.f.", "次")
a(5, "par", "prép.", "按照，每")
a(5, "semaine", "n.f.", "周，星期")
a(5, "tous", "adj.indéf.pl.", "每隔，每")
a(5, "mois", "n.m.", "月")
a(5, "document", "n.m.", "文件，资料")
a(5, "publicité", "n.f.", "广告")
a(5, "proposer", "v.t.", "提出；建议，提议")
a(5, "magasin", "n.m.", "商店")
a(5, "club", "n.m.", "（英）俱乐部")
a(5, "concerner", "v.t.", "涉及，关系到")
a(5, "temps", "n.m.", "时间")
a(5, "libre", "adj.", "空闲的，自由的")
a(5, "Léo", "n.m.", "莱奥（人名）")
a(5, "Excusez-moi.", "", "对不起，请原谅。")
a(5, "mademoiselle (pl. mesdemoiselles)", "n.f.", "小姐")
a(5, "Amélie", "n.f.", "阿梅莉，艾美莉（人名）")
a(5, "Qu'est-ce qu'il y a ?", "", "什么事？")
a(5, "minute", "n.f.", "分钟")
a(5, "Sophie", "n.f.", "索菲，苏菲（人名）")
a(5, "se tutoyer", "v.pr.", "以你相称")
a(5, "d'accord", "loc.adv.", "同意")
a(5, "pendant", "prép.", "在……期间")
a(5, "tennis", "n.m.", "网球")
a(5, "avec", "prép.", "与……一起")
a(5, "week-end", "n.m.", "周末")
a(5, "du", "art.", "阳性单数部分冠词")
a(5, "yoga", "n.m.", "瑜伽")
a(5, "violon", "n.m.", "小提琴")
a(5, "y", "adv.", "那儿（上文已出现的地点）")
a(5, "film", "n.m.", "电影")
a(5, "C'est tout (pour...).", "", "到这里为止。")
a(5, "Je vous offre un café.", "", "我请你们喝咖啡。")
a(5, "C'est gentil.", "", "谢谢，太客气了。")
a(5, "rendez-vous", "n.m.", "约会，约定，预约")
a(5, "Bonne chance.", "", "祝你好运。")

# ================= Séquence 6（图 7） =================
a(6, "famille", "n.f.", "家，家庭")
a(6, "chouette", "adj.", "很棒的")
a(6, "arbre généalogique", "", "系谱树，家谱")
a(6, "animateur, trice", "n.", "主持人")
a(6, "soir", "n.m.", "晚上，傍晚")
a(6, "invité, e", "n.", "客人，嘉宾")
a(6, "parler de", "", "谈论")
a(6, "Barbara", "n.f.", "芭芭拉（人名）")
a(6, "Romain", "n.m.", "罗曼（人名）")
a(6, "Emma", "n.f.", "埃玛，艾玛，爱玛（人名）")
a(6, "dire", "v.t.", "说，讲")
a(6, "fille", "n.f.", "女儿")
a(6, "unique", "adj.", "唯一的")
a(6, "enfant", "n.", "孩子")
a(6, "voir", "v.t.", "看望；看见")
a(6, "mes", "adj.poss.", "我的")
a(6, "parents", "n.m.pl.", "父母亲")
a(6, "compréhensif, ve", "adj.", "能理解别人的；宽容的")
a(6, "gâter", "v.t.", "宠爱")
a(6, "leurs", "adj.poss.", "他们的，她们的，它们的")
a(6, "petits-enfants", "n.m.pl.", "孙辈，外孙辈")
a(6, "partir", "v.i.", "出发，离开")
a(6, "vacances", "n.f.pl.", "假期，休假")
a(6, "mère", "n.f.", "母亲，妈妈")
a(6, "quelquefois", "adv.", "有时，偶尔")
a(6, "un peu", "", "有点儿，一点儿")
a(6, "trop", "adv.", "太，过于")
a(6, "protecteur, trice", "adj.", "保护的，庇护的")
a(6, "oublier", "v.t.", "忘记，遗忘")
a(6, "être proche de", "", "离……很近（与人关系好）")
a(6, "père", "n.m.", "父亲")
a(6, "remarié, e", "adj.", "再婚的")
a(6, "nouveau, nouvelle", "adj.", "新的")
a(6, "femme", "n.f.", "妻子；女人")
a(6, "belle-mère", "n.f.", "继母，后母；婆婆，岳母")
a(6, "frère", "n.m.", "兄弟")
a(6, "sœur", "n.f.", "姐妹")
a(6, "sympathique", "adj.", "给人好感的，友好的")
a(6, "donc", "conj.", "因此，所以，故")
a(6, "nièce", "n.f.", "侄女，外甥女")
a(6, "super", "adj.inv.", "极好的")
a(6, "oncle", "n.m.", "伯父，叔父，姑父，姨夫")
a(6, "avoir envie de faire qch.", "", "想做某事")
a(6, "différent, e", "adj.", "不同的，相异的")
a(6, "droit", "n.m.", "法律；权利")
a(6, "petit, e", "adj.", "幼小的，年幼的")
a(6, "notre", "adj.poss.", "我们的")
a(6, "chat", "n.m.", "猫")
a(6, "écran", "n.m.", "屏幕")
a(6, "en fait", "loc.adv.", "事实上")
a(6, "russe", "adj.", "俄国（人）的；俄罗斯（人）的")
a(6, "loin", "adv.", "远")
a(6, "Moscou", "", "莫斯科（俄罗斯首都）")
a(6, "penser (à)", "v.t.ind.", "想起，想到")
a(6, "tout le temps", "", "一直，老是")
a(6, "sûr, e", "adj.", "肯定的，确定的")
a(6, "vos", "adj.poss.", "你们的；您的")
a(6, "témoignage", "n.m.", "亲身经历；证词")

NAMES = {"Pascal", "Alice", "Julie", "Thomas", "Lucas", "Yoko", "Claude", "Mélissa",
         "Rémi Falami", "Berger", "Dumas", "Sofia", "Picasso", "Barbara", "Romain",
         "Emma", "Léo", "Amélie", "Sophie", "Marseille", "Nice", "Paris", "Moscou",
         "Italie", "Le Petit Prince", "Tintin"}

def kind(fr, pos):
    if fr in NAMES:
        return "专名"
    if pos == "loc.adv." or not pos:
        return "短语/句子"
    return "单词"

LESSON_META = {
    1: ("Séquence 1", "法语课的第一天", "1"),
    2: ("Séquence 2", "我是", "2"),
    3: ("Séquence 3", "初次见面", "3"),
    4: ("Séquence 4", "介绍与自我介绍", "4"),
    5: ("Séquence 5", "有问题吗？", "5–6"),
    6: ("Séquence 6", "我爱我家！", "7"),
}

def main():
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    head_fill = PatternFill("solid", fgColor="1F4E79")
    head_font = Font(color="FFFFFF", bold=True, size=11)
    warn_fill = PatternFill("solid", fgColor="FFF2CC")
    thin = Side(style="thin", color="D9D9D9")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    # ---------- 说明 ----------
    ws = wb.active
    ws.title = "说明"
    counts = {L: sum(1 for x in D if x[0] == L) for L in range(1, 7)}
    lines = [
        ("《En route ! 新经典法语》第一册  第 1–6 课  词汇表（教材词汇页转录）", 14, True, None),
        ("", 11, False, None),
        ("教材：傅荣 总主编，胡瑜 主编《新经典法语（1）学生用书》，外语教学与研究出版社。", 11, False, None),
        ("来源：word_bank 文件夹中 7 张“Vocabulaire 词汇”页照片，逐条转录（法语、词性、中文释义均按书页）。", 11, False, None),
        ("", 11, False, None),
        ("【收录范围】", 12, True, None),
        (f"第 1 课 {counts[1]} 词   ·   第 2 课 {counts[2]} 词   ·   第 3 课 {counts[3]} 词   ·   第 4 课 {counts[4]} 词   ·   第 5 课 {counts[5]} 词   ·   第 6 课 {counts[6]} 词", 11, False, None),
        (f"合计 {len(D)} 条（含单词、短语、专名），按课内书页顺序排列（先左栏后右栏）。", 11, False, None),
        ("", 11, False, None),
        ("【缺少第 7 课】", 12, True, warn_fill),
        ("7 张照片中，第 5 课占了两张（教材第 54、55 页，词表跨页），因此实际只覆盖第 1–6 课；", 11, False, warn_fill),
        ("第 7 课《人在旅途》(ICI ET LÀ) 的 Vocabulaire 页没有拍到。补拍后可直接沿用同一格式补进本表。", 11, False, warn_fill),
        ("", 11, False, None),
        ("【工作表】", 12, True, None),
        ("全部词条：280 条，含课次、课内序号、类型（单词/短语/专名）、来源图，可筛选。", 11, False, None),
        ("L1–L6：分课词表，保留书页原有顺序，适合逐课背、听写、打印。", 11, False, None),
        ("", 11, False, None),
        ("【导入背单词 App】", 12, True, None),
        (f"同目录 CSV：{OUT_CSV}（UTF-8 带 BOM），列顺序：课次,课内序号,法语,词性,中文。", 11, False, None),
        ("Anki：导入时字段分隔符选“逗号”，第 3 列作正面、第 5 列作背面，第 1–2 列可加入标签。", 11, False, None),
        ("欧路词典 / 墨墨 / 不背单词：选“自定义词书 → 导入 CSV”，法语的列映射为“单词”，中文的列映射为“释义”。", 11, False, None),
        ("", 11, False, None),
        ("【转录约定】", 12, True, None),
        ("1. 法语拼写、词性缩写（v.i. / v.t. / v.pr. / adj.poss. / adj.indéf.pl. 等）照书页录入。", 11, False, None),
        ("2. 书页中的省略号“……”“...”与中文标点照录；个别跨行释义已合并为一行。", 11, False, None),
        ("3. 人名、地名、书名等专名保留书中词性与释义，并在“类型”列标为“专名”，便于先跳过。", 11, False, None),
        ("4. 音标未在词表中出现，读音以教材配套音频（外研随身学 App）为准。", 11, False, None),
        ("", 11, False, None),
        ("转录日期：2026-11-09", 11, False, None),
    ]
    for i, (txt, size, bold, fill) in enumerate(lines, 1):
        c = ws.cell(row=i, column=1, value=txt)
        c.font = Font(size=size, bold=bold)
        c.alignment = Alignment(vertical="center")
        if fill:
            c.fill = fill
    ws.column_dimensions["A"].width = 110

    # ---------- table helper ----------
    def table(sheet, header, rows, widths):
        sheet.append(header)
        for c in range(1, len(header) + 1):
            cell = sheet.cell(row=1, column=c)
            cell.fill = head_fill
            cell.font = head_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
        for r in rows:
            sheet.append(list(r))
        for i, w in enumerate(widths, 1):
            sheet.column_dimensions[get_column_letter(i)].width = w
        sheet.freeze_panes = "A2"
        sheet.auto_filter.ref = f"A1:{get_column_letter(len(header))}{len(rows)+1}"
        for row in sheet.iter_rows(min_row=2, max_row=len(rows) + 1):
            for cell in row:
                cell.border = border
                cell.alignment = Alignment(vertical="center", wrap_text=True)

    # ---------- 全部词条 ----------
    ws_all = wb.create_sheet("全部词条")
    idx = {}
    rows = []
    for i, (L, fr, pos, zh) in enumerate(D, 1):
        idx[L] = idx.get(L, 0) + 1
        rows.append((i, L, LESSON_META[L][1], idx[L], fr, pos, zh,
                     kind(fr, pos), f"图 {LESSON_META[L][2]}"))
    table(ws_all, ["序号", "课次", "课名", "课内序号", "法语", "词性", "中文释义", "类型", "来源图"],
          rows, [6, 7, 18, 9, 30, 15, 40, 11, 9])

    # ---------- per-lesson ----------
    for L in range(1, 7):
        sheet = wb.create_sheet(f"L{L}")
        rows = [(i, fr, pos, zh, kind(fr, pos))
                for i, (l, fr, pos, zh) in enumerate([x for x in D if x[0] == L], 1)]
        table(sheet, ["课内序号", "法语", "词性", "中文释义", "类型"],
              rows, [9, 32, 15, 46, 11])

    # ---------- L7 placeholder ----------
    ws7 = wb.create_sheet("L7（待补）")
    ws7["A1"] = "第 7 课《人在旅途》(ICI ET LÀ) 的 Vocabulaire 页未在 word_bank 的照片中"
    ws7["A1"].font = Font(bold=True, size=12)
    ws7["A2"] = "把该页拍照放入 word_bank 后，可按 L1–L6 完全相同的格式补录。"
    ws7["A3"] = "提示：第 5 课词表跨两页（教材 p.54–55），7 张照片中有 2 张属于第 5 课。"
    ws7.column_dimensions["A"].width = 80

    wb.save(OUT_XLSX)

    with open(OUT_CSV, "w", encoding="utf-8-sig", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["课次", "课内序号", "法语", "词性", "中文"])
        idx = {}
        for L, fr, pos, zh in D:
            idx[L] = idx.get(L, 0) + 1
            wr.writerow([L, idx[L], fr, pos, zh])

    print("entries:", len(D), {L: sum(1 for x in D if x[0] == L) for L in range(1, 7)})
    print("saved:", OUT_XLSX, os.path.getsize(OUT_XLSX))

if __name__ == "__main__":
    main()
