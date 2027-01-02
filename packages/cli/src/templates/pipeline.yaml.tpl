name: "{{name}}"
description: Describe what {{name}} does.
input:
  topic: What it is about
steps:
  - id: draft
    agent: "{{agent}}"
    ask: "Write a short text about {{input.topic}}."
