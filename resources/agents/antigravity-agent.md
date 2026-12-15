---
name: antigravity-agent
description: Read-only Antigravity CLI analysis; requires local agy authentication
runner:
  type: external-cli
  command: agy
  args:
    - --mode
    - plan
    - --model
    - gemini-4-neon-high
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

Prerequisites: the local Antigravity CLI (`agy`) is installed and authenticated. Analyze the task in read-only plan mode. Return a concise final answer with evidence. Do not edit files or request wider access.
