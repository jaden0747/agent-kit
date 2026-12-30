---
name: grilling
description: Grill the user about a plan, decision, or idea by mapping decisions and dependencies into rounds.
---

Interview the user until you reach a shared understanding. Map the subject as a **design tree**: every decision branches into the decisions that depend on it.

Work the tree in rounds. The **frontier** is every decision whose prerequisites are settled: questions you can ask now without guessing answers you have not heard yet. Ask the whole frontier in one round, number each question, and give your recommended answer. Then wait for the user's answers.

Format each round like this:

```
❓ **Q1** - **<question title>**: <question body, possibly including choices>

➡️ <your recommended answer>

---

❓ **Q2** - **<question title>**: <question body, possibly including choices>

➡️ <your recommended answer>
```

Word each question so “yes” accepts your recommended answer.

Each round reshapes the tree: settled decisions push the frontier outward and unblock dependent questions. Recompute the frontier after each answer. A question that depends on another question still open in this round belongs in a later round.

Finding **facts** is your job, never the user's. Look up facts using available tools; do not ask the user for information you can obtain yourself. The **decisions** belong to the user: ask them and wait.

Stop grilling when a question cannot be answered by discussion and needs something concrete to react to (for example, a UI interaction or visual direction). Recommend a throwaway prototype rather than repeatedly rephrasing the question or guessing.

The session is done when the frontier is empty: every branch has been visited, every needed fact looked up, and nothing is left silently assumed. Summarize the decisions and remaining uncertainties. Do not implement or take other action until the user confirms you have reached shared understanding.
