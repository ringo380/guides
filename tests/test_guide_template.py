"""Tests for templates/guide-template.md - the starter file contributors copy.

The template is not part of the built site, so `mkdocs build --strict` never
sees it. These tests keep its frontmatter and component stubs valid.
"""

import sys
from pathlib import Path

import pytest
import yaml

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "hooks"))

from interactive import FENCE_RE, FENCE_TYPES, find_problems
from metadata import extract_metadata

TEMPLATE = Path(__file__).resolve().parent.parent / "templates" / "guide-template.md"
TEXT = TEMPLATE.read_text(encoding="utf-8")
FENCES = {match.group(2): match.group(3) for match in FENCE_RE.finditer(TEXT)}


def test_template_has_a_stub_for_every_component():
    assert set(FENCES) == set(FENCE_TYPES)


@pytest.mark.parametrize("fence_type", sorted(FENCE_TYPES))
def test_stub_passes_the_build_checks(fence_type):
    assert find_problems(fence_type, FENCES[fence_type]) == []


def test_frontmatter_has_every_field_a_guide_needs():
    assert TEXT.startswith("---\n")
    meta = yaml.safe_load(TEXT.split("---\n", 2)[1])
    assert meta["description"] and len(meta["description"]) <= 160
    assert meta["difficulty"] in {"beginner", "intermediate", "advanced"}
    for key in ("time_estimate", "prerequisites", "learning_outcomes", "tags"):
        assert meta[key], key
    assert extract_metadata(meta)


def test_quiz_stub_has_exactly_one_correct_option():
    options = yaml.safe_load(FENCES["quiz"])["options"]
    assert sum(1 for option in options if option.get("correct")) == 1
    assert all(option.get("feedback") for option in options)


def test_walkthrough_annotations_point_at_real_lines():
    config = yaml.safe_load(FENCES["code-walkthrough"])
    lines = config["code"].rstrip("\n").split("\n")
    for annotation in config["annotations"]:
        assert 1 <= annotation["line"] <= len(lines)
        assert lines[annotation["line"] - 1].strip(), "annotation points at a blank line"


def test_exercise_solution_keeps_its_inner_code_block():
    solution = yaml.safe_load(FENCES["exercise"])["solution"]
    assert solution.count("```") == 2


def test_template_ends_with_further_reading_and_a_nav_footer():
    assert TEXT.index("## Further Reading") < TEXT.index("**Previous:**")
    assert "[Back to Index](README.md)" in TEXT
