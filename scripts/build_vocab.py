#!/usr/bin/env python
# -*- coding: utf-8 -*-
"""Build the lesson 1-7 vocabulary workbook for En route ! 1 (学习整理版)."""
import csv, os

OUT_XLSX = "新经典法语1_第1-7课_学习词库.xlsx"
OUT_CSV = "新经典法语1_第1-7课_单词_Anki导入.csv"
OUT_CSV_P = "新经典法语1_第1-7课_交际用语_Anki导入.csv"

# (课次, 主题, 法语, 词性, 中文, 备注)
W = []
def add(lesson, theme, fr, pos, zh, note=""):
    W.append((lesson, theme, fr, pos, zh, note))

# ---------------- Séquence 1 ----------------
L = 1
add(L, "问候与告别", "bonjour", "interj.", "你好；早上好", "白天通用")
add(L, "问候与告别", "bonsoir", "interj.", "晚上好", "晚间问候")
add(L, "问候与告别", "salut", "interj.", "你好；再见", "熟人之间，非正式")
add(L, "问候与告别", "au revoir", "loc.", "再见", "")
add(L, "问候与告别", "à bientôt", "loc.", "回头见", "")
add(L, "问候与告别", "à demain", "loc.", "明天见", "")
add(L, "问候与告别", "bonne journée", "loc.", "祝你今天愉快", "告别用语")
add(L, "问候与告别", "bonne soirée", "loc.", "祝你晚上愉快", "")
add(L, "问候与告别", "merci", "interj.", "谢谢", "")
add(L, "问候与告别", "merci beaucoup", "loc.", "非常感谢", "")
add(L, "问候与告别", "s'il vous plaît", "loc.", "请（您）", "对陌生人/长者")
add(L, "问候与告别", "s'il te plaît", "loc.", "请（你）", "对熟人")
add(L, "问候与告别", "pardon", "interj.", "对不起；劳驾", "")
add(L, "问候与告别", "excusez-moi", "loc.", "对不起（您）", "")
add(L, "问候与告别", "oui", "adv.", "是；对", "")
add(L, "问候与告别", "non", "adv.", "不", "")
add(L, "问候与告别", "comment allez-vous ?", "loc.", "您好吗？", "正式")
add(L, "问候与告别", "ça va ?", "loc.", "还好吗？", "熟人")
add(L, "问候与告别", "très bien", "loc.", "很好", "")
add(L, "问候与告别", "bien", "adv.", "好", "")
add(L, "问候与告别", "mal", "adv.", "不好；糟", "")
add(L, "问候与告别", "et vous ?", "loc.", "您呢？", "")
add(L, "问候与告别", "et toi ?", "loc.", "你呢？", "")
add(L, "问候与告别", "moi", "pron.", "我（重读）", "")
add(L, "问候与告别", "toi", "pron.", "你（重读）", "")
add(L, "问候与告别", "vous", "pron.", "您；你们", "")
add(L, "问候与告别", "aussi", "adv.", "也", "")
add(L, "问候与告别", "je m'appelle...", "loc.", "我叫……", "s'appeler 第一人称")
add(L, "课堂与教室", "la classe", "n.f.", "班级；课", "")
add(L, "课堂与教室", "le français", "n.m.", "法语", "")
add(L, "课堂与教室", "le professeur", "n.m.", "教师", "")
add(L, "课堂与教室", "l'étudiant", "n.m.", "大学生（男）", "阴性 étudiante")
add(L, "课堂与教室", "le livre", "n.m.", "书", "")
add(L, "课堂与教室", "le cahier", "n.m.", "本子", "")
add(L, "课堂与教室", "le stylo", "n.m.", "笔；钢笔", "")
add(L, "课堂与教室", "le crayon", "n.m.", "铅笔", "")
add(L, "课堂与教室", "le tableau", "n.m.", "黑板", "")
add(L, "课堂与教室", "la table", "n.f.", "桌子", "")
add(L, "课堂与教室", "la chaise", "n.f.", "椅子", "")
add(L, "课堂与教室", "la porte", "n.f.", "门", "")
add(L, "课堂与教室", "la fenêtre", "n.f.", "窗", "")
add(L, "课堂动作", "écouter", "v.", "听", "")
add(L, "课堂动作", "répéter", "v.", "重复", "")
add(L, "课堂动作", "épeler", "v.", "拼读", "P-a-s-c-a-l")
add(L, "课堂动作", "lire", "v.", "读", "")
add(L, "课堂动作", "écrire", "v.", "写", "")
add(L, "课堂动作", "parler", "v.", "说；讲", "")
add(L, "课堂动作", "regarder", "v.", "看", "")
add(L, "课堂动作", "ouvrir", "v.", "打开", "")
add(L, "课堂动作", "fermer", "v.", "关上", "")
add(L, "课堂动作", "s'asseoir", "v.pr.", "坐下", "命令式 asseyez-vous 请坐")
add(L, "课堂动作", "se lever", "v.pr.", "站起来；起床", "命令式 levez-vous 请起立")
add(L, "字母与语音", "l'alphabet", "n.m.", "字母表", "")
add(L, "字母与语音", "la lettre", "n.f.", "字母；信", "")
add(L, "字母与语音", "le mot", "n.m.", "词", "")
add(L, "字母与语音", "la phrase", "n.f.", "句子", "")
add(L, "字母与语音", "la voyelle", "n.f.", "元音", "")
add(L, "字母与语音", "la consonne", "n.f.", "辅音", "")
add(L, "字母与语音", "le son", "n.m.", "音", "")
for num, word in [("0", "zéro"), ("1", "un"), ("2", "deux"), ("3", "trois"),
                  ("4", "quatre"), ("5", "cinq"), ("6", "six"), ("7", "sept"),
                  ("8", "huit"), ("9", "neuf"), ("10", "dix")]:
    add(L, "数字 0–10", word, "num.", num, "")

