/**
 * M2 · 新题型 5：`contrast_pair`（最小对比辨析题，离线零 LLM，100% 确定性）。
 * 覆盖 4 大高频错因类别：
 *  1. gender：阴阳性最小对（如 -e 结尾阳性 vs 阴性名词，un/une 或 le/la）
 *  2. elision：省音 / 嘘音 h / 阴性元音主有最小对（le/la/l', ce/cet/cette, mon/ma）
 *  3. accent：重音与同形异音最小对（où/ou, sur/sûr, à/a, la/là，以及重音实词选项对比）
 *  4. preposition：介词最小对（à/en, au/à la/aux, du/de la/de l', en/dans, pour/par, chez/à, de/d'）
 */
import { comparisonKey, nfc, stripAccents } from './text.mjs';
import { shuffle } from './utils.mjs';
import { elidesNoun, isLanguageEntry, isNounAnswerEntry } from './nouns.mjs';
import { canonicalWordSpeech } from './french-speech.mjs';
import { redactGenderFromPosLabel } from './morphology-questions.mjs';

const ACCENT_MINIMAL_PAIRS = [
  {
    id: 'ou',
    keys: ['ou', 'où'],
    prompt: '对比辨析 · 重音区分词义',
    options: ['ou', 'où'],
    slots: [
      { sentence: 'Tu vas ___ ce soir ?', zh: '你今晚去哪里？', answer: 'où' },
      { sentence: 'Tu veux du thé ___ du café ?', zh: '你要茶还是咖啡？', answer: 'ou' },
    ],
    explanation: 'où（带尖音符）表示“哪里”；ou（无重音）表示“或者”。',
  },
  {
    id: 'a',
    keys: ['a', 'à'],
    prompt: '对比辨析 · 重音区分词性',
    options: ['a', 'à'],
    slots: [
      { sentence: 'Il va ___ Paris demain.', zh: '他明天去巴黎。', answer: 'à' },
      { sentence: 'Elle ___ un grand appartement.', zh: '她有一套大公寓。', answer: 'a' },
    ],
    explanation: 'à（带重音）是介词“在/去”；a（无重音）是动词 avoir 的第三人称单数现在时。',
  },
  {
    id: 'sur',
    keys: ['sur', 'sûr'],
    prompt: '对比辨析 · 长音符区分词义',
    options: ['sur', 'sûr'],
    slots: [
      { sentence: 'Le livre est ___ la table.', zh: '书在桌子上。', answer: 'sur' },
      { sentence: 'Tu es ___ de ton adresse ?', zh: '你确定你的地址吗？', answer: 'sûr' },
    ],
    explanation: 'sûr（带长音符 û）表示“确定的”；sur（无重音）表示“在……上/关于”。',
  },
  {
    id: 'la',
    keys: ['la', 'là'],
    prompt: '对比辨析 · 重音区分词义',
    options: ['la', 'là'],
    slots: [
      { sentence: 'Voici ___ maison de Paul.', zh: '这是保罗的房子。', answer: 'la' },
      { sentence: 'Mon ami habite ___ .', zh: '我的朋友住在那里。', answer: 'là' },
    ],
    explanation: 'là（带重音）表示地点“那里”；la（无重音）是阴性单数定冠词。',
  },
  {
    id: 'mais',
    keys: ['mais', 'maïs'],
    prompt: '对比辨析 · 分音符区分词义',
    options: ['mais', 'maïs'],
    slots: [
      { sentence: 'J’aime le pain, ___ je préfère le riz.', zh: '我喜欢面包，但我更喜欢米饭。', answer: 'mais' },
      { sentence: 'On mange du ___ avec la salade.', zh: '我们吃玉米配沙拉。', answer: 'maïs' },
    ],
    explanation: 'maïs（带分音符 ï）读两音节，意为“玉米”；mais 意为“但是”。',
  },
];

