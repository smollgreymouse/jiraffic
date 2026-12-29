#!/usr/bin/env python3
"""Export an NSS client identity (JIRA_CLIENT_CERT_NSS nickname) into PEM files for the jiraffic plugin.

Usage: python3 export-nss-client-cert.py [env-file]
The nickname is read from the env file (default ~/.config/harr/mcp/jira.env) or from the
JIRA_CLIENT_CERT_NSS environment variable; the NSS database defaults to ~/.pki/nssdb
(override with JIRA_CLIENT_CERT_NSS_DB). Writes into ~/.config/opencode/jiraffic/certs/.
"""
import os
import subprocess
import sys
from pathlib import Path

ENV_FILE = Path(sys.argv[1]).expanduser() if len(sys.argv) > 1 else Path.home() / ".config/harr/mcp/jira.env"
OUT = Path.home() / ".config/opencode/jiraffic/certs"
NSS_DB = Path(os.environ.get("JIRA_CLIENT_CERT_NSS_DB", str(Path.home() / ".pki/nssdb"))).expanduser()


def read_env_key(name: str) -> str:
    if os.environ.get(name, "").strip():
        return os.environ[name].strip()
    if not ENV_FILE.is_file():
        return ""
    for line in ENV_FILE.read_text(encoding="utf-8", errors="replace").splitlines():
        if line.startswith(name + "="):
            return line.split("=", 1)[1].strip()
    return ""


def main() -> int:
    nick = read_env_key("JIRA_CLIENT_CERT_NSS")
    if not nick:
        print(f"no JIRA_CLIENT_CERT_NSS (checked env and {ENV_FILE})")
        return 2
    print(f"nickname length: {len(nick)}")
    if not (NSS_DB / "cert9.db").is_file():
        print(f"NSS db missing: {NSS_DB}")
        return 2
    OUT.mkdir(parents=True, exist_ok=True)
    os.chmod(OUT, 0o700)
    pw_file = OUT / ".p12-pw"
    p12_file = OUT / "client.p12"
    pw_file.write_text(os.urandom(24).hex(), encoding="ascii")
    os.chmod(pw_file, 0o600)
    exported = subprocess.run(
        ["pk12util", "-o", str(p12_file), "-n", nick, "-d", f"sql:{NSS_DB}", "-w", str(pw_file)],
        stdin=subprocess.DEVNULL, capture_output=True, timeout=15, check=False,
    )
    print("pk12util rc:", exported.returncode)
    if exported.returncode != 0:
        tail = (exported.stderr + exported.stdout).decode("utf-8", "replace").replace(nick, "<nick>")
        print("stderr:", tail[-300:])
        return 1
    for output, args in (
        (OUT / "client-cert.pem", ["-clcerts", "-nokeys"]),
        (OUT / "client-key.pem", ["-nocerts", "-nodes"]),
    ):
        converted = subprocess.run(
            ["openssl", "pkcs12", "-in", str(p12_file), "-passin", f"file:{pw_file}", *args, "-out", str(output)],
            stdin=subprocess.DEVNULL, capture_output=True, timeout=15, check=False,
        )
        print(output.name, "rc:", converted.returncode)
        if converted.returncode != 0:
            print("stderr:", converted.stderr.decode("utf-8", "replace")[-300:])
            return 1
        os.chmod(output, 0o600)
    p12_file.unlink(missing_ok=True)
    pw_file.unlink(missing_ok=True)
    print("exported pem sizes:", (OUT / "client-cert.pem").stat().st_size, (OUT / "client-key.pem").stat().st_size)
    return 0


if __name__ == "__main__":
    sys.exit(main())
