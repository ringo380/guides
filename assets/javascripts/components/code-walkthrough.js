/* SPDX-License-Identifier: MIT */
/* Copyright (c) 2025-2026 Robworks Software LLC */

/**
 * Code Walkthrough Component
 *
 * Step-by-step code annotation with line highlighting,
 * forward/back navigation, and show-all toggle.
 *
 * Config schema:
 * {
 *   language?: string,
 *   title?: string,
 *   code: string,
 *   annotations: [{ line: number, text: string }]
 * }
 */

(function () {
  "use strict";

  function initCodeWalkthrough(container, config) {
    const code = config.code || "";
    const lines = code.split("\n");
    // Remove trailing empty line if present
    if (lines.length > 0 && lines[lines.length - 1].trim() === "") {
      lines.pop();
    }
    const annotations = (config.annotations || []).sort((a, b) => a.line - b.line);
    let currentStepIndex = -1;
    let showAll = false;
    var walkthroughStarted = false;
    var walkthroughTimer = null;
    var lastStepEndTime = null;

    // Accessibility: region wrapper
    container.setAttribute("role", "region");
    container.setAttribute("aria-label", "Code Walkthrough: " + (config.title || "Untitled"));

    // Header
    const header = document.createElement("div");
    header.className = "interactive-header";
    header.innerHTML =
      '<span class="icon">&#128270;</span> ' + (config.title || "Code Walkthrough");

    // Code area
    const codeArea = document.createElement("div");
    codeArea.className = "walkthrough-code";

    const pre = document.createElement("pre");
    const lineElements = [];

    lines.forEach((lineText, i) => {
      const lineEl = document.createElement("span");
      lineEl.className = "walkthrough-line";

      const lineNum = document.createElement("span");
      lineNum.className = "line-number";
      lineNum.textContent = i + 1;

      const lineContent = document.createElement("span");
      lineContent.className = "line-content";
      lineContent.textContent = lineText || " "; // preserve empty lines

      lineEl.appendChild(lineNum);
      lineEl.appendChild(lineContent);
      pre.appendChild(lineEl);
      lineElements.push(lineEl);
    });

    codeArea.appendChild(pre);

    // Annotation display
    const annotationEl = document.createElement("div");
    annotationEl.className = "walkthrough-annotation";
    annotationEl.setAttribute("aria-live", "polite");
    annotationEl.setAttribute("aria-atomic", "true");
    annotationEl.textContent = annotations.length > 0 ? "Click 'Next' to begin the walkthrough" : "No annotations available";

    // Controls
    const controls = document.createElement("div");
    controls.className = "walkthrough-controls";

    const prevBtn = document.createElement("button");
    prevBtn.type = "button";
    prevBtn.textContent = "Previous";
    prevBtn.setAttribute("aria-label", "Previous step");
    prevBtn.disabled = true;
    prevBtn.setAttribute("aria-disabled", "true");

    const nextBtn = document.createElement("button");
    nextBtn.type = "button";
    nextBtn.textContent = "Next";
    nextBtn.setAttribute("aria-label", "Next step");
    if (annotations.length === 0) {
      nextBtn.disabled = true;
      nextBtn.setAttribute("aria-disabled", "true");
    }

    const showAllBtn = document.createElement("button");
    showAllBtn.type = "button";
    showAllBtn.className = "show-all-toggle";
    showAllBtn.textContent = "Show All";
    showAllBtn.setAttribute("aria-label", "Show all annotations");

    const stepInfo = document.createElement("span");
    stepInfo.className = "walkthrough-step-info";

    controls.appendChild(prevBtn);
    controls.appendChild(nextBtn);
    controls.appendChild(showAllBtn);
    controls.appendChild(stepInfo);

    // Arrow key navigation on controls (matching terminal pattern)
    controls.addEventListener("keydown", function (e) {
      if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (currentStepIndex > 0 && !showAll) {
          e.preventDefault();
          showStep(currentStepIndex - 1, "prev");
        }
      } else if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (currentStepIndex < annotations.length - 1 && !showAll) {
          e.preventDefault();
          showStep(currentStepIndex + 1, "next");
        }
      }
    });

    function highlightLine(lineNum) {
      lineElements.forEach((el) => el.classList.remove("active"));
      if (lineNum >= 1 && lineNum <= lineElements.length) {
        lineElements[lineNum - 1].classList.add("active");
        // Scroll line into view within the code area
        lineElements[lineNum - 1].scrollIntoView({ block: "nearest", behavior: "smooth" });
      }
    }

    function showStep(index, direction) {
      if (showAll) return;
      currentStepIndex = index;

      if (index >= 0 && index < annotations.length) {
        // Start tracking (first navigation only)
        if (!walkthroughStarted) {
          walkthroughStarted = true;
          if (window.RunbookAnalytics) {
            walkthroughTimer = window.RunbookAnalytics.Timer();
            window.RunbookAnalytics.track("walkthrough_start", {
              walkthrough_title: config.title || "",
              steps_total: annotations.length,
            }, { once: true });
          }
        }

        // Inter-step dwell time
        if (window.RunbookAnalytics && lastStepEndTime !== null) {
          var dwellSeconds = (performance.now() - lastStepEndTime) / 1000;
          if (dwellSeconds >= 1) {
            window.RunbookAnalytics.trackTimed("walkthrough_step_dwell", dwellSeconds, {
              walkthrough_title: config.title || "",
              from_step: index,
              steps_total: annotations.length,
            });
          }
        }
        lastStepEndTime = performance.now();

        const ann = annotations[index];
        highlightLine(ann.line);
        annotationEl.textContent = "Step " + (index + 1) + " of " + annotations.length + ": " + ann.text;
        stepInfo.textContent = `Step ${index + 1} of ${annotations.length}`;

        if (window.RunbookAnalytics) {
          window.RunbookAnalytics.track("walkthrough_step", {
            walkthrough_title: config.title || "",
            step_number: index + 1,
            steps_total: annotations.length,
            direction: direction || "next",
          });
        }

        if (window.RunbookAnalytics && index === annotations.length - 1) {
          window.RunbookAnalytics.track("walkthrough_complete", {
            walkthrough_title: config.title || "",
            steps_total: annotations.length,
          }, { once: true });

          if (walkthroughTimer) {
            window.RunbookAnalytics.trackTimed("walkthrough_duration", walkthroughTimer.elapsed(), {
              walkthrough_title: config.title || "",
              steps_total: annotations.length,
            });
          }
        }
      }

      prevBtn.disabled = index <= 0;
      prevBtn.setAttribute("aria-disabled", String(index <= 0));
      nextBtn.disabled = index >= annotations.length - 1;
      nextBtn.setAttribute("aria-disabled", String(index >= annotations.length - 1));
    }

    function showAllAnnotations() {
      showAll = true;
      showAllBtn.classList.add("active");
      showAllBtn.textContent = "Step Mode";
      showAllBtn.setAttribute("aria-label", "Switch to step mode");
      prevBtn.disabled = true;
      prevBtn.setAttribute("aria-disabled", "true");
      nextBtn.disabled = true;
      nextBtn.setAttribute("aria-disabled", "true");
      stepInfo.textContent = `${annotations.length} annotations`;

      // Highlight all annotated lines
      lineElements.forEach((el) => el.classList.remove("active"));
      annotations.forEach((ann) => {
        if (ann.line >= 1 && ann.line <= lineElements.length) {
          lineElements[ann.line - 1].classList.add("active");
        }
      });

      // Show all annotations in the annotation area
      annotationEl.innerHTML = "";
      annotations.forEach((ann) => {
        const p = document.createElement("p");
        p.innerHTML =
          "<strong>Line " + ann.line + ":</strong> " + escapeHtml(ann.text);
        p.style.margin = "0.25rem 0";
        annotationEl.appendChild(p);
      });

      if (window.RunbookAnalytics) {
        window.RunbookAnalytics.track("walkthrough_show_all", {
          walkthrough_title: config.title || "",
        });
      }
    }

    function exitShowAll() {
      showAll = false;
      showAllBtn.classList.remove("active");
      showAllBtn.textContent = "Show All";
      showAllBtn.setAttribute("aria-label", "Show all annotations");

      if (currentStepIndex >= 0) {
        showStep(currentStepIndex, "next");
      } else if (annotations.length > 0) {
        showStep(0, "next");
      }
    }

    nextBtn.addEventListener("click", () => {
      if (currentStepIndex < annotations.length - 1) {
        showStep(currentStepIndex + 1, "next");
      }
    });

    prevBtn.addEventListener("click", () => {
      if (currentStepIndex > 0) {
        showStep(currentStepIndex - 1, "prev");
      }
    });

    showAllBtn.addEventListener("click", () => {
      if (showAll) {
        exitShowAll();
      } else {
        showAllAnnotations();
      }
    });

    // Allow clicking/keyboard on annotated lines
    lineElements.forEach((el, i) => {
      const lineNum = i + 1;
      const annIndex = annotations.findIndex((a) => a.line === lineNum);
      if (annIndex >= 0) {
        el.style.cursor = "pointer";
        el.setAttribute("tabindex", "0");
        el.setAttribute("role", "button");
        el.setAttribute("aria-label", "Go to annotation for line " + lineNum);
        el.addEventListener("click", () => {
          if (showAll) exitShowAll();
          showStep(annIndex, "jump");
        });
        el.addEventListener("keydown", (e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            if (showAll) exitShowAll();
            showStep(annIndex, "jump");
          }
        });
      }
    });

    // Assemble
    container.innerHTML = "";
    container.appendChild(header);

    // Optional introduction above the code
    if (config.description) {
      const description = document.createElement("div");
      description.className = "component-description";
      description.textContent = config.description;
      container.appendChild(description);
    }

    container.appendChild(codeArea);
    container.appendChild(annotationEl);
    container.appendChild(controls);
  }

  function escapeHtml(str) {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  window.RunbookComponents["code-walkthrough"] = initCodeWalkthrough;
})();
