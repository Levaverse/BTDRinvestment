#!/usr/bin/env python3
"""Validate docs/intake-checklist.json against intake-checklist.schema.json.

Usage:
    python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json [--schema <schema-file>] [--d1-gate]
        [--workflows <dir> | --no-workflows | --dev-template]
    python3 -I .ai/bin/validate_intake.py --list-workflow-refs [--workflows <dir>]

Lives in the template's .ai/bin/ (protected path); the project's docs/ holds the schema.
In a finalized project it also checks that every vars. / secrets. / environment: name the
project's .github/workflows/ use is accounted for in the checklist (R14, R15).

Exit code: 0 = valid, 1 = violations found, 2 = usage / IO / schema problem.
--no-workflows and --dev-template skip the workflow check (diagnostics, the unfinalized template); the D1 gate
(--d1-gate) is the formal result and refuses to run without that check. A workflows directory with no workflow
file, or a workflow file with no recognizable job, is an error (exit 2), not "nothing to cover".

Design notes
- Pure standard library. `python -I` ignores the user site-packages, so the
  `jsonschema` package cannot be relied on here; this file contains a small
  evaluator for exactly the JSON Schema (draft 2020-12) keywords the schema uses.
  Unknown keywords in the schema make the run fail closed (exit 2).
- Output is ASCII only and prints only the field path and the rule that failed,
  never the offending value (the file may be one typo away from containing a secret).
- Extra checks beyond the schema: UTF-8 without BOM, duplicate JSON keys,
  NaN/Infinity, ids unique across items and manual_only.
- Workflow references (R14, R15): the workflow files are read as block-style YAML by indentation (no YAML
  library): `jobs:` and job keys may carry comments and use any consistent indentation, block scalars are text,
  and every job's Environment is read from its own `environment:` key. Keys and values are read as YAML reads them:
  quoted keys ("if", 'environment') and quoted values are decoded, a comment never counts, a `#` inside quotes is
  no comment. A `${{ }}` ends at the first `}}` outside a single-quoted string; `vars` / `secrets` must always be
  followed by `.NAME`. Variable, secret and context names are compared without regard to case (as GitHub does), and
  Environment names in lower case.
  Anything this reader cannot place (tabs, anchors, aliases and tags anywhere including flow style, flow-style jobs,
  a quote or bracket that never closes, an expression that does not end in its line, a dynamic Environment it
  cannot fully enumerate) is an error (exit 2) with file name and line number, never silently skipped.
"""
import json
import os
import re
import sys

ANNOTATIONS = {"$schema", "$id", "$comment", "title", "description", "default", "examples", "$defs"}
KEYWORDS = {
    "type", "enum", "const", "pattern", "minLength", "maxLength", "minimum", "maximum",
    "minItems", "maxItems", "uniqueItems", "items", "contains", "properties", "required",
    "additionalProperties", "allOf", "oneOf", "anyOf", "not", "if", "then", "else", "$ref",
}
MAX_PRINT = 60


# ---------------------------------------------------------------- loading

class DupKey(Exception):
    pass


def _pairs(pairs):
    seen = set()
    for k, _ in pairs:
        if k in seen:
            raise DupKey()
        seen.add(k)
    return dict(pairs)


def _bad_const(_name):
    raise ValueError("non-finite number")


def load_json(path):
    with open(path, "rb") as f:
        raw = f.read()
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("BOM not allowed (R11)")
    text = raw.decode("utf-8")  # strict
    return json.loads(text, object_pairs_hook=_pairs, parse_constant=_bad_const)


# ---------------------------------------------------------------- schema lint

def lint_schema(node, path, problems):
    if isinstance(node, bool):
        return
    if not isinstance(node, dict):
        problems.append(path + ": schema node is not an object")
        return
    for k, v in node.items():
        if k not in KEYWORDS and k not in ANNOTATIONS:
            problems.append("%s: unsupported keyword '%s'" % (path, k))
        if k in ("properties", "$defs") and isinstance(v, dict):
            for name, sub in v.items():
                lint_schema(sub, "%s/%s/%s" % (path, k, name), problems)
        elif k in ("allOf", "oneOf", "anyOf") and isinstance(v, list):
            for i, sub in enumerate(v):
                lint_schema(sub, "%s/%s/%d" % (path, k, i), problems)
        elif k in ("items", "contains", "not", "if", "then", "else", "additionalProperties"):
            if isinstance(v, (dict, bool)):
                lint_schema(v, "%s/%s" % (path, k), problems)


# ---------------------------------------------------------------- evaluator

_re_cache = {}


def compile_pattern(p):
    r = _re_cache.get(p)
    if r is None:
        # ECMA-262 '$' only matches at the very end; Python's also matches before a
        # trailing newline. Make a terminal '$' strict.
        if p.endswith("$") and not p.endswith("\\$"):
            p = p[:-1] + "\\Z"
        r = re.compile(p)
        _re_cache[p] = r
    return r


def jtype(x):
    if x is None:
        return "null"
    if isinstance(x, bool):
        return "boolean"
    if isinstance(x, int):
        return "integer"
    if isinstance(x, float):
        return "integer" if x.is_integer() else "number"
    if isinstance(x, str):
        return "string"
    if isinstance(x, list):
        return "array"
    if isinstance(x, dict):
        return "object"
    return "unknown"


def type_ok(x, t):
    jt = jtype(x)
    if t == "number":
        return jt in ("integer", "number")
    return jt == t


def jeq(a, b):
    ta, tb = jtype(a), jtype(b)
    if ta in ("integer", "number") and tb in ("integer", "number"):
        return a == b
    if ta != tb:
        return False
    if ta == "array":
        return len(a) == len(b) and all(jeq(x, y) for x, y in zip(a, b))
    if ta == "object":
        return a.keys() == b.keys() and all(jeq(a[k], b[k]) for k in a)
    return a == b


def resolve(ref, root):
    if not ref.startswith("#/"):
        raise ValueError("only local $ref supported")
    node = root
    for part in ref[2:].split("/"):
        node = node[part.replace("~1", "/").replace("~0", "~")]
    return node


def best_branch(branches, schemas, inst, root):
    """Pick the failing branch to report: prefer branches whose own `type` accepts the
    instance (so a bad object is reported against the object branch, not the null one)."""
    cands = []
    for b, s in zip(branches, schemas):
        t = None
        if isinstance(s, dict):
            if "$ref" in s:
                s = resolve(s["$ref"], root)
            t = s.get("type") if isinstance(s, dict) else None
        if t is None or type_ok(inst, t):
            cands.append(b)
    return min(cands or branches, key=len)


