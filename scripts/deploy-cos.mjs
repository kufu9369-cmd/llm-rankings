#!/usr/bin/env node
/**
 * 将静态网站文件上传到腾讯云 COS（白名单上传，绝不删除或修改桶内其他文件）
 *
 * 关键细节：
 *  - 每个对象显式设置 ContentDisposition: 'inline'（对自定义域名/CDN 源站友好）
 *    注意：2024 年后创建的桶，COS 默认域名（cos / cos-website）会在 GET 请求强制加
 *    x-cos-force-download: true 并返回 attachment，浏览器直接访问需绑自定义域名/CDN 域名。
 *  - HTML 与 data/rankings.json 设置 Cache-Control: no-cache, must-revalidate（配合 ETag 可走 304 省流量）
 *  - 静态资源设置短缓存（5 分钟），保证发版后及时生效
 *
 * 凭证来源（按优先级）：
 *  1. 环境变量：COS_SECRET_ID / COS_SECRET_KEY（或 TENCENT_COS_SECRET_ID / TENCENT_COS_SECRET_KEY），可选 COS_TOKEN
 *  2. 本机已登录的 WorkBuddy「腾讯云 COS」连接器：tencentcloud-cos-oauth 临时密钥（仅内存使用，不落盘）
 *
 * 用法：
 *   node scripts/deploy-cos.mjs                         # 上传全部网站白名单文件
 *   node scripts/deploy-cos.mjs --data-only             # 只上传 data/rankings.json（日常定时刷新推荐）
 *   node scripts/deploy-cos.mjs --dry-run               # 只打印将上传的文件，不实际上传
 *   node scripts/deploy-cos.mjs --bucket xxx --region ap-shanghai --prefix my-site
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const COS = require('cos-nodejs-sdk-v5');

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const SITE_FILES = [
  'index.html',
  '404.html',
  'styles.css',
  'app.js',
  'favicon.svg',
  'robots.txt',
  'data/rankings.json',
];

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const key = a.slice(2);
    const next = argv[i + 1];
    if (!next || next.startsWith('--')) out[key] = true;
    else { out[key] = next; i++; }
  }
  return out;
}
const args = parseArgs(process.argv);

const Bucket = args.bucket || process.env.COS_BUCKET || process.env.TENCENT_COS_BUCKET || '6775-gu-d9ghrqa3s8b3816cf-1509886618';
const Region = args.region || process.env.COS_REGION || process.env.TENCENT_COS_REGION || 'ap-shanghai';
const prefixRaw = String(args.prefix ?? process.env.COS_PREFIX ?? '').replace(/^\/+|\/+$/g, '');
const dataOnly = Boolean(args['data-only']);
const dryRun = Boolean(args['dry-run']);

if (!Bucket) {
  console.error('缺少存储桶名称：请设置环境变量 COS_BUCKET 或传入 --bucket <名称-APPID>');
  process.exit(2);
}

function getOauthCredential() {
  const isWin = process.platform === 'win32';
  const cmd = isWin ? 'tencentcloud-cos-oauth.cmd' : 'tencentcloud-cos-oauth';
  const r = spawnSync(cmd, ['credential', '--json'], {
    env: {
      ...process.env,
      TENCENT_COS_CREDENTIAL_CONTEXT: JSON.stringify({ entry: 'cos', action: 'putObject' }),
    },
    encoding: 'utf8',
    shell: isWin,
  });
  try {
    const j = JSON.parse(r.stdout || '{}');
    if (j.success && j.secretId && j.secretKey) {
      return { SecretId: j.secretId, SecretKey: j.secretKey, SecurityToken: j.sessionToken || undefined, source: 'oauth-sts' };
    }
  } catch { /* fall through */ }
  return null;
}

