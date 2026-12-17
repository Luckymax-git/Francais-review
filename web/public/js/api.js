/** 极简 API 客户端：统一 request_id、云端连接配置与访问口令鉴权。 */
import { captureClientError } from './error-log.js';

const STORAGE_URL_KEY = 'fr_server_url';
const STORAGE_TOKEN_KEY = 'fr_app_token';

function normalizeBaseUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  return s.replace(/\/+$/, '');
}

export function getConnectionConfig() {
  try {
    return {
      baseUrl: normalizeBaseUrl(localStorage.getItem(STORAGE_URL_KEY) || ''),
      token: String(localStorage.getItem(STORAGE_TOKEN_KEY) || '').trim(),
    };
  } catch {
    return { baseUrl: '', token: '' };
  }
}

export function setConnectionConfig({ baseUrl = '', token = '' } = {}) {
  const cleanUrl = normalizeBaseUrl(baseUrl);
  const cleanToken = String(token || '').trim();
  try {
    if (cleanUrl) localStorage.setItem(STORAGE_URL_KEY, cleanUrl);
    else localStorage.removeItem(STORAGE_URL_KEY);
    if (cleanToken) localStorage.setItem(STORAGE_TOKEN_KEY, cleanToken);
    else localStorage.removeItem(STORAGE_TOKEN_KEY);
  } catch { /* ignore */ }
  return { baseUrl: cleanUrl, token: cleanToken };
}

export function resolveApiUrl(path) {
  if (/^https?:\/\//i.test(String(path || ''))) return path;
  const { baseUrl } = getConnectionConfig();
  if (!baseUrl) return path;
  const normalizedPath = String(path || '').startsWith('/') ? path : `/${path}`;
  return `${baseUrl}${normalizedPath}`;
}

export function getAuthHeaders() {
  const { token } = getConnectionConfig();
  return token ? { 'X-App-Token': token } : {};
}

let seq = 0;
export function newRequestId() {
  seq += 1;
  return `req_${Date.now().toString(36)}_${seq.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

export class ApiError extends Error {
  constructor(message, { status = 0, requestId = '', code = '' } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.requestId = requestId;
    this.code = code;
  }
}

export async function api(path, { method = 'GET', body, signal, requestId } = {}) {
  const id = requestId || newRequestId();
  const targetUrl = resolveApiUrl(path);
  let response;
  try {
    response = await fetch(targetUrl, {
      method,
      headers: {
        'Content-Type': 'application/json',
        'X-Request-Id': id,
        'X-Requested-With': 'francais-review',
        ...getAuthHeaders(),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    });
  } catch (error) {
    if (error.name === 'AbortError') throw error;
    captureClientError('api', error?.message || 'network failure', {
      status: 0,
      code: 'network',
      method,
      path: String(path || ''),
      error_name: error?.name || 'Error',
      request_id: id,
    });
    throw new ApiError('无法连接后端服务，请确认服务正在运行或正在唤醒。', { status: 0, requestId: id, code: 'network' });
  }
  const text = await response.text();
  const responseId = response.headers.get('X-Request-Id') || id;
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      captureClientError('api', '服务返回了无法解析的数据', {
        status: response.status,
        code: 'bad_json',
        method,
        path: String(path || ''),
        request_id: responseId,
      });
      throw new ApiError('服务返回了无法解析的数据。', {
        status: response.status, requestId: responseId, code: 'bad_json',
      });
    }
  }
  if (!response.ok) {
    const code = data?.error || `http_${response.status}`;
    const friendly = {
      unauthorized: '访问口令无效或尚未设置，请打开「云端服务器设置」输入访问口令。',
      session_not_found: '会话已失效，请重新开始。',
      question_not_found: '这道题已失效，请获取下一题。',
      answer_too_long: '答案太长，请缩短后重试。',
      debug_disabled: '后端调试未开启。',
      csrf_or_local_required: '页面可能已过期，或来源不受信任。请刷新页面后重试，并确认从 127.0.0.1 打开。',
      rate_limited: '操作太频繁，请稍后再试。',
      invalid_api_key_length: 'API Key 长度不正确（需要 8–300 个字符）。',
      invalid_api_key: 'API Key 格式不正确，请检查是否包含换行或制表符。',
      empty_api_key: 'API Key 不能为空。',
      confirm_required: '需要确认后才能继续。',
      secrets_unavailable: '后端密钥存储不可用，请检查 data 目录权限。',
      not_found: '接口不存在或后端版本过旧，请重启应用后刷新页面。',
      internal_error: '后端内部错误，请开启调试模式查看日志。',
      llm_json_parse: 'AI 返回格式异常，请重试或缩短单次文本长度。',
      llm_output_truncated: 'AI 单次输出被截断，请重试或拆小篇幅后再试。',
      llm_schema_invalid: 'AI 返回字段不完整，请重试。',
      llm_timeout: 'AI 响应超时，请检查代理连接或稍后重试。',
      llm_unavailable: '未配置可用的 AI 密钥，请前往「设置」页配置 Gemini 或 DeepSeek Key。',
      llm_daily_limit: '今日 AI Token 用量已达上限，可在「设置」调整或明日再试。',
      llm_rate_limited: 'AI 请求过于频繁，请稍等几秒再试。',
      llm_circuit_open: 'AI 接口暂时熔断保护中，请 1 分钟后再试。',
      gemini_key_required_for_photo: '截图识别需要配置可用的 Gemini API Key（DeepSeek 暂不支持看图）。',
    }[code] || '请求失败，请重试。';
    captureClientError('api', friendly, {
      status: response.status,
      code,
      detail: data?.detail || '',
      method,
      path: String(path || ''),
      request_id: responseId,
    });
    throw new ApiError(friendly, { status: response.status, requestId: responseId, code });
  }
  return { data, requestId: responseId };
}

export function get(path, opts) {
  return api(path, { ...opts, method: 'GET' });
}

export function post(path, body, opts) {
  return api(path, { ...opts, method: 'POST', body });
}
