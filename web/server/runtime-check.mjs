/**
 * P14：启动期运行环境与网络暴露守卫。
 * - 校验 Node.js >= 22.5（内置 node:sqlite 所需最低版本）；
 * - 校验非回环监听地址（如 0.0.0.0）必须显式设置 ALLOW_LAN=1；
 * - 校验数据目录可创建/可写，失败给出可执行中文提示而非裸堆栈。
 */
import fs from 'node:fs';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);

export function checkNodeVersion(versionStr = process.versions.node) {
  const parts = String(versionStr || '').split('.').map((n) => Number(n) || 0);
  const [major = 0, minor = 0] = parts;
  const ok = major > 22 || (major === 22 && minor >= 5);
  return {
    ok,
    major,
    minor,
    version: String(versionStr || ''),
    message: ok
      ? null
      : `当前 Node.js 版本为 v${versionStr}，本项目依赖内置 node:sqlite，请升级到 Node.js >= 22.5。`,
  };
}

export function checkHostSafety(host = '127.0.0.1', env = process.env) {
  const normalized = String(host || '127.0.0.1').trim().toLowerCase();
  if (LOOPBACK_HOSTS.has(normalized)) return { ok: true, lan: false, message: null };
  const allowed = env?.ALLOW_LAN === '1' || env?.ALLOW_LAN === 'true';
  if (allowed) return { ok: true, lan: true, message: null };
  return {
    ok: false,
    lan: true,
    message: `拒绝在未授权情况下监听非本机地址 "${host}"。若确需局域网访问，请显式设置环境变量 ALLOW_LAN=1（注意：/admin 仍仅限本机回环访问）。`,
  };
}

export function checkDataDirWritable(dataDir) {
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.accessSync(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    return { ok: true, message: null };
  } catch (error) {
    return {
      ok: false,
      message: `数据目录不可读写（${dataDir}）：${error.message}`,
    };
  }
}

export function verifyRuntime({
  host = '127.0.0.1',
  dataDir,
  env = process.env,
  nodeVersion = process.versions.node,
} = {}) {
  const nodeCheck = checkNodeVersion(nodeVersion);
  if (!nodeCheck.ok) return { ok: false, reason: 'node_version', message: nodeCheck.message };

  const hostCheck = checkHostSafety(host, env);
  if (!hostCheck.ok) return { ok: false, reason: 'lan_blocked', message: hostCheck.message };

  if (dataDir) {
    const dirCheck = checkDataDirWritable(dataDir);
    if (!dirCheck.ok) return { ok: false, reason: 'data_dir', message: dirCheck.message };
  }

  return { ok: true, reason: null, message: null, lan: hostCheck.lan };
}