def validate(inst, sch, path, root):
    """Return a list of (path_tuple, rule_text)."""
    if sch is True:
        return []
    if sch is False:
        return [(path, "false schema")]
    errs = []
    cmt = sch.get("$comment")

    def add(rule, comment=None):
        c = comment if comment is not None else cmt
        errs.append((path, rule + (" [" + c + "]" if c else "")))

    if "$ref" in sch:
        errs += validate(inst, resolve(sch["$ref"], root), path, root)

    if "type" in sch:
        ts = sch["type"] if isinstance(sch["type"], list) else [sch["type"]]
        if not any(type_ok(inst, t) for t in ts):
            add("type")
            return errs  # further keyword checks would be noise
    if "enum" in sch and not any(jeq(inst, e) for e in sch["enum"]):
        add("enum")
    if "const" in sch and not jeq(inst, sch["const"]):
        add("const")

    if isinstance(inst, str):
        if "minLength" in sch and len(inst) < sch["minLength"]:
            add("minLength")
        if "maxLength" in sch and len(inst) > sch["maxLength"]:
            add("maxLength")
        if "pattern" in sch and not compile_pattern(sch["pattern"]).search(inst):
            add("pattern")

    if jtype(inst) in ("integer", "number"):
        if "minimum" in sch and inst < sch["minimum"]:
            add("minimum")
        if "maximum" in sch and inst > sch["maximum"]:
            add("maximum")

    if isinstance(inst, list):
        if "minItems" in sch and len(inst) < sch["minItems"]:
            add("minItems")
        if "maxItems" in sch and len(inst) > sch["maxItems"]:
            add("maxItems")
        if sch.get("uniqueItems"):
            dumped = [json.dumps(x, sort_keys=True) for x in inst]
            if len(set(dumped)) != len(dumped):
                add("uniqueItems")
        if "items" in sch:
            for i, x in enumerate(inst):
                errs += validate(x, sch["items"], path + (i,), root)
        if "contains" in sch:
            if not any(not validate(x, sch["contains"], path, root) for x in inst):
                sub = sch["contains"]
                add("contains", sub.get("$comment") if isinstance(sub, dict) else None)

    if isinstance(inst, dict):
        props = sch.get("properties", {})
        for k in sch.get("required", []):
            if k not in inst:
                errs.append((path, "required: missing '%s'" % k))
        for k, v in inst.items():
            if k in props:
                errs += validate(v, props[k], path + (k,), root)
            elif "additionalProperties" in sch:
                ap = sch["additionalProperties"]
                if ap is False:
                    errs.append((path + (k,), "additionalProperties: field not allowed"))
                elif ap is not True:
                    errs += validate(v, ap, path + (k,), root)

    for sub in sch.get("allOf", []):
        errs += validate(inst, sub, path, root)

    if "not" in sch:
        if not validate(inst, sch["not"], path, root):
            sub = sch["not"]
            c = sub.get("$comment") if isinstance(sub, dict) else None
            add("not", c)

    if "anyOf" in sch:
        branches = [validate(inst, s, path, root) for s in sch["anyOf"]]
        if all(branches):
            errs.append((path, "anyOf: no branch matches"))
            errs += best_branch(branches, sch["anyOf"], inst, root)

    if "oneOf" in sch:
        branches = [validate(inst, s, path, root) for s in sch["oneOf"]]
        ok = sum(1 for b in branches if not b)
        if ok == 0:
            errs.append((path, "oneOf: no branch matches"))
            errs += best_branch(branches, sch["oneOf"], inst, root)
        elif ok > 1:
            errs.append((path, "oneOf: more than one branch matches"))

    if "if" in sch:
        if not validate(inst, sch["if"], path, root):
            if "then" in sch:
                errs += validate(inst, sch["then"], path, root)
        elif "else" in sch:
            errs += validate(inst, sch["else"], path, root)

    return errs


# ---------------------------------------------------------------- reporting

_SAFE = re.compile(r"[^A-Za-z0-9_.-]")
_ID = re.compile(r"^[a-z0-9][a-z0-9-]{0,47}$")


def seg(x):
    if isinstance(x, int):
        return "[%d]" % x
    return "." + _SAFE.sub("?", str(x))[:40]


def render_path(path, doc):
    s = "$" + "".join(seg(p) for p in path)
    # add the item id (only when it is a well-formed id) to make the report easy to read
    if len(path) >= 2 and path[0] in ("items", "manual_only") and isinstance(path[1], int):
        try:
            iid = doc[path[0]][path[1]]["id"]
            if isinstance(iid, str) and _ID.match(iid):
                s += " (id=%s)" % iid
        except (KeyError, IndexError, TypeError):
            pass
    return s


BATCH_STEPS = {1: {"D1", "D3", "E2", "E3"}, 2: {"E3", "F2"}, 3: {"F2"}}
VERIFY_STEPS = {"D1", "D3", "E2", "E3", "F2"}
RESERVED = {"ci", "runner", "maintainer"}  # consumers that are not modules (a module id may not be one of these)


def int_value(x):
    """The integer a JSON value stands for, with the schema's own integer semantics (jtype): 1, 1.0 and 1e0
    are all the integer 1, and a boolean is not an integer. None when x is not an integer."""
    if jtype(x) != "integer":
        return None
    return int(x)


def d1_gate(item):
    """True when D1 must block on this item: batch 1, verified at D1, and some F1 consumer cannot run without it."""
    if not isinstance(item, dict):
        return False
    consumers = item.get("consumers") if isinstance(item.get("consumers"), list) else []
    return (item.get("verify_step") == "D1" and int_value(item.get("batch")) == 1
            and any(isinstance(c, dict) and c.get("step") == "F1" and c.get("need") == "mock" for c in consumers))


def needs_contract_smoke(item):
    """R13: True when the item must carry a contract smoke (its contract_smoke may not be null): it has a callback
    address, or a module needs it for real verification, or the maintainer verifies it for real at E3 or F2."""
    if not isinstance(item, dict):
        return False
    if item.get("callback_url") is not None:
        return True
    consumers = item.get("consumers") if isinstance(item.get("consumers"), list) else []
    for c in consumers:
        if not isinstance(c, dict) or c.get("need") != "real":
            continue
        by = c.get("by")
        if isinstance(by, str) and by not in RESERVED:
            return True
        if by == "maintainer" and c.get("step") in ("E3", "F2"):
            return True
    return False


def contract_pending_d1(item):
    """True when the item has a contract smoke due at D1 that is not done yet: its evidence is missing or not pass."""
    if not isinstance(item, dict):
        return False
    cs = item.get("contract_smoke")
    if not isinstance(cs, dict) or cs.get("when") != "D1":
        return False
    ev = cs.get("evidence")
    return not (isinstance(ev, dict) and ev.get("conclusion") == "pass")


# ---------------------------------------------------------------- workflow references (R14, R15)

class WorkflowParseError(Exception):
    """A workflow file uses a form this reader cannot read; the message is safe to print."""


class NoWorkflowsError(WorkflowParseError):
    """The directory holds no workflow file, or a workflow file in it has no job this reader recognizes."""


class Requirement(object):
    """One thing the workflows need: refs (any one of them is enough), the job's Environments
    (empty = repository scope; always empty for environment: needs) and where it is used."""

    def __init__(self, refs, envs, locations):
        self.refs = refs
        self.envs = envs
        self.locations = locations


# Repository variables the test-preview workflows (e2e.yml, e2e-status.yml) cannot run without: with one of them unset
# the deploy job is skipped and every PR waits for an e2e result that never comes. A project that still uses them must
# place them in github_repo_variables of an item that blocks D1, so that D1 and preflight read the repository for them;
# a covers entry or a manual_only mention is not enough for these (R14).
REQUIRED_REPO_VARIABLES = (
    "TEST_VERCEL_DEPLOYMENT_ENV", "TEST_VERCEL_PROJECT_ID", "TEST_VERCEL_ACTOR_ID",
    "TEST_VERCEL_PROJECT_SLUG", "TEST_VERCEL_PREVIEW_SUFFIX",
)

