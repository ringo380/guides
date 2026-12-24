/* SPDX-License-Identifier: MIT */
/* Copyright (c) 2025-2026 Robworks Software LLC */

/**
 * Simulated Terminal Component
 *
 * Renders a terminal with typing animation, step-by-step command execution,
 * narration callouts, and replay. Always dark-themed.
 *
 * Config schema:
 * {
 *   title: string,            // or scenario
 *   description?: string,
 *   prompt?: string,  // default: "user@linux:~$ "
 *   steps: [{
 *     command: string,
 *     output?: string,
 *     narration?: string
 *   }]
 * }
 */

(function () {
  "use strict";

  const DEFAULT_PROMPT = "user@linux:~$ ";
  const TYPING_SPEED = 40; // ms per character

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function initTerminal(container, config) {
    const steps = config.steps || [];
    const prompt = config.prompt || DEFAULT_PROMPT;
    let currentStep = -1;
    let isAnimating = false;
    var terminalStarted = false;
    var terminalTimer = null;
    var lastStepEndTime = null;

    // Many guides describe the session in "scenario" and set no title
    const title = config.title || config.scenario || "Terminal";

    // Header
    const header = document.createElement("div");
    header.className = "interactive-header";
    // Terminal dots
    header.innerHTML =
      '<span style="display:flex;gap:6px;margin-right:8px">' +
      '<span style="width:10px;height:10px;border-radius:50%;background:#ff5f56"></span>' +
      '<span style="width:10px;height:10px;border-radius:50%;background:#ffbd2e"></span>' +
      '<span style="width:10px;height:10px;border-radius:50%;background:#27c93f"></span>' +
      "</span>" +
      title;

    // Terminal window
    const terminalWindow = document.createElement("div");
    terminalWindow.className = "terminal-window";
    terminalWindow.setAttribute("role", "log");
    terminalWindow.setAttribute("aria-label", title + " output");

    // Narration area
    const narration = document.createElement("div");
    narration.className = "terminal-narration";
    narration.style.display = "none";
    narration.setAttribute("aria-live", "assertive");
    narration.setAttribute("aria-atomic", "true");

    // Controls
    const controls = document.createElement("div");
    controls.className = "terminal-controls";

    const prevBtn = document.createElement("button");
    prevBtn.className = "terminal-btn";
    prevBtn.type = "button";
    prevBtn.textContent = "Previous";
    prevBtn.setAttribute("aria-label", "Previous step");

    const nextBtn = document.createElement("button");
    nextBtn.className = "terminal-btn";
    nextBtn.type = "button";
    nextBtn.textContent = "Next";
    nextBtn.setAttribute("aria-label", "Next step");

    const replayBtn = document.createElement("button");
    replayBtn.className = "terminal-btn";
    replayBtn.type = "button";
    replayBtn.textContent = "Replay";
    replayBtn.setAttribute("aria-label", "Replay terminal demo");

    const stepIndicator = document.createElement("span");
    stepIndicator.className = "terminal-step-indicator";
    stepIndicator.setAttribute("aria-live", "polite");
    stepIndicator.setAttribute("aria-atomic", "true");

    controls.appendChild(prevBtn);
    controls.appendChild(nextBtn);
    controls.appendChild(replayBtn);
    controls.appendChild(stepIndicator);

    function updateControls() {
      prevBtn.disabled = currentStep <= 0 || isAnimating;
      prevBtn.setAttribute("aria-disabled", String(prevBtn.disabled));
      nextBtn.disabled = currentStep >= steps.length - 1 || isAnimating;
      nextBtn.setAttribute("aria-disabled", String(nextBtn.disabled));
      replayBtn.disabled = isAnimating;
      replayBtn.setAttribute("aria-disabled", String(isAnimating));
      // Only update step text when not animating to avoid duplicate aria-live announcements
      if (!isAnimating) {
        stepIndicator.textContent =
          steps.length > 0 ? `Step ${currentStep + 1} of ${steps.length}` : "";
      }
    }

    function renderPreviousSteps() {
      // Render all steps up to (but not including) current step as static text
      terminalWindow.innerHTML = "";
      for (let i = 0; i < currentStep; i++) {
        const step = steps[i];
        appendStaticStep(step);
      }
    }

    function appendStaticStep(step) {
      // Prompt + command
      const cmdLine = document.createElement("div");
      cmdLine.className = "terminal-line";
      cmdLine.innerHTML =
        '<span class="terminal-prompt">' +
        escapeHtml(prompt) +
        '</span><span class="terminal-command">' +
        escapeHtml(step.command) +
        "</span>";
      terminalWindow.appendChild(cmdLine);

      // Output
      if (step.output) {
        const outputLines = step.output.split("\n");
        outputLines.forEach((line) => {
          const outputEl = document.createElement("div");
          outputEl.className = "terminal-line terminal-output";
          outputEl.textContent = line;
          terminalWindow.appendChild(outputEl);
        });
      }
    }

    async function animateStep(stepIndex, direction) {
      if (isAnimating) return;
      isAnimating = true;
      currentStep = stepIndex;
      updateControls();

      if (!terminalStarted) {
        terminalStarted = true;
        if (window.RunbookAnalytics) {
          terminalTimer = window.RunbookAnalytics.Timer();
          window.RunbookAnalytics.track("terminal_start", {
            terminal_title: title,
            steps_total: steps.length,
          }, { once: true });
        }
      }

      // Inter-step dwell time
      if (window.RunbookAnalytics && lastStepEndTime !== null) {
        var dwellSeconds = (performance.now() - lastStepEndTime) / 1000;
        if (dwellSeconds >= 1) {
          window.RunbookAnalytics.trackTimed("terminal_step_dwell", dwellSeconds, {
            terminal_title: title,
            from_step: stepIndex,
            steps_total: steps.length,
          });
        }
      }

      renderPreviousSteps();

      const step = steps[stepIndex];

      // Create the command line with cursor
      const cmdLine = document.createElement("div");
      cmdLine.className = "terminal-line";
      const promptSpan = document.createElement("span");
      promptSpan.className = "terminal-prompt";
      promptSpan.textContent = prompt;
      const cmdSpan = document.createElement("span");
      cmdSpan.className = "terminal-command";
      const cursor = document.createElement("span");
      cursor.className = "terminal-cursor";

      cmdLine.appendChild(promptSpan);
      cmdLine.appendChild(cmdSpan);
      cmdLine.appendChild(cursor);
      terminalWindow.appendChild(cmdLine);
      terminalWindow.scrollTop = terminalWindow.scrollHeight;

      // Type the command character by character
      for (let i = 0; i < step.command.length; i++) {
        cmdSpan.textContent = step.command.substring(0, i + 1);
        terminalWindow.scrollTop = terminalWindow.scrollHeight;
        await sleep(TYPING_SPEED);
      }

      // Remove cursor, "execute" command
      cursor.remove();
      await sleep(300);

      // Show output
      if (step.output) {
        const outputLines = step.output.split("\n");
        for (const line of outputLines) {
          const outputEl = document.createElement("div");
          outputEl.className = "terminal-line terminal-output";
          outputEl.textContent = line;
          terminalWindow.appendChild(outputEl);
          terminalWindow.scrollTop = terminalWindow.scrollHeight;
          await sleep(30);
        }
      }

      // Show narration
      if (step.narration) {
        narration.textContent = step.narration;
        narration.style.display = "block";
      } else {
        narration.style.display = "none";
      }

      isAnimating = false;
      lastStepEndTime = performance.now();

      if (window.RunbookAnalytics) {
        window.RunbookAnalytics.track("terminal_step", {
          terminal_title: title,
          step_number: stepIndex + 1,
          steps_total: steps.length,
          direction: direction || "auto",
        });
      }

      if (window.RunbookAnalytics && stepIndex === steps.length - 1) {
        window.RunbookAnalytics.track("terminal_complete", {
          terminal_title: title,
          steps_total: steps.length,
        }, { once: true });

        if (terminalTimer) {
          window.RunbookAnalytics.trackTimed("terminal_duration", terminalTimer.elapsed(), {
            terminal_title: title,
            steps_total: steps.length,
          });
        }
      }

      updateControls();
    }

    nextBtn.addEventListener("click", () => {
      if (currentStep < steps.length - 1 && !isAnimating) {
        animateStep(currentStep + 1, "next");
      }
    });

    prevBtn.addEventListener("click", () => {
      if (currentStep > 0 && !isAnimating) {
        animateStep(currentStep - 1, "prev");
      }
    });

    replayBtn.addEventListener("click", () => {
      if (!isAnimating) {
        if (window.RunbookAnalytics) {
          window.RunbookAnalytics.track("terminal_replay", {
            terminal_title: title,
          });
        }

        currentStep = -1;
        terminalWindow.innerHTML = "";
        narration.style.display = "none";
        if (steps.length > 0) {
          animateStep(0, "replay");
        }
      }
    });

    // Keyboard navigation - listen on controls so arrow keys work when buttons are focused
    container.setAttribute("role", "region");
    container.setAttribute("aria-label", title + " interactive demo");

    controls.addEventListener("keydown", (e) => {
      if (isAnimating) return;
      if (e.key === "ArrowRight" || e.key === "ArrowDown") {
        if (currentStep < steps.length - 1) {
          e.preventDefault();
          animateStep(currentStep + 1, "next");
        }
      } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
        if (currentStep > 0) {
          e.preventDefault();
          animateStep(currentStep - 1, "prev");
        }
      }
    });

    // Assemble
    container.innerHTML = "";
    container.appendChild(header);

    // Optional introduction above the terminal window
    if (config.description) {
      const description = document.createElement("div");
      description.className = "component-description";
      description.textContent = config.description;
      container.appendChild(description);
    }

    container.appendChild(terminalWindow);
    container.appendChild(narration);
    container.appendChild(controls);

    // Auto-start first step
    if (steps.length > 0) {
      animateStep(0, "auto");
    }

    updateControls();
  }

  function escapeHtml(str) {
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  window.RunbookComponents.terminal = initTerminal;
})();