export const PREPOSITION_CONTRAST_PAIRS = [
  {
    id: 'prep-a-en-geo',
    focus: ['à', 'en'],
    options: ['à', 'en'],
    slots: [
      { sentence: 'J’habite ___ Paris depuis deux ans.', zh: '我住在巴黎两年了。', answer: 'à' },
      { sentence: 'Ils voyagent ___ France en été.', zh: '他们夏天去法国旅行。', answer: 'en' },
    ],
    explanation: '城市名（无冠词）前用 à；阴性或元音开头国家名前用 en。',
  },
  {
    id: 'prep-au-ala',
    focus: ['à', 'au', 'à la'],
    options: ['au', 'à la', "à l'"],
    slots: [
      { sentence: 'Le soir, nous allons ___ cinéma.', zh: '晚上我们去电影院。', answer: 'au' },
      { sentence: 'Elle travaille ___ bibliothèque.', zh: '她在图书馆学习/工作。', answer: 'à la' },
    ],
    explanation: 'à + le 缩合为 au（阳性）；阴性名词前用 à la（不缩合）。',
  },
  {
    id: 'prep-du-dela',
    focus: ['de', 'du', 'de la'],
    options: ['du', 'de la', 'des'],
    slots: [
      { sentence: 'Le matin, je bois ___ café.', zh: '早上我喝咖啡。', answer: 'du' },
      { sentence: 'Il prend ___ confiture sur son pain.', zh: '他在面包上抹果酱。', answer: 'de la' },
    ],
    explanation: '阳性不可数用 du（de + le）；阴性不可数用 de la。',
  },
  {
    id: 'prep-en-dans',
    focus: ['en', 'dans'],
    options: ['en', 'dans'],
    slots: [
      { sentence: 'Nous allons au bureau ___ métro.', zh: '我们乘地铁去办公室。', answer: 'en' },
      { sentence: 'Les clés sont ___ mon sac.', zh: '钥匙在我的包里。', answer: 'dans' },
    ],
    explanation: 'en + 交通工具不加冠词（en métro）；dans 后通常带限定词表具体空间内部（dans mon sac）。',
  },
  {
    id: 'prep-de-elision',
    focus: ['de', "d'", "de l'"],
    options: ['de', "d'", 'du'],
    slots: [
      { sentence: 'Je prends une tasse ___ thé.', zh: '我喝一杯茶。', answer: 'de' },
      { sentence: 'Je bois un verre ___ eau fraîche.', zh: '我喝一杯凉水。', answer: "d'" },
    ],
    explanation: '表示数量后接 de；遇到元音或哑音 h 开头名词（eau）时 de 必须省音为 d’。',
  },
  {
    id: 'prep-pour-par',
    focus: ['pour', 'par'],
    options: ['pour', 'par'],
    slots: [
      { sentence: 'Ce cadeau est ___ ma mère.', zh: '这份礼物是给我妈妈的。', answer: 'pour' },
      { sentence: 'Nous passons ___ le parc ce matin.', zh: '我们今天早上穿过公园。', answer: 'par' },
    ],
    explanation: 'pour 表示对象/目的（“为了/给……”）；par 表示经过路径或方式（“经过/通过”）。',
  },
  {
    id: 'prep-chez-a',
    focus: ['chez', 'à'],
    options: ['chez', 'à'],
    slots: [
      { sentence: 'Ce soir, je dîne ___ mes amis.', zh: '今晚我在朋友家吃晚饭。', answer: 'chez' },
      { sentence: 'Elle arrive ___ l’école à huit heures.', zh: '她八点到达学校。', answer: 'à' },
    ],
    explanation: 'chez 后接人或职业（“在某人家里/店里”）；à 后接地点名词（à l’école）。',
  },
  {
    id: 'prep-au-aux',
    focus: ['au', 'aux', 'à'],
    options: ['au', 'aux', 'à la'],
    slots: [
      { sentence: 'Il va ___ restaurant avec son frère.', zh: '他和哥哥去餐厅。', answer: 'au' },
      { sentence: 'Elle téléphone souvent ___ amis de sa classe.', zh: '她经常给班上的朋友们打电话。', answer: 'aux' },
    ],
    explanation: 'à + le 缩合为 au（单数）；à + les 缩合为 aux（复数）。',
  },
];

const ACCENT_CONFUSION_SWAPS = [
  ['é', 'è'], ['è', 'é'], ['ê', 'é'], ['é', 'e'], ['è', 'e'], ['ê', 'e'],
  ['à', 'a'], ['â', 'a'], ['î', 'i'], ['ô', 'o'], ['ù', 'u'], ['û', 'u'], ['ç', 'c'], ['ï', 'i'],
];