# ---------------- Séquence 2 ----------------
L = 2
add(L, "身份与状态", "être", "v.", "是", "je suis / tu es / il est")
add(L, "身份与状态", "avoir", "v.", "有", "j'ai / tu as / il a")
add(L, "身份与状态", "la nationalité", "n.f.", "国籍", "")
add(L, "身份与状态", "chinois(e)", "adj./n.", "中国的；中国人", "")
add(L, "身份与状态", "français(e)", "adj./n.", "法国的；法国人", "")
add(L, "身份与状态", "anglais(e)", "adj./n.", "英国的；英国人", "")
add(L, "身份与状态", "américain(e)", "adj./n.", "美国的；美国人", "")
add(L, "身份与状态", "japonais(e)", "adj./n.", "日本的；日本人", "")
add(L, "身份与状态", "allemand(e)", "adj./n.", "德国的；德国人", "")
add(L, "身份与状态", "espagnol(e)", "adj./n.", "西班牙的；西班牙人", "")
add(L, "身份与状态", "italien(ne)", "adj./n.", "意大利的；意大利人", "")
add(L, "身份与状态", "russe", "adj./n.", "俄罗斯的；俄罗斯人", "")
add(L, "国家与城市", "la Chine", "n.f.", "中国", "")
add(L, "国家与城市", "la France", "n.f.", "法国", "")
add(L, "国家与城市", "l'Angleterre", "n.f.", "英国", "")
add(L, "国家与城市", "les États-Unis", "n.m.pl.", "美国", "")
add(L, "国家与城市", "le Japon", "n.m.", "日本", "")
add(L, "国家与城市", "l'Allemagne", "n.f.", "德国", "")
add(L, "国家与城市", "l'Espagne", "n.f.", "西班牙", "")
add(L, "国家与城市", "l'Italie", "n.f.", "意大利", "")
add(L, "国家与城市", "la Russie", "n.f.", "俄罗斯", "")
add(L, "国家与城市", "le pays", "n.m.", "国家", "")
add(L, "国家与城市", "la ville", "n.f.", "城市", "")
add(L, "职业与学习", "l'étudiant(e)", "n.", "大学生", "")
add(L, "职业与学习", "le professeur", "n.m.", "教师", "")
add(L, "职业与学习", "l'ingénieur", "n.m.", "工程师", "")
add(L, "职业与学习", "le médecin", "n.m.", "医生", "")
add(L, "职业与学习", "l'avocat(e)", "n.", "律师", "")
add(L, "职业与学习", "le/la journaliste", "n.", "记者", "")
add(L, "职业与学习", "le commerçant", "n.m.", "商人", "阴性 commerçante")
add(L, "职业与学习", "le fonctionnaire", "n.m.", "公务员", "")
add(L, "职业与学习", "le métier", "n.m.", "职业", "")
add(L, "职业与学习", "la profession", "n.f.", "职业", "")
add(L, "职业与学习", "le travail", "n.m.", "工作", "")
add(L, "职业与学习", "travailler", "v.", "工作", "")
add(L, "职业与学习", "étudier", "v.", "学习", "")
add(L, "年龄与形容词", "l'âge", "n.m.", "年龄", "")
add(L, "年龄与形容词", "l'année", "n.f.", "年", "")
add(L, "年龄与形容词", "le mois", "n.m.", "月份", "")
add(L, "年龄与形容词", "jeune", "adj.", "年轻的", "")
add(L, "年龄与形容词", "vieux / vieille", "adj.", "年老的", "")
add(L, "年龄与形容词", "grand(e)", "adj.", "高的；大的", "")
add(L, "年龄与形容词", "petit(e)", "adj.", "小的；矮的", "")
add(L, "年龄与形容词", "gentil(le)", "adj.", "友善的", "")
add(L, "年龄与形容词", "sympa", "adj.", "友好的；讨人喜欢的", "口语")
add(L, "年龄与形容词", "marié(e)", "adj.", "已婚的", "")
add(L, "年龄与形容词", "célibataire", "adj.", "单身的", "")
add(L, "年龄与形容词", "content(e)", "adj.", "高兴的", "")
add(L, "年龄与形容词", "la vie", "n.f.", "生活", "")
add(L, "年龄与形容词", "vivre", "v.", "生活；活着", "")
add(L, "年龄与形容词", "voici", "prép.", "这是", "")

