#!/usr/bin/env python3
"""Render docs/intake-checklist.json into the human-readable docs/intake-checklist.md.

Usage:
    python3 -I .ai/bin/intake_md.py [<checklist.json>] [--out <file.md>] [--schema <schema-file>] [--check]

The JSON file is the only hand-written source; the .md is generated, never edited.
Default input: <project root>/docs/intake-checklist.json; default output: the input
with `.json` replaced by `.md`.

--check renders in memory and compares with the existing .md (CRLF counts as LF);
it never writes a file.

Exit code: 0 = ok, 1 = invalid checklist or the .md is out of date, 2 = usage / IO / schema problem.

Design notes
- Pure standard library, no Python 3.10+ syntax. The input is validated with the
  functions of validate_intake.py in the same directory (loaded by path, because
  `python -I` keeps the script directory off sys.path); it refuses to render an
  invalid checklist. Workflow coverage is the validator's job, not this script's.
- Output is deterministic: UTF-8 without BOM, LF line endings, trailing newline.
- Standard output is ASCII only and only ever shows file base names.
"""
import importlib.util
import os
import sys

sys.dont_write_bytecode = True

USAGE = ("usage: python3 -I .ai/bin/intake_md.py [<checklist.json>] [--out <file.md>] "
         "[--schema <schema-file>] [--check]")

PLACEMENTS = [
    ("local_env_local", "本机"),
    ("server_env_file", "执行器环境"),
    ("vercel_preview", "Vercel Preview"),
    ("github_repo_secrets", "GitHub Secrets"),
    ("github_repo_variables", "GitHub 变量"),
    ("github_environment_db_admin", "db-admin"),
]
BY_TEXT = {"ci": "CI 工作流", "runner": "执行器", "maintainer": "你"}
NEED_TEXT = {"mock": "缺了跑不起来", "real": "真实验证"}
STATUS_TEXT = {"not_started": "未开始", "pending": "已发起", "configured": "已配置", "verified": "已验证"}
DASH = "—"

ITEM_HEADER = ("| 编号 | 项目 | 你要做什么 | 落点（只写变量名） | 预算与告警 | 回调与冒烟（在哪一步） "
               "| 谁在哪一步消耗 | 第几批 | F1 消耗 | 状态 |")
MANUAL_HEADER = "| 编号 | 项目 | 你要做什么 | 预算与告警 | 怎么确认 | 涉及的工作流名称 | 状态 |"


def load_validator():
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "validate_intake.py")
    spec = importlib.util.spec_from_file_location("validate_intake", path)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


# ---------------------------------------------------------------- rendering

def esc(value):
    """Escape plain text for a Markdown table cell."""
    s = str(value)
    s = s.replace("\\", "\\\\")
    s = s.replace("|", "\\|").replace("`", "\\`")
    s = s.replace("[", "\\[").replace("]", "\\]")
    s = s.replace("<", "&lt;").replace(">", "&gt;")
    return s


def code(value):
    """Code form: only `|` is escaped; content with a backtick falls back to plain text."""
    s = str(value)
    if "`" in s:
        return esc(s)
    return "`" + s.replace("|", "\\|") + "`"


def num(x):
    if isinstance(x, float) and x.is_integer():
        return str(int(x))
    return str(x)


def smoke_text(sm):
    t = sm.get("type")
    if t == "http_status":
        s = "HTTP %s %s%s 应为 %s" % (esc(sm.get("method")), esc(sm.get("base")),
                                      esc(sm.get("url_path")), esc(num(sm.get("expect_status"))))
        if sm.get("with_automation_bypass") is True:
            s += "（带放行头）"
        return s
    if t == "query_balance":
        if sm.get("expect") == "balance_at_least":
            return "只读查询%s：余额不少于 %s" % (esc(sm.get("what")), esc(num(sm.get("threshold"))))
        return "只读查询%s：能连通" % esc(sm.get("what"))
    if t == "dns_resolve":
        return "DNS 查 %s 的 %s 记录应为 %s" % (esc(sm.get("domain")), esc(sm.get("record_type")),
                                               esc(sm.get("expect_value")))
    if t == "tcp_connect":
        return "TCP 连 %s:%s" % (esc(sm.get("host")), esc(num(sm.get("port"))))
    if t == "gh_api_read":
        return "gh api GET %s 应为 %s：%s" % (esc(sm.get("api_path")), esc(num(sm.get("expect_status"))),
                                            esc(sm.get("expect")))
    if t == "file_perm":
        return "%s 的权限应为 %s" % (esc(sm.get("path")), esc(sm.get("expect_mode")))
    if t == "manual":
        return "人工：%s；预期：%s" % (esc(sm.get("how_to_confirm")), esc(sm.get("expect")))
    return esc(t)