_NAME = r"[A-Za-z_][A-Za-z0-9_]*"
# GitHub reads the context names and the variable / secret names without regard to case (names are kept upper-case
# there): a reference is normalized to `vars.NAME` / `secrets.NAME` the moment it is read, and compared that way.
_WF_REF = re.compile(r"\b(vars|secrets)\.(" + _NAME + r")", re.I)
# `vars` / `secrets` anywhere in an expression that is not the start of `vars.NAME`: vars['X'], vars . X, vars.*,
# toJSON(vars) ... the name cannot be told, so the reader refuses (a property called vars of something else is not meant)
_WF_BARE_CTX = re.compile(r"(?<![.\w])(?:vars|secrets)\b(?!\.[A-Za-z_])", re.I)
_WF_CHAIN = re.compile(r"^\s*(?:vars|secrets)\." + _NAME + r"(?:\s*\|\|\s*(?:vars|secrets)\." + _NAME + r")+\s*$", re.I)
_WF_LITERAL = re.compile(r"'(?:[^']|'')*'")
# \x24 \u0024 \U00000024 ...: an escape that can spell any character of `${{ }}` or of a string literal
_WF_HEX_ESCAPE = re.compile(r"\\[xuU]")
# NEL, LS, PS: line breaks of YAML 1.1 that this reader does not split lines on
_WF_ODD_BREAK = re.compile("[\u0085\u2028\u2029]")
_WF_DASH = re.compile(r"^-(?:[ \t]+|$)")
_WF_KEY = re.compile(r"""^(?P<key>[A-Za-z0-9_][A-Za-z0-9_.-]*|'[^']*'|"[^"]*")[ \t]*:(?:[ \t]+(?P<val>.*))?$""")
_WF_BLOCK = re.compile(r"[|>][0-9+-]{0,2}")
_WF_JOB_ID = re.compile(r"[A-Za-z_][A-Za-z0-9_-]*")
_WF_ENV_PLAIN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_.-]*$")
_WF_DOC_MARK = re.compile(r"^(---|\.\.\.)(?:[ \t]|$)")
_WF_TOKEN = re.compile(r"\s*(?:(?P<str>'(?:[^']|'')*')|(?P<op>&&|\|\||==|!=|<=|>=|[<>!(),\[\]*])|(?P<word>[A-Za-z0-9_.-]+))")
_SAFE_FILE = re.compile(r"[^A-Za-z0-9_.-]")


def _wf_fail(fname, lineno, what="expression"):
    raise WorkflowParseError("%s:%d: cannot parse workflow %s (R14)" % (_SAFE_FILE.sub("?", fname), lineno, what))


class _Ln(object):
    """One line the reader keeps: line number, indentation, text without indentation, and whether it is the
    content of a scalar that goes on over several lines (a block scalar `run: |`, or the lines of a quoted scalar),
    which is text for the expression scan but never structure or a comment.

    For the other lines: key (the decoded `key` of a `key: value` line, else None), val (the raw text after it, or
    the whole entry) and vtext (what the expression scan reads: val without its comment, decoded when it is one
    quoted scalar; the lines of a multi-line single-quoted scalar are decoded one by one). A line where a flow collection (`{ }`, `[ ]`) starts has no vtext but items: what the expression
    scan reads in the whole collection, decoded (see _FlowReader); None for every other line."""
    __slots__ = ("n", "indent", "text", "scalar", "key", "val", "vtext", "items")

    def __init__(self, n, indent, text, scalar, key=None, val="", vtext=None):
        self.n, self.indent, self.text, self.scalar = n, indent, text, scalar
        self.key, self.val, self.items = key, val, None
        self.vtext = (text if scalar else "") if vtext is None else vtext  # (a scalar line: what the scan reads is its text)


def _wf_quoted_end(value):
    """Index of the closing quote of a value that starts with a quote (-1: not closed)."""
    q, i = value[0], 1
    while i < len(value):
        c = value[i]
        if q == '"' and c == "\\":
            i += 2
            continue
        if c == q:
            if q == "'" and value[i + 1:i + 2] == "'":
                i += 2
                continue
            return i
        i += 1
    return -1


def _wf_strip_comment(value):
    """The value without its trailing ` # comment` (a quoted value is cut after its closing quote)."""
    value = value.strip()
    if value[:1] in ("'", '"'):
        end = _wf_quoted_end(value)
        if end >= 0:
            rest = value[end + 1:]
            if not rest.strip() or re.match(r"[ \t]+#", rest):
                return value[:end + 1]
        return value
    m = re.search(r"(?:^|[ \t])#", value)
    return value[:m.start()].rstrip() if m else value


_YAML_ESCAPES = {"0": "\0", "a": "\a", "b": "\b", "t": "\t", "\t": "\t", "n": "\n", "v": "\v", "f": "\f", "r": "\r",
                 "e": "\x1b", " ": " ", '"': '"', "/": "/", "\\": "\\", "N": "\x85", "_": "\xa0",
                 "L": "\u2028", "P": "\u2029"}
_YAML_HEX = {"x": 2, "u": 4, "U": 8}


def _wf_decode(value, fname, lineno, what="expression"):
    """The text of a quoted scalar (value starts and ends with its quote). A double-quoted scalar is decoded like
    YAML does (`\\"`, `\\u0024` ...), so the expression scan sees what GitHub sees; an escape that does not exist is an error."""
    inner = value[1:-1]
    if value[0] == "'":
        return inner.replace("''", "'")
    out, i = [], 0
    while i < len(inner):
        c = inner[i]
        if c != "\\":
            out.append(c)
            i += 1
            continue
        e = inner[i + 1:i + 2]
        if e in _YAML_ESCAPES:
            out.append(_YAML_ESCAPES[e])
            i += 2
        elif e in _YAML_HEX:
            digits = inner[i + 2:i + 2 + _YAML_HEX[e]]
            if len(digits) != _YAML_HEX[e] or not re.fullmatch(r"[0-9A-Fa-f]+", digits):
                _wf_fail(fname, lineno, what)
            code = int(digits, 16)
            if code > 0x10FFFF or 0xD800 <= code <= 0xDFFF:
                _wf_fail(fname, lineno, what)
            out.append(chr(code))
            i += 2 + _YAML_HEX[e]
        else:
            _wf_fail(fname, lineno, what)
    return "".join(out)


def _wf_unquote(value, fname, lineno, what="expression"):
    if _wf_quoted_end(value) != len(value) - 1:
        _wf_fail(fname, lineno, what)
    return _wf_decode(value, fname, lineno, what)


def _wf_key_text(raw, fname, lineno):
    """The key a `key:` line stands for: a quoted key is the text inside its quotes, decoded ("i\\u0066" is `if`)."""
    return _wf_decode(raw, fname, lineno, "structure") if raw[:1] in ("'", '"') else raw


def _wf_flow_walk(text, depth, fname, lineno):
    """Walk flow-style text (`{...}` / `[...]`, possibly over several lines): (the text up to a comment, the nesting
    depth at its end). A `#` inside a quoted string is no comment. An anchor, an alias or a tag where a node starts
    could move text between jobs: an error, like in block style. The text itself is read by _FlowReader."""
    i, start, cut = 0, True, len(text)
    while i < len(text):
        c = text[i]
        if c in " \t":
            i += 1
            continue
        if c == "#" and (i == 0 or text[i - 1] in " \t"):
            cut = i
            break
        if start and c in "&*!":
            _wf_fail(fname, lineno, "structure")
        if start and c in "'\"":
            end = _wf_quoted_end(text[i:])
            if end < 0:
                _wf_fail(fname, lineno, "structure")
            i += end + 1
            start = False
            continue
        if c in "{[":
            depth += 1
            start = True
        elif c in "}]":
            depth -= 1
            if depth < 0:
                _wf_fail(fname, lineno, "structure")
            start = False
        else:
            start = c in ",:"
        i += 1
    return text[:cut].rstrip(), depth


