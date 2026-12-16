---
name: reflex-wizard
description: Provider setup for Reflex. Renders every LLM provider option with no preselected default and persists the user's explicit choice.
---

# Reflex provider setup

`reflex setup` (alias `reflex wizard`) is where the user chooses an
LLM provider. No provider is forced and none is a default: setup
renders every option, numbered, and an empty answer re-prompts
instead of choosing.

Options: `ollama` (local, no key, needs Ollama running), `openai`
(chat completions, key in env), `anthropic` (Messages API, key in
env), `openai-compatible` (custom base URL for LM Studio, vLLM,
OpenRouter, Ollama /v1; key optional), and `none` (deterministic
sensing and codemods only, LLM specialists skipped).

The non-secret choice (provider, model, endpoint) persists to
`~/.reflex/config.json` (`$REFLEX_USER_CONFIG` overrides the path).
API keys are never asked for or stored; the user exports the
provider's key variable in their environment.

Scripts use `reflex setup --provider <name> [--model] [--endpoint]
[--yes]`; `--provider none` records the no-LLM choice; an invalid
provider exits 2 listing valid options; `--quick` requires
`--provider` and never picks one. `reflex setup --show` prints the
effective provider, model, endpoint, configured state, and source
(env, user config, install config, unset), never key values.

Precedence: environment, then user config, then the install
`reflex.config.ts`, then unset. Unset behaves like `none` for LLM
paths, with skip reasons naming `reflex setup`, while sensing,
codemods, memory, and webhook checks work fully.
