---
name: antigravity-agent-writer
description: Explicit file-writing Antigravity CLI mode; requires local agy authentication
acceptanceRole: writer
runner:
  type: external-cli
  command: agy
  args:
    - --mode
    - accept-edits
    - --model
    - gemini-4-hydrogen-high
    - --input-format
    - text
    - --output-format
    - text
  promptDelivery: stdin
async: true
systemPromptMode: replace
inheritProjectContext: true
inheritSkills: false
---

Prerequisites: the local Antigravity CLI (`agy`) is installed and authenticated. Use Antigravity's file-editing mode (`accept-edits`) to make the requested workspace changes, report validation evidence, and do not request wider access.
