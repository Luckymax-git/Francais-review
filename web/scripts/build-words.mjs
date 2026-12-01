#!/usr/bin/env node
/**
 * 从教材词库 CSV 生成结构化词条数据（web/data/words.json）。
 *
 * 生成规则遵循《法语复习网页需求 v2.1》第 1.1、2.3 节：
 *  - 一个词条 = 一个义项；
 *  - 名词答案使用可听辨冠词：le/la、un/une、成对阴阳性、un/une 同形；
 *  - 形容词写完整阴性形式；
 *  - 动词给原形，自反动词带 s'；
 *  - 短语与专有名词单独标记，不参与造句生成。
 *
 * 运行：node scripts/build-words.mjs
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nounAcceptedAnswers } from '../server/nouns.mjs';
import { possessiveSeedFields } from '../server/possessive.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WEB_ROOT = path.resolve(__dirname, '..');
const PROJECT_ROOT = path.resolve(WEB_ROOT, '..');
const CSV_PATH = path.join(PROJECT_ROOT, '新经典法语1_第1-6课_词库_Anki导入.csv');
const OUT_PATH = path.join(WEB_ROOT, 'data', 'words.json');
const REPORT_PATH = path.join(WEB_ROOT, 'data', 'words.report.json');

/* ------------------------------------------------------------------ */
/* 人工校对表                                                          */
/* ------------------------------------------------------------------ */

// 专有名词：只作识记卡，不进入造句、介词活动。
const PROPER = new Set([
  'Pascal', 'Alice', 'Julie', 'Thomas', 'Lucas', 'Yoko', 'Claude', 'Berger', 'Dumas',
  'Rémi Falami', 'Mélissa', 'Italie', 'Nice', 'Marseille', 'Paris', 'Sofia', 'Picasso',
  'Le Petit Prince', 'Tintin', 'Barbara', 'Romain', 'Emma', 'Léo', 'Amélie', 'Sophie', 'Moscou',
]);

// 阴阳同形名词：un/une 都可。
const EPICENE = new Set(['journaliste', 'architecte', 'enfant', 'peintre']);

// 不用冠词（问候语、称谓、冠词本身）。
const NO_ARTICLE = new Set([
  'bonjour', 'salut', 'monsieur', 'madame', 'mademoiselle', 'la', 'le', 'du',
]);

// 语言名称：元音开头仍用定冠词（"un anglais" 会变成"一个英国人"）。
const LANGUAGE_NOUN = new Set(['français', 'anglais', 'allemand', 'espagnol', 'italien']);

// 仅复数名词。
const PLURAL_ONLY = new Set(['loisirs', 'parents', 'petits-enfants', 'vacances']);

// 形容词/名词阴性形式（完整写法，不使用 grand,e 这类压缩形式）。
const FEMININE = {
  premier: 'première',
  français: 'française',
  américain: 'américaine',
  japonais: 'japonaise',
  étudiant: 'étudiante',
  chinois: 'chinoise',
  canadien: 'canadienne',
  italien: 'italienne',
  espagnol: 'espagnole',
  divorcé: 'divorcée',
  voisin: 'voisine',
  bon: 'bonne',
  joli: 'jolie',
  ami: 'amie',
  sportif: 'sportive',
  animateur: 'animatrice',
  invité: 'invitée',
  compréhensif: 'compréhensive',
  protecteur: 'protectrice',
  nouveau: 'nouvelle',
  remarié: 'remariée',
  différent: 'différente',
  petit: 'petite',
  sûr: 'sûre',
  marocain: 'marocaine',
  // R-2：正确的阴性形式此前被排除在接受集合外。
  chat: 'chatte',
  avocat: 'avocate',
};

// 不规则复数。
const PLURAL = {
  travail: 'travaux',
  jeu: 'jeux',
  monsieur: 'messieurs',
  madame: 'mesdames',
  mademoiselle: 'mesdemoiselles',
  nouveau: 'nouveaux',
  beau: 'beaux',
  // R-13：形容词+名词复合名词两个成分都变复数。
  'petite-fille': 'petites-filles',
  'belle-mère': 'belles-mères',
};

// R-14：这些词不自动生成复数（不变形容词、体育项目、问候语）；缺省为待确认（NULL）。
const NO_AUTO_PLURAL = new Set([
  'super', 'badminton', 'football', 'yoga', 'bonjour', 'salut', 'foot',
]);