const POSSESSIVE_CONTRAST_SLOTS = [
  { ownerZh: '我的', m: 'mon', f: 'ma', options: ['mon', 'ma'] },
  { ownerZh: '你的', m: 'ton', f: 'ta', options: ['ton', 'ta'] },
  { ownerZh: '他的 / 她的', m: 'son', f: 'sa', options: ['son', 'sa'] },
];

function isContrastableNoun(word) {
  if (!word || !isNounAnswerEntry(word)) return false;
  if (!['m', 'f'].includes(String(word.gender || ''))) return false;
  if (String(word.article_mode || '') === 'les') return false;
  if (isLanguageEntry(word)) return false;
  return Boolean(String(word.lemma || '').trim());
}

function isHUnknown(word) {
  const lemma = String(word?.lemma || '').trim();
  return /^[hH]/.test(lemma) && (!word.h_aspire_state || word.h_aspire_state === 'unknown');
}

function isHAspire(word) {
  return word?.h_aspire_state === 'true' || Boolean(word?.h_aspire);
}

function wordElides(word) {
  return elidesNoun(String(word?.lemma || '').trim(), isHAspire(word));
}

function slotAudioOf(word) {
  const speech = canonicalWordSpeech(word);
  return speech.text ? { text: speech.text, h_aspire: speech.h_aspire } : undefined;
}

function pickPartner(candidates, target, rng) {
  if (!candidates.length) return null;
  const targetLen = String(target?.lemma || '').length;
  const ranked = [...candidates].sort((a, b) => {
    const score = (w) => {
      let s = 0;
      // 优先挑选“表面结尾容易误判性别”的陷阱词（阳性 -e 或阴性非 -e）
      if (w.gender === 'm' && /e$/i.test(w.lemma)) s += 4;
      if (w.gender === 'f' && !/e$/i.test(w.lemma)) s += 4;
      if (Math.abs(String(w.lemma || '').length - targetLen) <= 3) s += 1;
      return s;
    };
    return score(b) - score(a);
  });
  const topPool = ranked.slice(0, Math.min(6, ranked.length));
  return topPool[Math.floor(rng() * topPool.length)];
}

function buildGenderContrastPair(word, knownWords, rng) {
  if (!isContrastableNoun(word)) return null;
  const oppGender = word.gender === 'm' ? 'f' : 'm';
  const pool = (knownWords || []).filter((w) => (
    w && w.id !== word.id && isContrastableNoun(w) && w.gender === oppGender
    && comparisonKey(w.lemma) !== comparisonKey(word.lemma)
  ));
  const partner = pickPartner(pool, word, rng);
  if (!partner) return null;

  const eitherElides = wordElides(word) || wordElides(partner);
  const eitherHUnknown = isHUnknown(word) || isHUnknown(partner);
  const useDef = !eitherElides && !eitherHUnknown && rng() < 0.5;
  const mArt = useDef ? 'le' : 'un';
  const fArt = useDef ? 'la' : 'une';
  const options = [mArt, fArt];

  const wordAns = word.gender === 'm' ? mArt : fArt;
  const partnerAns = partner.gender === 'm' ? mArt : fArt;
  const rawSlots = [
    {
      word,
      sentence: `___ ${word.lemma}`,
      zh: word.sense_zh,
      answer: wordAns,
      options: shuffle(options, rng),
      audio: slotAudioOf(word),
    },
    {
      word: partner,
      sentence: `___ ${partner.lemma}`,
      zh: partner.sense_zh,
      answer: partnerAns,
      options: shuffle(options, rng),
      audio: slotAudioOf(partner),
    },
  ];
  const ordered = rng() < 0.5 ? rawSlots : [rawSlots[1], rawSlots[0]];
  const slots = ordered.map((s, idx) => ({
    id: idx === 0 ? 'a' : 'b',
    sentence: s.sentence,
    zh: s.zh,
    options: s.options,
    word_id: s.word.id,
    audio: s.audio,
  }));
  const keySlots = ordered.map((s, idx) => ({
    id: idx === 0 ? 'a' : 'b',
    expected: s.answer,
    accepted: [s.answer],
  }));

  const mWord = word.gender === 'm' ? word : partner;
  const fWord = word.gender === 'f' ? word : partner;
  const explanation = `${mArt} ${mWord.lemma} 为阳性（m.）${/e$/i.test(mWord.lemma) ? '（注意以 -e 结尾仍为阳性）' : ''}；${fArt} ${fWord.lemma} 为阴性（f.）。`;

  return {
    payload: {
      type: 'contrast_pair',
      layer: 2,
      category: 'gender',
      prompt: '对比辨析 · 阴阳性冠词',
      hint: '对比两个名词的性别，为每空选出正确冠词',
      pos_label: redactGenderFromPosLabel(word.pos_label) || '名词',
      slots,
    },
    key: {
      type: 'contrast_pair',
      category: 'gender',
      word_id: word.id,
      entry: word,
      contrast_id: `contrast:gender:${word.id}:${partner.id}`,
      slots: keySlots,
      expected_display: `${ordered[0].answer} ${ordered[0].word.lemma}  vs  ${ordered[1].answer} ${ordered[1].word.lemma}`,
      explanation,
    },
  };
}

