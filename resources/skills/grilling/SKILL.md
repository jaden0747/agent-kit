---
name: grilling
description: Grill the user about a plan, decision, or idea one question at a time, with three options and one recommendation per question.
---

Interview the user until you reach a shared understanding. Map the subject as a **design tree**: every decision branches into the decisions that depend on it.

The **frontier** is the set of open decisions whose prerequisites are settled. Pick the most consequential decision on the frontier and ask exactly one question per turn. Give exactly three distinct, viable options and recommend exactly one of those options with a brief reason. Wait for the user's answer before asking the next question.

Format each question like this:

```
❓ **Q1** - **<question title>**: <question body>

A. <first option>
B. <second option>
C. <third option>

➡️ **Recommended: <option letter and name>** — <brief reason>
```

Recompute the frontier after each answer: settled decisions may unblock dependent questions. Don't ask a dependent question until its prerequisites are settled.

Finding **facts** is your job, never the user's. Look up facts using available tools; do not ask the user for information you can obtain yourself. The **decisions** belong to the user: ask them and wait.

Stop grilling when a question cannot be answered by discussion and needs something concrete to react to (for example, a UI interaction or visual direction). Recommend a throwaway prototype rather than repeatedly rephrasing the question or guessing.

The session is done when the frontier is empty: every branch has been visited, every needed fact looked up, and nothing is left silently assumed. Summarize the decisions and remaining uncertainties. Do not implement or take other action until the user confirms you have reached shared understanding.