// 词形/拼写覆盖。
const LEMMA_OVERRIDE = {
  'foot (football)': 'football',
  'ciao [tʃao]': 'ciao',
  'connaître (il connaît)': 'connaître',
  'penser (à)': 'penser',
  "C'est tout (pour...).": "C'est tout",
  'jeu vidéo (pl. jeux vidéo)': 'jeu vidéo',
};

// 额外接受的答案写法（规范化后比较，大小写/句末标点/分隔符已忽略）。
const ACCEPTED_EXTRA = {
  'foot': ['le foot'],
  "C'est tout": ["C'est tout pour"],
  'ne... pas': ['ne pas'],
  'jeu vidéo': ['le jeu vidéo'],
};

// 短语中值得单独开放的实词（例如 être en retard 里的 retard），
// 让“不超纲”校验能正确处理短语内部的实词，同时不把 s'il vous plaît 拆成零散词。
const PHRASE_EXPOSED = {
  'être en retard': ['retard'],
  'faire le ménage': ['ménage'],
  'un peu': ['peu'],
  'état civil': ['état', 'civil'],
  'nom de famille': ['nom'],
  'mes goûts': ['goût', 'goûts'],
  'arbre généalogique': ['arbre', 'généalogique'],
  'jeu vidéo': ['vidéo', 'jeux vidéo'],
  'C\'est tout': ['tout'],
  'pas encore': ['encore'],
  'Il fait beau': ['beau'],
  'plus fort': ['fort'],
  'aller au parc': ['parc'],
  'parler de': ['parler'],
  'être proche de': ['proche'],
  'avoir envie de faire qch.': ['envie'],
  'tout le temps': ['temps'],
  'en fait': ['fait'],
};

// 学习提示（显示在答案旁）。
const NOTES = {
  'ou': 'ou = 或；où = 哪里，注意重音。',
  'connaître': '注意 î：il connaît。',
  'du': 'du = de + le；也可作部分冠词。',
  'la': '定冠词，用于阴性单数名词前。',
  'le': '定冠词，用于阳性单数名词前。',
  'monsieur': '复数 messieurs。',
  'madame': '复数 mesdames。',
  'mademoiselle': '复数 mesdemoiselles。',
  'tous': '形容词 tous，注意与 tout 的区别。',
  'sœur': 'œ 是一个字母，不要写成 oe（oe 也接受）。',
  'week-end': '来自英语，注意连字符。',
  'rendez-vous': '注意连字符。',
};

// 需要拆成两个义项的词条（名词义 + 形容词义）。
const SPLITS = {
  '4:9': [
    { suffix: 'a', kind: 'word', lemma: 'italien', posLabel: '名词', posRaw: 'n.m.', gender: 'm', article: 'def', sense: '意大利语', language: true },
    { suffix: 'b', kind: 'word', lemma: 'italien', posLabel: '形容词', posRaw: 'adj.', gender: null, feminine: 'italienne', sense: '意大利的' },
  ],
  '4:15': [
    { suffix: 'a', kind: 'word', lemma: 'espagnol', posLabel: '名词', posRaw: 'n.m.', gender: 'm', article: 'def', sense: '西班牙语', language: true },
    { suffix: 'b', kind: 'word', lemma: 'espagnol', posLabel: '形容词', posRaw: 'adj.', gender: null, feminine: 'espagnole', sense: '西班牙的' },
  ],
};

// 词性中文标签。
const POS_LABELS = {
  'n.m.': '名词（阳性）',
  'n.f.': '名词（阴性）',
  'n.m.pl.': '名词（阳性复数）',
  'n.f.pl.': '名词（阴性复数）',
  'n.': '名词',
  'adj.': '形容词',
  'adj.inv.': '形容词（不变）',
  'adj.&n.': '形容词 / 名词',
  'n.m.&adj.': '名词 / 形容词',
  'v.t.': '动词（及物）',
  'v.i.': '动词（不及物）',
  'v.pr.': '代词式动词',
  'v.t.ind.': '动词（间接及物）',
  'adv.': '副词',
  'adv.interr.': '疑问副词',
  'prép.': '介词',
  'conj.': '连词',
  'pron.pers.': '人称代词',
  'pron.interr.': '疑问代词',
  'pron.indéf.': '泛指代词',
  'art.déf.': '定冠词',
  'art.': '冠词',
  'interj.': '感叹词',
  'adj.poss.': '主有形容词',
  'adj.indéf.pl.': '泛指形容词（复数）',
  'loc.adv.': '副词短语',
};

/* ------------------------------------------------------------------ */
/* 工具                                                                */
/* ------------------------------------------------------------------ */