function getCredentials() {
  const SecretId = process.env.COS_SECRET_ID || process.env.TENCENT_COS_SECRET_ID;
  const SecretKey = process.env.COS_SECRET_KEY || process.env.TENCENT_COS_SECRET_KEY;
  if (SecretId && SecretKey) {
    return {
      SecretId, SecretKey,
      SecurityToken: process.env.COS_TOKEN || process.env.TENCENT_COS_TOKEN || undefined,
      source: 'env',
    };
  }
  const oauth = getOauthCredential();
  if (oauth) return oauth;
  return null;
}

const creds = getCredentials();
if (!creds) {
  console.error('未找到可用凭证：请设置 COS_SECRET_ID / COS_SECRET_KEY，或在 WorkBuddy 中连接「腾讯云COS」连接器。');
  process.exit(1);
}

const files = (dataOnly ? ['data/rankings.json'] : SITE_FILES).filter(f => {
  const full = path.join(ROOT, f);
  if (!fs.existsSync(full)) {
    console.warn(`[跳过] 本地文件不存在：${f}`);
    return false;
  }
  return true;
});

console.log(`目标桶：${Bucket} (${Region})，前缀：${prefixRaw || '(根目录)'}，凭证来源：${creds.source}`);
console.log(`准备上传 ${files.length} 个白名单文件${dataOnly ? '（仅数据模式）' : ''}：${files.join(', ')}`);
if (dryRun) process.exit(0);

const cos = new COS({ SecretId: creds.SecretId, SecretKey: creds.SecretKey, SecurityToken: creds.SecurityToken });

function putFile(file) {
  const ext = path.extname(file).toLowerCase();
  const isData = file === 'data/rankings.json';
  const isHtml = ext === '.html';
  const cacheControl = (isHtml || isData)
    ? 'no-cache, max-age=0, must-revalidate'
    : 'public, max-age=300, stale-while-revalidate=3600';
  const localPath = path.join(ROOT, file);
  const Key = prefixRaw ? `${prefixRaw}/${file}` : file;
  return new Promise((resolve, reject) => {
    cos.putObject({
      Bucket,
      Region,
      Key,
      Body: fs.readFileSync(localPath),
      ContentType: MIME[ext] || 'application/octet-stream',
      CacheControl: cacheControl,
      ContentDisposition: 'inline',
    }, (err, data) => err ? reject(Object.assign(err, { key: Key })) : resolve({ Key, data }));
  });
}

let okCount = 0;
for (const file of files) {
  try {
    const { Key } = await putFile(file);
    okCount++;
    console.log(`  ✓ 已上传 ${Key}`);
  } catch (e) {
    console.error(`  ✗ 上传失败 ${e.key}：${e.code || e.message}`);
    process.exitCode = 1;
  }
}

if (process.exitCode) {
  console.error('部分文件上传失败，请检查密钥权限与网络。');
  process.exit(1);
}

const siteUrl = `https://${Bucket}.cos-website.${Region}.myqcloud.com/${prefixRaw ? prefixRaw + '/' : ''}`;
console.log(`\n全部上传成功（${okCount}/${files.length}）。`);
console.log(`COS 静态网站地址：${siteUrl}`);

// 线上探活（使用 Range GET 只取首字节，读取真实 GET 响应头）
const checkUrl = dataOnly ? `${siteUrl}data/rankings.json` : siteUrl;
try {
  const r = await fetch(checkUrl, { cache: 'no-store', headers: { Range: 'bytes=0-0' }, signal: AbortSignal.timeout(20000) });
  const forceDownload = r.headers.get('x-cos-force-download');
  const disposition = r.headers.get('content-disposition');
  console.log(`线上探活 ${checkUrl} -> HTTP ${r.status}, content-type=${r.headers.get('content-type')}, disposition=${disposition}, x-cos-force-download=${forceDownload}`);
  if (disposition?.includes('attachment') || forceDownload === 'true') {
    console.log('提示：当前 COS 默认域名在 GET 请求会强制下载（腾讯云 2024 年安全策略），绑定自定义 CDN/源站域名后可在浏览器直接打开。');
  }
} catch (e) {
  console.warn(`线上探活请求未完成（不影响已上传结果）：${e.message}`);
}
