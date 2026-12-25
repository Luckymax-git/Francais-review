/**
 * 零依赖轻量中文转无声调全拼工具（用于词汇速背与文章精读「法译中」免切输入法判分）。
 * 覆盖第 98 课全部词汇（含旧 L97 衣物颜色、L98 住所家具方位介词、补充名词）与第 11 课生词，
 * 同时内建 Node ICU `zh-Hans-CN-u-co-pinyin` 音节兜底（支持未预录汉字的自动全拼），
 * 兼容 ü -> v/u、数字转读音（如 1lou -> yilou）、中英混排（如 T恤 -> txu）以及常见多音字。
 */
import { nfc } from './text.mjs';

const DIGIT_PINYIN = {
  0: 'ling',
  1: 'yi',
  2: 'er',
  3: 'san',
  4: 'si',
  5: 'wu',
  6: 'liu',
  7: 'qi',
  8: 'ba',
  9: 'jiu',
};

// 按拼音音节分组定义，多音字在各对应音节中都会出现（CHAR_TO_PINYIN 会自动聚合成数组）
const PINYIN_GROUPS = {
  ai: '矮爱',
  an: '暗安',
  ao: '螯',
  ba: '巴把八',
  bai: '白百摆',
  ban: '半办拌板斑',
  bang: '棒',
  bao: '包抱堡豹薄',
  bei: '北杯焙背贝备',
  bi: '比壁',
  bian: '便变扁边',
  biao: '表',
  bie: '别',
  bin: '槟',
  bing: '冰柄饼槟',
  bo: '勃拨波玻菠脖薄卜',
  bu: '布卜不',
  cai: '彩材菜才',
  can: '蚕餐',
  cang: '藏',
  cao: '草槽',
  ce: '侧厕',
  ceng: '层',
  cha: '叉茶',
  chan: '铲',
  chang: '场肠长常',
  chao: '朝超',
  che: '车',
  chen: '衬陈',
  cheng: '橙秤',
  chi: '匙翅痴池',
  chong: '充重冲',
  chou: '绸抽筹',
  chu: '储厨处橱',
  chuan: '穿',
  chuang: '床窗',
  chun: '纯',
  ci: '瓷磁词',
  cong: '葱聪',
  cu: '粗醋',
  cuo: '撮',
  da: '大打达',
  dai: '带袋待',
  dan: '单旦淡蛋担',
  dao: '刀道',
  de: '的得',
  deng: '灯',
  di: '地底滴第蒂的',
  dian: '点电',
  diao: '鲷调吊',
  die: '迭',
  ding: '丁顶',
  dong: '冻动栋东',
  dou: '豆斗',
  du: '度独',
  duan: '短',
  dui: '对',
  dun: '炖',
  duo: '多朵',
  e: '鳄鹅儿',
  er: '二儿',
  fa: '发法',
  fan: '番饭',
  fang: '方房坊放',
  fei: '啡肥菲非废',
  fen: '粉分',
  feng: '凤蜂风疯',
  fu: '复服扶服肤覆福赋',
  ga: '咖',
  gan: '干擀柑甘橄',
  gang: '缸',
  gao: '糕羔高',
  ge: '格阁隔蛤革个哥',
  gei: '给',
  gen: '根艮',
  gong: '公功共工供',
  gou: '狗',
  gu: '古菇谷骨',
  gua: '刮瓜挂',
  guai: '拐乖',
  guan: '罐关',
  guang: '广光',
  gui: '柜瑰桂贵鲑',
  guo: '国果锅过',
  ha: '哈蛤',
  hai: '海孩还',
  han: '汉喊',
  hao: '毫蚝好',
  he: '合核河荷盒褐喝',
  hei: '黑',
  hen: '很',
  heng: '横',
  hong: '烘红',
  hou: '后猴',
  hu: '壶户胡葫互呼',
  hua: '划画花华',
  huan: '欢还',
  huang: '黄',
  hui: '惠灰绘会回恢',
  huo: '火',
  ji: '几即季机鸡脊蓟激己极圾',
  jia: '价假加夹家架茄',
  jian: '剑剪煎间见',
  jiang: '姜浆酱降',
  jiao: '搅椒窖绞脚蕉角觉叫',
  jie: '介借接芥阶',
  jin: '尽巾斤紧金进',
  jing: '净菁镜颈静',
  jiu: '酒韭九',
  ju: '具居菊橘苣',
  juan: '卷',
  jue: '觉',
  jun: '军',
  ka: '卡咖',
  kan: '看',
  kao: '烤',
  kai: '开',
  ke: '克可客科壳',
  kong: '空',
  kou: '口',
  ku: '裤酷库',
  kuai: '块快',
  kuan: '宽',
  kuang: '狂',
  la: '拉辣垃',
  lai: '莱来',
  lan: '兰榄篮蓝览',
  lang: '廊',
  lao: '酪老',
  le: '勒了乐',
  lei: '类肋',
  leng: '冷',
  li: '利力厘喱李栗梨沥理璃礼立蛎蜊里',
  lian: '帘廉连脸',
  liang: '亮凉量两',
  liao: '料了',
  lie: '列',
  lin: '淋临',
  ling: '菱铃零另令',
  liu: '六榴',
  long: '龙',
  lou: '楼漏篓',
  lu: '炉芦露鹿绿滤',
  lue: '略',
  lun: '仑',
  luo: '罗萝落螺裸',
  lv: '绿滤',
  lve: '略',
  ma: '马抹',
  mai: '麦',
  mang: '芒',
  mao: '帽毛',
  mei: '玫莓美媚',
  men: '门',
  meng: '檬',
  mi: '密猕米迷蜜',
  mian: '棉面',
  ming: '名明',
  mo: '墨抹末模沫蘑某',
  mou: '某',
  mu: '木牡目模',
  na: '那',
  nai: '乃奶',
  nan: '南男',
  nen: '嫩',
  neng: '能',
  nian: '年',
  niao: '鸟',
  nie: '捏',
  nin: '您',
  ning: '柠',
  niu: '牛',
  nu: '女',
  nuan: '暖',
  nv: '女',
  ou: '欧',
  pai: '排',
  pan: '盘',
  pang: '旁螃',
  pao: '泡',
  pei: '培配',
  pen: '盆',
  pi: '啤披皮',
  pian: '便片',
  pie: '撇',
  pin: '品',
  ping: '平瓶苹',
  pu: '普葡',
  qi: '其奇器气汽淇起',
  qia: '卡',
  qian: '前千浅',
  qiang: '枪',
  qiao: '巧壳',
  qie: '切茄惬',
  qin: '禽芹',
  qing: '青鲭情',
  qiu: '球',
  qu: '区取趣',
  qun: '群裙',
  ran: '然燃',
  rao: '绕',
  re: '热',
  ren: '仁人',
  rong: '容',
  rou: '肉',
  ru: '乳入',
  sa: '萨洒',
  san: '三',
  se: '色',
  sha: '沙',
  shan: '山扇衫',
  shang: '上',
  shao: '勺烧',
  she: '舌设',
  shen: '深身',
  sheng: '升圣生省声',
  shi: '士实室师式柿狮石十匙食视时事是适示',
  shou: '手',
  shu: '书墅数树竖蔬薯舒梳',
  shui: '水睡',
  si: '丝司四斯',
  song: '松颂',
  su: '苏素',
  suan: '算蒜酸',
  sui: '碎荽随',
  sun: '笋',
  suo: '所',
  tai: '台太',
  tan: '毯碳',
  tang: '汤糖',
  tao: '套桃萄陶',
  teng: '藤',
  ti: '体提梯鳀屉',
  tian: '天甜',
  tiao: '条调',
  tie: '铁',
  ting: '停厅庭汀',
  tong: '同统桶',
  tou: '头',
  tu: '兔吐图土',
  tui: '腿',
  tuo: '托',
  wa: '袜',
  wai: '外',
  wan: '碗豌腕',
  wang: '旺网',
  wei: '位卫围威尾微',
  wen: '文纹',
  wo: '卧',
  wu: '五屋无芜物务',
  xi: '昔洗细西喜吸',
  xia: '下夏虾',
  xian: '咸线闲馅鲜',
  xiang: '箱香享向',
  xiao: '小笑',
  xie: '写蟹鞋',
  xin: '心',
  xing: '形性杏醒行幸',
  xiong: '胸',
  xiu: '休袖',
  xu: '恤需须',
  xuan: '玄',
  xue: '靴鳕',
  ya: '压雅鸭',
  yan: '燕盐眼芫颜',
  yang: '央洋羊阳',
  yao: '腰',
  ye: '叶椰野',
  yi: '一夷宜意异椅衣贻',
  yin: '印银阴饮',
  ying: '樱鹰迎',
  yong: '用',
  you: '右柚油鱿有',
  yu: '于寓浴玉语鱼愉',
  yuan: '元原园圆缘院芫员',
  yue: '月乐',
  yun: '芸运',
  zai: '仔在栽',
  zang: '藏',
  zao: '澡灶造',
  zhai: '宅',
  zhan: '展',
  zhang: '杖章长',
  zhao: '朝爪着',
  zhe: '者遮着',
  zhen: '榛真针',
  zheng: '正',
  zhi: '之汁植直纸织置至芝蜘质制枝',
  zhong: '中衷重钟',
  zhou: '周',
  zhu: '住猪蛛铸',
  zhua: '爪',
  zhuang: '状装妆',
  zhuo: '桌',
  zi: '仔子字孜滋紫自',
  zong: '棕',
  zou: '走',
  zu: '族足组',
  zui: '嘴',
  zuo: '作左坐做座',
};