class _FlowReader(object):
    """Reads one flow collection (`{ }` / `[ ]`, over one or several lines) the way YAML does, and collects what the
    expression scan has to read: items = [(kind, text, line number)]. Every key and value is a scalar read by its YAML
    rules: a single-quoted one has its `''` resolved, a double-quoted one its escapes, a plain one (no quotes, ends at
    `,` `[` `]` `{` `}` or at a `:` that is followed by a space or one of those) its line breaks folded. kind is "if"
    for the value of an `if` key (a whole expression) and "text" for all the rest. What it cannot place is an error
    naming the line: an anchor, an alias, a tag, an explicit `? ` key, a `<<` merge key, a block scalar indicator,
    a collection as the value of `if`, text where a `,` or the closing bracket belongs (an unquoted `${{ }}` in a
    flow collection is that: its `{` is not part of a plain scalar), and text after the closing bracket."""

    def __init__(self, parts, fname):
        self.fname, self.starts, self.i, self.items, text = fname, [], 0, [], ""
        for lineno, piece in parts:
            self.starts.append((len(text), lineno))
            text += piece + "\n"
        self.s = text

    def line(self, pos):
        found = self.starts[0][1]
        for offset, lineno in self.starts:
            if offset <= pos:
                found = lineno
        return found

    def fail(self, pos=None):
        _wf_fail(self.fname, self.line(self.i if pos is None else pos), "structure")

    def peek(self):
        return self.s[self.i:self.i + 1]

    def skip(self):
        while self.peek() in (" ", "\t", "\n"):
            self.i += 1

    def collection(self):
        close = "}" if self.peek() == "{" else "]"
        self.i += 1
        while True:
            self.skip()
            c = self.peek()
            if c == close:
                self.i += 1
                return
            if not c or c in ",]}":
                self.fail()
            self.entry(close == "}")
            self.skip()
            c = self.peek()
            if c == ",":
                self.i += 1
            elif c != close:
                self.fail()

    def entry(self, in_map):
        key = self.node()
        self.skip()
        if self.peek() == ":":  # (a plain key stops at a `:` only where it is the separator)
            self.i += 1
            self.skip()
            c = self.peek()
            self.pair(key, None if not c or c in ",]}" else self.node())
        elif in_map:
            self.pair(key, None)  # a key without a value
        else:
            self.emit(key)

    def node(self):
        pos, c = self.i, self.peek()
        if c in ("&", "*", "!"):
            self.fail()
        if c in ("{", "["):
            self.collection()
            return ("c", None, pos, False)
        if c in ("'", '"'):
            end = _wf_quoted_end(self.s[pos:])
            raw = self.s[pos:pos + end + 1]
            if end < 0 or "\n" in raw:
                self.fail()
            self.i = pos + end + 1
            return ("s", _wf_decode(raw, self.fname, self.line(pos), "structure"), pos, True)
        s, j, nxt = self.s, pos, self.s[pos + 1:pos + 2]
        if not c or c in ",]}|>%@`#" or (c in "-?:" and (not nxt or nxt in " \t\n,[]{}")):
            self.fail()
        while j < len(s) and not (s[j] in ",[]{}" or (s[j] == ":" and (j + 1 >= len(s) or s[j + 1] in " \t\n,[]{}"))):
            j += 1
        self.i = j
        return ("s", re.sub(r"[ \t]*\n[ \t]*", " ", s[pos:j].strip()), pos, False)

    def emit(self, node, kind="text"):
        if node is not None and node[0] == "s":
            self.items.append((kind, node[1], self.line(node[2])))

    def pair(self, key, value):
        if key[0] == "s":
            if key[1] == "<<" and not key[3]:
                self.fail(key[2])
            self.emit(key)
            if key[1] == "if" and value is not None:
                if value[0] != "s":
                    self.fail(value[2])
                self.emit(value, "if")
                return
        self.emit(value)


def _wf_flow_items(parts, fname):
    """The items (see _FlowReader) of the flow collection the lines `parts` ([(line number, text without its
    comment)]) make up."""
    reader = _FlowReader(parts, fname)
    reader.collection()
    reader.skip()
    if reader.i < len(reader.s):
        reader.fail()  # text after the closing bracket
    return reader.items


def _wf_line_info(body, indent, flow, fname, lineno):
    """(key, val, vtext, flow depth after the line, unclosed quote text or None, whether the line is text of a flow
    collection: then vtext is the text of the line without its comment) of a content line (see _Ln)."""
    core, _, _ = _wf_core(body, indent)
    m = _WF_KEY.match(core) if flow == 0 else None
    if m:
        key, val = _wf_key_text(m.group("key"), fname, lineno), (m.group("val") or "").strip()
    else:
        key, val = None, (core if flow == 0 else body).strip()  # (inside a flow collection a `- ` is no list entry)
    if flow == 0 and val[:1] in ("'", '"'):
        end = _wf_quoted_end(val)
        if end < 0:
            return key, val, val, 0, val, False  # the quoted scalar goes on in the next lines
        rest = val[end + 1:]
        if rest.strip() and not re.match(r"[ \t]+#", rest):
            _wf_fail(fname, lineno, "structure")  # text after the closing quote
        return key, val, _wf_decode(val[:end + 1], fname, lineno), 0, None, False
    if flow > 0 or val[:1] in ("{", "["):
        vtext, flow = _wf_flow_walk(val, flow, fname, lineno)
        return key, val, vtext, flow, None, True
    return key, val, _wf_strip_comment(val), 0, None, False


def _wf_core(text, indent):
    """Strip the `- ` entry prefixes: (text after them, its column, column of the last dash or None)."""
    col, dash = indent, None
    while True:
        m = _WF_DASH.match(text)
        if not m:
            return text, col, dash
        dash = col
        col += m.end()
        text = text[m.end():]


def _wf_block_parent(text, indent):
    """The column a block scalar's content must be indented beyond, when this line opens one (else None)."""
    core, col, dash = _wf_core(text, indent)
    m = _WF_KEY.match(core)
    if m:
        value, parent = m.group("val") or "", col
    else:
        value, parent = core, (dash if dash is not None else indent)
    return parent if _WF_BLOCK.fullmatch(_wf_strip_comment(value)) else None


def _wf_single_quoted_lines(lns):
    """The lines of a multi-line single-quoted scalar (its first line, and the lines that follow, the last one ending
    with the closing quote) are read one by one, each with the quotes dropped and YAML's doubled quote resolved:
    `''` is one `'`, not the end and the start of an expression's string."""
    for k, ln in enumerate(lns):
        text = ln.val[1:] if k == 0 else ln.text
        ln.vtext = (text[:-1] if k == len(lns) - 1 else text).replace("''", "'")


def _wf_lines(text, fname):
    """Classify every line of a workflow: blank lines and comments are dropped, the content of block scalars and
    the further lines of a quoted scalar are kept as text. Tab indentation, a second document and anything else that
    is not block-style YAML (or flow style on the value side) is an error."""
    out, block, started = [], None, False
    quote = flow = 0  # quote: [line, text, lines] of a quoted scalar still open; flow: depth of an open { } / [ ]
    flow_first, flow_parts = None, []  # the line a flow collection starts on, and its lines so far: (line, text)
    if text.startswith("\ufeff"):
        text = text[1:]
    for n, raw in enumerate(re.split(r"\r\n|\r|\n", text), 1):
        if _WF_ODD_BREAK.search(raw):
            _wf_fail(fname, n, "structure")
        if block is not None:
            if not raw.strip():
                continue
            ind = len(raw) - len(raw.lstrip(" "))
            if ind > block:
                out.append(_Ln(n, ind, raw[ind:].rstrip(), True))
                continue
            block = None
        if quote:
            if raw.strip():  # an empty line inside the quotes is content, and nothing to scan
                line = raw.strip()
                quote[1] += "\n" + line
                end = _wf_quoted_end(quote[1])
                if end >= 0:  # the closing line: what follows the quote may only be a comment, which is not text
                    tail = quote[1][end + 1:]
                    if (tail.strip() and not re.match(r"[ \t]+#", tail)) or (
                            quote[1][:1] == '"' and _WF_HEX_ESCAPE.search(quote[1][:end + 1])):
                        _wf_fail(fname, n, "structure")
                    line = line[:len(line) - len(tail)]
                out.append(_Ln(n, len(raw) - len(raw.lstrip(" \t")), line, True))
                quote[2].append(out[-1])
                if end >= 0:
                    if quote[1][:1] == "'":
                        _wf_single_quoted_lines(quote[2])
                    quote = 0
            continue
        stripped = raw.strip()
        if not stripped or stripped.startswith("#"):
            continue
        lead = raw[:len(raw) - len(raw.lstrip(" \t"))]
        if "\t" in lead:
            _wf_fail(fname, n, "structure")  # YAML does not allow tabs in indentation
        body = raw[len(lead):].rstrip()
        if not lead and _WF_DOC_MARK.match(body):
            rest = body[3:].strip()
            if body.startswith("---") and not started and (not rest or rest.startswith("#")):
                continue
            _wf_fail(fname, n, "structure")  # a second document, or content after the markers
        started = True
        key, val, vtext, flow, openq, in_flow = _wf_line_info(body, len(lead), flow, fname, n)
        out.append(_Ln(n, len(lead), body, False, key, val, "" if in_flow else vtext))
        if in_flow:  # the collection is read as a whole once it is closed, and its items belong to its first line
            if flow_first is None:
                flow_first = out[-1]
            flow_parts.append((n, vtext))
            if flow == 0:
                flow_first.items = _wf_flow_items(flow_parts, fname)
                flow_first, flow_parts = None, []
        if openq is not None:
            quote = [n, openq, [out[-1]]]  # line, text so far, the lines it is made of
        block = _wf_block_parent(body, len(lead))
    if quote or flow:
        _wf_fail(fname, quote[0] if quote else (out[-1].n if out else 1), "structure")  # a quote or bracket never closed
    return out