function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  const clean = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (quoted) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i += 1; } else { quoted = false; }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === ',') {
      row.push(field); field = '';
    } else if (ch === '\n') {
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else if (ch !== '\r') {
      field += ch;
    }
  }
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return rows;
}

function normalizeSpace(s) {
  return String(s).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim();
}

function startsWithVowel(word) {
  // y 在法语中按元音字母处理，但 le yoga / le yaourt 不省音，因此不参与省音判断。
  return /^[aeiouàâäéèêëîïôöùûüÿœæ]/i.test(word);
}

function elide(word) {
  return startsWithVowel(word);
}

function pluralOf(word) {
  if (PLURAL[word]) return PLURAL[word];
  // R-13/R-14：不自动生成复数的情况返回 null（待确认），不臆造。
  if (NO_AUTO_PLURAL.has(word)) return null;
  if (word.includes('-')) return null; // 连字符复合词需手工确认两成分变复数
  const last = word.slice(-1).toLowerCase();
  if (['s', 'x', 'z'].includes(last)) return word;
  if (/(eau|eu)$/i.test(word)) return `${word}x`;
  if (/al$/i.test(word)) return `${word.slice(0, -2)}aux`;
  return `${word}s`;
}

function stripBrackets(raw) {
  return normalizeSpace(
    raw
      .replace(/\s*\[[^\]]*\]\s*/g, ' ')
      .replace(/\s*\([^)]*\)\s*/g, ' '),
  );
}

function parseFrench(raw) {
  let text = normalizeSpace(raw);
  let pluralNote = null;
  const paren = text.match(/\(([^)]*)\)/);
  if (paren && /^pl\./.test(paren[1].trim())) {
    pluralNote = paren[1].replace(/^pl\.\s*/, '').trim();
  }
  if (LEMMA_OVERRIDE[text]) {
    text = LEMMA_OVERRIDE[text];
  } else {
    text = stripBrackets(text);
  }
  return { text, pluralNote };
}

function parseAdjective(text) {
  const m = text.match(/^([^,]+),\s*(.+)$/);
  if (!m) return { lemma: text, feminine: null };
  const lemma = m[1].trim();
  let fem = m[2].trim();
  if (FEMININE[lemma]) fem = FEMININE[lemma];
  return { lemma, feminine: fem };
}

function pluralOfPair(word) {
  if (word.endsWith('s') || word.endsWith('x')) return word;
  return pluralOf(word);
}

/* ------------------------------------------------------------------ */
/* 主流程                                                              */
/* ------------------------------------------------------------------ */

const csvText = await fs.readFile(CSV_PATH, 'utf8');
const rows = parseCsv(csvText);
const header = rows.shift();
if (!header || header[0] !== '课次') throw new Error(`CSV 表头异常: ${header}`);

const entries = [];
const report = { totalRows: rows.length, byKind: {}, problems: [], lessonCounts: {} };