def placement_cell(item):
    lines = []
    plc = item.get("placements") or {}
    for key, label in PLACEMENTS:
        names = plc.get(key) or []
        if names:
            lines.append("%s：%s" % (label, "、".join(code(n) for n in names)))
    covers = item.get("covers") or []
    if covers:
        lines.append("另涉及：" + "、".join(code(c) for c in covers))
    return "<br>".join(lines) if lines else DASH


def smoke_cell(item):
    parts = []
    if item.get("callback_url"):
        parts.append("回调 " + code(item["callback_url"]))
    parts.append("凭据（%s）：%s" % (esc(item.get("verify_step")), smoke_text(item.get("smoke") or {})))
    cs = item.get("contract_smoke")
    if isinstance(cs, dict):
        s = "契约（%s）：%s" % (esc(cs.get("when")), esc(cs.get("how")))
        ev = cs.get("evidence")
        if isinstance(ev, dict):
            s += "；结果：%s %s" % (esc(ev.get("conclusion")), esc(ev.get("summary")))
        parts.append(s)
    if item.get("notes"):
        parts.append("备注：" + esc(item["notes"]))
    return "<br>".join(parts)


def consumer_cell(item):
    lines = []
    for c in item.get("consumers") or []:
        by = c.get("by")
        by_text = BY_TEXT.get(by) or code(by)
        lines.append("%s·%s（%s）" % (esc(c.get("step")), by_text, NEED_TEXT.get(c.get("need"), esc(c.get("need")))))
    return "<br>".join(lines) if lines else DASH


def has_f1(item):
    return any(isinstance(c, dict) and c.get("step") == "F1" for c in (item.get("consumers") or []))


def status_cell(item, gate):
    st = item.get("status")
    s = STATUS_TEXT.get(st, esc(st))
    if st == "pending":
        s += "（等：%s）" % esc(item.get("waiting_for", ""))
    elif st == "verified":
        ev = item.get("evidence")
        s += "（%s）" % esc(ev.get("summary", "") if isinstance(ev, dict) else "")
    if gate:
        s += " · 卡 D1"
    return s


def budget_cell(item):
    b = item.get("budget_alert")
    return DASH if b is None else esc(b)


def item_row(item, gate):
    cells = [
        code(item.get("id")),
        esc(item.get("name")),
        esc(item.get("where_to_get")),
        placement_cell(item),
        budget_cell(item),
        smoke_cell(item),
        consumer_cell(item),
        esc(num(item.get("batch"))),
        "是" if has_f1(item) else "否",
        status_cell(item, gate),
    ]
    return "| " + " | ".join(cells) + " |"


def manual_row(item):
    covers = item.get("covers") or []
    cells = [
        code(item.get("id")),
        esc(item.get("name")),
        esc(item.get("where_to_get")),
        budget_cell(item),
        smoke_text(item.get("smoke") or {}),
        "、".join(code(c) for c in covers) if covers else DASH,
        status_cell(item, False),
    ]
    return "| " + " | ".join(cells) + " |"


def render(doc, source_name, d1_gate=None):
    if d1_gate is None:
        d1_gate = load_validator().d1_gate
    items = doc.get("items") or []
    manual = doc.get("manual_only") or []
    gates = [bool(d1_gate(i)) for i in items]
    counts = dict((k, 0) for k in STATUS_TEXT)
    for i in items:
        if i.get("status") in counts:
            counts[i["status"]] += 1
    f1 = sum(1 for i in items if has_f1(i))

    seg1, seg2, seg3 = [], [], []
    for i, g in zip(items, gates):
        row = item_row(i, g)
        if i.get("status") == "pending":
            seg1.append(row)
        elif i.get("batch") == 1:
            seg2.append(row)
        else:
            seg3.append(row)
    seg4 = [manual_row(m) for m in manual]

    out = []
    out.append("<!-- 由 .ai/bin/intake_md.py 从 %s 生成，不要手改；改 JSON 后重新运行 "
               "python3 -I .ai/bin/intake_md.py。 -->" % source_name)
    out.append("")
    out.append("# 接入清单")
    out.append("")
    out.append("共 %d 项，另有人工操作与预授权项 %d 项。状态：未开始 %d、已发起 %d、已配置 %d、已验证 %d。"
               "F1 消耗 %d 项，卡 D1 %d 项。"
               % (len(items), len(manual), counts["not_started"], counts["pending"], counts["configured"],
                  counts["verified"], f1, sum(1 for g in gates if g)))
    sections = [
        ("## 一、等第三方回复", ITEM_HEADER, seg1, 10),
        ("## 二、现在就能做（第 1 批）", ITEM_HEADER, seg2, 10),
        ("## 三、后面阶段才用（第 2、3 批）", ITEM_HEADER, seg3, 10),
        ("## 四、人工操作与预授权项（生产和不可逆）", MANUAL_HEADER, seg4, 7),
    ]
    for title, header, rows, ncols in sections:
        out.append("")
        out.append(title)
        out.append("")
        if rows:
            out.append(header)
            out.append("|" + "---|" * ncols)
            out.extend(rows)
        else:
            out.append("（无）")
    return "\n".join(out) + "\n"