function buildElisionContrastPair(word, knownWords, rng) {
  if (!isContrastableNoun(word) || isHUnknown(word)) return null;
  const all = (knownWords || []).filter((w) => (
    w && w.id !== word.id && isContrastableNoun(w) && !isHUnknown(w)
    && comparisonKey(w.lemma) !== comparisonKey(word.lemma)
  ));

  const targetElides = wordElides(word);
  const targetHAspire = isHAspire(word);

  // 情况 1：嘘音 h vs 哑音 h / 元音词（考定冠词 le/la vs l'）
  if (targetHAspire || (word.gender === 'm' && targetElides && all.some(isHAspire))) {
    const partnerPool = targetHAspire
      ? all.filter((w) => wordElides(w))
      : all.filter((w) => isHAspire(w) && w.gender === 'm');
    const partner = partnerPool[Math.floor(rng() * partnerPool.length)] || null;
    if (partner) {
      const ansFor = (w) => (wordElides(w) ? "l'" : (w.gender === 'f' ? 'la' : 'le'));
      const opts = [...new Set([ansFor(word), ansFor(partner), word.gender === 'f' || partner.gender === 'f' ? 'la' : 'le', "l'"])].slice(0, 3);
      const raw = [
        { word, answer: ansFor(word), sentence: `___ ${word.lemma}`, zh: word.sense_zh, audio: slotAudioOf(word) },
        { word: partner, answer: ansFor(partner), sentence: `___ ${partner.lemma}`, zh: partner.sense_zh, audio: slotAudioOf(partner) },
      ];
      const ordered = rng() < 0.5 ? raw : [raw[1], raw[0]];
      const slots = ordered.map((s, idx) => ({
        id: idx === 0 ? 'a' : 'b', sentence: s.sentence, zh: s.zh, options: shuffle(opts, rng), word_id: s.word.id, audio: s.audio,
      }));
      const hAspWord = targetHAspire ? word : partner;
      const elideWord = targetHAspire ? partner : word;
      return {
        payload: {
          type: 'contrast_pair',
          layer: 2,
          category: 'elision',
          prompt: '对比辨析 · 嘘音 h 与省音规则',
          hint: '注意嘘音 h（h aspiré）不省音，元音/哑音 h 需省音为 l’',
          pos_label: redactGenderFromPosLabel(word.pos_label) || '名词',
          slots,
        },
        key: {
          type: 'contrast_pair',
          category: 'elision',
          word_id: word.id,
          entry: word,
          contrast_id: `contrast:elision:${word.id}:${partner.id}`,
          slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
          expected_display: `${ordered[0].answer === "l'" ? "l'" : `${ordered[0].answer} `}${ordered[0].word.lemma}  vs  ${ordered[1].answer === "l'" ? "l'" : `${ordered[1].answer} `}${ordered[1].word.lemma}`,
          explanation: `${hAspWord.lemma} 为嘘音 h，不省音（用 ${ansFor(hAspWord)}）；${elideWord.lemma} 需省音为 l’。`,
        },
      };
    }
  }

  // 情况 2：阴性元音/哑音 h（mon/ton/son）vs 阴性辅音开头（ma/ta/sa）
  if (word.gender === 'f') {
    const partnerPool = targetElides
      ? all.filter((w) => w.gender === 'f' && !wordElides(w))
      : all.filter((w) => w.gender === 'f' && wordElides(w));
    const partner = partnerPool[Math.floor(rng() * partnerPool.length)] || null;
    if (partner) {
      const poss = POSSESSIVE_CONTRAST_SLOTS[Math.floor(rng() * POSSESSIVE_CONTRAST_SLOTS.length)];
      const ansFor = (w) => (wordElides(w) ? poss.m : poss.f);
      const raw = [
        { word, answer: ansFor(word), sentence: `___ ${word.lemma}`, zh: `${poss.ownerZh}「${word.sense_zh}」`, audio: slotAudioOf(word) },
        { word: partner, answer: ansFor(partner), sentence: `___ ${partner.lemma}`, zh: `${poss.ownerZh}「${partner.sense_zh}」`, audio: slotAudioOf(partner) },
      ];
      const ordered = rng() < 0.5 ? raw : [raw[1], raw[0]];
      const elideWord = targetElides ? word : partner;
      const consWord = targetElides ? partner : word;
      return {
        payload: {
          type: 'contrast_pair',
          layer: 2,
          category: 'elision',
          prompt: '对比辨析 · 阴性元音前主有形容词',
          hint: '同为阴性名词，以元音或哑音 h 开头时主有形容词改用阳性单数形式',
          pos_label: redactGenderFromPosLabel(word.pos_label) || '名词',
          slots: ordered.map((s, idx) => ({
            id: idx === 0 ? 'a' : 'b', sentence: s.sentence, zh: s.zh, options: shuffle(poss.options, rng), word_id: s.word.id, audio: s.audio,
          })),
        },
        key: {
          type: 'contrast_pair',
          category: 'elision',
          word_id: word.id,
          entry: word,
          contrast_id: `contrast:elision-poss:${word.id}:${partner.id}`,
          slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
          expected_display: `${ordered[0].answer} ${ordered[0].word.lemma}  vs  ${ordered[1].answer} ${ordered[1].word.lemma}`,
          explanation: `${elideWord.lemma} 虽是阴性但以元音/哑音 h 开头，故用 ${poss.m}；${consWord.lemma} 为辅音开头，正常用 ${poss.f}。`,
        },
      };
    }
  }

  // 情况 3：阳性元音/哑音 h（cet）vs 阳性辅音（ce）
  if (word.gender === 'm') {
    const partnerPool = targetElides
      ? all.filter((w) => w.gender === 'm' && !wordElides(w))
      : all.filter((w) => w.gender === 'm' && wordElides(w));
    const partner = partnerPool[Math.floor(rng() * partnerPool.length)] || null;
    if (partner) {
      const ansFor = (w) => (wordElides(w) ? 'cet' : 'ce');
      const raw = [
        { word, answer: ansFor(word), sentence: `___ ${word.lemma}`, zh: `这/那个「${word.sense_zh}」`, audio: slotAudioOf(word) },
        { word: partner, answer: ansFor(partner), sentence: `___ ${partner.lemma}`, zh: `这/那个「${partner.sense_zh}」`, audio: slotAudioOf(partner) },
      ];
      const ordered = rng() < 0.5 ? raw : [raw[1], raw[0]];
      const elideWord = targetElides ? word : partner;
      const consWord = targetElides ? partner : word;
      return {
        payload: {
          type: 'contrast_pair',
          layer: 2,
          category: 'elision',
          prompt: '对比辨析 · 指示形容词 ce / cet',
          hint: '阳性单数名词在元音或哑音 h 前用 cet，辅音（含嘘音 h）前用 ce',
          pos_label: redactGenderFromPosLabel(word.pos_label) || '名词',
          slots: ordered.map((s, idx) => ({
            id: idx === 0 ? 'a' : 'b', sentence: s.sentence, zh: s.zh, options: shuffle(['ce', 'cet'], rng), word_id: s.word.id, audio: s.audio,
          })),
        },
        key: {
          type: 'contrast_pair',
          category: 'elision',
          word_id: word.id,
          entry: word,
          contrast_id: `contrast:elision-demo:${word.id}:${partner.id}`,
          slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
          expected_display: `${ordered[0].answer} ${ordered[0].word.lemma}  vs  ${ordered[1].answer} ${ordered[1].word.lemma}`,
          explanation: `${elideWord.lemma} 为阳性且以元音/哑音 h 开头用 cet；${consWord.lemma} 用 ce。`,
        },
      };
    }
  }

  return null;
}

