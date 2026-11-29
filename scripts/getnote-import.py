#!/usr/bin/env python3
"""Import a Get笔记 (biji.com) transcript into SubCast.

Get笔记 transcribes a podcast/video link on its own servers and keeps the verbatim text, with a
`[mm:ss - mm:ss]` stamp on every line, at `getnote note original`. This script saves the episode's
link as a note, waits for that transcription, parses it into SubCast's segments and writes it into
the local library — so the episode gets subtitles, a guide and Q&A without running a local model.

    scripts/getnote-import.py <episode-id|url> [--note <note-id>] [--force] [--db <path>]

Requires the `getnote` CLI, logged in (GETNOTE_API_KEY). The first run saves the episode's link as
one note in the user's notebook and remembers its id in `blobs(kind='getnote-note')`, so later runs
reuse that note instead of piling up duplicates. `--note` overrides the remembered id.
"""
import argparse
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
import time

DATA = os.path.expanduser("~/Library/Application Support/ai.qiaomu.subcast")
DEFAULT_DB = os.path.join(DATA, "subcast.db")
STAMP = re.compile(r"^\[(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\s*-\s*(\d{1,3}):([0-5]\d)(?::([0-5]\d))?\]\s*(.*)$")


def run(*args, timeout=180):
    p = subprocess.run(["getnote", *args, "-o", "json"], capture_output=True, text=True, timeout=timeout)
    out = p.stdout.strip()
    if not out:
        raise SystemExit(f"getnote {' '.join(args)} 没有输出：{p.stderr.strip()[:200]}")
    start = out.find("{")
    try:
        return json.loads(out[start:]) if start >= 0 else {}
    except json.JSONDecodeError:
        raise SystemExit(f"getnote {' '.join(args)} 返回的不是 JSON：{out[:200]}")


def secs(a, b, c=None):
    """`mm:ss` → 2 groups; `h:mm:ss` → 3 groups (Get笔记 drops the hour's leading zero)."""
    if c is None:
        return int(a) * 60 + int(b)
    return int(a) * 3600 + int(b) * 60 + int(c)


def parse(text):
    """`[00:11 - 00:13] 大家好` per line → SubCast segments. Anything else is ignored."""
    segments = []
    for line in text.splitlines():
        m = STAMP.match(line.strip())
        if not m:
            continue
        start, end, body = secs(m[1], m[2], m[3]), secs(m[4], m[5], m[6]), m[7].strip()
        if not body:
            continue
        segments.append({"start": float(start), "end": float(max(end, start + 1)), "text": body})
    return segments


def episode(db, key):
    con = sqlite3.connect(db)
    row = con.execute("select id, title, link, duration from episodes where id=?1", (key,)).fetchone()
    if not row:
        row = con.execute(
            "select id, title, link, duration from episodes where link like ?1 order by published desc limit 1",
            (f"%{key}%",),
        ).fetchone()
    con.close()
    if not row:
        raise SystemExit(f"库里没有这一集：{key}")
    return row


def transcribe(link, title, key):
    """Saves the link as a note and returns its id once Get笔记 has finished."""
    saved = run("save", link, "--title", f"SubCast 转写：{title}", "--idempotency-key", f"subcast-{key}")
    if not saved.get("success"):
        raise SystemExit(f"保存链接失败：{saved.get('error')}")
    data = saved.get("data") or {}
    note = (data.get("note") or {}).get("id") or data.get("note_id")
    task = data.get("task_id")
    if not task:
        # Pages Get笔记 can read instantly come back as a finished note, with no task to poll.
        if note:
            return note
        raise SystemExit(f"保存链接失败：{data}")
    deadline = time.time() + 420
    while time.time() < deadline:
        t = run("task", task).get("data") or {}
        if t.get("status") == "success":
            return t.get("note_id") or note
        if t.get("status") == "failed":
            raise SystemExit(f"Get笔记 处理失败：{t.get('error_msg') or t}")
        time.sleep(5)
    raise SystemExit("等待 Get笔记 转写超时（7 分钟），稍后可用 --note 复用这一条笔记")


def remembered_note(con, ep_id):
    row = con.execute("select data from blobs where episode_id=?1 and kind='getnote-note'", (ep_id,)).fetchone()
    return row[0] if row and row[0] else None


def remember_note(con, ep_id, note):
    con.execute("insert or replace into blobs(episode_id,kind,data) values(?1,'getnote-note',?2)", (ep_id, note))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("episode", help="SubCast 里的 episode id、小宇宙 episode id 或完整链接")
    ap.add_argument("--note", help="已有的 Get笔记 id（不重复创建笔记）")
    ap.add_argument("--force", action="store_true", help="已有字幕时也覆盖")
    ap.add_argument("--db", default=DEFAULT_DB)
    a = ap.parse_args()

    ep_id, title, link, duration = episode(a.db, a.episode)
    con = sqlite3.connect(a.db)
    have = con.execute("select source, length(segments) from transcripts where episode_id=?1", (ep_id,)).fetchone()
    con.close()
    if have and not a.force:
        raise SystemExit(f"这一集已有字幕（source={have[0]}，{have[1]} 字节）；要覆盖请加 --force")
    if not link:
        raise SystemExit("这一集没有链接，Get笔记 无从转写")

    con = sqlite3.connect(a.db)
    note = a.note or remembered_note(con, ep_id)
    con.close()
    note = note or transcribe(link, title, ep_id)
    original = run("note", "original", note).get("data") or {}
    segments = parse(original.get("original") or "")
    if not segments:
        raise SystemExit("这条笔记没有带时间戳的逐字稿：这个链接不是音视频页面（文章页只有正文/摘要），换一集试试")
    covered = segments[-1]["end"]
    print(f"笔记 {note}：{len(segments)} 句，覆盖 {covered/60:.0f} 分钟" + (f" / 全片 {duration/60:.0f} 分钟" if duration else ""))

    shutil.copy2(a.db, a.db + ".bak")
    con = sqlite3.connect(a.db)
    con.execute(
        "INSERT OR REPLACE INTO transcripts(episode_id,source,language,segments,created_at) VALUES(?1,?2,?3,?4,?5)",
        (ep_id, "getnote", "zh", json.dumps(segments, ensure_ascii=False), int(time.time() * 1000)),
    )
    remember_note(con, ep_id, note)
    con.execute("delete from blobs where episode_id=?1 and kind in ('summary','summary-from')", (ep_id,))
    con.commit()
    con.close()
    print(f"已写入 {ep_id}（备份：{a.db}.bak）")


if __name__ == "__main__":
    sys.exit(main())