# ---------------- Séquence 3 ----------------
L = 3
add(L, "见面与介绍", "rencontrer", "v.", "遇见；会见", "")
add(L, "见面与介绍", "la rencontre", "n.f.", "相遇；会面", "")
add(L, "见面与介绍", "se présenter", "v.pr.", "自我介绍", "")
add(L, "见面与介绍", "présenter", "v.", "介绍", "")
add(L, "见面与介绍", "enchanté(e)", "adj.", "很高兴（认识您）", "")
add(L, "身份信息", "le nom", "n.m.", "姓；名字", "")
add(L, "身份信息", "le prénom", "n.m.", "名字", "")
add(L, "身份信息", "le nom de famille", "loc.", "姓", "")
add(L, "身份信息", "l'adresse", "n.f.", "地址", "")
add(L, "身份信息", "le numéro", "n.m.", "号码", "")
add(L, "身份信息", "le téléphone", "n.m.", "电话", "")
add(L, "身份信息", "le portable", "n.m.", "手机", "")
add(L, "身份信息", "l'e-mail", "n.m.", "电子邮件", "")
add(L, "身份信息", "la carte d'identité", "loc.", "身份证", "")
add(L, "身份信息", "la photo", "n.f.", "照片", "")
add(L, "身份信息", "la signature", "n.f.", "签名", "")
add(L, "身份信息", "signer", "v.", "签名", "")
add(L, "身份信息", "âgé(e) de", "loc.", "……岁", "âgé de 20 ans 二十岁")
add(L, "居住与来处", "habiter", "v.", "居住", "")
add(L, "居住与来处", "venir", "v.", "来", "")
add(L, "居住与来处", "venir de", "loc.", "来自", "")
add(L, "居住与来处", "d'où", "adv.", "从哪里", "")
add(L, "居住与来处", "où", "adv.", "在哪里", "")
add(L, "居住与来处", "quel / quelle", "adj.", "哪个", "")
add(L, "居住与来处", "chez", "prép.", "在……家；在……那里", "")
add(L, "居住与来处", "l'université", "n.f.", "大学", "")
add(L, "居住与来处", "la faculté", "n.f.", "学院；系", "")
add(L, "居住与来处", "le département", "n.m.", "系", "")
add(L, "居住与来处", "le groupe", "n.m.", "小组", "")
add(L, "居住与来处", "le quartier", "n.m.", "街区", "")
add(L, "居住与来处", "l'appartement", "n.m.", "公寓", "")
add(L, "居住与来处", "la rue", "n.f.", "街", "")
add(L, "居住与来处", "l'étage", "n.m.", "楼层", "")
add(L, "居住与来处", "la chambre", "n.f.", "卧室", "")
add(L, "居住与来处", "le salon", "n.m.", "客厅", "")
add(L, "居住与来处", "la cuisine", "n.f.", "厨房", "")
add(L, "居住与来处", "le voisin", "n.m.", "邻居", "阴性 voisine")
add(L, "人际称呼", "l'ami(e)", "n.", "朋友", "")
add(L, "人际称呼", "le camarade", "n.m.", "同学；伙伴", "")
add(L, "人际称呼", "le collègue", "n.m.", "同事", "")
add(L, "人际称呼", "la connaissance", "n.f.", "认识的人", "")
add(L, "人际称呼", "voilà", "prép.", "那是；这就是", "")

# ---------------- Séquence 4 ----------------
L = 4
add(L, "喜好与态度", "aimer", "v.", "喜欢；爱", "")
add(L, "喜好与态度", "adorer", "v.", "酷爱", "")
add(L, "喜好与态度", "préférer", "v.", "更喜欢", "")
add(L, "喜好与态度", "détester", "v.", "讨厌", "")
add(L, "喜好与态度", "vouloir", "v.", "想要", "")
add(L, "喜好与态度", "pouvoir", "v.", "能够", "")
add(L, "喜好与态度", "apprendre", "v.", "学习；教", "")
add(L, "喜好与态度", "savoir", "v.", "知道；会", "")
add(L, "喜好与态度", "connaître", "v.", "认识；了解", "")
add(L, "喜好与态度", "le loisir", "n.m.", "业余爱好", "")
add(L, "喜好与态度", "le goût", "n.m.", "品味；爱好", "")
add(L, "爱好领域", "le sport", "n.m.", "运动", "")
add(L, "爱好领域", "la musique", "n.f.", "音乐", "")
add(L, "爱好领域", "le cinéma", "n.m.", "电影；电影院", "")
add(L, "爱好领域", "la lecture", "n.f.", "阅读", "")
add(L, "爱好领域", "la danse", "n.f.", "舞蹈", "")
add(L, "爱好领域", "le chant", "n.m.", "歌唱", "")
add(L, "爱好领域", "le voyage", "n.m.", "旅行", "")
add(L, "爱好领域", "la cuisine", "n.f.", "烹饪", "")
add(L, "爱好领域", "le jeu vidéo", "n.m.", "电子游戏", "")
add(L, "爱好领域", "la peinture", "n.f.", "绘画", "")
add(L, "爱好领域", "la photographie", "n.f.", "摄影", "")
add(L, "爱好领域", "le théâtre", "n.m.", "戏剧", "")
add(L, "爱好领域", "le concert", "n.m.", "音乐会", "")
add(L, "婚姻状况", "le mariage", "n.m.", "婚姻", "")
add(L, "婚姻状况", "marié(e)", "adj.", "已婚的", "")
add(L, "婚姻状况", "célibataire", "adj.", "单身的", "")
add(L, "婚姻状况", "divorcé(e)", "adj.", "离婚的", "")
add(L, "婚姻状况", "veuf / veuve", "adj.", "丧偶的", "")
add(L, "婚姻状况", "en couple", "loc.", "有伴侣", "")
add(L, "婚姻状况", "le couple", "n.m.", "夫妻；情侣", "")
add(L, "婚姻状况", "le mari", "n.m.", "丈夫", "")
add(L, "婚姻状况", "la femme", "n.f.", "妻子；女人", "")
add(L, "工作与职场", "l'entreprise", "n.f.", "企业", "")
add(L, "工作与职场", "le bureau", "n.m.", "办公室", "")
add(L, "工作与职场", "l'emploi", "n.m.", "工作；职位", "")
add(L, "工作与职场", "le chômage", "n.m.", "失业", "")
add(L, "工作与职场", "le salaire", "n.m.", "工资", "")
for num, word in [("11", "onze"), ("12", "douze"), ("13", "treize"), ("14", "quatorze"),
                  ("15", "quinze"), ("16", "seize"), ("17", "dix-sept"),
                  ("18", "dix-huit"), ("19", "dix-neuf"), ("20", "vingt"),
                  ("21", "vingt et un"), ("30", "trente"), ("40", "quarante"),
                  ("50", "cinquante"), ("60", "soixante"), ("61", "soixante et un"),
                  ("69", "soixante-neuf")]:
    add(L, "数字 11–69", word, "num.", num, "")

