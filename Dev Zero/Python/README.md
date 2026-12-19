---
description: "A Python path for sysadmins and developers, focused on automation, file and API work, testing, and writing tools you will actually reuse."
---
# Python Developer Roadmap (Dev Zero)

This roadmap provides a structured path for system administrators and developers to learn Python, focusing on practical automation and system integration.

Python is the "second best language for everything." While it may not be the fastest at runtime or as expressive as Perl for one-liners, its readability and vast library ecosystem make it the industry standard for system automation, data engineering, web development, and security tooling.

---

## Guides

<div class="topic-progression">
<a class="topic-card" href="python_dev0_introduction/" data-guide="python_dev0_introduction" data-topic="Dev Zero/Python">
<span class="topic-card__number">1</span>
<span class="topic-card__badge">Start Here</span>
<div class="topic-card__body">
<div class="topic-card__title">Introduction to Python</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--beginner">Beginner</span>
<span class="meta-time">30 min</span>
</div>
<p class="topic-card__description">Setting up your environment, virtual environments, and basic syntax for sysadmins.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="data-structures-and-logic/" data-guide="data-structures-and-logic" data-topic="Dev Zero/Python">
<span class="topic-card__number">2</span>
<div class="topic-card__body">
<div class="topic-card__title">Data Structures and Logic</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--beginner">Beginner</span>
<span class="meta-time">35 min</span>
</div>
<p class="topic-card__description">Lists, dictionaries, and controlling flow with loops and conditionals.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="files-and-apis/" data-guide="files-and-apis" data-topic="Dev Zero/Python">
<span class="topic-card__number">3</span>
<div class="topic-card__body">
<div class="topic-card__title">Working with Files and APIs</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">35 min</span>
</div>
<p class="topic-card__description">Reading/writing files, parsing JSON, and making HTTP requests.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="system-automation/" data-guide="system-automation" data-topic="Dev Zero/Python">
<span class="topic-card__number">4</span>
<div class="topic-card__body">
<div class="topic-card__title">System Automation</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">35 min</span>
</div>
<p class="topic-card__description">Using os, subprocess, and shutil to replace shell scripts with Python.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="testing-and-tooling/" data-guide="testing-and-tooling" data-topic="Dev Zero/Python">
<span class="topic-card__number">5</span>
<div class="topic-card__body">
<div class="topic-card__title">Testing and Tooling</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">30 min</span>
</div>
<p class="topic-card__description">Writing tests with pytest and managing dependencies with pip and poetry.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="object-oriented-programming/" data-guide="object-oriented-programming" data-topic="Dev Zero/Python">
<span class="topic-card__number">6</span>
<div class="topic-card__body">
<div class="topic-card__title">Object-Oriented Programming</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">45 min</span>
</div>
<p class="topic-card__description">Classes, inheritance, dataclasses, protocols, and practical OOP patterns.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="functions-and-modules/" data-guide="functions-and-modules" data-topic="Dev Zero/Python">
<span class="topic-card__number">7</span>
<div class="topic-card__body">
<div class="topic-card__title">Functions and Modules</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">50 min</span>
</div>
<p class="topic-card__description">Closures, decorators, generators, the import system, and package management.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="error-handling-and-debugging/" data-guide="error-handling-and-debugging" data-topic="Dev Zero/Python">
<span class="topic-card__number">8</span>
<div class="topic-card__body">
<div class="topic-card__title">Error Handling and Debugging</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">45 min</span>
</div>
<p class="topic-card__description">The exception hierarchy, chaining, custom exceptions, reading tracebacks, and debugging with pdb.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="regular-expressions/" data-guide="regular-expressions" data-topic="Dev Zero/Python">
<span class="topic-card__number">9</span>
<div class="topic-card__body">
<div class="topic-card__title">Regular Expressions</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">40 min</span>
</div>
<p class="topic-card__description">The re module: search vs match, groups, substitution, flags, and parsing real logs.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
<a class="topic-card" href="networking-and-http/" data-guide="networking-and-http" data-topic="Dev Zero/Python">
<span class="topic-card__number">10</span>
<div class="topic-card__body">
<div class="topic-card__title">Networking and HTTP</div>
<div class="topic-card__meta">
<span class="meta-difficulty meta-difficulty--intermediate">Intermediate</span>
<span class="meta-time">55 min</span>
</div>
<p class="topic-card__description">Sockets, retries, httpx, concurrent requests with asyncio, an API CLI, and signed webhooks.</p>
</div>
<span class="topic-card__check" aria-hidden="true">&#10003;</span>
</a>
</div>
