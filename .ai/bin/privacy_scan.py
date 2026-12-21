#!/usr/bin/env python3
"""Pre-push privacy scan: look at what this push would make public, report positions only.

Usage (run in the repository root):
    python3 -I .ai/bin/privacy_scan.py [--base <ref>]      # default base: origin/main

What is scanned: only lines ADDED relative to <base>, in
  1. every commit in `<base>..HEAD` (diffed against its first parent), and
  2. the staging area (diffed against HEAD).
Lines the template brought in and nobody changed are never scanned. Binary files are
not scanned; they are listed as SKIP so a human opens them.

Output (ASCII only, matched text is never printed):
    HIT <where> <line> <category> <path>     <where> = "index" or the first 12 chars of a commit
    SKIP <where> binary <path>
    PRIVACY-SCAN hits=<n> skipped=<m> commits=<k>
<path> is JSON-quoted, so spaces and non-ASCII characters are escaped.

Exit code: 0 nothing found; 1 at least one HIT; 3 no HIT but binary files need a human;
2 the scan itself failed (output is `FAIL: <reason-code>` only, Git's own output is never shown).

Design notes
- Pure standard library. Reads only Git objects through `git diff`; changes no file,
  needs no network, never opens .env* files. It is a reminder tool, not a guard or a CI check.
- It recognizes formats only (emails, long digit runs, IPv4, token shapes, passwords in URLs).
  Names, addresses and real domains need a human or the P-D2-privacy prompt.
"""
import json
import re
import subprocess
import sys

sys.dont_write_bytecode = True

USAGE = "usage: python3 -I .ai/bin/privacy_scan.py [--base <ref>]"

# (category, pattern), checked in this order on every added line.
# Token shapes follow tools/publish-template/publish_template.py (SECRET_PATTERNS), plus two Stripe shapes.
PATTERNS = [
    ("email", re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}")),
    ("digits", re.compile(r"(?<![\w.-])\d(?:[ -]?\d){8,}(?![\w.-])")),
    ("secret:github-token", re.compile(r"\bgh[pousr]_[A-Za-z0-9]{30,}")),
    ("secret:github-fine-grained-token", re.compile(r"\bgithub_pat_[A-Za-z0-9_]{22,}")),
    ("secret:api-key-sk", re.compile(r"\bsk-[A-Za-z0-9_-]{20,}")),
    ("secret:cloud-access-key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b")),
    ("secret:jwt", re.compile(r"\beyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}")),
    ("secret:private-key", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("secret:telegram-bot-token", re.compile(r"\b\d{8,10}:AA[A-Za-z0-9_-]{30,}")),
    ("secret:slack-token", re.compile(r"\bxox[abprs]-[A-Za-z0-9-]{10,}")),
    ("secret:stripe-key", re.compile(r"\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}")),
    ("secret:stripe-webhook", re.compile(r"\bwhsec_[A-Za-z0-9]{16,}")),
    ("conn-password", re.compile(r"[a-z][a-z0-9+.-]*://[^/\s:@]+:[^@\s]+@")),
]

IPV4_RE = re.compile(r"(?<![\w.])(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?!\w|\.\d)")
HUNK_RE = re.compile(r"^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@")


class ScanError(Exception):
    """The scan could not run; str(self) is the reason code printed after `FAIL:`."""


def ipv4_exempt(octets):
    if octets in ((127, 0, 0, 1), (0, 0, 0, 0)):
        return True
    return octets[:3] in ((192, 0, 2), (198, 51, 100), (203, 0, 113))


def categories_of(line):
    found = [name for name, pat in PATTERNS if pat.search(line)]
    for m in IPV4_RE.finditer(line):
        octets = tuple(int(g) for g in m.groups())
        if all(o <= 255 for o in octets) and not ipv4_exempt(octets):
            found.append("ipv4")
            break
    return found


