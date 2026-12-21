/**
 * M3-B：动词离线语境例句与规则分类引擎。
 * 100% 离线确定性模板（零 LLM 依赖），严格通过 content.checkFrench() 词表校验；
 * 主句框若含未学词汇，自动降级至纯封闭类脚手架（scaffold.json）精准句框或 null。
 */
import { normalizeKey, tokenizeFrench } from './text.mjs';

const STEM_CHANGING_GROUP1 = /[eé](?:[bcdfghjklmnpqrstvwxz]|ch|ph|th|[bcdfgptv][lr])er$/;

const SUBJECT_PRONOUN = {
  je: 'je',
  tu: 'tu',
  il: 'il',
  nous: 'nous',
  vous: 'vous',
  ils: 'ils',
};

const SUBJECT_ZH = {
  je: '我',
  tu: '你',
  il: '他',
  nous: '我们',
  vous: '您/你们',
  ils: '他们',
};

/**
 * 判断是否属于“规则无音变/拼写不变的第一组 -er 动词”。
 * 排除自反动词与含 -ger / -cer / -yer / -eler / -eter / -e_er / -é_er 拼写或词干变化的动词。
 */
export function isRegularFirstGroupSimple(verb) {
  if (!verb || String(verb.verb_group) !== '1' || Number(verb.reflexive) === 1) return false;
  const lemma = String(verb.lemma || '').trim().toLowerCase();
  if (!lemma.endsWith('er') || lemma === 'aller') return false;
  if (/(ger|cer|yer|eler|eter)$/.test(lemma)) return false;
  if (STEM_CHANGING_GROUP1.test(lemma)) return false;
  return true;
}

/**
 * A1 级离线固定句框表（按动词原形索引）。
 * primary 为高自然度语境句（需通过当前词表 checkFrench），
 * scaffold 为仅使用 scaffold.json 封闭词表的兜底句（带精确中文翻译）。
 */
