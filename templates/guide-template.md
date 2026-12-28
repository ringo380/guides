---
description: "One sentence on what this guide covers, under 160 characters."
difficulty: beginner
time_estimate: "30 min"
prerequisites:
  - previous-guide-slug
learning_outcomes:
  - "Start each outcome with a verb: configure, diagnose, compare"
  - "Describe something the reader can do, not something they will know"
tags:
  - topic
  - subtopic
---
# Guide Title

<!--
HOW TO USE THIS TEMPLATE

1. Copy this file into the topic directory and rename it, for example:
   cp templates/guide-template.md "Linux Essentials/process-management.md"
2. Replace every placeholder. Search for REPLACE to find them all.
3. Delete any section or component you do not need, and delete these comments.
4. Register the guide. CONTRIBUTING.md lists the files to update.
5. Run ./verify.sh before you open a pull request.

Frontmatter notes:
- difficulty is beginner, intermediate, or advanced.
- prerequisites are the file names of other guides in the same topic, without .md.
  Remove the key if the guide has none.
-->

REPLACE: Two or three sentences on what this guide covers and why the reader needs it. Speak to "you". Do not put a callout in this opening paragraph.

---

## First Section

REPLACE: Explain one idea, then show it. Put **key terms** in bold the first time they appear, and link a tool to its official documentation on its first bold mention, like [**`df`**](https://www.gnu.org/software/coreutils/manual/html_node/df-invocation.html).

```bash
# REPLACE: a command the reader can run as written
df -h /
```

```text
Filesystem      Size  Used Avail Use% Mounted on
/dev/sda1        50G   23G   25G  48% /
```

<!-- Show real output. Run the command and paste what it printed. -->

| Option | What it does |
|--------|--------------|
| `-h` | REPLACE: one row per option the reader needs |

<!--
QUIZ: place it after the content it tests.
Exactly one option has "correct: true". Every option needs feedback that explains why.
-->

```quiz
question: "REPLACE: What does the -h option of df do?"
type: multiple-choice
options:
  - text: "REPLACE: a plausible wrong answer"
    feedback: "REPLACE: why this is wrong, in one or two sentences."
  - text: "REPLACE: the right answer"
    correct: true
    feedback: "Correct! REPLACE: restate why, so the reader learns something even from a lucky guess."
  - text: "REPLACE: another plausible wrong answer"
    feedback: "REPLACE: why this is wrong."
```

---

## Second Section

REPLACE: The next idea. Keep paragraphs short.

!!! tip "REPLACE: a short title"
    REPLACE: Use `tip`, `warning`, or `danger`. Leave at least two or three paragraphs between callouts.

<!--
TERMINAL: a simulated session the reader steps through.
"title" is required. Each step needs a command, its real output, and a narration.
For output with several lines, use a block: "output: |" followed by indented lines.
-->

```terminal
title: "REPLACE: Checking Disk Usage"
description: "REPLACE: One sentence on what this session shows."
steps:
  - command: "df -h /"
    output: "/dev/sda1        50G   23G   25G  48% /"
    narration: "REPLACE: Say what the reader should notice in this output."
  - command: "du -sh /var/log"
    output: "1.2G    /var/log"
    narration: "REPLACE: One or two sentences per step."
```

<!--
CODE WALKTHROUGH: a code block with notes attached to lines.
"line" counts from 1 inside "code", and blank lines count.
Recount every annotation after you edit the code.
-->

```code-walkthrough
title: "REPLACE: A Simple Backup Script"
description: "REPLACE: One sentence on what the code does."
language: bash
code: |
  #!/bin/bash
  SRC="/var/www"
  DEST="/backup/$(date +%F)"

  mkdir -p "$DEST"
  rsync -a "$SRC/" "$DEST/"
annotations:
  - line: 1
    text: "REPLACE: The shebang line tells the system to run this file with bash."
  - line: 3
    text: "REPLACE: date +%F prints the date as YYYY-MM-DD."
  - line: 6
    text: "REPLACE: Line 4 is blank and still counts, so rsync is on line 6."
```

---

## Third Section

REPLACE: A task the reader will repeat with different options is a good fit for a command builder.

<!--
COMMAND BUILDER: the reader picks options and copies the finished command.
"base" is required. "options" is a flat list, and each type is "text" or "select".
- select: put the whole flag in each choice and leave "flag" empty.
- text: put the prefix in "flag". The reader types only the value.
Options appear in the command in the order you list them.
-->

```command-builder
base: du
description: "REPLACE: Build a du command to measure disk usage."
options:
  - flag: ""
    type: select
    label: "Output"
    explanation: "REPLACE: What this choice changes."
    choices:
      - ["-sh", "One total, human-readable"]
      - ["-h", "Every subdirectory, human-readable"]
  - flag: "-d"
    type: text
    label: "Depth"
    placeholder: "1"
    explanation: "REPLACE: Say when an option does not apply. This one cannot be combined with the one-total output."
  - flag: ""
    type: text
    label: "Directory"
    placeholder: "/var/log"
    explanation: "REPLACE: What the reader should type."
```

<!--
EXERCISE: hands-on practice with hints and a worked solution.
"title", "scenario", and "solution" are required. Keys such as "description" or
"tasks" are not shown and fail the build.
The solution contains its own code block, so the outer fence uses four backticks.
Test the solution. Use only tools that the scenario or the hints mention.
-->

````exercise
title: "REPLACE: Find the Largest Log Files"
difficulty: beginner
scenario: |
  REPLACE: Describe the situation and the goal. For example: the disk that holds
  `/var/log` is almost full, and you need to find every log file larger than 100 MB.

  State what the reader should produce, such as a single command.
hints:
  - "REPLACE: A first nudge, such as naming the tool to use."
  - "REPLACE: A stronger hint, such as the option that matters."
solution: |
  ```bash
  find /var/log -name "*.log" -size +100M
  ```

  REPLACE: Explain why the solution works and what each part does.
````

---

## Further Reading

- [REPLACE: Official Documentation](https://example.com) - what the reader will find there
- [REPLACE: Related Resource](https://example.com) - what the reader will find there

---

**Previous:** [REPLACE: Previous Guide](previous-guide.md) | **Next:** [REPLACE: Next Guide](next-guide.md) | [Back to Index](README.md)