# ---------------- Séquence 5 ----------------
L = 5
add(L, "体育运动", "le football", "n.m.", "足球", "")
add(L, "体育运动", "le tennis", "n.m.", "网球", "")
add(L, "体育运动", "le basket-ball", "n.m.", "篮球", "")
add(L, "体育运动", "le volley-ball", "n.m.", "排球", "")
add(L, "体育运动", "le badminton", "n.m.", "羽毛球", "")
add(L, "体育运动", "le rugby", "n.m.", "橄榄球", "")
add(L, "体育运动", "le golf", "n.m.", "高尔夫球", "")
add(L, "体育运动", "le ski", "n.m.", "滑雪", "")
add(L, "体育运动", "le vélo", "n.m.", "自行车", "")
add(L, "体育运动", "la natation", "n.f.", "游泳", "")
add(L, "体育运动", "la course", "n.f.", "跑步", "")
add(L, "体育运动", "la gymnastique", "n.f.", "体操", "")
add(L, "体育运动", "le judo", "n.m.", "柔道", "")
add(L, "体育运动", "la randonnée", "n.f.", "徒步", "")
add(L, "体育运动", "l'escalade", "n.f.", "攀岩", "")
add(L, "体育运动", "la voile", "n.f.", "帆船", "")
add(L, "体育运动", "jouer au / à la", "loc.", "打（球类）；玩", "jouer au tennis")
add(L, "体育运动", "faire du / de la", "loc.", "做（运动）", "faire du sport")
add(L, "艺术爱好", "la sculpture", "n.f.", "雕塑", "")
add(L, "艺术爱好", "la photographie", "n.f.", "摄影", "")
add(L, "艺术爱好", "le dessin", "n.m.", "素描；图画", "")
add(L, "艺术爱好", "la poterie", "n.f.", "陶艺", "")
add(L, "艺术爱好", "la calligraphie", "n.f.", "书法", "")
add(L, "艺术爱好", "l'opéra", "n.m.", "歌剧", "")
add(L, "艺术爱好", "la littérature", "n.f.", "文学", "")
add(L, "艺术爱好", "la poésie", "n.f.", "诗歌", "")
add(L, "艺术爱好", "le roman", "n.m.", "小说", "")
add(L, "频率表达", "toujours", "adv.", "总是", "")
add(L, "频率表达", "souvent", "adv.", "经常", "")
add(L, "频率表达", "parfois", "adv.", "有时", "")
add(L, "频率表达", "rarement", "adv.", "很少", "")
add(L, "频率表达", "jamais", "adv.", "从不", "ne... jamais")
add(L, "频率表达", "tous les jours", "loc.", "每天", "")
add(L, "频率表达", "une fois par semaine", "loc.", "每周一次", "")
add(L, "频率表达", "deux fois par mois", "loc.", "每月两次", "")
add(L, "兴趣与动词", "dormir", "v.", "睡觉", "")
add(L, "兴趣与动词", "jouer", "v.", "玩；演奏", "")
add(L, "兴趣与动词", "s'intéresser à", "v.pr.", "对……感兴趣", "")
add(L, "兴趣与动词", "être intéressé(e) par", "loc.", "对……感兴趣", "")
add(L, "兴趣与动词", "pratiquer", "v.", "从事；练习", "")
add(L, "兴趣与动词", "l'intérêt", "n.m.", "兴趣", "")
for num, word in [("70", "soixante-dix"), ("71", "soixante et onze"),
                  ("80", "quatre-vingts"), ("90", "quatre-vingt-dix"),
                  ("99", "quatre-vingt-dix-neuf"), ("100", "cent")]:
    add(L, "数字 70–100", word, "num.", num, "")

