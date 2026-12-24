# SPDX-License-Identifier: MIT
# Copyright (c) 2025-2026 Robworks Software LLC

"""MkDocs hook that converts custom interactive fences to HTML divs.

Supported fence types: quiz, terminal, command-builder, exercise, code-walkthrough

Each fence contains YAML that gets parsed and embedded as a JSON data attribute
on a div element. The corresponding JS component picks it up on page load.
"""

import json
import logging
import re

import yaml

# A child of the "mkdocs" logger, so `mkdocs build --strict` counts these warnings
# and fails.
log = logging.getLogger("mkdocs.hooks.interactive")

FENCE_TYPES = ("quiz", "terminal", "command-builder", "exercise", "code-walkthrough")

# Match ```<type>\n<yaml>\n``` blocks. Handles optional leading whitespace and
# fences with 3+ backticks.
FENCE_RE = re.compile(
    r"^(`{3,})("
    + "|".join(re.escape(t) for t in FENCE_TYPES)
    + r")\s*\n(.*?)\n\1\s*$",
    re.MULTILINE | re.DOTALL,
)


# Every key the browser components read, plus "language" and "type", which only
# document the block. Anything else would be dropped without the reader knowing.
KNOWN_KEYS = {
    "quiz": {"title", "question", "type", "options"},
    "terminal": {"title", "scenario", "description", "prompt", "steps"},
    "exercise": {"title", "difficulty", "scenario", "hints", "solution"},
    "command-builder": {"base", "description", "options"},
    "code-walkthrough": {"title", "description", "language", "code", "annotations"},
}

# The same for the entries of each component's main list.
KNOWN_ITEM_KEYS = {
    "quiz": ("options", {"text", "correct", "feedback"}),
    "terminal": ("steps", {"command", "output", "narration"}),
    "command-builder": (
        "options",
        {"flag", "type", "label", "placeholder", "explanation", "choices"},
    ),
    "code-walkthrough": ("annotations", {"line", "text"}),
}


def _is_text(value) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _items(config: dict, key: str) -> list:
    """Return config[key] as a list of dicts, or an empty list if it is not one."""
    value = config.get(key)
    if isinstance(value, list) and all(isinstance(item, dict) for item in value):
        return value
    return []


def find_problems(fence_type: str, yaml_content: str) -> list[str]:
    """Explain why a component would render empty or broken, if it would.

    The browser components ignore keys they do not know, so a block written to
    the wrong schema shows an empty box without any error.
    """
    try:
        config = yaml.safe_load(yaml_content)
    except yaml.YAMLError as error:
        return [f"invalid YAML: {' '.join(str(error).split())}"]
    if not isinstance(config, dict):
        return ["the block is empty or is not a mapping"]

    problems = []

    unknown = sorted(str(key) for key in set(config) - KNOWN_KEYS[fence_type])
    if unknown:
        problems.append(f"has keys that are never shown: {', '.join(unknown)}")
    if fence_type in KNOWN_ITEM_KEYS:
        list_key, known = KNOWN_ITEM_KEYS[fence_type]
        items = _items(config, list_key)
        unknown = sorted({str(key) for item in items for key in set(item) - known})
        if unknown:
            problems.append(f"'{list_key}' has keys that are never shown: {', '.join(unknown)}")

    if fence_type == "quiz":
        options = _items(config, "options")
        if not _is_text(config.get("question")):
            problems.append("needs a 'question' (one quiz block per question)")
        if len(options) < 2:
            problems.append("needs at least two 'options'")
        elif sum(option.get("correct") is True for option in options) != 1:
            problems.append("needs exactly one option with 'correct: true'")
        if any(not _is_text(o.get("text")) or not _is_text(o.get("feedback")) for o in options):
            problems.append("every option needs 'text' and 'feedback'")

    elif fence_type == "terminal":
        steps = _items(config, "steps")
        if not steps:
            problems.append("needs 'steps'")
        # An empty command is allowed: it continues an interactive program.
        if any(not isinstance(step.get("command"), str) for step in steps):
            problems.append("every step needs a 'command'")
        if not _is_text(config.get("title")) and not _is_text(config.get("scenario")):
            problems.append("needs a 'title' or a 'scenario'")

    elif fence_type == "exercise":
        if not _is_text(config.get("title")):
            problems.append("needs a 'title'")
        if not _is_text(config.get("scenario")):
            problems.append("needs a 'scenario'")
        if not _is_text(config.get("solution")):
            problems.append("needs a 'solution'")

    elif fence_type == "command-builder":
        options = _items(config, "options")
        if not _is_text(config.get("base")):
            problems.append("needs a 'base'")
        if not options:
            problems.append("needs a flat 'options' list")
        if any(o.get("type") not in ("text", "select") for o in options):
            problems.append("option 'type' must be text or select")
        if any(o.get("type") == "select" and not o.get("choices") for o in options):
            problems.append("every select option needs 'choices'")

    elif fence_type == "code-walkthrough":
        code = config.get("code")
        annotations = _items(config, "annotations")
        if not _is_text(code):
            problems.append("needs 'code'")
        if not annotations:
            problems.append("needs 'annotations'")
        if _is_text(code):
            last = len(code.rstrip("\n").split("\n"))
            for annotation in annotations:
                line = annotation.get("line")
                if not isinstance(line, int) or not 1 <= line <= last:
                    problems.append(f"annotation line {line} is outside the code (1-{last})")

    return problems


def _fence_to_html(match: re.Match) -> str:
    """Convert a single fence match to an HTML div with embedded config."""
    fence_type = match.group(2)
    yaml_content = match.group(3)

    try:
        config = yaml.safe_load(yaml_content)
    except yaml.YAMLError:
        # If YAML is invalid, render as a warning
        return (
            f'<div class="admonition warning">'
            f"<p>Invalid interactive component configuration ({fence_type})</p>"
            f"</div>"
        )

    if config is None:
        config = {}

    config_json = json.dumps(config, ensure_ascii=False)
    # Escape for safe embedding in an HTML attribute
    config_attr = config_json.replace("&", "&amp;").replace("'", "&#39;").replace('"', "&quot;")

    title = config.get("title", config.get("question", fence_type.replace("-", " ").title()))

    # Build noscript fallback
    noscript = f"<noscript><p><strong>{title}</strong> (requires JavaScript)</p></noscript>"

    return (
        f'<div class="interactive-{fence_type}" data-config="{config_attr}">'
        f"{noscript}"
        f"</div>"
    )


def on_page_markdown(markdown: str, page=None, **kwargs) -> str:
    """MkDocs hook entry point: transform custom fences in page markdown."""
    source = page.file.src_uri if page is not None else "<unknown page>"

    def convert(match: re.Match) -> str:
        for problem in find_problems(match.group(2), match.group(3)):
            # MkDocs strips the front matter first, so a line number would be
            # wrong. Quote the start of the block instead.
            start = match.group(3).strip().split("\n", 1)[0][:80]
            log.warning("%s: %s block starting '%s': %s", source, match.group(2), start, problem)
        return _fence_to_html(match)

    return FENCE_RE.sub(convert, markdown)
