"""
Upload ShadowStream release manifests and rebuilt app binaries to Cloudflare R2 bucket `streamapp-releases`.
"""

import json
import subprocess
import sys
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
WRANGLER = REPO / "frontend" / "node_modules" / ".bin" / "wrangler.cmd"
BUCKET = "streamapp-releases"

if hasattr(sys.stdout, "reconfigure"):
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")


def upload_file(key: str, file_path: Path, content_type: str) -> bool:
    if not file_path.exists():
        print(f"[SKIP] Missing local file for {key}: {file_path}")
        return False

    print(f"\n[UPLOADING] {key} ({file_path.stat().st_size:,} bytes)...")
    cmd = [
        str(WRANGLER), "r2", "object", "put",
        f"{BUCKET}/{key}",
        f"--file={file_path}",
        f"--content-type={content_type}",
        "--remote",
    ]

    for attempt in range(1, 4):
        try:
            res = subprocess.run(
                cmd,
                cwd=str(REPO / "downloads" / "streamapp-worker"),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=600,
            )
            if res.returncode == 0:
                print(f"[SUCCESS] {key} uploaded.")
                return True
            print(f"[RETRY {attempt}/3] Failed for {key}: {(res.stderr or res.stdout).strip()[:240]}")
        except Exception as e:
            print(f"[ERROR {attempt}/3] {key}: {e}")
    return False


def main() -> int:
    if not WRANGLER.exists():
        print(f"FATAL: wrangler.cmd not found at {WRANGLER}")
        return 2

    files_to_upload = [
        ("version.json", REPO / "frontend" / "public" / "version.json", "application/json; charset=utf-8"),
        ("downloads/version.json", REPO / "downloads" / "version.json", "application/json; charset=utf-8"),
        ("latest.yml", REPO / "downloads" / "latest.yml", "text/yaml; charset=utf-8"),
        ("ShadowStream-Setup-x64.exe", REPO / "downloads" / "ShadowStream-Setup-x64.exe", "application/vnd.microsoft.portable-executable"),
        ("StreamApp-Setup-x64.exe", REPO / "downloads" / "ShadowStream-Setup-x64.exe", "application/vnd.microsoft.portable-executable"),
        ("ShadowStream-Setup-x64.exe.blockmap", REPO / "downloads" / "ShadowStream-Setup-x64.exe.blockmap", "application/octet-stream"),
        ("ShadowStream.ipa", REPO / "downloads" / "ShadowStream.ipa", "application/octet-stream"),
        ("downloads/ShadowStream.ipa", REPO / "downloads" / "ShadowStream.ipa", "application/octet-stream"),
    ]

    # Only overwrite Android APKs in R2 when explicitly built for the current release version
    apk_flag = "--with-apk" in sys.argv
    if apk_flag:
        files_to_upload.extend([
            ("ShadowStream.apk", REPO / "downloads" / "ShadowStream.apk", "application/vnd.android.package-archive"),
            ("StreamApp.apk", REPO / "downloads" / "ShadowStream.apk", "application/vnd.android.package-archive"),
            ("downloads/ShadowStream.apk", REPO / "downloads" / "ShadowStream.apk", "application/vnd.android.package-archive"),
        ])

    ok_count = 0
    for key, path, ctype in files_to_upload:
        if upload_file(key, path, ctype):
            ok_count += 1

    print(f"\nUploaded {ok_count}/{len(files_to_upload)} objects to {BUCKET}.")

    try:
        req = urllib.request.Request("https://ssmoviestvs.site/api/v1/downloads/list", headers={"User-Agent": "ShadowStream-Release/1.0"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            items = json.loads(resp.read().decode("utf-8"))
            print(f"Live R2 objects ({len(items)}):")
            for it in items:
                print(f"  - {it['key']:<36} {it['size']:>12,} bytes  {it['uploaded']}")
    except Exception as e:
        print(f"Verification check error: {e}")

    return 0 if ok_count == len(files_to_upload) else 1


if __name__ == "__main__":
    sys.exit(main())
