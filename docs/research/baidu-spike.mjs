#!/usr/bin/env node
// Baidu Netdisk playback spike — the second CloudProvider behind the same shape as
// quark-spike.mjs: list a folder, resolve a direct link, then stream it through a loopback
// proxy that adds the headers a <video> tag cannot send.
//
// Personal research artifact, not product code.
//
// Auth: an official Open Platform access token (personal-use app, scope=basic,netdisk).
//   BAIDU_ACCESS_TOKEN=... node docs/research/baidu-spike.mjs --list /
//   or put {"access_token":"...","expires_at":1780000000000} in
//   ~/.config/subcast/baidu-token.json
//
//   node docs/research/baidu-spike.mjs --list [dir]
//   node docs/research/baidu-spike.mjs --serve <fs_id>
//   node docs/research/baidu-spike.mjs --check
//
// Baidu needs three things a browser cannot supply: access_token on the dlink, a fixed
// User-Agent, and Range forwarding. Same conclusion as Quark: playback must be proxied.

import { createServer } from "node:http";
import { readFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const LIST_API = "https://pan.baidu.com/rest/2.0/xpan/file";
const META_API = "https://pan.baidu.com/rest/2.0/xpan/multimedia";
const USER_AGENT = "pan.baidu.com";
const TOKEN_FILE = process.env.BAIDU_TOKEN_FILE || join(homedir(), ".config/subcast/baidu-token.json");

function fail(message) {
  console.error(message);
  process.exit(1);
}

function loadToken() {
  if (process.env.BAIDU_ACCESS_TOKEN) return process.env.BAIDU_ACCESS_TOKEN.trim();
  if (!existsSync(TOKEN_FILE)) {
    fail(
      `缺少百度 access_token。\n` +
        `  A. 临时：BAIDU_ACCESS_TOKEN=xxx node docs/research/baidu-spike.mjs --list /\n` +
        `  B. 长期：写入 ${TOKEN_FILE}，格式 {"access_token":"...","expires_at":<ms>}\n` +
        `token 来自百度网盘开放平台的「个人使用」应用授权，不是账号密码。`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
  } catch (error) {
    fail(`读不了 ${TOKEN_FILE}：${error.message}`);
  }
  const token = parsed.access_token || parsed.accessToken;
  if (!token) fail(`${TOKEN_FILE} 里没有 access_token`);
  if (parsed.expires_at && Date.now() > parsed.expires_at) {
    console.error("提示：本地记录的 expires_at 已过期，仍会尝试请求；失败就重新授权。");
  }
  return token;
}

const token = loadToken();

async function getJson(url) {
  const response = await fetch(url, {
    headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
  });
  const text = await response.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    fail(`接口返回的不是 JSON（HTTP ${response.status}）：${text.slice(0, 200)}`);
  }
  return { status: response.status, json };
}

function checkErrno(json, where) {
  // errno 0 = ok. -6 = auth failed, 31066 = file not found, 12 = exists.
  if (json.errno !== undefined && json.errno !== 0) {
    fail(`${where} 失败：errno=${json.errno} ${json.errmsg || ""}`.trim());
  }
}

function humanSize(bytes) {
  if (!Number.isFinite(bytes)) return "-";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

async function list(dir = "/") {
  const url =
    `${LIST_API}?method=list&access_token=${encodeURIComponent(token)}` +
    `&dir=${encodeURIComponent(dir)}&web=1&limit=1000&order=name`;
  const { json } = await getJson(url);
  checkErrno(json, `列目录 ${dir}`);
  const entries = json.list || [];
  if (!entries.length) {
    console.log(`${dir} 下没有内容（或该目录未被授权）。`);
    return;
  }
  console.log(`${dir} 共 ${entries.length} 项：`);
  for (const entry of entries) {
    const kind = entry.isdir === 1 ? "DIR " : "FILE";
    const extra = entry.isdir === 1 ? "" : `  ${humanSize(Number(entry.size))}`;
    console.log(`  ${kind}  ${entry.server_filename}${extra}  fs_id=${entry.fs_id}`);
  }
  const videos = entries.filter((entry) => entry.isdir !== 1 && /\.(mp4|mkv|mov|m4v|webm|flv|avi|ts)$/i.test(entry.server_filename || ""));
  if (videos.length) {
    console.log(`\n可播放的视频 ${videos.length} 个，例如：`);
    console.log(`  node docs/research/baidu-spike.mjs --serve ${videos[0].fs_id}`);
  }
}

async function resolveDlink(fsId) {
  const url =
    `${META_API}?method=filemetas&access_token=${encodeURIComponent(token)}` +
    `&dlink=1&fsids=${encodeURIComponent(`[${fsId}]`)}`;
  const { json } = await getJson(url);
  checkErrno(json, `取直链 fs_id=${fsId}`);
  const info = (json.list || [])[0];
  if (!info) fail(`fs_id=${fsId} 没有返回元信息`);
  if (!info.dlink) fail(`fs_id=${fsId} 没有 dlink，可能该文件类型不支持直接播放`);
  return info;
}

async function check() {
  const { status, json } = await getJson(
    `${LIST_API}?method=list&access_token=${encodeURIComponent(token)}&dir=${encodeURIComponent("/")}&web=1&limit=1`,
  );
  console.log(`list 端点 HTTP ${status}，errno=${json.errno} ${json.errmsg || ""}`.trim());
  checkErrno(json, "鉴权检查");
  console.log("token 可用。");
}

async function serve(fsId) {
  const info = await resolveDlink(fsId);
  const dlink = info.dlink.includes("access_token=")
    ? info.dlink
    : `${info.dlink}${info.dlink.includes("?") ? "&" : "?"}access_token=${encodeURIComponent(token)}`;
  console.log(`文件：${info.server_filename}  ${humanSize(Number(info.size))}`);
  console.log(`直链有效期由百度控制（通常数小时），过期后重启本进程即可。`);

  const server = createServer(async (request, response) => {
    try {
      const headers = { "User-Agent": USER_AGENT };
      if (request.headers.range) headers.Range = request.headers.range;
      const upstream = await fetch(dlink, { headers, redirect: "follow" });
      const passthrough = {};
      for (const key of ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"]) {
        const value = upstream.headers.get(key);
        if (value) passthrough[key] = value;
      }
      response.writeHead(upstream.status, passthrough);
      if (!upstream.body) return response.end();
      for await (const chunk of upstream.body) response.write(chunk);
      response.end();
    } catch (error) {
      response.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      response.end(`代理失败：${error.message}`);
    }
  });

  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    const url = `http://127.0.0.1:${port}/video.mp4`;
    console.log(`\n播放地址：${url}`);
    console.log(`把这段地址填进播放器，或在浏览器打开验证。Ctrl+C 结束。`);
  });
}

const [flag, argument] = process.argv.slice(2);
if (flag === "--list") await list(argument || "/");
else if (flag === "--serve") {
  if (!argument) fail("用法：--serve <fs_id>");
  await serve(argument);
} else if (flag === "--check") await check();
else {
  console.log("用法：");
  console.log("  node docs/research/baidu-spike.mjs --list [目录]");
  console.log("  node docs/research/baidu-spike.mjs --serve <fs_id>");
  console.log("  node docs/research/baidu-spike.mjs --check");
}