def git(cwd, *args, input_bytes=None):
    """Run git; return stdout bytes. Any failure becomes ScanError("git-error")."""
    cmd = ["git", "--no-pager", "--literal-pathspecs"] + list(args)
    try:
        r = subprocess.run(cmd, cwd=cwd, input=input_bytes, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError:
        raise ScanError("git-not-found")
    if r.returncode != 0:
        raise ScanError("git-error")
    return r.stdout


def git_ok(cwd, *args):
    """Run git; return True when it exits 0 (output is discarded)."""
    try:
        r = subprocess.run(["git", "--no-pager"] + list(args), cwd=cwd,
                           stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    except OSError:
        raise ScanError("git-not-found")
    return r.returncode == 0


def split_z(data):
    parts = data.split(b"\0")
    if parts and parts[-1] == b"":
        parts.pop()
    return [p.decode("utf-8", "replace") for p in parts]


def changed_files(cwd, diff_args):
    """Added or modified files (NUL-separated, no shell) and the set of binary ones."""
    names = split_z(git(cwd, "diff", "--name-only", "-z", "--diff-filter=AM", "--no-renames", *diff_args))
    binary = set()
    for rec in split_z(git(cwd, "diff", "--numstat", "-z", "--diff-filter=AM", "--no-renames", *diff_args)):
        fields = rec.split("\t", 2)
        if len(fields) == 3 and fields[0] == "-" and fields[1] == "-":
            binary.add(fields[2])
    return names, binary


def added_lines(cwd, diff_args, path):
    """(line number in the new version, text) for every added line of one file."""
    out = git(cwd, "diff", "-U0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames",
              *diff_args, "--", path).decode("utf-8", "replace")
    result = []
    new_no = None
    for raw in out.split("\n"):
        m = HUNK_RE.match(raw)
        if m:
            new_no = int(m.group(1))
        elif new_no is None or raw.startswith("\\"):
            continue
        elif raw.startswith("+"):
            result.append((new_no, raw[1:]))
            new_no += 1
    return result


def scan_one(cwd, where, diff_args, report):
    names, binary = changed_files(cwd, diff_args)
    for path in names:
        quoted = json.dumps(path)
        if path in binary:
            report["lines"].append("SKIP %s binary %s" % (where, quoted))
            report["skipped"] += 1
            continue
        for number, text in added_lines(cwd, diff_args, path):
            for category in categories_of(text):
                report["lines"].append("HIT %s %d %s %s" % (where, number, category, quoted))
                report["hits"] += 1


def empty_tree(cwd):
    return git(cwd, "hash-object", "-t", "tree", "--stdin", input_bytes=b"").decode("ascii").strip()


def run(base):
    if not git_ok(".", "rev-parse", "--git-dir"):
        raise ScanError("not-a-git-repo")
    top = git(".", "rev-parse", "--show-toplevel").decode("utf-8", "replace").strip()
    if not git_ok(top, "rev-parse", "--verify", "--quiet", base + "^{commit}"):
        raise ScanError("base-missing")
    if not git_ok(top, "rev-parse", "--verify", "--quiet", "HEAD^{commit}"):
        raise ScanError("no-head")
    commits = git(top, "rev-list", "--reverse", base + "..HEAD").decode("ascii").split()
    report = {"lines": [], "hits": 0, "skipped": 0}
    for sha in commits:
        parent = sha + "^1"
        old = parent if git_ok(top, "rev-parse", "--verify", "--quiet", parent + "^{commit}") else empty_tree(top)
        scan_one(top, sha[:12], [old, sha], report)
    scan_one(top, "index", ["--cached"], report)
    return report, len(commits)


def main(argv):
    base = "origin/main"
    args = list(argv)
    if args:
        if len(args) == 2 and args[0] == "--base" and args[1]:
            base = args[1]
        else:
            print("FAIL: bad-arguments")
            print(USAGE)
            return 2
    try:
        report, commit_count = run(base)
    except ScanError as exc:
        print("FAIL: %s" % exc)
        return 2
    for line in report["lines"]:
        print(line)
    print("PRIVACY-SCAN hits=%d skipped=%d commits=%d" % (report["hits"], report["skipped"], commit_count))
    if report["hits"]:
        return 1
    if report["skipped"]:
        return 3
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
