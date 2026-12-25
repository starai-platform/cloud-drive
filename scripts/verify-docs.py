"""Validate this specification bundle without installing or running an app.

Usage: python scripts/verify-docs.py
Optional: --refresh-inventory D:/path/to/client-repo
Only the explicit inventory command reads release artifacts in another repo.
"""

import argparse
from datetime import datetime, timezone
import hashlib
import json
from pathlib import Path
import re
import sqlite3
from urllib.parse import unquote


ROOT = Path(__file__).resolve().parents[1]


def refresh_inventory(source):
    source = Path(source).resolve(strict=True)
    batch = json.loads((source / "release/batch.json").read_text(encoding="utf-8-sig"))
    upload = source / "release/upload"
    entries = []
    for path in sorted(upload.rglob("*")):
        if not path.is_file():
            continue
        sha256 = hashlib.sha256()
        with path.open("rb") as stream:
            for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                sha256.update(chunk)
        entries.append({
            "objectKey": path.relative_to(upload).as_posix(),
            "sizeBytes": path.stat().st_size,
            "sha256": sha256.hexdigest(),
        })
    snapshot = {
        "capturedAt": datetime.now(timezone.utc).isoformat(),
        "sourceRepository": str(source),
        "sourceBatchCreatedAt": batch.get("createdAt"),
        "sourceBatchRevision": batch.get("revision"),
        "cdnBaseUrlInLocalBatch": batch.get("cdnBaseUrl"),
        "downloadOriginsInLocalBatch": batch.get("downloadOrigins"),
        "productionConfigurationVerified": False,
        "networkRequestsMade": False,
        "files": entries,
        "totalBytes": sum(row["sizeBytes"] for row in entries),
    }
    target = ROOT / "docs/local/evidence/current-release-inventory.json"
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(json.dumps(snapshot, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    return len(entries)


def check_documents():
    count = 0
    markdown_files = sorted({*ROOT.glob("*.md"), *(ROOT / "docs").rglob("*.md"), *(ROOT / "deploy").rglob("*.md")})
    markdown_files = [path for path in markdown_files if not path.is_relative_to(ROOT / "docs/local")]
    for path in markdown_files:
        content = path.read_text(encoding="utf-8")
        fences = [line for line in content.splitlines() if line.startswith("```")]
        if len(fences) % 2:
            raise AssertionError(f"Unclosed code fence: {path.relative_to(ROOT)}")
        for target in re.findall(r"\[[^\]]*\]\(([^)]+)\)", content):
            if re.match(r"^(?:https?://|mailto:|#)", target):
                continue
            relative = unquote(target.strip("<>").split("#", 1)[0])
            resolved = (path.parent / relative).resolve()
            if not resolved.is_relative_to(ROOT) or resolved.is_relative_to(ROOT / "docs/local"):
                raise AssertionError(f"Public document links to local/private content: {path.relative_to(ROOT)}: {target}")
            if not resolved.exists():
                raise AssertionError(f"Broken link in {path.relative_to(ROOT)}: {target}")
            count += 1
    return len(markdown_files), count


def check_json_and_templates():
    manifests = [ROOT / "package.json", *ROOT.glob("apps/*/package.json"), *ROOT.glob("packages/*/package.json")]
    names = [json.loads(path.read_text(encoding="utf-8"))["name"] for path in manifests]
    assert len(names) == len(set(names)), "Duplicate workspace package name"
    lock = json.loads((ROOT / "package-lock.json").read_text(encoding="utf-8"))
    assert lock["name"] == names[0] and lock["lockfileVersion"] == 3
    for path in manifests[1:]:
        assert path.parent.relative_to(ROOT).as_posix() in lock["packages"], f"Missing workspace in lockfile: {path}"

    env = {}
    for line in (ROOT / ".env.example").read_text(encoding="utf-8").splitlines():
        if not line or line.startswith("#"):
            continue
        key, value = line.split("=", 1)
        assert key not in env, f"Duplicate environment variable: {key}"
        env[key] = value
    assert env["HOST"] == "127.0.0.1"
    assert env["PORT"] == "7310"
    assert int(env["MAX_UPLOAD_BYTES"]) == 8 * 1024**3
    assert int(env["RAW_ARTIFACT_MAX_BYTES"]) == 2 * 1024**3
    assert int(env["UPLOAD_PART_BYTES"]) < 12 * 1024**2

    include_count = 0
    for path in sorted((ROOT / "deploy/nginx").glob("*.inc")):
        content = path.read_text(encoding="utf-8")
        for suffix in re.findall(r"include /www/wwwroot/cloud-drive/([^;]+);", content):
            assert (ROOT / suffix).is_file(), f"Missing Nginx include: {suffix}"
            include_count += 1
    download = (ROOT / "deploy/nginx/download.server.inc").read_text(encoding="utf-8")
    assert "client_max_body_size 2g;" in download
    assert "proxy_request_buffering off;" in download
    assert "gzip off;" in download
    assert "proxy_pass http://127.0.0.1:7310;" in download
    same_origin = (ROOT / "deploy/nginx/same-origin.server.inc").read_text(encoding="utf-8")
    assert "include /www/wwwroot/cloud-drive/deploy/nginx/admin.server.inc;" in same_origin
    assert 'proxy_set_header Cookie "";' in same_origin
    assert "proxy_hide_header Set-Cookie;" in same_origin
    assert "if=$cd_log_public;" in same_origin
    blob = (ROOT / "deploy/nginx/blob-internal.inc").read_text(encoding="utf-8")
    assert "internal;" in blob and "max_ranges 1;" in blob
    assert "alias /www/cloud-drive-data/blobs/;" in blob
    service = (ROOT / "deploy/systemd/cloud-drive.service.example").read_text(encoding="utf-8")
    assert "ReadWritePaths=/www/cloud-drive-data" in service
    assert "User=cloud-drive" in service
    return len(manifests), len(env), include_count


def check_schema():
    db = sqlite3.connect(":memory:")
    db.executescript((ROOT / "database/schema.reference.sql").read_text(encoding="utf-8"))
    assert db.execute("PRAGMA foreign_keys").fetchone() == (1,)
    db.execute("INSERT INTO users VALUES (?,?,?,?,?,1,NULL,0,0)", ("u1", "Admin", "admin", "test-only", "admin"))
    for digest, size in (("a" * 64, 10), ("b" * 64, 11)):
        db.execute("INSERT INTO blobs(sha256,size_bytes,storage_key,created_at) VALUES (?,?,?,0)",
                   (digest, size, digest[:2] + "/" + digest[2:4] + "/" + digest))
    db.execute("INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_at,updated_at) VALUES ('f1','root','file','Test.zip','test.zip',?,0,0)", ("a" * 64,))
    tests = []

    def rejects(label, sql, args=()):
        try:
            db.execute(sql, args)
        except sqlite3.IntegrityError:
            tests.append(label)
        else:
            raise AssertionError(f"Expected SQL constraint rejection: {label}")

    rejects("live sibling name uniqueness",
            "INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at) VALUES ('d1','root','folder','test.zip','test.zip',0,0)")
    db.execute("UPDATE nodes SET deleted_at=1 WHERE id='f1'")
    db.execute("INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at) VALUES ('d1','root','folder','test.zip','test.zip',0,0)")
    tests.append("soft-deleted names can be reused")
    rejects("root deletion guard", "DELETE FROM nodes WHERE id='root'")
    rejects("root soft-deletion guard", "UPDATE nodes SET deleted_at=1 WHERE id='root'")
    rejects("file requires a blob", "INSERT INTO nodes(id,parent_id,kind,name,name_key,created_at,updated_at) VALUES ('bad','root','file','bad','bad',0,0)")
    rejects("foreign key enforcement", "INSERT INTO nodes(id,parent_id,kind,name,name_key,blob_sha256,created_at,updated_at) VALUES ('bad2','root','file','bad2','bad2',?,0,0)", ("c" * 64,))
    db.execute("INSERT INTO public_assets(id,object_key,blob_sha256,size_bytes,state,created_by,created_at) VALUES ('asset1','general/win/ui-1.zip',?,10,'ready','u1',0)", ("a" * 64,))
    rejects("public key uniqueness", "INSERT INTO public_assets(id,object_key,blob_sha256,size_bytes,state,created_by,created_at) VALUES ('asset2','general/win/ui-1.zip',?,11,'ready','u1',0)", ("b" * 64,))
    rejects("public key cannot be rebound", "UPDATE public_assets SET blob_sha256=?,size_bytes=11 WHERE id='asset1'", ("b" * 64,))
    db.execute("UPDATE public_assets SET state='retired',retired_at=1 WHERE id='asset1'")
    rejects("retired key remains occupied", "INSERT INTO public_assets(id,object_key,blob_sha256,size_bytes,state,created_by,created_at) VALUES ('asset3','general/win/ui-1.zip',?,11,'ready','u1',0)", ("b" * 64,))
    rejects("public tombstone cannot be deleted", "DELETE FROM public_assets WHERE id='asset1'")
    rejects("blob identity cannot be mutated", "UPDATE blobs SET size_bytes=12 WHERE sha256=?", ("a" * 64,))
    assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert db.execute("PRAGMA integrity_check").fetchone() == ("ok",)
    tests.append("SQLite integrity and foreign keys")
    table_count = db.execute("SELECT count(*) FROM sqlite_master WHERE type='table'").fetchone()[0]
    db.close()
    return table_count, tests


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--refresh-inventory")
    args = parser.parse_args()
    if args.refresh_inventory:
        print(f"Inventory refreshed: {refresh_inventory(args.refresh_inventory)} files")
    report = ROOT / "docs/local/evidence/document-validation.md"
    report.parent.mkdir(parents=True, exist_ok=True)
    markdown_count, links = check_documents()
    manifests, env_keys, includes = check_json_and_templates()
    tables, tests = check_schema()
    lines = [
        "# Document bundle validation", "",
        f"Executed at: {datetime.now(timezone.utc).isoformat()}", "",
        "Command: `python scripts/verify-docs.py`", "",
        f"- PASS: {markdown_count} Markdown files, balanced fenced blocks.",
        f"- PASS: {links} local Markdown file/directory links (fragments not validated).",
        f"- PASS: {manifests} unique package manifests and the workspace lockfile.",
        f"- PASS: {env_keys} unique environment settings and upload size contract.",
        f"- PASS: {includes} Nginx local include targets and template path/port checks.",
        f"- PASS: reference schema executed in in-memory SQLite; {tables} tables.",
        f"- PASS: {len(tests)} SQL constraint/integrity checks:",
    ]
    lines.extend(f"  - {label}" for label in tests)
    lines.extend([
        "", "Limits:", "",
        "- This script does not run application builds or runtime tests; see implementation-validation.md for separate results.",
        "- This script does not run nginx -t or Linux service tests; the target Ubuntu/aaPanel environment requires independent acceptance.",
        "- No VPS performance measurements, public downloads, uploads or production changes.",
        "- SQL checks validate reference constraints, not the future API or filesystem implementation.",
        "- External reference URLs were reviewed while writing; this script makes no network requests.",
        "- Optional private inventory snapshots are not required or validated by this public-repository check.",
        "",
    ])
    report.write_text("\n".join(lines), encoding="utf-8")
    print(f"PASS: {markdown_count} Markdown, {links} links, {tables} tables, {len(tests)} SQL checks")
    print("Report: docs/local/evidence/document-validation.md (ignored by Git)")


if __name__ == "__main__":
    main()
