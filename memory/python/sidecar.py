#!/usr/bin/env python
"""Line-delimited JSON bridge between the BB plugin and Mnemosyne.

One process serves every scope (bot or project); each scope is one Mnemosyne
bank (its own SQLite file), so banks cannot see each other's memories.

Protocol: one JSON object per stdin line {"id", "op", "args"}; one JSON object
per stdout line {"id", "ok", "result" | "error"}. The first stdout line is
{"event": "ready"}.

Mnemosyne's working-memory recall is lexical-first: embeddings only re-rank rows
that already matched a keyword. `recall` therefore also runs a cosine-similarity
pass over the bank's active memories so paraphrased queries still find things.
"""
import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import traceback
from datetime import datetime

# Keep the protocol channel clean: anything libraries print goes to stderr.
_proto = os.fdopen(os.dup(1), "w", encoding="utf-8", newline="\n")
os.dup2(2, 1)
sys.stdout = sys.stderr

BANK_NAME = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
SEMANTIC_MIN = 0.64  # bge-small cosine: related text lands at 0.65-0.8, unrelated ~0.45
SEMANTIC_BAND = 0.10  # only keep hits close to the best one
MAX_SCAN = 3000  # newest active memories embedded per bank for the semantic pass
MAX_CONTENT = 2000
KEYWORD_MIN = 0.45  # a keyword-only hit under this is noise once anything matched by meaning
EMBEDDING_MODEL = "BAAI/bge-small-en-v1.5"
KEEP_HOURS = 24 * 365 * 50  # working-memory retention: effectively forever
SLEEP_AFTER_HOURS = 24 * 7  # a memory is summarised once it is this old
SLEEP_MODEL = os.environ.get("FORGE_SLEEP_MODEL") or "claude-haiku-5-5"
SLEEP_CONTEXT_TOKENS = 12000

# Mnemosyne's own write filter does not catch common credentials, so screen here.
SECRET_PATTERNS = [
    re.compile(r"\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}"),
    re.compile(r"\bgh[pousr]_[A-Za-z0-9]{20,}"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}"),
    re.compile(r"\bAIza[0-9A-Za-z_-]{30,}"),
    re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}"),
    re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----"),
    re.compile(r"(?i)\b(?:password|passwd|secret|api[_ -]?key|token)\b\s*[:=]\s*\S{8,}"),
]
SECRET_REASON = (
    "Not saved: it looks like it contains a credential or secret. "
    "Store the fact without the sensitive value (e.g. 'the Stripe key lives in the password vault')."
)

_banks = {}
_vectors = {}  # (bank, memory id) -> (content hash, unit vector)


def send(obj):
    _proto.write(json.dumps(obj, ensure_ascii=False) + "\n")
    _proto.flush()


def log(message):
    sys.stderr.write(f"[sidecar] {message}\n")


def bank(name):
    if not isinstance(name, str) or not BANK_NAME.match(name):
        raise ValueError("invalid bank name")
    memory = _banks.get(name)
    if memory is None:
        from mnemosyne import Mnemosyne
        from mnemosyne.core import beam

        beam.WORKING_MEMORY_TTL_HOURS = KEEP_HOURS
        memory = _banks[name] = Mnemosyne(bank=name)
        restore_trimmed(name, memory)
    return memory


def restore_trimmed(name, memory):
    """Restore any rows previously trimmed from working_memory that remain in memories."""
    conn = memory.beam.conn
    cursor = conn.execute(
        "INSERT INTO working_memory (id, content, source, timestamp, session_id, importance, metadata_json, created_at) "
        "SELECT m.id, m.content, m.source, m.timestamp, m.session_id, m.importance, m.metadata_json, "
        "COALESCE(m.created_at, m.timestamp) FROM memories m "
        "WHERE NOT EXISTS (SELECT 1 FROM working_memory w WHERE w.id = m.id)"
    )
    conn.commit()
    if cursor.rowcount > 0:
        log(f"{name}: restored {cursor.rowcount} memories previously trimmed")


def clamp(value, low, high, default):
    try:
        number = float(value)
    except (TypeError, ValueError):
        return default
    return max(low, min(high, number))


def looks_secret(text):
    return any(pattern.search(text) for pattern in SECRET_PATTERNS)


def digest(text):
    return hashlib.sha1(text.encode("utf-8")).hexdigest()


def unit(vector):
    import numpy as np

    array = np.asarray(vector, dtype=float).ravel()
    norm = float(np.linalg.norm(array))
    return array / norm if norm else array