# ---------------- Séquence 6 ----------------
L = 6
add(L, "家庭成员", "la famille", "n.f.", "家庭", "")
add(L, "家庭成员", "les parents", "n.m.pl.", "父母", "")
add(L, "家庭成员", "le père", "n.m.", "父亲", "")
add(L, "家庭成员", "la mère", "n.f.", "母亲", "")
add(L, "家庭成员", "le frère", "n.m.", "兄弟；哥哥；弟弟", "")
add(L, "家庭成员", "la sœur", "n.f.", "姐妹；姐姐；妹妹", "")
add(L, "家庭成员", "le demi-frère", "n.m.", "同父异母/同母异父的兄弟", "")
add(L, "家庭成员", "la demi-sœur", "n.f.", "同父异母/同母异父的姐妹", "")
add(L, "家庭成员", "le grand-père", "n.m.", "祖父；外祖父", "")
add(L, "家庭成员", "la grand-mère", "n.f.", "祖母；外祖母", "")
add(L, "家庭成员", "les grands-parents", "n.m.pl.", "祖父母；外祖父母", "")
add(L, "家庭成员", "l'oncle", "n.m.", "叔叔；舅舅；姑父", "")
add(L, "家庭成员", "la tante", "n.f.", "姑姑；姨妈；婶婶", "")
add(L, "家庭成员", "le cousin", "n.m.", "堂/表兄弟", "")
add(L, "家庭成员", "la cousine", "n.f.", "堂/表姐妹", "")
add(L, "家庭成员", "le neveu", "n.m.", "侄子；外甥", "")
add(L, "家庭成员", "la nièce", "n.f.", "侄女；外甥女", "")
add(L, "家庭成员", "le fils", "n.m.", "儿子", "")
add(L, "家庭成员", "la fille", "n.f.", "女儿；女孩", "")
add(L, "家庭成员", "l'enfant", "n.", "孩子", "复数 enfants")
add(L, "家庭成员", "le bébé", "n.m.", "婴儿", "")
add(L, "家庭成员", "le mari", "n.m.", "丈夫", "")
add(L, "家庭成员", "la femme", "n.f.", "妻子", "")
add(L, "家庭成员", "le beau-père", "n.m.", "岳父；公公；继父", "")
add(L, "家庭成员", "la belle-mère", "n.f.", "岳母；婆婆；继母", "")
add(L, "家庭成员", "le petit-fils", "n.m.", "孙子；外孙", "")
add(L, "家庭成员", "la petite-fille", "n.f.", "孙女；外孙女", "")
add(L, "家庭成员", "le gendre", "n.m.", "女婿", "")
add(L, "家庭成员", "la belle-fille", "n.f.", "儿媳；继女", "")
add(L, "排行与特征", "aîné(e)", "adj.", "年长的；长子/长女", "")
add(L, "排行与特征", "cadet(te)", "adj.", "年幼的；次子/次女", "")
add(L, "排行与特征", "jumeau / jumelle", "adj./n.", "双胞胎的；双胞胎", "")
add(L, "排行与特征", "gentil(le)", "adj.", "友善的", "")
add(L, "排行与特征", "sévère", "adj.", "严厉的", "")
add(L, "排行与特征", "drôle", "adj.", "有趣的；滑稽的", "")
add(L, "排行与特征", "patient(e)", "adj.", "有耐心的", "")
add(L, "排行与特征", "travailleur / travailleuse", "adj.", "勤奋的", "")
add(L, "家庭生活", "habiter", "v.", "居住", "")
add(L, "家庭生活", "vivre", "v.", "生活", "")
add(L, "家庭生活", "s'entendre avec", "v.pr.", "与……相处", "")
add(L, "家庭生活", "ressembler à", "v.", "像……", "")
add(L, "家庭生活", "élever", "v.", "抚养；教育", "")
add(L, "家庭生活", "garder", "v.", "照看；保留", "")
add(L, "家庭生活", "la photo de famille", "loc.", "全家福", "")
add(L, "家庭生活", "le chat", "n.m.", "猫", "")
add(L, "家庭生活", "le chien", "n.m.", "狗", "")
add(L, "家庭生活", "l'animal", "n.m.", "动物", "复数 animaux")