const VERB_FRAMES = {
  // L1
  aller: { tailFr: 'chez nous.', zhAction: '去我们家', fbFr: 'chez nous.', fbZh: '去我们家' },
  haïr: { tailFr: 'ça.', zhAction: '讨厌这个', fbFr: 'ça.', fbZh: '讨厌这个' },
  "s'appeler": { tailFr: 'comme ça.', zhAction: '叫这个名字', fbFr: 'comme ça.', fbZh: '叫这个名字' },
  // L2
  adorer: { tailFr: 'le français.', zhAction: '非常喜欢法语', fbFr: 'ça.', fbZh: '非常喜欢这个' },
  aimer: { tailFr: 'le français.', zhAction: '喜欢法语', fbFr: 'ça.', fbZh: '喜欢这个' },
  être: { tailFr: 'chez nous.', zhAction: '在我们家', fbFr: 'avec vous.', fbZh: '和您在一起' },
  parler: { tailFr: 'français avec vous.', zhAction: '和您说法语', fbFr: 'avec vous.', fbZh: '和您交谈' },
  // L3
  avoir: { tailFr: 'un livre.', zhAction: '有一本书', fbFr: 'tout ça.', fbZh: '拥有这一切' },
  faire: { tailFr: 'tout ça.', zhAction: '做这一切', fbFr: 'ça pour vous.', fbZh: '为您做这件事' },
  habiter: { tailFr: 'chez nous.', zhAction: '住在我们家', fbFr: 'chez nous.', fbZh: '住在我们这儿' },
  rencontrer: { tailFr: 'nos amis.', zhAction: '遇见我们的朋友', fbFr: 'quelques personnes.', fbZh: '遇见几个人' },
  "s'habiller": { tailFr: 'pour sortir.', zhAction: '穿好衣服出门', fbFr: 'chez nous.', fbZh: '在我们这儿穿衣打扮' },
  'se lever': { tailFr: 'avant vous.', zhAction: '比您起得早', fbFr: 'avant vous.', fbZh: '比您起得早' },
  // L4
  apprendre: { tailFr: 'le français.', zhAction: '学习法语', fbFr: 'tout ça.', fbZh: '学习这一切' },
  chercher: { tailFr: 'mon sac.', zhAction: '找我的包', fbFr: 'quelque chose.', fbZh: '找东西' },
  connaître: { tailFr: 'tout le monde.', zhAction: '认识所有人', fbFr: 'ça.', fbZh: '了解这件事' },
  présenter: { tailFr: 'mon ami.', zhAction: '介绍我的朋友', fbFr: 'tout ça.', fbZh: '介绍这一切' },
  'se présenter': { tailFr: 'en français.', zhAction: '用法语作自我介绍', fbFr: 'à vous.', fbZh: '向您做自我介绍' },
  vouloir: { tailFr: 'un café.', zhAction: '想要一杯咖啡', fbFr: 'ça.', fbZh: '想要这个' },
  voyager: { tailFr: 'avec nous.', zhAction: '和我们一起旅行', fbFr: 'avec nous.', fbZh: '和我们一起旅行' },
  // L5
  concerner: { tailFr: 'tout le monde.', zhAction: '涉及所有人', fbFr: 'tout ça.', fbZh: '涉及这一切' },
  dormir: { tailFr: 'chez nous.', zhAction: '在我们这儿睡觉', fbFr: 'chez nous.', fbZh: '在我们这儿睡觉' },
  jouer: { tailFr: 'avec nous.', zhAction: '和我们一起玩', fbFr: 'avec nous.', fbZh: '和我们一起玩' },
  lire: { tailFr: 'ce livre.', zhAction: '读这本书', fbFr: 'tout ça.', fbZh: '读完这些' },
  pratiquer: { tailFr: 'le français.', zhAction: '练习法语', fbFr: 'avec vous.', fbZh: '和您一起练习' },
  proposer: { tailFr: 'une idée.', zhAction: '提出一个主意', fbFr: 'ça pour nous.', fbZh: '为我们提议这个' },
  'se tutoyer': { tailFr: 'entre nous.', zhAction: '彼此用 tu 称呼', fbFr: 'entre nous.', fbZh: '彼此用 tu 称呼' },
  // L6
  dire: { tailFr: 'oui.', zhAction: '说是的', fbFr: 'tout.', fbZh: '说出全部' },
  gâter: { tailFr: 'les enfants.', zhAction: '宠爱孩子们', fbFr: 'tout.', fbZh: '宠坏/搞砸一切' },
  oublier: { tailFr: 'ce mot.', zhAction: '忘记这个词', fbFr: 'tout ça.', fbZh: '忘记这一切' },
  partir: { tailFr: 'chez moi.', zhAction: '回我家去', fbFr: 'avec nous.', fbZh: '和我们一起出发' },
  penser: { tailFr: 'à toi.', zhAction: '想起你', fbFr: 'à vous.', fbZh: '想到您' },
  voir: { tailFr: 'mon ami.', zhAction: '看见我的朋友', fbFr: 'tout ça.', fbZh: '看到这一切' },
  // L7
  écrire: { tailFr: 'en français.', zhAction: '用法语写作', fbFr: 'pour vous.', fbZh: '为您写信/写字' },
  deviner: { tailFr: 'pourquoi.', zhAction: '猜出原因', fbFr: 'tout.', fbZh: '猜出全部' },
  // L8
  comprendre: { tailFr: 'la question.', zhAction: '理解这个问题', fbFr: 'tout ça.', fbZh: '理解这一切' },
  prendre: { tailFr: 'celui-ci.', zhAction: '拿这一个', fbFr: 'ça avec nous.', fbZh: '拿走这个' },
  déjeuner: { tailFr: 'chez nous.', zhAction: '在我们这儿吃午饭', fbFr: 'chez nous.', fbZh: '在我们这儿吃午饭' },
  acheter: { tailFr: 'ça pour toi.', zhAction: '为你买这个', fbFr: 'ça pour toi.', fbZh: '为你买这个' },
  dîner: { tailFr: 'avec nous.', zhAction: '和我们一起吃晚饭', fbFr: 'avec nous.', fbZh: '和我们一起吃晚饭' },
  manger: { tailFr: 'avec nous.', zhAction: '和我们一起吃', fbFr: 'avec nous.', fbZh: '和我们一起吃' },
  finir: { tailFr: 'tout ça.', zhAction: '完成这一切', fbFr: 'avant vous.', fbZh: '在您之前完成' },
  digérer: { tailFr: 'ça.', zhAction: '消化这个', fbFr: 'ça.', fbZh: '消化这个' },
  boire: { tailFr: 'avec nous.', zhAction: '和我们一起喝', fbFr: 'avec nous.', fbZh: '和我们一起喝' },
  choisir: { tailFr: 'celui.', zhAction: '选择那一个', fbFr: 'ça pour nous.', fbZh: '为我们选择这个' },
  accompagner: { tailFr: 'mes amis.', zhAction: '陪同我的朋友们', fbFr: 'nos amis.', fbZh: '陪同我们的朋友' },
  ressembler: { tailFr: 'à mon frère.', zhAction: '像我哥哥/弟弟', fbFr: 'à toi.', fbZh: '像你' },
  supporter: { tailFr: 'tout ça.', zhAction: '忍受这一切', fbFr: 'tout ça.', fbZh: '忍受这一切' },
  pouvoir: { tailFr: 'tout faire.', zhAction: '什么都能做', fbFr: 'être avec vous.', fbZh: '可以和您在一起' },
  // L9
  sonner: { tailFr: 'chez nous.', zhAction: '在我们家门前按铃', fbFr: 'chez nous.', fbZh: '按我们家的门铃' },
  déranger: { tailFr: 'tout le monde.', zhAction: '打扰所有人', fbFr: 'nos voisins.', fbZh: '打扰邻居' },
  intéresser: { tailFr: 'tout le monde.', zhAction: '引起所有人的兴趣', fbFr: 'vous et moi.', fbZh: '让您和我都感兴趣' },
  devoir: { tailFr: 'partir.', zhAction: '必须离开', fbFr: 'être chez nous.', fbZh: '必须待在我们这儿' },
  regarder: { tailFr: 'ça avec toi.', zhAction: '和你一起看这个', fbFr: 'ça avec toi.', fbZh: '和你一起看这个' },
  porter: { tailFr: 'ça pour vous.', zhAction: '为您拿这个', fbFr: 'ça pour vous.', fbZh: '为您拿这个' },
  aider: { tailFr: 'mes amis.', zhAction: '帮助我的朋友们', fbFr: 'tout le monde.', fbZh: '帮助所有人' },
  essayer: { tailFr: 'encore.', zhAction: '再试一次', fbFr: 'ça avec vous.', fbZh: '和您一起试试这个' },
  appeler: { tailFr: 'mes amis.', zhAction: '叫我的朋友们', fbFr: 'chez nous.', fbZh: '打电话到我们这儿' },
  décider: { tailFr: 'pour nous.', zhAction: '为我们做决定', fbFr: 'pour nous.', fbZh: '为我们做决定' },
  payer: { tailFr: 'pour nous.', zhAction: '为我们买单', fbFr: 'pour nous.', fbZh: '为我们付款' },
  // L10
  sourire: { tailFr: 'souvent.', zhAction: '经常微笑', fbFr: 'avec nous.', fbZh: '和我们一起微笑' },
  filmer: { tailFr: 'nos amis.', zhAction: '拍摄我们的朋友们', fbFr: 'tout ça.', fbZh: '拍摄这一切' },
  marcher: { tailFr: 'avec vous.', zhAction: '和您一起散步', fbFr: 'avec vous.', fbZh: '和您一起走路' },
  rougir: { tailFr: 'vite.', zhAction: '很快脸红', fbFr: 'un peu.', fbZh: '有点儿脸红' },
  oser: { tailFr: 'parler français.', zhAction: '敢于说法语', fbFr: 'faire ça.', fbZh: '敢于做这件事' },
  plaire: { tailFr: 'à tout le monde.', zhAction: '让所有人都喜欢', fbFr: 'à vous.', fbZh: '让您喜欢' },
  envoyer: { tailFr: 'une photo.', zhAction: '发送一张照片', fbFr: 'ça chez vous.', fbZh: '把这个寄到您那儿' },
  laisser: { tailFr: 'mon sac ici.', zhAction: '把我的包留在这里', fbFr: 'ça ici.', fbZh: '把这个留在这里' },
  inviter: { tailFr: 'mes amis.', zhAction: '邀请我的朋友们', fbFr: 'nos amis.', fbZh: '邀请我们的朋友' },
  remercier: { tailFr: 'tout le monde.', zhAction: '感谢所有人', fbFr: 'vous et vos amis.', fbZh: '感谢您和您的朋友' },
  attendre: { tailFr: 'devant la porte.', zhAction: '在门前等候', fbFr: 'ici avec vous.', fbZh: '和您在这里等候' },
  // L11
  rire: { tailFr: 'ensemble.', zhAction: '一起大笑', fbFr: 'avec nous.', fbZh: '和我们一起大笑' },
  // L99 补充动词
  offrir: { tailFr: 'ça pour toi.', zhAction: '为你送上这个', fbFr: 'ça pour toi.', fbZh: '为你送上这个' },
  venir: { tailFr: 'chez nous.', zhAction: '来我们家', fbFr: 'chez nous.', fbZh: '来我们家' },
};

