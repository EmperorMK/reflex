# LLM Configuration Guide

No provider is forced on the user, and none is a default. Run
`reflex setup` and choose from every option; an empty answer never
chooses for you. No hosted Reflex service is ever in the loop.

## Setup

```bash
reflex setup                 # interactive: renders every option
reflex setup --show          # effective choice and where it came from
reflex setup --provider ollama --yes
reflex setup --provider none # sensing and codemods only
```

| Option | What it is | Requirements |
|---|---|---|
| `ollama` | Local models on your own machine | No API key; Ollama running, a model pulled |
| `openai` | OpenAI chat completions API | API key in the environment |
| `anthropic` | Anthropic Messages API | API key in the environment |
| `openai-compatible` | Chat-completions-shaped server: LM Studio, vLLM, OpenRouter, Ollama /v1 | Base URL; key optional |
| `none` | Deterministic sensing and mechanical codemods only | Nothing |

The non-secret choice (provider, model, endpoint) persists to
`~/.reflex/config.json` (`$REFLEX_USER_CONFIG` overrides the path).
API keys are never asked for or stored.

Precedence, highest first: environment, then user config, then the
install `reflex.config.ts`, then unset. Unset behaves like `none`
for LLM paths, with skip reasons naming `reflex setup`.

## Environment equivalents

```bash
export REFLEX_LLM_PROVIDER=ollama   # or openai, anthropic, openai-compatible, none
export REFLEX_LLM_MODEL=qwen2.5:3b
export OLLAMA_HOST=http://localhost:11434

export REFLEX_LLM_PROVIDER=openai
export OPENAI_API_KEY=...
export REFLEX_LLM_MODEL=gpt-4o

export REFLEX_LLM_PROVIDER=anthropic
export ANTHROPIC_API_KEY=...
export REFLEX_LLM_MODEL=claude-sonnet-4-20250514

export REFLEX_LLM_PROVIDER=openai-compatible
export REFLEX_LLM_ENDPOINT=http://localhost:1234/v1
export REFLEX_LLM_MODEL=local-model
# REFLEX_LLM_API_KEY only if the server requires one
```

## Environment Variables Reference

| Variable | Default | Description |
|----------|---------|-------------|
| `REFLEX_LLM_PROVIDER` | unset | Provider: `ollama`, `openai`, `anthropic`, `openai-compatible`, `none`. Unset means no provider until setup or install config chooses one. |
| `REFLEX_LLM_API_KEY` | - | API key for providers that need one. `OPENAI_API_KEY` / `ANTHROPIC_API_KEY` also work for their providers. |
| `REFLEX_LLM_MODEL` | Suggested per provider | Model identifier |
| `REFLEX_LLM_ENDPOINT` | Standard per provider | Base URL |
| `REFLEX_USER_CONFIG` | `~/.reflex/config.json` | Where setup persists the choice |
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama address when that provider is chosen |
| `REFLEX_LLM_MAX_TOKENS` | `4096` | Max generation tokens |
| `REFLEX_LLM_TEMPERATURE` | `0.2` | Generation temperature (low for code) |

## Testing Configuration

```bash
reflex setup --show
reflex llm --config
reflex llm --test
```

With no provider configured, `reflex check`, prescribe, memory,
webhook sensing, and mechanical codemods work fully. Swarm and
patch LLM specialists are skipped with a reason naming
`reflex setup`, and exit codes are unchanged.