def _wf_key_line(ln, fname, what="structure"):
    """(key, value without comment) of a `key: value` line; anything else (a list entry, a flow form,
    an anchor, an alias, a merge key) is an error: the scope could not be told."""
    core, _, dash = _wf_core(ln.text, ln.indent)
    m = _WF_KEY.match(core)
    if dash is not None or not m:
        _wf_fail(fname, ln.n, what)
    key = _wf_key_text(m.group("key"), fname, ln.n)
    val = _wf_strip_comment(m.group("val") or "")
    if key == "<<" or val[:1] in ("&", "*", "!"):
        _wf_fail(fname, ln.n, what)
    return key, val


def _wf_no_alias(ln, fname):
    """Anchors, aliases, tags and merge keys can move text between jobs: not supported anywhere."""
    core, _, dash = _wf_core(ln.text, ln.indent)
    m = _WF_KEY.match(core)
    if re.match(r"<<[ \t]*:", core):
        _wf_fail(fname, ln.n, "structure")
    if m:
        if _wf_strip_comment(m.group("val") or "")[:1] in ("&", "*", "!"):
            _wf_fail(fname, ln.n, "structure")
    elif dash is not None and _wf_strip_comment(core)[:1] in ("&", "*", "!"):
        _wf_fail(fname, ln.n, "structure")


def _wf_structure(lines, fname):
    """Split the lines into the workflow-level lines and the jobs: [(job id, lines)]. Indentation may be anything
    consistent; `jobs:` may carry a comment; a flow-style `jobs:` or job is an error."""
    top, jobs, names = [], [], set()
    base = jc = None
    in_jobs = seen_jobs = False
    target = top
    for ln in lines:
        if ln.scalar:
            target.append(ln)
            continue
        _wf_no_alias(ln, fname)
        if base is None:
            base = ln.indent
        if ln.indent < base:
            _wf_fail(fname, ln.n, "structure")
        if ln.indent == base:
            key, val = _wf_key_line(ln, fname)
            if key == "jobs":
                if seen_jobs or val:
                    _wf_fail(fname, ln.n, "structure")
                seen_jobs = in_jobs = True
                jc, target = None, []
                continue
            in_jobs, target = False, top
            top.append(ln)
            continue
        if not in_jobs:
            top.append(ln)
            continue
        if jc is None:
            jc = ln.indent
        if ln.indent < jc:
            _wf_fail(fname, ln.n, "structure")
        if ln.indent == jc:
            key, val = _wf_key_line(ln, fname)
            if val or not _WF_JOB_ID.fullmatch(key) or key in names:
                _wf_fail(fname, ln.n, "structure")
            names.add(key)
            target = []
            jobs.append((key, target))
            continue
        target.append(ln)
    return top, jobs


def _wf_split(tokens, op):
    parts, cur, depth = [], [], 0
    for t in tokens:
        if t[0] == "op" and t[1] in "([":
            depth += 1
        elif t[0] == "op" and t[1] in ")]":
            depth -= 1
        if depth == 0 and t == ("op", op):
            parts.append(cur)
            cur = []
        else:
            cur.append(t)
    parts.append(cur)
    return parts


def _wf_unwrap(tokens):
    while len(tokens) >= 2 and tokens[0] == ("op", "(") and tokens[-1] == ("op", ")"):
        depth = 0
        for i, t in enumerate(tokens):
            depth += 1 if t == ("op", "(") else -1 if t == ("op", ")") else 0
            if depth == 0 and i < len(tokens) - 1:
                return tokens  # the first parenthesis closes before the end
        tokens = tokens[1:-1]
    return tokens


def _wf_expr_literals(expr, fname, lineno):
    """Every value `<cond> && 'a' || 'b'` can take. The value positions (the last operand of each `&&` chain, and
    the last `||` operand) must all be string literals, otherwise the Environment is not known: an error."""
    tokens, pos, expr = [], 0, expr.strip()
    while pos < len(expr):
        m = _WF_TOKEN.match(expr, pos)
        if not m:
            _wf_fail(fname, lineno)
        if m.group("str") is not None:
            tokens.append(("str", m.group("str")[1:-1].replace("''", "'")))
        elif m.group("op") is not None:
            tokens.append(("op", m.group("op")))
        else:
            tokens.append(("word", m.group("word")))
        pos = m.end()
    depth = 0
    for t in tokens:
        depth += 1 if t[0] == "op" and t[1] in "([" else -1 if t[0] == "op" and t[1] in ")]" else 0
        if depth < 0:
            _wf_fail(fname, lineno)
    if not tokens or depth != 0:
        _wf_fail(fname, lineno)
    values = set()
    alternatives = _wf_split(tokens, "||")
    for i, alt in enumerate(alternatives):
        chain = _wf_split(alt, "&&")
        if any(not part for part in chain) or (i == len(alternatives) - 1 and len(chain) > 1):
            _wf_fail(fname, lineno)
        value = _wf_unwrap(chain[-1])
        if len(value) != 1 or value[0][0] != "str":
            _wf_fail(fname, lineno)
        values.add(value[0][1])
    return values


def _wf_env_names(value, fname, lineno):
    """The Environment names an `environment:` (or its `name:`) value can take; the value has no comment."""
    if value[:1] in ("'", '"'):
        value = _wf_unquote(value, fname, lineno)
    if value[:1] in ("|", ">", "{", "[", "&", "*", "!"):
        _wf_fail(fname, lineno)
    if "${{" in value:
        inner = value[3:-2] if value.startswith("${{") and value.endswith("}}") else None
        if inner is None or "${{" in inner or "}}" in inner:
            _wf_fail(fname, lineno)  # more than one expression, or text around it
        names = _wf_expr_literals(inner, fname, lineno)
    else:
        names = {value}
    if not names or not all(_WF_ENV_PLAIN.match(x) for x in names):
        _wf_fail(fname, lineno)
    return {x.lower() for x in names}  # Environment names are not case-sensitive on GitHub


def _wf_job_envs(jlines, fname):
    """The job's Environments, read from the job's own `environment:` key (plain name, dynamic expression or
    mapping with `name:`); a job without the key runs in the repository scope (empty set)."""
    body = [ln for ln in jlines if not ln.scalar]
    if not body:
        return set()
    bc = body[0].indent
    envs, seen = set(), False
    for k, ln in enumerate(body):
        if ln.indent < bc:
            _wf_fail(fname, ln.n, "structure")
        if ln.indent > bc or _WF_DASH.match(ln.text):
            continue  # deeper lines belong to a key above; `- ` entries are a list of the key above
        key, val = _wf_key_line(ln, fname)
        if key != "environment":
            continue
        if seen:
            _wf_fail(fname, ln.n, "structure")
        seen = True
        if val:
            envs |= _wf_env_names(val, fname, ln.n)
            continue
        kids = []
        for other in body[k + 1:]:
            if other.indent <= bc:
                break
            kids.append(other)
        if not kids:
            _wf_fail(fname, ln.n)
        cc, named = kids[0].indent, None
        for kid in kids:
            if kid.indent < cc:
                _wf_fail(fname, kid.n, "structure")
            if kid.indent > cc:
                continue
            key2, val2 = _wf_key_line(kid, fname)
            if key2 == "name":
                if named is not None or not val2:
                    _wf_fail(fname, kid.n)
                named = _wf_env_names(val2, fname, kid.n)
        if named is None:
            _wf_fail(fname, ln.n)
        envs |= named
    return envs