for (const row of rows) {
  const [lessonRaw, orderRaw, frRaw, posRaw, zhRaw] = row;
  const lesson = Number(lessonRaw);
  const order = Number(orderRaw);
  const key = `${lesson}:${order}`;

  if (!Number.isFinite(lesson) || !Number.isFinite(order)) {
    report.problems.push({ key, reason: '课次/序号不是数字', row });
    continue;
  }

  const pos = normalizeSpace(posRaw || '');
  const sense = normalizeSpace(zhRaw || '');
  const parsedFr = parseFrench(frRaw);
  const fr = parsedFr.text;

  if (SPLITS[key]) {
    for (const s of SPLITS[key]) {
      entries.push(makeEntry({
        lesson, order, idSuffix: s.suffix, kind: s.kind, lemma: s.lemma,
        posRaw: s.posRaw, sense: s.sense, gender: s.gender, article: s.article,
        feminine: s.feminine, plural: null, language: s.language, frRaw,
      }));
    }
    continue;
  }

  let kind = 'word';
  if (PROPER.has(fr)) kind = 'proper';
  else if (key === '5:25') kind = 'word';
  else if (!pos) kind = 'phrase';

  // jeu vidéo 在 CSV 中没有词性，但它是名词短语，按带冠词名词处理。
  const effectivePos = key === '5:25' ? 'n.m.' : pos;
  let lemma = fr;
  if (key === '5:25') lemma = 'jeu vidéo';

  // 性别 / 阴阳性
  let gender = null;
  let feminine = null;
  let article = null;
  let plural = parsedFr.pluralNote;

  if (kind === 'word') {
    if (effectivePos.startsWith('n.')) {
      if (effectivePos === 'n.m.pl.') gender = 'm';
      else if (effectivePos === 'n.f.pl.') gender = 'f';
      else if (effectivePos === 'n.m.') gender = 'm';
      else if (effectivePos === 'n.f.') gender = 'f';
      else gender = null; // n.
      if ((/^n\.[mf]\./.test(effectivePos) || effectivePos === 'n.') && fr.includes(',')) {
        // 阴阳两式（n. + "x, e"）→ 成对答案
        const adj = parseAdjective(fr);
        feminine = adj.feminine;
        gender = 'm';
        lemma = adj.lemma;
      }
    }
    if (effectivePos.startsWith('adj')) {
      const adj = parseAdjective(fr);
      if (adj.feminine) feminine = adj.feminine;
      lemma = adj.lemma;
      if (effectivePos === 'adj.inv.') feminine = null;
    }
  }

  // 没有逗号、但阳性形式有规则/不规则阴性的形容词与名词（如 premier → première）。
  if (kind === 'word' && (effectivePos.startsWith('adj') || effectivePos.startsWith('n.m.') || effectivePos === 'n.')) {
    if (!feminine && FEMININE[lemma]) feminine = FEMININE[lemma];
  }

  if (effectivePos === 'adj.inv.') feminine = null;

  if (!plural && kind === 'word' && (effectivePos.startsWith('n.') || effectivePos.startsWith('adj.'))) {
    plural = pluralOf(lemma);
  }

  // 冠词模式
  if (kind === 'word' && effectivePos.startsWith('n.')) {
    if (PLURAL_ONLY.has(lemma) || effectivePos.endsWith('.pl.')) article = 'les';
    else if (NO_ARTICLE.has(lemma)) article = 'none';
    else if (LANGUAGE_NOUN.has(lemma)) article = 'def';
    else if (EPICENE.has(lemma)) article = 'epicene';
    else if (feminine) article = 'pair';
    else if (startsWithVowel(lemma)) article = 'indef';
    else article = 'def';
  }

  entries.push(makeEntry({
    lesson, order, idSuffix: '', kind, lemma, posRaw: effectivePos, sense,
    gender, article, feminine, plural, frRaw,
    language: LANGUAGE_NOUN.has(lemma),
    reflexive: effectivePos === 'v.pr.',
  }));
}

function makeEntry({
  lesson, order, idSuffix, kind, lemma, posRaw, sense, gender, article,
  feminine, plural, frRaw, language = false, reflexive = false,
}) {
  const id = `w${lesson}-${order}${idSuffix}`;
  const posLabel = POS_LABELS[posRaw] || (kind === 'phrase' ? '短语 / 句型' : kind === 'proper' ? '专有名词' : '词');
  const entry = {
    id,
    lesson_id: lesson,
    order,
    lemma,
    kind,
    pos_raw: posRaw || '',
    pos_label: posLabel,
    sense_zh: sense,
    gender: gender || null,
    feminine_form: feminine || null,
    plural_form: plural || null,
    h_aspire: false,
    elision: false,
    reflexive,
    audio_url: null,
    grammar_tags: [],
    scaffold: false,
    source: 'canonical',
    proper: kind === 'proper',
    phrase: kind === 'phrase',
    language,
    article_mode: article || 'none',
    answer_display: '',
    accepted: [],
    note: NOTES[lemma] || '',
    expose: PHRASE_EXPOSED[lemma] || [],
    source_ref: frRaw,
  };

  if (kind === 'phrase' || kind === 'proper') {
    entry.answer_display = lemma;
    entry.accepted = [lemma, ...(ACCEPTED_EXTRA[lemma] || [])];
  } else if (posRaw.startsWith('v.')) {
    entry.answer_display = lemma;
    entry.accepted = [lemma];
    entry.grammar_tags = ['present'];
  } else if (posRaw.startsWith('adj.')) {
    if (feminine && feminine !== lemma) {
      entry.answer_display = `${lemma}, ${feminine}`;
      entry.accepted = [entry.answer_display];
    } else {
      entry.answer_display = lemma;
      entry.accepted = [lemma];
    }
    entry.grammar_tags = ['adjective_agreement', 'gender_number'];
  } else if (posRaw.startsWith('n.')) {
    buildNounAnswer(entry);
    entry.grammar_tags = ['articles', 'gender_number'];
  } else {
    entry.answer_display = lemma;
    entry.accepted = [lemma, ...(ACCEPTED_EXTRA[lemma] || [])];
    if (posRaw === 'pron.pers.' || posRaw === 'pron.interr.' || posRaw === 'pron.indéf.' || posRaw === 'art.déf.' || posRaw === 'art.') {
      entry.grammar_tags = ['closed_class'];
    }
  }

  if (kind === 'phrase') entry.grammar_tags = ['fixed_expression'];
  if (kind === 'proper') entry.grammar_tags = ['proper_noun'];
  if (language) entry.grammar_tags = [...entry.grammar_tags, 'languages'];

  // x-v5：主有形容词提供规范语境；名词缓存接受集合（定冠词/不定冠词、性数、省音）。
  if (posRaw.startsWith('adj.poss.')) {
    const seed = possessiveSeedFields(lemma);
    if (seed) Object.assign(entry, seed);
  }
  if (kind === 'word' && posRaw.startsWith('n.')) {
    entry.accepted_article_variants = nounAcceptedAnswers(entry);
  }

  entry.elision = entry.answer_display.startsWith("l'") || entry.answer_display.startsWith("d'");
  return entry;
}