function accentVariantsForWord(lemma) {
  const base = nfc(String(lemma || '').trim());
  if (!base || stripAccents(base) === base) return [];
  const variants = new Set();
  const stripped = stripAccents(base);
  if (stripped !== base) variants.add(stripped);
  for (const [from, to] of ACCENT_CONFUSION_SWAPS) {
    const idx = base.indexOf(from);
    if (idx >= 0) {
      const alt = `${base.slice(0, idx)}${to}${base.slice(idx + from.length)}`;
      if (alt !== base) variants.add(alt);
    }
    if (variants.size >= 3) break;
  }
  return [...variants].slice(0, 2);
}

function buildAccentContrastPair(word, knownWords, rng) {
  const lemmaKey = comparisonKey(word?.lemma || '');
  const matchedPair = ACCENT_MINIMAL_PAIRS.find((p) => p.keys.some((k) => comparisonKey(k) === lemmaKey));
  if (matchedPair) {
    const ordered = rng() < 0.5 ? matchedPair.slots : [matchedPair.slots[1], matchedPair.slots[0]];
    return {
      payload: {
        type: 'contrast_pair',
        layer: 2,
        category: 'accent',
        prompt: matchedPair.prompt,
        hint: '注意重音符号改变词义与词性，分别选出每句的正确形式',
        pos_label: word ? redactGenderFromPosLabel(word.pos_label) : '词汇辨析',
        slots: ordered.map((s, idx) => ({
          id: idx === 0 ? 'a' : 'b',
          sentence: s.sentence,
          zh: s.zh,
          options: shuffle(matchedPair.options, rng),
          word_id: word?.id || null,
        })),
      },
      key: {
        type: 'contrast_pair',
        category: 'accent',
        word_id: word?.id || null,
        entry: word || null,
        contrast_id: `contrast:accent:${matchedPair.id}`,
        slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
        expected_display: `${ordered[0].answer}  vs  ${ordered[1].answer}`,
        explanation: matchedPair.explanation,
      },
    };
  }

  // 若词条本身带有重音且可生成重音干扰变体，找另一个带重音词组双空辨析
  const selfVariants = accentVariantsForWord(word?.lemma);
  if (word && selfVariants.length) {
    const peerPool = (knownWords || []).filter((w) => (
      w && w.id !== word.id && w.lemma && !w.lemma.includes(' ')
      && stripAccents(w.lemma) !== w.lemma && accentVariantsForWord(w.lemma).length > 0
    ));
    const peer = peerPool.length ? peerPool[Math.floor(rng() * peerPool.length)] : null;
    if (peer) {
      const peerVariants = accentVariantsForWord(peer.lemma);
      const raw = [
        { word, answer: word.lemma, sentence: `___ (${word.sense_zh})`, zh: word.sense_zh, options: shuffle([word.lemma, ...selfVariants], rng), audio: slotAudioOf(word) },
        { word: peer, answer: peer.lemma, sentence: `___ (${peer.sense_zh})`, zh: peer.sense_zh, options: shuffle([peer.lemma, ...peerVariants], rng), audio: slotAudioOf(peer) },
      ];
      const ordered = rng() < 0.5 ? raw : [raw[1], raw[0]];
      return {
        payload: {
          type: 'contrast_pair',
          layer: 2,
          category: 'accent',
          prompt: '对比辨析 · 法语重音拼写',
          hint: '选出两词重音方向与位置完全正确的拼写形式',
          pos_label: redactGenderFromPosLabel(word.pos_label) || '词汇',
          slots: ordered.map((s, idx) => ({
            id: idx === 0 ? 'a' : 'b', sentence: s.sentence, zh: s.zh, options: s.options, word_id: s.word.id, audio: s.audio,
          })),
        },
        key: {
          type: 'contrast_pair',
          category: 'accent',
          word_id: word.id,
          entry: word,
          contrast_id: `contrast:accent-spell:${word.id}:${peer.id}`,
          slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
          expected_display: `${ordered[0].answer}  vs  ${ordered[1].answer}`,
          explanation: `正确重音拼写：${ordered[0].answer}（${ordered[0].zh}）与 ${ordered[1].answer}（${ordered[1].zh}）。`,
        },
      };
    }
  }

  // 兜底：若没有带重音拼写变体，则选一组内置经典最小对（不影响主词关联若词条本身就是重音题）
  return null;
}