def _wf_exprs(text, fname, lineno):
    """The inner text of every `${{ ... }}` in a text. An expression ends at the first `}}` that is not inside a
    single-quoted string (`''` is a quote inside one), so `${{ format('}}', vars.A) }}` is one expression. One that
    does not end inside the text (the reader never joins lines for it) is an error, and so is a double quote in it:
    the expression syntax has no double-quoted strings."""
    out, i = [], 0
    while True:
        start = text.find("${{", i)
        if start < 0:
            return out
        j, quoted = start + 3, False
        while True:
            if j >= len(text):
                _wf_fail(fname, lineno)
            c = text[j]
            if c == "'":
                quoted = not quoted  # (a doubled quote inside a string closes and opens it again: same result)
            elif quoted:
                pass
            elif c == '"':
                _wf_fail(fname, lineno)
            elif text.startswith("}}", j):
                break
            j += 1
        out.append(text[start + 3:j])
        i = j + 2


def _wf_text_groups(text, fname, lineno, whole=False):
    """Groups of refs ('vars.X' / 'secrets.X' strings, names upper-cased) in the expressions of a text. whole: the
    text itself is an expression (the value of an `if:` without `${{ }}`)."""
    exprs = _wf_exprs(text, fname, lineno)
    if not exprs and whole:
        exprs = [text]
    groups = []
    for expr in exprs:
        flat = _WF_LITERAL.sub("", expr)  # a quoted 'vars.X' is text, not a reference
        if "'" in flat or '"' in flat or "${{" in flat or _WF_BARE_CTX.search(flat):
            _wf_fail(fname, lineno)  # a quote never closed, a nested expression, or vars / secrets without a name
        refs = ["%s.%s" % (k.lower(), v.upper()) for k, v in _WF_REF.findall(flat)
                if not (k.lower() == "secrets" and v.upper() == "GITHUB_TOKEN")]
        if len(refs) > 1 and _WF_CHAIN.match(flat):
            groups.append(sorted(set(refs)))  # a || b: either one is enough
        else:
            groups.extend([r] for r in refs)
    return groups


def _wf_region_groups(lns, fname):
    """Groups of refs in all the lines of a region. Every line is read as the value its key or list entry carries,
    without its comment and decoded when it is one quoted scalar (_Ln.vtext); the keys and values of a flow collection
    are read decoded too, and its `if` values as expressions (_Ln.items); the lines of a block scalar and of a
    multi-line quoted scalar are text. An `if:` value may continue on the next lines (they are joined) and may be
    quoted; its value is an expression with or without `${{ }}`."""
    groups, joined = [], set()
    for k, ln in enumerate(lns):
        if k in joined:
            continue
        if ln.scalar:
            groups.extend(_wf_text_groups(ln.vtext, fname, ln.n))
            continue
        if ln.key is not None:
            groups.extend(_wf_text_groups(ln.key, fname, ln.n))
        if ln.key == "if":
            if ln.items is not None:
                _wf_fail(fname, ln.n)  # the value of an `if` is one expression, not a flow collection
            col = _wf_core(ln.text, ln.indent)[1]
            parts, j = [ln.val], k + 1
            while j < len(lns) and (lns[j].scalar or lns[j].indent > col):
                parts.append(lns[j].text.strip())
                joined.add(j)
                j += 1
            value = _wf_strip_comment(" ".join(p for p in parts if p))
            if value[:1] in ("|", ">"):
                _wf_fail(fname, ln.n)
            if value[:1] in ("'", '"'):
                value = _wf_unquote(value, fname, ln.n)
            groups.extend(_wf_text_groups(value, fname, ln.n, True))
        else:
            groups.extend(_wf_text_groups(ln.vtext, fname, ln.n))
            for kind, text, n in ln.items or ():
                groups.extend(_wf_text_groups(text, fname, n, kind == "if"))
    return groups


def _wf_read(path, fname):
    try:
        with open(path, "rb") as f:
            return f.read().decode("utf-8")
    except (OSError, UnicodeDecodeError):
        raise WorkflowParseError("%s: cannot read workflow file as UTF-8 (R14)" % _SAFE_FILE.sub("?", fname))


def workflow_requirements(workflows_dir):
    """Every vars./secrets./environment: need of the workflow files in workflows_dir, per scope.

    Raises WorkflowParseError for anything it cannot read (never skips silently) and NoWorkflowsError when
    the directory holds no workflow file or a file has no job it recognizes."""
    found = {}

    def add(refs, envs, loc):
        found.setdefault((tuple(sorted(refs)), frozenset(envs)), set()).add(loc)

    files = [f for f in sorted(os.listdir(workflows_dir))
             if f.lower().endswith((".yml", ".yaml")) and os.path.isfile(os.path.join(workflows_dir, f))]
    if not files:
        raise NoWorkflowsError("no workflow file (*.yml, *.yaml) found in the workflows directory (R14)")
    for fname in files:
        safe = _SAFE_FILE.sub("?", fname)
        top, jobs = _wf_structure(_wf_lines(_wf_read(os.path.join(workflows_dir, fname), fname), fname), fname)
        if not jobs:
            raise NoWorkflowsError("%s: no job recognized in this workflow file (R14)" % safe)
        top_groups = _wf_region_groups(top, fname)
        for jname, jlines in jobs:
            envs = _wf_job_envs(jlines, fname)
            loc = "%s#%s" % (safe, jname)
            for e in envs:
                add(["environment:" + e], [], loc)
            for refs in _wf_region_groups(jlines, fname):
                add(refs, envs, loc)
            for refs in top_groups:  # a workflow-level expression is evaluated in every job's own scope
                add(refs, envs, "%s#workflow-level" % safe)
    return [Requirement(refs, envs, sorted(locs)) for (refs, envs), locs in sorted(
        found.items(), key=lambda kv: ("|".join(kv[0][0]), sorted(kv[0][1])))]


def _str_list(value):
    return [x for x in value if isinstance(x, str)] if isinstance(value, list) else []


def _indexed(doc, key):
    """[(index, item)] of the dict entries of doc[key]; the index is the position in the checklist."""
    lst = doc.get(key) if isinstance(doc, dict) else None
    return [(i, it) for i, it in enumerate(lst) if isinstance(it, dict)] if isinstance(lst, list) else []


def _placement(it, key):
    """The names an item places under `key`, upper-cased (GitHub keeps Actions variable and secret names upper-case
    and reads them without regard to case)."""
    p = it.get("placements")
    return {x.upper() for x in _str_list(p.get(key))} if isinstance(p, dict) else set()


_COVER_REF = re.compile(r"(vars|secrets)\.(" + _NAME + r")(@[a-z0-9][a-z0-9-]{0,39})?")


def _covers(it):
    """The item's covers entries with the variable / secret name upper-cased (`vars.my_flag@db-admin` -> `vars.MY_FLAG@db-admin`)."""
    out = set()
    for c in _str_list(it.get("covers")):
        m = _COVER_REF.fullmatch(c)
        out.add("%s.%s%s" % (m.group(1), m.group(2).upper(), m.group(3) or "") if m else c)
    return out