def active_rows(memory, limit):
    now = datetime.now().isoformat()
    return memory.beam.conn.execute(
        "SELECT id, content, importance, timestamp, source FROM working_memory "
        "WHERE superseded_by IS NULL AND (valid_until IS NULL OR valid_until > ?) "
        "ORDER BY timestamp DESC LIMIT ?",
        (now, limit),
    ).fetchall()


def ensure_vectors(name, rows):
    """Cache a unit vector per row. False when embeddings are unavailable."""
    from mnemosyne.core import embeddings

    if not embeddings.available():
        return False
    stale = [r for r in rows if _vectors.get((name, r[0]), (None,))[0] != digest(r[1])]
    memory = _banks.get(name)
    if stale and memory is not None:
        try:
            for start in range(0, len(stale), 400):
                part = stale[start:start + 400]
                found = memory.beam.conn.execute(
                    "SELECT memory_id, embedding_json FROM memory_embeddings WHERE model = ? AND memory_id IN (%s)"
                    % ",".join("?" * len(part)),
                    [EMBEDDING_MODEL] + [r[0] for r in part],
                ).fetchall()
                by_id = {r[0]: r for r in part}
                for memory_id, embedding_json in found:
                    _vectors[(name, memory_id)] = (digest(by_id[memory_id][1]), unit(json.loads(embedding_json)))
        except Exception:
            log("stored vectors unavailable:" + chr(10) + traceback.format_exc())
        stale = [r for r in stale if _vectors.get((name, r[0]), (None,))[0] != digest(r[1])]
    for start in range(0, len(stale), 8):
        part = stale[start:start + 8]
        vectors = embeddings.embed([r[1] for r in part])
        if vectors is None:
            return False
        for row, vector in zip(part, vectors):
            _vectors[(name, row[0])] = (digest(row[1]), unit(vector))
    return True


def semantic_hits(memory, name, query, limit):
    """Rows whose embedding is close to the query, as (cosine, row) pairs."""
    from mnemosyne.core import embeddings

    rows = active_rows(memory, MAX_SCAN)
    if not ensure_vectors(name, rows):
        return [], "unavailable"
    query_vector = embeddings.embed_query(query)
    if query_vector is None or not rows:
        return [], "ok"
    query_vector = unit(query_vector)
    scored = sorted(
        ((float(_vectors[(name, r[0])][1] @ query_vector), r) for r in rows),
        key=lambda pair: -pair[0],
    )
    best = scored[0][0]
    if best < SEMANTIC_MIN:
        return [], "ok"
    keep = [p for p in scored if p[0] >= SEMANTIC_MIN and p[0] >= best - SEMANTIC_BAND]
    return keep[:limit], "ok"


def view(memory_id, content, importance, timestamp, score, match):
    return {
        "id": memory_id,
        "content": (content or "")[:MAX_CONTENT],
        "importance": importance,
        "timestamp": timestamp,
        "score": round(float(score), 3),
        "match": match,
    }


def op_ping(_args):
    from importlib.metadata import version

    return {"mnemosyne": version("mnemosyne-memory"), "banks": sorted(_banks)}


def op_warmup(_args):
    from mnemosyne.core import embeddings

    embeddings.embed_query("warmup")
    return {"embeddings": bool(embeddings.available())}


def op_remember(args):
    memory = bank(args["bank"])
    content = str(args["content"]).strip()
    if not content:
        raise ValueError("content is empty")
    if looks_secret(content):
        return {"stored": False, "reason": SECRET_REASON}
    memory_id = memory.remember(
        content,
        source=str(args.get("source") or "agent")[:80],
        importance=clamp(args.get("importance"), 0.0, 1.0, 0.6),
        scope="global",
    )
    if memory_id is None:
        return {
            "stored": False,
            "reason": "Mnemosyne's write filter rejected it as noise (for example terminal output or a trivial message). "
            "Rephrase it as a plain, self-contained fact.",
        }
    return {"stored": True, "id": memory_id}


def full_text(memory, ids):
    """Full text of active working memories by id."""
    ids = list(ids)
    if not ids:
        return {}
    rows = memory.beam.conn.execute(
        "SELECT id, content FROM working_memory WHERE superseded_by IS NULL AND id IN (%s)" % ",".join("?" * len(ids)),
        ids,
    ).fetchall()
    return {r[0]: r[1] or "" for r in rows}


