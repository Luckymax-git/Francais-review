/**
 * 服务端通用纯工具：安全 JSON 解析、洗牌、集合比较、轻量 LRU 缓存。
 * 消除此前在 7+ 个模块中重复粘贴的同名辅助函数与内联 try/catch JSON IIFE。
 */

/** 安全解析 JSON；失败或空值返回 fallback。 */
export function safeJson(raw, fallback = null) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** 安全解析 JSON 数组；非数组或解析失败返回空数组。 */
export function safeJsonArray(raw) {
  if (Array.isArray(raw)) return raw;
  const parsed = safeJson(raw, null);
  return Array.isArray(parsed) ? parsed : [];
}

/** 安全解析 JSON 普通对象；非普通对象或解析失败返回空对象（浅拷贝）。 */
export function safeJsonObject(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return { ...raw };
  const parsed = safeJson(raw, null);
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
}

/** Fisher-Yates 洗牌（返回新数组，支持注入确定性 rng）。 */
export function shuffle(array, rng = Math.random) {
  const out = [...array];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** 按逗号拆分并去除首尾空白与空段（用于成对阴阳答案比较）。 */
export function splitCommaParts(value) {
  return String(value || '').split(',').map((part) => part.trim()).filter(Boolean);
}

/** 判断两个字符串数组作为多重集是否相等（忽略顺序）。 */
export function sameMultiset(a, b) {
  if (a.length !== b.length) return false;
  const left = [...a].sort();
  const right = [...b].sort();
  return left.every((value, index) => value === right[index]);
}

/** 固定容量进程内 LRU 缓存（基于 Map 插入序）。 */
export function createLruCache(maxSize = 2048) {
  const limit = Math.max(16, Number(maxSize) || 2048);
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      if (map.has(key)) map.delete(key);
      else if (map.size >= limit) {
        const oldestKey = map.keys().next().value;
        map.delete(oldestKey);
      }
      map.set(key, value);
      return value;
    },
    clear() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}