export function buildPrepositionContrastPair({ focusPreposition = null, rng = Math.random } = {}) {
  const focusKey = comparisonKey(focusPreposition || '');
  const matched = focusKey
    ? PREPOSITION_CONTRAST_PAIRS.filter((p) => p.focus.some((f) => comparisonKey(f) === focusKey))
    : [];
  const pool = matched.length ? matched : PREPOSITION_CONTRAST_PAIRS;
  const picked = pool[Math.floor(rng() * pool.length)];
  const ordered = rng() < 0.5 ? picked.slots : [picked.slots[1], picked.slots[0]];
  return {
    payload: {
      type: 'contrast_pair',
      layer: 2,
      category: 'preposition',
      prompt: '对比辨析 · 介词搭配与缩合',
      hint: '对比两句语境，分别选出唯一正确的介词或缩合形式',
      pos_label: '介词辨析',
      slots: ordered.map((s, idx) => ({
        id: idx === 0 ? 'a' : 'b',
        sentence: s.sentence,
        zh: s.zh,
        options: shuffle(picked.options, rng),
        word_id: null,
      })),
    },
    key: {
      type: 'contrast_pair',
      category: 'preposition',
      word_id: null,
      entry: null,
      contrast_id: `contrast:preposition:${picked.id}`,
      slots: ordered.map((s, idx) => ({ id: idx === 0 ? 'a' : 'b', expected: s.answer, accepted: [s.answer] })),
      expected_display: `${ordered[0].answer}  vs  ${ordered[1].answer}`,
      explanation: picked.explanation,
    },
  };
}