# ---------------- Séquence 7 ----------------
L = 7
add(L, "旅行与出发", "voyager", "v.", "旅行", "")
add(L, "旅行与出发", "le voyage", "n.m.", "旅行", "")
add(L, "旅行与出发", "le voyageur", "n.m.", "旅行者", "阴性 voyageuse")
add(L, "旅行与出发", "partir", "v.", "出发；离开", "")
add(L, "旅行与出发", "arriver", "v.", "到达", "")
add(L, "旅行与出发", "rentrer", "v.", "返回", "")
add(L, "旅行与出发", "rester", "v.", "停留", "")
add(L, "旅行与出发", "visiter", "v.", "参观；游览", "")
add(L, "旅行与出发", "découvrir", "v.", "发现", "")
add(L, "旅行与出发", "le départ", "n.m.", "出发", "")
add(L, "旅行与出发", "l'arrivée", "n.f.", "到达", "")
add(L, "旅行与出发", "les vacances", "n.f.pl.", "假期", "")
add(L, "旅行与出发", "le séjour", "n.m.", "逗留；旅居", "")
add(L, "旅行与出发", "le touriste", "n.m.", "游客", "")
add(L, "交通", "la gare", "n.f.", "火车站", "")
add(L, "交通", "l'aéroport", "n.m.", "机场", "")
add(L, "交通", "le train", "n.m.", "火车", "")
add(L, "交通", "l'avion", "n.m.", "飞机", "")
add(L, "交通", "le bus", "n.m.", "公交车", "")
add(L, "交通", "le car", "n.m.", "长途客车", "")
add(L, "交通", "le métro", "n.m.", "地铁", "")
add(L, "交通", "le taxi", "n.m.", "出租车", "")
add(L, "交通", "la voiture", "n.f.", "汽车", "")
add(L, "交通", "le billet", "n.m.", "票", "")
add(L, "交通", "l'aller simple", "loc.", "单程票", "")
add(L, "交通", "l'aller-retour", "n.m.", "往返票", "")
add(L, "交通", "le passeport", "n.m.", "护照", "")
add(L, "交通", "la valise", "n.f.", "行李箱", "")
add(L, "交通", "les bagages", "n.m.pl.", "行李", "")
add(L, "交通", "le sac", "n.m.", "包；袋", "")
add(L, "住宿与游览", "l'hôtel", "n.m.", "旅馆；酒店", "")
add(L, "住宿与游览", "la chambre", "n.f.", "房间", "")
add(L, "住宿与游览", "la réservation", "n.f.", "预订", "")
add(L, "住宿与游览", "réserver", "v.", "预订", "")
add(L, "住宿与游览", "la carte", "n.f.", "地图；卡片", "")
add(L, "住宿与游览", "le plan", "n.m.", "平面图；地图", "")
add(L, "住宿与游览", "le guide", "n.m.", "导游；指南", "")
add(L, "住宿与游览", "l'office de tourisme", "n.m.", "旅游局；游客中心", "")
add(L, "城市与景物", "la région", "n.f.", "地区", "")
add(L, "城市与景物", "la province", "n.f.", "省；外省", "")
add(L, "城市与景物", "la frontière", "n.f.", "边境", "")
add(L, "城市与景物", "la mer", "n.f.", "海", "")
add(L, "城市与景物", "la montagne", "n.f.", "山", "")
add(L, "城市与景物", "la plage", "n.f.", "海滩", "")
add(L, "城市与景物", "la campagne", "n.f.", "乡下；农村", "")
add(L, "城市与景物", "la forêt", "n.f.", "森林", "")
add(L, "城市与景物", "le lac", "n.m.", "湖", "")
add(L, "城市与景物", "la rivière", "n.f.", "河", "")
add(L, "名胜与街区", "la tour", "n.f.", "塔；塔楼", "")
add(L, "名胜与街区", "le musée", "n.m.", "博物馆", "")
add(L, "名胜与街区", "le monument", "n.m.", "纪念碑；古迹", "")
add(L, "名胜与街区", "la cathédrale", "n.f.", "大教堂", "")
add(L, "名胜与街区", "l'église", "n.f.", "教堂", "")
add(L, "名胜与街区", "le château", "n.m.", "城堡", "")
add(L, "名胜与街区", "le palais", "n.m.", "宫殿", "")
add(L, "名胜与街区", "le pont", "n.m.", "桥", "")
add(L, "名胜与街区", "la place", "n.f.", "广场；位置", "")
add(L, "名胜与街区", "l'avenue", "n.f.", "大街", "")
add(L, "名胜与街区", "le boulevard", "n.m.", "林荫大道", "")
add(L, "名胜与街区", "la rue", "n.f.", "街", "")
add(L, "名胜与街区", "le quartier", "n.m.", "街区", "")
add(L, "方位与距离", "loin", "adv.", "远", "")
add(L, "方位与距离", "près", "adv.", "近", "")
add(L, "方位与距离", "à côté de", "loc.", "在……旁边", "")
add(L, "方位与距离", "en face de", "loc.", "在……对面", "")
add(L, "方位与距离", "devant", "prép.", "在……前面", "")
add(L, "方位与距离", "derrière", "prép.", "在……后面", "")
add(L, "方位与距离", "entre", "prép.", "在……之间", "")
add(L, "方位与距离", "au nord / au sud", "loc.", "在北/南", "")
add(L, "方位与距离", "à l'est / à l'ouest", "loc.", "在东/西", "")
add(L, "方位与距离", "en France / au Japon", "loc.", "在法国/在日本", "国名前介词不同")
add(L, "方位与距离", "aux États-Unis", "loc.", "在美国", "")
add(L, "时差与邮寄", "l'heure", "n.f.", "时间；钟点", "")
add(L, "时差与邮寄", "le fuseau horaire", "n.m.", "时区", "")
add(L, "时差与邮寄", "le décalage horaire", "n.m.", "时差", "")
add(L, "时差与邮寄", "se réveiller", "v.pr.", "醒来", "")
add(L, "时差与邮寄", "la poste", "n.f.", "邮局", "")
add(L, "时差与邮寄", "la carte postale", "loc.", "明信片", "")
add(L, "时差与邮寄", "le timbre", "n.m.", "邮票", "")
add(L, "时差与邮寄", "envoyer", "v.", "寄；发送", "")
add(L, "时差与邮寄", "recevoir", "v.", "收到", "")
add(L, "时差与邮寄", "il fait beau", "loc.", "天气好", "")
add(L, "时差与邮寄", "il pleut", "loc.", "下雨", "")

# ---------------- 交际用语 ----------------
P = []
def phrase(lesson, fr, zh, scene=""):
    P.append((lesson, fr, zh, scene))

