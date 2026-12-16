/**
 * 零依赖轻量中文转无声调全拼工具（用于词汇速背「法译中」免切输入法判分）。
 * 覆盖第 98 课全部词汇（含旧 L97 衣物颜色、L98 住所家具方位介词、补充名词）及同义词汉字，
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
  ai: '矮',
  an: '暗',
  ao: '螯',
  ba: '巴把八',
  bai: '白百',
  ban: '半办拌板斑',
  bang: '棒',
  bao: '包抱堡豹薄',
  bei: '北杯焙背贝',
  bi: '比',
  bian: '便变扁边',
  bie: '别',
  bin: '槟',
  bing: '冰柄饼槟',
  bo: '勃拨波玻菠脖薄卜',
  bu: '布卜不',
  cai: '彩材菜',
  can: '蚕餐',
  cang: '藏',
  cao: '草',
  ce: '侧厕',
  ceng: '层',
  cha: '叉茶',
  chan: '铲',
  chang: '场肠长',
  chao: '朝',
  che: '车',
  chen: '衬',
  cheng: '橙秤',
  chi: '匙翅',
  chou: '绸',
  chu: '储厨处',
  chuang: '床窗',
  chun: '纯',
  ci: '瓷磁词',
  cong: '葱',
  cu: '粗醋',
  cuo: '撮',
  da: '大打',
  dai: '带袋',
  dan: '单旦淡蛋',
  dao: '刀',
  de: '的得',
  deng: '灯',
  di: '地底滴第蒂的',
  dian: '点电',
  diao: '鲷调',
  die: '迭',
  ding: '丁顶',
  dong: '冻动栋',
  dou: '豆',
  du: '度独',
  duan: '短',
  dui: '对',
  dun: '炖',
  duo: '多朵',
  e: '鳄鹅',
  er: '二',
  fa: '发法',
  fan: '番饭',
  fang: '方房',
  fei: '啡肥菲非',
  fen: '粉',
  feng: '凤蜂风',
  fu: '复服扶服肤覆',
  ga: '咖',
  gan: '干擀柑甘橄',
  gang: '缸',
  gao: '糕羔高',
  ge: '格阁隔蛤革',
  gen: '根艮',
  gong: '公功',
  gou: '狗',
  gu: '古菇谷骨',
  gua: '刮瓜',
  guai: '拐',
  guan: '罐',
  guang: '广',
  gui: '柜瑰桂贵鲑',
  guo: '国果锅过',
  ha: '哈蛤',
  hai: '海',
  han: '汉',
  hao: '毫蚝',
  he: '合核河荷盒褐',
  hei: '黑',
  hen: '很',
  heng: '横',
  hong: '烘红',
  hou: '后猴',
  hu: '壶户胡葫',
  hua: '划画花',
  huang: '黄',
  hui: '惠灰',
  huo: '火',
  ji: '几即季机鸡脊蓟',
  jia: '价假加夹家架茄',
  jian: '剑剪煎间',
  jiang: '姜浆酱降',
  jiao: '搅椒窖绞脚蕉角',
  jie: '介借接芥阶',
  jin: '尽巾斤紧金',
  jing: '净菁镜颈',
  jiu: '酒韭九',
  ju: '具居菊橘苣',
  juan: '卷',
  jun: '军',
  ka: '卡咖',
  kao: '烤',
  kai: '开',
  ke: '克可客科壳',
  kong: '空',
  kou: '口',
  ku: '裤',
  kuai: '块',
  kuan: '宽',
  la: '拉辣',
  lai: '莱',
  lan: '兰榄篮蓝',
  lao: '酪',
  le: '勒',
  lei: '类肋',
  leng: '冷',
  li: '利力厘喱李栗梨沥理璃礼立蛎蜊里',
  lian: '帘廉连',
  liang: '亮凉量两',
  liao: '料',
  lin: '淋',
  ling: '菱铃零',
  liu: '六榴',
  long: '龙',
  lou: '楼漏',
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
  mei: '玫莓美',
  men: '门',
  meng: '檬',
  mi: '密猕米迷蜜',
  mian: '棉面',
  ming: '名',
  mo: '墨抹末模沫蘑',
  mu: '木牡目模',
  nai: '乃奶',
  nan: '南男',
  nen: '嫩',
  neng: '能',
  niao: '鸟',
  nie: '捏',
  ning: '柠',
  niu: '牛',
  nu: '女',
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
  ping: '平瓶苹',
  pu: '普葡',
  qi: '其奇器气汽淇起',
  qia: '卡',
  qian: '前千浅',
  qiang: '枪',
  qiao: '巧壳',
  qie: '切茄',
  qin: '禽芹',
  qing: '青鲭',
  qiu: '球',
  qu: '区',
  qun: '群裙',
  ran: '然燃',
  rao: '绕',
  re: '热',
  ren: '仁人',
  rong: '容',
  rou: '肉',
  ru: '乳',
  sa: '萨',
  san: '三',
  se: '色',
  sha: '沙',
  shan: '山扇衫',
  shang: '上',
  shao: '勺烧',
  she: '舌',
  shen: '深身',
  sheng: '升圣生省',
  shi: '士实室师式柿狮石十匙食视',
  shou: '手',
  shu: '书墅数树竖蔬薯',
  shui: '水睡',
  si: '丝司四斯',
  song: '松颂',
  su: '苏素',
  suan: '算蒜酸',
  sui: '碎荽',
  sun: '笋',
  suo: '所',
  tai: '台太',
  tan: '毯碳',
  tang: '汤糖',
  tao: '套桃萄陶',
  teng: '藤',
  ti: '体提梯鳀',
  tian: '天甜',
  tiao: '条调',
  tie: '铁',
  ting: '停厅庭汀',
  tong: '同统',
  tou: '头',
  tu: '兔吐图土',
  tui: '腿',
  tuo: '托',
  wa: '袜',
  wai: '外',
  wan: '碗豌',
  wang: '旺网',
  wei: '位卫围威尾微',
  wen: '文纹',
  wo: '卧',
  wu: '五屋无芜物',
  xi: '昔洗细西',
  xia: '下夏虾',
  xian: '咸线闲馅鲜',
  xiang: '箱香',
  xiao: '小',
  xie: '写蟹鞋',
  xin: '心',
  xing: '形性杏醒',
  xiong: '胸',
  xiu: '休袖',
  xu: '恤需须',
  xue: '靴鳕',
  ya: '压雅鸭',
  yan: '燕盐眼芫',
  yang: '央洋羊阳',
  yao: '腰',
  ye: '叶椰野',
  yi: '一夷宜意异椅衣贻',
  yin: '印银阴饮',
  ying: '樱鹰',
  yong: '用',
  you: '右柚油鱿',
  yu: '于寓浴玉语鱼',
  yuan: '元原园圆缘院芫',
  yue: '月',
  yun: '芸运',
  zai: '仔在栽',
  zang: '藏',
  zao: '澡灶造',
  zhai: '宅',
  zhang: '杖章长',
  zhao: '朝爪',
  zhe: '者遮',
  zhen: '榛真针',
  zhi: '之汁植直纸织置至芝蜘质',
  zhong: '中',
  zhou: '周',
  zhu: '住猪蛛铸',
  zhua: '爪',
  zhuang: '状装',
  zhuo: '桌',
  zi: '仔子字孜滋紫自',
  zong: '棕',
  zu: '族',
  zui: '嘴',
  zuo: '作左',
};

const CHAR_TO_PINYIN = new Map();
for (const [syllable, chars] of Object.entries(PINYIN_GROUPS)) {
  for (const ch of chars) {
    if (!CHAR_TO_PINYIN.has(ch)) CHAR_TO_PINYIN.set(ch, []);
    const list = CHAR_TO_PINYIN.get(ch);
    if (!list.includes(syllable)) list.push(syllable);
  }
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
      options = CHAR_TO_PINYIN.get(ch) || null;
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