def op_recall(args):
    memory = bank(args["bank"])
    name = args["bank"]
    query = str(args["query"]).strip()
    limit = int(clamp(args.get("limit"), 1, 20, 6))
    found = {}
    for row in memory.recall(query, top_k=limit) or []:
        found[row["id"]] = view(
            row["id"], row.get("content"), row.get("importance"), row.get("timestamp"),
            row.get("score", 0), "keyword",
        )
    semantic = "ok"
    try:
        hits, semantic = semantic_hits(memory, name, query, limit)
    except Exception:
        log("semantic pass failed:\n" + traceback.format_exc())
        hits, semantic = [], "error"
    for cosine, row in hits:
        existing = found.get(row[0])
        if existing:
            existing["score"] = max(existing["score"], round(cosine, 3))
        else:
            found[row[0]] = view(row[0], row[1], row[2], row[3], cosine, "semantic")
    # Re-read full text (Mnemosyne clips keyword hits at 500 chars) and exclude sleep summaries from recall.
    try:
        whole = full_text(memory, found)
        for memory_id in list(found):
            if memory_id in whole:
                found[memory_id]["content"] = whole[memory_id][:MAX_CONTENT]
            else:
                del found[memory_id]
    except Exception:
        log("full-text pass failed:\n" + traceback.format_exc())
    results = sorted(found.values(), key=lambda r: -r["score"])
    if results and results[0]["score"] >= SEMANTIC_MIN:
        results = [r for r in results if r["score"] >= KEYWORD_MIN]
    return {"results": results[:limit], "semantic": semantic}


def keep_history(name, memory_id, before, after):
    """Append a memory's previous text before an agent updates or forgets it."""
    try:
        root = os.path.join(os.environ.get("MNEMOSYNE_DATA_DIR") or tempfile.gettempdir(), "history")
        os.makedirs(root, exist_ok=True)
        entry = {"id": memory_id, "at": datetime.now().isoformat(timespec="seconds"), "before": before, "after": after}
        with open(os.path.join(root, name + ".jsonl"), "a", encoding="utf-8", newline="\n") as handle:
            handle.write(json.dumps(entry, ensure_ascii=False) + "\n")
    except Exception:
        log("history not written:\n" + traceback.format_exc())


def current_text(memory, memory_id):
    row = memory.beam.conn.execute("SELECT content FROM working_memory WHERE id = ?", (memory_id,)).fetchone()
    return row[0] if row else None


def op_update(args):
    memory = bank(args["bank"])
    content = args.get("content")
    importance = args.get("importance")
    if content is None and importance is None:
        raise ValueError("nothing to update")
    if content is not None and looks_secret(str(content)):
        return {"updated": False, "reason": SECRET_REASON}
    before = current_text(memory, args["id"]) if content is not None else None
    ok = memory.update(
        args["id"],
        content=str(content).strip() if content is not None else None,
        importance=clamp(importance, 0.0, 1.0, 0.6) if importance is not None else None,
    )
    if ok and before is not None and before != str(content).strip():
        keep_history(args["bank"], args["id"], before, str(content).strip())
    return {"updated": bool(ok)}


def op_forget(args):
    memory = bank(args["bank"])
    before = current_text(memory, args["id"])
    ok = bool(memory.forget(args["id"]))
    if ok and before is not None:
        keep_history(args["bank"], args["id"], before, None)
    return {"forgotten": ok}


def op_list(args):
    memory = bank(args["bank"])
    limit = int(clamp(args.get("limit"), 1, 200, 20))
    rows = active_rows(memory, limit)
    return {"results": [view(r[0], r[1], r[2], r[3], 0, "recent") for r in rows]}


def op_all(args):
    """Every active memory in full (no MAX_CONTENT clip), oldest first: Forge's gardener reads the whole bank."""
    memory = bank(args["bank"])
    rows = active_rows(memory, int(clamp(args.get("limit"), 1, 5000, 2000)))
    return {
        "results": [
            {"id": r[0], "content": r[1] or "", "importance": r[2], "timestamp": r[3], "source": r[4]}
            for r in reversed(rows)
        ]
    }


def op_stats(args):
    memory = bank(args["bank"])
    count = memory.beam.conn.execute(
        "SELECT COUNT(*) FROM working_memory WHERE superseded_by IS NULL"
    ).fetchone()[0]
    return {"memories": int(count), "database": str(memory.get_stats().get("database", ""))}