phrase(1, "Bonjour !", "你好！", "见面问候")
phrase(1, "Comment allez-vous ?", "您好吗？", "正式问候")
phrase(1, "Ça va ?", "还好吗？", "熟人问候")
phrase(1, "Bien, merci. Et vous ?", "很好，谢谢。您呢？", "回答并反问")
phrase(1, "Salut, je m'appelle Pascal. Et toi ?", "你好，我叫帕斯卡尔。你呢？", "自我介绍")
phrase(1, "Moi, c'est Alice.", "我是阿丽丝。", "说出名字")
phrase(1, "Bonne journée, au revoir.", "祝您今天愉快，再见。", "道别")
phrase(1, "Vous aussi, au revoir.", "您也是，再见。", "回应道别")
phrase(2, "Je suis chinois(e).", "我是中国人。", "说明国籍")
phrase(2, "Je suis étudiant(e).", "我是大学生。", "说明身份")
phrase(2, "Tu es français(e) ?", "你是法国人吗？", "询问国籍")
phrase(2, "J'ai vingt ans.", "我二十岁。", "说明年龄")
phrase(2, "Il est professeur.", "他是教师。", "介绍职业")
phrase(3, "Enchanté(e) !", "很高兴认识您！", "初次见面")
phrase(3, "Comment tu t'appelles ?", "你叫什么名字？", "询问姓名")
phrase(3, "D'où viens-tu ?", "你从哪里来？", "询问来处")
phrase(3, "J'habite à Pékin.", "我住在北京。", "说明住址")
phrase(3, "Je viens de Shanghai.", "我来自上海。", "说明来处")
phrase(3, "Quel âge as-tu ?", "你多大了？", "询问年龄")
phrase(4, "Qu'est-ce que tu aimes ?", "你喜欢什么？", "询问喜好")
phrase(4, "J'aime la musique, mais je préfère le cinéma.", "我喜欢音乐，但更喜欢电影。", "表达喜好")
phrase(4, "Je n'aime pas danser.", "我不喜欢跳舞。", "否定喜好")
phrase(4, "Tu es marié(e) ?", "你结婚了吗？", "询问婚姻状况")
phrase(4, "Je suis célibataire.", "我单身。", "说明婚姻状况")
phrase(4, "Qu'est-ce que vous faites ?", "您做什么工作？", "询问职业")
phrase(5, "Tu fais du sport ?", "你运动吗？", "询问运动")
phrase(5, "Je joue au tennis.", "我打网球。", "说明运动")
phrase(5, "Je fais de la natation.", "我游泳。", "说明运动")
phrase(5, "Tu t'intéresses à la peinture ?", "你对绘画感兴趣吗？", "询问爱好")
phrase(5, "Je connais bien cette ville.", "我很了解这座城市。", "connaître 用法")
phrase(5, "Une fois par semaine.", "每周一次。", "表达频率")
phrase(6, "Voici ma famille.", "这是我的家人。", "介绍家庭")
phrase(6, "Tu as des frères et sœurs ?", "你有兄弟姐妹吗？", "询问家庭成员")
phrase(6, "J'ai un frère et deux sœurs.", "我有一个兄弟和两个姐妹。", "说明兄弟姐妹")
phrase(6, "Mon père est médecin.", "我父亲是医生。", "介绍父母职业")
phrase(6, "Nous sommes cinq à la maison.", "我们家有五口人。", "说明家庭人数")
phrase(6, "Je m'entends bien avec ma sœur.", "我和姐姐相处得很好。", "表达关系")
phrase(7, "Où vas-tu ?", "你去哪里？", "询问去向")
phrase(7, "Je vais à Paris.", "我去巴黎。", "说明去向")
phrase(7, "Je pars en vacances.", "我去度假。", "说明出行")
phrase(7, "Le train part à huit heures.", "火车八点出发。", "说明时间")
phrase(7, "Je voudrais un billet pour Lyon.", "我想要一张去里昂的票。", "买票")
phrase(7, "C'est loin ?", "远吗？", "询问距离")
phrase(7, "C'est à côté.", "就在旁边。", "说明位置")
phrase(7, "Je visite le musée.", "我参观博物馆。", "说明活动")

LESSONS = {
    1: ("Séquence 1", "法语课的第一天", "Premier jour en classe de français",
        "问候与道别、自我介绍、课堂用语、字母与语音、数字 0–10"),
    2: ("Séquence 2", "我是", "",
        "国籍与身份、国家、职业、年龄与形容词"),
    3: ("Séquence 3", "初次见面", "",
        "见面与介绍、个人信息（姓名/地址/电话）、居住与来处"),
    4: ("Séquence 4", "介绍与自我介绍", "Présenter et se présenter",
        "喜好、婚姻状况、职业、数字 11–69"),
    5: ("Séquence 5", "有问题吗？", "Avez-vous des questions ?",
        "体育运动、艺术爱好、频率表达、数字 70–100"),
    6: ("Séquence 6", "我爱我家！", "",
        "家庭成员、排行与性格、家庭生活"),
    7: ("Séquence 7", "人在旅途", "ICI ET LÀ / La vie est un perpétuel voyage...",
        "旅行与交通、住宿与游览、城市景物、方位、时差与明信片"),
}