const CHAR_TO_PINYIN = new Map();
for (const [syllable, chars] of Object.entries(PINYIN_GROUPS)) {
  for (const ch of chars) {
    if (!CHAR_TO_PINYIN.has(ch)) CHAR_TO_PINYIN.set(ch, []);
    const list = CHAR_TO_PINYIN.get(ch);
    if (!list.includes(syllable)) list.push(syllable);
  }
}

const ZH_PINYIN_COLLATOR = new Intl.Collator('zh-Hans-CN-u-co-pinyin');
const ICU_PINYIN_BOUNDARIES = [
  ['a', '啊'], ['ai', '哎'], ['an', '安'], ['ang', '肮'], ['ao', '熬'],
  ['ba', '八'], ['bai', '掰'], ['ban', '班'], ['bang', '帮'], ['bao', '包'], ['bei', '杯'], ['ben', '奔'], ['beng', '崩'], ['bi', '逼'], ['bian', '边'], ['biao', '标'], ['bie', '憋'], ['bin', '宾'], ['bing', '冰'], ['bo', '波'], ['bu', '逋'],
  ['ca', '擦'], ['cai', '猜'], ['can', '餐'], ['cang', '苍'], ['cao', '操'], ['ce', '册'], ['cen', '岑'], ['ceng', '曾'], ['cha', '插'], ['chai', '钗'], ['chan', '搀'], ['chang', '昌'], ['chao', '抄'], ['che', '车'], ['chen', '抻'], ['cheng', '称'], ['chi', '吃'], ['chong', '充'], ['chou', '抽'], ['chu', '出'], ['chuai', '揣'], ['chuan', '川'], ['chuang', '窗'], ['chui', '吹'], ['chun', '春'], ['chuo', '戳'], ['ci', '次'], ['cong', '聪'], ['cou', '凑'], ['cu', '粗'], ['cuan', '蹿'], ['cui', '催'], ['cun', '村'], ['cuo', '搓'],
  ['da', '搭'], ['dai', '呆'], ['dan', '丹'], ['dang', '当'], ['dao', '刀'], ['de', '的'], ['den', '扽'], ['deng', '灯'], ['di', '低'], ['dia', '嗲'], ['dian', '掂'], ['diao', '刁'], ['die', '爹'], ['ding', '丁'], ['diu', '丢'], ['dong', '东'], ['dou', '都'], ['du', '督'], ['duan', '端'], ['dui', '堆'], ['dun', '吨'], ['duo', '多'],
  ['e', '妸'], ['ei', '诶'], ['en', '恩'], ['eng', '鞥'], ['er', '儿'],
  ['fa', '发'], ['fan', '帆'], ['fang', '方'], ['fei', '飞'], ['fen', '分'], ['feng', '风'], ['fou', '否'], ['fu', '夫'],
  ['ga', '嘎'], ['gai', '该'], ['gan', '干'], ['gang', '刚'], ['gao', '高'], ['ge', '哥'], ['gei', '给'], ['gen', '根'], ['geng', '更'], ['gong', '工'], ['gou', '勾'], ['gu', '估'], ['gua', '瓜'], ['guai', '乖'], ['guan', '关'], ['guang', '光'], ['gui', '归'], ['gun', '衮'], ['guo', '锅'],
  ['ha', '哈'], ['hai', '咳'], ['han', '酣'], ['hang', '夯'], ['hao', '蒿'], ['he', '呵'], ['hei', '黑'], ['hen', '痕'], ['heng', '亨'], ['hong', '轰'], ['hou', '侯'], ['hu', '乎'], ['hua', '花'], ['huai', '怀'], ['huan', '欢'], ['huang', '荒'], ['hui', '灰'], ['hun', '昏'], ['huo', '豁'],
  ['ji', '饥'], ['jia', '加'], ['jian', '奸'], ['jiang', '江'], ['jiao', '交'], ['jie', '阶'], ['jin', '今'], ['jing', '京'], ['jiong', '迥'], ['jiu', '纠'], ['ju', '居'], ['juan', '捐'], ['jue', '撅'], ['jun', '军'],
  ['ka', '咖'], ['kai', '开'], ['kan', '刊'], ['kang', '康'], ['kao', '尻'], ['ke', '科'], ['ken', '肯'], ['keng', '坑'], ['kong', '空'], ['kou', '抠'], ['ku', '枯'], ['kua', '夸'], ['kuai', '蒯'], ['kuan', '宽'], ['kuang', '筐'], ['kui', '亏'], ['kun', '昆'], ['kuo', '扩'],
  ['la', '垃'], ['lai', '来'], ['lan', '兰'], ['lang', '郎'], ['lao', '捞'], ['le', '勒'], ['lei', '雷'], ['leng', '棱'], ['li', '离'], ['lia', '俩'], ['lian', '连'], ['liang', '凉'], ['liao', '撩'], ['lie', '咧'], ['lin', '拎'], ['ling', '灵'], ['liu', '溜'], ['long', '龙'], ['lou', '楼'], ['lu', '噜'], ['lv', '驴'], ['luan', '峦'], ['lue', '略'], ['lun', '抡'], ['luo', '罗'],
  ['ma', '妈'], ['mai', '埋'], ['man', '蛮'], ['mang', '忙'], ['mao', '猫'], ['me', '么'], ['mei', '没'], ['men', '闷'], ['meng', '蒙'], ['mi', '咪'], ['mian', '眠'], ['miao', '苗'], ['mie', '灭'], ['min', '民'], ['ming', '名'], ['miu', '谬'], ['mo', '摸'], ['mou', '谋'], ['mu', '母'],
  ['na', '拿'], ['nai', '乃'], ['nan', '南'], ['nang', '囊'], ['nao', '挠'], ['ne', '呢'], ['nei', '内'], ['nen', '嫩'], ['neng', '能'], ['ni', '妮'], ['nian', '拈'], ['niang', '娘'], ['niao', '鸟'], ['nie', '捏'], ['nin', '您'], ['ning', '宁'], ['niu', '牛'], ['nong', '农'], ['nou', '耨'], ['nu', '奴'], ['nv', '女'], ['nuan', '暖'], ['nue', '虐'], ['nuo', '挪'],
  ['o', '哦'], ['ou', '欧'],
  ['pa', '趴'], ['pai', '拍'], ['pan', '潘'], ['pang', '胖'], ['pao', '抛'], ['pei', '胚'], ['pen', '喷'], ['peng', '烹'], ['pi', '批'], ['pian', '偏'], ['piao', '飘'], ['pie', '撇'], ['pin', '拼'], ['ping', '乒'], ['po', '坡'], ['pou', '剖'], ['pu', '扑'],
  ['qi', '七'], ['qia', '掐'], ['qian', '千'], ['qiang', '枪'], ['qiao', '敲'], ['qie', '切'], ['qin', '亲'], ['qing', '青'], ['qiong', '穷'], ['qiu', '丘'], ['qu', '区'], ['quan', '圈'], ['que', '缺'], ['qun', '群'],
  ['ran', '然'], ['rang', '嚷'], ['rao', '饶'], ['re', '惹'], ['ren', '人'], ['reng', '扔'], ['ri', '日'], ['rong', '容'], ['rou', '肉'], ['ru', '如'], ['ruan', '软'], ['rui', '蕊'], ['run', '闰'], ['ruo', '若'],
  ['sa', '撒'], ['sai', '腮'], ['san', '三'], ['sang', '桑'], ['sao', '骚'], ['se', '色'], ['sen', '森'], ['seng', '僧'], ['sha', '杀'], ['shai', '筛'], ['shan', '山'], ['shang', '伤'], ['shao', '烧'], ['she', '奢'], ['shei', '谁'], ['shen', '申'], ['sheng', '升'], ['shi', '尸'], ['shou', '收'], ['shu', '书'], ['shua', '刷'], ['shuai', '衰'], ['shuan', '栓'], ['shuang', '双'], ['shui', '水'], ['shun', '顺'], ['shuo', '说'], ['si', '丝'], ['song', '松'], ['sou', '搜'], ['su', '苏'], ['suan', '酸'], ['sui', '虽'], ['sun', '孙'], ['suo', '缩'],
  ['ta', '他'], ['tai', '胎'], ['tan', '坍'], ['tang', '汤'], ['tao', '涛'], ['te', '特'], ['teng', '疼'], ['ti', '梯'], ['tian', '天'], ['tiao', '挑'], ['tie', '贴'], ['ting', '厅'], ['tong', '通'], ['tou', '偷'], ['tu', '凸'], ['tuan', '湍'], ['tui', '推'], ['tun', '吞'], ['tuo', '拖'],
  ['wa', '挖'], ['wai', '歪'], ['wan', '弯'], ['wang', '汪'], ['wei', '威'], ['wen', '温'], ['weng', '翁'], ['wo', '窝'], ['wu', '乌'],
  ['xi', '昔'], ['xia', '瞎'], ['xian', '仙'], ['xiang', '乡'], ['xiao', '消'], ['xie', '些'], ['xin', '心'], ['xing', '星'], ['xiong', '凶'], ['xiu', '修'], ['xu', '虚'], ['xuan', '宣'], ['xue', '薛'], ['xun', '勋'],
  ['ya', '丫'], ['yan', '烟'], ['yang', '央'], ['yao', '腰'], ['ye', '耶'], ['yi', '一'], ['yin', '因'], ['ying', '英'], ['yo', '哟'], ['yong', '拥'], ['you', '优'], ['yu', '淤'], ['yuan', '元'], ['yue', '约'], ['yun', '晕'],
  ['za', '咂'], ['zai', '灾'], ['zan', '簪'], ['zang', '赃'], ['zao', '遭'], ['ze', '则'], ['zei', '贼'], ['zen', '怎'], ['zeng', '增'], ['zha', '扎'], ['zhai', '斋'], ['zhan', '沾'], ['zhang', '张'], ['zhao', '招'], ['zhe', '遮'], ['zhei', '这'], ['zhen', '真'], ['zheng', '争'], ['zhi', '之'], ['zhong', '中'], ['zhou', '周'], ['zhu', '猪'], ['zhua', '抓'], ['zhuai', '拽'], ['zhuan', '专'], ['zhuang', '装'], ['zhui', '追'], ['zhun', '准'], ['zhuo', '桌'], ['zi', '资'], ['zong', '宗'], ['zou', '邹'], ['zu', '租'], ['zuan', '钻'], ['zui', '嘴'], ['zun', '尊'], ['zuo', '作'],
];

