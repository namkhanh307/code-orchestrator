# Third-Party Notices

This distribution includes curated coding skills adapted from [mattpocock/skills](https://github.com/mattpocock/skills).

- **Upstream Repository:** `https://github.com/mattpocock/skills`
- **Upstream Commit:** `6f7f7831a625f040a8e06a0e7954826b87ce775a`
- **Bundled Skills (`templates/skills/`):**
  - `tdd` (from `skills/engineering/tdd`)
  - `diagnosing-bugs` (from `skills/engineering/diagnosing-bugs`)
  - `codebase-design` (from `skills/engineering/codebase-design`)
  - `code-review` (from `skills/engineering/code-review`)
  - `domain-modeling` (from `skills/engineering/domain-modeling`)
  - `grilling` (from `skills/productivity/grilling`)
  - `writing-for-agents` (from `skills/productivity/writing-for-agents`)
- **Adaptations:** Added `roles` YAML frontmatter for `code-orchestrator` role-aware skill routing, removed upstream `agents/openai.yaml` metadata, and adapted `code-review` to normalize frontmatter quotes, remove upstream tracker-setup boilerplate, and document headless `reviewer` worker execution.

## MIT License

```text
MIT License

Copyright (c) 2026 Matt Pocock

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
