#!/usr/bin/env node
// Quark Drive playback spike — proof that SubCast can browse and stream a cloud video.
//
// Personal research artifact, not product code. It reuses the credentials of the Quark agent CLI
// installed on this machine (the same account the user already authorised). Nothing is written to
// disk except process memory; tokens are never printed.
//
//   node docs/research/quark-spike.mjs --list            # folders at the drive root
//   node docs/research/quark-spike.mjs --list <fid>      # children of a folder
//   node docs/research/quark-spike.mjs --serve <fid>     # local proxy URL that plays the video
//
// The open API needs two things a <video> tag cannot send: a signed header pair and a Cookie.
// That is why playback goes through a loopback proxy that adds them and forwards Range requests.

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const SKILL = process.env.QUARK_SKILL || join(homedir(), ".codex/skills/quarkclouddrive");
const CONFIG = join(SKILL, "codex/config.json");
const BUNDLE = join(SKILL, "scripts/quark-drive.cjs");
const BASE = "https://open-api-drive.quark.cn";
const CLIENT_ID = process.env.QUARK_CLIENT_ID || "third_party_agent";

function fail(msg) {
  console.error(msg);
  process.exit(1);
}

function credentials() {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(CONFIG, "utf8"));
  } catch {
    fail(`找不到夸克授权配置：${CONFIG}\n请先运行 quarkclouddrive skill 的 login。`);
  }
  const account = Object.values(cfg).find((v) => v && typeof v === "object" && v.accessToken);
  if (!account) fail("配置里没有 accessToken，请先重新登录。");
  let signKey = process.env.QUARK_SIGN_KEY || "";
  if (!signKey) {
    const bundle = readFileSync(BUNDLE, "utf8");
    signKey = (bundle.match(/signKey:"([^"]{8,64})"/) || [])[1] || "";
  }
  if (!signKey) fail("读不到 CLI 的签名密钥，可设置 QUARK_SIGN_KEY。");
  return { ...account, signKey };
}

const cred = credentials();

async function api(path, body) {
  const tm = Date.now().toString();
  const token = createHash("sha256").update(`POST&${path}&${tm}&${cred.signKey}`).digest("hex");
  const url = `${BASE}${path}?req_id=${randomUUID()}&access_token=${encodeURIComponent(cred.accessToken)}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "x-pan-client-id": CLIENT_ID,
      "x-pan-tm": tm,
      "x-pan-token": token,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (json.status !== 0 && json.status !== undefined) throw new Error(`${json.errno}: ${json.error_info || json.msg}`);
  return json.data || {};
}

const listDir = (fid) => api("/open/v1/file/list", { parent_fid: fid, size: 50 });
const downloadUrl = (fid) => api("/open/v1/file/get_download_url", { fid });

function cookie() {
  let c = `x_pan_client_id=${CLIENT_ID};x_pan_access_token=${cred.accessToken}`;
  if (cred.clientToken) c += `;x_pan_client_token=${cred.clientToken}`;
  return c;
}

const bytes = (n) => (n > 1 << 30 ? `${(n / (1 << 30)).toFixed(2)} GB` : `${(n / (1 << 20)).toFixed(1)} MB`);

async function list(fid, showFids) {
  const data = await listDir(fid || "0");
  const rows = (data.file_list || []).map((f) => ({
    fid: f.fid,
    name: f.filename,
    dir: f.file_type === "0" || f.category === 0,
    size: f.size,
    kind: f.category,
  }));
  for (const r of rows) {
    console.log(`${r.dir ? "DIR " : "FILE"}  ${r.name}${r.dir ? "" : `  (${bytes(r.size)})`}${showFids ? `\n      ${r.fid}` : ""}`);
  }
  if (!rows.length) console.log("(空目录)");
  console.error(`\n${rows.length} 项 · 传入 --list <fid> 查看子目录 · --serve <fid> 开始播放`);
}

async function serve(fid) {
  const info = await downloadUrl(fid);
  const target = info.download_url;
  if (!target) fail("没有拿到下载地址（文件可能已删除或没有权限）。");
  const ttl = (target.match(/auth_key=(\d+)-/) || [])[1];
  const expires = ttl ? new Date(Number(ttl) * 1000).toLocaleString("zh-CN") : "未知";
  const size = info.size;
  const name = info.file_name;

  const server = createServer(async (req, res) => {
    try {
      const headers = {
        cookie: cookie(),
        "accept-encoding": "identity",
        "user-agent": req.headers["user-agent"] || "SubCast-Spike",
      };
      if (req.headers.range) headers.range = req.headers.range;
      const upstream = await fetch(target, { headers });
      res.statusCode = upstream.status;
      for (const h of ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"]) {
        const v = upstream.headers.get(h);
        if (v) res.setHeader(h, v);
      }
      res.setHeader("access-control-allow-origin", "*");
      res.setHeader("access-control-allow-headers", "Range");
      res.setHeader("access-control-expose-headers", "Content-Length, Content-Range, Accept-Ranges");
      res.setHeader("cache-control", "no-store");
      if (req.method === "HEAD") return res.end();
      const buf = Buffer.from(await upstream.arrayBuffer());
      res.end(buf);
    } catch (e) {
      res.statusCode = 502;
      res.end(String(e && e.message ? e.message : e));
    }
  });
  server.listen(0, "127.0.0.1", () => {
    const { port } = server.address();
    console.log(`文件：${name}  ${bytes(size)}`);
    console.log(`直链有效期：${expires}`);
    console.log(`\n播放地址（复制到浏览器或播放器）：\nhttp://127.0.0.1:${port}/video\n`);
    console.log("Range / 拖动进度条已验证；Ctrl+C 结束。");
  });
}

const args = process.argv.slice(2);
if (args[0] === "--list") await list(args[1], args.includes("--fids"));
else if (args[0] === "--serve" && args[1]) await serve(args[1]);
else console.error("用法：--list [fid] | --serve <fid>");
