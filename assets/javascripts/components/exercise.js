/* SPDX-License-Identifier: MIT */
/* Copyright (c) 2025-2026 Robworks Software LLC */

/**
 * Exercise Component
 *
 * Scenario-based exercises with difficulty badges, progressive hints,
 * collapsible solutions, and completion tracking.
 *
 * Config schema:
 * {
 *   title: string,
 *   difficulty: "beginner" | "intermediate" | "advanced",
 *   scenario: string,
 *   hints: [string],
 *   solution: string
 * }
 */

(function () {
  "use strict";

  function generateId(config) {
    let hash = 0;
    const str = (config.title || "") + (config.scenario || "");
    for (let i = 0; i < str.length; i++) {
      hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
    }
    return "e" + Math.abs(hash).toString(36);
  }

  function renderMarkdownBasic(text) {
    // Minimal Markdown: inline code, bold, line breaks, code blocks
    if (!text) return "";
    let html = text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");

    // Fenced code blocks: ```lang\n...\n```
    // Pull them out into placeholders first, so the inline rules below
    // (backticks, **bold**, blank-line paragraphs, <br>) never touch code.
    const blocks = [];
    html = html.replace(/```(\w*)\n([\s\S]*?)```/g, function (_, lang, code) {
      blocks.push(
        '<pre><code class="language-' + (lang || "text") + '">' +
          code.replace(/^\n+|\s+$/g, "") +
          "</code></pre>"
      );
      return "\u0000" + (blocks.length - 1) + "\u0000";
    });

    // Inline code
    html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
    // Bold
    html = html.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");

    // Paragraphs on blank lines; single newlines become <br>. A paragraph
    // that is only a code block is emitted bare, since <pre> cannot sit in <p>.
    html = html
      .split(/\n{2,}/)
      .map(function (para) {
        const trimmed = para.trim();
        if (!trimmed) return "";
        const only = /^\u0000(\d+)\u0000$/.exec(trimmed);
        if (only) return blocks[Number(only[1])];
        return "<p>" + trimmed.replace(/\n/g, "<br>") + "</p>";
      })
      .join("");

    // Code blocks that shared a paragraph with text
    html = html.replace(/\u0000(\d+)\u0000/g, function (_, i) {
      return blocks[Number(i)];
    });

    return html;
  }

  function initExercise(container, config) {
    const exerciseId = generateId(config);
    const hints = config.hints || [];
    let hintsRevealed = 0;
    let completed = false;
    let started = false;
    var exerciseTimer = null;

    // Accessibility: region wrapper
    container.setAttribute("role", "region");
    container.setAttribute("aria-label", "Exercise: " + (config.title || "Untitled"));

    function markStarted() {
      if (started) return;
      started = true;
      if (window.RunbookAnalytics) {
        exerciseTimer = window.RunbookAnalytics.Timer();
        window.RunbookAnalytics.track("exercise_start", {
          exercise_id: exerciseId,
          difficulty: config.difficulty || "unknown",
        }, { once: true });
      }
    }

    const storage = window.RunbookStorage;
    if (storage && storage.isExerciseComplete(exerciseId)) {
      completed = true;
    }

    // Header
    const header = document.createElement("div");
    header.className = "interactive-header";
    header.innerHTML = '<span class="icon">&#9998;</span> Exercise';

    // Body
    const body = document.createElement("div");
    body.className = "interactive-body";

    // Visually-hidden live region for announcements
    const statusEl = document.createElement("span");
    statusEl.className = "sr-only";
    statusEl.setAttribute("aria-live", "polite");
    statusEl.setAttribute("aria-atomic", "true");
    body.appendChild(statusEl);

    function announce(text) {
      statusEl.textContent = text;
    }

    // Meta: title + difficulty
    const meta = document.createElement("div");
    meta.className = "exercise-meta";

    if (config.title) {
      const title = document.createElement("strong");
      title.textContent = config.title;
      meta.appendChild(title);
    }

    if (config.difficulty) {
      const badge = document.createElement("span");
      badge.className = "exercise-difficulty " + config.difficulty;
      badge.textContent = config.difficulty;
      badge.setAttribute("aria-label", "Difficulty: " + config.difficulty);
      meta.appendChild(badge);
    }

    body.appendChild(meta);

    // Scenario
    if (config.scenario) {
      const scenario = document.createElement("div");
      scenario.className = "exercise-scenario";
      scenario.innerHTML = renderMarkdownBasic(config.scenario);
      body.appendChild(scenario);
    }

    // Hints container
    const hintsContainer = document.createElement("div");
    hintsContainer.className = "exercise-hints";
    const hintsContainerId = exerciseId + "-hints";
    hintsContainer.id = hintsContainerId;

    const hintElements = hints.map((hintText) => {
      const hint = document.createElement("div");
      hint.className = "exercise-hint";
      hint.innerHTML = renderMarkdownBasic(hintText);
      hintsContainer.appendChild(hint);
      return hint;
    });

    body.appendChild(hintsContainer);

    // Actions
    const actions = document.createElement("div");
    actions.className = "exercise-actions";

    // Show Hint button
    let hintBtn = null;
    if (hints.length > 0) {
      hintBtn = document.createElement("button");
      hintBtn.className = "exercise-btn";
      hintBtn.type = "button";
      hintBtn.textContent = `Show Hint (1/${hints.length})`;
      hintBtn.setAttribute("aria-expanded", "false");
      hintBtn.setAttribute("aria-controls", hintsContainerId);
      hintBtn.addEventListener("click", () => {
        if (hintsRevealed < hints.length) {
          markStarted();
          hintElements[hintsRevealed].classList.add("visible");
          hintsRevealed++;

          if (window.RunbookAnalytics) {
            window.RunbookAnalytics.track("exercise_hint", {
              exercise_id: exerciseId,
              hint_number: hintsRevealed,
              hints_total: hints.length,
            });
          }

          hintBtn.setAttribute("aria-expanded", "true");
          announce("Hint " + hintsRevealed + " of " + hints.length + " revealed");

          if (hintsRevealed >= hints.length) {
            hintBtn.style.display = "none";
          } else {
            hintBtn.textContent = `Show Hint (${hintsRevealed + 1}/${hints.length})`;
          }
        }
      });
      actions.appendChild(hintBtn);
    }

    // Show Solution button
    const solutionContainer = document.createElement("div");
    solutionContainer.className = "exercise-solution";
    const solutionContainerId = exerciseId + "-solution";
    solutionContainer.id = solutionContainerId;

    if (config.solution) {
      const solutionBtn = document.createElement("button");
      solutionBtn.className = "exercise-btn";
      solutionBtn.type = "button";
      solutionBtn.textContent = "Show Solution";
      solutionBtn.setAttribute("aria-expanded", "false");
      solutionBtn.setAttribute("aria-controls", solutionContainerId);

      const solutionContent = document.createElement("div");
      solutionContent.className = "exercise-solution-content";
      solutionContent.innerHTML = renderMarkdownBasic(config.solution);
      solutionContainer.appendChild(solutionContent);

      solutionBtn.addEventListener("click", () => {
        markStarted();
        const isVisible = solutionContainer.classList.contains("visible");
        if (isVisible) {
          solutionContainer.classList.remove("visible");
          solutionBtn.textContent = "Show Solution";
          solutionBtn.setAttribute("aria-expanded", "false");
          announce("Solution hidden");
        } else {
          solutionContainer.classList.add("visible");
          solutionBtn.textContent = "Hide Solution";
          solutionBtn.setAttribute("aria-expanded", "true");
          announce("Solution shown");

          if (window.RunbookAnalytics) {
            window.RunbookAnalytics.track("exercise_solution_view", {
              exercise_id: exerciseId,
              difficulty: config.difficulty || "unknown",
            }, { once: true });
          }
        }
      });

      actions.appendChild(solutionBtn);
    }

    // Mark Complete button
    const completeBtn = document.createElement("button");
    completeBtn.className = "exercise-btn";
    completeBtn.type = "button";
    completeBtn.textContent = completed ? "Completed" : "Mark Complete";
    if (completed) {
      completeBtn.disabled = true;
      completeBtn.setAttribute("aria-disabled", "true");
    }

    completeBtn.addEventListener("click", () => {
      markStarted();
      completed = true;
      completeBtn.textContent = "Completed";
      completeBtn.disabled = true;
      completeBtn.setAttribute("aria-disabled", "true");

      if (window.RunbookAnalytics && exerciseTimer) {
        window.RunbookAnalytics.trackTimed("exercise_duration", exerciseTimer.elapsed(), {
          exercise_id: exerciseId,
          difficulty: config.difficulty || "unknown",
        });
      }

      if (storage) {
        storage.markExerciseComplete(exerciseId);
      }

      // Show completion indicator
      const completeIndicator = document.createElement("div");
      completeIndicator.className = "exercise-complete";
      completeIndicator.textContent = "Exercise completed";
      body.appendChild(completeIndicator);

      announce("Exercise completed");

      container.dispatchEvent(
        new CustomEvent("exercise-completed", {
          bubbles: true,
          detail: { exerciseId },
        })
      );

      if (window.RunbookAnalytics) {
        window.RunbookAnalytics.track("exercise_complete", {
          exercise_id: exerciseId,
          difficulty: config.difficulty || "unknown",
        }, { once: true });
      }
    });

    actions.appendChild(completeBtn);
    body.appendChild(actions);
    body.appendChild(solutionContainer);

    // Assemble
    container.innerHTML = "";
    container.appendChild(header);
    container.appendChild(body);

    // Show completion state if previously completed
    if (completed) {
      const completeIndicator = document.createElement("div");
      completeIndicator.className = "exercise-complete";
      completeIndicator.textContent = "Exercise completed";
      body.appendChild(completeIndicator);
    }
  }

  window.RunbookComponents.exercise = initExercise;
})();