def _accounts(it, ref, scope, manual):
    """True when the item accounts for the workflow reference `ref` (normalized: `vars.NAME`, `secrets.NAME`,
    `environment:<name>`) in `scope` ("repo" or an Environment name): its placements name it where that scope can read
    it, or its covers list it (scoped with @Environment, or unscoped). One definition for R14 and R15. Unscoped
    secrets.X in covers is accepted from manual_only items only."""
    covers = _covers(it)
    if ref.startswith("environment:"):
        return ref in covers
    kind, _, name = ref.partition(".")
    scoped = scope != "repo" and "%s@%s" % (ref, scope) in covers
    if kind == "secrets":
        return (name in _placement(it, "github_repo_secrets")
                or (scope == "db-admin" and name in _placement(it, "github_environment_db_admin"))
                or scoped or (manual and ref in covers))
    return name in _placement(it, "github_repo_variables") or ref in covers or scoped


def _is_required_var(ref):
    return ref.startswith("vars.") and ref[5:].upper() in REQUIRED_REPO_VARIABLES


def required_variables(requirements):
    """The REQUIRED_REPO_VARIABLES (upper-case) that the workflows name. The one answer R14, R15 and D1 (which runs
    them) and preflight 2.5 work from: what the workflows need, however its case is written."""
    return {ref[5:].upper() for r in requirements for ref in r.refs if _is_required_var(ref)}


class Coverage(object):
    """How one workflow need is accounted for in one scope: ok (accounted for in an acceptable way), items (indexes
    of the ordinary items that account for it) and missing (the REQUIRED_REPO_VARIABLES refs of the need that no item
    that blocks D1 places in github_repo_variables)."""

    def __init__(self, req, scope, ok, items, missing):
        self.req, self.scope, self.ok, self.items, self.missing = req, scope, ok, items, missing


def coverage_report(doc, requirements):
    """One Coverage per (workflow need, scope); R14 and R15 both read it, so they cannot disagree about scopes.

    A need is accounted for when any of its refs is (`a || b`), except for the required variables: each of those
    that the need names must be placed in github_repo_variables of an item that blocks D1 (covers entries, manual_only
    mentions and the other names of an `a || b` pair do not count: preflight reads the repository for exactly those)."""
    items = _indexed(doc, "items")
    manual = [it for _, it in _indexed(doc, "manual_only")]
    out = []
    for r in requirements:
        needed = [ref for ref in r.refs if _is_required_var(ref)]
        for scope in (sorted(r.envs) or ["repo"]):
            by = {i for ref in r.refs for i, it in items if _accounts(it, ref, scope, False)}
            if needed:
                missing = [ref for ref in needed
                           if not any(d1_gate(it) and ref[5:].upper() in _placement(it, "github_repo_variables")
                                      for _, it in items)]
                ok = not missing
            else:
                missing = []
                ok = bool(by) or any(_accounts(it, ref, scope, True) for ref in r.refs for it in manual)
            out.append(Coverage(r, scope, ok, by, missing))
    return out


def coverage_errors(doc, requirements, report=None):
    """R14: every workflow need is placed in an item or listed in a covers, per scope."""
    errs = []
    for c in (coverage_report(doc, requirements) if report is None else report):
        if c.ok:
            continue
        where = "" if c.scope == "repo" else " in environment %s" % c.scope
        if c.missing:
            one = len(c.missing) == 1
            rule = ("required by the test-preview workflows: place %s in github_repo_variables of an item that blocks D1 "
                    "(batch 1, verified at D1, F1 mock consumer); covers does not count (R14)" % ("it" if one else "each"))
            errs.append((("coverage",), "%s%s %s %s; used in %s" % (
                ", ".join(c.missing), where, "is" if one else "are", rule, ", ".join(c.req.locations))))
            continue
        errs.append((("coverage",), "%s%s is not placed in any item nor listed in any covers (R14); used in %s"
                     % ("|".join(c.req.refs), where, ", ".join(c.req.locations))))
    return errs


_COVERS_FORM = re.compile(r"(?:(?:vars|secrets)\.[A-Za-z_][A-Za-z0-9_]{0,63}(?:@[a-z0-9][a-z0-9-]{0,39})?"
                          r"|environment:[a-z0-9][a-z0-9-]{0,39})")
_COVERS_ITEM_OK = re.compile(r"(?:environment:db-admin|vars\.[A-Za-z_][A-Za-z0-9_]{0,63}(?:@db-admin)?"
                             r"|secrets\.[A-Za-z_][A-Za-z0-9_]{0,63}@db-admin)")


def covers_errors(doc):
    """R14: ordinary items may only cover db-admin things; production Environments and
    unplaced secrets belong in manual_only. A covers needs an explanation in notes."""
    errs = []
    items = doc.get("items") if isinstance(doc, dict) else None
    if not isinstance(items, list):
        return errs
    for i, it in enumerate(items):
        covers = it.get("covers") if isinstance(it, dict) else None
        if not isinstance(covers, list):
            continue
        for j, c in enumerate(covers):
            if isinstance(c, str) and _COVERS_FORM.fullmatch(c) and not _COVERS_ITEM_OK.fullmatch(c):
                errs.append((("items", i, "covers", j),
                             "only manual_only items may cover production environments or unplaced secrets (R14)"))
        notes = it.get("notes")
        if covers and not (isinstance(notes, str) and notes.strip()):
            errs.append((("items", i, "notes"), "items with covers must explain them in notes (R14)"))
    return errs


def r15_errors(doc, requirements, report=None):
    """R15: an ordinary item that accounts for a workflow need (same scopes as R14) must list ci / mock among its
    consumers. manual_only items have no consumers and are not judged."""
    covering = set()
    for c in (coverage_report(doc, requirements) if report is None else report):
        covering |= c.items
    errs = []
    for i, it in _indexed(doc, "items"):
        if i not in covering:
            continue
        consumers = it.get("consumers") if isinstance(it.get("consumers"), list) else []
        if not any(isinstance(c, dict) and c.get("by") == "ci" and c.get("need") == "mock" for c in consumers):
            errs.append((("items", i, "consumers"),
                         "a workflow needs this item, so consumers must include ci with need mock (R15)"))
    return errs


def workflow_errors(doc, requirements):
    """(R14 errors, R15 errors) for the checklist against the workflow needs, from one shared coverage report."""
    report = coverage_report(doc, requirements)
    return coverage_errors(doc, requirements, report), r15_errors(doc, requirements, report)


def extra_checks(doc):
    errs = []
    if not isinstance(doc, dict):
        return errs
    if doc.get("schema_version") == 1:
        errs.append((("schema_version",),
                     "schema_version 1 is no longer accepted; this validator reads schema v2 (see docs/intake-checklist.schema.md)"))
    items = doc.get("items")
    if isinstance(items, list):
        for i, it in enumerate(items):
            if not isinstance(it, dict):
                continue
            batch, step = int_value(it.get("batch")), it.get("verify_step")
            if (batch in BATCH_STEPS
                    and isinstance(step, str) and step in VERIFY_STEPS
                    and step not in BATCH_STEPS[batch]):
                errs.append((("items", i, "verify_step"),
                             "verify_step does not fit batch %d (R12: batch 1 -> D1/D3/E2/E3, batch 2 -> E3/F2, batch 3 -> F2)" % batch))
            # a missing key is the schema's report (required); R13 only judges an explicit null
            if "contract_smoke" in it and it["contract_smoke"] is None and needs_contract_smoke(it):
                errs.append((("items", i, "contract_smoke"),
                             "this item needs a contract smoke (R13: callback, module real need, or maintainer real check at E3/F2)"))
    errs += covers_errors(doc)
    seen = set()
    for key in ("items", "manual_only"):
        lst = doc.get(key) if isinstance(doc, dict) else None
        if not isinstance(lst, list):
            continue
        for i, it in enumerate(lst):
            iid = it.get("id") if isinstance(it, dict) else None
            if isinstance(iid, str):
                if iid in seen:
                    errs.append(((key, i, "id"), "unique id across items/manual_only (R11)"))
                seen.add(iid)
    return errs