def project_2d(name, rows):
    """PCA of the rows' embeddings, each axis scaled to [-1, 1]. None when unavailable."""
    import numpy as np

    if len(rows) < 2 or not ensure_vectors(name, rows):
        return None
    matrix = np.stack([_vectors[(name, r[0])][1] for r in rows])
    matrix = matrix - matrix.mean(axis=0)
    _u, _s, components = np.linalg.svd(matrix, full_matrices=False)
    coords = np.zeros((len(rows), 2))
    for axis in range(min(2, components.shape[0])):
        component = components[axis]
        if component[int(np.argmax(np.abs(component)))] < 0:
            component = -component
        coords[:, axis] = matrix @ component
        coords[:, axis] /= max(float(np.abs(coords[:, axis]).max()), 1e-9)
    return coords


def op_map(args):
    memory = bank(args["bank"])
    limit = int(clamp(args.get("limit"), 1, MAX_SCAN, 500))
    total = memory.beam.conn.execute(
        "SELECT COUNT(*) FROM working_memory WHERE superseded_by IS NULL"
    ).fetchone()[0]
    rows = active_rows(memory, limit)
    coords = project_2d(args["bank"], rows)
    points = []
    for index, row in enumerate(rows):
        x, y = (0.0, 0.0) if coords is None else (float(coords[index][0]), float(coords[index][1]))
        points.append({
            "id": row[0],
            "content": (row[1] or "")[:MAX_CONTENT],
            "importance": row[2],
            "timestamp": row[3],
            "source": row[4],
            "x": round(x, 4),
            "y": round(y, 4),
        })
    return {"total": int(total), "projection": "pca" if coords is not None else "none", "points": points}


def haiku(prompt):
    """One Claude Haiku call through the local `claude` CLI: text only, no tools."""
    env = dict(os.environ)
    real_home = os.environ.get("BB_REAL_HOME")
    real_profile = os.environ.get("BB_REAL_USERPROFILE")
    if sys.platform == "win32" and real_profile:
        env["USERPROFILE"] = real_profile
        env["HOME"] = real_profile
        env["APPDATA"] = os.path.join(real_profile, "AppData", "Roaming")
        env["LOCALAPPDATA"] = os.path.join(real_profile, "AppData", "Local")
    elif real_home:
        env["HOME"] = real_home
    done = subprocess.run(
        ["claude", "-p", "--model", SLEEP_MODEL, "--output-format", "text", "--tools", "", "--no-session-persistence"],
        input=prompt, capture_output=True, text=True, encoding="utf-8", timeout=240, env=env, cwd=tempfile.gettempdir(),
    )
    if done.returncode != 0:
        raise RuntimeError("claude exited %s: %s" % (done.returncode, (done.stderr or done.stdout)[-300:]))
    if not done.stdout.strip():
        raise RuntimeError("claude returned nothing")
    reply = re.sub(r"<(reasoning|thinking)>.*?</\1>", "", done.stdout, flags=re.S).strip()
    if not reply or reply.startswith("<") or len(reply) > 1500:
        raise RuntimeError("claude returned a draft, not a summary (%d characters)" % len(reply))
    return reply


SUMMARY_ASK = (
    "Write one plain-prose paragraph of at most 120 words, with no bullet points, headings or markdown, that "
    "keeps every name, date, decision and preference in the memories below. Reply with the paragraph only."
)


def use_haiku_for_summaries():
    """Point Mnemosyne's summariser at the local `claude` CLI instead of remote-API / local-GGUF paths."""
    from mnemosyne.core import local_llm

    def call(prompt, temperature=0.3, **_kwargs):
        body = prompt.replace("/no_think", "", 1)
        marker = "Summarize the following memories"
        start = body.find(marker)
        if start >= 0:
            end = body.find(chr(10) + chr(10), start)
            body = body[:start] + body[end:].lstrip() if end >= 0 else body
        prompt = SUMMARY_ASK + chr(10) + chr(10) + body.replace("Summary:", "").strip()
        try:
            return haiku(prompt)
        except Exception as error:
            log("haiku summary failed (%d chars of prompt): %s" % (len(prompt), error))
            return None

    local_llm.LLM_ENABLED = True
    local_llm.LLM_BASE_URL = "claude-cli"
    local_llm._call_remote_llm = call
    local_llm.LLM_N_CTX = SLEEP_CONTEXT_TOKENS
    local_llm.LLM_MAX_TOKENS = 512
    os.environ["MNEMOSYNE_SLEEP_MODEL_REFRESH_ENABLED"] = "false"


def sleep_status(memory):
    cutoff = datetime.fromtimestamp(datetime.now().timestamp() - SLEEP_AFTER_HOURS * 3600).isoformat()
    conn = memory.beam.conn
    eligible = conn.execute(
        "SELECT COUNT(*) FROM working_memory WHERE timestamp < ? AND consolidated_at IS NULL "
        "AND (pinned IS NULL OR pinned = 0) AND COALESCE(session_id, 'default') = ?",
        (cutoff, memory.beam.session_id),
    ).fetchone()[0]
    episodes = conn.execute("SELECT COUNT(*) FROM episodic_memory").fetchone()[0]
    return {"eligible": int(eligible), "summaries": int(episodes)}