function fallbackPinyinForChar(ch) {
  if (!/[\u4e00-\u9fff]/.test(ch)) return null;
  if (ZH_PINYIN_COLLATOR.compare(ch, ICU_PINYIN_BOUNDARIES[0][1]) < 0) return null;
  let lo = 0;
  let hi = ICU_PINYIN_BOUNDARIES.length - 1;
  let ans = '';
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ZH_PINYIN_COLLATOR.compare(ICU_PINYIN_BOUNDARIES[mid][1], ch) <= 0) {
      ans = ICU_PINYIN_BOUNDARIES[mid][0];
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!ans) return null;
  if (/^[ln]v/.test(ans)) return [ans, ans.replace('v', 'u')];
  if (/^[ln]ue$/.test(ans)) return [ans, ans.replace('u', 'v')];
  return [ans];
}

export function isPurePinyinInput(raw) {
  const s = nfc(String(raw ?? '')).trim();
  if (!s) return false;
  return /[a-zA-Z]/.test(s) && !/[\u4e00-\u9fff]/.test(s);
}

export function normalizePinyinInput(raw) {
  const cleaned = nfc(String(raw ?? ''))
    .toLowerCase()
    .replace(/ü/g, 'v')
    .replace(/[\s，,、。；;！!？?（）()【】[\]·'‘’"“”/\-_]/g, '');
  let out = '';
  for (const ch of cleaned) {
    if (ch >= '0' && ch <= '9') out += DIGIT_PINYIN[ch];
    else if (ch >= 'a' && ch <= 'z') out += ch;
  }
  return out;
}

export function chineseToPinyinVariants(text, maxVariants = 64) {
  const cleaned = nfc(String(text ?? ''))
    .replace(/（[^）]*）/g, '')
    .replace(/\([^)]*\)/g, '')
    .toLowerCase()
    .replace(/[\s，,、。；;！!？?（）()【】[\]·'‘’"“”/\-_]/g, '')
    .replace(/的+$/g, '')
    .trim();
  if (!cleaned) return [];

  let variants = [''];
  for (const ch of cleaned) {
    let options = null;
    if (ch >= 'a' && ch <= 'z') {
      options = [ch];
    } else if (ch >= '0' && ch <= '9') {
      options = [DIGIT_PINYIN[ch]];
    } else if (/[\u4e00-\u9fff]/.test(ch)) {
      options = CHAR_TO_PINYIN.get(ch) || fallbackPinyinForChar(ch);
      if (!options) return [];
    } else {
      continue;
    }

    const next = [];
    for (const prefix of variants) {
      for (const opt of options) {
        next.push(prefix + opt);
        if (next.length >= maxVariants) break;
      }
      if (next.length >= maxVariants) break;
    }
    variants = [...new Set(next)];
  }
  return variants;
}

export function buildChinesePinyinSet(acceptedChineseSet) {
  const out = new Set();
  for (const entry of acceptedChineseSet || []) {
    for (const variant of chineseToPinyinVariants(entry)) {
      if (variant) out.add(variant);
    }
  }
  return out;
}

export function findUnmappedCjkChars(text) {
  const missing = [];
  for (const ch of String(text ?? '')) {
    if (/[\u4e00-\u9fff]/.test(ch) && !CHAR_TO_PINYIN.has(ch) && !missing.includes(ch)) {
      missing.push(ch);
    }
  }
  return missing;
}