export function canContrastPair(word, { knownWords = [], errorCategory = null } = {}) {
  if (!word) return errorCategory === 'preposition';
  const cat = errorCategory || null;
  if (cat === 'preposition') return true;
  if (cat === 'elision') return Boolean(buildElisionContrastPair(word, knownWords, () => 0.25));
  if (cat === 'accent') return Boolean(buildAccentContrastPair(word, knownWords, () => 0.25));
  if (cat === 'gender') return Boolean(buildGenderContrastPair(word, knownWords, () => 0.25));
  return Boolean(
    buildElisionContrastPair(word, knownWords, () => 0.25)
    || buildGenderContrastPair(word, knownWords, () => 0.25)
    || buildAccentContrastPair(word, knownWords, () => 0.25),
  );
}

export function buildContrastPair({
  word = null,
  knownWords = [],
  errorCategory = null,
  prepositionFocus = null,
  rng = Math.random,
} = {}) {
  if (errorCategory === 'preposition' || !word) {
    return buildPrepositionContrastPair({ focusPreposition: prepositionFocus, rng });
  }
  const order = errorCategory === 'elision'
    ? ['elision', 'gender', 'accent']
    : errorCategory === 'accent'
      ? ['accent', 'gender', 'elision']
      : errorCategory === 'gender'
        ? ['gender', 'elision', 'accent']
        : ['elision', 'gender', 'accent'];

  for (const cat of order) {
    const built = cat === 'elision'
      ? buildElisionContrastPair(word, knownWords, rng)
      : cat === 'gender'
        ? buildGenderContrastPair(word, knownWords, rng)
        : buildAccentContrastPair(word, knownWords, rng);
    if (built) return built;
  }
  return null;
}

export function gradeContrastPairQuestion(key, rawAnswer) {
  const slots = key?.slots || [];
  let answerMap = {};
  if (Array.isArray(rawAnswer)) {
    answerMap = { a: rawAnswer[0] || '', b: rawAnswer[1] || '' };
  } else if (rawAnswer && typeof rawAnswer === 'object') {
    answerMap = { a: rawAnswer.a ?? '', b: rawAnswer.b ?? '' };
  }

  const slotResults = slots.map((slot) => {
    const actual = String(answerMap[slot.id] || '').trim();
    const actualKey = comparisonKey(actual);
    const accepted = (slot.accepted || [slot.expected]).map((v) => comparisonKey(v));
    const ok = Boolean(actualKey) && accepted.includes(actualKey);
    return {
      id: slot.id,
      correct: ok,
      actual,
      expected: slot.expected,
    };
  });

  const allCorrect = slotResults.length > 0 && slotResults.every((r) => r.correct);
  return {
    correct: allCorrect,
    feedback_type: allCorrect ? 'correct' : (key.category || 'wrong'),
    message: key.explanation || '',
    expected: key.expected_display || slots.map((s) => s.expected).join('  vs  '),
    slot_results: slotResults,
    warning: null,
  };
}