def main():
    from openpyxl import Workbook
    from openpyxl.styles import Font, PatternFill, Alignment, Border, Side
    from openpyxl.utils import get_column_letter

    wb = Workbook()
    head_fill = PatternFill("solid", fgColor="1F4E79")
    head_font = Font(color="FFFFFF", bold=True, size=11)
    thin = Side(style="thin", color="D9D9D9")
    border = Border(left=thin, right=thin, top=thin, bottom=thin)

    # --- 说明 ---
    ws = wb.active
    ws.title = "说明"
    lines = [
        ("《En route ! 新经典法语》第一册  第 1–7 课  学习词库", True),
        ("", False),
        ("教材：傅荣 总主编，胡瑜 主编《新经典法语（1）学生用书》，外语教学与研究出版社。", False),
        ("课次按教材 Séquence 1–7 编排；中文课名取自教材目录。", False),
        ("", False),
        ("【重要说明】", True),
        ("1. 本表是“按课文主题整理的学习词表”，不是教材书末“总词汇表”的原文复制。", False),
        ("2. 词条依据各课主题（学习契约中的“词汇/交际/语法”板块）与课文常见表达整理，", False),
        ("   用于课前预习、课后听写和背单词 App 导入。", False),
        ("3. 不同印次（第一版/第二版）词条略有差异；以你手中教材的词汇页为准。", False),
        ("4. 音标未收录，读音请以教材标注和配套音频（外研随身学 App）为准。", False),
        ("", False),
        ("【工作表】", True),
        ("全部词条：7 课全部词条，可按“课次/主题”筛选。", False),
        ("L1–L7：分课词表，便于打印或逐课背诵。", False),
        ("交际用语：每课常用句，可直接用于口语和听写。", False),
        ("课程骨架：7 课的主题与已核实的语法/语音要点。", False),
        ("", False),
        ("【导入背单词 App】", True),
        ("用同目录下的 CSV 文件（UTF-8 带 BOM），列顺序：课次,法语,词性,中文,备注。", False),
        ("Anki：导入时字段分隔符选“逗号”，第 2 列放正面、第 4 列放背面。", False),
        ("欧路词典/墨墨等：选择“自定义词书/导入 CSV”，映射“法语→单词、中文→释义”。", False),
        ("", False),
        ("生成日期：2026-11-09", False),
    ]
    for i, (t, bold) in enumerate(lines, 1):
        c = ws.cell(row=i, column=1, value=t)
        c.font = Font(bold=bold, size=14 if i == 1 else 11)
        c.alignment = Alignment(vertical="center")
    ws.column_dimensions["A"].width = 95

    # --- 全部词条 ---
    def write_table(ws, header, rows, widths):
        ws.append(header)
        for c in range(1, len(header) + 1):
            cell = ws.cell(row=1, column=c)
            cell.fill = head_fill
            cell.font = head_font
            cell.alignment = Alignment(horizontal="center", vertical="center")
        for r in rows:
            ws.append(list(r))
        for i, w in enumerate(widths, 1):
            ws.column_dimensions[get_column_letter(i)].width = w
        ws.freeze_panes = "A2"
        ws.auto_filter.ref = f"A1:{get_column_letter(len(header))}{len(rows)+1}"
        for row in ws.iter_rows(min_row=2, max_row=len(rows) + 1):
            for cell in row:
                cell.border = border
                cell.alignment = Alignment(vertical="center", wrap_text=True)

    ws_all = wb.create_sheet("全部词条")
    rows = [(i, w[0], LESSONS[w[0]][1], w[1], w[2], w[3], w[4], w[5])
            for i, w in enumerate(W, 1)]
    write_table(ws_all, ["序号", "课次", "课名", "主题", "法语", "词性", "中文释义", "备注"],
                rows, [6, 7, 18, 14, 26, 12, 30, 28])

    for L in range(1, 8):
        ws = wb.create_sheet(f"L{L}")
        rows = [(i, w[1], w[2], w[3], w[4], w[5])
                for i, w in enumerate([x for x in W if x[0] == L], 1)]
        write_table(ws, ["序号", "主题", "法语", "词性", "中文释义", "备注"],
                    rows, [6, 16, 28, 12, 32, 30])

    ws_p = wb.create_sheet("交际用语")
    rows = [(i, p[0], LESSONS[p[0]][1], p[1], p[2], p[3]) for i, p in enumerate(P, 1)]
    write_table(ws_p, ["序号", "课次", "课名", "法语", "中文", "使用场景"],
                rows, [6, 7, 18, 48, 40, 20])

    ws_c = wb.create_sheet("课程骨架")
    meta = [
        (1, "Séquence 1", "法语课的第一天", "Premier jour en classe de français",
         "法语问候（1）、自我介绍“我叫……”、道别",
         "主语人称代词；动词变位；动词 s'appeler",
         "元音 [a] [e] [i]，辅音 [p] [b] [t] [d]"),
        (2, "Séquence 2", "我是", "",
         "说明国籍、身份、职业、年龄",
         "—", "—"),
        (3, "Séquence 3", "初次见面", "",
         "初次见面、询问姓名/来处/住址",
         "—", "—"),
        (4, "Séquence 4", "介绍与自我介绍", "Présenter et se présenter",
         "介绍自己与他人；标点符号；提出请求或询问信息；提供信息",
         "否定句；名词和形容词的性数变化；形容词的位置；动词 vouloir, écrire, apprendre",
         "—"),
        (5, "Séquence 5", "有问题吗？", "Avez-vous des questions ?",
         "谈论兴趣爱好；表达频率",
         "定冠词与不定冠词（2）；指示形容词；疑问句（2）；动词 connaître, dormir, jouer",
         "鼻化元音 [ɔ̃] [ɑ̃] [ɛ̃] [œ̃]"),
        (6, "Séquence 6", "我爱我家！", "",
         "介绍家庭成员与亲属关系",
         "—", "—"),
        (7, "Séquence 7", "人在旅途", "ICI ET LÀ",
         "旅行、城市与国家、打电话、时差、明信片",
         "—", "—"),
    ]
    write_table(ws_c, ["课次", "教材编号", "中文课名", "法语课名", "主题/交际", "语法", "语音"],
                meta, [7, 12, 18, 34, 40, 50, 30])

    wb.save(OUT_XLSX)

    with open(OUT_CSV, "w", encoding="utf-8-sig", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["课次", "主题", "法语", "词性", "中文", "备注"])
        for w in W:
            wr.writerow([w[0], w[1], w[2], w[3], w[4], w[5]])

    with open(OUT_CSV_P, "w", encoding="utf-8-sig", newline="") as f:
        wr = csv.writer(f)
        wr.writerow(["课次", "法语", "中文", "使用场景"])
        for p in P:
            wr.writerow([p[0], p[1], p[2], p[3]])

    print("words:", len(W), "phrases:", len(P))
    print("saved:", OUT_XLSX, OUT_CSV, OUT_CSV_P)

if __name__ == "__main__":
    main()