def project_root():
    return os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))


def default_schema_paths():
    return [os.path.join(project_root(), "docs", "intake-checklist.schema.json")]


USAGE = ("usage: python3 -I .ai/bin/validate_intake.py docs/intake-checklist.json [--schema <schema-file>] [--d1-gate]"
         " [--workflows <dir> | --no-workflows | --dev-template]\n"
         "       python3 -I .ai/bin/validate_intake.py --list-workflow-refs [--workflows <dir>]")


class UsageError(Exception):
    """Wrong command line; the message (may be empty) says why and is safe to print."""


def parse_args(args):
    opts = {"schema": None, "workflows": None, "gate": False, "no_workflows": False,
            "dev_template": False, "list_refs": False, "files": []}
    flags = {"--d1-gate": "gate", "--no-workflows": "no_workflows", "--dev-template": "dev_template",
             "--list-workflow-refs": "list_refs"}
    values = {"--schema": "schema", "--workflows": "workflows"}
    i = 0
    while i < len(args):
        a = args[i]
        if a in flags:
            if opts[flags[a]]:
                raise UsageError("")
            opts[flags[a]] = True
        elif a in values:
            if i + 1 >= len(args) or opts[values[a]] is not None:
                raise UsageError("")
            opts[values[a]] = args[i + 1]
            i += 1
        elif a.startswith("--"):
            raise UsageError("")
        else:
            opts["files"].append(a)
        i += 1
    if [opts["workflows"] is not None, opts["no_workflows"], opts["dev_template"]].count(True) > 1:
        raise UsageError("")
    if opts["list_refs"]:
        if (opts["files"] or opts["schema"] is not None or opts["gate"] or opts["no_workflows"]
                or opts["dev_template"]):
            raise UsageError("")
    elif len(opts["files"]) != 1:
        raise UsageError("")
    if opts["gate"] and (opts["no_workflows"] or opts["dev_template"]):
        # the gate verdict is the formal success flag of D1: it only comes with the project's own workflow check
        raise UsageError("--d1-gate needs the workflow coverage check (R14, R15); do not combine it with "
                         "--no-workflows or --dev-template")
    return opts


def locate_workflows(explicit, for_list=False):
    """Return (directory, None) or (None, error line). Default: the project this script lives in."""
    if explicit is not None:
        if not os.path.isdir(explicit):
            return None, "ERROR: --workflows directory not found"
        return explicit, None
    root = project_root()
    if not os.path.exists(os.path.join(root, ".ai", "executor")):
        hint = "add --workflows <dir>" if for_list else "add --dev-template"
        return None, "ERROR: not a finalized project (no .ai/executor); in the template source repo %s" % hint
    wf = os.path.join(root, ".github", "workflows")
    if not os.path.isdir(wf):
        return None, "ERROR: .github/workflows not found next to the project"
    return wf, None


def print_workflow_refs(reqs):
    for r in reqs:
        scope = "-" if r.refs[0].startswith("environment:") else (",".join(sorted(r.envs)) or "repo")
        print("%s\t%s\t%s" % ("|".join(r.refs), scope, ",".join(r.locations)))


def main(argv):
    try:
        opts = parse_args(argv[1:])
    except UsageError as e:
        if str(e):
            print("ERROR: " + str(e))
        print(USAGE)
        return 2

    if opts["list_refs"]:
        wf_dir, err = locate_workflows(opts["workflows"], for_list=True)
        if err:
            print(err)
            return 2
        try:
            print_workflow_refs(workflow_requirements(wf_dir))
        except WorkflowParseError as e:
            print("ERROR: " + str(e))
            return 2
        return 0

    wf_dir, skipped = None, None
    if opts["dev_template"]:
        if os.path.exists(os.path.join(project_root(), ".ai", "executor")):
            print("ERROR: --dev-template is only for the unfinalized template")
            return 2
        skipped = "--dev-template"
    elif opts["no_workflows"]:
        skipped = "--no-workflows"
    else:
        wf_dir, err = locate_workflows(opts["workflows"])
        if err:
            print(err)
            return 2

    schema_path = opts["schema"]
    explicit_schema = schema_path is not None
    if schema_path is None:
        for p in default_schema_paths():
            if os.path.isfile(p):
                schema_path = p
                break
    if schema_path is None or not os.path.isfile(schema_path):
        print("ERROR: schema file not found (use --schema)")
        return 2
    try:
        schema = load_json(schema_path)
    except Exception:
        print("ERROR: schema file cannot be read as JSON")
        return 2
    if schema.get("$schema") != "https://json-schema.org/draft/2020-12/schema":
        print("ERROR: schema is not draft 2020-12")
        return 2
    problems = []
    lint_schema(schema, "#", problems)
    if problems:
        for p in problems[:MAX_PRINT]:
            print("ERROR: schema " + p)
        return 2
    if explicit_schema:
        print("NOTE: schema from --schema")

    reqs = None
    if wf_dir is not None:
        try:
            reqs = workflow_requirements(wf_dir)
        except WorkflowParseError as e:
            print("ERROR: " + str(e))
            return 2

    target = opts["files"][0]
    try:
        doc = load_json(target)
    except FileNotFoundError:
        print("ERROR: file not found")
        return 2
    except DupKey:
        print("FAIL $: duplicate JSON key (R11)")
        return 1
    except UnicodeDecodeError:
        print("FAIL $: not valid UTF-8 (R11)")
        return 1
    except ValueError as e:
        # json.JSONDecodeError is a ValueError; do not echo its text (it may quote the input)
        if "BOM" in str(e):
            print("FAIL $: BOM not allowed (R11)")
        else:
            print("FAIL $: not valid JSON (R11)")
        return 1

    errs = validate(doc, schema, (), schema) + extra_checks(doc)
    if not errs and reqs is not None:
        errs = sum(workflow_errors(doc, reqs), [])
    seen, uniq = set(), []
    for p, r in errs:
        line = "FAIL %s: %s" % (render_path(p, doc), r)
        if line not in seen:
            seen.add(line)
            uniq.append(line)
    if uniq:
        for line in uniq[:MAX_PRINT]:
            print(line)
        if len(uniq) > MAX_PRINT:
            print("... %d more violations not shown" % (len(uniq) - MAX_PRINT))
        return 1
    n_items = len(doc.get("items", []))
    n_manual = len(doc.get("manual_only", []))
    if reqs is not None:
        tail = "workflow refs covered: %d" % len(reqs)
    else:
        tail = "workflow coverage: skipped (%s)" % skipped
    print("OK: valid (%d items, %d manual_only; %s)" % (n_items, n_manual, tail))
    if opts["gate"]:
        return print_d1_gate(doc)
    return 0


def print_d1_gate(doc):
    """Print the D1 gate verdict for a document that already passed validation."""
    items = doc.get("items", [])
    gated = [i for i in items if d1_gate(i)]
    missing = [i["id"] for i in gated if i.get("status") != "verified"]
    # a contract smoke due at D1 that is not passed yet is listed as <id>:contract, whether or not the item blocks D1
    missing += ["%s:contract" % i["id"] for i in items if contract_pending_d1(i)]
    waiting = [i["id"] for i in items if not d1_gate(i) and i.get("status") == "pending"]
    if waiting:
        print("D1-GATE WAITING-ELSEWHERE " + ",".join(waiting))
    if missing:
        print("D1-GATE MISSING " + ",".join(missing))
        return 1
    if not gated:
        print("D1-GATE EMPTY")
        return 1
    print("D1-GATE OK gate=%d" % len(gated))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main(sys.argv))
    except SystemExit:
        raise
    except Exception:
        print("ERROR: internal validator error")
        sys.exit(2)