def undo_fallback_summaries(memory):
    conn = memory.beam.conn
    rows = conn.execute(
        "SELECT id, summary_of FROM episodic_memory WHERE source = 'sleep_consolidation' "
        "AND metadata_json LIKE '%\"llm_used\": false%'"
    ).fetchall()
    for episode_id, summary_of in rows:
        ids = [i for i in (summary_of or "").split(",") if i]
        for start in range(0, len(ids), 500):
            chunk = ids[start:start + 500]
            conn.execute(
                "UPDATE working_memory SET consolidated_at = NULL, consolidation_claimed_at = NULL WHERE id IN (%s)"
                % ",".join("?" * len(chunk)),
                chunk,
            )
        conn.execute("DELETE FROM episodic_memory WHERE id = ?", (episode_id,))
        try:
            conn.execute("DELETE FROM memory_embeddings WHERE memory_id = ?", (episode_id,))
        except Exception:
            pass
    stale = datetime.fromtimestamp(datetime.now().timestamp() - 3600).isoformat()
    conn.execute(
        "UPDATE working_memory SET consolidated_at = NULL, consolidation_claimed_at = NULL "
        "WHERE consolidation_claimed_at IS NOT NULL AND consolidation_claimed_at < ?",
        (stale,),
    )
    conn.commit()
    return len(rows)


def op_sleep(args):
    name = args["bank"]
    memory = bank(name)
    if not args.get("dryRun"):
        undone = undo_fallback_summaries(memory)
        if undone:
            log("%s: removed %d fallback summaries to redo them" % (name, undone))
    before = sleep_status(memory)
    if args.get("dryRun"):
        return {"status": "dry_run", **before}
    if before["eligible"] == 0:
        return {"status": "no_op", **before}
    use_haiku_for_summaries()
    from mnemosyne.core import beam

    beam.BeamMemory._detect_conflicts = lambda self, rows, **_kwargs: []
    beam.WORKING_MEMORY_TTL_HOURS = SLEEP_AFTER_HOURS * 2
    try:
        result = memory.sleep()
    finally:
        beam.WORKING_MEMORY_TTL_HOURS = KEEP_HOURS
    after = sleep_status(memory)
    return {
        "status": result.get("status"),
        "consolidated": result.get("items_consolidated", 0),
        "summaries_made": result.get("summaries_created", 0),
        "llm_used": result.get("llm_used", 0),
        "method": result.get("method"),
        **after,
    }


def op_episodes(args):
    memory = bank(args["bank"])
    rows = memory.beam.conn.execute(
        "SELECT id, content, timestamp, summary_of FROM episodic_memory WHERE superseded_by IS NULL "
        "ORDER BY timestamp DESC LIMIT 200"
    ).fetchall()
    return {
        "summaries": [
            {"id": r[0], "content": (r[1] or "")[:MAX_CONTENT], "timestamp": r[2], "memories": len([i for i in (r[3] or "").split(",") if i])}
            for r in rows
        ]
    }


OPS = {
    "ping": op_ping,
    "warmup": op_warmup,
    "remember": op_remember,
    "recall": op_recall,
    "update": op_update,
    "forget": op_forget,
    "list": op_list,
    "all": op_all,
    "map": op_map,
    "stats": op_stats,
    "sleep": op_sleep,
    "episodes": op_episodes,
}


def sleep_main(args):
    try:
        result = op_sleep({"bank": args[0], "dryRun": "--dry-run" in args[1:]})
        send({"ok": True, "result": result})
    except Exception as error:
        log(traceback.format_exc())
        send({"ok": False, "error": "%s: %s" % (type(error).__name__, error)})
        sys.exit(1)


def main():
    if len(sys.argv) > 2 and sys.argv[1] == "sleep":
        return sleep_main(sys.argv[2:])
    sys.stdin.reconfigure(encoding="utf-8")
    send({"event": "ready", "pid": os.getpid()})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        request = {}
        try:
            request = json.loads(line)
            result = OPS[request["op"]](request.get("args") or {})
            send({"id": request.get("id"), "ok": True, "result": result})
        except Exception as error:
            log(traceback.format_exc())
            send({"id": request.get("id"), "ok": False, "error": f"{type(error).__name__}: {error}"})


if __name__ == "__main__":
    main()