const GENERIC_SCAFFOLDS = [
  { tailFr: 'avec nous.', zhSuffix: '和我们一起' },
  { tailFr: 'chez nous.', zhSuffix: '在我们这儿' },
  { tailFr: 'pour vous.', zhSuffix: '为您' },
  { tailFr: 'tout ça.', zhSuffix: '这一切' },
];

function capitalizeFirst(text) {
  if (!text) return '';
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function startsWithElidableVowel(word, hAspire = false) {
  const clean = String(word || '').trim().toLowerCase();
  if (!clean) return false;
  if (/^[aeiouyàâäéèêëîïôöùûüœ]/.test(clean)) return true;
  if (clean.startsWith('h') && !hAspire) return true;
  return false;
}

function formatSubjectAndBlank(person, expectedForm, verb) {
  const pronoun = SUBJECT_PRONOUN[person] || person;
  const reflexive = Number(verb?.reflexive) === 1;
  const hAspire = Boolean(verb?.h_aspire);
  const elide = pronoun === 'je' && !reflexive && startsWithElidableVowel(expectedForm, hAspire);
  if (elide) {
    return { prefix: "J'", template: "J'___" };
  }
  return {
    prefix: `${capitalizeFirst(pronoun)} `,
    template: `${capitalizeFirst(pronoun)} ___`,
  };
}

function buildZhSentence(person, actionText) {
  const subj = SUBJECT_ZH[person] || person;
  return `${subj}${actionText}`;
}

/**
 * 为指定动词 + 人称构造一条 100% 离线、通过词表校验的语境变位句。
 * 若所有候选句框都无法通过校验，返回 null（由调用方降级为常规变位题）。
 */
export function buildVerbContextSentence({
  verb,
  person,
  form,
  content = null,
  lexicon = null,
  maxLesson = null,
}) {
  if (!verb || !person || !form) return null;
  const subj = formatSubjectAndBlank(person, form, verb);
  const effectiveLesson = maxLesson ?? Math.max(2, Number(verb.lesson) || 2);
  const activeLexicon = lexicon || (content ? content.buildLexicon({ maxLesson: effectiveLesson }) : null);

  const lemmaKey = String(verb.lemma || '').trim().toLowerCase();
  const normalizedLemmaKey = normalizeKey(verb.lemma || '');
  const frame = VERB_FRAMES[lemmaKey] || VERB_FRAMES[normalizedLemmaKey] || null;

  const tryCandidate = (tailFr, zhAction, source) => {
    const sentence = `${subj.template} ${tailFr}`.replace(/\s+/g, ' ').trim();
    const fullSentence = `${subj.prefix}${form} ${tailFr}`.replace(/\s+/g, ' ').trim();
    if (activeLexicon && content?.checkFrench) {
      // 目标动词变位形式本身即为本题考点，校验整句其余词是否严格在已知词表与脚手架内。
      const augmentedForms = new Set(activeLexicon.forms || []);
      for (const tok of tokenizeFrench(normalizeKey(form))) {
        augmentedForms.add(tok);
      }
      const check = content.checkFrench(
        fullSentence,
        { ...activeLexicon, forms: augmentedForms },
        { allowProper: true },
      );
      if (!check.ok) return null;
    }
    return {
      sentence,
      full_sentence: fullSentence,
      zh: buildZhSentence(person, zhAction),
      tts_text: fullSentence,
      source,
    };
  };

  if (frame) {
    const primary = tryCandidate(frame.tailFr, frame.zhAction, 'template');
    if (primary) return primary;
    if (frame.fbFr && frame.fbFr !== frame.tailFr) {
      const secondary = tryCandidate(frame.fbFr, frame.fbZh || frame.zhAction, 'scaffold');
      if (secondary) return secondary;
    }
  }

  for (const fb of GENERIC_SCAFFOLDS) {
    const zh = frame?.fbZh || frame?.zhAction || `${fb.zhSuffix}（${lemmaKey}）`;
    const candidate = tryCandidate(fb.tailFr, zh, 'scaffold');
    if (candidate) return candidate;
  }

  return null;
}