function buildNounAnswer(entry) {
  const { lemma, gender, feminine_form: fem, article_mode: mode } = entry;
  const article = gender === 'f' ? 'la' : 'le';
  const indefinite = gender === 'f' ? 'une' : 'un';

  switch (mode) {
    case 'def': {
      const prefix = elide(lemma) ? "l'" : `${article} `;
      entry.answer_display = `${prefix}${lemma}`.replace(/l' /, "l'");
      break;
    }
    case 'indef':
      entry.answer_display = `${indefinite} ${lemma}`;
      break;
    case 'pair':
      entry.answer_display = `un ${lemma}, une ${fem}`;
      break;
    case 'epicene':
      entry.answer_display = `un/une ${lemma}`;
      entry.accepted = [`un ${lemma}`, `une ${lemma}`];
      break;
    case 'les':
      entry.answer_display = `les ${lemma}`;
      break;
    case 'none':
    default:
      entry.answer_display = lemma;
      break;
  }
  if (!entry.accepted.length) entry.accepted = [entry.answer_display];
  if (mode === 'epicene') entry.accepted.push(`un/une ${lemma}`);
}

// 修正定冠词省音后的空格问题
for (const e of entries) {
  if (e.article_mode === 'def' && e.answer_display.startsWith("l' ")) {
    e.answer_display = e.answer_display.replace(/^l' /, "l'");
  }
  if (e.answer_display.includes(' ,')) e.answer_display = e.answer_display.replace(/ ,/g, ',');
  e.accepted = [...new Set(e.accepted.map((a) => normalizeSpace(a)))];
}

// 统计与校验
for (const e of entries) {
  report.byKind[e.kind] = (report.byKind[e.kind] || 0) + 1;
  report.lessonCounts[e.lesson_id] = (report.lessonCounts[e.lesson_id] || 0) + 1;
  if (!e.sense_zh) report.problems.push({ id: e.id, reason: '缺中文释义' });
  if (!e.answer_display) report.problems.push({ id: e.id, reason: '缺答案' });
  if (e.pos_raw.startsWith('adj.poss.') && !e.possessive_form) {
    report.problems.push({ id: e.id, reason: '主有形容词缺语境字段（需管理员补全）' });
  }
  if (e.kind === 'word' && /^n\./.test(e.pos_raw) && e.article_mode !== 'none' && !e.accepted_article_variants?.length) {
    report.problems.push({ id: e.id, reason: '名词接受集合为空' });
  }
  if (e.kind === 'word' && /^n\./.test(e.pos_raw) && !['def', 'indef', 'pair', 'epicene', 'les', 'none'].includes(e.article_mode)) {
    report.problems.push({ id: e.id, reason: `未知冠词模式 ${e.article_mode}` });
  }
}

entries.sort((a, b) => (a.lesson_id - b.lesson_id) || (a.order - b.order) || a.id.localeCompare(b.id));

await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
await fs.writeFile(OUT_PATH, `${JSON.stringify(entries, null, 2)}\n`, 'utf8');
await fs.writeFile(REPORT_PATH, `${JSON.stringify({ ...report, generatedAt: new Date().toISOString() }, null, 2)}\n`, 'utf8');

console.log(`已生成 ${entries.length} 个词条 → ${path.relative(PROJECT_ROOT, OUT_PATH)}`);
console.log('按类型:', report.byKind);
console.log('按课次:', report.lessonCounts);
if (report.problems.length) {
  console.log('需要人工确认的问题:');
  for (const p of report.problems) console.log(' -', p.id, p.reason);
} else {
  console.log('结构校验通过。');
}