# ---------------------------------------------------------------- CLI

def same_file(a, b):
    na = os.path.normcase(os.path.realpath(a))
    nb = os.path.normcase(os.path.realpath(b))
    return na == nb


def default_out(src):
    if src.lower().endswith(".json"):
        return src[:-5] + ".md"
    return src + ".md"


def parse_args(args):
    opts = {"input": None, "out": None, "schema": None, "check": False}
    i = 0
    while i < len(args):
        a = args[i]
        if a == "--check":
            opts["check"] = True
        elif a in ("--out", "--schema"):
            if i + 1 >= len(args):
                return None
            opts[a[2:]] = args[i + 1]
            i += 1
        elif a.startswith("--"):
            return None
        elif opts["input"] is None:
            opts["input"] = a
        else:
            return None
        i += 1
    return opts


def main(argv):
    opts = parse_args(argv[1:])
    if opts is None:
        print(USAGE)
        return 2
    V = load_validator()

    src = opts["input"]
    if src is None:
        src = os.path.join(V.project_root(), "docs", "intake-checklist.json")
    out = opts["out"] or default_out(src)
    if same_file(src, out):
        print("ERROR: --out must differ from the input")
        return 2

    schema_path = opts["schema"]
    if schema_path is None:
        for p in V.default_schema_paths():
            if os.path.isfile(p):
                schema_path = p
                break
    if schema_path is None or not os.path.isfile(schema_path):
        print("ERROR: schema file not found (use --schema)")
        return 2
    try:
        schema = V.load_json(schema_path)
    except Exception:
        print("ERROR: schema file cannot be read as JSON")
        return 2
    problems = []
    if not isinstance(schema, dict) or schema.get("$schema") != "https://json-schema.org/draft/2020-12/schema":
        print("ERROR: schema is not draft 2020-12")
        return 2
    V.lint_schema(schema, "#", problems)
    if problems:
        print("ERROR: schema uses unsupported keywords; run validate_intake.py")
        return 2

    try:
        doc = V.load_json(src)
    except FileNotFoundError:
        print("ERROR: file not found")
        return 2
    except OSError:
        print("ERROR: file cannot be read")
        return 2
    except Exception:
        # duplicate key, BOM, bad UTF-8, bad JSON: all are violations of the input format
        print("FAIL: 1 violations; run validate_intake.py first")
        return 1
    errs = V.validate(doc, schema, (), schema) + V.extra_checks(doc)
    if errs:
        print("FAIL: %d violations; run validate_intake.py first" % len(errs))
        return 1

    text = render(doc, os.path.basename(src), V.d1_gate)
    src_name, out_name = os.path.basename(src), os.path.basename(out)

    if opts["check"]:
        try:
            with open(out, "rb") as f:
                raw = f.read()
            current = raw.decode("utf-8").replace("\r\n", "\n")
        except (OSError, UnicodeDecodeError):
            current = None
        if current is not None and current == text:
            print("OK: %s matches %s" % (out_name, src_name))
            return 0
        print("FAIL: %s was not generated from the current %s; edit the JSON and regenerate" % (out_name, src_name))
        return 1

    tmp = "%s.tmp-%d" % (out, os.getpid())
    try:
        with open(tmp, "w", encoding="utf-8", newline="\n") as f:
            f.write(text)
        os.replace(tmp, out)
    except Exception:
        try:
            os.remove(tmp)
        except OSError:
            pass
        print("ERROR: cannot write the output file")
        return 2
    print("OK: wrote %s (%d items, %d manual_only)" % (out_name, len(doc.get("items", [])),
                                                    len(doc.get("manual_only", []))))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except SystemExit:
        raise
    except Exception:
        print("ERROR: internal error")
        sys.exit(2)
